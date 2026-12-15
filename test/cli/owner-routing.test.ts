import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ run: vi.fn(), config: vi.fn(), store: vi.fn() }))
vi.mock('../../src/cli-owner.js', () => ({
  runOwnerCommand: mocks.run,
  OWNER_USAGE: 'synthetic owner usage',
}))
vi.mock('../../src/config/loader.js', () => ({ loadConfig: mocks.config }))
vi.mock('../../src/retrieval/store.js', () => ({ createWalletStore: mocks.store }))

import { commandOwner } from '../../src/cli.ts'

let previous: typeof process.exitCode
beforeEach(() => {
  previous = process.exitCode
  vi.clearAllMocks()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  mocks.config.mockResolvedValue({ ok: true, value: { dashboard: { port: 4217 } } })
  mocks.run.mockResolvedValue(0)
})
afterEach(() => {
  process.exitCode = previous
  vi.restoreAllMocks()
})
describe('lazy owner CLI routing', () => {
  it('provides help without configuration or wallet access', async () => {
    await commandOwner(['help'])
    expect(console.log).toHaveBeenCalledWith('synthetic owner usage')
    expect(mocks.config).not.toHaveBeenCalled()
    expect(mocks.run).not.toHaveBeenCalled()
  })
  it('delegates exact arguments and configured dashboard port, preserving receipt exit status', async () => {
    mocks.run.mockResolvedValue(2)
    await commandOwner(['pending'])
    expect(mocks.run).toHaveBeenCalledWith(['pending'], { port: 4217 })
    expect(process.exitCode).toBe(2)
    expect(mocks.store).not.toHaveBeenCalled()
  })
  it('does not fall back to a store when configuration cannot be read', async () => {
    mocks.config.mockResolvedValue({ ok: false, error: new Error('config failed') })
    await expect(commandOwner(['policy'])).rejects.toThrow('config failed')
    expect(mocks.run).not.toHaveBeenCalled()
    expect(mocks.store).not.toHaveBeenCalled()
  })
})
