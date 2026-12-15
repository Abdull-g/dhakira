// Forget (Step 6). Two clearly-separated layers:
//   1. The PURE eligibility core (`isForgetEligible` + policy) — deterministic,
//      NO I/O, NO model. The whole safety model lives here and is exhaustively
//      unit-testable. T04 (tier-policy) decided WHEN a memory becomes
//      forget-ELIGIBLE (`expiresAt`); this decides what ELIGIBLE actually IS.
//   2. The thin ORCHESTRATOR (`runForget`) beside it — enumerate → mark →
//      reindex. Soft-forget only (stamp `forgottenAt`, file kept on disk);
//      NEVER an unlink (Layer 2 / `--purge` is deferred, CP1).
//
// LAPTOP-SAFE: never loads a model. The pure core never touches disk; the
// orchestrator does file enumeration + a single store re-index, nothing more.
import { readdir } from 'node:fs/promises'
import { dirname } from 'node:path'

import type { QMDStore } from '@tobilu/qmd'

import {
  readMemoryExpiresAt,
  readMemoryForgottenAt,
  readMemoryInvalidatedAt,
  readMemorySalience,
  softForgetMemoryFile,
} from '../extraction/runner.js'
import type { SalienceTier } from '../salience/types.js'
import { containedPath } from '../utils/atomic-file.js'
import { createLogger } from '../utils/logger.js'
import { type CanonicalFact, FactRepository } from './fact-repository.js'
import { DEFAULT_TIER_POLICY, isAgeExpired, type TierPolicyConfig } from './tier-policy.js'

import { isWalletWriteLockError, withWalletWriteLock } from './wallet-lock.js'

const logger = createLogger('forget')

/** Why a memory was judged forget-eligible (drives the LOUD telemetry). */
export type ForgetReason = 'expired' | 'superseded-aged'

export interface ForgetPolicy {
  /**
   * Grace window (days) a SUPERSEDED source is kept after `invalidatedAt`
   * before becoming forget-eligible — so a bad consolidation can be caught and
   * reversed before its sources are soft-forgotten. The T05→T06 bridge.
   */
  supersededGraceDays: number
  /** Which tiers age-expire at all (v0.3.1: trivia only). */
  tiers: TierPolicyConfig
}

// Constants are the source of truth (T04 precedent — no decorative config block
// until there's a reader for it).
export const DEFAULT_FORGET_POLICY: ForgetPolicy = {
  supersededGraceDays: 14,
  tiers: DEFAULT_TIER_POLICY,
}

const MS_PER_DAY = 24 * 60 * 60 * 1000

/** The minimal frontmatter shape eligibility depends on. Read via runner.ts readers (CP3). */
export interface ForgetCandidate {
  expiresAt: Date | null
  invalidatedAt: Date | null
  salienceTier: SalienceTier
  forgottenAt: Date | null
}

/**
 * Decide whether a memory is forget-eligible, and WHY. Pure: same inputs →
 * same output. Returns the reason so every forget can be logged LOUDLY.
 *
 * Eligibility (CP1, locked; tier map re-locked v0.3.1):
 *   - idempotency: already `forgottenAt` → never re-eligible (a 2nd run forgets 0).
 *   - superseded-aged: `invalidatedAt != null && invalidatedAt < now − grace`.
 *   - expired:        `expiresAt != null && expiresAt < now` AND the tier has a
 *                     TTL under the policy (v0.3.1: trivia only — see tier-policy).
 *
 * Hard guards:
 *   - TIER IMMUNITY: `core` (always) and `standard` (since v0.3.1, supersession-
 *     only) are NEVER expiry-eligible — anchored on the tier's policy, NOT on
 *     `expiresAt == null`, so a core file with a stray non-null `expiresAt` (data
 *     drift) or a standard file with a legacy 180-day stamp (v0.3.0 policy) is
 *     still protected. Both can leave ONLY via supersession + grace.
 *   - Pre-T04 backward-compat: a file with no `expiresAt` (→ null) is durable and
 *     is NEVER force-expired (expiry requires `expiresAt != null`).
 *
 * Supersession routes EXCLUSIVELY through grace: a superseded memory
 * (`invalidatedAt != null`) can leave ONLY via superseded-aged, NEVER via expiry
 * — regardless of its own TTL. Grace exists to give us 14 days to catch and
 * reverse a bad consolidation before its sources are retired; letting a fired
 * TTL retire an in-grace source early would defeat that recovery guarantee. A
 * superseded memory is already invisible to read paths, so holding it the full
 * window costs nothing (asymmetry of harm → protect the window).
 */
