// Real native HTTP/Agent and optional synthetic owner. No model/provider/live wallet.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import fss from 'node:fs'
import http from 'node:http'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

const [mode, wallet] = process.argv.slice(2)
const rows = [], sockets = [], servers = [], requests = [], incoming = [], clientResponses = [], responses = []
const handles = [], work = [], captured = [], clients = [], closePromises = []
const closed = new Set(), socketIds = new WeakMap()
let sequence = 0, privateTrips = 0, owned, db, llm, error = null, cleanupError = null
let releaseSSE, upstreamFinished = false, proxyPort, upstreamPort, assertions = 0
const event = (name, data = {}) => rows.push({ seq: ++sequence, name, ...data })
const eq = (a, b, message) => { assertions++; assert.deepEqual(a, b, message) }
const ok = (a, message) => { assertions++; assert.ok(a, message) }
const track = (p) => { work.push(p); p.catch(() => {}); return p }
const briefError = (e) => ({ name: e?.name, message: e?.message, code: e?.code, stack: e?.stack })
function observeClose(object, kind, id) {
  closePromises.push(new Promise(resolve => object.once('close', () => {
    closed.add(object); event(kind + '-close', { id }); resolve()
  })))
}
function socket(s, side) {
  if (socketIds.has(s)) return socketIds.get(s)
  const id = sockets.length + 1
  sockets.push(s); socketIds.set(s, id); observeClose(s, 'socket', id)
  event('socket', { id, side })
  for (const name of ['connect', 'end', 'finish', 'error']) s.on(name, e => event('socket-' + name, {
    id, destroyed: s.destroyed, readableEnded: s.readableEnded,
    local: s.localPort, remote: s.remotePort, error: name === 'error' ? briefError(e) : undefined,
  }))
  return id
}
const nativeRequest = http.request
http.request = function (...args) {
  const req = nativeRequest.apply(this, args), id = requests.length + 1
  const options = args[0]
  requests.push(req); observeClose(req, 'request', id)
  event('request', { id, port: options.port, headers: options.headers, isGlobalAgent: req.agent === http.globalAgent })
  req.on('socket', s => event('request-socket', { id, port: options.port, socket: socket(s, 'client'),
    reusedSocket: req.reusedSocket, destroyed: s.destroyed, local: s.localPort, remote: s.remotePort }))
  req.on('error', e => event('request-error', { id, error: briefError(e) }))
  req.on('response', res => {
    clientResponses.push(res); observeClose(res, 'response', clientResponses.length)
    event('response', { id, status: res.statusCode, headers: { ...res.headers }, socket: socketIds.get(req.socket) })
  })
  // Keep the original client timeout failure bound; cancel only during cleanup.
  return req
}
const originalRequest = http.request
const nativeCreate = http.createServer
http.createServer = function (...args) {
  const server = nativeCreate.apply(this, args), id = servers.length + 1
  servers.push(server); observeClose(server, 'server', id)
  server.on('connection', s => socket(s, 'server-' + id))
  // Observe without installing a clientError handler: preserve Node's native default.
  const emit = server.emit
  server.emit = function (name, ...values) {
    if (name === 'clientError') event('parser-error', { server: id, socket: socketIds.get(values[1]),
      code: values[0].code, reason: values[0].reason, listeners: server.listenerCount('clientError') })
    return emit.call(this, name, ...values)
  }
  server.prependListener('request', (req, res) => {
    const iid = incoming.length + 1
    incoming.push({ req, res, server: id }); observeClose(req, 'incoming', iid); observeClose(res, 'server-response', iid)
    event('incoming', { id: iid, server: id, headers: { ...req.headers }, socket: socketIds.get(req.socket), shouldKeepAlive: res.shouldKeepAlive })
    const writeHead = res.writeHead
    res.writeHead = function (...values) {
      event('write-head-before', { id: iid, server: id, headers: values[2] ?? values[1], shouldKeepAlive: res.shouldKeepAlive })
      const value = writeHead.apply(this, values)
      event('write-head-after', { id: iid, server: id, shouldKeepAlive: res.shouldKeepAlive })
      return value
    }
  })
  return server
}
const nativeOpen = fs.open.bind(fs), nativeLstat = fs.lstat.bind(fs)
async function checkPrivate(path) {
  if (typeof path !== 'string' || !path.startsWith(wallet + '/')) return
  const [a, b] = await Promise.all([nativeLstat(path).catch(() => null), nativeLstat(join(wallet, '.wallet-runtime-lease/owner.sqlite')).catch(() => null)])
  if (path.includes('/.wallet-runtime-lease/') || (a && b && a.dev === b.dev && a.ino === b.ino)) {
    privateTrips++; throw Error('private content forbidden')
  }
}
fs.open = async (...args) => {
  await checkPrivate(String(args[0]))
  const h = await nativeOpen(...args)
  if (String(args[0]).startsWith(wallet + '/')) handles.push(h)
  return h
}
for (const name of ['readFile', 'writeFile', 'appendFile', 'copyFile']) {
  const native = fs[name].bind(fs)
  fs[name] = async (...args) => {
    await checkPrivate(args[0]); if (name === 'copyFile') await checkPrivate(args[1])
    return native(...args)
  }
}
syncBuiltinESMExports()
const { forwardRequest, pipeResponse, readBody } = await import('../../../src/proxy/stream.ts')
async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return server.address().port
}
// Original P client: unchanged default Agent and response-end sequencing.
async function call(port,body,provider,{auth=true,method='POST',path,headers={}}={}){return new Promise((resolve,reject)=>{const req=originalRequest({host:'127.0.0.1',port,path:path??(provider==='anthropic'?'/v1/messages':'/v1/chat/completions'),method,headers:{'content-type':'application/json','content-length':String(Buffer.byteLength(body)),connection:'close','x-dhakira-project':'explicit:adapter',...(auth?(provider==='anthropic'?{'x-api-key':'p-anthropic-synthetic'}:{authorization:'Bearer p-openai-synthetic'}):{}),...headers}},res=>{responses.push(res);const chunks=[];res.on('data',b=>chunks.push(b));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString()}));res.on('error',reject)});clients.push(req);req.on('error',reject);req.setTimeout(12000,()=>req.destroy(Error('probe client timeout')));req.end(body)})}
function get(port, headers = {}, onData) {
  return new Promise((resolve, reject) => {
    const req = originalRequest({ host: '127.0.0.1', port, path: '/', method: 'GET', headers }, res => {
      const chunks = []
      res.on('data', data => { chunks.push(data); onData?.(Buffer.concat(chunks)) })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, rawHeaders: res.rawHeaders, body: Buffer.concat(chunks) }))
      res.on('error', reject)
    })
    clients.push(req); req.on('error', reject)
    req.setTimeout(12000, () => req.destroy(Error('client deadline'))); req.end()
  })
}
const modelKeys = ['llama', 'embedModel', 'generateModel', 'rerankModel']
async function ownerCase() {
  const { adapterWallet } = await import('../../helpers/recall-adapter-wallet.ts')
  const { createProxyRecall } = await import('../../../src/proxy/recall-adapter.ts')
  const { createProxyServer } = await import('../../../src/proxy/server.ts')
  const { withWalletWriteLock } = await import('../../../src/store/wallet-lock.ts')
  owned = await adapterWallet(wallet, 'codex', 'PostgreSQL P_MEMORY exact native canonical source')
  db = owned.store.internal.db; llm = owned.store.internal.llm
  ok(modelKeys.every(k => llm[k] === null), 'models initially absent')
  const wire = [], prepared = []
  let restoreSource
  const body = { model: 'independent-model', messages: [
    { role: 'system', content: 'P_SYSTEM_EARLY', name: 'early', keep: 3 },
    { role: 'user', content: 'PostgreSQL', other: { p: 2 } },
    { role: 'system', content: 'P_SYSTEM_LATE', name: 'late', keep: 5 },
    { role: 'assistant', content: 'Prior unrelated answer', tool_calls: [{ id: 'p-tool', type: 'function', function: { name: 'local', arguments: '{}' } }] },
    { role: 'tool', content: 'p-result', tool_call_id: 'p-tool' },
  ], stream: false, experimental: { retain: ['b', 'a'] }, temperature: 0.31 }
  const originalBody = ' \n' + JSON.stringify(body, null, 2) + '\n '
  const reply = JSON.stringify({ id: 'p-response', choices: [{ message: { role: 'assistant', content: 'PostgreSQL response' } }] })
  upstreamPort = await listen(http.createServer((req, res) => track((async () => {
    wire.push((await readBody(req)).toString()); res.writeHead(201, { 'content-type': 'application/json', 'x-p-provider': 'preserved' }); res.end(reply)
  })())))
  owned.config.tools = [{ name: 'codex', provider: 'openai', baseUrl: 'http://127.0.0.1:' + upstreamPort + '/v1', apiKey: 'p-openai-synthetic' }]
  const injectMemories = createProxyRecall({ store: owned.store, config: owned.config, runtime: owned.runtime,
    onPrepared: async result => {
      ok(result.text?.includes('P_MEMORY'), 'healthy real prepared canonical source')
      prepared.push(result.text)
      if (prepared.length !== 1) return
      restoreSource = await fs.readFile(owned.turnPath)
      await owned.runtime.run('response:source-change', () => withWalletWriteLock(wallet, () => fs.appendFile(owned.turnPath, '\nP_MUTATED_SOURCE\n')))
      event('canonical-source-changed')
    },
  })
  const proxy = createProxyServer(owned.config, {
    runRequest: fn => track(owned.runtime.run('response:http-owner', fn)), injectMemories,
    captureConversation: (normalized, bytes) => { captured.push(bytes); eq(normalized.rawBody, body, 'capture retains original request') },
  })
  proxyPort = await listen(proxy)
  const first = await call(proxyPort, originalBody, 'openai')
  await owned.runtime.idle(); await Promise.all(work)
  eq(first.status, 201, 'first request status')
  eq(wire, [originalBody], 'first request exact original byte fallback')
  await owned.runtime.run('response:restore', () => withWalletWriteLock(wallet, () => fs.writeFile(owned.turnPath, restoreSource)))
  event('canonical-source-restored')
  // Original client: default globalAgent, Connection:close, next call after response end.
  const fresh = await call(proxyPort, originalBody, 'openai')
  await owned.runtime.idle(); await Promise.all(work)
  eq(fresh.status, 201, 'fresh request succeeds')
  eq(wire.length, 2, 'fresh request exactly one additional native send')
  ok(wire[1].includes('P_MEMORY'), 'fresh healthy admission injects')
  eq(prepared.length, 2, 'fresh real preparation occurred')
  eq(captured.length, 2, 'both responses captured once')
  eq(fresh.headers.connection, 'close', 'native downstream close response')
  event('owner-wire-proof', { firstRaw: wire[0] === originalBody, freshMemory: wire[1].includes('P_MEMORY'), prepared: prepared.length })
}
async function responseCase() {
  const text = Buffer.from('response bytes: π\n')
  const binary = Buffer.from([0, 1, 255, 128, 13, 10, 0, 254])
  const payload = mode === 'binary-body' ? binary : mode === 'gzip-capture' ? gzipSync(text) : text
  const firstChunk = Buffer.from('event: message\ndata: {"p":1}\n\n'), lastChunk = Buffer.from('event: done\ndata: [DONE]\n\n')
  const sseGate = new Promise(resolve => { releaseSSE = resolve })
  const upstream = http.createServer((req, res) => track((async () => {
    await readBody(req)
    const headers = { 'content-type': 'application/octet-stream', 'x-end-to-end': 'retained', 'set-cookie': ['a=1; Path=/', 'b=2; Path=/'] }
    if (['gzip-capture', 'binary-body', 'nominated-headers', 'nominated-length', 'absent-connection'].includes(mode)) headers['content-length'] = String(payload.length)
    if (mode === 'gzip-capture') headers['content-encoding'] = 'gzip'
    if (mode === 'upstream-close') headers.connection = 'close'
    if (mode === 'absent-connection') { res.removeHeader('connection'); res.removeHeader('keep-alive'); res.shouldKeepAlive = false }
    if (mode === 'nominated-headers') Object.assign(headers, {
      connection: 'keep-alive, X-PrIvAtE, x-Second', 'x-private': 'hop', 'x-second': 'hop-2',
      'proxy-connection': 'keep-alive', te: 'trailers', upgrade: 'ignored-protocol',
      'proxy-authenticate': 'Basic realm="hop"', 'proxy-authorization': 'Basic synthetic',
      'www-authenticate': 'Bearer realm="origin"',
    })
    if (mode === 'nominated-length') headers.connection = 'keep-alive, CoNtEnT-LeNgTh'
    if (mode === 'incremental-sse') Object.assign(headers, { 'content-type': 'text/event-stream', trailer: 'x-tail' })
    res.writeHead(201, headers)
    if (mode === 'incremental-sse') {
      res.write(firstChunk); event('upstream-first-chunk')
      await sseGate; upstreamFinished = true; res.addTrailers({ 'x-tail': 'upstream-only' }); res.end(lastChunk)
    } else res.end(payload)
  })()))
  upstreamPort = await listen(upstream)
  const proxy = http.createServer((req, res) => track((async () => {
    await readBody(req)
    const provider = await forwardRequest({ url: 'http://127.0.0.1:' + upstreamPort + '/', method: 'GET', headers: {}, body: Buffer.alloc(0) })
    const snapshot = structuredClone(provider.headers)
    event('provider-headers', { headers: snapshot })
    await pipeResponse(provider, res, bytes => captured.push(bytes))
    eq(provider.headers, snapshot, 'provider headers never mutated')
  })().catch(e => { res.destroy(e); throw e })))
  proxyPort = await listen(proxy)
  const count = mode === 'persistent-reuse' ? 12 : ['close-default-agent', 'upstream-close'].includes(mode) ? 2 : 1
  const replies = []
  for (let i = 0; i < count; i++) {
    replies.push(await get(proxyPort, mode === 'close-default-agent' ? { connection: 'close' } : {},
      mode === 'incremental-sse' ? bytes => {
        if (upstreamFinished) return
        eq(bytes, firstChunk, 'first SSE chunk received before upstream completes')
        event('client-first-chunk-before-completion'); releaseSSE()
      } : undefined))
    // No pause, socket-close wait or retry between sequential requests.
  }
  await Promise.all(work)
  for (const reply of replies) {
    eq(reply.status, 201, 'second and ordinary requests admitted successfully')
    eq(reply.body, mode === 'incremental-sse' ? Buffer.concat([firstChunk, lastChunk]) : payload, 'original raw response bytes')
    eq(reply.headers['set-cookie'], ['a=1; Path=/', 'b=2; Path=/'], 'repeated end-to-end headers')
    eq(reply.headers['x-end-to-end'], 'retained', 'end-to-end header')
    eq(reply.headers['content-type'], mode === 'incremental-sse' ? 'text/event-stream' : 'application/octet-stream', 'content type')
  }
  eq(captured.length, count, 'one capture per complete response')
  for (const bytes of captured) eq(bytes, mode === 'gzip-capture' ? text : replies[0].body, 'capture bytes/decompression preserved')
  const assigned = rows.filter(r => r.name === 'request-socket' && r.port === proxyPort)
  const admissions = rows.filter(r => r.name === 'incoming' && r.server === 2)
  eq(admissions.length, count, 'each downstream request actually admitted')
  if (mode === 'close-default-agent') {
    eq(replies.map(r => r.headers.connection), ['close', 'close'], 'downstream close preserved')
    eq(assigned[1].reusedSocket, false, 'close requires fresh socket')
    ok(assigned[0].socket !== assigned[1].socket, 'new socket identity')
  }
  if (['persistent-reuse', 'upstream-close'].includes(mode)) {
    eq(assigned.slice(1).map(r => r.reusedSocket), Array(count - 1).fill(true), 'real default-Agent reuse')
    eq(new Set(assigned.map(r => r.socket)).size, 1, 'same downstream socket')
    eq(new Set(admissions.map(r => r.socket)).size, 1, 'same downstream server socket')
    if (mode === 'upstream-close') {
      const upstreamAssigned = rows.filter(r => r.name === 'request-socket' && Number(r.port) === upstreamPort)
      eq(new Set(upstreamAssigned.map(r => r.socket)).size, 2, 'upstream close remains independent')
    }
  }
  const headers = replies[0].headers
  if (mode === 'nominated-headers') {
    for (const name of ['x-private', 'x-second', 'proxy-connection', 'te', 'upgrade', 'proxy-authenticate', 'proxy-authorization']) eq(headers[name], undefined, 'filtered hop field ' + name)
    eq(headers['www-authenticate'], 'Bearer realm="origin"', 'origin authentication retained')
    eq(headers['content-length'], String(payload.length), 'valid length preserved')
  }
  if (mode === 'nominated-length') { eq(headers['content-length'], undefined, 'connection-nominated length removed'); eq(headers['transfer-encoding'], 'chunked', 'native downstream framing') }
  if (mode === 'absent-connection') eq(rows.find(r => r.name === 'provider-headers').headers.connection, undefined, 'actual absent upstream Connection')
  if (mode === 'gzip-capture') { eq(headers['content-encoding'], 'gzip', 'wire compression retained'); eq(headers['content-length'], String(payload.length), 'compressed length retained') }
  if (mode === 'incremental-sse') {
    ok(rows.some(r => r.name === 'client-first-chunk-before-completion'), 'stream is incremental')
    eq(headers.trailer, undefined, 'unsupported upstream trailer declaration not copied')
    eq(headers['transfer-encoding'], 'chunked', 'native SSE framing')
  }
}
try {
  eq(http.globalAgent.keepAlive, true, 'Node default keepalive Agent unchanged')
  event('runtime', { node: process.version, keepAlive: http.globalAgent.keepAlive, timeout: http.globalAgent.options.timeout })
  if (mode === 'owner-source-change') await ownerCase(); else await responseCase()
  eq(rows.filter(r => r.name === 'parser-error').length, 0, 'no downstream native parser rejection')
} catch (e) { error = briefError(e) }
finally {
  releaseSSE?.()
  try {
    for (const req of requests) { req.setTimeout(0); if (!req.closed) req.destroy() }
    http.globalAgent.destroy()
    for (const s of sockets) if (!s.destroyed) s.destroy()
    for (const s of servers) if (s.listening) s.close()
    await Promise.allSettled(work)
    if (owned) await owned.runtime.close()
    // Observe actual close events, not response end, observer deadlines or arbitrary sleeps.
    await Promise.all(closePromises)
  } catch (e) { cleanupError = briefError(e) }
}
const resources = {
  owners: owned ? 1 : 0, ownerPhase: owned?.runtime.status().phase ?? null,
  publicDBs: owned ? 1 : 0, publicDBsClosed: !db || db.open === false,
  fileHandles: handles.length, openHandles: handles.filter(h => h.fd !== -1).length, privateTrips,
  modelsAbsent: !llm || modelKeys.every(k => llm[k] === null),
  servers: servers.length, sockets: sockets.length, requests: requests.length,
  incoming: incoming.length, serverResponses: incoming.length, responses: clientResponses.length,
  serversClosed: servers.every(s => closed.has(s)), socketsClosed: sockets.every(s => closed.has(s)),
  requestsClosed: requests.every(r => closed.has(r)), responsesClosed: clientResponses.every(r => closed.has(r)),
  incomingClosed: incoming.every(({ req }) => closed.has(req)), serverResponsesClosed: incoming.every(({ res }) => closed.has(res)),
  agentSockets: http.globalAgent.totalSocketCount,
  agentActive: Object.keys(http.globalAgent.sockets).length,
  agentFree: Object.keys(http.globalAgent.freeSockets).length,
  agentPending: Object.keys(http.globalAgent.requests).length,
  timers: process.getActiveResourcesInfo().filter(name => name === 'Timeout').length,
}
resources.closed = (!owned || resources.ownerPhase === 'closed') && resources.publicDBsClosed && resources.openHandles === 0 &&
  ['serversClosed', 'socketsClosed', 'requestsClosed', 'responsesClosed', 'incomingClosed', 'serverResponsesClosed'].every(k => resources[k]) &&
  resources.agentSockets === 0 && resources.agentActive === 0 && resources.agentFree === 0 && resources.agentPending === 0
const require = createRequire(import.meta.url)
if (process.env.DHAKIRA_RESPONSE_DEPS) for (const path of Object.keys(require.cache)) fss.appendFileSync(process.env.DHAKIRA_RESPONSE_DEPS, JSON.stringify({ kind: 'cjs', path }) + '\n')
const result = { mode, error, cleanupError, assertions, resources, rows }
process.exitCode = error || cleanupError || !resources.closed ? 1 : 0
if (process.send) process.send(result, () => process.disconnect())
else console.log(JSON.stringify(result))
