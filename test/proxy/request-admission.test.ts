import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http, { type ClientRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDefaults } from '../../src/config/defaults.ts'
import { createProxyServer, type ProxyDeps } from '../../src/proxy/server.ts'
import * as stream from '../../src/proxy/stream.ts'
import type { NormalizedRequest } from '../../src/proxy/types.ts'
import {
  currentWalletRuntime,
  inspectWalletRuntime,
  openWalletRuntime,
  type WalletRuntime,
} from '../../src/store/wallet-runtime.ts'

// Real loopback transports + temporary ownership file, no models or real wallet.
const marker = 'SYNTHETIC_PROXY_REQUEST_LIFETIME'
const first = Buffer.from('data: first\n\n')
const last = Buffer.from('data: last\n\n')
const servers: http.Server[] = []
const clients: ClientRequest[] = []
const finishers: Array<() => void> = []
const tasks: Promise<unknown>[] = []
let wallet: string
let runtime: WalletRuntime
let stderr = ''

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  finishers.push(resolve)
  return { promise, resolve }
}

async function within<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Loopback ownership fixture did not settle')),
          3000,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function listen(server: http.Server): Promise<string> {
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing loopback address')
  return `http://127.0.0.1:${address.port}`
}

async function providerFixture(respond: (res: ServerResponse) => Promise<void>) {
  const received = gate()
  const calls = vi.fn()
  const server = http.createServer(async (req, res) => {
    calls(req.url)
    req.resume()
    received.resolve()
    await respond(res)
  })
  return { url: await listen(server), received, calls }
}

async function proxyFixture(provider: string, overrides: ProxyDeps = {}) {
  const settled = gate()
  const admitted = gate()
  const runRequest = vi.fn((work: () => Promise<void>) => {
    const task = runtime.run('http:proxy', work)
    tasks.push(task)
    admitted.resolve()
    // Observe both outcomes without an unhandled finally rejection.
    void task.then(settled.resolve, settled.resolve)
    return task
  })
  const injectionFrames: Array<WalletRuntime | undefined> = []
  const injectMemories = vi.fn(async () => {
    injectionFrames.push(currentWalletRuntime())
    return null
  })
  const captureConversation = vi.fn()
  const server = createProxyServer(
    {
      ...getDefaults(),
      walletDir: wallet,
      tools: [
        { name: 'synthetic', provider: 'openai', apiKey: 'synthetic-key', baseUrl: provider },
      ],
    },
    { runRequest, injectMemories, captureConversation, ...overrides },
  )
  return {
    url: await listen(server),
    server,
    settled,
    admitted,
    runRequest,
    injectMemories,
    injectionFrames,
    captureConversation,
  }
}

function clientRequest(url: string, onChunk?: (res: IncomingMessage, chunk: Buffer) => void) {
  let client!: ClientRequest
  const outcome = new Promise<{ status?: number; body: Buffer }>((resolve, reject) => {
    client = http.request(
      `${url}/v1/chat/completions?fixture=${marker}`,
      {
        method: 'POST',
        agent: false,
        headers: { authorization: 'Bearer synthetic-key', 'content-type': 'application/json' },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk)
          onChunk?.(res, chunk)
        })
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }))
        res.on('error', reject)
        res.on('close', () => {
          if (!res.complete) reject(new Error('Loopback client response interrupted'))
        })
      },
    )
    client.on('error', reject)
  })
  clients.push(client)
  // A deliberately disconnected fixture may reject; each test still awaits its outcome.
  void outcome.catch(() => {})
  client.end(
    JSON.stringify({
      model: 'synthetic',
      stream: true,
      messages: [{ role: 'user', content: marker }],
    }),
  )
  return { client, outcome }
}

beforeEach(async () => {
  wallet = await mkdtemp(join(tmpdir(), 'proxy-admission-'))
  runtime = await openWalletRuntime(wallet, { mode: 'daemon' })
  stderr = ''
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    return true
  })
})

