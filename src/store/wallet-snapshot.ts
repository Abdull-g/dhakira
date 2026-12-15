import { bundleHash, bundleObject, bundleText } from './wallet-bundle.js'
import { validateClosure } from './wallet-snapshot-closure.js'
import {
  type CanonicalSnapshotV2,
  SNAPSHOT_LIMITS as L,
  type Payload,
  snapshotFailure,
  type VerificationResult,
} from './wallet-snapshot-types.js'
import {
  type Budget,
  bytes,
  need,
  normalizeSnapshot,
  scanOutgoing,
  sequence,
  strictJson,
} from './wallet-snapshot-validation.js'
/** Encodes validated transport fields in fixed order; closure needs payloads at verification. */
export function encodeCanonicalSnapshotV2(dto: CanonicalSnapshotV2): Uint8Array {
  const normalized = normalizeSnapshot(dto)
  const encoded = Buffer.from(JSON.stringify(normalized))
  return bytes(encoded, L.manifestBytes)
}
/** Internal owned copy, not a transferable Verified brand. Every public verify/plan calls this. */
export function readCanonicalSnapshotV2(
  manifestBytes: Uint8Array,
  payloads: Payload[],
): {
  snapshot: CanonicalSnapshotV2
  payloads: Map<string, Uint8Array>
  coverage: { legacyUnknown: number }
  manifest: Uint8Array
} {
  const manifest = bytes(manifestBytes, L.manifestBytes)
  const raw = bundleText(manifest)
  const snapshot = normalizeSnapshot(strictJson(raw))
  need(bundleText(encodeCanonicalSnapshotV2(snapshot)) === raw, 'payload_mismatch')
  const wanted = new Map(snapshot.blobs.map((b) => [b.sha256, b]))
  need(wanted.size === snapshot.blobs.length, 'duplicate_identity')
  const supplied = new Map<string, Uint8Array>()
  const budget: Budget = { bytes: 0, visits: 0 }
  for (const v of sequence(payloads, L.blobs)) {
    const p = bundleObject(v, ['path', 'bytes'])
    need(typeof p.path === 'string')
    const sha = /^blobs\/([a-f0-9]{64})\.bin$/.exec(p.path)?.[1]
    need(sha && wanted.has(sha), 'payload_mismatch')
    need(!supplied.has(sha), 'duplicate_identity')
    const b = bytes(p.bytes, Math.min(L.plan, (wanted.get(sha) as { bytes: number }).bytes), budget)
    need(b.byteLength === wanted.get(sha)?.bytes && bundleHash(b) === sha, 'payload_mismatch')
    supplied.set(sha, b)
  }
  need(supplied.size === wanted.size, 'payload_mismatch')
  const coverage = validateClosure(snapshot, supplied)
  scanOutgoing(snapshot, [...supplied.values()])
  return { snapshot, payloads: supplied, coverage, manifest }
}
export function verifyCanonicalSnapshotV2(
  manifestBytes: Uint8Array,
  payloads: Payload[],
): VerificationResult {
  try {
    const { coverage } = readCanonicalSnapshotV2(manifestBytes, payloads)
    return {
      status: 'intact-closed-supplied-set',
      authority: 'none',
      sourceEnumeration: 'unproven',
      deletionFreshness: 'unknown',
      coverage,
      restore: 'fresh-paused-plan-only',
    }
  } catch (error) {
    return snapshotFailure(error)
  }
}
