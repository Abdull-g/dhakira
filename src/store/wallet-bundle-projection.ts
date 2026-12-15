// Source-only candidate. No I/O, logging, owner acquisition, model or live policy authority.
import { createHash } from 'node:crypto'
import { parse, parseDocument } from 'yaml'
import type { SalienceTier } from '../salience/types.js'
import { data, privacyRevision, validateOwnerPrivacy } from './owner-privacy-validation.js'
import { canonicalProjectId } from './project.js'
import { isAgeExpired } from './tier-policy.js'
import {
  buildBundleManifest,
  bundleBytes,
  bundleMode,
  bundleObject,
  bundleSnapshot,
  bundleText,
  encodeBundleManifest,
  verifyBundlePayloads,
} from './wallet-bundle.js'
import {
  type BundleFactObservation,
  type BundleFileInput,
  type BundlePayload,
  type BundleProjectionInput,
  type BundleProjectionResult,
  BUNDLE_LIMITS as L,
} from './wallet-bundle-types.js'

// This pure projection mirrors the fact-repository parser. Keep both parsers in sync.
// The original module transitively imports wallet/runtime/native ownership. Importing
// it would violate this core's pure boundary. No repository parser was changed.
// BEGIN CANONICAL FACT PARSER SNAPSHOT
interface CanonicalFact {
  id: string
  projectId: string
  text: string
  content: string
  version: string
  active: boolean
  metadata: Record<string, unknown>
}

function factVersion(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

/** Legacy IDs need not start with mem_; they must still be one safe filename. */
function assertFactId(id: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) throw new Error('Invalid canonical fact ID')
}

function optionalDate(value: unknown): Date | null {
  if (value === undefined || value === null || value === '' || value === 'null') return null
  if (typeof value !== 'string') throw new Error('Invalid fact lifecycle timestamp')
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) throw new Error('Invalid fact lifecycle timestamp')
  return date
}

function parseCanonicalFact(id: string, content: string, now = new Date()): CanonicalFact {
  assertFactId(id)
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) throw new Error('Invalid fact frontmatter')
  const metadata: unknown = parse(match[1])
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))
    throw new Error('Invalid fact metadata')
  const fm = metadata as Record<string, unknown>
  if (fm.id !== id) throw new Error('Canonical fact ID does not match filename')
  const projectId = fm.projectId === undefined ? 'global' : fm.projectId
  if (typeof projectId !== 'string' || !projectId.trim() || /[\r\n]/.test(projectId))
    throw new Error('Invalid fact project scope')
  const tier = fm.salienceTier === undefined ? 'standard' : fm.salienceTier
  if (!['core', 'standard', 'trivia'].includes(String(tier)))
    throw new Error('Invalid fact salience tier')
  const retired = optionalDate(fm.invalidatedAt)
  const forgotten = optionalDate(fm.forgottenAt)
  const expires = optionalDate(fm.expiresAt)
  return {
    id,
    projectId,
    content,
    metadata: fm,
    text: content.slice(match[0].length).trim(),
    version: factVersion(content),
    active: !retired && !forgotten && !isAgeExpired(tier as SalienceTier, expires, now),
  }
}

// END CANONICAL FACT PARSER SNAPSHOT

