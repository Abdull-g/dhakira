// Executed only by the registered test's isolated Node child, never by collection.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, request, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { connect, type Socket } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

type Snapshot = {
  handles: { fd: number; closed: boolean }[]
  directories: { closed: boolean }[]
  owners: { phase: string; pending: string[] }[]
  publicDB: { open: boolean }[]
  servers: { closed: boolean }[]
  sockets: { close: boolean }[]
  messages: { close: boolean; kind: string }[]
  timers: { destroyed: boolean }[]
  unhandled: unknown[]
  events: { n: number; kind: string; id?: number }[]
}
type Observer = {
  root: string
  snapshot(): Snapshot
  waitForTimers(): Promise<void>
  recordModule(path: string, kind: string): void
  finish(extra: Record<string, unknown>): unknown
}
const require = createRequire(import.meta.url)
const obs = require('../helpers/owner-privacy-activation-proof-resources.cjs') as Observer
const root = obs.root
const mode = process.argv[2]
assert(
  ['early', 'chunked', 'timeout', 'abort', 'closed-race', 'keepalive', 'caller'].includes(mode),
)
obs.recordModule(fileURLToPath(import.meta.url), 'native fixture entry')
obs.recordModule(
  fileURLToPath(new URL('../../src/dashboard/request-body.ts', import.meta.url)),
  'actual production import',
)
const { API_BODY_TIMEOUT_MS, MAX_API_BODY_BYTES, readBody, RequestBodyError } = await import(
  '../../src/dashboard/request-body.ts'
)
const lifecycle = mode === 'caller' ? await import('../../src/dashboard/lifecycle-api.ts') : null
if (lifecycle)
  obs.recordModule(
    fileURLToPath(new URL('../../src/dashboard/lifecycle-api.ts', import.meta.url)),
    'actual shared caller import',
  )

