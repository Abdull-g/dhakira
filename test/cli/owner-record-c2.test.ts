import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { recordContentDigest } from '../../src/capture/record-content.js'
import { openWalletRuntime, type WalletRuntime } from '../../src/store/wallet-runtime.js'
const mocks = vi.hoisted(() => ({ config: vi.fn(), open: vi.fn(), runtime: vi.fn(), record: vi.fn() }))
vi.mock('../../src/config/loader.js', () => ({ loadConfig: mocks.config }))
vi.mock('../../src/retrieval/store.js', () => ({ createWalletStore: mocks.open, getStoreRuntime: mocks.runtime }))
vi.mock('../../src/capture/record.js', () => ({ recordTurn: mocks.record }))
const { commandRecord } = await import('../../src/cli.js')
let wallet: string, owner: WalletRuntime | undefined
let close: ReturnType<typeof vi.fn>, exit: ReturnType<typeof vi.spyOn>
beforeEach(async () => {
  vi.clearAllMocks()
  owner = undefined
  wallet = await realpath(await mkdtemp(join(tmpdir(), 'c2-cli-adapter-')))
  await writeFile(join(wallet, 'config.yaml'), 'incognito: false\n')
  mocks.config.mockResolvedValue({ ok: true, value: { walletDir: wallet, incognito: false } })
  close = vi.fn(async () => { await owner?.close() })
  const store = { close } as unknown as QMDStore
  mocks.runtime.mockImplementation((s) => s === store ? owner : undefined)
  mocks.open.mockImplementation(async () => { owner = await openWalletRuntime(wallet); return { ok: true, value: store } })
  mocks.record.mockImplementation(async (_w, _content, opts) => ({ ok: true, value: {
    id: 'turn_' + opts.eventId.slice(6), eventId: opts.eventId, durable: true, captureState: 'committed',
    indexed: false, duplicate: false, followUp: { index: 'pending', extraction: 'not-required' } } }))
  exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('test process.exit') }) as never)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(async () => {
  await owner?.close()
  vi.restoreAllMocks()
  await rm(wallet, { recursive: true, force: true })
})
it.each([
  ['--wat'], ['--event-id'], ['--preview', '--inspect', 'event_' + 'a'.repeat(32)],
  ['--preview', '--preview', 'x'], ['--acknowledge-paused', 'x'],
  ['--event-id', 'bad', 'x'], ['--expected-revision', 'prv_' + 'a'.repeat(64), 'x'],
  ['--inspect', 'event_' + 'a'.repeat(32), 'content'],
].map(args => [args]))('P1 CLI rejects malformed explicit modes %j without opening a store', async args => {
  await expect(commandRecord(args)).rejects.toThrow('test process.exit')
  expect(exit).toHaveBeenCalledWith(2)
  expect(mocks.record).not.toHaveBeenCalled()
  expect(mocks.open).not.toHaveBeenCalled()
})
it('P2 CLI joins positional content and keeps literal post-separator flags, full identity and close', async () => {
  const id = 'event_' + 'd'.repeat(64)
  await commandRecord(['--event-id', id, '--', 'first', '--literal', 'last'])
  expect(mocks.record.mock.calls[0][1]).toBe('first --literal last')
  expect(mocks.record.mock.calls[0][2]).toMatchObject({ eventId: id, incognito: false })
  expect(close).toHaveBeenCalledTimes(1)
  expect(owner?.status().phase).toBe('closed')
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining(id))
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('turn_' + id.slice(6)))
  expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/lexical.*pending/i))
})
it('P5 CLI refuses wrong digest and keeps runtime/outcome failure sanitized after close', async () => {
  await expect(commandRecord(['--event-id', 'event_' + 'a'.repeat(32), '--expected-revision',
    'prv_' + 'a'.repeat(64), '--content-digest', recordContentDigest('different'), '--acknowledge-paused', '--', 'exact'])).rejects.toThrow('test process.exit')
  expect(mocks.record).not.toHaveBeenCalled()
  mocks.record.mockResolvedValueOnce({ ok: false, error: new Error('DO_NOT_ECHO_INPUT') })
  await expect(commandRecord(['ordinary'])).rejects.toThrow('test process.exit')
  expect(exit).toHaveBeenCalledWith(1)
  expect(close).toHaveBeenCalled()
  expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('DO_NOT_ECHO_INPUT')
})
