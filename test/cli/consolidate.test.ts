import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  config: vi.fn(),
  open: vi.fn(),
  close: vi.fn(),
  consolidate: vi.fn(),
}))
vi.mock('../../src/config/loader.js', () => ({ loadConfig: mocks.config }))
vi.mock('../../src/retrieval/store.js', () => ({
  createWalletStore: mocks.open,
  getStoreRuntime: () => undefined,
}))
vi.mock('../../src/store/wallet-runtime.js', () => ({
  withWalletActivity: (_wallet: string, _kind: string, work: () => Promise<unknown>) => work(),
}))
vi.mock('../../src/store/wallet-lock.js', () => ({
  withWalletWriteLock: (_wallet: string, work: () => Promise<unknown>) => work(),
}))
vi.mock('../../src/store/consolidate.js', () => ({ runConsolidation: mocks.consolidate }))
const { commandConsolidate } = await import('../../src/cli.ts')
const originalExitCode = process.exitCode
const stats = {
  clustersFound: 1,
  merged: 1,
  leftAsIs: 0,
  sourcesSuperseded: 2,
  replacementsPersisted: 1,
  partial: 0,
  failed: 0,
  reindexAttempted: true,
  reindexed: true,
}
beforeEach(() => {
  vi.clearAllMocks()
  process.exitCode = 0
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.config.mockResolvedValue({
    ok: true,
    value: { walletDir: '/tmp/synthetic-consolidate', extraction: {} },
  })
  mocks.open.mockResolvedValue({ ok: true, value: { close: mocks.close } })
  mocks.close.mockResolvedValue(undefined)
  mocks.consolidate.mockResolvedValue({ ok: true, value: stats })
})
afterEach(() => {
  process.exitCode = originalExitCode
  vi.restoreAllMocks()
})
describe('consolidation CLI receipts', () => {
  it('closes its store and reports completed effects', async () => {
    await commandConsolidate()
    expect(mocks.close).toHaveBeenCalledTimes(1)
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Consolidation complete'))
    expect(process.exitCode).toBe(0)
  })
  it.each([
    { partial: 1 },
    { failed: 1 },
    { reindexed: false },
  ])('does not claim success for incomplete effects: %j', async (changes) => {
    mocks.consolidate.mockResolvedValue({ ok: true, value: { ...stats, ...changes } })
    await commandConsolidate()
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Consolidation incomplete'))
    expect(process.exitCode).toBe(1)
    expect(mocks.close).toHaveBeenCalledTimes(1)
  })
})
