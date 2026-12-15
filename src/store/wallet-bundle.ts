// Pure bytes/data core. NO filesystem, network, runtime owner, clock, model or logging.
import { createHash } from 'node:crypto'
import { data } from './owner-privacy-validation.js'
import {
  BUNDLE_OMISSIONS,
  BUNDLE_WARNINGS,
  type BundleBuildInput,
  type BundleCode,
  type BundleEntry,
  BundleError,
  type BundleIntegrity,
  type BundleManifest,
  type BundleMode,
  type BundlePayload,
  type BundleRef,
  type BundleRole,
  type BundleSnapshot,
  BUNDLE_LIMITS as L,
} from './wallet-bundle-types.js'

function fail(code: BundleCode = 'invalid_data'): never {
  throw new BundleError(code)
}
/** Data descriptors only; never invoke a property accessor/toJSON. Not a JS sandbox. */
export function bundleObject(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail()
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) fail()
  const keys = Reflect.ownKeys(value)
  if (
    keys.length !== fields.length ||
    keys.some((k) => typeof k !== 'string' || !fields.includes(k))
  )
    fail()
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const out: Record<string, unknown> = Object.create(null)
  for (const key of fields) {
    const d = descriptors[key]
    if (!d || !d.enumerable || !('value' in d)) fail()
    out[key] = d.value
  }
  return out
}
function sequence(value: unknown, max: number): unknown[] {
  if (
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    value.length > max
  )
    fail('limit_exceeded')
  const d = Object.getOwnPropertyDescriptors(value)
  if (Reflect.ownKeys(value).length !== value.length + 1) fail()
  const out: unknown[] = []
  for (let i = 0; i < value.length; i++) {
    const p = d[String(i)]
    if (!p || !p.enumerable || !('value' in p)) fail()
    out.push(p.value)
  }
  return out
}
// Capture intrinsic accessors: own byte-view properties are untrusted and never read.
const byteViewPrototype = Object.getPrototypeOf(Uint8Array.prototype)
const byteViewValues = byteViewPrototype.values as (this: Uint8Array) => IterableIterator<number>
const byteViewBuffer = Object.getOwnPropertyDescriptor(byteViewPrototype, 'buffer')?.get as (
  this: Uint8Array,
) => ArrayBufferLike
const byteViewLength = Object.getOwnPropertyDescriptor(byteViewPrototype, 'byteLength')?.get as (
  this: Uint8Array,
) => number
const byteViewOffset = Object.getOwnPropertyDescriptor(byteViewPrototype, 'byteOffset')?.get as (
  this: Uint8Array,
) => number
const arrayBufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')
  ?.get as (this: ArrayBufferLike) => number

