/** Data only. Neither these DTOs nor an intact bundle confer runtime authority. */
export const BUNDLE_LIMITS = Object.freeze({
  files: 128,
  fileBytes: 64 * 1024,
  totalBytes: 2 * 1024 * 1024,
  manifestBytes: 128 * 1024,
  refsPerFile: 16,
  totalRefs: 1024,
  configBytes: 512 * 1024,
})
export type BundleMode =
  | { kind: 'portable'; rawArchive: 'omit' }
  | { kind: 'private-backup'; rawArchive: 'omit'; acknowledgment: 'sensitive-unencrypted' }
export type BundleRole = 'fact' | 'privacy'
export interface BundleSnapshot {
  id: string
  at: string
  walletId: string
}
export interface BundleRef {
  role: BundleRole
  id: string
  revision: string
}
export interface BundlePayload {
  path: string
  bytes: Uint8Array
}
export interface BundleFileInput extends BundlePayload, BundleRef {
  requiredRefs: BundleRef[]
}
export interface BundleEntry extends BundleRef {
  path: string
  bytes: number
  sha256: string
  requiredRefs: BundleRef[]
}
export const BUNDLE_OMISSIONS = Object.freeze([
  'raw-archives',
  'embedded-capture-plans',
  'config-credentials-and-hooks',
  'runtime-control',
  'sqlite-models-and-derived-caches',
  'journals-and-operation-bodies',
  'privacy-receipts',
  'unprovided-records-and-control-closure',
] as const)
export const BUNDLE_WARNINGS = Object.freeze([
  'sensitive-unencrypted-not-anonymous',
  'integrity-is-not-wallet-completeness',
  'deletion-freshness-unknown',
  'no-restore-or-recall-authority',
] as const)
export interface BundleManifest {
  formatVersion: 1
  minimumReaderVersion: 1
  canonicalSchemas: { fact: 1; privacy: 1 }
  snapshot: BundleSnapshot
  mode: BundleMode
  privacyRevision: string | null
  scope: 'provided-subset-only'
  suppression: { state: 'not-carried'; freshness: 'unknown' }
  entries: BundleEntry[]
  counts: { files: number; bytes: number }
  omissions: string[]
  warnings: string[]
}
export interface BundleBuildInput {
  mode: BundleMode
  snapshot: BundleSnapshot
  privacyRevision: string | null
  payloads: BundleFileInput[]
}
export interface BundleIntegrity {
  status: 'intact-provided-set'
  authority: 'none'
  completeWallet: false
  semanticComplete: false
  deletionFreshness: 'unknown'
  restoreEligible: false
  files: number
  bytes: number
}
export type BundleCode =
  | 'invalid_data'
  | 'limit_exceeded'
  | 'unsupported_format'
  | 'invalid_path'
  | 'duplicate_identity'
  | 'missing_or_mismatched_ref'
  | 'payload_mismatch'
  | 'noncanonical_manifest'
  | 'sensitive_ack_required'
export class BundleError extends Error {
  constructor(readonly code: BundleCode) {
    super(code)
    this.name = 'BundleError'
  }
}
/** Unknown controls must be supplied, not silently discarded by an adapter. */
export interface BundleProjectionInput {
  mode: BundleMode
  snapshot: BundleSnapshot
  config: unknown
  records: Array<{ role: string; id: string; bytes: Uint8Array }>
  lifecycle: unknown
  recallPolicy: unknown
  suppression: unknown
  grants: unknown
}
export interface BundleFactObservation {
  id: string
  revision: string
  projectId: string
  stateAtSnapshot: 'current' | 'historical'
  lifecycleAtSnapshot: 'active' | 'superseded' | 'retired' | 'expired'
  sourceControlStatus: 'unknown'
  scope: 'known' | 'unknown'
  provenance: 'unknown-preserved'
  eligibility: 'inspect-only'
}
export type BundleProjectionResult =
  | {
      status: 'limited'
      code: 'standalone-facts-only'
      manifest: BundleManifest
      payloads: BundlePayload[]
      records: BundleFactObservation[]
    }
  | {
      status: 'unsupported'
      code:
        | 'role_unsupported'
        | 'raw_archive_unsupported'
        | 'control_closure_unsupported'
        | 'fact_closure_unsupported'
        | 'known_secret_present'
        | 'content_scan_limit'
        | 'privacy_format_unsupported'
        | 'empty_fact_set'
    }
  | { status: 'corrupt'; code: 'invalid_projection_input' }
