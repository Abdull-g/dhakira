import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ForgetStats } from '../../src/store/forget.ts'
import { assertWalletWriteLock, WalletWriteLockError } from '../../src/store/wallet-lock.ts'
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
  forget: vi.fn(),
  consolidate: vi.fn(),
  extract: vi.fn(),
}))
vi.mock('../../src/config/loader.js', () => ({ loadConfig: mocks.config }))
vi.mock('../../src/retrieval/store.js', () => ({
  createWalletStore: mocks.open,
  getStoreRuntime: mocks.runtime,
}))
vi.mock('../../src/store/forget.js', () => ({ runForget: mocks.forget }))
vi.mock('../../src/store/consolidate.js', () => ({ runConsolidation: mocks.consolidate }))
vi.mock('../../src/extraction/runner.js', () => ({ runExtraction: mocks.extract }))
const cli = await import('../../src/cli.ts')
const marker = 'SYNTHETIC_PRIVATE_SWEEP_PAYLOAD'
const clean: ForgetStats = {
  scanned: 0,
  forgotten: 0,
  byReason: { expired: 0, supersededAged: 0 },
  skippedCore: 0,
  failed: 0,
  status: 'complete',
  mutationAttempted: false,
  reindexAttempted: false,
  reindexed: false,
}
let wallet: string, runtime: WalletRuntime | undefined, store: QMDStore
let update: ReturnType<typeof vi.fn>, close: ReturnType<typeof vi.fn>
const exitCode = process.exitCode
function output() {
  return stripVTControlCharacters(
    [
      ...vi.mocked(console.log).mock.calls.flat(),
      ...vi.mocked(console.error).mock.calls.flat(),
    ].join('\n'),
  )
}
function privateError() {
  return Object.assign(new Error(marker, { cause: marker }), {
    code: marker,
    name: marker,
    stack: marker,
  })
}
it('explains disabled manual extraction without opening a wallet or changing it', async () => {
  mocks.config.mockResolvedValueOnce({
    ok: true,
    value: { walletDir: wallet, extraction: { apiKey: '' } },
  })
  await cli.commandExtract()
  expect(output()).toContain('Fact extraction is off.')
  expect(output()).not.toContain('Extraction complete')
  expect(mocks.open).not.toHaveBeenCalled()
  expect(mocks.extract).not.toHaveBeenCalled()
  expect(process.exitCode).toBe(1)
})

beforeEach(async () => {
  vi.clearAllMocks()
  runtime = undefined
  wallet = await mkdtemp(join(tmpdir(), 'sweep-cli-'))
  process.exitCode = 0
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.config.mockResolvedValue({
    ok: true,
    value: { walletDir: wallet, extraction: { local: true, apiKey: '' } },
  })
  update = vi.fn(async () => {
    expect(currentWalletRuntime()).toBe(runtime)
    await assertWalletWriteLock(wallet)
  })
  close = vi.fn(async () => {
    expect(currentWalletRuntime()).toBeUndefined()
    await runtime?.close()
  })
  store = {
    update,
    close,
    embed: vi.fn(() => {
      throw new Error('model forbidden')
    }),
  } as unknown as QMDStore
  mocks.runtime.mockImplementation(() => runtime)
  mocks.open.mockImplementation(async () => {
    try {
      runtime = await openWalletRuntime(wallet)
      return { ok: true, value: store }
    } catch (error) {
      return { ok: false, error }
    }
  })
  mocks.forget.mockResolvedValue({ ok: true, value: clean })
})
afterEach(async () => {
  await runtime?.close()
  vi.restoreAllMocks()
  process.exitCode = exitCode
  await rm(wallet, { recursive: true, force: true })
})

