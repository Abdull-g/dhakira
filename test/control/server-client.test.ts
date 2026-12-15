import { randomBytes } from 'node:crypto'
import { chmod, link, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { type AddressInfo, connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ControlClientError,
  queryDaemonControl,
  sendControlRequest,
  stopDaemon,
} from '../../src/control/client.ts'
import {
  type DiscoveredControl,
  discoverControl,
  publishControlEndpoint,
} from '../../src/control/discovery.ts'
import {
  CONTROL_FILE,
  CONTROL_MAX_BYTES,
  type ControlIdentity,
  makeControlRequest,
} from '../../src/control/protocol.ts'
import { type DaemonControl, startDaemonControl } from '../../src/control/server.ts'
import {
  inspectWalletRuntime,
  openWalletRuntime,
  type WalletRuntime,
  withWalletActivity,
  WalletRuntimeError,
} from '../../src/store/wallet-runtime.ts'

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
let wallet: string,
  runtime: WalletRuntime,
  control: DaemonControl | undefined,
  identity: ControlIdentity
let extras: Array<() => Promise<void>>
async function start(options: Partial<Parameters<typeof startDaemonControl>[1]> = {}) {
  control = await startDaemonControl(runtime, { shutdown: () => runtime.close(), ...options })
  const state = await inspectWalletRuntime(wallet)
  if (!state.owner) throw new Error('expected owner')
  return { discovered: await discoverControl(wallet, state.owner), owner: state.owner }
}
beforeEach(async () => {
  wallet = await mkdtemp(join(tmpdir(), 'control-boundary-'))
  runtime = await openWalletRuntime(wallet, { mode: 'daemon' })
  identity = runtime.captureControlIdentity()
  control = undefined
  extras = []
})
afterEach(async () => {
  for (const cleanup of extras) await cleanup()
  await control?.close()
  await runtime.close({ timeoutMs: 100 }).catch(() => {})
  await rm(wallet, { recursive: true, force: true })
  vi.restoreAllMocks()
})
function body(action: 'status' | 'stop' = 'stop', id = identity): string {
  return JSON.stringify(makeControlRequest(id, action, randomBytes(32).toString('hex')))
}
function raw(
  options: {
    path?: string
    method?: string
    headers?: Record<string, string | undefined>
    body?: string
  } = {},
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = options.body ?? body()
    const req = request(
      {
        hostname: '127.0.0.1',
        port: control?.port,
        path: options.path ?? '/control',
        method: options.method ?? 'POST',
        agent: false,
        headers: {
          'Content-Type': 'application/json',
          'X-Dhakira-Client': 'cli',
          Connection: 'close',
          ...options.headers,
        },
      },
      (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          text += chunk
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }))
      },
    )
    req.on('error', reject)
    req.end(payload)
  })
}

