// Supplied bytes only: no owner, I/O, clock, replay or live-record eligibility.
import { bundleHash, bundleObject, bundleText } from './wallet-bundle.js'
import type {
  ImportCatalogV1,
  ImportedBatchResultV1,
  ImportedReservationResultV1,
  ImportedSourceResultV1,
  ImportInspectionResult,
  ImportOriginV1,
} from './wallet-import-types.js'
import { readCanonicalSnapshotV2 } from './wallet-snapshot.js'
import {
  type CanonicalSnapshotV2,
  SNAPSHOT_LIMITS as L,
  type Payload,
  snapshotFailure,
} from './wallet-snapshot-types.js'
import {
  bytes,
  clean,
  hash,
  id,
  iso,
  need,
  path,
  sequence,
  strictJson,
  text,
} from './wallet-snapshot-validation.js'

/** Inert formatter only; callers needing evidence must use a validating inspector. */
export function projectImportOriginV1(
  s: CanonicalSnapshotV2,
  manifestHash: string,
  targetDataWalletId: string,
): ImportOriginV1 {
  const root = '.portability/imports/' + s.snapshot.id + '/'
  return {
    schemaVersion: 1,
    snapshotId: s.snapshot.id,
    manifestHash,
    originKey: s.snapshot.originKey,
    sourceWalletId: s.snapshot.sourceWalletId,
    targetDataWalletId,
    recordBindings: s.records.map((r) => ({
      originKey: r.ref.originKey,
      kind: r.ref.kind,
      id: r.ref.id,
      revision: r.ref.revision,
      path: r.slot === 'current' ? r.originalPath : root + 'blobs/' + r.body.sha256 + '.bin',
    })),
    captureBindings: s.captures.map((c) => ({
      originKey: c.originKey,
      eventId: c.eventId,
      requestDigest: c.requestDigest,
      originalPlanHash: c.originalPlan.sha256,
      projectionHash: bundleHash(Buffer.from(JSON.stringify(c))),
    })),
    batchBindings: s.batches.map((b) => ({
      originKey: b.originKey,
      id: b.id,
      originalJournalHash: b.originalJournal.sha256,
      projectionHash: bundleHash(Buffer.from(JSON.stringify(b))),
    })),
    deletionFreshness: 'unknown',
    processing: 'held-import-history',
  }
}
function unique(keys: string[]): void {
  need(new Set(keys).size === keys.length, 'duplicate_identity')
}
function origin(value: unknown): string {
  const v = text(value, 80)
  need(/^(snapshot:s_|wallet:w_)[a-f0-9]{32}$/.test(v))
  return v
}
function event(value: unknown): string {
  const v = text(value, 80)
  need(/^event_(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(v))
  return v
}
function inspect(input: unknown): { catalog: ImportCatalogV1; snapshot: CanonicalSnapshotV2 } {
  const v = bundleObject(input, ['targetDataWalletId', 'snapshotId', 'files'])
  const targetDataWalletId = text(v.targetDataWalletId, 34),
    snapshotId = text(v.snapshotId, 34)
  need(/^w_[a-f0-9]{32}$/.test(targetDataWalletId) && /^s_[a-f0-9]{32}$/.test(snapshotId))
  const root = '.portability/imports/' + snapshotId + '/',
    identityPath = '.portability/identity.json'
  const owned = new Map<string, Uint8Array>(),
    folded = new Set<string>()
  const payloads: Payload[] = [],
    blobBudget = { bytes: 0, visits: 0 }
  let total = 0
  for (const item of sequence(v.files, L.blobs + 3)) {
    const row = bundleObject(item, ['path', 'bytes']),
      p = path(row.path)
    const fold = p.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC')
    need(p.normalize('NFC') === p && !folded.has(fold), 'duplicate_identity')
    folded.add(fold)
    const isBlob = p.startsWith(root) && /^blobs[/][a-f0-9]{64}[.]bin$/.test(p.slice(root.length))
    need(
      isBlob || p === identityPath || p === root + 'origin.json' || p === root + 'snapshot.json',
      'unsupported_artifact',
    )
    const b = bytes(
      row.bytes,
      p === identityPath ? 4096 : isBlob ? L.plan : L.manifestBytes,
      isBlob ? blobBudget : undefined,
    )
    total += b.byteLength
    need(total <= L.totalBytes + 2 * L.manifestBytes + 4096, 'limit_exceeded')
    owned.set(p, b)
    if (isBlob) payloads.push({ path: p.slice(root.length), bytes: b })
  }
  const required = (p: string): Uint8Array => {
    const b = owned.get(p)
    need(b, 'missing_ref')
    return b
  }
  const identity = bundleObject(clean(strictJson(bundleText(required(identityPath))), 4096), [
    'schemaVersion',
    'dataWalletId',
    'createdAt',
  ])
  need(
    identity.schemaVersion === 1 && identity.dataWalletId === targetDataWalletId,
    'scope_mismatch',
  )
  const at = iso(identity.createdAt)
  const verified = readCanonicalSnapshotV2(required(root + 'snapshot.json'), payloads),
    s = verified.snapshot
  need(s.snapshot.id === snapshotId, 'scope_mismatch')
  need(
    !s.origins.some((o) => o.sourceWalletId === targetDataWalletId) &&
      Date.parse(at) >= Date.parse(s.snapshot.at),
    'stale_ref',
  )
  const expected = projectImportOriginV1(s, bundleHash(verified.manifest), targetDataWalletId)
  // Compare the bounded wire first: hostile nesting cannot make the JSON visitor recurse.
  const rawOrigin = bundleText(required(root + 'origin.json'))
  need(rawOrigin === JSON.stringify(expected), 'payload_mismatch')
  strictJson(rawOrigin)
  // An unchanged version can occupy both roles; the slot comes only from verified records.
  unique(
    s.records.map(({ slot, ref: r }) =>
      JSON.stringify([slot, r.originKey, r.kind, r.id, r.revision]),
    ),
  )
  unique(expected.captureBindings.map((c) => JSON.stringify([c.originKey, c.eventId])))
  unique(expected.batchBindings.map((b) => JSON.stringify([b.originKey, b.id])))
  // This catalog is not a way around the fresh planner's suppression refusals.
  if (s.suppression.state === 'carried') {
    const ledger = s.suppression.ledger
    need(
      s.origins.some((o) => o.key === ledger.originKey),
      'suppression_origin_unknown',
    )
    need(s.suppression.ledger.entries.length === 0, 'suppression_closure_unsupported')
  }
  const rows = [...owned]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, b]) => ({ path, bytes: b.byteLength, sha256: bundleHash(b) }))
  const importCatalogRevision =
    'icv1_' +
    bundleHash(
      Buffer.from(
        JSON.stringify({ schemaVersion: 1, targetDataWalletId, snapshotId, files: rows }),
      ),
    )
  return {
    snapshot: s,
    catalog: {
      targetDataWalletId,
      snapshotId,
      importCatalogRevision,
      origins: s.origins,
      recordBindings: expected.recordBindings.map((r, i) => ({ ...r, slot: s.records[i].slot })),
      captureBindings: expected.captureBindings,
      batchBindings: expected.batchBindings,
      omissions: s.omissions,
      suppression: s.suppression,
      authority: 'none',
      review: 'required',
      processing: 'held-import-history',
      deletionFreshness: 'unknown',
    },
  }
}
export function inspectImportedSnapshotV1(input: unknown): ImportInspectionResult {
  try {
    return {
      status: 'validated-import-set',
      catalog: inspect(input).catalog,
      authority: 'none',
      sourceEnumeration: 'unproven',
      review: 'required',
      processing: 'held-import-history',
      deletionFreshness: 'unknown',
    }
  } catch (error) {
    return snapshotFailure(error)
  }
}
export function readImportedSourceEvidenceV1(
  input: unknown,
  selector: unknown,
): ImportedSourceResultV1 {
  try {
    const q = bundleObject(selector, ['originKey', 'eventId', 'turn']),
      o = origin(q.originKey),
      e = event(q.eventId)
    const t = bundleObject(q.turn, ['id', 'path', 'bytes']),
      turnId = id(t.id),
      turnPath = path(t.path, 'turns'),
      body = bytes(t.bytes, L.output)
    const { catalog, snapshot: s } = inspect(input)
    const capture = s.captures.find((c) => c.originKey === o && c.eventId === e)
    if (!capture) return { kind: 'unavailable' }
    const output = capture.outputs.find(
      (t) => t.kind === 'turn' && t.id === turnId && t.path === turnPath,
    )
    need(output && output.body.state === 'included', 'missing_ref')
    need(output.bytes === body.byteLength && output.sha256 === bundleHash(body), 'payload_mismatch')
    const retainedTurns = capture.outputs
      .filter((t) => t.kind === 'turn' && t.body.state === 'included')
      .map((t) => ({ originKey: o, kind: 'turn' as const, id: t.id, revision: t.sha256 }))
    return {
      kind: 'imported',
      capture,
      retainedTurns,
      raw: capture.outputs.some((t) => t.kind === 'archive' && t.body.state === 'included')
        ? 'present'
        : 'omitted',
      catalogRevision: catalog.importCatalogRevision,
      authority: 'none',
      review: 'required',
      processing: 'held-import-history',
    }
  } catch (error) {
    return snapshotFailure(error)
  }
}
export function readImportedBatchEvidenceV1(
  input: unknown,
  selector: unknown,
): ImportedBatchResultV1 {
  try {
    const q = bundleObject(selector, ['originKey', 'batchId']),
      o = origin(q.originKey),
      batchId = id(q.batchId)
    const { catalog, snapshot } = inspect(input),
      batch = snapshot.batches.find((b) => b.originKey === o && b.id === batchId)
    return batch
      ? {
          kind: 'imported-batch',
          batch,
          catalogRevision: catalog.importCatalogRevision,
          authority: 'none',
          review: 'required',
          processing: 'held-import-history',
        }
      : { kind: 'unavailable' }
  } catch (error) {
    return snapshotFailure(error)
  }
}
export function classifyImportedCaptureReservationV1(
  input: unknown,
  selector: unknown,
): ImportedReservationResultV1 {
  try {
    const q = bundleObject(selector, ['eventId', 'requestDigest']),
      e = event(q.eventId),
      digest = hash(text(q.requestDigest, 64))
    const { catalog, snapshot } = inspect(input),
      matches = snapshot.captures.filter((c) => c.eventId === e)
    if (!matches.length) return { status: 'unreserved', authority: 'none' }
    if (matches.length !== 1 || matches[0].requestDigest !== digest)
      return { status: 'conflict', code: 'capture_identity_conflict', authority: 'none' }
    return {
      status: 'imported-history',
      write: 'none',
      schedule: 'none',
      catalogRevision: catalog.importCatalogRevision,
      authority: 'none',
    }
  } catch (error) {
    return snapshotFailure(error)
  }
}