describe('safe sweep accounting and explicit lexical repair', () => {
  it.each([
    true,
    false,
  ])('preserves a known write and distinguishes failed/skipped refresh (attempted=%s)', async (attempted) => {
    mocks.forget.mockResolvedValue({
      ok: false,
      error: attempted
        ? privateError()
        : new WalletWriteLockError('WALLET_WRITE_OWNERSHIP_LOST', marker),
      stats: {
        ...clean,
        forgotten: 1,
        byReason: { expired: 1, supersededAged: 0 },
        status: 'partial',
        mutationAttempted: true,
        reindexAttempted: attempted,
      },
    })
    await cli.commandForget()
    expect(output()).toMatch(/Forgotten:\s+1/)
    expect(output()).toContain(attempted ? 'refresh failed' : 'refresh skipped')
    expect(output()).toContain('dhakira reindex')
    expect(output()).not.toContain('unchanged')
    expect(output()).not.toContain(marker)
    if (!attempted) expect(output()).toContain('WALLET_WRITE_OWNERSHIP_LOST')
    expect(process.exitCode).toBe(1)
  })
  it('does not infer no effects from zero confirmed writes after an attempted mutation', async () => {
    mocks.forget.mockResolvedValue({
      ok: false,
      error: privateError(),
      stats: { ...clean, status: 'failed', mutationAttempted: true },
    })
    await cli.commandForget()
    expect(output()).toContain('refresh skipped')
    expect(output()).toContain('unconfirmed effects remain possible')
    expect(output()).not.toContain('unchanged')
  })
  it('preserves typed BUSY without claiming refresh pending or exposing its private reason', async () => {
    mocks.forget.mockResolvedValue({
      ok: false,
      error: new WalletWriteLockError('WALLET_WRITE_BUSY', marker),
      stats: { ...clean, status: 'failed' },
    })
    await cli.commandForget()
    expect(output()).toContain('WALLET_WRITE_BUSY')
    expect(output()).toContain('not checked')
    expect(output()).not.toContain('refresh failed')
    expect(output()).not.toContain(marker)
  })
  it('contains generic thrown payloads, reports unknown counts and closes', async () => {
    mocks.forget.mockRejectedValue(privateError())
    await cli.commandForget()
    expect(output()).not.toContain(marker)
    expect(output()).toContain('effects are unknown')
    expect(output()).not.toMatch(/Forgotten:\s+0/)
    expect(process.exitCode).toBe(1)
    expect(close).toHaveBeenCalledOnce()
  })
  it('reports a successful no-op as no index check, never as a freshness guarantee', async () => {
    await cli.commandForget()
    expect(output()).toContain('Forget complete')
    expect(output()).toContain('not checked')
    expect(output()).not.toContain('unchanged')
    expect(process.exitCode).toBe(0)
  })
  it('retains confirmed forget effects when owned close is unproven', async () => {
    mocks.forget.mockResolvedValue({
      ok: true,
      value: {
        ...clean,
        forgotten: 2,
        mutationAttempted: true,
        reindexAttempted: true,
        reindexed: true,
      },
    })
    close.mockRejectedValueOnce(new WalletRuntimeError('WALLET_RESOURCE_CLOSE_UNPROVEN', marker))
    await cli.commandForget()
    expect(output()).toMatch(/Forgotten:\s+2/)
    expect(output()).toContain('WALLET_RESOURCE_CLOSE_UNPROVEN')
    expect(output()).not.toContain('Forget complete')
    expect(output()).not.toContain(marker)
    expect(process.exitCode).toBe(1)
  })
  it('provides separate lexical repair for partial consolidation instead of promising a retry', async () => {
    mocks.consolidate.mockResolvedValue({
      ok: true,
      value: {
        clustersFound: 1,
        merged: 0,
        leftAsIs: 0,
        sourcesSuperseded: 1,
        replacementsPersisted: 1,
        partial: 1,
        failed: 0,
        reindexAttempted: false,
        reindexed: false,
      },
    })
    await cli.commandConsolidate()
    expect(output()).toContain('Consolidation incomplete')
    expect(output()).toContain('refresh skipped')
    expect(output()).toContain('dhakira reindex')
    expect(output()).not.toContain('unchanged')
  })
  it('unknown consolidation failure does not invent zero confirmed effects', async () => {
    mocks.consolidate.mockResolvedValue({
      ok: false,
      error: new WalletWriteLockError('WALLET_WRITE_RECOVERY_REQUIRED', marker),
    })
    await cli.commandConsolidate()
    expect(output()).toContain('WALLET_WRITE_RECOVERY_REQUIRED')
    expect(output()).toContain('effects are unknown')
    expect(output()).not.toMatch(/Sources superseded:\s+0/)
    expect(output()).not.toContain(marker)
  })
  it('explicit no-op reindex still updates both canonical collections under ownership and closes before success', async () => {
    await cli.commandReindex()
    expect(update).toHaveBeenCalledExactlyOnceWith({ collections: ['memories', 'turns'] })
    expect(close).toHaveBeenCalledOnce()
    expect(store.embed).not.toHaveBeenCalled()
    expect(output()).toContain('Reindex complete (lexical only)')
    expect(close.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(console.log).mock.invocationCallOrder.at(-1)!,
    )
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
  })
  it('failed update has no success, retains possible partial index effects, and awaits close', async () => {
    update.mockRejectedValueOnce(privateError())
    await cli.commandReindex()
    expect(output()).toContain('Reindex incomplete')
    expect(output()).toContain('refresh failed')
    expect(output()).not.toContain('Reindex complete')
    expect(output()).not.toContain(marker)
    expect(close).toHaveBeenCalledOnce()
    expect(process.exitCode).toBe(1)
  })
  it('unproven close cannot turn a completed update into command success', async () => {
    close.mockRejectedValueOnce(new WalletRuntimeError('WALLET_RESOURCE_CLOSE_UNPROVEN', marker))
    await cli.commandReindex()
    expect(update).toHaveBeenCalledOnce()
    expect(output()).toContain('WALLET_RESOURCE_CLOSE_UNPROVEN')
    expect(output()).toContain('Index: updated')
    expect(output()).not.toContain('Reindex complete')
    expect(output()).not.toContain(marker)
    expect(process.exitCode).toBe(1)
  })
  it('refuses a live daemon owner without a listener, signals, update or filesystem fallback', async () => {
    const owner = await openWalletRuntime(wallet, { mode: 'daemon' })
    const kill = vi.spyOn(process, 'kill')
    try {
      await cli.commandReindex()
      expect(output()).toContain('WALLET_RUNTIME_BUSY')
      expect(output()).toContain('no direct-wallet fallback')
      expect(update).not.toHaveBeenCalled()
      expect(close).not.toHaveBeenCalled()
      expect(kill.mock.calls.every((args) => args[1] === 0)).toBe(true)
      expect((await inspectWalletRuntime(wallet)).status).toBe('live')
      expect(process.exitCode).toBe(1)
    } finally {
      await owner.close()
    }
  })
})

