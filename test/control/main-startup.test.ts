import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { WalletConfig } from '../../src/config/schema.ts'
import type { DaemonControl } from '../../src/control/server.ts'
import type { ResourceCloseProof, WalletRuntime } from '../../src/store/wallet-runtime.ts'
const f = vi.hoisted(() => ({
  config: undefined as WalletConfig | undefined,
  runtime: undefined as WalletRuntime | undefined,
  control: undefined as DaemonControl | undefined,
  servers: [] as Server[],
  discoveryStopped: false,
  resumed: 0,
  reconciliationStarted: 0,
  storeClosed: false,
  closeProof: 'closed' as ResourceCloseProof,
  stopOnPublish: false,
  earlyListeners: 0,
  heldJob: undefined as Promise<void> | undefined,
  hold: undefined as { promise: Promise<void>; resolve: () => void } | undefined,
}))
vi.mock('../../src/config/loader.js', () => ({
  loadConfig: async () => ({ ok: true, value: f.config }),
}))
vi.mock('../../src/retrieval/store.js', () => ({
  createWalletStore: async (_wallet: string, options: { runtime: WalletRuntime }) => {
    f.runtime = options.runtime
    const runtime = options.runtime
    await runtime.run('synthetic-store-open', async () =>
      runtime.registerResource('synthetic-store', async () => {
        f.storeClosed = true
        return f.closeProof
      }),
    )
    if (f.hold) {
      const held = f.hold
      f.heldJob = runtime.run('startup:admitted-fixture-job', async () => {
        await held.promise
        await runtime.assertOwned()
        await writeFile(join(runtime.walletDir, 'startup-job-finished'), 'owned completion')
      })
    }
    return { ok: true, value: { internal: {} } as unknown as QMDStore }
  },
  getStoreRuntime: () => f.runtime,
  withStoreActivity: (_store: QMDStore, kind: string, work: () => Promise<unknown>) => {
    if (!f.runtime) throw new Error('missing synthetic runtime')
    return f.runtime.run(kind, work)
  },
}))
vi.mock('../../src/control/server.js', async (original) => {
  const actual = await original<typeof import('../../src/control/server.ts')>()
  return {
    ...actual,
    startDaemonControl: async (...args: Parameters<typeof actual.startDaemonControl>) => {
      f.control = await actual.startDaemonControl(...args)
      if (f.stopOnPublish) f.control.requestStop()
      return f.control
    },
  }
})
vi.mock('../../src/proxy/server.js', async (original) => {
  const actual = await original<typeof import('../../src/proxy/server.ts')>()
  return {
    ...actual,
    createProxyServer: (...args: Parameters<typeof actual.createProxyServer>) => {
      const server = actual.createProxyServer(...args)
      f.servers.push(server)
      server.once('listening', () => {
        if (!f.control) f.earlyListeners++
      })
      return server
    },
  }
})
vi.mock('../../src/dashboard/server.js', async (original) => {
  const actual = await original<typeof import('../../src/dashboard/server.ts')>()
  return {
    ...actual,
    createDashboardServer: (...args: Parameters<typeof actual.createDashboardServer>) => {
      const server = actual.createDashboardServer(...args)
      f.servers.push(server)
      server.once('listening', () => {
        if (!f.control) f.earlyListeners++
      })
      return server
    },
  }
})
vi.mock('../../src/extraction/trigger.js', () => ({
  createCommittedCaptureDiscovery: () => ({
    resume() {
      f.resumed++
    },
    jobCompleted() {},
    notify() {},
    stopScheduling() {
      f.discoveryStopped = true
    },
    async settled() {},
  }),
  maybeTriggerExtraction: async () => {},
}))
vi.mock('../../src/retrieval/indexer.js', () => ({
  indexTurnPair: async () => {},
  startReconciliation: () => {
    f.reconciliationStarted++
  },
  stopReconciliation: () => {},
  reconcileTurnFiles: async () => ({ indexed: 0, updated: 0, removed: 0, unchanged: 0, failed: 0 }),
}))
vi.mock('../../src/store/forget.js', () => ({
  runForget: async () => ({ ok: true, value: { forgotten: 0 } }),
}))
import { getDefaults } from '../../src/config/defaults.ts'
import { CONTROL_FILE } from '../../src/control/protocol.ts'
import { main } from '../../src/index.ts'
import { inspectWalletRuntime } from '../../src/store/wallet-runtime.ts'
let wallet: string
let signals: {
  SIGINT: Array<(signal: 'SIGINT') => void>
  SIGTERM: Array<(signal: 'SIGTERM') => void>
}
let exitCode: typeof process.exitCode
beforeEach(async () => {
  wallet = await mkdtemp(join(tmpdir(), 'control-main-startup-'))
  f.config = {
    ...getDefaults(),
    walletDir: wallet,
    tools: [],
    proxy: { port: 0, host: '127.0.0.1' },
    dashboard: { port: 0, host: '127.0.0.1' },
  }
  f.runtime = undefined
  f.control = undefined
  f.servers = []
  f.discoveryStopped = false
  f.resumed = 0
  f.reconciliationStarted = 0
  f.storeClosed = false
  f.closeProof = 'closed'
  f.stopOnPublish = false
  f.earlyListeners = 0
  f.hold = undefined
  f.heldJob = undefined
  signals = { SIGINT: process.listeners('SIGINT'), SIGTERM: process.listeners('SIGTERM') }
  exitCode = process.exitCode
})
afterEach(async () => {
  f.hold?.resolve()
  await f.heldJob?.catch(() => {})
  f.control?.requestStop()
  await f.runtime?.close({ timeoutMs: 5000 }).catch(() => {})
  await f.control?.close()
  for (const listener of process.listeners('SIGINT'))
    if (!signals.SIGINT.includes(listener)) process.off('SIGINT', listener)
  for (const listener of process.listeners('SIGTERM'))
    if (!signals.SIGTERM.includes(listener)) process.off('SIGTERM', listener)
  for (const server of f.servers)
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
  process.exitCode = exitCode
  vi.restoreAllMocks()
  await rm(wallet, { recursive: true, force: true })
})
async function unsafeDescriptor(): Promise<void> {
  await writeFile(join(wallet, CONTROL_FILE), '{}', { mode: 0o644 })
  await chmod(join(wallet, CONTROL_FILE), 0o644)
}
function noIntake(): void {
  expect(f.servers.map((server) => server.listening)).toEqual([false, false])
  expect(f.servers.map((server) => server.address())).toEqual([null, null])
  expect(f.resumed).toBe(0)
  expect(f.reconciliationStarted).toBe(0)
}
it('actual main publishes private control before opening content intake or readiness', async () => {
  await main()
  for (const server of f.servers)
    if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve))
  expect(f.earlyListeners).toBe(0)
  expect(f.control).toBeDefined()
  expect(f.resumed).toBe(1)
  expect(f.servers.every((server) => server.listening)).toBe(true)
  expect(JSON.parse(await readFile(join(wallet, CONTROL_FILE), 'utf8')).port).toBe(f.control?.port)
})
it('publication failure leaves no content listeners and runs actual registered cleanup before rejecting', async () => {
  await unsafeDescriptor()
  await expect(main()).rejects.toMatchObject({
    code: 'WALLET_RUNTIME_RECOVERY_REQUIRED',
    reason: 'control-discovery-publication-failed',
  })
  noIntake()
  expect(f.runtime?.status().phase).toBe('closed')
  expect(f.storeClosed).toBe(true)
  expect(f.discoveryStopped).toBe(true)
  expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
  await expect(readFile(join(wallet, '.pid'))).rejects.toMatchObject({ code: 'ENOENT' })
})
it('failed startup retains an unproven resource owner instead of claiming cleanup or opening intake', async () => {
  await unsafeDescriptor()
  f.closeProof = 'process-exit-required'
  await expect(main()).rejects.toMatchObject({ code: 'WALLET_RUNTIME_RECOVERY_REQUIRED' })
  noIntake()
  expect(f.runtime?.status().phase).toBe('draining')
  expect((await inspectWalletRuntime(wallet)).status).toBe('live')
  expect(process.exitCode).toBe(1)
})
it('does not reactivate discovery, warmup or content after a verified stop during control publication', async () => {
  f.stopOnPublish = true
  await main()
  noIntake()
  await f.runtime?.close()
  expect(f.runtime?.status().phase).toBe('closed')
})
it('startup failure waits for actual admitted work before returning to a potentially fatal CLI handler', async () => {
  let release!: () => void
  f.hold = {
    promise: new Promise<void>((resolve) => {
      release = resolve
    }),
    resolve: () => release(),
  }
  await unsafeDescriptor()
  let finished = false
  const starting = main().catch((error: unknown) => {
    finished = true
    return error
  })
  await vi.waitFor(() => expect(f.runtime?.status().phase).toBe('draining'))
  noIntake()
  expect(finished).toBe(false)
  expect((await inspectWalletRuntime(wallet)).status).toBe('live')
  f.hold.resolve()
  expect(await starting).toMatchObject({ code: 'WALLET_RUNTIME_RECOVERY_REQUIRED' })
  expect(await readFile(join(wallet, 'startup-job-finished'), 'utf8')).toBe('owned completion')
  expect(f.runtime?.status().phase).toBe('closed')
})