describe('private owner-executed loopback control', () => {
  it('reserves endpoint publication before drain and never rewrites discovery after release', async () => {
    const publishing = publishControlEndpoint(runtime, identity, 12345)
    expect(runtime.status().pending).toContain('startup:control-discovery')
    const closing = runtime.close()
    await publishing
    await closing
    const saved = await readFile(join(wallet, CONTROL_FILE), 'utf8')
    await expect(publishControlEndpoint(runtime, identity, 12346)).rejects.toMatchObject({
      code: 'WALLET_ADMISSION_CLOSED',
    })
    expect(await readFile(join(wallet, CONTROL_FILE), 'utf8')).toBe(saved)
  })
  it('authenticates locally expected generation without sending or reflecting its nonce', async () => {
    const { owner } = await start()
    const receipt = await queryDaemonControl(wallet, owner)
    expect(receipt).toMatchObject({
      state: 'running',
      ownership: 'held',
      processExit: 'unverified',
      maintenance: false,
    })
    expect(body()).not.toContain(identity.nonce)
    expect(JSON.stringify(receipt)).not.toContain(identity.nonce)
    expect(await readFile(join(wallet, CONTROL_FILE), 'utf8')).not.toContain(identity.nonce)
    expect(JSON.stringify(runtime.status())).not.toContain(identity.nonce)
  })
  it('cannot create a second shutdown executor for the same captured generation', async () => {
    await start()
    const saved = await readFile(join(wallet, CONTROL_FILE), 'utf8')
    await expect(
      startDaemonControl(runtime, { shutdown: () => runtime.close() }),
    ).rejects.toMatchObject({ code: 'WALLET_RUNTIME_CONTEXT_EXPIRED' })
    expect(await readFile(join(wallet, CONTROL_FILE), 'utf8')).toBe(saved)
    expect(runtime.status().phase).toBe('open')
  })
  it('cuts new roots synchronously and does not wait for its own request', async () => {
    const { owner } = await start()
    const result = await stopDaemon(wallet, owner)
    expect(result).toMatchObject({ requested: 'accepted', state: 'closed' })
    expect(runtime.status().phase).toBe('closed')
    await expect(runtime.run('late', async () => 'bad')).rejects.toMatchObject({
      code: 'WALLET_ADMISSION_CLOSED',
    })
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
    expect(await readFile(join(wallet, CONTROL_FILE), 'utf8')).not.toContain(identity.nonce)
  })
  it('returns requested, not closed, and retains an admitted job until actual completion', async () => {
    const wait = gate(),
      entered = gate()
    const job = runtime.run('late-native-job', async () => {
      entered.resolve()
      await wait.promise
    })
    extras.push(async () => {
      wait.resolve()
      await job
    })
    await entered.promise
    const { discovered } = await start()
    const accepted = await sendControlRequest(discovered, 'stop')
    expect(accepted).toMatchObject({
      state: 'requested',
      closure: 'unconfirmed',
      maintenance: false,
    })
    expect((await inspectWalletRuntime(wallet)).status).toBe('live')
    await expect(runtime.run('new-root', async () => {})).rejects.toMatchObject({
      code: 'WALLET_ADMISSION_CLOSED',
    })
    wait.resolve()
    await job
    await runtime.close()
    expect((await sendControlRequest(discovered, 'status')).state).toBe('closed')
  })
  it('escapes an inherited expired startup frame only for shutdown, not content work', async () => {
    const { owner } = await runtime.run('startup-control', () => start())
    expect((await stopDaemon(wallet, owner)).state).toBe('closed')
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
  })
  it('bounds concurrent replays to one shutdown, not a cache or drain queue per request', async () => {
    const held = gate(),
      entered = gate()
    const job = runtime.run('held', async () => {
      entered.resolve()
      await held.promise
    })
    extras.push(async () => {
      held.resolve()
      await job
    })
    await entered.promise
    const shutdown = vi.fn(() => runtime.close())
    const { discovered } = await start({ shutdown })
    const replies = await Promise.all(
      Array.from({ length: 12 }, () => sendControlRequest(discovered, 'stop')),
    )
    expect(replies.every((r) => r.state === 'requested')).toBe(true)
    expect(shutdown).toHaveBeenCalledOnce()
    expect(runtime.status().pending).toEqual(['held'])
    held.resolve()
    await job
    await runtime.close()
    expect((await sendControlRequest(discovered, 'stop')).state).toBe('closed')
    expect(shutdown).toHaveBeenCalledOnce()
  })
  it.each([
    'wallet',
    'nonce',
  ] as const)('rejects a wrong %s without invoking shutdown', async (part) => {
    const shutdown = vi.fn(() => runtime.close())
    await start({ shutdown })
    const bad =
      part === 'wallet'
        ? { ...identity, walletDir: identity.walletDir + '-other' }
        : { ...identity, nonce: 'f'.repeat(48) }
    expect((await raw({ body: body('stop', bad) })).status).toBe(403)
    expect(shutdown).not.toHaveBeenCalled()
    expect(runtime.status().phase).toBe('open')
  })
  it('never lets an old stop or closed receipt control a successor generation in the same wallet', async () => {
    const { discovered } = await start()
    await sendControlRequest(discovered, 'stop')
    await runtime.close()
    const next = await openWalletRuntime(wallet, { mode: 'daemon' })
    const nextControl = await startDaemonControl(next, { shutdown: () => next.close() })
    extras.push(async () => {
      await nextControl.close()
      await next.close()
    })
    const staleAtNewEndpoint = {
      ...discovered,
      endpoint: { ...discovered.endpoint, port: nextControl.port },
    }
    await expect(sendControlRequest(staleAtNewEndpoint, 'stop')).rejects.toBeInstanceOf(
      ControlClientError,
    )
    const oldReceipt = await sendControlRequest(discovered, 'stop')
    expect(oldReceipt).toMatchObject({
      state: 'closed',
      maintenance: false,
      processExit: 'unverified',
    })
    expect(next.status().phase).toBe('open')
    expect((await inspectWalletRuntime(wallet)).owner?.token).toBe(
      next.captureControlIdentity().nonce,
    )
  })
  it('rejects replaced ownership even when the request matches the old in-memory nonce', async () => {
    const shutdown = vi.fn(() => runtime.close())
    await start({ shutdown })
    const path = join(wallet, '.wallet-runtime.lock')
    const original = await readFile(path, 'utf8')
    const changed = JSON.parse(original)
    changed.token = 'e'.repeat(48)
    await writeFile(path, JSON.stringify(changed))
    expect((await raw()).status).toBe(409)
    expect(shutdown).not.toHaveBeenCalled()
    await writeFile(path, original)
  })
  it.each([
    { method: 'GET', expected: 405 },
    { method: 'OPTIONS', expected: 405 },
    { path: '/control?nonce=not-a-capability', expected: 404 },
    { path: '/api/memories', expected: 404 },
    { headers: { Host: 'evil.test' }, expected: 403 },
    { headers: { Origin: 'http://evil.test' }, expected: 403 },
    { headers: { Origin: 'null' }, expected: 403 },
    { headers: { 'Sec-Fetch-Site': 'cross-site' }, expected: 403 },
    { headers: { 'X-Dhakira-Client': 'dashboard' }, expected: 400 },
    { headers: { 'X-Dhakira-Client': '' }, expected: 403 },
    { headers: { 'Content-Type': 'text/plain' }, expected: 400 },
    { headers: { 'Content-Encoding': 'gzip' }, expected: 400 },
    { body: '[]', expected: 403 },
    { body: '{"action":"stop"}', expected: 403 },
    { body: 'broken', expected: 400 },
    { body: 'a'.repeat(CONTROL_MAX_BYTES + 1), expected: 413 },
    {
      body: 'a'.repeat(CONTROL_MAX_BYTES + 1),
      headers: { 'Transfer-Encoding': 'chunked' },
      expected: 400,
    },
    { headers: { 'X-Padding': 'x'.repeat(5000) }, expected: 431 },
    { headers: { 'Content-Length': '5000' }, expected: 413 },
  ])('rejects malformed method/route/header/body case %#', async ({ expected, ...options }) => {
    const shutdown = vi.fn(() => runtime.close())
    await start({ shutdown })
    expect((await raw(options)).status).toBe(expected)
    expect(shutdown).not.toHaveBeenCalled()
    expect(runtime.status().phase).toBe('open')
  })
  it('never executes an authenticated stop after its request expired inside owned-state validation', async () => {
    const held = gate(),
      entered = gate(),
      checked = gate()
    const shutdown = vi.fn(() => runtime.close())
    const { discovered } = await start({ requestTimeoutMs: 30, shutdown })
    const owned = runtime.assertOwned.bind(runtime)
    vi.spyOn(runtime, 'assertOwned').mockImplementation(async () => {
      entered.resolve()
      await held.promise
      await owned()
      checked.resolve()
    })
    extras.push(async () => {
      held.resolve()
    })
    const response = sendControlRequest(discovered, 'stop').catch((error: unknown) => error)
    await entered.promise
    expect(await response).toBeInstanceOf(ControlClientError)
    held.resolve()
    await checked.promise
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(shutdown).not.toHaveBeenCalled()
    expect(runtime.status().phase).toBe('open')
  })
  it('keeps a bounded control slot until actual assertion settlement, even after socket deadlines', async () => {
    const held = gate()
    const { discovered } = await start({ requestTimeoutMs: 30 })
    const owned = runtime.assertOwned.bind(runtime)
    let assertions = 0
    vi.spyOn(runtime, 'assertOwned').mockImplementation(async () => {
      assertions++
      await held.promise
      await owned()
    })
    extras.push(async () => {
      held.resolve()
    })
    for (let wave = 0; wave < 3; wave++)
      await Promise.allSettled(
        Array.from({ length: 12 }, () => sendControlRequest(discovered, 'status')),
      )
    expect(assertions).toBeGreaterThan(0)
    expect(assertions).toBeLessThanOrEqual(16)
    expect(runtime.status().phase).toBe('open')
    held.resolve()
  })
  it('bounds incomplete and trickled request lifetimes without scheduling a shutdown', async () => {
    const shutdown = vi.fn(() => runtime.close())
    await start({ shutdown, requestTimeoutMs: 30 })
    const started = Date.now()
    await new Promise<void>((resolve, reject) => {
      const socket = connect(control!.port, '127.0.0.1', () => {
        socket.write(
          'POST /control HTTP/1.1\r\nHost: 127.0.0.1:' +
            control!.port +
            '\r\nContent-Type: application/json\r\nX-Dhakira-Client: cli\r\nContent-Length: 500\r\n\r\n{',
        )
      })
      socket.on('data', () => {})
      socket.once('error', reject)
      socket.once('close', () => resolve())
    })
    expect(Date.now() - started).toBeLessThan(1000)
    expect(shutdown).not.toHaveBeenCalled()
  })
  it('also expires a connection that never finishes its HTTP headers', async () => {
    const shutdown = vi.fn(() => runtime.close())
    await start({ shutdown, requestTimeoutMs: 30 })
    const running = control
    if (!running) throw new Error('expected control')
    await new Promise<void>((resolve, reject) => {
      const socket = connect(running.port, '127.0.0.1', () => socket.write('POST /control HT'))
      socket.on('data', () => {})
      socket.once('error', reject)
      socket.once('close', () => resolve())
    })
    expect(shutdown).not.toHaveBeenCalled()
  })
  it('rejects duplicate Host/client headers rather than trusting normalized values', async () => {
    const shutdown = vi.fn(() => runtime.close())
    await start({ shutdown })
    const response = await new Promise<string>((resolve, reject) => {
      let result = ''
      const socket = connect(control!.port, '127.0.0.1', () =>
        socket.end(
          'POST /control HTTP/1.1\r\nHost: 127.0.0.1:' +
            control!.port +
            '\r\nHost: evil.test\r\nX-Dhakira-Client: cli\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}',
        ),
      )
      socket.on('data', (chunk) => {
        result += chunk
      })
      socket.once('error', reject)
      socket.once('close', () => resolve(result))
    })
    expect(response).toContain('HTTP/1.1 400')
    expect(shutdown).not.toHaveBeenCalled()
  })
  it('reports a deadline as unconfirmed while late actual close may still be proved', async () => {
    const held = gate(),
      entered = gate()
    const job = runtime.run('held', async () => {
      entered.resolve()
      await held.promise
    })
    extras.push(async () => {
      held.resolve()
      await job
    })
    await entered.promise
    const { discovered, owner } = await start({ drainDeadlineMs: 10 })
    expect(await stopDaemon(wallet, owner)).toMatchObject({
      state: 'unconfirmed',
      code: 'WALLET_DRAIN_PENDING',
    })
    expect((await inspectWalletRuntime(wallet)).status).toBe('live')
    held.resolve()
    await job
    await runtime.close()
    expect((await sendControlRequest(discovered, 'status')).state).toBe('closed')
  })
  it.each([
    'process-exit-required',
    'throws',
  ] as const)('retains owner for %s close uncertainty', async (kind) => {
    await runtime.run('register', async () =>
      runtime.registerResource('uncertain-native', async () => {
        if (kind === 'throws') throw new Error('SECRET-NATIVE-DIAGNOSTIC')
        return 'process-exit-required'
      }),
    )
    const { owner } = await start()
    const outcome = await stopDaemon(wallet, owner)
    expect(outcome.state).toBe('unconfirmed')
    expect(outcome.code).toBe(
      kind === 'throws' ? 'WALLET_RESOURCE_CLOSE_FAILED' : 'WALLET_RESOURCE_CLOSE_UNPROVEN',
    )
    expect(JSON.stringify(outcome)).not.toMatch(/SECRET|nonce|process-exit-required/)
    expect((await inspectWalletRuntime(wallet)).status).toBe('live')
    await expect(openWalletRuntime(wallet)).rejects.toMatchObject({ code: 'WALLET_RUNTIME_BUSY' })
  })
  it('never accepts a shutdown callback resolving early as resource closure', async () => {
    const { owner } = await start({ shutdown: async () => {} })
    expect(await stopDaemon(wallet, owner)).toMatchObject({
      state: 'unconfirmed',
      code: 'SHUTDOWN_INCOMPLETE',
    })
    expect((await inspectWalletRuntime(wallet)).status).toBe('live')
  })
  it('revokes content publication inherited from the shutdown callback after release', async () => {
    let escaped: unknown
    const { owner } = await start({
      shutdown: async () => {
        await runtime.close()
        try {
          await withWalletActivity(wallet, 'shutdown-escape', async () =>
            writeFile(join(wallet, 'after-release'), 'bad'),
          )
        } catch (error) {
          escaped = error
        }
      },
    })
    expect((await stopDaemon(wallet, owner)).state).toBe('closed')
    expect(escaped).toMatchObject({ code: 'WALLET_RUNTIME_CONTEXT_EXPIRED' })
    await expect(readFile(join(wallet, 'after-release'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('does not let late inherited publishers open a new owner after release', async () => {
    const later = gate()
    let escaped!: Promise<unknown>
    await runtime.run('admitted', async () => {
      escaped = later.promise.then(() =>
        withWalletActivity(wallet, 'escaped', async () =>
          writeFile(join(wallet, 'after-release'), 'bad'),
        ),
      )
      void escaped.catch(() => {})
    })
    const { owner } = await start()
    expect((await stopDaemon(wallet, owner)).state).toBe('closed')
    later.resolve()
    await expect(escaped).rejects.toMatchObject({ code: 'WALLET_RUNTIME_CONTEXT_EXPIRED' })
    await expect(readFile(join(wallet, 'after-release'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('retries a bounded unconfirmed probe at the final release boundary without mistaking it for closure', async () => {
    const held = gate(),
      entered = gate(),
      denied = gate()
    const job = runtime.run('held', async () => {
      entered.resolve()
      await held.promise
    })
    extras.push(async () => {
      held.resolve()
      await job
    })
    await entered.promise
    const { owner } = await start()
    const owned = runtime.assertOwned.bind(runtime)
    let rejectProbe = false
    vi.spyOn(runtime, 'assertOwned').mockImplementation(async () => {
      if (rejectProbe) {
        rejectProbe = false
        denied.resolve()
        throw new WalletRuntimeError('WALLET_RUNTIME_OWNERSHIP_LOST', 'synthetic-release-boundary')
      }
      await owned()
    })
    const stopping = stopDaemon(wallet, owner, {
      waitMs: 2000,
      onAccepted: () => {
        rejectProbe = true
      },
    })
    await denied.promise
    expect((await inspectWalletRuntime(wallet)).status).toBe('live')
    held.resolve()
    await job
    expect(await stopping).toMatchObject({ requested: 'accepted', state: 'closed' })
  })
  it('does not treat listener disappearance as closed, even after authenticated acceptance', async () => {
    const held = gate(),
      entered = gate()
    const job = runtime.run('held', async () => {
      entered.resolve()
      await held.promise
    })
    extras.push(async () => {
      held.resolve()
      await job
    })
    await entered.promise
    const { owner } = await start()
    const outcome = await stopDaemon(wallet, owner, {
      waitMs: 250,
      onAccepted: () => {
        void control!.close()
      },
    })
    expect(outcome).toMatchObject({
      requested: 'accepted',
      state: 'unconfirmed',
      code: 'DAEMON_CONTROL_UNCONFIRMED',
    })
    expect((await inspectWalletRuntime(wallet)).status).toBe('live')
  })
  it.each([
    'permissions',
    'symlink',
    'hardlink',
    'oversize',
    'generation',
  ] as const)('fails private discovery closed for %s', async (kind) => {
    const { owner } = await start()
    const file = join(wallet, CONTROL_FILE)
    if (kind === 'permissions') await chmod(file, 0o644)
    if (kind === 'hardlink') await link(file, join(wallet, 'alias'))
    if (kind === 'symlink') {
      const saved = await readFile(file)
      await rm(file)
      await writeFile(join(wallet, 'other'), saved)
      await symlink('other', file)
    }
    if (kind === 'oversize') await writeFile(file, 'x'.repeat(4097))
    if (kind === 'generation') {
      const saved = JSON.parse(await readFile(file, 'utf8'))
      saved.generation = 'f'.repeat(64)
      await writeFile(file, JSON.stringify(saved))
    }
    await expect(discoverControl(wallet, owner)).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_BUSY',
    })
  })
  it('never forwards a control proof across an HTTP redirect or accepts unsigned receipts', async () => {
    const { discovered } = await start()
    for (const mode of ['redirect', 'echo', 'oversize']) {
      let calls = 0
      const server = createServer((_req, res) => {
        calls++
        if (mode === 'redirect') {
          res.writeHead(307, { Location: 'http://127.0.0.1:' + control!.port + '/control' })
          res.end()
        } else {
          res.setHeader('Content-Type', 'application/json')
          res.end(mode === 'oversize' ? 'x'.repeat(4097) : JSON.stringify({ state: 'closed' }))
        }
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      try {
        const forged: DiscoveredControl = {
          ...discovered,
          endpoint: { ...discovered.endpoint, port: (server.address() as AddressInfo).port },
        }
        await expect(sendControlRequest(forged, 'stop')).rejects.toBeInstanceOf(ControlClientError)
        expect(calls).toBe(1)
        expect(runtime.status().phase).toBe('open')
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    }
  })
})
