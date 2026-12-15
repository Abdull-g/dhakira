// Whole-operation ownership for cooperating local wallet writers. Fail-fast,
// reentrant only inside live awaited frames, and never an age-based lease.
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import {
  assertNoRetainedOfflineAttempt,
  hasTrackedWalletControlIO,
  walletControlLstat as lstat,
  noteOfflineControlFault,
  noteOfflineReleaseFinished,
  noteOfflineReleaseStarted,
  offlineControlFault,
  openWalletControlFile as open,
  walletControlRealpath as realpath,
  walletControlUnlink as unlink,
} from './wallet-runtime.js'

export const WALLET_WRITE_LOCK_FILE = '.wallet-write.lock'
export const WALLET_WRITE_RECOVERY_FILE = '.wallet-write.recovery'
export type WalletWriteLockCode =
  | 'WALLET_WRITE_BUSY'
  | 'WALLET_WRITE_RECOVERY_REQUIRED'
  | 'WALLET_WRITE_CONTEXT_EXPIRED'
  | 'WALLET_WRITE_OWNERSHIP_LOST'

export interface WalletWriteOwner {
  version: 1
  token: string
  hostname: string
  pid: number
  createdAt: string
  /** Runtime namespace only; fact-writer metadata remains unchanged. */
  runtimeMode?: 'daemon' | 'standalone'
}

export class WalletWriteLockError extends Error {
  constructor(
    readonly code: WalletWriteLockCode,
    readonly reason: string,
    readonly owner?: WalletWriteOwner,
  ) {
    super(`${code}: ${reason}`)
    this.name = 'WalletWriteLockError'
  }
}

export function isWalletWriteLockError(error: unknown): error is WalletWriteLockError {
  return error instanceof WalletWriteLockError
}

interface FileIdentity {
  dev: number
  ino: number
}
interface OwnedFile extends FileIdentity {
  handle: FileHandle
  owner: WalletWriteOwner
  name: string
}
interface Snapshot extends FileIdentity {
  owner: WalletWriteOwner | null
}
interface Lease {
  root: string
  file: OwnedFile
  active: boolean
  pending: Set<Promise<unknown>>
  afterRelease: Array<{ run: () => void; cancel?: () => void }>
}
interface Frame {
  lease: Lease
  active: boolean
  childrenTail: Promise<void>
}
const ownership = new AsyncLocalStorage<Frame>()

async function walletRoot(walletDir: string): Promise<string> {
  const info = await lstat(resolve(walletDir))
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new WalletWriteLockError('WALLET_WRITE_RECOVERY_REQUIRED', 'Unsafe wallet root')
  return realpath(walletDir)
}

