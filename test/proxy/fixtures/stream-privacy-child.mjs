import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'

const [mode, wallet] = process.argv.slice(2)
const nativeOpen = fs.open.bind(fs),
  nativeStat = fs.lstat.bind(fs)
const handles = [],
  sockets = new Set(),
  clients = [],
  clientRecords = [],
  handlers = new Set(),
  handlerFailures = []
let tripwires = 0,
  owner,
  other,
  server,
  error = null,
  requests = 0,
  checked = 0
fs.open = async (...args) => {
  const path = String(args[0])
  if (path === wallet || path.startsWith(wallet + '/')) {
    const [a, b] = await Promise.all([
      nativeStat(path).catch(() => null),
      nativeStat(join(wallet, '.wallet-runtime-lease/owner.sqlite')).catch(() => null),
    ])
    if (
      path.includes('/.wallet-runtime-lease/') ||
      (a && b && a.dev === b.dev && a.ino === b.ino)
    ) {
      tripwires++
      throw new Error('private inode tripwire')
    }
    const h = await nativeOpen(...args)
    handles.push(h)
    return h
  }
  return nativeOpen(...args)
}
syncBuiltinESMExports()
const { openWalletRuntime } = await import('../../../src/store/wallet-runtime.ts')
const { readOwnerPrivacy, previewOwnerPrivacy, commitOwnerPrivacy } = await import(
  '../../../src/store/owner-privacy.ts'
)
const { admitRecallPrivacy, preparePrivacyDelivery } = await import(
  '../../../src/injection/privacy.ts'
)
const { forwardRequest } = await import('../../../src/proxy/stream.ts')
const scope = {
  projectId: 'explicit:delivery',
  projectSource: 'explicit',
  tool: 'codex',
  nativeSessionId: 'delivery-test',
}
let raw = Buffer.from('raw-user'),
  proposed = Buffer.from('raw-user + synthetic-memory'),
  token
const nativeRequest = http.request
async function preview(enabled) {
  const snapshot = await readOwnerPrivacy(owner)
  return previewOwnerPrivacy(owner, {
    expectedRevision: snapshot.revision,
    change: { kind: 'set-paused', enabled },
  })
}
function commit(p) {
  return commitOwnerPrivacy(owner, {
    operationId: p.operationId,
    previewDigest: p.previewDigest,
    expectedRevision: p.expectedRevision,
    confirmation: 'apply',
  })
}
async function change(enabled) {
  assert.equal((await commit(await preview(enabled))).state, 'complete')
}
let expected,
  incoming = []