export function isForgetEligible(
  memory: ForgetCandidate,
  now: Date,
  policy: ForgetPolicy = DEFAULT_FORGET_POLICY,
): { eligible: boolean; reason: ForgetReason | null } {
  // Idempotency: a soft-forgotten memory is already gone — skip it.
  if (memory.forgottenAt !== null) return { eligible: false, reason: null }

  // Supersession is handled EXCLUSIVELY here — a superseded memory never falls
  // through to the expiry path, so an in-grace source is protected from its own
  // fired TTL until the full grace window elapses.
  if (memory.invalidatedAt !== null) {
    const graceCutoff = now.getTime() - policy.supersededGraceDays * MS_PER_DAY
    if (memory.invalidatedAt.getTime() < graceCutoff) {
      return { eligible: true, reason: 'superseded-aged' }
    }
    return { eligible: false, reason: null }
  }

  // Expired by TTL — load-bearing change. Immunity is anchored on the TIER's
  // policy, never on the accident of a null expiry: core AND (since v0.3.1)
  // standard never age-expire, so a legacy 180-day stamp on a standard memory is
  // inert (the migration), and durable (null expiresAt) files are never expired.
  if (isAgeExpired(memory.salienceTier, memory.expiresAt, now, policy.tiers)) {
    return { eligible: true, reason: 'expired' }
  }

  return { eligible: false, reason: null }
}

// ===========================================================================
// Orchestrator: enumerate → mark → reindex. Soft-forget ONLY (never unlink).
// ===========================================================================

export interface ForgetStats {
  /** Canonical records successfully read for eligibility evaluation. */
  scanned: number
  /** New forgotten stamps confirmed by readback, including write-then-throw. */
  forgotten: number
  byReason: { expired: number; supersededAged: number }
  skippedCore: number
  /** Failed record or enumeration attempts; index failure is separate below. */
  failed: number
  /** Incomplete runs with known stamps are partial. Failed does not imply untouched. */
  status: 'complete' | 'partial' | 'failed'
  mutationAttempted: boolean
  reindexAttempted: boolean
  reindexed: boolean
}

export type ForgetResult =
  | { ok: true; value: ForgetStats }
  | { ok: false; error: Error; stats: ForgetStats }

/** Fixed diagnostic, never an underlying file path, source text or provider error. */
export class ForgetSweepError extends Error {
  readonly code = 'FORGET_SWEEP_INCOMPLETE'
  constructor() {
    super('Forget sweep incomplete')
    this.name = 'ForgetSweepError'
  }
}

