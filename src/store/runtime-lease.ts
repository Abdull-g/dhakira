// Internal bounded adapter, not maintenance authority. The existing file nonce
// remains the mixed-version election/recovery guard; fact serialization is
// separate. No PID, TTL, orphan record, or free SQLite lock can steal a generation.
import { constants, type Stats } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { RUNTIME_LEASE_DATABASE, RUNTIME_LEASE_DIRECTORY } from './runtime-lease-namespace.js'
import { type LeaseDatabase, runtimeLeaseDriver } from './runtime-lease-sqlite.js'
import { acquireRuntimeOwnerFile, WalletWriteLockError } from './wallet-lock.js'
import {
  walletControlChmod as chmod,
  hasTrackedWalletControlIO,
  walletControlLstat as lstat,
  walletControlMkdir as mkdir,
  noteOfflineControlFault,
  noteOfflineReleaseFinished,
  noteOfflineReleaseStarted,
  offlineControlFault,
  openWalletControlFile as open,
  openWalletDirectory,
} from './wallet-runtime.js'

export interface RuntimeOwnershipCapability {
  readonly mode: 'file-nonce-only' | 'sqlite-writer-and-file-nonce'
  readonly maintenance: false
  readonly reason?: 'lease-adoption-pending' | 'sqlite-unavailable' | 'sqlite-api-unavailable'
}
export type RuntimeFileOwner = Awaited<ReturnType<typeof acquireRuntimeOwnerFile>>
export type LeasedRuntimeOwner = RuntimeFileOwner & { capability: RuntimeOwnershipCapability }
interface Held {
  owner: RuntimeFileOwner
  database?: LeaseDatabase
  constructing: boolean
}
// Strong retention even when a failed store factory drops its runtime reference.
// Duplicate module evaluations share this registry. Worker isolates rely on the
// file protocol + the SAME built-in SQLite VFS, never a second SQLite library.
const registryKey = Symbol.for('dhakira.private.runtime-sqlite-lease.v1')
const globals = globalThis as typeof globalThis & { [registryKey]?: Map<string, Held> }
const retained = globals[registryKey] ?? new Map<string, Held>()
globals[registryKey] = retained
const APPLICATION_ID = 0x44484c31
const TABLE_SQL =
  'CREATE TABLE runtime_lease_format (version INTEGER PRIMARY KEY CHECK (version = 1))'