it('waits for actual close completion before emitting any success', async () => {
  let release!: () => void
  let entered!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const closing = new Promise<void>((resolve) => {
    entered = resolve
  })
  close.mockImplementationOnce(async () => {
    entered()
    await gate
    await runtime?.close()
  })
  const command = cli.commandReindex()
  await closing
  expect(output()).not.toContain('Reindex complete')
  expect((await inspectWalletRuntime(wallet)).status).toBe('live')
  release()
  await command
  expect(output()).toContain('Reindex complete (lexical only)')
  expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
})

it('extraction retains canonical and scheduled-forget effects when owned close rejects', async () => {
  mocks.extract.mockResolvedValue({
    ok: true,
    value: {
      conversationsProcessed: 1,
      factsExtracted: 3,
      memoriesCreated: 3,
      memoriesUpdated: 0,
      memoriesInvalidated: 0,
      forget: {
        status: 'partial',
        forgotten: 2,
        incomplete: true,
        indexRefresh: 'failed',
        indexRefreshPending: true,
        failureCode: 'FORGET_SWEEP_INCOMPLETE',
      },
      projectDocs: {
        version: 1,
        requested: 0,
        status: 'complete',
        verified: 0,
        verifiedEmpty: 0,
        notApplicable: 0,
        pending: 0,
        deferred: 0,
        legacyUnverifiedJournals: 1,
        diagnosticCodes: [],
      },
    },
  })
  close.mockRejectedValueOnce(new WalletRuntimeError('WALLET_RESOURCE_CLOSE_UNPROVEN', marker))
  await cli.commandExtract()
  expect(output()).toContain('Extraction command incomplete')
  expect(output()).not.toContain('Extraction complete')
  expect(output()).toMatch(/Memories created:\s+3/)
  expect(output()).toContain('confirmed retired: 2')
  expect(output()).toContain('WALLET_RESOURCE_CLOSE_UNPROVEN')
  expect(output()).toContain('Legacy document attempts unverified: 1')
  expect(output()).toContain('dhakira reindex')
  expect(output()).not.toContain(marker)
  expect(process.exitCode).toBe(1)
})
it.each([
  'throw',
  'result',
  'open',
  'config',
] as const)('extraction contains private %s failures without inventing zero effects', async (boundary) => {
  if (boundary === 'throw') mocks.extract.mockRejectedValueOnce(privateError())
  if (boundary === 'result')
    mocks.extract.mockResolvedValueOnce({ ok: false, error: privateError() })
  if (boundary === 'open') mocks.open.mockResolvedValueOnce({ ok: false, error: privateError() })
  if (boundary === 'config')
    mocks.config.mockResolvedValueOnce({ ok: false, error: privateError() })
  await cli.commandExtract()
  expect(output()).toContain('effects are unknown')
  expect(output()).not.toContain(marker)
  expect(output()).not.toContain('Extraction complete')
  expect(process.exitCode).toBe(1)
  expect(close).toHaveBeenCalledTimes(boundary === 'throw' || boundary === 'result' ? 1 : 0)
})

