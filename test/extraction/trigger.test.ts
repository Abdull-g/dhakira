import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WalletConfig } from '../../src/config/schema.js'

const runExtractionMock = vi.fn()
const warnMock = vi.fn()
let wallet: string
let extra: string
let trigger: typeof import('../../src/extraction/trigger.js')
const store = {} as QMDStore
function config(walletDir = wallet): WalletConfig {
  return {
    walletDir,
    incognito: false,
    extraction: { local: true, apiKey: '', model: 'synthetic', baseUrl: 'https://invalid.example' },
  } as WalletConfig
}
function success() {
  return {
    ok: true,
    value: {
      conversationsProcessed: 0,
      factsExtracted: 0,
      memoriesCreated: 0,
      memoriesUpdated: 0,
      memoriesInvalidated: 0,
      memoriesNoop: 0,
    },
  }
}
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}
async function state(dir = wallet) {
  return JSON.parse(await readFile(join(dir, '.extraction-state.json'), 'utf8'))
}
async function seed(value: unknown, dir = wallet) {
  await writeFile(join(dir, '.extraction-state.json'), JSON.stringify(value))
}
async function load() {
  vi.resetModules()
  vi.doMock('../../src/extraction/runner.js', async (original) => ({
    ...(await original<typeof import('../../src/extraction/runner.js')>()),
    runExtraction: runExtractionMock,
  }))
  vi.doMock('../../src/utils/logger.js', () => ({
    createLogger: () => ({ warn: warnMock, info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  }))
  return import('../../src/extraction/trigger.js')
}
beforeEach(async () => {
  wallet = await mkdtemp(join(tmpdir(), 'trigger-owner-'))
  extra = await mkdtemp(join(tmpdir(), 'trigger-other-'))
  runExtractionMock.mockReset().mockResolvedValue(success())
  warnMock.mockReset()
  trigger = await load()
})
afterEach(async () => {
  await trigger.flushTriggeredExtraction()
  vi.doUnmock('node:fs/promises')
  await rm(wallet, { recursive: true, force: true })
  await rm(extra, { recursive: true, force: true })
})

describe('durable per-wallet trigger intent', () => {
  it('keeps retry intent for derived follow-up while consuming already-extracted capture count', async () => {
    await seed({ capturedSinceLastTrigger: 10, extractionRequested: true })
    runExtractionMock.mockResolvedValueOnce({
      ...success(),
      value: { ...success().value, derivedRefreshPending: true },
    })
    await trigger.resumePendingExtraction(wallet, store, config())
    await trigger.flushTriggeredExtraction()
    expect(await state()).toMatchObject({ capturedSinceLastTrigger: 0, extractionRequested: true })
    await trigger.resumePendingExtraction(wallet, store, config())
    await trigger.flushTriggeredExtraction()
    expect(await state()).toMatchObject({ capturedSinceLastTrigger: 0, extractionRequested: false })
  })

  it.each([
    10, 50,
  ])('starts after the applicable %i-capture threshold without a model wait in capture', async (limit) => {
    if (limit === 50) await seed({ lastRunAt: '2026-01-01T00:00:00.000Z' })
    for (let i = 0; i < limit - 1; i++)
      await trigger.maybeTriggerExtraction(wallet, store, config())
    expect(runExtractionMock).not.toHaveBeenCalled()
    await trigger.maybeTriggerExtraction(wallet, store, config())
    await trigger.flushTriggeredExtraction()
    expect(runExtractionMock).toHaveBeenCalledTimes(1)
    expect(await state()).toMatchObject({ capturedSinceLastTrigger: 0, extractionRequested: false })
  }, 20000) // Fifty fsync-backed writes are ordering coverage, not a latency benchmark.
  it('resumes the persisted counter after module restart without a cached process-global value', async () => {
    for (let i = 0; i < 7; i++) await trigger.maybeTriggerExtraction(wallet, store, config())
    expect((await state()).capturedSinceLastTrigger).toBe(7)
    trigger = await load()
    for (let i = 0; i < 3; i++) await trigger.maybeTriggerExtraction(wallet, store, config())
    await trigger.flushTriggeredExtraction()
    expect(runExtractionMock).toHaveBeenCalledTimes(1)
  })
  it('keeps wallet counters independent', async () => {
    for (let i = 0; i < 9; i++) await trigger.maybeTriggerExtraction(wallet, store, config())
    await trigger.maybeTriggerExtraction(extra, store, config(extra))
    expect((await state()).capturedSinceLastTrigger).toBe(9)
    expect((await state(extra)).capturedSinceLastTrigger).toBe(1)
    expect(runExtractionMock).not.toHaveBeenCalled()
  })
  it('failed extraction retains the count and request; startup resume retries without inventing a capture', async () => {
    await seed({ capturedSinceLastTrigger: 9 })
    runExtractionMock.mockResolvedValueOnce({
      ok: false,
      error: new Error('synthetic model failure'),
    })
    await trigger.maybeTriggerExtraction(wallet, store, config())
    await trigger.flushTriggeredExtraction()
    expect(await state()).toMatchObject({
      capturedSinceLastTrigger: 10,
      extractionRequested: true,
      lastRunAt: null,
    })
    expect(runExtractionMock).toHaveBeenCalledTimes(1)
    await trigger.resumePendingExtraction(wallet, store, config())
    await trigger.flushTriggeredExtraction()
    expect(runExtractionMock).toHaveBeenCalledTimes(2)
    expect(await state()).toMatchObject({ capturedSinceLastTrigger: 0, extractionRequested: false })
  })
  it('an ineligible startup resume does not run a model', async () => {
    await seed({ capturedSinceLastTrigger: 4 })
    await trigger.resumePendingExtraction(wallet, store, config())
    await trigger.flushTriggeredExtraction()
    expect(runExtractionMock).not.toHaveBeenCalled()
    expect((await state()).capturedSinceLastTrigger).toBe(4)
  })
  it('incognito never persists or schedules extraction', async () => {
    const cfg = { ...config(), incognito: true }
    await trigger.maybeTriggerExtraction(wallet, store, cfg)
    await trigger.resumePendingExtraction(wallet, store, cfg)
    await trigger.flushTriggeredExtraction()
    expect(runExtractionMock).not.toHaveBeenCalled()
    await expect(readFile(join(wallet, '.extraction-state.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })
  it.each([
    '{broken',
    '[]',
    '{"capturedSinceLastTrigger":-1}',
    '{"capturedSinceLastTrigger":null}',
    '{"processedConversationIds":null}',
    '{"processedConversationIds":[42]}',
    '{"rollingSummary":null}',
    '{"lastRunAt":42}',
    '{"extractionRequested":"yes"}',
  ])('fails closed without replacing corrupt state %s', async (content) => {
    await writeFile(join(wallet, '.extraction-state.json'), content)
    await expect(trigger.maybeTriggerExtraction(wallet, store, config())).rejects.toMatchObject({
      code: 'EXTRACTION_STATE_CORRUPT',
    })
    expect(await readFile(join(wallet, '.extraction-state.json'), 'utf8')).toBe(content)
    expect(runExtractionMock).not.toHaveBeenCalled()
  })
})

describe('short capture state work versus detached extraction ownership', () => {
  it('serializes sibling trigger RMW calls under a shared outer operation', async () => {
    const { withWalletWriteLock } = await import('../../src/store/wallet-lock.js')
    await withWalletWriteLock(wallet, async () => {
      await Promise.all(
        Array.from({ length: 8 }, () => trigger.maybeTriggerExtraction(wallet, store, config())),
      )
    })
    expect((await state()).capturedSinceLastTrigger).toBe(8)
    expect(runExtractionMock).not.toHaveBeenCalled()
  })
  it('flush includes the post-persistence scheduling continuation', async () => {
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    const scheduling = gate()
    const finish = gate()
    let held = false
    vi.doMock('node:fs/promises', () => ({
      ...actual,
      realpath: async (path: string) => {
        const canonical = await actual.realpath(path)
        if (path === wallet && !held) {
          const raw = await actual
            .readFile(join(wallet, '.extraction-state.json'), 'utf8')
            .catch(() => '{}')
          if (JSON.parse(raw).extractionRequested === true) {
            held = true
            scheduling.resolve()
            await finish.promise
          }
        }
        return canonical
      },
    }))
    trigger = await load()
    await seed({ capturedSinceLastTrigger: 9 })
    const capture = trigger.maybeTriggerExtraction(wallet, store, config())
    await scheduling.promise
    let flushed = false
    const flush = trigger.flushTriggeredExtraction().then(() => {
      flushed = true
    })
    try {
      await new Promise((resolve) => setImmediate(resolve))
      expect(flushed).toBe(false)
    } finally {
      finish.resolve()
    }
    await capture
    await flush
    expect(runExtractionMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    false,
    true,
  ])('an expired scheduling context cannot leave a phantom queued job (existing=%s)', async (existing) => {
    if (existing) trigger.createCommittedCaptureDiscovery(wallet, store, config())
    const { withWalletWriteLock } = await import('../../src/store/wallet-lock.js')
    await seed({ capturedSinceLastTrigger: 10, extractionRequested: true })
    const later = gate()
    let escaped!: Promise<void>
    await withWalletWriteLock(wallet, async () => {
      escaped = (async () => {
        await later.promise
        await trigger.resumePendingExtraction(wallet, store, config())
      })()
    })
    later.resolve()
    await expect(escaped).rejects.toMatchObject({ code: 'WALLET_WRITE_CONTEXT_EXPIRED' })
    await trigger.flushTriggeredExtraction()
    expect(runExtractionMock).not.toHaveBeenCalled()
    await trigger.resumePendingExtraction(wallet, store, config())
    await trigger.flushTriggeredExtraction()
    expect(
      runExtractionMock,
      JSON.stringify({ warnings: warnMock.mock.calls }),
    ).toHaveBeenCalledTimes(1)
    expect(await state()).toMatchObject({ capturedSinceLastTrigger: 0, extractionRequested: false })
  })

  it('does not lend capture ownership to background model work', async () => {
    const { withWalletWriteLock, inspectWalletWriteLock } = await import(
      '../../src/store/wallet-lock.js'
    )
    await seed({ capturedSinceLastTrigger: 9 })
    let captureToken = ''
    let backgroundToken = ''
    runExtractionMock.mockImplementationOnce(async () => {
      backgroundToken = (await inspectWalletWriteLock(wallet)).owner?.token ?? ''
      return success()
    })
    await withWalletWriteLock(wallet, async () => {
      captureToken = (await inspectWalletWriteLock(wallet)).owner?.token ?? ''
      await trigger.maybeTriggerExtraction(wallet, store, config())
      expect(runExtractionMock).not.toHaveBeenCalled()
      await trigger.flushTriggerState()
    })
    await trigger.flushTriggeredExtraction()
    expect(backgroundToken).not.toBe('')
    expect(backgroundToken).not.toBe(captureToken)
  })
  it('returns busy rather than waiting behind an active model operation', async () => {
    await seed({ capturedSinceLastTrigger: 9 })
    const entered = gate()
    const finish = gate()
    runExtractionMock.mockImplementationOnce(async () => {
      entered.resolve()
      await finish.promise
      return success()
    })
    await trigger.maybeTriggerExtraction(wallet, store, config())
    await entered.promise
    await expect(trigger.maybeTriggerExtraction(wallet, store, config())).rejects.toMatchObject({
      code: 'WALLET_WRITE_BUSY',
    })
    expect((await state()).capturedSinceLastTrigger).toBe(10)
    finish.resolve()
    await trigger.flushTriggeredExtraction()
    expect((await state()).capturedSinceLastTrigger).toBe(0)
  })
  it('counts only successful concurrent RMW operations, with no lost accepted increments', async () => {
    await seed({ lastRunAt: '2026-01-01T00:00:00.000Z', customOwnerField: 'preserve' })
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, () => trigger.maybeTriggerExtraction(wallet, store, config())),
    )
    const accepted = results.filter((r) => r.status === 'fulfilled').length
    expect(accepted).toBeGreaterThan(0)
    expect((await state()).capturedSinceLastTrigger).toBe(accepted)
    expect((await state()).customOwnerField).toBe('preserve')
    expect(
      results
        .filter((r) => r.status === 'rejected')
        .every(
          (r) =>
            'reason' in r &&
            ['WALLET_WRITE_BUSY', 'WALLET_WRITE_RECOVERY_REQUIRED'].includes(r.reason.code),
        ),
    ).toBe(true)
  })
  it('merges trigger increments with runner state checkpoints under the same owner', async () => {
    const { withWalletWriteLock } = await import('../../src/store/wallet-lock.js')
    const { updateExtractionState } = await import('../../src/extraction/runner.js')
    await withWalletWriteLock(wallet, async () => {
      await updateExtractionState(wallet, (current) => ({
        ...current,
        processedConversationIds: ['conv_done'],
        rollingSummary: 'summary',
        lastRunAt: '2026-01-01T00:00:00.000Z',
      }))
      await trigger.maybeTriggerExtraction(wallet, store, config())
    })
    expect(await state()).toMatchObject({
      processedConversationIds: ['conv_done'],
      rollingSummary: 'summary',
      capturedSinceLastTrigger: 1,
    })
  })
})