const STANDALONE_FIELDS = new Set([
  'id',
  'projectId',
  'salienceTier',
  'invalidatedAt',
  'forgottenAt',
  'expiresAt',
  'createdAt',
  'timestamp',
])
// Final known-pattern filter: content is rejected, NEVER redacted/restamped here.
// Matches current capture/secrets.ts families without importing its stderr logger.
// Best effort only; private backup may retain secrets within canonical content.
function knownSecret(text: string): boolean {
  if (text.includes('-----BEGIN ') && text.includes('PRIVATE KEY')) return true
  const patterns = [
    /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/,
    /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/,
    /\bsk-ant-[A-Za-z0-9_-]{20,}\b/,
    /\bkey-[A-Za-z0-9_-]{16,}\b/,
    /\bghp_[A-Za-z0-9]{36,}\b/,
    /\bgithub_pat_[A-Za-z0-9_]{50,}\b/,
    /\bAKIA[A-Z0-9]{16}\b/,
    /(?:aws_secret(?:_access)?_key|AWS_SECRET(?:_ACCESS)?_KEY)\s*[=:]\s*["']?[A-Za-z0-9/+]{40}["']?/i,
    /\bey[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
    /\bBearer\s+[A-Za-z0-9_\-.+/]{20,}\b/i,
    /(?:password\s+is\s+|my\s+password[:\s]\s*|["']?passw(?:or)?d["']?\s*[=:]\s*)["']?[^\s"',;]{8,}/i,
    /\btoken\s*[=:]\s*["']?[A-Za-z0-9_\-.+/]{20,}["']?/i,
    /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/,
    /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
    /\bAIza[0-9A-Za-z_-]{35}\b/,
    /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]*:[^\s/@]+@/i,
    /\bAuthorization\s*:\s*Basic\s+[A-Za-z0-9+/=]{8,}/i,
    /\b[A-Z][A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIALS?)[A-Z0-9_]*\s*=\s*["']?[^\s"']{20,}/,
    /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
  ]
  return patterns.some((p) => p.test(text))
}
function unsupported(
  code: Extract<BundleProjectionResult, { status: 'unsupported' }>['code'],
): BundleProjectionResult {
  return { status: 'unsupported', code }
}
function invalid(): never {
  throw new Error('invalid_projection_input')
}
class UnsupportedPrivacyFormat extends Error {}
function projectPrivacy(config: unknown): { revision: string; bytes: Uint8Array } {
  const clean = data(config, L.configBytes)
  if (!clean || typeof clean !== 'object' || Array.isArray(clean)) invalid()
  const c = clean as Record<string, unknown>
  // The edge must supply the actual canonical incognito value; absent is not false.
  if (typeof c.incognito !== 'boolean') invalid()
  if (c.ownerPrivacy && typeof c.ownerPrivacy === 'object' && !Array.isArray(c.ownerPrivacy)) {
    const p = c.ownerPrivacy as Record<string, unknown>
    if (
      (typeof p.schemaVersion === 'number' && p.schemaVersion !== 1) ||
      Object.keys(p).some(
        (k) => !['schemaVersion', 'generation', 'captureExclusions', 'receipts'].includes(k),
      )
    ) {
      throw new UnsupportedPrivacyFormat()
    }
  }
  const extension = Object.hasOwn(c, 'ownerPrivacy') ? validateOwnerPrivacy(c.ownerPrivacy) : null
  const revision = privacyRevision(c.incognito, extension)
  // Allowlist only. No spread of config, no provider/hook/credential/receipt bytes.
  const projected = {
    schemaVersion: 1,
    kind: 'owner-privacy-projection',
    status: extension ? 'enrolled' : 'legacy',
    paused: c.incognito,
    generation: extension?.generation ?? null,
    captureExclusions: extension?.captureExclusions ?? { projects: [], sessions: [] },
    sourceRevision: revision,
    receipts: 'omitted',
    observation: 'provided-snapshot-not-live-authority',
  }
  return {
    revision,
    bytes: bundleBytes(new Uint8Array(Buffer.from(JSON.stringify(projected, null, 2)))),
  }
}
function safeFrontmatter(raw: string): void {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) invalid()
  const doc = parseDocument(match[1], { strict: true, uniqueKeys: true })
  if (doc.errors.length || doc.warnings.length) invalid()
  // No aliases can expand. Then bounded plain-data copying caps depth/nodes/bytes.
  data(doc.toJS({ maxAliasCount: 0 }), L.fileBytes)
}
function timestampField(value: unknown): void {
  if (value === undefined || value === null || value === '' || value === 'null') return
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) invalid()
}
function observation(f: CanonicalFact): BundleFactObservation {
  // Same metadata precedence as lifecycle.ts factLifecycle; the external state
  // suppression join is deliberately UNKNOWN, never inferred from absence here.
  const lifecycle: BundleFactObservation['lifecycleAtSnapshot'] = f.metadata.invalidatedAt
    ? 'superseded'
    : f.metadata.forgottenAt
      ? 'retired'
      : f.active
        ? 'active'
        : 'expired'
  return {
    id: f.id,
    revision: f.version,
    projectId: f.projectId,
    stateAtSnapshot: lifecycle === 'active' ? 'current' : 'historical',
    lifecycleAtSnapshot: lifecycle,
    sourceControlStatus: 'unknown',
    scope:
      canonicalProjectId(f.projectId) === f.projectId &&
      f.projectId !== 'global' &&
      !f.projectId.startsWith('fp:')
        ? 'known'
        : 'unknown',
    provenance: 'unknown-preserved',
    eligibility: 'inspect-only',
  }
}
/**
 * Nonempty LIMITED representation, never a capture-completion or restore proof.
 * Missing controls remain unknown. Present unsupported controls abort the WHOLE
 * projection (no partial success that silently drops denials/provenance).
 */
export function projectBundleRecords(input: BundleProjectionInput): BundleProjectionResult {
  try {
    const v = bundleObject(input, [
      'mode',
      'snapshot',
      'config',
      'records',
      'lifecycle',
      'recallPolicy',
      'suppression',
      'grants',
    ])
    const modeData = data(v.mode) as Record<string, unknown>
    if (modeData && modeData.rawArchive === 'include') return unsupported('raw_archive_unsupported')
    const mode = bundleMode(modeData)
    const snapshot = bundleSnapshot(v.snapshot)
    for (const field of ['lifecycle', 'recallPolicy', 'suppression', 'grants']) {
      if (v[field] !== null) return unsupported('control_closure_unsupported')
    }
    if (
      !Array.isArray(v.records) ||
      Object.getPrototypeOf(v.records) !== Array.prototype ||
      v.records.length >= L.files
    )
      invalid()
    if (v.records.length === 0) return unsupported('empty_fact_set')
    const descriptors = Object.getOwnPropertyDescriptors(v.records)
    if (Reflect.ownKeys(v.records).length !== v.records.length + 1) invalid()
    const privacy = projectPrivacy(v.config)
    const files: BundleFileInput[] = [
      {
        path: 'data/privacy/owner.json',
        role: 'privacy',
        id: 'owner-privacy',
        revision: privacy.revision,
        bytes: privacy.bytes,
        requiredRefs: [],
      },
    ]
    const records: BundleFactObservation[] = []
    const ids = new Set<string>(['owner-privacy'])
    let total = privacy.bytes.byteLength
    // No output is returned before every input record/control is accounted for.
    for (let n = 0; n < v.records.length; n++) {
      const descriptor = descriptors[String(n)]
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) invalid()
      const r = bundleObject(descriptor.value, ['role', 'id', 'bytes'])
      if (r.role !== 'fact') return unsupported('role_unsupported')
      if (typeof r.id !== 'string') invalid()
      assertFactId(r.id)
      if (ids.has(r.id.toLowerCase())) invalid()
      ids.add(r.id.toLowerCase())
      const bytes = bundleBytes(r.bytes)
      total += bytes.byteLength
      if (total > L.totalBytes) invalid()
      const raw = bundleText(bytes)
      safeFrontmatter(raw)
      // Explicit snapshot clock: no Date.now/default-now on this reachable path.
      const f = parseCanonicalFact(r.id, raw, new Date(snapshot.at))
      if (Object.keys(f.metadata).some((key) => !STANDALONE_FIELDS.has(key)))
        return unsupported('fact_closure_unsupported')
      timestampField(f.metadata.createdAt)
      timestampField(f.metadata.timestamp)
      // Preserve raw bytes and revision exactly. No normalization, redaction or restamp.
      files.push({
        path: 'data/facts/' + r.id + '.md',
        role: 'fact',
        id: r.id,
        revision: f.version,
        bytes,
        requiredRefs: [{ role: 'privacy', id: 'owner-privacy', revision: privacy.revision }],
      })
      records.push(observation(f))
    }
    if (mode.kind === 'portable') {
      for (const f of files) {
        const text = bundleText(f.bytes)
        // Conservative token cap bounds backtracking in known-pattern scans.
        // Refuse, never silently truncate a long token and miss its suffix.
        if (/\S{1025}/u.test(text)) return unsupported('content_scan_limit')
        if (knownSecret(text)) return unsupported('known_secret_present')
      }
    }
    const manifest = buildBundleManifest({
      mode,
      snapshot,
      privacyRevision: privacy.revision,
      payloads: files,
    })
    const payloads: BundlePayload[] = files
      .map(({ path, bytes }) => ({ path, bytes }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    records.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    // This internal check is still only provided-set integrity, never authority.
    verifyBundlePayloads(encodeBundleManifest(manifest), payloads)
    return { status: 'limited', code: 'standalone-facts-only', manifest, payloads, records }
  } catch (error) {
    if (error instanceof UnsupportedPrivacyFormat) return unsupported('privacy_format_unsupported')
    // Do not reflect canonical parser/YAML errors, config values or source snippets.
    return { status: 'corrupt', code: 'invalid_projection_input' }
  }
}