export function bundleBytes(value: unknown, max = L.fileBytes): Uint8Array {
  if (
    !(value instanceof Uint8Array) ||
    (Object.getPrototypeOf(value) !== Uint8Array.prototype &&
      Object.getPrototypeOf(value) !== Buffer.prototype)
  )
    fail()
  let backing: ArrayBufferLike
  let length: number
  let offset: number
  try {
    backing = byteViewBuffer.call(value)
    // This intrinsic brand check rejects SharedArrayBuffer even with a forged prototype.
    arrayBufferLength.call(backing)
    length = byteViewLength.call(value)
    offset = byteViewOffset.call(value)
  } catch {
    return fail()
  }
  if (length > max) fail('limit_exceeded')
  try {
    // Validate the original view, including out-of-bounds resizable storage, without
    // consulting its iterator property or iterating. Intrinsic length alone can be zero.
    byteViewValues.call(value)
    // Fresh view construction rejects detached backing; typed-array copying reads internal
    // slots, not caller accessors, constructor/species or Symbol.iterator. No alias escapes.
    return new Uint8Array(new Uint8Array(backing, offset, length))
  } catch {
    return fail()
  }
}
export function bundleText(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return fail()
  }
}
export function bundleHash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}
function safeData(value: unknown, max = L.manifestBytes): unknown {
  try {
    return data(value, max)
  } catch {
    return fail()
  }
}
function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}(?![\s\S])/.test(value)) fail()
  return value
}
function hash(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}(?![\s\S])/.test(value)) fail()
  return value
}
function privacyRev(value: unknown): string {
  if (typeof value !== 'string' || !/^prv_[a-f0-9]{64}(?![\s\S])/.test(value)) fail()
  return value
}
function role(value: unknown): BundleRole {
  if (value !== 'fact' && value !== 'privacy') fail('unsupported_format')
  return value
}
function ref(value: unknown): BundleRef {
  const r = bundleObject(value, ['role', 'id', 'revision'])
  const kind = role(r.role)
  return {
    role: kind,
    id: id(r.id),
    revision: kind === 'fact' ? hash(r.revision) : privacyRev(r.revision),
  }
}
function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
function refKey(r: BundleRef): string {
  return JSON.stringify([r.role, r.id, r.revision])
}
function references(value: unknown): BundleRef[] {
  const out = sequence(value, L.refsPerFile)
    .map(ref)
    .sort((a, b) => compare(refKey(a), refKey(b)))
  if (new Set(out.map(refKey)).size !== out.length) fail('duplicate_identity')
  return out
}
function path(value: unknown, r: BundleRef): string {
  const expected = r.role === 'fact' ? 'data/facts/' + r.id + '.md' : 'data/privacy/owner.json'
  if (value !== expected || (r.role === 'privacy' && r.id !== 'owner-privacy')) fail('invalid_path')
  return expected
}
function count(value: unknown, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max)
    fail('limit_exceeded')
  return value
}
export function bundleSnapshot(value: unknown): BundleSnapshot {
  const v = bundleObject(safeData(value), ['id', 'at', 'walletId'])
  if (
    typeof v.at !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v.at) ||
    !Number.isFinite(Date.parse(v.at)) ||
    new Date(v.at).toISOString() !== v.at
  )
    fail()
  return { id: id(v.id), at: v.at, walletId: id(v.walletId) }
}
export function bundleMode(value: unknown): BundleMode {
  const d = safeData(value)
  if (!d || typeof d !== 'object' || Array.isArray(d)) fail()
  const v = d as Record<string, unknown>
  if (v.kind === 'portable') {
    bundleObject(v, ['kind', 'rawArchive'])
    if (v.rawArchive !== 'omit') fail('unsupported_format')
    return { kind: 'portable', rawArchive: 'omit' }
  }
  if (v.kind !== 'private-backup') fail('unsupported_format')
  bundleObject(v, ['kind', 'rawArchive', 'acknowledgment'])
  if (v.acknowledgment !== 'sensitive-unencrypted') fail('sensitive_ack_required')
  if (v.rawArchive !== 'omit') fail('unsupported_format')
  return { kind: 'private-backup', rawArchive: 'omit', acknowledgment: 'sensitive-unencrypted' }
}
function entry(value: unknown): BundleEntry {
  const v = bundleObject(value, [
    'path',
    'role',
    'id',
    'revision',
    'bytes',
    'sha256',
    'requiredRefs',
  ])
  const r = ref({ role: v.role, id: v.id, revision: v.revision })
  const sha256 = hash(v.sha256)
  if (r.role === 'fact' && r.revision !== sha256) fail('payload_mismatch')
  return {
    path: path(v.path, r),
    ...r,
    bytes: count(v.bytes, L.fileBytes),
    sha256,
    requiredRefs: references(v.requiredRefs),
  }
}
function fixedStrings(value: unknown, expected: readonly string[]): string[] {
  if (JSON.stringify(value) !== JSON.stringify(expected)) fail('unsupported_format')
  return [...expected]
}
function validateManifest(value: unknown): BundleManifest {
  const v = bundleObject(safeData(value), [
    'formatVersion',
    'minimumReaderVersion',
    'canonicalSchemas',
    'snapshot',
    'mode',
    'privacyRevision',
    'scope',
    'suppression',
    'entries',
    'counts',
    'omissions',
    'warnings',
  ])
  if (v.formatVersion !== 1 || v.minimumReaderVersion !== 1 || v.scope !== 'provided-subset-only')
    fail('unsupported_format')
  const schemas = bundleObject(v.canonicalSchemas, ['fact', 'privacy'])
  if (schemas.fact !== 1 || schemas.privacy !== 1) fail('unsupported_format')
  const suppression = bundleObject(v.suppression, ['state', 'freshness'])
  if (suppression.state !== 'not-carried' || suppression.freshness !== 'unknown')
    fail('unsupported_format')
  const entries = sequence(v.entries, L.files)
    .map(entry)
    .sort((a, b) => compare(a.path, b.path))
  if (entries.length === 0) fail()
  const ids = new Map<string, BundleEntry>()
  const paths = new Set<string>()
  let bytes = 0
  let refs = 0
  for (const e of entries) {
    if (ids.has(e.id) || paths.has(e.path.toLowerCase())) fail('duplicate_identity')
    ids.set(e.id, e)
    paths.add(e.path.toLowerCase())
    bytes += e.bytes
    refs += e.requiredRefs.length
    if (bytes > L.totalBytes || refs > L.totalRefs) fail('limit_exceeded')
  }
  for (const e of entries)
    for (const r of e.requiredRefs) {
      const target = ids.get(r.id)
      if (r.id === e.id || !target || target.role !== r.role || target.revision !== r.revision)
        fail('missing_or_mismatched_ref')
    }
  const privacyRevision = v.privacyRevision === null ? null : privacyRev(v.privacyRevision)
  const privacyEntry = entries.find((e) => e.role === 'privacy')
  if ((privacyEntry?.revision ?? null) !== privacyRevision) fail('missing_or_mismatched_ref')
  const counts = bundleObject(v.counts, ['files', 'bytes'])
  if (
    count(counts.files, L.files) !== entries.length ||
    count(counts.bytes, L.totalBytes) !== bytes
  )
    fail('payload_mismatch')
  return {
    formatVersion: 1,
    minimumReaderVersion: 1,
    canonicalSchemas: { fact: 1, privacy: 1 },
    snapshot: bundleSnapshot(v.snapshot),
    mode: bundleMode(v.mode),
    privacyRevision,
    scope: 'provided-subset-only',
    suppression: { state: 'not-carried', freshness: 'unknown' },
    entries,
    counts: { files: entries.length, bytes },
    omissions: fixedStrings(v.omissions, BUNDLE_OMISSIONS),
    warnings: fixedStrings(v.warnings, BUNDLE_WARNINGS),
  }
}
function canonicalBytes(manifest: BundleManifest): Uint8Array {
  const bytes = new Uint8Array(Buffer.from(JSON.stringify(manifest), 'utf8'))
  if (bytes.byteLength > L.manifestBytes) fail('limit_exceeded')
  return bytes
}
export function buildBundleManifest(input: BundleBuildInput): BundleManifest {
  const v = bundleObject(input, ['mode', 'snapshot', 'privacyRevision', 'payloads'])
  let total = 0
  const entries = sequence(v.payloads, L.files).map((value) => {
    const f = bundleObject(value, ['path', 'role', 'id', 'revision', 'bytes', 'requiredRefs'])
    const bytes = bundleBytes(f.bytes)
    total += bytes.byteLength
    if (total > L.totalBytes) fail('limit_exceeded')
    return {
      path: f.path,
      role: f.role,
      id: f.id,
      revision: f.revision,
      bytes: bytes.byteLength,
      sha256: bundleHash(bytes),
      requiredRefs: f.requiredRefs,
    }
  })
  const manifest = validateManifest({
    formatVersion: 1,
    minimumReaderVersion: 1,
    canonicalSchemas: { fact: 1, privacy: 1 },
    snapshot: v.snapshot,
    mode: v.mode,
    privacyRevision: v.privacyRevision,
    scope: 'provided-subset-only',
    suppression: { state: 'not-carried', freshness: 'unknown' },
    entries,
    counts: { files: entries.length, bytes: total },
    omissions: [...BUNDLE_OMISSIONS],
    warnings: [...BUNDLE_WARNINGS],
  })
  canonicalBytes(manifest)
  return manifest
}
export function encodeBundleManifest(manifest: unknown): Uint8Array {
  return canonicalBytes(validateManifest(manifest))
}
export function parseBundleManifest(bytes: Uint8Array): BundleManifest {
  const raw = bundleText(bundleBytes(bytes, L.manifestBytes))
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return fail()
  }
  const manifest = validateManifest(value)
  // Canonical-only wire format rejects duplicate keys, alternate order and hidden whitespace.
  if (bundleText(canonicalBytes(manifest)) !== raw) fail('noncanonical_manifest')
  return manifest
}
export function verifyBundlePayloads(
  manifestBytes: Uint8Array,
  payloads: BundlePayload[],
): BundleIntegrity {
  const manifest = parseBundleManifest(manifestBytes)
  const supplied = sequence(payloads, L.files)
  if (supplied.length !== manifest.entries.length) fail('payload_mismatch')
  const wanted = new Map(manifest.entries.map((e) => [e.path, e]))
  const seen = new Set<string>()
  let total = 0
  for (const value of supplied) {
    const p = bundleObject(value, ['path', 'bytes'])
    if (typeof p.path !== 'string' || seen.has(p.path)) fail('duplicate_identity')
    const e = wanted.get(p.path)
    if (!e) fail('payload_mismatch')
    seen.add(p.path)
    const bytes = bundleBytes(p.bytes)
    total += bytes.byteLength
    if (total > L.totalBytes) fail('limit_exceeded')
    if (bytes.byteLength !== e.bytes || bundleHash(bytes) !== e.sha256) fail('payload_mismatch')
  }
  return {
    status: 'intact-provided-set',
    authority: 'none',
    completeWallet: false,
    semanticComplete: false,
    deletionFreshness: 'unknown',
    restoreEligible: false,
    files: manifest.counts.files,
    bytes: total,
  }
}
