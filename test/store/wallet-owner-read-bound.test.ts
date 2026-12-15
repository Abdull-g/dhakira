import * as fs from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  inspectRuntimeOwnerFile,
  inspectWalletWriteLock,
  WALLET_RUNTIME_LOCK_FILE,
  WALLET_RUNTIME_RECOVERY_FILE,
  WALLET_WRITE_LOCK_FILE,
  WALLET_WRITE_RECOVERY_FILE,
} from '../../src/store/wallet-lock.js'

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})
const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
let wallet: string
let handles: fs.FileHandle[]
const owner = {
  version: 1,
  token: 'a'.repeat(48),
  pid: process.pid,
  hostname: hostname(),
  createdAt: '2026-10-08T00:00:00.000Z',
  note: 'ذاكرة🙂',
}
const raw = JSON.stringify(owner)
const cases = [
  { name: WALLET_WRITE_LOCK_FILE, inspect: inspectWalletWriteLock, status: 'live' },
  { name: WALLET_RUNTIME_LOCK_FILE, inspect: inspectRuntimeOwnerFile, status: 'live' },
  { name: WALLET_WRITE_RECOVERY_FILE, inspect: inspectWalletWriteLock, status: 'recovery' },
  { name: WALLET_RUNTIME_RECOVERY_FILE, inspect: inspectRuntimeOwnerFile, status: 'recovery' },
]
beforeEach(async () => {
  handles = []
  vi.mocked(fs.open).mockImplementation(actual.open)
  wallet = await fs.mkdtemp(join(tmpdir(), 'owner-read-bound-'))
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.mocked(fs.open).mockImplementation(actual.open)
  const leaked = handles.filter((handle) => handle.fd !== -1)
  for (const handle of leaked) await handle.close()
  expect(leaked).toHaveLength(0) // retain fixture evidence if product failed to close
  await fs.rm(wallet, { recursive: true, force: true })
})
async function put(name: string, text = raw) {
  const path = join(wallet, name)
  await fs.writeFile(path, text, { mode: 0o600 })
  return path
}
function observe(
  path: string,
  mode: 'grow-open' | 'grow-stat' | 'short' | 'read-error' | 'endless' | 'normal',
) {
  const seen = { bytes: 0, reads: 0, readFiles: 0, closed: 0, largestRequest: 0 }
  vi.mocked(fs.open).mockImplementation(async (...args) => {
    const handle = await actual.open(...args)
    handles.push(handle)
    if (String(args[0]) !== path) return handle
    const read = handle.read.bind(handle)
    const readFile = handle.readFile.bind(handle)
    const stat = handle.stat.bind(handle)
    const close = handle.close.bind(handle)
    if (mode === 'grow-open') await actual.appendFile(path, ' '.repeat(32768))
    let grew = false
    vi.spyOn(handle, 'stat').mockImplementation(async () => {
      const before = await stat()
      if (mode === 'grow-stat' && !grew) {
        grew = true
        await actual.appendFile(path, ' '.repeat(32768))
      }
      return before
    })
    vi.spyOn(handle, 'readFile').mockImplementation((async (
      ...params: Parameters<typeof handle.readFile>
    ) => {
      seen.readFiles++
      const value = await readFile(...params)
      seen.bytes += Buffer.byteLength(value)
      return value
    }) as typeof handle.readFile)
    vi.spyOn(handle, 'read').mockImplementation((async (
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
    ) => {
      seen.reads++
      seen.largestRequest = Math.max(seen.largestRequest, length)
      if (mode === 'read-error') throw new Error('synthetic-owner-read-error')
      if (mode === 'endless') {
        buffer[offset] = 32
        seen.bytes++
        return { bytesRead: 1, buffer }
      }
      const value = await read(
        buffer,
        offset,
        mode === 'short' ? Math.min(3, length) : length,
        position,
      )
      seen.bytes += value.bytesRead
      return value
    }) as typeof handle.read)
    vi.spyOn(handle, 'close').mockImplementation(async () => {
      await close()
      seen.closed++
    })
    return handle
  })
  return seen
}

describe('bounded descriptor reads for actual owner records', () => {
  for (const entry of cases) {
    it.each(['grow-open', 'grow-stat'] as const)(
      'rejects ' + entry.name + ' growth at %s without unbounded reads',
      async (cut) => {
        const path = await put(entry.name)
        const seen = observe(path, cut)
        await expect(entry.inspect(wallet)).rejects.toMatchObject({
          code: 'WALLET_WRITE_RECOVERY_REQUIRED',
        })
        expect(seen.bytes).toBeLessThanOrEqual(4097)
        expect(seen.readFiles).toBe(0)
        expect(seen.closed).toBe(1)
        expect(handles[0].fd).toBe(-1)
      },
    )
    it('accepts exact4096-byte ' + entry.name + ' with short UTF8 reads', async () => {
      const padded = raw + ' '.repeat(4096 - Buffer.byteLength(raw))
      const path = await put(entry.name, padded)
      const seen = observe(path, 'short')
      const result = await entry.inspect(wallet)
      expect(result.status).toBe(entry.status)
      if (entry.status === 'live') expect(result.owner).toMatchObject(owner)
      expect(seen.bytes).toBe(4096)
      expect(seen.readFiles).toBe(0)
      expect(seen.reads).toBeGreaterThan(1)
      expect(seen.reads).toBeLessThanOrEqual(4097)
      expect(seen.largestRequest).toBeLessThanOrEqual(4097)
      expect(seen.closed).toBe(1)
    })
  }
  it('preserves missing, empty and invalid-record inspection semantics', async () => {
    expect((await inspectWalletWriteLock(wallet)).status).toBe('unlocked')
    await put(WALLET_WRITE_LOCK_FILE, '')
    expect((await inspectWalletWriteLock(wallet)).status).toBe('unknown')
    await put(WALLET_WRITE_LOCK_FILE, '{invalid')
    expect((await inspectWalletWriteLock(wallet)).status).toBe('unknown')
  })
  it('denies already-oversized metadata before opening it', async () => {
    const path = await put(WALLET_WRITE_LOCK_FILE, raw + ' '.repeat(4097))
    observe(path, 'normal')
    await expect(inspectWalletWriteLock(wallet)).rejects.toMatchObject({
      code: 'WALLET_WRITE_RECOVERY_REQUIRED',
    })
    expect(handles).toHaveLength(0)
  })
  it('closes the actual descriptor on a read failure', async () => {
    const path = await put(WALLET_WRITE_LOCK_FILE)
    const seen = observe(path, 'read-error')
    await expect(inspectWalletWriteLock(wallet)).rejects.toThrow('synthetic-owner-read-error')
    expect(seen.readFiles).toBe(0)
    expect(seen.closed).toBe(1)
  })
  it('bounds an indefinitely progressing one-byte reader and still closes it', async () => {
    const path = await put(WALLET_WRITE_LOCK_FILE)
    const seen = observe(path, 'endless')
    await expect(inspectWalletWriteLock(wallet)).rejects.toMatchObject({
      code: 'WALLET_WRITE_RECOVERY_REQUIRED',
    })
    expect(seen.reads).toBe(4097)
    expect(seen.bytes).toBe(4097)
    expect(seen.readFiles).toBe(0)
    expect(seen.closed).toBe(1)
  })
})
