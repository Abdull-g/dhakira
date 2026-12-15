import type { FileHandle } from 'node:fs/promises'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { formatTurnPair, type TurnPair } from '../../src/capture/turns.js'
import {
  indexTurnPair,
  reconcileTurnFiles,
  TurnReconcileError,
} from '../../src/retrieval/indexer.js'
import { createWalletStore, getStoreRuntime } from '../../src/retrieval/store.js'
import {
  inspectWalletRuntime,
  openLeasedWalletRuntime,
  type WalletRuntime,
} from '../../src/store/wallet-runtime.js'

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})
const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
const forbidden = new Set<string>(),
  handles: FileHandle[] = []
let wallet: string,
  store: QMDStore,
  privateWallet: string | undefined,
  lease: WalletRuntime | undefined
let alias: string | undefined,
  attempts = 0,
  target: string | undefined,
  reads = 0
let cap = 0,
  zeroAfterFirst = false,
  changeAfterFirst = false
const pair: TurnPair = {
  id: 'turn_reader_native',
  userContent: 'Zephyr alpha is the canonical local storage choice.',
  assistantContent: 'Retain the source independently from optional processing.',
  timestamp: '2026-10-08T12:00:00.000Z',
  tool: 'codex',
  sessionId: 'reader-session',
  turnIndex: 0,
  contextFingerprint: 'default',
  projectId: 'explicit:reader',
}
const content = formatTurnPair(pair)
beforeEach(async () => {
  attempts = 0
  reads = 0
  cap = 0
  zeroAfterFirst = false
  changeAfterFirst = false
  target = undefined
  alias = undefined
  privateWallet = undefined
  lease = undefined
  forbidden.clear()
  handles.length = 0
  vi.mocked(fs.open).mockImplementation(async (...args: Parameters<typeof actual.open>) => {
    const path = String(args[0])
    // A failed regression must NEVER actually raw-open a held private inode.
    if (forbidden.has(path)) {
      attempts++
      throw new Error('TRIPWIRE_BEFORE_NATIVE_OPEN')
    }
    const file = await actual.open(...args)
    handles.push(file)
    if (path === target) {
      const nativeRead = file.read.bind(file)
      file.read = (async (buffer: Buffer, offset: number, length: number, position: number) => {
        const result = await nativeRead(
          buffer,
          offset,
          cap ? Math.min(cap, length) : length,
          position,
        )
        reads++
        if (changeAfterFirst && reads === 1) {
          await actual.writeFile(path, content.replace('alpha', 'omega'))
          const later = new Date(Date.now() + 2000)
          await actual.utimes(path, later, later)
        }
        if (zeroAfterFirst && reads > 1) return { bytesRead: 0, buffer }
        return result
      }) as typeof file.read
    }
    return file
  })
  wallet = await actual.realpath(await actual.mkdtemp(join(tmpdir(), 'turn-scan-reader-')))
  const made = await createWalletStore(wallet, { modelsResident: false })
  if (!made.ok) throw made.error
  store = made.value
})
function nativeHeld(path: string): void {
  const db = new DatabaseSync(path, { timeout: 0 })
  try {
    expect(() => db.exec('BEGIN EXCLUSIVE')).toThrow(/locked|busy/)
  } finally {
    db.close()
  }
}
afterEach(async () => {
  // Only the synthetic alias is unlinked while A is held, never its private anchor.
  if (alias) {
    await actual.unlink(alias)
    forbidden.delete(alias)
  }
  await store.close()
  expect(getStoreRuntime(store)?.status().phase).toBe('closed')
  expect((store.internal.db as unknown as { open: boolean }).open).toBe(false)
  expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
  if (lease && privateWallet) {
    const anchor = join(privateWallet, '.wallet-runtime-lease', 'owner.sqlite')
    nativeHeld(anchor)
    await lease.close()
    expect(lease.status().phase).toBe('closed')
    const db = new DatabaseSync(anchor, { timeout: 0 })
    try {
      db.exec('BEGIN EXCLUSIVE')
      db.exec('ROLLBACK')
    } finally {
      db.close()
    }
  }
  expect(handles.length).toBeGreaterThan(0)
  expect(handles.every((file) => file.fd === -1)).toBe(true)
  vi.mocked(fs.open).mockImplementation(actual.open)
  await actual.rm(wallet, { recursive: true, force: true })
  if (privateWallet) await actual.rm(privateWallet, { recursive: true, force: true })
})
async function ordinary() {
  const path = join(wallet, 'turns', 'reader.md')
  await actual.writeFile(path, content)
  return path
}
async function incomplete() {
  let failure: unknown
  try {
    await reconcileTurnFiles(store, wallet)
  } catch (error) {
    failure = error
  }
  expect(failure).toBeInstanceOf(TurnReconcileError)
  if (!(failure instanceof TurnReconcileError)) throw new Error('Expected incomplete scan')
  expect(failure.stats.removed).toBe(0)
  return failure.stats
}
describe('verified turn scan pre-open identity and complete reads', () => {
  it.each([
    false,
    true,
  ])('never raw-opens a foreign held lease alias; existing row=%s stays uncertain', async (existing) => {
    privateWallet = await actual.realpath(
      await actual.mkdtemp(join(tmpdir(), 'foreign-reader-lease-')),
    )
    lease = await openLeasedWalletRuntime(privateWallet)
    const anchor = join(privateWallet, '.wallet-runtime-lease', 'owner.sqlite')
    forbidden.add(anchor)
    nativeHeld(anchor)
    alias = join(wallet, 'turns', 'reader.md')
    if (existing) {
      await ordinary()
      await indexTurnPair(store, alias, content, wallet)
      await actual.unlink(alias)
    }
    await actual.link(anchor, alias)
    forbidden.add(alias)
    const a = await actual.lstat(alias),
      b = await actual.lstat(anchor)
    expect([a.dev, a.ino, a.nlink]).toEqual([b.dev, b.ino, 2])
    const stats = await incomplete()
    nativeHeld(anchor)
    expect(attempts).toBe(0)
    expect(stats).toMatchObject({ indexed: 0, updated: 0, removed: 0, failed: 1 })
    expect(store.internal.getActiveDocumentPaths('turns')).toHaveLength(existing ? 1 : 0)
  }, 20000)
  it('also refuses ordinary hardlinks before opening, without granting deletion authority', async () => {
    const original = join(wallet, 'original.txt')
    await actual.writeFile(original, content)
    alias = join(wallet, 'turns', 'reader.md')
    await actual.link(original, alias)
    forbidden.add(alias)
    expect((await incomplete()).failed).toBe(1)
    expect(attempts).toBe(0)
  })
  it('keeps genuine single-link files immediately lexical-indexable through native short reads', async () => {
    target = await ordinary()
    cap = 7
    const stats = await reconcileTurnFiles(store, wallet)
    expect(stats).toMatchObject({ indexed: 1, failed: 0, removed: 0 })
    expect(reads).toBeGreaterThan(2)
    expect(store.internal.getActiveDocumentPaths('turns')).toHaveLength(1)
  })
  it('rejects premature zero-byte progress rather than parsing a valid partial prefix', async () => {
    target = await ordinary()
    await actual.appendFile(target, ' '.repeat(64))
    cap = Buffer.byteLength(content)
    zeroAfterFirst = true
    expect((await incomplete()).failed).toBe(1)
    expect(store.internal.getActiveDocumentPaths('turns')).toHaveLength(0)
  })
  it('rejects a same-length native rewrite after the read instead of indexing stale bytes', async () => {
    target = await ordinary()
    changeAfterFirst = true
    expect((await incomplete()).failed).toBe(1)
    expect(store.internal.getActiveDocumentPaths('turns')).toHaveLength(0)
  })
  it('rejects oversized regular files before content open', async () => {
    target = await ordinary()
    const handle = await actual.open(target, 'r+')
    try {
      await handle.truncate(4 * 1024 * 1024 + 1)
    } finally {
      await handle.close()
    }
    expect(handle.fd).toBe(-1)
    forbidden.add(target)
    expect((await incomplete()).failed).toBe(1)
    expect(attempts).toBe(0)
  })
})
