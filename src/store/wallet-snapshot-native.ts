// Pure adapter data only. Nothing here acquires a lease, enumerates a wallet or publishes bytes.
import { bundleHash, bundleObject, bundleText } from './wallet-bundle.js'
import { classifyWalletInventoryPath } from './wallet-inventory-paths.js'
import {
  normalizeExportRequest,
  normalizeVerifyRequest,
  PORTABILITY_LIMITS,
  parseSourcePrivacy,
} from './wallet-portability.js'
import type { PortabilityCode, PortabilityStage } from './wallet-portability-types.js'
import { encodeCanonicalSnapshotV2, verifyCanonicalSnapshotV2 } from './wallet-snapshot.js'
import { projectCanonicalSnapshotV2 } from './wallet-snapshot-projection.js'
import {
  type CanonicalSourceSetV2,
  SNAPSHOT_LIMITS as L,
  type Mode,
  type Payload,
  type SnapshotIdentity,
  SOURCE_ROLES,
  type SourceRole,
} from './wallet-snapshot-types.js'
import {
  bytes,
  identity,
  integer,
  mode,
  need,
  normalizeSnapshot,
  path,
  sequence,
  strictJson,
} from './wallet-snapshot-validation.js'

// Each source cut reads every canonical byte, including bytes later omitted.
// One staged readback reads the entire output. EOF probes are separately reserved.
const metadataEntries = L.artifacts * 4
export const NATIVE_SNAPSHOT_LIMITS = Object.freeze({
  entries: metadataEntries,
  artifacts: L.artifacts,
  manifestBytes: L.manifestBytes,
  payloadBytes: L.totalBytes,
  configBytes: PORTABILITY_LIMITS.configBytes,
  observations: 2 * (metadataEntries + 1) + L.blobs + 4,
  readBytes: 3 * L.totalBytes + 2 * L.config + L.manifestBytes + 2 * L.artifacts + L.blobs + 3,
  writeBytes: L.totalBytes + L.manifestBytes,
  // Covers bounded ancestry, open/stat/read/EOF/close and directory observations.
  // Reserve one final metadata stat/ownership check per source node, including root.
  steps: (2 * metadataEntries + L.blobs + 4) * (4 * L.depth + 32) + metadataEntries + 1,
})
export const NATIVE_SOURCE_CAPS: Readonly<Record<SourceRole, number>> = Object.freeze({
  'capture-plan': L.plan,
  'capture-marker': L.marker,
  turn: L.output,
  archive: L.output,
  fact: L.record,
  'extraction-journal': L.record,
  'lifecycle-operation': L.operation,
  'lifecycle-state': L.lifecycle,
  policy: L.policy,
  'lineage-registry': L.record,
  'lineage-fence': L.record,
  'extraction-state': L.record,
})
function fields(
  value: unknown,
  required: string[],
  optional: string[] = [],
): Record<string, unknown> {
  need(value && typeof value === 'object' && !Array.isArray(value))
  const keys = Reflect.ownKeys(value)
  need(keys.every((key) => typeof key === 'string' && [...required, ...optional].includes(key)))
  need(required.every((key) => keys.includes(key)))
  return bundleObject(value, keys as string[])
}
export interface NativeSnapshotExportRequest {
  readonly operation: 'export-canonical-snapshot'
  readonly walletDir: string
  readonly destination: Readonly<{ parentDir: string; name: string }>
  readonly mode: Readonly<Mode>
  readonly waitMs: number
}
export interface NativeSnapshotVerifyRequest {
  readonly operation: 'verify-canonical-snapshot'
  readonly bundleDir: string
  readonly waitMs: number
}
export function normalizeNativeSnapshotExport(
  walletDir: unknown,
  options: unknown,
): NativeSnapshotExportRequest {
  const o = fields(options, ['destination', 'mode'], ['waitMs'])
  const m = Object.freeze(mode(o.mode))
  const base = normalizeExportRequest(walletDir, {
    destination: o.destination,
    mode: { kind: 'portable', rawArchive: 'omit' },
    ...(Object.hasOwn(o, 'waitMs') ? { waitMs: o.waitMs } : {}),
  })
  return Object.freeze({ ...base, operation: 'export-canonical-snapshot', mode: m })
}
export function normalizeNativeSnapshotVerify(
  bundleDir: unknown,
  options: unknown = {},
): NativeSnapshotVerifyRequest {
  return Object.freeze({
    ...normalizeVerifyRequest(bundleDir, options),
    operation: 'verify-canonical-snapshot',
  })
}
export interface NativeSourceEntry {
  path: string
  kind: 'file' | 'directory'
}
export interface SelectedNativeEntry extends NativeSourceEntry {
  role: SourceRole | 'container' | 'config' | 'derived' | 'advisory' | 'runtime'
  maxBytes: number
}
function isSourceRole(role: string): role is SourceRole {
  return (SOURCE_ROLES as readonly string[]).includes(role)
}
function controlKind(p: string): 'file' | 'directory' | null {
  if (p === '.wallet-runtime-lease') return 'directory'
  if (
    p === '.wallet-runtime.lock' ||
    /^\.wallet-runtime-lease\/owner\.sqlite(?:-(?:wal|shm|journal))?$/.test(p)
  )
    return 'file'
  return null
}
/** Supplied metadata selection only. The native owner must establish every stat and directory read. */
export function selectNativeSnapshotEntries(value: unknown): SelectedNativeEntry[] {
  const seen = new Set<string>(),
    paths = new Map<string, SelectedNativeEntry>()
  let canonical = 0
  const selected = sequence(value, NATIVE_SNAPSHOT_LIMITS.entries).map((v) => {
    const row = bundleObject(v, ['path', 'kind']),
      p = path(row.path)
    need(row.kind === 'file' || row.kind === 'directory', 'unsupported_artifact')
    const alias = p.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC')
    need(!seen.has(alias), 'duplicate_identity')
    seen.add(alias)
    const classified = classifyWalletInventoryPath(p)
    let role: SelectedNativeEntry['role'],
      maxBytes = 0
    if (isSourceRole(classified.artifact)) {
      need(++canonical <= L.artifacts, 'limit_exceeded')
      role = classified.artifact
      maxBytes = NATIVE_SOURCE_CAPS[role]
    } else if (classified.artifact === 'control') {
      need(controlKind(p) === row.kind, 'unsupported_artifact')
      role = 'runtime'
    } else if (classified.artifact === 'container') role = 'container'
    else if (classified.artifact === 'sensitive-config') {
      role = 'config'
      maxBytes = NATIVE_SNAPSHOT_LIMITS.configBytes
    } else if (['profile', 'project-document', 'derived-sqlite'].includes(classified.artifact))
      role = 'derived'
    else if (classified.artifact === 'advisory-state') role = 'advisory'
    else return need(false, 'unsupported_artifact') as never
    if (role !== 'runtime') need(row.kind === classified.expected, 'unsupported_artifact')
    const entry: SelectedNativeEntry = { path: p, kind: row.kind, role, maxBytes }
    paths.set(p, entry)
    return entry
  })
  for (const row of selected) {
    const parent = row.path.split('/').slice(0, -1).join('/')
    if (parent) need(paths.get(parent)?.kind === 'directory', 'missing_ref')
  }
  return selected.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}
