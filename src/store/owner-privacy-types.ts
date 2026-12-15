/** Internal cooperative core only. Not exported from the SDK or wired to adapters. */
export const OWNER_PRIVACY_COVERAGE = 'enrolled-core-effects-only' as const
export type PrivacyCode =
  | 'invalid_input'
  | 'config_unavailable'
  | 'owner_required'
  | 'stale_revision'
  | 'preview_expired'
  | 'preview_mismatch'
  | 'preview_limit'
  | 'operation_unknown'
  | 'privacy_pending'
  | 'privacy_blocked'
  | 'paused'
  | 'excluded'
  | 'scope_unavailable'
  | 'ticket_invalid'
  | 'effect_invalid'
  | 'record_ack_required'
  | 'publication_unconfirmed'
export interface PrivacySessionSelector {
  projectId: string
  tool: string
  sessionId: string
}
export interface PrivacyExclusions {
  projects: string[]
  sessions: PrivacySessionSelector[]
}
export interface PrivacyCommitProof {
  operationId: string
  previewDigest: string
  fromRevision: string
  toRevision: string
  committedAt: string
}
export interface OwnerPrivacyV1 {
  schemaVersion: 1
  generation: string
  captureExclusions: PrivacyExclusions
  receipts: PrivacyCommitProof[]
}
export type PrivacyChange =
  | { kind: 'set-paused'; enabled: boolean }
  | { kind: 'exclude-project'; projectId: string }
  | { kind: 'remove-project-exclusion'; projectId: string }
  | ({ kind: 'exclude-session' } & PrivacySessionSelector)
  | ({ kind: 'remove-session-exclusion' } & PrivacySessionSelector)
export type PrivacyBoundary = 'allowed' | 'blocked' | 'pending' | 'unavailable'
export interface PrivacySnapshot {
  coverage: typeof OWNER_PRIVACY_COVERAGE
  status: 'legacy' | 'enrolled' | 'needs-review'
  revision: string | null
  paused: boolean | null
  captureExclusions: PrivacyExclusions
  barrier: 'open' | 'pending' | 'blocked'
  effective: { capture: PrivacyBoundary; recall: PrivacyBoundary; processing: PrivacyBoundary }
  errorCode?: PrivacyCode
}
export interface PrivacyPreviewRequest {
  expectedRevision: string
  change: PrivacyChange
}
export interface PrivacyPreview {
  operationId: string
  previewDigest: string
  expectedRevision: string
  expiresAt: string
  change: PrivacyChange
  changed: boolean
  before: PrivacySnapshot
  after: { paused: boolean; captureExclusions: PrivacyExclusions }
  warnings: readonly [
    'no-erasure',
    'no-replay',
    'already-delivered-not-retractable',
    'core-effects-only',
  ]
  enrollment: 'first-change-holds-old-work' | 'already-enrolled'
}
export interface PrivacyCommitRequest {
  operationId: string
  previewDigest: string
  expectedRevision: string
  confirmation: 'apply'
}
export interface PrivacyReceipt {
  coverage: typeof OWNER_PRIVACY_COVERAGE
  operationId: string
  fromRevision: string | null
  toRevision: string | null
  state: 'complete' | 'pending' | 'unconfirmed'
  durable: boolean
  changed: boolean | null
  effective: PrivacySnapshot['effective']
  pendingWork: 'held-not-replayed'
  derived: 'omitted-or-revalidate'
  alreadyDelivered: 'not-retractable'
  errorCode?: PrivacyCode
}
export interface PrivacyOperation {
  receipt: PrivacyReceipt
  current: PrivacySnapshot
  historical: boolean
}
export interface PrivacyObserveOptions {
  timeoutMs?: number
}
/** Values must describe the real source. Fingerprint/global are not exact identity. */
export interface PrivacyScope {
  projectId: string | null
  projectSource: 'explicit' | 'git' | 'folder' | 'historical' | 'fingerprint' | 'unknown'
  tool: string | null
  nativeSessionId: string | null
}
export type PrivacyPurpose = 'capture' | 'recall' | 'processing' | 'record' | 'record-index'
export interface PrivacyRecordBinding {
  eventId: string
  normalizedContentDigest: string
}
export interface RecordWhilePausedAcknowledgment extends PrivacyRecordBinding {
  kind: 'record-while-paused'
  privacyRevision: string
}
declare const ticketBrand: unique symbol
declare const effectBrand: unique symbol
export interface OwnerPrivacyTicket {
  readonly [ticketBrand]: true
}
export interface OwnerPrivacyEffectPermit {
  readonly [effectBrand]: true
}
export interface PrivacyAdmissionRequest {
  purpose: PrivacyPurpose
  scope: PrivacyScope
  expectedRevision?: string
  record?: PrivacyRecordBinding
  acknowledgment?: RecordWhilePausedAcknowledgment
}
