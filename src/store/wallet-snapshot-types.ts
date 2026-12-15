// Engine-internal, inert portable history. No runtime admission or publication authority.
import type { AutomaticLineage, ProcessingStamp } from './canonical-processing-codecs.js'
import type { PrivacyExclusions } from './owner-privacy-types.js'
export const SNAPSHOT_LIMITS = {
  artifacts: 4096,
  blobs: 4096,
  totalBytes: 128 * 1024 * 1024,
  manifestBytes: 4 * 1024 * 1024,
  visits: 65536,
  depth: 8,
  output: 4 * 1024 * 1024,
  record: 1024 * 1024,
  marker: 128 * 1024,
  operation: 128 * 1024,
  lifecycle: 256 * 1024,
  policy: 4096,
  config: 512 * 1024,
  privacy: 64 * 1024,
  plan: 6 * 4 * 1024 * 1024 + 256 * 1024,
} as const
export const SOURCE_ROLES = [
  'capture-plan',
  'capture-marker',
  'turn',
  'archive',
  'fact',
  'extraction-journal',
  'lifecycle-operation',
  'lifecycle-state',
  'policy',
  'lineage-registry',
  'lineage-fence',
  'extraction-state',
] as const
export type SourceRole = (typeof SOURCE_ROLES)[number]
export type Kind =
  | 'turn'
  | 'fact'
  | 'archive'
  | 'capture'
  | 'batch'
  | 'operation'
  | 'lifecycle'
  | 'registry'
  | 'fence'
  | 'policy'
export interface Ref {
  originKey: string
  kind: Kind
  id: string
  revision: string
}
export interface Blob {
  sha256: string
  bytes: number
}
export type Mode =
  | { kind: 'portable'; rawArchive: 'omit' }
  | {
      kind: 'private-backup'
      rawArchive: 'include'
      acknowledgment: 'sensitive-unencrypted'
      rawAcknowledgment: 'include-retained-raw'
    }
export type Body =
  | { state: 'included'; blob: Blob }
  | { state: 'omitted'; reason: 'raw-archive' | 'embedded-raw-plan' }
export interface Output {
  kind: 'turn' | 'archive'
  id: string
  path: string
  sha256: string
  bytes: number
  body: Body
}
export interface CaptureProjectionV2 {
  schemaVersion: 2
  originKey: string
  eventId: string
  originalPlan: Blob
  originalMarker: Blob
  requestDigest: string
  tool: string
  projectId: string
  timestamp: string
  policyRevision: string | null
  sourceSessionId: string | null
  sourceTurnId: string | null
  sourceEventId: string | null
  intent: { index: boolean; extract: boolean }
  outputs: Output[]
  planBody: Body
  proof: 'projected-original-completion' | 'original-completion-bytes'
}
export interface RecordV2 {
  ref: Ref
  originalPath: string | null
  body: Blob
  slot: 'current' | 'journal-original'
  scope: 'known-project' | 'legacy-unknown'
  provenance: 'capture' | 'owner-selected' | 'batch-input' | 'exact-body-ancestry' | 'unknown'
}
export interface BatchActionV2 {
  index: number
  operationId: string
  kind: 'ADD' | 'UPDATE' | 'INVALIDATE' | 'NOOP'
  target: { id: string; projectId: string; version: string } | null
  replacement: Ref | null
  applied: true
}
export interface CompletedBatchV2 {
  schemaVersion: 2
  originKey: string
  id: string
  originalJournal: Blob
  sourceDigest: string
  projectId: string
  timestamp: string
  completedAt: string
  memberIds: string[]
  lineage: AutomaticLineage | null
  processingPrivacy: ProcessingStamp | null
  factCount: number
  actions: BatchActionV2[]
  completion: {
    seal: string
    dependencies: { id: string; revision: string; operationId: string }[]
    noop: boolean
  } | null
  omissions: ['proposal-and-noop-prose', 'rolling-summary', 'derived-followup']
  replay: 'never'
}
export interface PrivacyV2 {
  schemaVersion: 2
  sourceStatus: 'legacy' | 'enrolled'
  sourceRevision: string
  sourcePaused: boolean
  sourceGeneration: string | null
  captureExclusions: PrivacyExclusions
  receipts: 'omitted'
  observation: 'historical-not-authority'
}
export interface ProgressV2 {
  schemaVersion: 2
  originalState: Blob | null
  generations: {
    privacy: ProcessingStamp | null
    processedConversationIds: string[]
    lastRunAt: string | null
  }[]
  replay: 'never'
  omissions: ['rolling-summaries', 'trigger-counters-and-intent']
}
export interface ExactControl {
  ref: Ref
  originalPath: string
  body: Blob
}
export type AbsentFamily = 'lifecycle' | 'policy' | 'registry' | 'extraction-state'
export type DenySelector =
  | { kind: 'project'; projectId: string }
  | { kind: 'session'; projectId: string; tool: string; nativeSessionId: string }
  | { kind: 'capture' | 'turn' | 'fact'; id: string }
