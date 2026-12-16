// Direct SQLite document registration — bypasses QMD's filesystem scan.
//
// Why this exists:
// QMD's store.update() scans the entire collection directory to find new files.
// That's O(n) per call — fine for batch operations, but wasteful in the proxy
// hot path where we just wrote a single file. This module registers documents
// directly into QMD's SQLite tables, making them instantly BM25-searchable via
// the FTS5 trigger that fires on INSERT.
//
// How it stays in sync with QMD:
// We use the exact same algorithms QMD uses internally for path normalization
// (handelize), content hashing (SHA-256), and title extraction. Background
// reconciliation (store.update) runs periodically as a safety net to catch
// manual edits, deletions, or crash-recovery missed inserts.

import { createHash } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { lstat, open, opendir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { readCapturePlan } from '../capture/commit.js'
import { CaptureEligibilityReader } from '../capture/eligibility.js'
import {
  admitCapturePrivacy,
  assertCapturePrivacy,
  type CapturePrivacyContext,
  captureIndexPrivacy,
  captureScope,
  observeCapturePrivacy,
  withCapturePrivacyEffect,
} from '../capture/privacy.js'
import {
  assertProcessingPrivacy,
  isProcessingHeld,
  ProcessingHeldError,
  processingRevision,
} from '../store/automatic-privacy.js'
import { currentWalletRuntime, withWalletActivity } from '../store/wallet-runtime.js'
import { containedPath } from '../utils/atomic-file.js'
import { createLogger } from '../utils/logger.js'
import { committedTurnBody, parseTurnPairFromBody } from './loader.js'
import { getStoreRuntime, withStoreActivity } from './store.js'

const logger = createLogger('retrieval:indexer')

// ---------------------------------------------------------------------------
// QMD-compatible utility functions
//
// These replicate the exact logic from QMD's store.js so our direct inserts
// produce the same database paths as store.update(). Verified by tests that
// compare output against QMD's own functions.
// ---------------------------------------------------------------------------

/**
 * SHA-256 hash of content, returned as hex string.
 * Matches QMD's hashContent() exactly.
 */
export async function hashContent(content: string): Promise<string> {
  const hash = createHash('sha256')
  hash.update(content)
  return hash.digest('hex')
}

/**
 * Extract a title from markdown content.
 * Matches QMD's extractTitle() for .md files: returns the first ## or # heading.
 * Falls back to the filename (without extension) if no heading found.
 */
export function extractTitle(content: string, filename: string): string {
  const match = content.match(/^##?\s+(.+)$/m)
  if (match?.[1]) {
    return match[1].trim()
  }
  return (
    filename
      .replace(/\.[^.]+$/, '')
      .split('/')
      .pop() || filename
  )
}

/**
 * Convert Unicode emoji to hex codepoints.
 * Matches QMD's internal emojiToHex() helper.
 */
function emojiToHex(segment: string): string {
  return segment.replace(
    // biome-ignore lint/suspicious/noMisleadingCharacterClass: Exact QMD compatibility intentionally maps individual variation-selector code points.
    /[\u{1F000}-\u{1FFFF}\u{2600}-\u{27FF}\u{FE00}-\u{FEFF}\u{1F900}-\u{1F9FF}\u{1FA00}-\u{1FA6F}\u{1FA70}-\u{1FAFF}\u{2702}-\u{27B0}\u{231A}-\u{231B}\u{23E9}-\u{23F3}\u{23F8}-\u{23FA}\u{25AA}-\u{25AB}\u{25B6}\u{25C0}\u{25FB}-\u{25FE}\u{2614}-\u{2615}\u{2648}-\u{2653}\u{267F}\u{2693}\u{26A1}\u{26AA}-\u{26AB}\u{26BD}-\u{26BE}\u{26C4}-\u{26C5}\u{26CE}\u{26D4}\u{26EA}\u{26F2}-\u{26F3}\u{26F5}\u{26FA}\u{26FD}\u{2702}\u{2705}\u{2708}-\u{270D}\u{270F}]/gu,
    (ch) => {
      const cp = ch.codePointAt(0)
      return cp !== undefined ? `u${cp.toString(16)}` : ch
    },
  )
}

/**
 * Normalize a file path for QMD's documents table.
 * Matches QMD's handelize() exactly: lowercases, replaces special chars with
 * dashes, preserves directory structure and file extensions.
 *
 * This is the most critical function for correctness — if our path doesn't
 * match what store.update() produces, we get duplicate index entries.
 */
export function handelize(path: string): string {
  if (!path || path.trim() === '') {
    throw new Error('handelize: path cannot be empty')
  }

  const segments = path.split('/').filter(Boolean)
  const lastSegment = segments[segments.length - 1] || ''
  const filenameWithoutExt = lastSegment.replace(/\.[^.]+$/, '')
  const hasValidContent = /[\p{L}\p{N}\p{So}\p{Sk}$]/u.test(filenameWithoutExt)
  if (!hasValidContent) {
    throw new Error(`handelize: path "${path}" has no valid filename content`)
  }

  const result = path
    .replace(/___/g, '/') // Triple underscore becomes folder separator
    .toLowerCase()
    .split('/')
    .map((segment: string, idx: number, arr: string[]) => {
      const isLastSegment = idx === arr.length - 1

      // Convert emoji to hex codepoints before cleaning
      segment = emojiToHex(segment)

      if (isLastSegment) {
        // For the filename (last segment), preserve the extension
        const extMatch = segment.match(/(\.[a-z0-9]+)$/i)
        const ext = extMatch ? extMatch[1] : ''
        const nameWithoutExt = ext ? segment.slice(0, -ext.length) : segment
        const cleanedName = nameWithoutExt
          .replace(/[^\p{L}\p{N}$]+/gu, '-') // Keep route marker "$", dash-separate
          .replace(/^-+|-+$/g, '') // Remove leading/trailing dashes
        return cleanedName + ext
      } else {
        // For directories, just clean normally
        return segment.replace(/[^\p{L}\p{N}$]+/gu, '-').replace(/^-+|-+$/g, '')
      }
    })
    .filter(Boolean)
    .join('/')

  if (!result) {
    throw new Error(`handelize: path "${path}" resulted in empty string after processing`)
  }
  return result
}

// ---------------------------------------------------------------------------
// Direct indexing
// ---------------------------------------------------------------------------

/**
 * Compute the QMD-compatible relative path for a turn pair file.
 *
 * QMD's reindexCollection scans from the collection root ({walletDir}/turns/)
 * and gets relative paths like "2026-03-27/conv_abc123-0.md". It then passes
 * those through handelize() to produce the DB path.
 *
 * We replicate this: given the absolute filePath and the walletDir, extract
 * the portion after "{walletDir}/turns/" and handelize it.
 */
function computeRelativePath(filePath: string, walletDir: string): string {
  const turnsRoot = `${join(walletDir, 'turns')}/`
  const relative = filePath.startsWith(turnsRoot) ? filePath.slice(turnsRoot.length) : filePath
  return relative
}

// Processing is a restriction, never authority or a record acknowledgment.
type TurnIndexOptions =
  | { privacy?: CapturePrivacyContext; processing?: false }
  | { processing: true; privacy?: never }

/**
 * Register a single turn pair directly into QMD's SQLite index.
 *
 * This makes the document instantly searchable via BM25 (FTS5 trigger fires
 * on INSERT). Vector embeddings are generated later by the background
 * reconciliation job.
 *
 * @param store - The QMD store (we access store.internal for direct DB writes)
 * @param filePath - Absolute path to the .md file on disk
 * @param content - The full markdown content of the turn pair file
 * @param walletDir - The wallet directory root (needed to compute relative path)
 */
export async function indexTurnPair(
  store: QMDStore,
  filePath: string,
  content: string,
  walletDir: string,
  options: TurnIndexOptions = {},
): Promise<void> {
  const processing = options.processing === true
  if (processing) {
    // Demand the private live frame, including outside a wallet activity.
    if (options.privacy !== undefined) throw new ProcessingHeldError()
    processingRevision()
    assertProcessingPrivacy()
  }
  return withWalletActivity(
    walletDir,
    'index:turn',
    async () => {
      await (getStoreRuntime(store) ?? currentWalletRuntime())?.assertWallet(walletDir)
      if (processing) assertProcessingPrivacy()
      if (!(await committedTurnBody(walletDir, content, relative(walletDir, filePath)))) {
        throw new Error('capture_not_committed')
      }
      if (processing) assertProcessingPrivacy()
      const privacy = await indexPrivacy(
        walletDir,
        content,
        processing ? undefined : options.privacy,
      )
      if (processing) assertProcessingPrivacy()
      await indexVerifiedTurn(store, filePath, content, walletDir, privacy, processing)
    },
    getStoreRuntime(store),
  )
}

/** Core check on every entry, including direct exports and recovery scans. */
async function indexPrivacy(
  walletDir: string,
  content: string,
  supplied?: CapturePrivacyContext,
): Promise<CapturePrivacyContext> {
  const pair = parseTurnPairFromBody(content)
  if (pair?.eventId) {
    const saved = await readCapturePlan(walletDir, pair.eventId)
    if (!saved.ok) throw saved.error
    if (saved.value) return captureIndexPrivacy(walletDir, saved.value, supplied)
  }
  const snapshot = await observeCapturePrivacy(walletDir)
  if (snapshot.status !== 'legacy') throw new Error('privacy_unstamped_index_held')
  return admitCapturePrivacy(
    walletDir,
    pair
      ? captureScope(pair)
      : { projectId: null, projectSource: 'unknown', tool: null, nativeSessionId: null },
    { snapshot },
  )
}
/** Internal only: caller holds store activity and freshly verified this output. */
async function indexVerifiedTurn(
  store: QMDStore,
  filePath: string,
  content: string,
  walletDir: string,
  privacy: CapturePrivacyContext,
  processing = false,
): Promise<void> {
  const internal = store.internal

  const relativePath = computeRelativePath(filePath, walletDir)
  const dbPath = handelize(relativePath)
  const hash = await hashContent(content)
  if (processing) assertProcessingPrivacy()
  const title = extractTitle(content, relativePath)
  const now = new Date().toISOString()

  // Check if already indexed (idempotent — safe if background reconciliation ran first)
  const existing = internal.findActiveDocument('turns', dbPath)
  if (existing && existing.hash === hash) {
    logger.debug('Turn pair already indexed, skipping', { path: dbPath })
    return
  }

  // Register content (content-addressable — INSERT OR IGNORE on duplicate hash)
  const publish = async () => {
    if (processing) {
      try {
        // Final managed admission AFTER the capture permit's ownership await.
        assertProcessingPrivacy()
      } catch (error) {
        if (!isProcessingHeld(error)) throw error
        // A known zero-entry denial must not poison the capture uncertainty latch.
        return { entered: false, error } as const
      }
    }
    // Native failures stay outside the guard catch and cross the original latch.
    // Recheck after awaited lock/admission; never reuse a pre-wait row identity.
    const current = internal.findActiveDocument('turns', dbPath)
    if (current?.hash === hash) return { entered: true } as const
    internal.insertContent(hash, content, now)
    // UPDATE avoids UPSERT's conflict policy overriding the FTS replacement trigger.
    // Both synchronous native effects belong to this already-reserved permit.
    if (current) internal.updateDocument(current.id, title, hash, now)
    else internal.insertDocument('turns', dbPath, title, hash, now, now)
    return { entered: true } as const
  }
  const result = await withCapturePrivacyEffect(
    walletDir,
    privacy,
    publish,
    undefined,
    processing ? 'deferred-index' : 'capture',
  )
  if (!result.entered) throw result.error
  // Entered includes a genuine no-op; drain alone cannot erase its completion.

  logger.info('Turn pair indexed directly', { path: dbPath, hash: hash.slice(0, 8) })
}

/**
 * Run background reconciliation: full filesystem scan + vector embedding.
 *
 * This catches:
 * - Turn pairs written to disk but missed by indexTurnPair (crash recovery)
 * - Manually edited or deleted files
 * - External changes to the wallet directory
 *
 * Also generates vector embeddings for any documents that don't have them yet,
 * upgrading those documents from BM25-only to full hybrid search.
 */
const activeReconciliations = new Map<QMDStore, Promise<void>>()
export function reconcile(store: QMDStore): Promise<void> {
  const active = activeReconciliations.get(store)
  if (active) return active
  const task = withStoreActivity(store, 'index:reconcile', () => reconcileOnce(store))
  activeReconciliations.set(store, task)
  void task.finally(() => activeReconciliations.delete(store)).catch(() => {})
  return task
}
async function reconcileOnce(store: QMDStore): Promise<void> {
  const startTime = Date.now()

  try {
    const updateResult = await store.update({ collections: ['turns'] })
    logger.info('Reconciliation scan complete', {
      indexed: updateResult.indexed,
      updated: updateResult.updated,
      removed: updateResult.removed,
      unchanged: updateResult.unchanged,
      needsEmbedding: updateResult.needsEmbedding,
      durationMs: Date.now() - startTime,
    })

    if (updateResult.needsEmbedding > 0) {
      const embedStart = Date.now()
      const embedResult = await store.embed()
      logger.info('Embedding generation complete', {
        docsProcessed: embedResult.docsProcessed,
        chunksEmbedded: embedResult.chunksEmbedded,
        errors: embedResult.errors,
        durationMs: Date.now() - embedStart,
      })
    }
  } catch (err) {
    // Enrichment is optional, but held work is not a completed embedding batch.
    const { OpaquePrivacyHeldError, OwnerPrivacyError } = await import('../store/owner-privacy.js')
    if (err instanceof OpaquePrivacyHeldError || err instanceof OwnerPrivacyError) {
      logger.warn('Reconciliation optional work held by privacy policy', {
        state: 'held-not-replayed',
      })
      return
    }
    logger.error('Reconciliation failed', { failureClass: 'RECONCILIATION_FAILED' })
  }
}

// ---------------------------------------------------------------------------
// Reconciliation scheduler
// ---------------------------------------------------------------------------

const reconciliationTimers = new Map<QMDStore, ReturnType<typeof setInterval>>()
export interface ReconciliationHandle {
  stopScheduling(): void
  settled(): Promise<void>
}

/**
 * Start periodic background reconciliation.
 *
 * Runs an initial reconciliation immediately (catches any turns from a previous
 * session that weren't embedded), then repeats on the given interval.
 *
 * The managed store may hold optional model work. Starting this scheduler
 * establishes neither model availability nor first-query readiness.
 *
 * @param store - The QMD store
 * @param intervalMs - How often to reconcile (default: 5 minutes)
 */
export function startReconciliation(
  store: QMDStore,
  intervalMs: number = 5 * 60 * 1000,
): ReconciliationHandle {
  stopReconciliation(store)
  // Capture an authentic owner-lifetime scheduler once, while admission is open.
  // Timer callbacks must not borrow an expired startup activity. Each tick is a
  // new verified lexical scan: source stamps still hold old work, and the opaque
  // embed wrapper independently denies enrolled backlog before vendor entry.
  const run = getStoreRuntime(store)?.createJobRunner('index:reconcile-tick')
  const scheduled = new Set<Promise<void>>()
  const schedule = (): void => {
    const task = run ? run(() => reconcile(store)) : reconcile(store)
    scheduled.add(task)
    void task.finally(() => scheduled.delete(task)).catch(() => {})
  }
  schedule()

  reconciliationTimers.set(store, setInterval(schedule, intervalMs))

  logger.info('Background reconciliation started', { intervalMs })
  return {
    stopScheduling: () => stopReconciliation(store),
    settled: async () => {
      await Promise.allSettled([...scheduled])
      await activeReconciliations.get(store)
    },
  }
}

/**
 * Stop periodic background reconciliation.
 */
export function stopReconciliation(store?: QMDStore): void {
  for (const [owner, timer] of reconciliationTimers) {
    if (store && store !== owner) continue
    clearInterval(timer)
    reconciliationTimers.delete(owner)
  }
}

export interface TurnReconcileStats {
  indexed: number
  updated: number
  unchanged: number
  removed: number
  failed: number
}
export class TurnReconcileError extends Error {
  readonly code = 'TURN_RECONCILIATION_INCOMPLETE'
  constructor(readonly stats: TurnReconcileStats) {
    super('Turn reconciliation incomplete')
  }
}
const SKIP_DIRECTORIES = new Set(['node_modules', '.git', '.cache', 'vendor', 'dist', 'build'])
async function* turnFiles(
  walletDir: string,
  relativeDirectory: string,
  uncertain: (path: string) => void,
): AsyncGenerator<string> {
  try {
    const directory = join(walletDir, relativeDirectory)
    const info = await lstat(directory)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unsafe turn directory')
    const entries = await opendir(directory)
    for await (const entry of entries) {
      if (entry.name.startsWith('.') || SKIP_DIRECTORIES.has(entry.name)) continue
      const path = `${relativeDirectory}/${entry.name}`
      if (entry.isDirectory()) yield* turnFiles(walletDir, path, uncertain)
      else if (entry.isFile() && entry.name.endsWith('.md')) yield path
    }
  } catch {
    uncertain(relativeDirectory)
  }
}
function sameScannedFile(a: Stats, b: Stats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.nlink === b.nlink &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  )
}
async function readIndexableTurn(
  walletDir: string,
  path: string,
  reader: CaptureEligibilityReader,
): Promise<{ content: string | null; uncertain: boolean }> {
  const full = await containedPath(walletDir, path)
  // Reject static hardlinks BEFORE opening: the target could be another
  // runtime's held private SQLite inode. O_NOFOLLOW alone does not cover it.
  const before = await lstat(full)
  if (
    !constants.O_NOFOLLOW ||
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.nlink !== 1 ||
    before.size > 4 * 1024 * 1024
  )
    throw new Error('Turn file unsafe or oversized')
  const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.nlink !== 1 || !sameScannedFile(before, info))
      throw new Error('Turn file changed before index scan')
    const bytes = Buffer.alloc(info.size + 1)
    let length = 0
    while (length < bytes.length) {
      const read = await file.read(bytes, length, bytes.length - length, length)
      if (
        !Number.isInteger(read.bytesRead) ||
        read.bytesRead < 0 ||
        read.bytesRead > bytes.length - length
      )
        throw new Error('Turn read unconfirmed')
      if (read.bytesRead === 0) break
      length += read.bytesRead
    }
    const after = await file.stat()
    const linked = await lstat(full)
    if (
      length !== info.size ||
      !after.isFile() ||
      !linked.isFile() ||
      linked.isSymbolicLink() ||
      after.nlink !== 1 ||
      linked.nlink !== 1 ||
      !sameScannedFile(info, after) ||
      !sameScannedFile(info, linked)
    )
      throw new Error('Turn changed during index scan')
    const content = bytes.subarray(0, length).toString('utf8')
    if (!parseTurnPairFromBody(content)) return { content: null, uncertain: false }
    const eligibility = await reader.inspect(content, 'turn', path)
    if (eligibility.status === 'committed' || eligibility.status === 'legacy')
      return { content, uncertain: false }
    return { content: null, uncertain: eligibility.status !== 'ineligible' }
  } finally {
    await file.close()
  }
}