afterEach(async () => {
  for (const finish of finishers.splice(0)) finish()
  for (const client of clients.splice(0)) client.destroy()
  await Promise.all(
    servers.splice(0).map(async (server) => {
      if (!server.listening) return
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    }),
  )
  await Promise.allSettled(tasks.splice(0))
  await runtime.close({ timeoutMs: 3000 })
  await rm(wallet, { recursive: true, force: true })
  vi.restoreAllMocks()
})

function captureFixture() {
  const registered = gate()
  const entered = gate()
  const release = gate()
  const published = vi.fn()
  const callback = vi.fn((_normalized: NormalizedRequest, body: Buffer) => {
    // Registration is synchronous within the admitted HTTP frame; durable work
    // remains detached from response latency, but never detached from ownership.
    expect(currentWalletRuntime()).toBe(runtime)
    const task = runtime.run('capture:proxy', async () => {
      entered.resolve()
      await release.promise
      runtime.assertCurrentActivity()
      await writeFile(join(wallet, 'synthetic-publication'), body)
      published()
    })
    tasks.push(task)
    void task.catch(() => {})
    registered.resolve()
  })
  return { callback, registered, entered, release, published }
}

async function expectRetained(kind: string): Promise<void> {
  expect(runtime.status().pending).toContain(kind)
  await expect(runtime.close({ timeoutMs: 15 })).rejects.toMatchObject({
    code: 'WALLET_DRAIN_PENDING',
  })
  expect(runtime.status().phase).toBe('draining')
  expect((await inspectWalletRuntime(wallet)).status).toBe('live')
}

