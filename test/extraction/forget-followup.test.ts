import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ForgetStats } from '../../src/store/forget.ts'
import { WalletWriteLockError } from '../../src/store/wallet-lock.ts'

const mocks = vi.hoisted(() => ({ forget: vi.fn(), warn: vi.fn(), info: vi.fn() }))
vi.mock('../../src/store/forget.js', () => ({ runForget: mocks.forget }))
vi.mock('../../src/extraction/session-reconstructor.js', () => ({
  reconstructSessions: async () => [],
}))
vi.mock('../../src/utils/logger.js', () => ({
  createLogger: () => ({ warn: mocks.warn, info: mocks.info, error: vi.fn(), debug: vi.fn() }),
}))

import { runExtraction } from '../../src/extraction/runner.ts'

const marker = 'SYNTHETIC_PRIVATE_FORGET_FOLLOWUP'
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
let wallet: string, store: QMDStore
beforeEach(async () => {
  vi.clearAllMocks()
  wallet = await mkdtemp(join(tmpdir(), 'forget-followup-'))
  store = { update: vi.fn(), embed: vi.fn() } as unknown as QMDStore
  mocks.forget.mockResolvedValue({ ok: true, value: clean })
})
afterEach(async () => {
  await rm(wallet, { recursive: true, force: true })
})
async function run() {
  return runExtraction(wallet, store, {
    model: 'forbidden',
    local: true,
    apiKey: '',
    baseUrl: 'https://invalid.example',
  })
}
describe('scheduled forget accounting is separate from canonical extraction', () => {
  it.each([
    true,
    false,
  ])('exposes confirmed writes, typed failure and pending failed/skipped refresh (%s)', async (attempted) => {
    mocks.forget.mockResolvedValue({
      ok: false,
      error: new WalletWriteLockError('WALLET_WRITE_OWNERSHIP_LOST', marker),
      stats: {
        ...clean,
        forgotten: 1,
        status: 'partial',
        mutationAttempted: true,
        reindexAttempted: attempted,
      },
    })
    const result = await run()
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.forget).toMatchObject({
      forgotten: 1,
      incomplete: true,
      failureCode: 'WALLET_WRITE_OWNERSHIP_LOST',
      indexRefresh: attempted ? 'failed' : 'skipped',
      indexRefreshPending: true,
    })
    expect(result.value.derivedRefreshPending).toBeUndefined()
    expect(
      JSON.parse(await readFile(join(wallet, '.extraction-state.json'), 'utf8'))
        .extractionRequested,
    ).toBe(false)
    expect(store.update).not.toHaveBeenCalled()
    expect(store.embed).not.toHaveBeenCalled()
    expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain(marker)
    expect(JSON.stringify(mocks.warn.mock.calls)).toContain('dhakira reindex')
  })
  it('reports zero confirmed-but-attempted work as incomplete with pending refresh', async () => {
    mocks.forget.mockResolvedValue({
      ok: false,
      error: new Error(marker),
      stats: { ...clean, status: 'failed', mutationAttempted: true },
    })
    const result = await run()
    expect(result).toMatchObject({
      ok: true,
      value: {
        forget: {
          forgotten: 0,
          mutationAttempted: true,
          incomplete: true,
          indexRefreshPending: true,
        },
      },
    })
    expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain(marker)
  })
  it('reports BUSY with no effects without fabricating a refresh failure', async () => {
    mocks.forget.mockResolvedValue({
      ok: false,
      error: new WalletWriteLockError('WALLET_WRITE_BUSY', marker),
      stats: { ...clean, status: 'failed' },
    })
    expect(await run()).toMatchObject({
      ok: true,
      value: {
        forget: {
          failureCode: 'WALLET_WRITE_BUSY',
          forgotten: 0,
          mutationAttempted: false,
          indexRefresh: 'not-checked',
          indexRefreshPending: false,
          incomplete: true,
        },
      },
    })
    expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain(marker)
  })
  it('generic throws retain unknown effects and never stringify private payloads', async () => {
    const stringify = vi.fn(() => marker)
    mocks.forget.mockRejectedValue({ code: marker, message: marker, toString: stringify })
    expect(await run()).toMatchObject({
      ok: true,
      value: {
        forget: {
          forgotten: null,
          mutationAttempted: null,
          incomplete: true,
          indexRefresh: 'unknown',
          indexRefreshPending: true,
          failureCode: 'FORGET_SWEEP_INCOMPLETE',
        },
      },
    })
    expect(stringify).not.toHaveBeenCalled()
    expect(JSON.stringify([...mocks.warn.mock.calls, ...mocks.info.mock.calls])).not.toContain(
      marker,
    )
  })
  it('a successful no-op does not attest index freshness or schedule retries', async () => {
    expect(await run()).toMatchObject({
      ok: true,
      value: {
        forget: {
          status: 'complete',
          incomplete: false,
          forgotten: 0,
          indexRefresh: 'not-checked',
          indexRefreshPending: false,
        },
      },
    })
    expect(mocks.warn).not.toHaveBeenCalled()
  })
})