type Check = { name: string; ok: boolean; message?: string }
const checks: Check[] = []
function check(name: string, fn: () => void): void {
  try {
    fn()
    checks.push({ name, ok: true })
  } catch (error) {
    checks.push({ name, ok: false, message: String(error) })
  }
}
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((yes) => {
    resolve = yes
  })
  return { promise, resolve }
}
async function bounded<T>(promise: Promise<T>, label: string, ms = 18_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('UNEXPLAINED_DEADLINE ' + label)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
const turn = () => new Promise<void>((resolve) => setImmediate(resolve))
const tasks: Promise<unknown>[] = []
const clients = new Set<Socket>()
const serverSockets = new Set<Socket>()
const failures: string[] = []
const forcedCleanup: string[] = []
const entered = gate()
type Listener = (...args: unknown[]) => void
type Registration = { target: IncomingMessage | Socket; event: string | symbol; listener: Listener }
type Exchange = {
  req: IncomingMessage
  res: ServerResponse
  close: boolean
  end: boolean
  aborted: boolean
  responseClose: boolean
  finish: boolean
  socketClose: boolean
  owned: Registration[]
  stopObserving(): void
  status?: number
  bodyBytes?: number
  bodyError?: number
}
const exchanges: Exchange[] = []
function at(index: number): Exchange {
  const row = exchanges.at(index)
  assert(row)
  return row
}
function observe(req: IncomingMessage, res: ServerResponse): Exchange {
  const owned: Registration[] = []
  const collect =
    (target: IncomingMessage | Socket) => (event: string | symbol, listener: Listener) => {
      // Record exact function identities registered by the reader; Node and harness listeners stay alone.
      if (new Error().stack?.includes('/src/dashboard/request-body.ts:'))
        owned.push({ target, event, listener })
    }
  const rq = collect(req),
    sk = collect(req.socket)
  req.on('newListener', rq)
  req.socket.on('newListener', sk)
  const row: Exchange = {
    req,
    res,
    close: false,
    end: false,
    aborted: false,
    responseClose: false,
    finish: false,
    socketClose: req.socket.closed,
    owned,
    stopObserving() {
      req.off('newListener', rq)
      req.socket.off('newListener', sk)
    },
  }
  req.once('close', () => {
    row.close = true
  })
  req.once('end', () => {
    row.end = true
  })
  req.once('aborted', () => {
    row.aborted = true
  })
  // No extra request error consumer: the real reader must consume abort's native late error.
  res.once('close', () => {
    row.responseClose = true
  })
  res.once('finish', () => {
    row.finish = true
  })
  req.socket.once('close', () => {
    row.socketClose = true
  })
  exchanges.push(row)
  return row
}
function leftovers(row: Exchange): number {
  return row.owned.filter(({ target, event, listener }) =>
    target.listeners(event).includes(listener),
  ).length
}
function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text),
  })
  res.end(text)
}
const server = createServer((req, res) => {
  const row = observe(req, res)
  const task = (async () => {
    if (mode === 'closed-race') {
      sendJson(res, 200, { alreadySent: true })
      await once(req.socket, 'close')
      assert.equal(req.socket.closed, true)
      try {
        await readBody(req)
        throw new Error('expected declared overflow')
      } catch (error) {
        assert(error instanceof RequestBodyError)
        row.bodyError = error.statusCode
      }
      return
    }
    entered.resolve()
    if (lifecycle) {
      assert.equal(await lifecycle.handleLifecycleApi(req, res, join(root, 'unused-wallet')), true)
      return
    }
    try {
      const text = await readBody(req)
      row.bodyBytes = Buffer.byteLength(text)
      sendJson(res, 200, { bytes: row.bodyBytes, ...(row.bodyBytes < 100 ? { text } : {}) })
    } catch (error) {
      if (!(error instanceof RequestBodyError)) throw error
      row.bodyError = error.statusCode
      if (!res.destroyed) sendJson(res, error.statusCode, { error: error.message })
    }
  })()
  tasks.push(task)
  void task.catch((error: unknown) => {
    failures.push(String(error))
    if (!res.destroyed) res.destroy()
  })
})
server.on('connection', (socket) => {
  serverSockets.add(socket)
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const address = server.address()
assert(address && typeof address === 'object')
const port = address.port

type Response = { status: number; text: string; complete: boolean; bytes: number; closed: boolean }
async function exchange(
  headers: Record<string, string>,
  body: string | Buffer,
  end = true,
): Promise<Response> {
  let value: Response | undefined
  const done = gate()
  const client = request(
    {
      host: '127.0.0.1',
      port,
      path: lifecycle ? '/api/lifecycle/preview' : '/',
      method: 'POST',
      agent: false,
      headers: { Connection: 'close', 'X-Dhakira-Client': 'cli', ...headers },
    },
    (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.once('error', (error) => failures.push(String(error)))
      res.once('end', () => {
        value = {
          status: Number(res.statusCode),
          text: Buffer.concat(chunks).toString(),
          complete: res.complete,
          bytes: Buffer.concat(chunks).length,
          closed: false,
        }
      })
      res.once('close', () => {
        if (value) value.closed = true
      })
    },
  )
  client.once('socket', (socket) => clients.add(socket))
  client.once('error', (error) => failures.push(String(error)))
  client.once('close', () => done.resolve())
  if (end) client.end(body)
  else client.write(body) // Deliberately no end and no remainder: the reader must reject immediately.
  await bounded(done.promise, 'client response/socket close')
  await turn()
  assert(value, 'complete response reached the native client')
  assert.equal(value.complete, true)
  assert.equal(value.closed, true)
  return value
}
async function healthy(): Promise<void> {
  const text = '{"text":"ذاكرة"}'
  const response = await exchange({ 'Content-Length': String(Buffer.byteLength(text)) }, text)
  check('complete healthy UTF8 body and response', () => {
    assert.equal(response.status, 200)
    assert.deepEqual(JSON.parse(response.text), { bytes: Buffer.byteLength(text), text })
    const row = at(-1)
    assert.equal(row.req.complete, true)
    assert.equal(row.end, true)
    assert.equal(row.close, true)
  })
}
async function keepalive(): Promise<void> {
  const socket = connect({ host: '127.0.0.1', port })
  clients.add(socket)
  let clientClosed = false
  socket.once('close', () => {
    clientClosed = true
  })
  const closed = once(socket, 'close')
  const replies: { status: number; body: string }[] = []
  let pending = Buffer.alloc(0)
  let waiting: ReturnType<typeof gate> | undefined
  socket.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk])
    assert(pending.length < 16_384, 'only finite response bytes are buffered by client')
    for (;;) {
      const split = pending.indexOf('\r\n\r\n')
      if (split < 0) break
      const header = pending.subarray(0, split).toString()
      const length = Number(/content-length:\s*(\d+)/i.exec(header)?.[1])
      assert(Number.isSafeInteger(length))
      if (pending.length < split + 4 + length) break
      replies.push({
        status: Number(/^HTTP\/1\.1 (\d+)/.exec(header)?.[1]),
        body: pending.subarray(split + 4, split + 4 + length).toString(),
      })
      pending = pending.subarray(split + 4 + length)
      waiting?.resolve()
    }
  })
  async function reply(index: number) {
    if (replies.length <= index) {
      waiting = gate()
      await bounded(waiting.promise, 'keepalive response ' + index)
      waiting = undefined
    }
    assert(replies[index])
    return replies[index]
  }
  function header(length: number, close = false) {
    return (
      'POST / HTTP/1.1\r\nHost: 127.0.0.1:' +
      port +
      '\r\nContent-Length: ' +
      length +
      '\r\nConnection: ' +
      (close ? 'close' : 'keep-alive') +
      '\r\n\r\n'
    )
  }
  await once(socket, 'connect')
  socket.write(header(MAX_API_BODY_BYTES + 1) + 'x')
  assert.equal((await reply(0)).status, 413)
  const rejected = exchanges[0]
  assert(rejected)
  check('early413 flushes while rejected request and transport are still live', () => {
    assert.equal(rejected.req.complete, false)
    assert.equal(rejected.req.destroyed, false)
    assert.equal(rejected.req.socket.destroyed, false)
    assert.equal(clientClosed, false)
    assert.equal(rejected.req.listenerCount('data'), 0)
  })
  const ended = once(rejected.req, 'end')
  socket.write(Buffer.alloc(MAX_API_BODY_BYTES, 'x'))
  await bounded(ended, 'discarded request ends on live transport')
  await turn()
  check('discarded-complete body releases own listeners without killing keepalive', () => {
    assert.equal(rejected.req.complete, true)
    assert.equal(rejected.close, true)
    assert.equal(leftovers(rejected), 0)
    assert.equal(rejected.req.socket.destroyed, false)
  })
  const utf8 = Buffer.from('ذاكرة🙂')
  socket.write(header(utf8.length))
  socket.write(utf8.subarray(0, 1))
  await turn()
  socket.write(utf8.subarray(1))
  const second = await reply(1)
  check('split UTF8 bytes decoded only after complete successor', () => {
    assert.equal(second.status, 200)
    assert.deepEqual(JSON.parse(second.body), { bytes: utf8.length, text: utf8.toString() })
    assert.equal(at(1).req.socket, rejected.req.socket)
  })
  socket.write(header(MAX_API_BODY_BYTES, true))
  socket.write(Buffer.alloc(MAX_API_BODY_BYTES, 'a'))
  const third = await reply(2)
  await bounded(closed, 'keepalive client close after final full request')
  check('exact limit accepted after rejection on the same socket', () => {
    assert.equal(third.status, 200)
    assert.deepEqual(JSON.parse(third.body), { bytes: MAX_API_BODY_BYTES })
    assert.equal(at(2).req.socket, rejected.req.socket)
    assert.equal(clientClosed, true)
    assert.equal(pending.length, 0)
  })
}

