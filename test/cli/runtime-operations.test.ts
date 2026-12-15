import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { assertWalletWriteLock, inspectWalletWriteLock } from '../../src/store/wallet-lock.ts'
import {
  currentWalletRuntime,
  inspectWalletRuntime,
  openWalletRuntime,
  type WalletRuntime,
  WalletRuntimeError,
} from '../../src/store/wallet-runtime.ts'

const mocks = vi.hoisted(() => ({
  config: vi.fn(),
  open: vi.fn(),
  runtime: vi.fn(),
  record: vi.fn(),
  search: vi.fn(),
  extract: vi.fn(),
  consolidate: vi.fn(),
  forget: vi.fn(),
  profile: vi.fn(),
}))
vi.mock('../../src/config/loader.js', () => ({ loadConfig: mocks.config }))
vi.mock('../../src/retrieval/store.js', () => ({
  createWalletStore: mocks.open,
  getStoreRuntime: mocks.runtime,
}))
vi.mock('../../src/capture/record.js', () => ({ recordTurn: mocks.record }))
vi.mock('../../src/retrieval/search.js', () => ({ searchTurns: mocks.search }))
vi.mock('../../src/extraction/runner.js', () => ({ runExtraction: mocks.extract }))
vi.mock('../../src/store/consolidate.js', () => ({ runConsolidation: mocks.consolidate }))
vi.mock('../../src/store/forget.js', () => ({ runForget: mocks.forget }))
vi.mock('../../src/injection/profile.js', () => ({ loadProfile: mocks.profile }))
const {
  commandRecord,
  commandSearch,
  commandExtract,
  commandConsolidate,
  commandForget,
  commandProfile,
} = await import('../../src/cli.ts')

let walletDir: string
let store: QMDStore
let runtime: WalletRuntime | undefined
let close: ReturnType<typeof vi.fn>
const originalExitCode = process.exitCode
const mutations = [
  ['extract', commandExtract, mocks.extract],
  ['consolidate', commandConsolidate, mocks.consolidate],
  ['forget', commandForget, mocks.forget],
] as const
const allCommands = [
  ...mutations,
  ['record', () => commandRecord(['synthetic fact']), mocks.record],
  ['search', () => commandSearch(['synthetic query']), mocks.search],
] as const

beforeEach(async () => {
  vi.clearAllMocks()
  walletDir = await mkdtemp(join(tmpdir(), 'dhakira-cli-operations-'))
  process.exitCode = 0
  runtime = undefined
  mocks.config.mockResolvedValue({
    ok: true,
    value: { walletDir, extraction: {}, incognito: false },
  })
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  close = vi.fn(async () => {
    expect(currentWalletRuntime()).toBeUndefined()
    await runtime?.close()
  })
  store = { close } as unknown as QMDStore
  mocks.runtime.mockImplementation((value: object) => (value === store ? runtime : undefined))
  mocks.open.mockImplementation(async () => {
    try {
      runtime = await openWalletRuntime(walletDir)
      return { ok: true, value: store }
    } catch (error) {
      return { ok: false, error }
    }
  })
  mocks.record.mockResolvedValue({ ok: true, value: { id: 'turn_synthetic123', turnIndex: 0 } })
  mocks.search.mockResolvedValue({ ok: true, value: [] })
  mocks.extract.mockResolvedValue({
    ok: true,
    value: {
      conversationsProcessed: 0,
      factsExtracted: 0,
      memoriesCreated: 0,
      memoriesUpdated: 0,
      memoriesInvalidated: 0,
    },
  })
  mocks.consolidate.mockResolvedValue({
    ok: true,
    value: {
      clustersFound: 0,
      merged: 0,
      leftAsIs: 0,
      sourcesSuperseded: 0,
      replacementsPersisted: 0,
      partial: 0,
      failed: 0,
      reindexAttempted: false,
      reindexed: false,
    },
  })
  mocks.forget.mockResolvedValue({
    ok: true,
    value: {
      scanned: 0,
      forgotten: 0,
      byReason: { expired: 0, supersededAged: 0 },
      skippedCore: 0,
      failed: 0,
      status: 'complete',
      mutationAttempted: false,
      reindexAttempted: false,
      reindexed: false,
    },
  })
  mocks.profile.mockResolvedValue({ ok: true, value: '' })
})
afterEach(async () => {
  await runtime?.close()
  vi.restoreAllMocks()
  process.exitCode = originalExitCode
  await rm(walletDir, { recursive: true, force: true })
})

