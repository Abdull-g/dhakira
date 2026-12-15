// Pure imported history DTOs. None of these values grants runtime admission.
import type {
  CanonicalSnapshotV2,
  CaptureProjectionV2,
  CompletedBatchV2,
  Payload,
  RecordV2,
  Ref,
  SnapshotFailure,
} from './wallet-snapshot-types.js'
export interface ImportSetInputV1 {
  targetDataWalletId: string
  snapshotId: string
  files: readonly Payload[]
}
export interface ImportOriginV1 {
  schemaVersion: 1
  snapshotId: string
  manifestHash: string
  originKey: string
  sourceWalletId: string | null
  targetDataWalletId: string
  recordBindings: (Ref & { path: string | null })[]
  captureBindings: {
    originKey: string
    eventId: string
    requestDigest: string
    originalPlanHash: string
    projectionHash: string
  }[]
  batchBindings: {
    originKey: string
    id: string
    originalJournalHash: string
    projectionHash: string
  }[]
  deletionFreshness: 'unknown'
  processing: 'held-import-history'
}
export interface ImportCatalogV1 {
  targetDataWalletId: string
  snapshotId: string
  importCatalogRevision: string
  origins: CanonicalSnapshotV2['origins']
  recordBindings: (ImportOriginV1['recordBindings'][number] & { slot: RecordV2['slot'] })[]
  captureBindings: ImportOriginV1['captureBindings']
  batchBindings: ImportOriginV1['batchBindings']
  omissions: CanonicalSnapshotV2['omissions']
  suppression: CanonicalSnapshotV2['suppression']
  authority: 'none'
  review: 'required'
  processing: 'held-import-history'
  deletionFreshness: 'unknown'
}
export type ImportInspectionResult =
  | {
      status: 'validated-import-set'
      catalog: ImportCatalogV1
      authority: 'none'
      sourceEnumeration: 'unproven'
      review: 'required'
      processing: 'held-import-history'
      deletionFreshness: 'unknown'
    }
  | SnapshotFailure
export interface ImportedSourceSelectorV1 {
  originKey: string
  eventId: string
  turn: { id: string; path: string; bytes: Uint8Array }
}
export interface ImportedBatchSelectorV1 {
  originKey: string
  batchId: string
}
export interface ImportedReservationSelectorV1 {
  eventId: string
  requestDigest: string
}
export type ImportedSourceResultV1 =
  | {
      kind: 'imported'
      capture: CaptureProjectionV2
      retainedTurns: Ref[]
      raw: 'omitted' | 'present'
      catalogRevision: string
      authority: 'none'
      review: 'required'
      processing: 'held-import-history'
    }
  | { kind: 'unavailable' }
  | SnapshotFailure
export type ImportedBatchResultV1 =
  | {
      kind: 'imported-batch'
      batch: CompletedBatchV2
      catalogRevision: string
      authority: 'none'
      review: 'required'
      processing: 'held-import-history'
    }
  | { kind: 'unavailable' }
  | SnapshotFailure
export type ImportedReservationResultV1 =
  | { status: 'unreserved'; authority: 'none' }
  | {
      status: 'imported-history'
      write: 'none'
      schedule: 'none'
      catalogRevision: string
      authority: 'none'
    }
  | { status: 'conflict'; code: 'capture_identity_conflict'; authority: 'none' }
  | SnapshotFailure