export interface NativeSourceAssembly {
  source: CanonicalSourceSetV2
  sourceHashes: { path: string; sha256: string; bytes: number }[]
}
/** Every required original is copied and budgeted BEFORE the accepted projector can omit it. */
export function assembleNativeSnapshotSource(
  metadata: unknown,
  supplied: unknown,
  snapshot: SnapshotIdentity,
  requestedMode: Mode,
): NativeSourceAssembly {
  const selected = selectNativeSnapshotEntries(metadata)
  const wanted = new Map(
    selected.filter((r) => isSourceRole(r.role) || r.role === 'config').map((r) => [r.path, r]),
  )
  const artifacts = Object.fromEntries(
    SOURCE_ROLES.map((r) => [r, []]),
  ) as unknown as CanonicalSourceSetV2['artifacts']
  const sourceHashes: NativeSourceAssembly['sourceHashes'] = []
  const seen = new Set<string>(),
    budget = { bytes: 0, visits: 0 }
  let config = parseSourcePrivacy(null)
  for (const value of sequence(supplied, L.artifacts + 1)) {
    const row = bundleObject(value, ['path', 'bytes']),
      p = path(row.path),
      entry = wanted.get(p)
    need(entry && !seen.has(p), 'payload_mismatch')
    seen.add(p)
    const body = bytes(row.bytes, entry.maxBytes, entry.role === 'config' ? undefined : budget)
    sourceHashes.push({ path: p, sha256: bundleHash(body), bytes: body.byteLength })
    if (entry.role === 'config') config = parseSourcePrivacy(body)
    else {
      need(isSourceRole(entry.role))
      artifacts[entry.role].push({ originalPath: p, bytes: body })
    }
  }
  need(seen.size === wanted.size, 'missing_ref')
  const omittedArtifacts: CanonicalSourceSetV2['omittedArtifacts'] = []
  for (const role of ['config', 'runtime', 'derived', 'advisory'] as const) {
    const count = selected.filter((r) => r.role === role).length
    if (count) omittedArtifacts.push({ role, count })
  }
  const snap = identity(snapshot)
  need(snap.sourceWalletId === null, 'unsupported_artifact') // imported history needs its own reader
  return {
    source: {
      snapshot: snap,
      mode: mode(requestedMode),
      config,
      artifacts,
      omittedArtifacts,
      suppression: null,
    },
    sourceHashes: sourceHashes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  }
}
export function projectNativeSnapshotSource(assembly: NativeSourceAssembly) {
  return projectCanonicalSnapshotV2(assembly.source)
}
/** Manifest syntax/bounds first; this does NOT prove payload closure. */
export function nativeSnapshotDiskLayout(value: unknown): {
  manifest: Uint8Array
  payloads: { path: string; bytes: number }[]
} {
  const manifest = bytes(value, L.manifestBytes)
  const snapshot = normalizeSnapshot(strictJson(bundleText(manifest)))
  need(bundleText(encodeCanonicalSnapshotV2(snapshot)) === bundleText(manifest), 'payload_mismatch')
  const seen = new Set<string>()
  let total = 0
  for (const blob of snapshot.blobs) {
    need(!seen.has(blob.sha256), 'duplicate_identity')
    seen.add(blob.sha256)
    total += blob.bytes
    need(total <= L.totalBytes, 'limit_exceeded')
  }
  need(snapshot.counts.blobs === seen.size && snapshot.counts.bytes === total, 'payload_mismatch')
  return {
    manifest,
    payloads: snapshot.blobs.map((b) => ({ path: 'blobs/' + b.sha256 + '.bin', bytes: b.bytes })),
  }
}
export function verifyNativeSnapshotFiles(manifest: Uint8Array, payloads: Payload[]) {
  return verifyCanonicalSnapshotV2(manifest, payloads)
}
export interface NativeSnapshotReceipt {
  operation: 'export-canonical-snapshot' | 'verify-canonical-snapshot'
  operationId: string | null
  outcome: 'exported' | 'verified' | 'blocked' | 'pending'
  stage: PortabilityStage
  code:
    | PortabilityCode
    | 'canonical-snapshot-exported'
    | 'supplied-set-intact'
    | 'unsupported-source'
  sourceEnumeration: 'held-two-cut' | 'unproven' | 'not-applicable'
  publication: 'none' | 'staging-only' | 'rename-unconfirmed' | 'verified-visible'
  durability: 'not-applicable' | 'unconfirmed' | 'directory-sync-confirmed'
  release: 'not-applicable' | 'not-attempted' | 'complete' | 'unconfirmed'
  resources: 'closed' | 'pending' | 'unconfirmed'
  remainder: 'none' | 'private-envelope-retained' | 'unknown'
  files: number
}
function choice(value: unknown, choices: readonly string[]): void {
  need(typeof value === 'string' && choices.includes(value))
}
/** Inert normalized observation. It is never accepted as a runtime capability. */
export function nativeSnapshotReceipt(value: unknown) {
  const r = bundleObject(value, [
    'operation',
    'operationId',
    'outcome',
    'stage',
    'code',
    'sourceEnumeration',
    'publication',
    'durability',
    'release',
    'resources',
    'remainder',
    'files',
  ])
  choice(r.operation, ['export-canonical-snapshot', 'verify-canonical-snapshot'])
  need(
    r.operationId === null ||
      (typeof r.operationId === 'string' && /^op_[a-f0-9]{32}$/.test(r.operationId)),
  )
  choice(r.outcome, ['exported', 'verified', 'blocked', 'pending'])
  choice(r.stage, [
    'validation',
    'acquiring',
    'sealing',
    'destination-create',
    'finalizing',
    'release-unconfirmed',
    'source-snapshot',
    'projection',
    'write',
    'verify',
    'publication',
    'releasing',
    'closed',
    'blocked-held',
  ])
  choice(r.code, [
    'canonical-snapshot-exported',
    'supplied-set-intact',
    'invalid-input',
    'unsupported-source',
    'context-denied',
    'capacity',
    'owner-unavailable',
    'root-retained',
    'unsupported-runtime-lease',
    'unsupported-source-layout',
    'unsupported-config-extension',
    'unsupported-projection',
    'invalid-source',
    'destination-unsafe',
    'destination-changed',
    'observation-expired-before-action',
    'source-changed',
    'destination-exists',
    'invalid-bundle',
    'limit-exceeded',
    'io-unconfirmed',
    'lifetime-unconfirmed',
    'release-unconfirmed',
    'wait-expired',
  ])
  choice(r.sourceEnumeration, ['held-two-cut', 'unproven', 'not-applicable'])
  choice(r.publication, ['none', 'staging-only', 'rename-unconfirmed', 'verified-visible'])
  choice(r.durability, ['not-applicable', 'unconfirmed', 'directory-sync-confirmed'])
  choice(r.release, ['not-applicable', 'not-attempted', 'complete', 'unconfirmed'])
  choice(r.resources, ['closed', 'pending', 'unconfirmed'])
  choice(r.remainder, ['none', 'private-envelope-retained', 'unknown'])
  integer(r.files, L.blobs + 1)
  if (r.operation === 'verify-canonical-snapshot') {
    need(
      r.sourceEnumeration === 'not-applicable' &&
        r.publication === 'none' &&
        r.durability === 'not-applicable' &&
        r.release === 'not-applicable' &&
        r.remainder === 'none',
    )
    need(r.outcome !== 'exported')
  } else {
    need(
      r.sourceEnumeration !== 'not-applicable' &&
        r.release !== 'not-applicable' &&
        r.outcome !== 'verified',
    )
  }
  if (r.outcome === 'exported' || r.outcome === 'verified') {
    need(
      r.operationId !== null &&
        r.stage === 'closed' &&
        r.resources === 'closed' &&
        r.remainder === 'none' &&
        (r.files as number) >= 1,
    )
    if (r.outcome === 'exported')
      need(
        r.code === 'canonical-snapshot-exported' &&
          r.sourceEnumeration === 'held-two-cut' &&
          r.publication === 'verified-visible' &&
          r.durability === 'directory-sync-confirmed' &&
          r.release === 'complete',
      )
    else need(r.code === 'supplied-set-intact')
  } else need(r.code !== 'canonical-snapshot-exported' && r.code !== 'supplied-set-intact')
  return Object.freeze({
    ...(r as unknown as NativeSnapshotReceipt),
    authority: 'none' as const,
    completeWallet: false as const,
    restore: 'fresh-paused-plan-only' as const,
    deletionFreshness: 'unknown' as const,
  })
}

export type NativeSnapshotObservation = ReturnType<typeof nativeSnapshotReceipt>