describe('whole-command runtime ownership', () => {
  it('prints confirmed forget writes and failed post-mutation refresh from an ok:false receipt', async () => {
    mocks.forget.mockResolvedValue({
      ok: false,
      error: new Error('Forget sweep incomplete'),
      stats: {
        scanned: 3,
        forgotten: 1,
        byReason: { expired: 1, supersededAged: 0 },
        skippedCore: 0,
        failed: 1,
        status: 'partial',
        mutationAttempted: true,
        reindexAttempted: true,
        reindexed: false,
      },
    })
    await commandForget()
    const output = vi.mocked(console.log).mock.calls.flat().join(' ')
    expect(output).toContain('Forget incomplete')
    expect(output).toContain('partial')
    expect(output).toContain('refresh failed; repair required')
    expect(output).toMatch(/Forgotten:\s+.*1/)
    expect(process.exitCode).toBe(1)
    expect(close).toHaveBeenCalledOnce()
  })

  it.each(
    allCommands,
  )('%s refuses another live owner without invoking engine work', async (_name, command, work) => {
    const owner = await openWalletRuntime(walletDir, { mode: 'daemon' })
    try {
      if (_name === 'forget' || _name === 'consolidate' || _name === 'extract') {
        await command()
        expect(process.exitCode).toBe(1)
        expect(
          [
            ...vi.mocked(console.log).mock.calls.flat(),
            ...vi.mocked(console.error).mock.calls.flat(),
          ].join(' '),
        ).toContain('WALLET_RUNTIME_BUSY')
      } else await expect(command()).rejects.toMatchObject({ code: 'WALLET_RUNTIME_BUSY' })
      expect(work).not.toHaveBeenCalled()
      expect(close).not.toHaveBeenCalled()
      expect((await inspectWalletRuntime(walletDir)).status).toBe('live')
      expect(await readdir(walletDir)).toEqual(['.wallet-runtime.lock'])
    } finally {
      await owner.close()
    }
  })

  it.each(
    mutations,
  )('%s owns the full fact mutation and closes outside both lock/activity', async (_name, command, work) => {
    const original = work.getMockImplementation()
    if (!original) throw new Error('missing synthetic implementation')
    work.mockImplementation(async (...args: unknown[]) => {
      expect(currentWalletRuntime()).toBe(runtime)
      await assertWalletWriteLock(walletDir)
      return original(...args)
    })
    await command()
    expect(work).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
    expect((await inspectWalletRuntime(walletDir)).status).toBe('unlocked')
    expect((await inspectWalletWriteLock(walletDir)).status).toBe('unlocked')
  })

  it('record obtains ownership before publication and reuses the store without a fact lock', async () => {
    mocks.record.mockImplementation(async (_wallet, _text, opts) => {
      expect(opts.store).toBe(store)
      await opts.capture.authorize()
      expect(currentWalletRuntime()).toBe(runtime)
      expect((await inspectWalletRuntime(walletDir)).status).toBe('live')
      expect((await inspectWalletWriteLock(walletDir)).status).toBe('unlocked')
      return { ok: true, value: { id: 'turn_synthetic123', turnIndex: 0 } }
    })
    await commandRecord(['synthetic fact'])
    expect(close).toHaveBeenCalledTimes(1)
    expect((await inspectWalletRuntime(walletDir)).status).toBe('unlocked')
  })

  it('search registers the complete retrieval instead of just store calls', async () => {
    mocks.search.mockImplementation(async () => {
      expect(currentWalletRuntime()).toBe(runtime)
      expect((await inspectWalletWriteLock(walletDir)).status).toBe('unlocked')
      return { ok: true, value: [] }
    })
    await commandSearch(['synthetic query'])
    expect(close).toHaveBeenCalledTimes(1)
    expect((await inspectWalletRuntime(walletDir)).status).toBe('unlocked')
  })

  it.each(
    allCommands,
  )('%s closes owned resources after engine throws', async (_name, command, work) => {
    work.mockRejectedValueOnce(new Error('synthetic-work-failed'))
    if (_name === 'forget' || _name === 'consolidate' || _name === 'extract') {
      await command()
      expect(process.exitCode).toBe(1)
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('effects are unknown'))
    } else await expect(command()).rejects.toThrow('synthetic-work-failed')
    expect(close).toHaveBeenCalledTimes(1)
    expect((await inspectWalletRuntime(walletDir)).status).toBe('unlocked')
    expect((await inspectWalletWriteLock(walletDir)).status).toBe('unlocked')
  })

  it.each(allCommands)('%s closes before reporting Result.err', async (name, command, work) => {
    work.mockResolvedValueOnce({ ok: false, error: new Error('synthetic-result-failed') })
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('test-exit')
    }) as never)
    if (name === 'forget' || name === 'consolidate' || name === 'extract') {
      await command()
      expect(process.exitCode).toBe(1)
      expect(exit).not.toHaveBeenCalled()
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('effects are unknown'))
      expect(close.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(console.error).mock.invocationCallOrder[0],
      )
    } else {
      await expect(command()).rejects.toThrow('test-exit')
      expect(close.mock.invocationCallOrder[0]).toBeLessThan(exit.mock.invocationCallOrder[0])
    }
    expect(close).toHaveBeenCalledTimes(1)
    expect((await inspectWalletRuntime(walletDir)).status).toBe('unlocked')
  })

  it('does not print success if native/store close cannot be proven', async () => {
    close.mockImplementationOnce(async () => {
      throw new WalletRuntimeError('WALLET_RESOURCE_CLOSE_UNPROVEN', 'synthetic-native')
    })
    await expect(commandRecord(['synthetic fact'])).rejects.toMatchObject({
      code: 'WALLET_RESOURCE_CLOSE_UNPROVEN',
    })
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('Recorded as turn'))
    expect((await inspectWalletRuntime(walletDir)).status).toBe('live')
  })

  it('incognito record does not open a store or acquire a file owner', async () => {
    mocks.config.mockResolvedValueOnce({ ok: true, value: { walletDir, incognito: true } })
    vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('test-exit')
    }) as never)
    await expect(commandRecord(['synthetic fact'])).rejects.toThrow('test-exit')
    expect(mocks.open).not.toHaveBeenCalled()
    expect(mocks.record).not.toHaveBeenCalled()
    expect(await readdir(walletDir)).toEqual([])
  })

  it('profile respects a live runtime rather than reading around the owner', async () => {
    const owner = await openWalletRuntime(walletDir, { mode: 'daemon' })
    try {
      await expect(commandProfile()).rejects.toMatchObject({ code: 'WALLET_RUNTIME_BUSY' })
      expect(mocks.profile).not.toHaveBeenCalled()
      expect(mocks.open).not.toHaveBeenCalled()
    } finally {
      await owner.close()
    }
  })

  it('profile owns its direct file read without opening a store', async () => {
    mocks.profile.mockImplementationOnce(async () => {
      expect(currentWalletRuntime()).toBeDefined()
      expect((await inspectWalletRuntime(walletDir)).status).toBe('live')
      return { ok: true, value: '' }
    })
    await commandProfile()
    expect(mocks.open).not.toHaveBeenCalled()
    expect((await inspectWalletRuntime(walletDir)).status).toBe('unlocked')
  })
})