function recovery(reason: string): WalletWriteLockError {
  return new WalletWriteLockError('WALLET_WRITE_RECOVERY_REQUIRED', reason)
}
function lost(reason: string): WalletWriteLockError {
  return new WalletWriteLockError('WALLET_WRITE_OWNERSHIP_LOST', reason)
}
function same(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino
}
function owned(info: Stats): boolean {
  return !process.getuid || info.uid === process.getuid()
}
function checkDirectory(info: Stats, privateDirectory: boolean): void {
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    !owned(info) ||
    (info.mode & (privateDirectory ? 0o077 : 0o022)) !== 0
  )
    throw recovery('unsafe-lease-directory')
}
function checkDatabase(info: Stats): void {
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.nlink !== 1 ||
    !owned(info) ||
    (info.mode & 0o077) !== 0 ||
    info.size < 512 ||
    info.size > 65536
  ) {
    throw recovery('unsafe-or-partial-lease-database')
  }
}
async function syncDirectory(path: string): Promise<void> {
  // Directory descriptor only. NEVER open the control DB with fs, even to fsync,
  // sniff its header or inspect identity: any same-inode close can drop POSIX locks.
  const handle = await open(path, constants.O_RDONLY)
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}
async function checkEntries(directory: string): Promise<void> {
  if (!hasTrackedWalletControlIO()) {
    const entries = await readdir(directory)
    if (entries.length !== 1 || entries[0] !== RUNTIME_LEASE_DATABASE)
      throw recovery('lease-namespace-repair-required')
    return
  }
  const cursor = await openWalletDirectory(directory, true)
  let valid = false
  try {
    const first = await cursor.read()
    const second = await cursor.read() // two observations suffice to reject extras
    valid = first?.name === RUNTIME_LEASE_DATABASE && second === null
  } finally {
    await cursor.close()
  }
  if (!valid) {
    // This protocol writes only during bootstrap. Interrupted journals, WAL,
    // unknown files or missing anchors need explicit quiescent repair, NOT unlink.
    throw recovery('lease-namespace-repair-required')
  }
}
function validateFormat(database: LeaseDatabase): void {
  const scalar = (sql: string, key: string) => database.prepare(sql).get()?.[key]
  if (
    scalar('PRAGMA journal_mode', 'journal_mode') !== 'delete' ||
    scalar('PRAGMA application_id', 'application_id') !== APPLICATION_ID ||
    scalar('PRAGMA user_version', 'user_version') !== 1 ||
    scalar('PRAGMA quick_check', 'quick_check') !== 'ok'
  )
    throw recovery('lease-format-invalid')
  const schema = database.prepare('SELECT type, name, sql FROM sqlite_schema ORDER BY name').all()
  if (
    schema.length !== 1 ||
    schema[0].type !== 'table' ||
    schema[0].name !== 'runtime_lease_format' ||
    schema[0].sql !== TABLE_SQL
  ) {
    throw recovery('lease-schema-invalid')
  }
  const rows = database.prepare('SELECT version FROM runtime_lease_format').all()
  if (rows.length !== 1 || rows[0].version !== 1) throw recovery('lease-format-invalid')
}
function mapAcquireError(error: unknown): WalletWriteLockError {
  if (error instanceof WalletWriteLockError) return error
  // Real node:sqlite errors expose primary/extended SQLite errcode. Do not map
  // every ERR_SQLITE_ERROR to busy (CORRUPT/NOTADB/IOERR are recovery failures).
  const code = (error as { errcode?: unknown })?.errcode
  if (typeof code === 'number' && (code & 0xff) === 5) {
    return new WalletWriteLockError('WALLET_WRITE_BUSY', 'sqlite-writer-lease-busy')
  }
  return recovery('lease-acquisition-failed')
}
function closeDatabase(held: Held): void {
  const database = held.database
  if (held.constructing && !database) throw recovery('lease-construction-unconfirmed')
  if (database) {
    database.close() // SQLite owns every descriptor/statement, including rollback.
    if (database.isOpen !== false) throw recovery('lease-close-unconfirmed')
  }
}

