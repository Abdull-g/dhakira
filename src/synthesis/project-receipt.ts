// Content-free derived-view accounting. These are publication-time receipts,
// not freshness authority: readers must still validate the canonical manifest.
import { createHash } from 'node:crypto'
import { isVerifiedProject } from '../store/canonical-record-codecs.js'
import { type FailureCode, safeFailureCode } from '../store/sweep-receipt.js'

/** Bound input iteration, document writes and returned entries per call. */
export const PROJECT_DOCUMENT_BATCH_SIZE = 16
const STATUS_CODES = {
  missing: 'PROJECT_DOC_MISSING',
  unmanifested: 'PROJECT_DOC_UNMANIFESTED',
  stale: 'PROJECT_DOC_STALE',
  'policy-needs-review': 'PROJECT_DOC_POLICY_NEEDS_REVIEW',
  unavailable: 'PROJECT_DOC_UNAVAILABLE',
  'not-applicable': 'PROJECT_DOC_SCOPE_NOT_APPLICABLE',
} as const
export type ProjectDocumentStatus =
  | keyof typeof STATUS_CODES
  | 'verified'
  | 'verified-empty'
  | 'failed'
export type ProjectDocumentCode =
  | (typeof STATUS_CODES)[keyof typeof STATUS_CODES]
  | 'PROJECT_DOC_NO_CHANGE'
  | FailureCode
export interface ProjectDocumentReceipt {
  /** Hash of bounded scope metadata; never the potentially path-bearing ID. */
  projectKey: string | null
  status: ProjectDocumentStatus
  diagnosticCode?: ProjectDocumentCode
}
export interface ProjectDocumentBatch {
  version: 1
  status: 'complete' | 'partial' | 'failed' | 'limited'
  consumedInputs: number
  /** Resume a stable array at this offset, or pass the same one-shot iterator. */
  nextInputOffset: number | null
  results: ProjectDocumentReceipt[]
}
export interface ProjectDocumentStats {
  version: 1
  status: ProjectDocumentBatch['status']
  requested: number
  verified: number
  verifiedEmpty: number
  notApplicable: number
  /** Includes deferred projects; these have not been attempted in this batch. */
  pending: number
  deferred: number
  legacyUnverifiedJournals: number
  /** Publication may be verified even when its durable acknowledgement failed. */
  checkpointPending?: boolean
  diagnosticCodes: ProjectDocumentCode[]
}
export function projectDocumentKey(projectId: string): string | null {
  return typeof projectId === 'string' && projectId.length <= 512
    ? createHash('sha256').update(projectId).digest('hex')
    : null
}
export function projectDocumentReceipt(
  projectId: string,
  status: ProjectDocumentStatus,
  error?: unknown,
): ProjectDocumentReceipt {
  return {
    projectKey: projectDocumentKey(projectId),
    status,
    ...(status === 'failed'
      ? { diagnosticCode: safeFailureCode(error, 'PROJECT_DOC_REFRESH_FAILED') }
      : status in STATUS_CODES
        ? { diagnosticCode: STATUS_CODES[status as keyof typeof STATUS_CODES] }
        : {}),
  }
}
/** Status classification only, after generator or canonical-journal context validation. */
export function projectDocumentSettled(receipt: ProjectDocumentReceipt): boolean {
  return ['verified', 'verified-empty', 'not-applicable'].includes(receipt.status)
}
export function projectDocumentStats(
  results: ProjectDocumentReceipt[],
  deferred = 0,
  legacyUnverifiedJournals = 0,
): ProjectDocumentStats {
  const verified = results.filter(
    (r) => r.status === 'verified' || r.status === 'verified-empty',
  ).length
  const verifiedEmpty = results.filter((r) => r.status === 'verified-empty').length
  const notApplicable = results.filter((r) => r.status === 'not-applicable').length
  const pending = results.length - verified - notApplicable + deferred
  return {
    version: 1,
    status: deferred
      ? 'limited'
      : pending
        ? verified + notApplicable
          ? 'partial'
          : 'failed'
        : 'complete',
    requested: results.length + deferred,
    verified,
    verifiedEmpty,
    notApplicable,
    pending,
    deferred,
    legacyUnverifiedJournals,
    diagnosticCodes: [
      ...new Set(results.flatMap((r) => (r.diagnosticCode ? [r.diagnosticCode] : []))),
    ],
  }
}
/** Validate generator evidence only. NO_CHANGE is minted/validated by the runner
 * from completed canonical actions, never accepted as generator authority. */
export function validProjectDocumentReceipt(
  value: unknown,
  projectId: string,
): value is ProjectDocumentReceipt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const r = value as ProjectDocumentReceipt
  if (
    Object.keys(r).some((k) => !['projectKey', 'status', 'diagnosticCode'].includes(k)) ||
    r.projectKey !== projectDocumentKey(projectId)
  )
    return false
  if (r.status === 'verified' || r.status === 'verified-empty')
    return isVerifiedProject(projectId) && r.diagnosticCode === undefined
  if (r.status === 'failed')
    return (
      typeof r.diagnosticCode === 'string' &&
      safeFailureCode({ code: r.diagnosticCode }, 'PROJECT_DOC_REFRESH_FAILED') === r.diagnosticCode
    )
  if (r.status === 'not-applicable')
    return !isVerifiedProject(projectId) && r.diagnosticCode === 'PROJECT_DOC_SCOPE_NOT_APPLICABLE'
  return (
    Object.hasOwn(STATUS_CODES, r.status) &&
    r.diagnosticCode === STATUS_CODES[r.status as keyof typeof STATUS_CODES]
  )
}