describe('proxy complete-request admission and descendant drain', () => {
  it('rejects new requests before body parsing, injection or provider work during drain', async () => {
    const provider = await providerFixture(async (res) => {
      res.end('{}')
    })
    const proxy = await proxyFixture(provider.url)
    const readBody = vi.spyOn(stream, 'readBody')
    runtime.beginDrain()
    const response = await within(clientRequest(proxy.url).outcome)
    expect(proxy.runRequest).toHaveBeenCalledTimes(1)
    expect(response.status).toBe(500)
    expect(response.body.toString()).toBe(
      JSON.stringify({ error: { message: 'Internal proxy error', code: 500 } }),
    )
    expect(readBody).not.toHaveBeenCalled()
    expect(provider.calls).not.toHaveBeenCalled()
    expect(proxy.injectMemories).not.toHaveBeenCalled()
    expect(proxy.captureConversation).not.toHaveBeenCalled()
    expect(stderr).toContain('PROXY_REQUEST_FAILED')
    expect(stderr).not.toContain(marker)
  })

  it('retains delayed provider work and its capture descendant until publication finishes during drain', async () => {
    const releaseProvider = gate()
    const provider = await providerFixture(async (res) => {
      await releaseProvider.promise
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(Buffer.concat([first, last]))
    })
    const capture = captureFixture()
    const proxy = await proxyFixture(provider.url, { captureConversation: capture.callback })
    const request = clientRequest(proxy.url)
    await within(provider.received.promise)
    expect(proxy.runRequest).toHaveBeenCalledTimes(1)
    expect(proxy.injectionFrames).toEqual([runtime])
    await expectRetained('http:proxy')
    const rejected = await within(clientRequest(proxy.url).outcome)
    expect(rejected.status).toBe(500)
    expect(provider.calls).toHaveBeenCalledTimes(1)
    releaseProvider.resolve()
    const response = await within(request.outcome)
    expect(response.body).toEqual(Buffer.concat([first, last]))
    await within(capture.registered.promise)
    await within(proxy.settled.promise)
    await within(capture.entered.promise)
    expect(capture.callback).toHaveBeenCalledTimes(1)
    expect(capture.published).not.toHaveBeenCalled()
    await expectRetained('capture:proxy')
    capture.release.resolve()
    await runtime.close({ timeoutMs: 3000 })
    expect(await readFile(join(wallet, 'synthetic-publication'))).toEqual(response.body)
    expect(capture.published).toHaveBeenCalledTimes(1)
    expect(runtime.status()).toMatchObject({ phase: 'closed', pending: [] })
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(capture.published).toHaveBeenCalledTimes(1)
  })

  it('keeps upstream work owned beyond client disconnect and server.close, then tracks the descendant', async () => {
    const releaseProvider = gate()
    const receivedFirst = gate()
    const provider = await providerFixture(async (res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(first)
      await releaseProvider.promise
      res.end(last)
    })
    const capture = captureFixture()
    const proxy = await proxyFixture(provider.url, { captureConversation: capture.callback })
    let observedFirst: Buffer | undefined
    const request = clientRequest(proxy.url, (res, chunk) => {
      observedFirst = chunk
      res.destroy()
      request.client.destroy()
      receivedFirst.resolve()
    })
    await within(receivedFirst.promise)
    expect(observedFirst).toEqual(first)
    runtime.beginDrain()
    await within(new Promise<void>((resolve) => proxy.server.close(() => resolve())))
    await expectRetained('http:proxy')
    expect(capture.callback).not.toHaveBeenCalled()
    releaseProvider.resolve()
    await within(capture.registered.promise)
    await within(proxy.settled.promise)
    await within(capture.entered.promise)
    await expectRetained('capture:proxy')
    capture.release.resolve()
    await runtime.close({ timeoutMs: 3000 })
    expect(await readFile(join(wallet, 'synthetic-publication'))).toEqual(
      Buffer.concat([first, last]),
    )
    expect(capture.published).toHaveBeenCalledTimes(1)
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
    await within(request.outcome.catch(() => {}))
  })

  it('keeps an incomplete request body owned until client abort settles the handler', async () => {
    const provider = await providerFixture(async (res) => {
      res.end('{}')
    })
    const proxy = await proxyFixture(provider.url)
    const client = http.request(`${proxy.url}/v1/chat/completions`, {
      method: 'POST',
      agent: false,
      headers: {
        authorization: 'Bearer synthetic-key',
        'content-type': 'application/json',
        'content-length': 4096,
      },
    })
    clients.push(client)
    client.on('error', () => {})
    client.write('{"model":"synthetic","messages":[')
    client.flushHeaders()
    await within(proxy.admitted.promise)
    await expectRetained('http:proxy')
    expect(proxy.injectMemories).not.toHaveBeenCalled()
    expect(provider.calls).not.toHaveBeenCalled()
    client.destroy()
    await within(proxy.settled.promise)
    await runtime.close({ timeoutMs: 3000 })
    expect(proxy.captureConversation).not.toHaveBeenCalled()
    expect(runtime.status().pending).toEqual([])
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
  })

  it('retains a partially streamed provider until its failure actually settles', async () => {
    const releaseProvider = gate()
    const receivedFirst = gate()
    const provider = await providerFixture(async (res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(first)
      await releaseProvider.promise
      res.destroy()
    })
    const proxy = await proxyFixture(provider.url)
    const request = clientRequest(proxy.url, () => receivedFirst.resolve())
    await within(receivedFirst.promise)
    await expectRetained('http:proxy')
    releaseProvider.resolve()
    await within(proxy.settled.promise)
    await runtime.close({ timeoutMs: 3000 })
    await within(request.outcome.catch(() => {}))
    expect(proxy.captureConversation).not.toHaveBeenCalled()
    expect(runtime.status().pending).toEqual([])
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
    expect(stderr).toContain('PROXY_REQUEST_FAILED')
    expect(stderr).not.toContain(marker)
  })

  it('settles an admitted provider failure without capture or work escaping the owner', async () => {
    const releaseProvider = gate()
    const provider = await providerFixture(async (res) => {
      await releaseProvider.promise
      res.destroy()
    })
    const proxy = await proxyFixture(provider.url)
    const request = clientRequest(proxy.url)
    await within(provider.received.promise)
    await expectRetained('http:proxy')
    releaseProvider.resolve()
    const response = await within(request.outcome)
    expect(response.status).toBe(502)
    await within(proxy.settled.promise)
    await runtime.close({ timeoutMs: 3000 })
    expect(proxy.captureConversation).not.toHaveBeenCalled()
    expect(runtime.status().pending).toEqual([])
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
    expect(stderr).toContain('PROVIDER_REQUEST_FAILED')
    expect(stderr).not.toContain(marker)
  })
})
