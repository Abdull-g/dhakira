import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DoctorDeps, DoctorReport } from '../../src/doctor.ts'
import {
  currentWalletRuntime,
  inspectWalletRuntime,
  openWalletRuntime,
  type WalletRuntime,
} from '../../src/store/wallet-runtime.ts'

const mocks = vi.hoisted(() => ({ config: vi.fn(), doctor: vi.fn(), open: vi.fn() }))
vi.mock('../../src/config/loader.js', () => ({ loadConfig: mocks.config }))
vi.mock('../../src/doctor.js', () => ({ runDoctor: mocks.doctor }))
vi.mock('../../src/retrieval/store.js', () => ({ createWalletStore: mocks.open }))
const { commandDoctor } = await import('../../src/cli.ts')

let walletDir: string
let close: ReturnType<typeof vi.fn<() => Promise<void>>>
const originalExitCode = process.exitCode
const report: DoctorReport = {
  hookBudgetMs: 1500,
  hybridDeadlineMs: 1000,
  daemonRunning: false,
  modelsPresent: false,
  modelsResident: false,
  recall: { path: 'bm25-only', measuredMs: 1, turnCount: 0 },
  daemonMetrics: null,
  verdict: 'warn',
  notes: [],
}
beforeEach(async () => {
  vi.clearAllMocks()
  process.exitCode = 0
  walletDir = await mkdtemp(join(tmpdir(), 'dhakira-cli-doctor-'))
  mocks.config.mockResolvedValue({
    ok: true,
    value: {
      walletDir,
      dashboard: { host: '127.0.0.1', port: 4101 },
      retrieval: { modelsResident: false },
    },
  })
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  close = vi.fn(async () => {})
  mocks.open.mockImplementation(async () => {
    const runtime = currentWalletRuntime()
    if (!runtime) throw new Error('diagnostic-store-open-before-ownership')
    runtime.registerResource('synthetic-doctor-store', async () => {
      await close()
      return 'closed'
    })
    return { ok: true, value: { close: () => runtime.close() } as unknown as QMDStore }
  })
})
afterEach(async () => {
  vi.restoreAllMocks()
  process.exitCode = originalExitCode
  // Never erase a fixture owner whose registered resource close is unproven.
  expect((await inspectWalletRuntime(walletDir)).status).toBe('unlocked')
  await rm(walletDir, { recursive: true, force: true })
})

describe('CLI doctor ownership', () => {
  it('retains ownership through offline diagnostic and closes only after its activity', async () => {
    mocks.doctor.mockImplementation(async (deps: DoctorDeps) => {
      const runtime = currentWalletRuntime()
      expect(runtime).toBeDefined()
      const opened = await deps.openStore?.(walletDir)
      if (!opened?.ok) throw new Error('missing diagnostic store')
      await opened.value.close() // doctor's existing best-effort finally must not drain itself
      expect(close).not.toHaveBeenCalled()
      expect((await inspectWalletRuntime(walletDir)).status).toBe('live')
      return report
    })
    close.mockImplementation(async () => {
      // Closing runs in a revoked frame, not an absent frame: otherwise late
      // resource callbacks could acquire a fresh owner after this one releases.
      expect(() => currentWalletRuntime()).toThrow(
        expect.objectContaining({ code: 'WALLET_RUNTIME_CONTEXT_EXPIRED' }),
      )
      await expect(openWalletRuntime(walletDir)).rejects.toMatchObject({
        code: 'WALLET_RUNTIME_CONTEXT_EXPIRED',
      })
      expect((await inspectWalletRuntime(walletDir)).status).toBe('live')
    })
    await commandDoctor()
    expect(close).toHaveBeenCalledTimes(1)
    expect((await inspectWalletRuntime(walletDir)).status).toBe('unlocked')
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining('not reached; runtime state not inferred'),
    )
  })

  it('drains the opened resource before surfacing a diagnostic failure', async () => {
    const failure = new Error('synthetic diagnostic failure')
    mocks.doctor.mockImplementation(async (deps: DoctorDeps) => {
      const opened = await deps.openStore?.(walletDir)
      if (!opened?.ok) throw new Error('missing diagnostic store')
      await opened.value.close()
      expect(close).not.toHaveBeenCalled()
      expect((await inspectWalletRuntime(walletDir)).status).toBe('live')
      throw failure
    })
    await expect(commandDoctor()).rejects.toBe(failure)
    expect(close).toHaveBeenCalledTimes(1)
    expect((await inspectWalletRuntime(walletDir)).status).toBe('unlocked')
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('Verdict:'))
  })

  it('does not let an unreachable live owner fall back to a direct store', async () => {
    const owner = await openWalletRuntime(walletDir, { mode: 'daemon' })
    mocks.doctor.mockImplementation(async (deps: DoctorDeps) => {
      expect(currentWalletRuntime()).toBeUndefined()
      const opened = await deps.openStore?.(walletDir)
      expect(opened).toMatchObject({ ok: false, error: { code: 'WALLET_RUNTIME_BUSY' } })
      return {
        ...report,
        recall: { path: 'error', measuredMs: 0, turnCount: 0, error: 'WALLET_RUNTIME_BUSY' },
      }
    })
    try {
      await commandDoctor()
      expect(process.exitCode).toBe(1)
      expect(mocks.open).not.toHaveBeenCalled()
      expect((await inspectWalletRuntime(walletDir)).status).toBe('live')
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining('unreachable daemon does not permit direct-wallet fallback'),
      )
    } finally {
      await owner.close()
    }
  })

  it('still allows a live daemon diagnostic without opening another store', async () => {
    const owner = await openWalletRuntime(walletDir, { mode: 'daemon' })
    mocks.doctor.mockResolvedValue({
      ...report,
      daemonRunning: true,
      recall: { path: 'daemon', measuredMs: 1, turnCount: 1 },
    })
    try {
      await commandDoctor()
      expect(mocks.open).not.toHaveBeenCalled()
      expect(process.exitCode).toBe(0)
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining('reachable'))
    } finally {
      await owner.close()
    }
  })

  it('does not mask resource-close failure in a diagnostic receipt', async () => {
    let owned: WalletRuntime | undefined
    let closeOriginal: (() => Promise<void>) | undefined
    mocks.open.mockImplementationOnce(async () => {
      owned = currentWalletRuntime()
      if (!owned) throw new Error('missing diagnostic owner')
      closeOriginal = owned.close.bind(owned)
      const { WalletRuntimeError } = await import('../../src/store/wallet-runtime.ts')
      vi.spyOn(owned, 'close').mockRejectedValue(
        new WalletRuntimeError('WALLET_RESOURCE_CLOSE_UNPROVEN', 'synthetic-native'),
      )
      return { ok: true, value: { close: () => owned?.close() } as unknown as QMDStore }
    })
    mocks.doctor.mockImplementation(async (deps: DoctorDeps) => {
      await deps.openStore?.(walletDir)
      return report
    })
    try {
      await expect(commandDoctor()).rejects.toMatchObject({
        code: 'WALLET_RESOURCE_CLOSE_UNPROVEN',
      })
      expect((await inspectWalletRuntime(walletDir)).status).toBe('live')
      expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('Verdict:'))
    } finally {
      // No actual uncloseable/native resource was opened in this fixture.
      await closeOriginal?.()
    }
  })
})
