import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ForgetStats } from '../../src/store/forget.ts'
import { WalletWriteLockError } from '../../src/store/wallet-lock.ts'

const logs = vi.hoisted(() => ({ warn: vi.fn() }))
vi.mock('../../src/utils/logger.js', () => ({
  createLogger: () => ({ warn: logs.warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}))
const entry = await import('../../src/index.ts')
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
let output: string
beforeEach(() => {
  vi.clearAllMocks()
  output = ''
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    output += chunk
    return true
  })
})
afterEach(() => {
  vi.restoreAllMocks()
})
describe('startup forget caller accounting without starting a daemon', () => {
  it.each([
    true,
    false,
  ])('shows confirmed effects on false result and pending refresh (%s)', (attempted) => {
    entry.reportStartupForget({
      ok: false,
      error: new WalletWriteLockError('WALLET_WRITE_OWNERSHIP_LOST', 'PRIVATE_STARTUP_PAYLOAD'),
      stats: {
        ...clean,
        forgotten: 2,
        byReason: { expired: 1, supersededAged: 1 },
        status: 'partial',
        mutationAttempted: true,
        reindexAttempted: attempted,
      },
    })
    expect(output).toContain('Retired 2 eligible memories (confirmed)')
    expect(logs.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        forgotten: 2,
        incomplete: true,
        indexRefreshPending: true,
        indexRefresh: attempted ? 'failed' : 'skipped',
        failureCode: 'WALLET_WRITE_OWNERSHIP_LOST',
      }),
    )
    expect(JSON.stringify(logs.warn.mock.calls)).not.toContain('PRIVATE_STARTUP_PAYLOAD')
  })
  it('does not turn a BUSY/no-effects receipt into success or a failed refresh', () => {
    entry.reportStartupForget({
      ok: false,
      error: new WalletWriteLockError('WALLET_WRITE_BUSY', 'PRIVATE_STARTUP_PAYLOAD'),
      stats: { ...clean, status: 'failed' },
    })
    expect(output).toBe('')
    expect(logs.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        failureCode: 'WALLET_WRITE_BUSY',
        forgotten: 0,
        indexRefresh: 'not-checked',
        indexRefreshPending: false,
      }),
    )
  })
  it('a generic rejection retains unknown effects without stringifying it', () => {
    const stringify = vi.fn(() => 'PRIVATE_STARTUP_PAYLOAD')
    entry.reportStartupForget(undefined, {
      message: 'PRIVATE_STARTUP_PAYLOAD',
      toString: stringify,
    })
    expect(logs.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        forgotten: null,
        indexRefresh: 'unknown',
        indexRefreshPending: true,
      }),
    )
    expect(stringify).not.toHaveBeenCalled()
    expect(JSON.stringify(logs.warn.mock.calls)).not.toContain('PRIVATE_STARTUP_PAYLOAD')
  })
  it('successful no-op is silent and does not attest index freshness', () => {
    entry.reportStartupForget({ ok: true, value: clean })
    expect(output).toBe('')
    expect(logs.warn).not.toHaveBeenCalled()
  })
})

it('retains confirmed startup writes when an enclosing lifetime rejects after the sweep result', () => {
  entry.reportStartupForget(
    {
      ok: true,
      value: {
        ...clean,
        forgotten: 1,
        mutationAttempted: true,
        reindexAttempted: true,
        reindexed: true,
      },
    },
    new WalletWriteLockError('WALLET_WRITE_OWNERSHIP_LOST', 'PRIVATE_OUTER_ERROR'),
  )
  expect(output).toContain('Retired 1 eligible memories (confirmed)')
  expect(logs.warn).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({
      forgotten: 1,
      incomplete: true,
      failureCode: 'WALLET_WRITE_OWNERSHIP_LOST',
      indexRefresh: 'updated',
    }),
  )
  expect(JSON.stringify(logs.warn.mock.calls)).not.toContain('PRIVATE_OUTER_ERROR')
})
