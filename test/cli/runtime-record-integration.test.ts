import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  currentWalletRuntime,
  inspectWalletRuntime,
  openWalletRuntime,
  type WalletRuntime,
} from '../../src/store/wallet-runtime.ts'

const mocks = vi.hoisted(() => ({
  config: vi.fn(),
  open: vi.fn(),
  runtime: vi.fn(),
  index: vi.fn(),
}))
vi.mock('../../src/config/loader.js', () => ({ loadConfig: mocks.config }))
vi.mock('../../src/retrieval/store.js', () => ({
  createWalletStore: mocks.open,
  getStoreRuntime: mocks.runtime,
}))
vi.mock('../../src/retrieval/indexer.js', () => ({ indexTurnPair: mocks.index }))
const { commandRecord } = await import('../../src/cli.ts')
let walletDir: string
let runtime: WalletRuntime | undefined
let store: QMDStore
let close: ReturnType<typeof vi.fn>

beforeEach(async () => {
  vi.clearAllMocks()
  runtime = undefined
  walletDir = await mkdtemp(join(tmpdir(), 'dhakira-cli-record-integration-'))
  mocks.config.mockResolvedValue({ ok: true, value: { walletDir, incognito: false } })
  close = vi.fn(async () => {
    await runtime?.close()
  })
  store = { close } as unknown as QMDStore
  mocks.runtime.mockImplementation((value) => (value === store ? runtime : undefined))
  mocks.open.mockImplementation(async () => {
    try {
      runtime = await openWalletRuntime(walletDir)
      return { ok: true, value: store }
    } catch (error) {
      return { ok: false, error }
    }
  })
  mocks.index.mockImplementation(async () => {
    expect(currentWalletRuntime()).toBe(runtime)
    expect((await inspectWalletRuntime(walletDir)).status).toBe('live')
  })
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(async () => {
  await runtime?.close()
  vi.restoreAllMocks()
  await rm(walletDir, { recursive: true, force: true })
})

describe('real capture publication through owned CLI', () => {
  it('writes a real committed record and drains only after index registration', async () => {
    await commandRecord(['synthetic preference for strict types'])
    const files = await readdir(join(walletDir, 'turns', 'events'))
    expect(files).toHaveLength(1)
    expect(await readFile(join(walletDir, 'turns', 'events', files[0]), 'utf8')).toContain(
      'synthetic preference for strict types',
    )
    expect(mocks.index).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
    expect((await inspectWalletRuntime(walletDir)).status).toBe('unlocked')
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Recorded as turn'))
  })

  it('does not publish capture files when another runtime owns the wallet', async () => {
    const owner = await openWalletRuntime(walletDir, { mode: 'daemon' })
    try {
      await expect(commandRecord(['must not be published'])).rejects.toMatchObject({
        code: 'WALLET_RUNTIME_BUSY',
      })
      expect(await readdir(walletDir)).toEqual(['.wallet-runtime.lock'])
      expect(mocks.index).not.toHaveBeenCalled()
      expect(close).not.toHaveBeenCalled()
    } finally {
      await owner.close()
    }
  })
})