/** Replaces QMD's raw turns glob scan, which cannot consult capture completion. */
export async function reconcileTurnFiles(
  store: QMDStore,
  walletDir: string,
): Promise<TurnReconcileStats> {
  return withWalletActivity(
    walletDir,
    'index:verified-turn-scan',
    async () => {
      const snapshot = await observeCapturePrivacy(walletDir)
      // No unbounded scan can use one record acknowledgment. Paused automatic scans deny.
      const scanPrivacy = await admitCapturePrivacy(
        walletDir,
        { projectId: null, projectSource: 'unknown', tool: null, nativeSessionId: null },
        // Enrolled scan admission is read-only. Every insertion has its own
        // exact source capability; absent sources cannot grant cleanup scope.
        { snapshot, purpose: snapshot.status === 'legacy' ? 'processing' : 'recall' },
      )
      await (getStoreRuntime(store) ?? currentWalletRuntime())?.assertWallet(walletDir)
      const internal = store.internal
      const before = new Map(
        internal
          .getActiveDocumentPaths('turns')
          .map((path) => [path, internal.findActiveDocument('turns', path)?.hash]),
      )
      const seen = new Set<string>()
      const uncertain = new Set<string>()
      const stats: TurnReconcileStats = {
        indexed: 0,
        updated: 0,
        unchanged: 0,
        removed: 0,
        failed: 0,
      }
      const markUncertain = (path: string): void => {
        stats.failed++
        try {
          uncertain.add(path === 'turns' ? '' : handelize(path.slice('turns/'.length)))
        } catch {
          uncertain.add('')
        }
      }
      const reader = new CaptureEligibilityReader(walletDir)
      for await (const path of turnFiles(walletDir, 'turns', markUncertain)) {
        try {
          assertCapturePrivacy(scanPrivacy)
        } catch {
          markUncertain('turns')
          break
        }
        try {
          await registerScannedTurn(store, walletDir, path, seen, stats, reader, markUncertain)
        } catch {
          markUncertain(path)
        }
      }
      try {
        assertCapturePrivacy(scanPrivacy)
        if (snapshot.status === 'enrolled') {
          // No current source means no exact revision/scope for an automatic
          // retirement permit. Hold the row; canonical readers already omit it.
          retireMissingTurns(store, before, seen, uncertain, stats, true)
        } else if (hasUnseenPath(before, seen)) {
          // No retirement is possible when every original path is still seen.
          // Don't compete with the first recall for an empty write permit.
          await withCapturePrivacyEffect(walletDir, scanPrivacy, async () =>
            retireMissingTurns(store, before, seen, uncertain, stats),
          )
        }
      } catch {
        stats.failed++
      }
      if (stats.failed) throw new TurnReconcileError(stats)
      return stats
    },
    getStoreRuntime(store),
  )
}
async function registerScannedTurn(
  store: QMDStore,
  walletDir: string,
  path: string,
  seen: Set<string>,
  stats: TurnReconcileStats,
  reader: CaptureEligibilityReader,
  markUncertain: (path: string) => void,
): Promise<void> {
  const scanned = await readIndexableTurn(walletDir, path, reader)
  if (scanned.uncertain) {
    // A safely read, parseable source was not proved absent or ineligible.
    markUncertain(path)
    return
  }
  const content = scanned.content
  if (content === null) return
  const dbPath = handelize(path.slice('turns/'.length))
  const hash = await hashContent(content)
  const previous = store.internal.findActiveDocument('turns', dbPath)
  // Denied/old content stays seen for retention purposes, never auto-deleted.
  seen.add(dbPath)
  const privacy = await indexPrivacy(walletDir, content)
  await indexVerifiedTurn(store, join(walletDir, path), content, walletDir, privacy)
  seen.add(dbPath)
  if (!previous) stats.indexed++
  else if (previous.hash === hash) stats.unchanged++
  else stats.updated++
}
function hasUnseenPath(before: ReadonlyMap<string, unknown>, seen: ReadonlySet<string>): boolean {
  for (const path of before.keys()) if (!seen.has(path)) return true
  return false
}
function retireMissingTurns(
  store: QMDStore,
  before: Map<string, string | undefined>,
  seen: Set<string>,
  uncertain: Set<string>,
  stats: TurnReconcileStats,
  hold = false,
): void {
  // Preserve unknown subtrees and only retire the initial snapshot. Concurrently
  // published paths not in that snapshot cannot be mistaken for missing files.
  for (const [path, hash] of before) {
    if (
      seen.has(path) ||
      [...uncertain].some((prefix) => !prefix || path === prefix || path.startsWith(`${prefix}/`))
    )
      continue
    try {
      if (store.internal.findActiveDocument('turns', path)?.hash !== hash) continue
      if (hold) {
        stats.failed++
        continue
      }
      store.internal.deactivateDocument('turns', path)
      stats.removed++
    } catch {
      stats.failed++
    }
  }
}
