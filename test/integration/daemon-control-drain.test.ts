import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { commandStatus, commandStop } from '../../src/cli.ts'
import { type DaemonControl, startDaemonControl } from '../../src/control/server.ts'

const cliConfig = vi.hoisted(() => ({ current: undefined as unknown }))
vi.mock('../../src/config/loader.js', () => ({
  loadConfig: async () => ({ ok: true, value: cliConfig.current }),
}))

import { type CaptureReceipt, readCommittedCapture } from '../../src/capture/commit.ts'
import { getDefaults } from '../../src/config/defaults.ts'
import { createCaptureConversation, registerDaemonTransports } from '../../src/index.ts'
import { createProxyServer } from '../../src/proxy/server.ts'
import { createWalletStore } from '../../src/retrieval/store.ts'
import { inspectWalletRuntime, openWalletRuntime } from '../../src/store/wallet-runtime.ts'

function gate<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Watchdog: ${label}`)), 10_000)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}
async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}
async function close(server?: Server): Promise<void> {
  if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
}
it('actual CLI functions retain plain-config streaming and capture with a separate runtime-only held job', async () => {
  const originalExitCode = process.exitCode
  const wallet = await mkdtemp(join(tmpdir(), 'proxy-runtime-'))
  const runtime = await openWalletRuntime(wallet, { mode: 'daemon' })
  const opened = await createWalletStore(wallet, { runtime })
  if (!opened.ok) throw opened.error
  const store = opened.value
  const db = store.internal.db
  const nonce = runtime.captureControlIdentity().nonce
  const accepted = gate()
  const output: string[] = []
  const log = vi.spyOn(console, 'log').mockImplementation((line) => {
    output.push(String(line))
    if (String(line).includes('Shutdown requested from the verified owner')) accepted.resolve()
  })
  let control: DaemonControl | undefined
  let stopping: Promise<void> | undefined
  let stopped = false
  const upstreamReady = gate(),
    releaseUpstream = gate(),
    archiveReady = gate(),
    releaseCapture = gate()
  const jobReady = gate(),
    releaseJob = gate(),
    committed = gate<CaptureReceipt>()
  let proxy: Server | undefined
  let request: Promise<string> | undefined
  const upstream = createServer((req, res) => {
    void (async () => {
      for await (const _chunk of req) {
        /* Drain the complete synthetic request. */
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'synthetic-response',
            model: 'synthetic',
            choices: [{ index: 0, delta: { content: 'We selected PostgreSQL ' } }],
          }) +
          '\n\n',
      )
      upstreamReady.resolve()
      await releaseUpstream.promise
      res.end(
        'data: ' +
          JSON.stringify({
            id: 'synthetic-response',
            model: 'synthetic',
            choices: [
              {
                index: 0,
                delta: {
                  content:
                    'for its JSONB support and partial indexes, preserving the application query requirements.',
                },
                finish_reason: 'stop',
              },
            ],
          }) +
          '\n\ndata: [DONE]\n\n',
      )
    })().catch(() => res.destroy())
  })
  // Runtime-only lifetime blocker; this is not an extractor-held fact lock.
  const held = runtime.run('test:runtime-only-held-job', async () => {
    jobReady.resolve()
    await releaseJob.promise
  })
  try {
    await jobReady.promise
    const upstreamPort = await listen(upstream)
    const config = { ...getDefaults(), walletDir: wallet }
    config.capture.pipelineVersion = 'v1'
    cliConfig.current = config
    config.tools = [
      {
        name: 'cursor',
        provider: 'openai',
        apiKey: 'synthetic-local-key',
        baseUrl: `http://127.0.0.1:${upstreamPort}`,
      },
    ]
    const capture = createCaptureConversation(config, store, {
      deferIndex: true,
      afterOutput: async (index) => {
        if (index === 0) {
          archiveReady.resolve()
          await releaseCapture.promise
        }
      },
      onCommitted: (receipt) => committed.resolve(receipt),
    })
    proxy = createProxyServer(config, {
      runRequest: (work) => runtime.run('http:proxy', work),
      captureConversation: capture,
    })
    const closeTransports = await registerDaemonTransports(runtime, [proxy])
    const proxyPort = await listen(proxy)
    control = await startDaemonControl(runtime, {
      shutdown: async () => {
        void closeTransports()
        await runtime.close()
      },
    })
    await commandStatus()
    expect(output.some((line) => line.includes('verified owner accepting work'))).toBe(true)
    request = fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer synthetic-local-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'synthetic',
        stream: true,
        messages: [
          {
            role: 'user',
            content:
              'For this application we chose PostgreSQL because JSONB and partial indexes preserve our specific query requirements. Remember the rationale behind this database decision.',
          },
        ],
      }),
    }).then(async (response) => {
      expect(response.status).toBe(200)
      return response.text()
    })
    await bounded(upstreamReady.promise, 'upstream accepted')
    stopping = commandStop().then(() => {
      stopped = true
    })
    await bounded(accepted.promise, 'authenticated CLI stop accepted')
    expect(stopped).toBe(false)
    expect(output.join(' ')).not.toContain(nonce)
    const transports = closeTransports()
    await expect(runtime.run('new-request', async () => {})).rejects.toMatchObject({
      code: 'WALLET_ADMISSION_CLOSED',
    })
    await expect(runtime.close({ timeoutMs: 1 })).rejects.toMatchObject({
      code: 'WALLET_DRAIN_PENDING',
    })
    expect(runtime.status().pending).toContain('http:proxy')
    releaseUpstream.resolve()
    await bounded(archiveReady.promise, 'admitted capture reached archive')
    await bounded(request, 'client response')
    await bounded(transports, 'transport closed')
    expect(proxy.listening).toBe(false)
    expect(stopped).toBe(false)
    expect(runtime.status().pending).toContain('capture:proxy')
    expect((await inspectWalletRuntime(wallet)).status).toBe('live')
    releaseCapture.resolve()
    const receipt = await bounded(committed.promise, 'committed capture')
    expect(receipt.durable).toBe(true)
    expect(runtime.status().pending).toContain('test:runtime-only-held-job')
    const verified = await readCommittedCapture(wallet, receipt.eventId)
    expect(verified.ok && verified.value?.durable).toBe(true)
    releaseJob.resolve()
    await held
    await bounded(stopping, 'CLI observed registered-resource closure')
    expect(stopped).toBe(true)
    expect(
      output.some((line) =>
        line.includes(
          'Runtime owner released for the verified generation after registered drain/resource closure',
        ),
      ),
    ).toBe(true)
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
    expect(output.join(' ')).not.toContain(nonce)
  } finally {
    releaseUpstream.resolve()
    releaseCapture.resolve()
    releaseJob.resolve()
    await held.catch(() => {})
    await request?.catch(() => {})
    await close(proxy)
    await close(upstream)
    expect(proxy?.listening ?? false).toBe(false)
    expect(upstream.listening).toBe(false)
    await runtime.close({ timeoutMs: 10_000 })
    expect(Reflect.get(db, 'open')).toBe(false)
    expect(runtime.status().phase).toBe('closed')
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
    await stopping?.catch(() => {})
    await control?.close()
    log.mockRestore()
    process.exitCode = originalExitCode
    await rm(wallet, { recursive: true, force: true })
  }
}, 30_000)