async function send(guard = { prepared: token, originalBody: raw }, alter) {
  const opts = {
    url: 'http://127.0.0.1:' + server.address().port + '/chat?delivery=1',
    method: 'POST',
    headers: {
      'content-length': String(proposed.length),
      authorization: 'synthetic-auth',
      connection: 'close',
    },
    body: proposed,
  }
  if (mode.startsWith('expect-')) opts.headers.Expect = '100-continue'
  if (guard !== 'none') opts.privacyDelivery = guard
  if (alter) alter(opts)
  const response = await forwardRequest(opts)
  assert.equal(response.statusCode, 201)
  assert.equal(response.headers['x-test-response'], 'normal')
  const chunks = []
  for await (const chunk of response) chunks.push(chunk)
  assert.equal(Buffer.concat(chunks).toString(), 'normal-response')
  const observed = incoming.shift()
  assert.equal(observed.body, expected)
  assert.equal(observed.length, String(Buffer.byteLength(expected)))
  assert.equal(observed.transfer, undefined)
  assert.equal(observed.expect, mode.startsWith('expect-') ? '100-continue' : undefined)
  assert.equal(observed.auth, 'synthetic-auth')
  checked++
}
try {
  await fs.writeFile(join(wallet, 'config.yaml'), 'incognito: false\n')
  owner = await openWalletRuntime(wallet)
  server = http.createServer((req, res) => {
    requests++
    const task = (async () => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      incoming.push({
        body: Buffer.concat(chunks).toString(),
        length: req.headers['content-length'],
        transfer: req.headers['transfer-encoding'],
        expect: req.headers.expect,
        auth: req.headers.authorization,
      })
      res.writeHead(201, { 'x-test-response': 'normal', connection: 'close' })
      res.end('normal-response')
    })()
    handlers.add(task)
    void task
      .catch((e) => {
        handlerFailures.push(e.code ?? e.name)
        res.destroy()
      })
      .finally(() => handlers.delete(task))
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  http.request = (...args) => {
    const req = nativeRequest(...args)
    const record = { req, closed: false }
    clientRecords.push(record)
    clients.push(
      new Promise((resolve) =>
        req.once('close', () => {
          record.closed = true
          resolve()
        }),
      ),
    )
    return req
  }
  const trackingRequest = http.request
  let deferredSend, prepareContext
  await owner.run(mode, async () => {
    if (mode === 'empty-original') raw = Buffer.alloc(0)
    const context = await admitRecallPrivacy(owner, scope)
    prepareContext = context
    if (mode === 'scope-copy') scope.nativeSessionId = 'mutated-after-admission'
    if (mode === 'buffer-valueof') {
      raw.valueOf = proposed.valueOf = () => {
        throw new Error('must not coerce body')
      }
      Object.defineProperty(raw, 'length', {
        get() {
          throw new Error('must not read caller length')
        },
      })
    }
    if (mode === 'context-clone' || mode === 'context-forge') {
      assert.equal(
        preparePrivacyDelivery(mode === 'context-clone' ? { ...context } : {}, raw, proposed),
        undefined,
      )
    }
    if (mode === 'prepare-paused' || mode === 'prepare-aba') {
      await change(true)
      if (mode === 'prepare-aba') await change(false)
    }
    if (mode === 'prepare-closed' || mode === 'prepare-cross-owner' || mode === 'prepare-stale') {
      expected = raw.toString()
      if (mode === 'prepare-stale') {
        let release
        const gate = new Promise((r) => {
          release = r
        })
        deferredSend = {
          release,
          done: gate.then(async () => {
            token = preparePrivacyDelivery(context, raw, proposed)
            assert.equal(token, undefined)
            await send()
          }),
        }
      }
      return
    }
    token = preparePrivacyDelivery(context, raw, proposed)
    if (!mode.startsWith('prepare-')) assert.ok(token)
    else assert.equal(token, undefined)
    expected = proposed.toString()
    if (
      mode === 'pause' ||
      mode === 'expect-paused' ||
      mode === 'aba' ||
      mode.startsWith('prepare-') ||
      mode === 'empty-original'
    ) {
      if (!mode.startsWith('prepare-')) await change(true)
      if (mode === 'aba') await change(false)
      expected = raw.toString()
    }
    if (mode === 'forged' || mode === 'cloned') {
      token = mode === 'forged' ? {} : { ...token }
      expected = raw.toString()
    }
    if (mode === 'proposed-tamper') {
      proposed.fill(88)
      expected = raw.toString()
    }
    if (mode === 'raw-tamper') {
      raw.fill(89)
      expected = raw.toString()
    }
    if (mode === 'mismatched-request') {
      raw = Buffer.from('other-user')
      proposed = Buffer.from('other-memory')
      expected = raw.toString()
    }
    if (
      [
        'factory-cut',
        'header-getter-cut',
        'end-getter-cut',
        'expect-factory-cut',
        'expect-end-getter-cut',
      ].includes(mode)
    ) {
      const p = await preview(true)
      let committing
      const cut = () => {
        committing = commit(p)
      }
      expected = raw.toString()
      if (mode === 'factory-cut' || mode === 'expect-factory-cut')
        http.request = (...args) => {
          const req = trackingRequest(...args)
          cut()
          return req
        }
      if (mode === 'end-getter-cut' || mode === 'expect-end-getter-cut')
        http.request = (...args) => {
          const req = trackingRequest(...args)
          const end = req.end
          Object.defineProperty(req, 'end', {
            get() {
              cut()
              return end
            },
          })
          return req
        }
      await send(
        undefined,
        mode === 'header-getter-cut'
          ? (opts) => {
              Object.defineProperty(opts.headers, 'x-reentrant', {
                enumerable: true,
                get() {
                  cut()
                  return 'stable'
                },
              })
            }
          : undefined,
      )
      assert.equal((await committing).state, 'complete')
      http.request = trackingRequest
      return
    }
    if (mode === 'factory-tamper') {
      http.request = (...args) => {
        const req = trackingRequest(...args)
        raw.fill(89)
        proposed.fill(88)
        return req
      }
    }
    if (
      mode === 'closed' ||
      mode === 'outside-activity' ||
      mode === 'cross-owner' ||
      mode === 'stale-activity'
    ) {
      expected = raw.toString()
      if (mode === 'stale-activity') {
        let release
        const gate = new Promise((r) => {
          release = r
        })
        deferredSend = { release, done: gate.then(() => send()) }
      }
      return
    }
    if (mode === 'malformed' || mode === 'null-guard') {
      await assert.rejects(
        send(mode === 'null-guard' ? null : { prepared: token }),
        /Invalid privacy delivery/,
      )
      assert.equal(requests, 0)
      return
    }
    if (mode === 'end-getter-throws' || mode === 'end-call-throws') {
      http.request = (...args) => {
        const req = trackingRequest(...args)
        if (mode === 'end-getter-throws')
          Object.defineProperty(req, 'end', {
            get() {
              throw new Error('synthetic-send-failure')
            },
          })
        else
          req.end = () => {
            throw new Error('synthetic-send-failure')
          }
        return req
      }
      await assert.rejects(send(), /synthetic-send-failure/)
      assert.equal(clientRecords.length, 1)
      assert.ok(
        clientRecords.every((c) => c.req.destroyed),
        'product must destroy native request before rejecting',
      )
      assert.ok(
        clientRecords.every((c) => c.closed),
        'product must observe actual close before rejecting',
      )
      assert.equal(requests, 0)
      return
    }
    if (mode === 'context-reuse')
      assert.equal(preparePrivacyDelivery(context, raw, proposed), undefined)
    await send(
      mode === 'no-guard' || mode === 'expect-legacy' ? 'none' : undefined,
      mode === 'framing'
        ? (opts) => {
            delete opts.headers['content-length']
            opts.headers['Content-Length'] = '999'
            opts.headers['Transfer-Encoding'] = 'chunked'
          }
        : mode === 'body-getter'
          ? (opts) => {
              let reads = 0
              Object.defineProperty(opts, 'body', {
                get() {
                  reads++
                  assert.equal(reads, 1)
                  return proposed
                },
              })
            }
          : undefined,
    )
    if (mode === 'reuse') {
      expected = raw.toString()
      await send()
    }
  })
  if (mode === 'prepare-closed') {
    await owner.close()
    token = preparePrivacyDelivery(prepareContext, raw, proposed)
    assert.equal(token, undefined)
    await send()
  }
  if (mode === 'closed') {
    await owner.close()
    await send()
    assert.equal(preparePrivacyDelivery(prepareContext, raw, proposed), undefined)
  }
  if (mode === 'outside-activity') await send()
  if (mode === 'stale-activity' || mode === 'prepare-stale') {
    deferredSend.release()
    await deferredSend.done
  }
  if (mode === 'cross-owner' || mode === 'prepare-cross-owner') {
    const dir = join(wallet, 'other')
    await fs.mkdir(dir)
    await fs.writeFile(join(dir, 'config.yaml'), 'incognito: false\n')
    other = await openWalletRuntime(dir)
    await other.run('different-owner', () => {
      if (mode === 'prepare-cross-owner') {
        token = preparePrivacyDelivery(prepareContext, raw, proposed)
        assert.equal(token, undefined)
      }
      return send()
    })
  }
  assert.equal(
    requests,
    ['malformed', 'null-guard', 'end-getter-throws', 'end-call-throws'].includes(mode)
      ? 0
      : mode === 'reuse'
        ? 2
        : 1,
  )
  assert.equal(checked, requests)
  assert.equal(handlerFailures.length, 0)
} catch (e) {
  error = { name: e.name, message: e.message }
} finally {
  http.request = nativeRequest
  await other?.close()
  await owner?.close()
  // Test cleanup is separate from assertions about the product's own close.
  for (const c of clientRecords) c.req.destroy()
  if (server) {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
  await Promise.all(clients)
  await Promise.allSettled([...handlers])
  await new Promise((resolve) => setImmediate(resolve))
}
process.send({
  mode,
  error,
  requests,
  checked,
  handleCount: handles.length,
  openHandles: handles.filter((h) => h.fd >= 0).length,
  runtimePhase: owner?.status().phase,
  sockets: sockets.size,
  tripwires,
  closedClients: clientRecords.filter((c) => c.closed).length,
  handlerFailures,
})
process.once('message', () => process.exit(error ? 1 : 0))
