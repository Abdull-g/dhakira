// Pure metadata projection shared by sweep callers. Never serialize errors,
// owner records, paths or arbitrary extra properties from an effects receipt.
import type { Result } from '../proxy/types.js'
import type { ConsolidationStats } from './consolidate.js'
import type { ForgetResult } from './forget.js'

const FAILURE_CODES = [
  'WALLET_WRITE_BUSY',
  'WALLET_WRITE_RECOVERY_REQUIRED',
  'WALLET_WRITE_CONTEXT_EXPIRED',
  'WALLET_WRITE_OWNERSHIP_LOST',
  'WALLET_RUNTIME_BUSY',
  'WALLET_RUNTIME_RECOVERY_REQUIRED',
  'WALLET_RUNTIME_OWNERSHIP_LOST',
  'WALLET_RUNTIME_CONTEXT_EXPIRED',
  'WALLET_ADMISSION_CLOSED',
  'WALLET_DRAIN_PENDING',
  'WALLET_RESOURCE_CLOSE_FAILED',
  'WALLET_RESOURCE_CLOSE_UNPROVEN',
  'FORGET_SWEEP_INCOMPLETE',
] as const
export type FailureCode =
  | (typeof FAILURE_CODES)[number]
  | 'CONSOLIDATION_INCOMPLETE'
  | 'LEXICAL_REFRESH_FAILED'
  | 'EMBEDDING_FAILED'
  | 'PROJECT_DOC_REFRESH_FAILED'
  | 'CONFIGURATION_FAILED'
  | 'CLI_OPERATION_FAILED'
  | 'EXTRACTION_INCOMPLETE'

/** Retain known classifications, never arbitrary messages/codes or toString. */
export function safeFailureCode(error: unknown, fallback: FailureCode): FailureCode {
  try {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
    if (typeof code === 'string' && FAILURE_CODES.includes(code as (typeof FAILURE_CODES)[number]))
      return code as FailureCode
  } catch {
    /* A hostile diagnostic getter is not a reason to expose the error. */
  }
  return fallback
}

export const LEXICAL_REPAIR_GUIDANCE =
  'Lexical repair: after runtime owner release, run dhakira reindex. Rerunning forget/consolidate may be a no-op; it is not index repair. This command does not retry canonical mutations, embeddings or generated documents.'
export const SWEEP_INSPECTION_GUIDANCE =
  'Inspect confirmed and possible canonical effects before retrying the sweep. A live or unconfirmed owner must be released or explicitly recovered first; no direct-wallet fallback.'

export type IndexRefresh = 'updated' | 'failed' | 'skipped' | 'not-checked' | 'unknown'
export function indexRefreshState(
  attempted: boolean | null,
  updated: boolean | null,
  possibleMutation: boolean | null,
): IndexRefresh {
  if (attempted === true) return updated === true ? 'updated' : 'failed'
  if (attempted === false && possibleMutation === true) return 'skipped'
  if (attempted === false && possibleMutation === false) return 'not-checked'
  return 'unknown'
}
export function indexRefreshLabel(state: IndexRefresh): string {
  switch (state) {
    case 'updated':
      return 'updated (lexical only)'
    case 'failed':
      return 'refresh failed; repair required (partial index effects possible)'
    case 'skipped':
      return 'refresh skipped after possible mutation; repair required'
    case 'not-checked':
      return 'not checked (no refresh attempted; prior freshness unverified)'
    case 'unknown':
      return 'unknown; explicit refresh required after ownership is available'
  }
}
const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
const flag = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : null)
const pending = (state: IndexRefresh) => state !== 'updated' && state !== 'not-checked'

export interface ForgetReceipt {
  status: 'complete' | 'partial' | 'failed' | 'unknown'
  incomplete: boolean
  scanned: number | null
  forgotten: number | null
  byReason: { expired: number | null; supersededAged: number | null }
  skippedCore: number | null
  failed: number | null
  mutationAttempted: boolean | null
  reindexAttempted: boolean | null
  reindexed: boolean | null
  indexRefresh: IndexRefresh
  indexRefreshPending: boolean
  failureCode?: FailureCode
}