try {
  if (mode === 'early') {
    await healthy()
    const response = await exchange(
      { 'Content-Length': String(MAX_API_BODY_BYTES + 1) },
      'x',
      false,
    )
    check('declared overflow sends complete413 after header/prefix only', () => {
      assert.equal(response.status, 413)
      assert.deepEqual(JSON.parse(response.text), { error: 'Request body exceeds 1 MiB' })
      assert.equal(at(1).req.complete, false)
    })
  } else if (mode === 'chunked') {
    const response = await exchange(
      { 'Transfer-Encoding': 'chunked' },
      Buffer.alloc(MAX_API_BODY_BYTES + 1),
      false,
    )
    check('chunked overflow sends complete413 before terminating chunk', () => {
      assert.equal(response.status, 413)
      assert.deepEqual(JSON.parse(response.text), { error: 'Request body exceeds 1 MiB' })
      assert.equal(at(0).req.complete, false)
    })
  } else if (mode === 'timeout') {
    const started = performance.now()
    const response = await exchange({ 'Content-Length': '10' }, 'x', false)
    check('real unchanged10s body deadline sends complete408', () => {
      assert.equal(response.status, 408)
      assert.deepEqual(JSON.parse(response.text), { error: 'Request body timed out' })
      assert(performance.now() - started >= API_BODY_TIMEOUT_MS - 20)
      assert.equal(at(0).req.complete, false)
    })
  } else if (mode === 'abort') {
    const client = request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      agent: false,
      headers: { 'Content-Length': '10' },
    })
    client.once('socket', (socket) => clients.add(socket))
    client.on('error', () => {}) // Client ECONNRESET is expected; no server request error substitute.
    const closed = new Promise<void>((resolve) => client.once('close', resolve))
    client.write('x')
    await bounded(entered.promise, 'reader entered before peer abort')
    client.destroy()
    await bounded(closed, 'aborted client closes')
    await turn()
    await Promise.all(tasks)
    check('native abort rejects400 and consumes the following native error', () => {
      assert.equal(at(0).bodyError, 400)
      assert.equal(at(0).aborted, true)
      const events = obs.snapshot().events
      const aborted = events.find((event) => event.kind === 'server-request-aborted')
      assert(aborted)
      assert(
        events.some(
          (event) =>
            event.kind === 'server-request-error' && event.id === aborted.id && event.n > aborted.n,
        ),
      )
    })
  } else if (mode === 'closed-race') {
    const response = await exchange(
      { 'Content-Length': String(MAX_API_BODY_BYTES + 1) },
      'x',
      false,
    )
    check('already-closed transport still preserves its completed response', () => {
      assert.equal(response.status, 200)
      assert.deepEqual(JSON.parse(response.text), { alreadySent: true })
      assert.equal(at(0).bodyError, 413)
    })
  } else if (mode === 'keepalive') await keepalive()
  else if (mode === 'caller') {
    const oversized = await exchange(
      { 'Content-Length': String(MAX_API_BODY_BYTES + 1) },
      'x',
      false,
    )
    const malformed = await exchange({ 'Content-Length': '1' }, '{')
    check(
      'actual lifecycle shared caller preserves413 invalid_body and400 invalid_json mapping',
      () => {
        assert.equal(oversized.status, 413)
        assert.deepEqual(JSON.parse(oversized.text), {
          ok: false,
          code: 'invalid_body',
          error: 'Request body exceeds 1 MiB',
        })
        assert.equal(malformed.status, 400)
        assert.deepEqual(JSON.parse(malformed.text), {
          ok: false,
          code: 'invalid_json',
          error: 'Request must contain valid JSON.',
        })
      },
    )
  }
} catch (error) {
  failures.push(error instanceof Error ? (error.stack ?? error.message) : String(error))
} finally {
  // Failure-only cleanup cannot turn a failed observation into a pass.
  for (const socket of clients)
    if (!socket.destroyed) {
      forcedCleanup.push('client')
      socket.destroy()
    }
  for (const socket of serverSockets)
    if (!socket.destroyed) {
      forcedCleanup.push('server socket')
      socket.destroy()
    }
  await bounded(
    new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    ),
    'server close',
  )
  await Promise.allSettled(tasks)
  await turn()
  await turn()
}
for (const [index, row] of exchanges.entries()) {
  check('request ' + index + ' has actual close/destroy after transport closure', () => {
    assert.equal(row.socketClose, true)
    assert.equal(row.req.socket.closed, true)
    assert.equal(row.req.socket.destroyed, true)
    assert.equal(row.close, true)
    assert.equal(row.req.closed, true)
    assert.equal(row.req.destroyed, true)
  })
  check('request ' + index + ' releases only reader-owned listeners and response closes', () => {
    assert.equal(leftovers(row), 0)
    assert.equal(row.req.listenerCount('data'), 0)
    assert.equal(row.responseClose, true)
    assert.equal(row.res.destroyed, true)
    if (mode !== 'abort') {
      assert.equal(row.finish, true)
      assert.equal(row.res.writableFinished, true)
    }
  })
  row.stopObserving()
}
await obs.waitForTimers()
await turn()
const snapshot = obs.snapshot()
check('all observed native resources settled before process disposal', () => {
  assert(snapshot.handles.every((value) => value.closed && value.fd === -1))
  assert(snapshot.directories.every((value) => value.closed))
  assert(snapshot.owners.every((value) => value.phase === 'closed' && value.pending.length === 0))
  assert(snapshot.publicDB.every((value) => !value.open))
  assert(snapshot.servers.every((value) => value.closed))
  assert(snapshot.sockets.every((value) => value.close))
  assert(snapshot.messages.every((value) => value.close))
  assert(snapshot.timers.every((value) => value.destroyed))
  assert.equal(snapshot.unhandled.length, 0)
  assert.equal(forcedCleanup.length, 0)
  assert.equal(failures.length, 0)
})
const result = {
  mode,
  checks,
  failures,
  forcedCleanup,
  exchanges: exchanges.map((row) => ({
    complete: row.req.complete,
    destroyed: row.req.destroyed,
    closed: row.req.closed,
    close: row.close,
    end: row.end,
    aborted: row.aborted,
    responseClose: row.responseClose,
    finish: row.finish,
    socketClose: row.socketClose,
    readableLength: row.req.readableLength,
    bodyError: row.bodyError,
    ownedRegistrations: row.owned.length,
    ownedRemaining: leftovers(row),
    remainingListeners: row.req
      .eventNames()
      .map((event) => [String(event), row.req.listenerCount(event)]),
  })),
  ok: checks.every((value) => value.ok) && failures.length === 0,
}
writeFileSync(join(root, 'result.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
obs.finish({
  mode,
  checkResults: checks,
  scope:
    'Native reader/shared caller; no owner, DB, models or private state required. Observer is not exhaustive OS/GC proof.',
})
console.log(JSON.stringify(result))
process.exitCode = result.ok ? 0 : 1