async function prepareNamespace(root: string) {
  const rootInfo = await lstat(root)
  checkDirectory(rootInfo, false)
  const directory = join(root, RUNTIME_LEASE_DIRECTORY)
  const path = join(directory, RUNTIME_LEASE_DATABASE)
  let fresh = false
  try {
    await mkdir(directory)
    fresh = true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const directoryInfo = await lstat(directory)
  checkDirectory(directoryInfo, true)
  let fileInfo: Stats | undefined
  if (!fresh) {
    await checkEntries(directory)
    fileInfo = await lstat(path)
    checkDatabase(fileInfo)
  }
  return { rootInfo, directory, path, fresh, directoryInfo, fileInfo }
}

/**
 * Internal adoption seam. Preconditions: private cooperative LOCAL filesystem;
 * all launch paths stopped/enrolled; no raw scanner/backup/reset may open or
 * replace the reserved anchor; no hostile same-user ancestor swaps. Node22's
 * public constructor takes a path, not O_NOFOLLOW/adopted-FD, so lstat checks do
 * not claim atomic hostile-path defense. Do not wire into maintenance endpoints.
 *
 * First acquire the OLD file protocol. It serializes bootstrap and preserves
 * old-owner compatibility. No resource/content work starts until BOTH claims
 * succeed. Conservative fallback is ONLY for unavailable API, never DB errors.
 */
export async function acquireLeasedRuntimeOwner(
  walletDir: string,
  mode: 'daemon' | 'standalone' = 'standalone',
): Promise<LeasedRuntimeOwner> {
  const owner = await acquireRuntimeOwnerFile(walletDir, mode)
  let held: Held | undefined
  try {
    const driver = await runtimeLeaseDriver()
    if (!driver.available)
      return {
        ...owner,
        capability: Object.freeze({
          mode: 'file-nonce-only',
          maintenance: false,
          reason: driver.reason,
        }),
      }
    if (retained.has(owner.root))
      throw new WalletWriteLockError('WALLET_WRITE_BUSY', 'lease-retained-in-process')
    held = { owner, constructing: false }
    retained.set(owner.root, held)
    const { rootInfo, directory, path, fresh, directoryInfo, fileInfo } = await prepareNamespace(
      owner.root,
    )
    await owner.assert()
    held.constructing = true
    const database = new driver.Database(path, { timeout: 0, allowExtension: false })
    held.database = database
    held.constructing = false
    // No raw descriptor exists. Private parent protects the creation interval;
    // chmod is metadata-only, never a file open+close on the SQLite inode.
    if (fresh) await chmod(path, 0o600)
    database.exec('PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF')
    if (database.isOpen !== true || database.isTransaction !== false)
      throw recovery('lease-initial-state-invalid')
    if (database.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete') {
      throw recovery('lease-journal-mode-invalid')
    }
    database.exec('BEGIN EXCLUSIVE') // one nonblocking attempt, no sleep/retry loop
    if ((database.isTransaction as boolean) !== true) throw recovery('lease-transaction-not-held')
    if (fresh) {
      database.exec(
        'PRAGMA application_id=' +
          APPLICATION_ID +
          '; PRAGMA user_version=1; ' +
          TABLE_SQL +
          '; INSERT INTO runtime_lease_format VALUES (1); COMMIT; BEGIN EXCLUSIVE',
      )
      // Bootstrap commit/reacquire is before admission, under the file owner.
      await syncDirectory(directory)
      await syncDirectory(owner.root)
    }
    validateFormat(database)
    const openedInfo = await lstat(path) // metadata ONLY, never open/stat via fd
    checkDatabase(openedInfo)
    if (fileInfo && !same(fileInfo, openedInfo)) throw recovery('lease-anchor-changed')
    const anchorInfo = openedInfo
    const currentLease = held
    const assert = async () => {
      if (
        retained.get(owner.root) !== held ||
        database.isOpen !== true ||
        database.isTransaction !== true
      ) {
        noteOfflineControlFault()
        throw lost('lease-transaction-not-held')
      }
      try {
        const rootNow = await lstat(owner.root)
        const directoryNow = await lstat(directory)
        const fileNow = await lstat(path)
        checkDirectory(rootNow, false)
        checkDirectory(directoryNow, true)
        checkDatabase(fileNow)
        if (
          !same(rootInfo, rootNow) ||
          !same(directoryInfo, directoryNow) ||
          !same(anchorInfo, fileNow)
        ) {
          throw lost('lease-anchor-changed')
        }
        await checkEntries(directory)
        await owner.assert() // separate nonce inode; single-link checked there
      } catch {
        noteOfflineControlFault()
        throw lost('lease-or-owner-metadata-changed')
      }
    }
    await assert()
    // Cache success AND uncertainty. A later observer must never repeat a native
    // close or nonce unlink, or touch a successor after this generation released.
    let releaseAttempt: Promise<void> | undefined
    const release = (): Promise<void> => {
      releaseAttempt ??= (async () => {
        await assert()
        if (offlineControlFault()) throw recovery('offline-control-unconfirmed')
        noteOfflineReleaseStarted()
        // Content resources are already closed by WalletRuntime. Keep the nonce
        // guard while closing SQLite so nonce-only cooperating writers also stay
        // excluded if native close throws, did nothing, or closed then threw.
        try {
          closeDatabase(currentLease)
        } catch {
          throw recovery('lease-close-unconfirmed')
        }
        // SQLite is confirmed closed. Recheck/release only the exact file claim;
        // its own partial failure is not rollback or permission to reconstruct it.
        await owner.release()
        retained.delete(owner.root)
        noteOfflineReleaseFinished()
      })()
      return releaseAttempt
    }
    return {
      root: owner.root,
      owner: owner.owner,
      capability: Object.freeze({ mode: 'sqlite-writer-and-file-nonce', maintenance: false }),
      assert,
      // No post-release content or anchor/sidecar cleanup, EVER.
      release,
    }
  } catch (error) {
    // No runtime/resource was returned or admitted. Close our own DB only when
    // that close is proved; retain strong ref AND file owner if it is uncertain.
    try {
      if (offlineControlFault()) throw recovery('offline-control-unconfirmed')
      noteOfflineReleaseStarted()
      if (held) closeDatabase(held)
      await owner.release()
      if (held) retained.delete(owner.root)
      noteOfflineReleaseFinished()
    } catch {
      noteOfflineControlFault()
      throw recovery('lease-startup-cleanup-unconfirmed')
    }
    throw mapAcquireError(error)
  }
}
