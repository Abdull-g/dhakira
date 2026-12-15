import { describe, expect, it, vi } from 'vitest'
import type { ConsolidationStats } from '../../src/store/consolidate.ts'
import type { ForgetStats } from '../../src/store/forget.ts'
import {
  consolidationReceipt,
  forgetReceipt,
  safeFailureCode,
} from '../../src/store/sweep-receipt.ts'

const complete: ForgetStats = {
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
describe('metadata-only receipt projection', () => {
  it('does not serialize arbitrary counts, codes, extra fields or diagnostic methods', () => {
    const marker = 'PRIVATE_RECEIPT_MARKER'
    const stringify = vi.fn(() => marker)
    const stats = {
      ...complete,
      forgotten: { toString: stringify },
      byReason: { expired: marker, supersededAged: -1 },
      privateContent: marker,
    } as unknown as ForgetStats
    const receipt = forgetReceipt({
      ok: false,
      stats,
      error: Object.assign(new Error(marker), { code: marker }),
    })
    expect(receipt).toMatchObject({
      incomplete: true,
      status: 'unknown',
      forgotten: null,
      byReason: { expired: null, supersededAged: null },
      failureCode: 'FORGET_SWEEP_INCOMPLETE',
    })
    expect(JSON.stringify(receipt)).not.toContain(marker)
    expect(stringify).not.toHaveBeenCalled()
  })
  it.each([
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ])('does not attest complete when a counter is invalid (%s)', (value) => {
    expect(forgetReceipt({ ok: true, value: { ...complete, scanned: value } })).toMatchObject({
      incomplete: true,
      scanned: null,
    })
  })
  it('does not count an error without consolidation stats as zero writes', () => {
    expect(consolidationReceipt({ ok: false, error: new Error('PRIVATE') })).toMatchObject({
      incomplete: true,
      sourcesSuperseded: null,
      replacementsPersisted: null,
      indexRefresh: 'unknown',
    })
  })
  it('does not attest complete with an invalid otherwise-no-op consolidation counter', () => {
    const stats: ConsolidationStats = {
      clustersFound: Number.NaN,
      merged: 0,
      leftAsIs: 0,
      sourcesSuperseded: 0,
      replacementsPersisted: 0,
      partial: 0,
      failed: 0,
      reindexAttempted: false,
      reindexed: false,
    }
    expect(consolidationReceipt({ ok: true, value: stats })).toMatchObject({
      incomplete: true,
      clustersFound: null,
      indexRefresh: 'not-checked',
    })
  })
  it('tolerates hostile error getters without exposing them or invoking stringification', () => {
    const stringify = vi.fn(() => 'PRIVATE')
    const error = {
      get code() {
        throw new Error('PRIVATE')
      },
      toString: stringify,
    }
    expect(safeFailureCode(error, 'FORGET_SWEEP_INCOMPLETE')).toBe('FORGET_SWEEP_INCOMPLETE')
    expect(stringify).not.toHaveBeenCalled()
  })
})