function effectStatus(incomplete: boolean, confirmed: number | null): ForgetReceipt['status'] {
  if (confirmed === null) return 'unknown'
  if (!incomplete) return 'complete'
  return confirmed > 0 ? 'partial' : 'failed'
}

function possibleEffects(...counts: Array<number | null>): boolean | null {
  if (counts.some((value) => value !== null && value > 0)) return true
  if (counts.every((value) => value === 0)) return false
  return null
}

function failureFields(
  result: Result<unknown> | undefined,
  incomplete: boolean,
  fallback: FailureCode,
  failure?: FailureCode,
): { failureCode?: FailureCode } {
  if (!incomplete) return {}
  return {
    failureCode:
      failure ?? safeFailureCode(result?.ok === false ? result.error : undefined, fallback),
  }
}

/** A false result may still confirm writes. An absent receipt confirms nothing. */
export function forgetReceipt(result?: ForgetResult, failure?: FailureCode): ForgetReceipt {
  const stats = result?.ok ? result.value : result?.stats
  const counts = {
    scanned: count(stats?.scanned),
    forgotten: count(stats?.forgotten),
    skippedCore: count(stats?.skippedCore),
    failed: count(stats?.failed),
  }
  const byReason = {
    expired: count(stats?.byReason?.expired),
    supersededAged: count(stats?.byReason?.supersededAged),
  }
  const countsKnown = [...Object.values(counts), ...Object.values(byReason)].every(
    (value) => value !== null,
  )
  const mutationAttempted = flag(stats?.mutationAttempted)
  const reindexAttempted = flag(stats?.reindexAttempted)
  const reindexed = flag(stats?.reindexed)
  const indexRefresh = indexRefreshState(
    reindexAttempted,
    reindexed,
    (counts.forgotten ?? 0) > 0 ? true : mutationAttempted,
  )
  const incomplete =
    !!failure ||
    result?.ok !== true ||
    stats?.status !== 'complete' ||
    !countsKnown ||
    counts.failed !== 0 ||
    pending(indexRefresh)
  return {
    ...counts,
    byReason,
    status: effectStatus(incomplete, counts.forgotten),
    incomplete,
    mutationAttempted,
    reindexAttempted,
    reindexed,
    indexRefresh,
    indexRefreshPending: pending(indexRefresh),
    ...failureFields(result, incomplete, 'FORGET_SWEEP_INCOMPLETE', failure),
  }
}

/** Consolidation's error branch has no stats; don't manufacture zero counts. */
export function consolidationReceipt(result?: Result<ConsolidationStats>, failure?: FailureCode) {
  const stats = result?.ok ? result.value : undefined
  const counts = {
    clustersFound: count(stats?.clustersFound),
    merged: count(stats?.merged),
    leftAsIs: count(stats?.leftAsIs),
    sourcesSuperseded: count(stats?.sourcesSuperseded),
    replacementsPersisted: count(stats?.replacementsPersisted),
    partial: count(stats?.partial),
    failed: count(stats?.failed),
  }
  const countsKnown = Object.values(counts).every((value) => value !== null)
  const reindexAttempted = flag(stats?.reindexAttempted),
    reindexed = flag(stats?.reindexed)
  const indexRefresh = indexRefreshState(
    reindexAttempted,
    reindexed,
    possibleEffects(
      counts.sourcesSuperseded,
      counts.replacementsPersisted,
      counts.partial,
      counts.failed,
    ),
  )
  const incomplete =
    !!failure ||
    result?.ok !== true ||
    !countsKnown ||
    counts.partial !== 0 ||
    counts.failed !== 0 ||
    pending(indexRefresh)
  return {
    ...counts,
    incomplete,
    reindexAttempted,
    reindexed,
    indexRefresh,
    indexRefreshPending: pending(indexRefresh),
    ...failureFields(result, incomplete, 'CONSOLIDATION_INCOMPLETE', failure),
  }
}