it.each([
  ['complete', 2, 1, 0, 0, 0],
  ['partial', 1, 1, 1, 0, 0],
  ['limited', 0, 0, 18, 2, 0],
  ['complete', 0, 0, 0, 0, 3],
] as const)('displays truthful document completion and safe retry guidance (%s)', async (status, verified, verifiedEmpty, pending, deferred, legacyUnverifiedJournals) => {
  mocks.extract.mockResolvedValue({
    ok: true,
    value: {
      conversationsProcessed: 1,
      factsExtracted: 1,
      memoriesCreated: 1,
      memoriesUpdated: 0,
      memoriesInvalidated: 0,
      memoriesNoop: 0,
      derivedRefreshPending: pending > 0,
      projectDocs: {
        version: 1,
        status,
        requested: verified + pending,
        verified,
        verifiedEmpty,
        notApplicable: 0,
        pending,
        deferred,
        legacyUnverifiedJournals,
        diagnosticCodes: pending ? ['PROJECT_DOC_REFRESH_FAILED'] : [],
      },
    },
  })
  await cli.commandExtract()
  expect(output()).toContain('verified: ' + verified + ' (empty: ' + verifiedEmpty + ')')
  expect(output()).toContain('pending: ' + pending)
  expect(output()).toContain('deferred: ' + deferred)
  if (pending) {
    expect(output()).toContain('dhakira extract')
    expect(output()).toContain('Committed sources are not re-extracted')
    expect(output()).toContain('PROJECT_DOC_REFRESH_FAILED')
    expect(output()).toContain('Extraction complete — follow-up incomplete')
    expect(process.exitCode).toBe(1)
  }
  if (legacyUnverifiedJournals) {
    expect(output()).toContain('Legacy document attempts unverified: ' + legacyUnverifiedJournals)
    expect(output()).not.toContain('; verified: 3 (')
  }
  expect(output()).not.toContain('SYNTHETIC_PRIVATE_PROJECT')
})