export interface SuppressionV1 {
  schemaVersion: 1
  originKey: string
  generation: string
  entries: { id: string; at: string; selector: DenySelector; effect: 'no-import-no-replay' }[]
}
export type Suppression =
  | { state: 'not-recorded'; freshness: 'unknown' }
  | { state: 'carried'; freshness: 'unknown'; ledger: SuppressionV1 }
export interface SnapshotIdentity {
  id: string
  at: string
  sourceWalletId: string | null
  originKey: string
}
export interface CanonicalSnapshotV2 {
  format: 'dhakira-canonical-snapshot'
  formatVersion: 2
  minimumReaderVersion: 2
  snapshot: SnapshotIdentity
  mode: Mode
  origins: { key: string; sourceWalletId: string | null }[]
  records: RecordV2[]
  captures: CaptureProjectionV2[]
  batches: CompletedBatchV2[]
  controls: ExactControl[]
  absent: AbsentFamily[]
  privacy: PrivacyV2
  progress: ProgressV2
  legacyArchives: {
    ref: Ref
    originalPath: string
    bytes: number
    body: Body
    provenance: 'unknown'
  }[]
  suppression: Suppression
  blobs: Blob[]
  counts: { records: number; blobs: number; bytes: number }
  omissions: {
    kind: 'raw' | 'plan-body' | 'journal-body' | 'derived' | 'config' | 'runtime' | 'progress'
    id: string | null
  }[]
  scope: 'supplied-canonical-set'
  warnings: [
    'sensitive-unencrypted',
    'not-source-enumeration',
    'deletion-freshness-unknown',
    'paused-restore-only',
  ]
}
export interface Payload {
  path: string
  bytes: Uint8Array
}
export interface CanonicalSourceSetV2 {
  snapshot: SnapshotIdentity
  mode: Mode
  config: unknown
  artifacts: Record<SourceRole, { originalPath: string; bytes: Uint8Array }[]>
  omittedArtifacts: { role: 'config' | 'runtime' | 'derived' | 'advisory'; count: number }[]
  suppression: SuppressionV1 | null
}
export type SnapshotCode =
  | 'source_pending'
  | 'malformed_source'
  | 'unsupported_format'
  | 'unsupported_metadata'
  | 'unsupported_artifact'
  | 'limit_exceeded'
  | 'duplicate_identity'
  | 'missing_ref'
  | 'stale_ref'
  | 'scope_mismatch'
  | 'payload_mismatch'
  | 'known_secret_present'
  | 'content_scan_limit'
  | 'suppression_origin_unknown'
  | 'suppression_closure_unsupported'
export interface SnapshotFailure {
  status: 'pending' | 'corrupt' | 'unsupported'
  code: SnapshotCode
  ids: string[]
}
export type ProjectionResult =
  | { status: 'ready'; snapshot: CanonicalSnapshotV2; payloads: Payload[] }
  | SnapshotFailure
export type VerificationResult =
  | {
      status: 'intact-closed-supplied-set'
      authority: 'none'
      sourceEnumeration: 'unproven'
      deletionFreshness: 'unknown'
      coverage: { legacyUnknown: number }
      restore: 'fresh-paused-plan-only'
    }
  | SnapshotFailure
export interface RestoreOptions {
  targetDataWalletId: string
  targetPrivacyGeneration: string
  restoredAt: string
  currentSuppression: SuppressionV1 | null
  acceptHistoricalSnapshot: boolean
}
export type RestoreResult =
  | {
      status: 'planned-paused'
      files: Payload[]
      activation: 'blocked'
      deletionFreshness: 'unknown'
      authority: 'none'
    }
  | SnapshotFailure
export const SNAPSHOT_WARNINGS: CanonicalSnapshotV2['warnings'] = [
  'sensitive-unencrypted',
  'not-source-enumeration',
  'deletion-freshness-unknown',
  'paused-restore-only',
]
const errors = new WeakMap<Error, SnapshotCode>()
export function refuse(code: SnapshotCode = 'malformed_source'): never {
  const error = new Error(code)
  errors.set(error, code)
  throw error
}
export function snapshotFailure(error: unknown): SnapshotFailure {
  const code =
    error instanceof Error ? (errors.get(error) ?? 'malformed_source') : 'malformed_source'
  return {
    status:
      code === 'source_pending'
        ? 'pending'
        : code.startsWith('unsupported') ||
            code.startsWith('suppression') ||
            code === 'known_secret_present' ||
            code === 'content_scan_limit'
          ? 'unsupported'
          : 'corrupt',
    code,
    ids: [],
  }
}