function initialStats(): ForgetStats {
  return {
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
}

/** Only absence is empty; unreadable/unsafe enumeration is an incomplete sweep. */
async function enumerateMemoryIds(walletDir: string): Promise<string[]> {
  try {
    const probe = await containedPath(walletDir, 'memories/.forget-scan')
    return (await readdir(dirname(probe)))
      .filter((name) => name.endsWith('.md'))
      .map((name) => name.slice(0, -3))
      .sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

function candidateOf(record: CanonicalFact): ForgetCandidate {
  return {
    expiresAt: readMemoryExpiresAt(record.content),
    invalidatedAt: readMemoryInvalidatedAt(record.content),
    forgottenAt: readMemoryForgottenAt(record.content),
    salienceTier: readMemorySalience(record.content).salienceTier,
  }
}

function bodyOf(record: CanonicalFact): string {
  const frontmatter = record.content.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/)
  return record.content.slice(frontmatter?.[0].length ?? 0)
}

/** Readback must preserve every other metadata field and the complete body. */
function confirmsForget(before: CanonicalFact, after: CanonicalFact | null): boolean {
  if (
    !after ||
    after.id !== before.id ||
    after.projectId !== before.projectId ||
    readMemoryForgottenAt(after.content) === null
  )
    return false
  const { forgottenAt: _beforeStamp, ...beforeMetadata } = before.metadata
  const { forgottenAt: _afterStamp, ...afterMetadata } = after.metadata
  return (
    bodyOf(before) === bodyOf(after) &&
    JSON.stringify(beforeMetadata) === JSON.stringify(afterMetadata)
  )
}

interface ForgetAttempt {
  attempted: boolean
  confirmed: boolean
  failed: boolean
  error?: unknown
}

async function stampAndConfirm(
  repository: FactRepository,
  before: CanonicalFact,
): Promise<ForgetAttempt> {
  const outcome: ForgetAttempt = { attempted: false, confirmed: false, failed: false }
  try {
    // The enclosing operation lease excludes cooperating lifecycle writers.
    // Recheck identity/scope/version anyway: a snapshot is not mutation authority.
    const current = await repository.read(before.id)
    if (!current || current.version !== before.version || current.projectId !== before.projectId) {
      throw new ForgetSweepError()
    }
    outcome.attempted = true
    try {
      await softForgetMemoryFile(repository.walletDir, before.id)
    } catch (error) {
      outcome.failed = true
      outcome.error = error
    }
    outcome.confirmed = confirmsForget(before, await repository.read(before.id))
  } catch (error) {
    outcome.failed = true
    // Never mask an ownership failure with an ordinary readback failure.
    if (!isWalletWriteLockError(outcome.error)) outcome.error = error
  }
  outcome.failed ||= !outcome.confirmed
  return outcome
}

async function forgetOneIfEligible(
  repository: FactRepository,
  memoryId: string,
  now: Date,
  policy: ForgetPolicy,
  stats: ForgetStats,
): Promise<void> {
  let record: CanonicalFact
  try {
    const found = await repository.read(memoryId)
    if (!found) throw new ForgetSweepError()
    record = found
  } catch (error) {
    stats.failed++
    if (isWalletWriteLockError(error)) throw error
    logger.warn('Forget candidate could not be read', { failureClass: 'forget_read_failed' })
    return
  }
  stats.scanned++
  const candidate = candidateOf(record)
  const { eligible, reason } = isForgetEligible(candidate, now, policy)
  if (!eligible) {
    if (candidate.salienceTier === 'core') stats.skippedCore++
    return
  }
  const outcome = await stampAndConfirm(repository, record)
  stats.mutationAttempted ||= outcome.attempted
  if (outcome.confirmed) {
    stats.forgotten++
    if (reason === 'expired') stats.byReason.expired++
    else if (reason === 'superseded-aged') stats.byReason.supersededAged++
    logger.info('memory forgotten', { id: record.id, reason, tier: candidate.salienceTier })
  }
  if (outcome.failed) {
    stats.failed++
    if (isWalletWriteLockError(outcome.error)) throw outcome.error
    logger.warn('Forget stamp incomplete', {
      failureClass: 'forget_stamp_failed',
      confirmed: outcome.confirmed,
    })
  }
}

async function forgetOwned(
  walletDir: string,
  store: QMDStore,
  policy: ForgetPolicy,
  stats: ForgetStats,
): Promise<ForgetStats> {
  const now = new Date()
  const repository = new FactRepository(walletDir)
  for (const id of await enumerateMemoryIds(walletDir)) {
    await forgetOneIfEligible(repository, id, now, policy, stats)
  }
  // Possible publication, not only a counted success, requires derived refresh.
  if (stats.mutationAttempted) {
    stats.reindexAttempted = true
    try {
      await store.update()
      stats.reindexed = true
    } catch (error) {
      if (isWalletWriteLockError(error)) throw error
      logger.warn('QMD re-index after forget failed', { failureClass: 'forget_reindex_failed' })
    }
  }
  if (stats.failed > 0 || (stats.reindexAttempted && !stats.reindexed)) throw new ForgetSweepError()
  return stats
}

/**
 * One whole-operation lease covers enumeration, version preflight, every stamp
 * and awaited reindex. The eligibility policy is unchanged and source files
 * are retained. Any failure returns known-effect stats; no per-file or multi-file
 * crash-atomic transaction is claimed. Typed shared lock errors remain typed.
 */
export async function runForget(
  walletDir: string,
  store: QMDStore,
  policy: ForgetPolicy = DEFAULT_FORGET_POLICY,
): Promise<ForgetResult> {
  const stats = initialStats()
  try {
    await withWalletWriteLock(walletDir, () => forgetOwned(walletDir, store, policy, stats))
    logger.info('Forget sweep complete', { ...stats, byReason: { ...stats.byReason } })
    return { ok: true, value: stats }
  } catch (error) {
    if (!isWalletWriteLockError(error) && !(error instanceof ForgetSweepError)) stats.failed++
    stats.status = stats.forgotten > 0 ? 'partial' : 'failed'
    const failure = isWalletWriteLockError(error) ? error : new ForgetSweepError()
    logger.warn('Forget sweep incomplete', { ...stats, failureClass: failure.code })
    return { ok: false, error: failure, stats }
  }
}