async function syncRoot(root: string): Promise<void> {
  const handle = await open(root, constants.O_RDONLY)
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

function parseOwner(raw: string): WalletWriteOwner | null {
  try {
    const value = JSON.parse(raw) as WalletWriteOwner
    if (
      !value ||
      value.version !== 1 ||
      typeof value.token !== 'string' ||
      !/^[a-f0-9]{48}$/.test(value.token) ||
      typeof value.hostname !== 'string' ||
      !value.hostname ||
      !Number.isSafeInteger(value.pid) ||
      value.pid <= 0 ||
      typeof value.createdAt !== 'string' ||
      !Number.isFinite(new Date(value.createdAt).getTime()) ||
      (value.runtimeMode !== undefined &&
        value.runtimeMode !== 'daemon' &&
        value.runtimeMode !== 'standalone')
    )
      return null
    return value
  } catch {
    return null
  }
}

const MAX_OWNER_RECORD_BYTES = 4096

/** A stat is not a read bound: the same inode can grow before/during reading.
 * One extra byte detects oversize; each successful iteration advances by at
 * least one byte, so even short reads require at most 4097 calls. This does not
 * establish aggregate control-I/O or failed-close retention/quiescence. */
async function readOwnerRecordBounded(handle: FileHandle): Promise<string> {
  const bytes = Buffer.alloc(MAX_OWNER_RECORD_BYTES + 1)
  let count = 0
  while (count < bytes.length) {
    const result = await handle.read(bytes, count, bytes.length - count, count)
    if (result.bytesRead === 0) break
    count += result.bytesRead
  }
  if (count > MAX_OWNER_RECORD_BYTES)
    throw new WalletWriteLockError('WALLET_WRITE_RECOVERY_REQUIRED', 'unsafe-owner-file')
  return bytes.toString('utf8', 0, count)
}

async function snapshot(root: string, name: string): Promise<Snapshot | null> {
  let handle: FileHandle | undefined
  try {
    const path = join(root, name)
    const info = await lstat(path, true)
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.nlink !== 1 ||
      info.size > MAX_OWNER_RECORD_BYTES
    ) {
      throw new WalletWriteLockError('WALLET_WRITE_RECOVERY_REQUIRED', 'unsafe-owner-file')
    }
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    const opened = await handle.stat()
    if (opened.dev !== info.dev || opened.ino !== info.ino || !opened.isFile()) {
      throw new WalletWriteLockError('WALLET_WRITE_RECOVERY_REQUIRED', 'owner-file-changed')
    }
    return { dev: info.dev, ino: info.ino, owner: parseOwner(await readOwnerRecordBounded(handle)) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  } finally {
    await handle?.close()
  }
}

function ownerStatus(owner: WalletWriteOwner | null): 'live' | 'dead' | 'unknown' {
  if (!owner || owner.hostname !== hostname()) return 'unknown'
  try {
    process.kill(owner.pid, 0)
    return 'live'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'dead' : 'unknown'
  }
}

async function recoveryFence(
  root: string,
  recoveryName = WALLET_WRITE_RECOVERY_FILE,
): Promise<void> {
  if (await snapshot(root, recoveryName)) {
    throw new WalletWriteLockError(
      'WALLET_WRITE_RECOVERY_REQUIRED',
      'recovery-fence-present; quiescent repair may be required',
    )
  }
}

export async function inspectWalletWriteLock(walletDir: string): Promise<WalletOwnerInspection> {
  return inspectOwnerFiles(walletDir, WALLET_WRITE_LOCK_FILE, WALLET_WRITE_RECOVERY_FILE)
}

export interface WalletOwnerInspection {
  status: 'unlocked' | 'live' | 'dead' | 'unknown' | 'recovery'
  owner?: WalletWriteOwner
}

async function inspectOwnerFiles(
  walletDir: string,
  lockName: string,
  recoveryName: string,
): Promise<WalletOwnerInspection> {
  const root = await walletRoot(walletDir)
  if (await snapshot(root, recoveryName)) return { status: 'recovery' }
  const current = await snapshot(root, lockName)
  if (!current) return { status: 'unlocked' }
  return { status: ownerStatus(current.owner), ...(current.owner ? { owner: current.owner } : {}) }
}

async function unavailable(root: string, lockName = WALLET_WRITE_LOCK_FILE): Promise<never> {
  const current = await snapshot(root, lockName)
  const status = ownerStatus(current?.owner ?? null)
  if (status === 'live')
    throw new WalletWriteLockError(
      'WALLET_WRITE_BUSY',
      'another-writer-owns-wallet',
      current?.owner ?? undefined,
    )
  throw new WalletWriteLockError(
    'WALLET_WRITE_RECOVERY_REQUIRED',
    status === 'dead' ? 'dead-owner; explicit recovery required' : 'owner-unknown; never steal',
    current?.owner ?? undefined,
  )
}

async function claim(
  root: string,
  name: string,
  runtimeMode?: 'daemon' | 'standalone',
): Promise<OwnedFile> {
  const handle = await open(
    join(root, name),
    constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  )
  try {
    const info = await handle.stat()
    const owner: WalletWriteOwner = {
      version: 1,
      token: randomBytes(24).toString('hex'),
      hostname: hostname(),
      pid: process.pid,
      createdAt: new Date().toISOString(),
      ...(runtimeMode ? { runtimeMode } : {}),
    }
    await handle.writeFile(JSON.stringify(owner), 'utf8')
    await handle.sync()
    await syncRoot(root)
    return { handle, owner, name, dev: info.dev, ino: info.ino }
  } catch (error) {
    // Leave an uncertain partial claim in place rather than guessing it away.
    await handle.close()
    throw error
  }
}

async function verifyFile(root: string, file: OwnedFile): Promise<void> {
  try {
    const current = await snapshot(root, file.name)
    if (
      !current ||
      current.dev !== file.dev ||
      current.ino !== file.ino ||
      current.owner?.token !== file.owner.token ||
      current.owner.pid !== file.owner.pid ||
      current.owner.hostname !== file.owner.hostname ||
      current.owner.createdAt !== file.owner.createdAt ||
      current.owner.runtimeMode !== file.owner.runtimeMode
    ) {
      throw new WalletWriteLockError('WALLET_WRITE_OWNERSHIP_LOST', 'owner-file-no-longer-matches')
    }
  } catch (error) {
    noteOfflineControlFault()
    throw error
  }
}

async function releaseFile(root: string, file: OwnedFile): Promise<void> {
  try {
    await verifyFile(root, file)
    await unlink(join(root, file.name))
    await syncRoot(root)
  } finally {
    await file.handle.close()
  }
}

function liveFrame(frame: Frame, root: string): void {
  if (!frame.active || !frame.lease.active || frame.lease.root !== root) {
    throw new WalletWriteLockError(
      'WALLET_WRITE_CONTEXT_EXPIRED',
      'callback-ended-or-wallet-mismatch',
    )
  }
}

/** Recheck immediately before publishing files; does not grant/acquire ownership. */
export async function assertWalletWriteLock(walletDir: string): Promise<void> {
  const frame = ownership.getStore()
  if (!frame) throw new WalletWriteLockError('WALLET_WRITE_CONTEXT_EXPIRED', 'no-writer-context')
  const root = await walletRoot(walletDir)
  liveFrame(frame, root)
  await verifyFile(root, frame.lease.file)
  liveFrame(frame, root)
}

function nested<T>(parent: Frame, work: () => Promise<T>): Promise<T> {
  liveFrame(parent, parent.lease.root)
  // Siblings serialize, while an awaited grandchild gets its own frame queue.
  // One global reentrant token without this queue loses nested RMW updates.
  const previous = parent.childrenTail
  let release!: () => void
  parent.childrenTail = new Promise<void>((resolve) => {
    release = resolve
  })
  const frame: Frame = { lease: parent.lease, active: true, childrenTail: Promise.resolve() }
  const task = ownership.run(frame, async () => {
    try {
      await previous
      await assertWalletWriteLock(frame.lease.root)
      return await work()
    } finally {
      frame.active = false
      // Do not let a sibling overlap an already-entered unawaited grandchild.
      await frame.childrenTail
      release()
    }
  })
  frame.lease.pending.add(task)
  void task.finally(() => frame.lease.pending.delete(task)).catch(() => {})
  return task
}

function scheduleOutside(callback: () => void): void {
  ownership.exit(() => {
    setImmediate(callback)
  })
}

/** Queue background work without lending it the current lease. Callback must own its errors. */
export function queueAfterWalletWriteLock(callback: () => void, cancel?: () => void): void {
  const frame = ownership.getStore()
  if (!frame) {
    scheduleOutside(callback)
    return
  }
  liveFrame(frame, frame.lease.root)
  frame.lease.afterRelease.push({ run: callback, cancel })
}

/** Fail-fast whole-operation lock. Nested entered work drains before release; delayed expired descendants cannot reuse it. */
export async function withWalletWriteLock<T>(
  walletDir: string,
  work: () => Promise<T>,
): Promise<T> {
  const inherited = ownership.getStore()
  const root = await walletRoot(walletDir)
  if (inherited) {
    liveFrame(inherited, root)
    return nested(inherited, work)
  }
  await recoveryFence(root)
  let file: OwnedFile
  try {
    file = await claim(root, WALLET_WRITE_LOCK_FILE)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return unavailable(root)
    throw error
  }
  const lease: Lease = { root, file, active: true, pending: new Set(), afterRelease: [] }
  const frame: Frame = { lease, active: true, childrenTail: Promise.resolve() }
  let outcome: { ok: true; value: T } | { ok: false; error: unknown }
  try {
    await recoveryFence(root)
    outcome = { ok: true, value: await ownership.run(frame, work) }
  } catch (error) {
    outcome = { ok: false, error }
  } finally {
    frame.active = false
  }
  // Includes nested work invoked without awaiting; never release beneath it.
  while (lease.pending.size) await Promise.allSettled([...lease.pending])
  lease.active = false
  try {
    await releaseFile(root, file)
  } catch (error) {
    ownership.exit(() => {
      for (const callback of lease.afterRelease) callback.cancel?.()
    })
    throw error
  }
  for (const callback of lease.afterRelease) scheduleOutside(callback.run)
  if (!outcome.ok) throw outcome.error
  return outcome.value
}

/**
 * Explicit normal-crash recovery only: reviewed exact nonce + provably dead local
 * PID. Unknown metadata/host/liveness and an interrupted recovery fence require
 * quiescent operator repair. Age is never proof. Acquisitions also honor the fence.
 */
async function recoverOwnerFiles(
  walletDir: string,
  expectedOwnerToken: string,
  lockName: string,
  recoveryName: string,
): Promise<void> {
  if (ownership.getStore())
    throw new WalletWriteLockError('WALLET_WRITE_BUSY', 'cannot-recover-inside-owned-operation')
  const root = await walletRoot(walletDir)
  let fence: OwnedFile
  try {
    fence = await claim(root, recoveryName)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new WalletWriteLockError(
        'WALLET_WRITE_RECOVERY_REQUIRED',
        'recovery-fence-present; quiescent repair required',
      )
    throw error
  }
  try {
    const current = await snapshot(root, lockName)
    if (!current?.owner || current.owner.token !== expectedOwnerToken)
      throw new WalletWriteLockError('WALLET_WRITE_RECOVERY_REQUIRED', 'reviewed-owner-mismatch')
    const status = ownerStatus(current.owner)
    if (status !== 'dead')
      throw new WalletWriteLockError(
        status === 'live' ? 'WALLET_WRITE_BUSY' : 'WALLET_WRITE_RECOVERY_REQUIRED',
        'owner-not-proven-dead',
        current.owner,
      )
    const checked = await snapshot(root, lockName)
    if (
      !checked?.owner ||
      checked.dev !== current.dev ||
      checked.ino !== current.ino ||
      checked.owner.token !== expectedOwnerToken ||
      ownerStatus(checked.owner) !== 'dead'
    ) {
      throw new WalletWriteLockError(
        'WALLET_WRITE_RECOVERY_REQUIRED',
        'owner-changed-during-recovery',
      )
    }
    await unlink(join(root, lockName))
    await syncRoot(root)
  } finally {
    await releaseFile(root, fence)
  }
}

/** Fact-lock API remains byte-for-byte protocol compatible. */
export async function recoverWalletWriteLock(
  walletDir: string,
  expectedOwnerToken: string,
): Promise<void> {
  return recoverOwnerFiles(
    walletDir,
    expectedOwnerToken,
    WALLET_WRITE_LOCK_FILE,
    WALLET_WRITE_RECOVERY_FILE,
  )
}

export const WALLET_RUNTIME_LOCK_FILE = '.wallet-runtime.lock'
export const WALLET_RUNTIME_RECOVERY_FILE = '.wallet-runtime.recovery'

/** Low-level runtime namespace only: no fact AsyncLocalStorage context is lent. */
export async function acquireRuntimeOwnerFile(
  walletDir: string,
  mode: 'daemon' | 'standalone' = 'standalone',
): Promise<{
  root: string
  owner: WalletWriteOwner
  assert: () => Promise<void>
  release: () => Promise<void>
}> {
  const root = await walletRoot(walletDir)
  assertNoRetainedOfflineAttempt(root)
  await recoveryFence(root, WALLET_RUNTIME_RECOVERY_FILE)
  let file: OwnedFile
  try {
    file = await claim(root, WALLET_RUNTIME_LOCK_FILE, mode)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      return unavailable(root, WALLET_RUNTIME_LOCK_FILE)
    throw error
  }
  try {
    await recoveryFence(root, WALLET_RUNTIME_RECOVERY_FILE)
  } catch (error) {
    if (!offlineControlFault()) {
      if (hasTrackedWalletControlIO()) await file.handle.close()
      noteOfflineReleaseStarted()
      await releaseFile(root, file)
      noteOfflineReleaseFinished()
    }
    throw error
  }
  // Authority is the durable nonce/file identity, not an advisory fd lock. Keep
  // its artifact on unproven close without leaking a descriptor for the runtime.
  await file.handle.close()
  return {
    root,
    owner: file.owner,
    assert: () => verifyFile(root, file),
    release: async () => {
      noteOfflineReleaseStarted()
      await releaseFile(root, file)
      noteOfflineReleaseFinished()
    },
  }
}
export async function inspectRuntimeOwnerFile(walletDir: string): Promise<WalletOwnerInspection> {
  return inspectOwnerFiles(walletDir, WALLET_RUNTIME_LOCK_FILE, WALLET_RUNTIME_RECOVERY_FILE)
}
export async function recoverRuntimeOwnerFile(
  walletDir: string,
  expectedOwnerToken: string,
): Promise<void> {
  return recoverOwnerFiles(
    walletDir,
    expectedOwnerToken,
    WALLET_RUNTIME_LOCK_FILE,
    WALLET_RUNTIME_RECOVERY_FILE,
  )
}
