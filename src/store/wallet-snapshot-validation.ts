import { isAlias, parseDocument, visit } from 'yaml'
import {
  parseAutomaticFactLineage,
  parseAutomaticLineage,
  validProcessingStamp,
} from './canonical-processing-codecs.js'
import { assertFactId, parseCanonicalFact } from './canonical-record-codecs.js'
import {
  data,
  exclusions,
  privacyRevision,
  validateOwnerPrivacy,
} from './owner-privacy-validation.js'
import { canonicalProjectId } from './project.js'
import { bundleBytes, bundleHash, bundleObject, bundleText } from './wallet-bundle.js'
import { BundleError } from './wallet-bundle-types.js'
import {
  type Blob,
  type CanonicalSnapshotV2,
  SNAPSHOT_LIMITS as L,
  type Mode,
  type PrivacyV2,
  refuse,
  SNAPSHOT_WARNINGS,
  type SnapshotIdentity,
  type SuppressionV1,
} from './wallet-snapshot-types.js'

export function need(
  value: unknown,
  code: Parameters<typeof refuse>[0] = 'malformed_source',
): asserts value {
  if (!value) refuse(code)
}
export function sequence(value: unknown, max: number = L.artifacts): unknown[] {
  need(Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype)
  const ds = Object.getOwnPropertyDescriptors(value)
  const length = (Object.getOwnPropertyDescriptor(value, 'length') as PropertyDescriptor)
    .value as number
  need(length <= max, 'limit_exceeded')
  need(Reflect.ownKeys(value).length === length + 1)
  const out: unknown[] = []
  for (let i = 0; i < length; i++) {
    const d = ds[String(i)]
    need(d && d.enumerable && 'value' in d)
    out.push(d.value)
  }
  return out
}
export interface Budget {
  visits: number
  bytes: number
}
export function clean(value: unknown, max: number = L.manifestBytes, budget?: Budget): unknown {
  const copy = data(value, max)
  if (budget) {
    const count = (v: unknown): void => {
      need(++budget.visits <= L.visits, 'limit_exceeded')
      if (v && typeof v === 'object') for (const x of Object.values(v)) count(x)
    }
    count(copy)
  }
  return copy
}
export function bytes(value: unknown, max: number, budget?: Budget): Uint8Array {
  try {
    const b = bundleBytes(value, Math.min(max, budget ? L.totalBytes - budget.bytes : max))
    if (budget) budget.bytes += b.byteLength
    return b
  } catch (error) {
    if (error instanceof BundleError && error.code === 'limit_exceeded') refuse('limit_exceeded')
    throw error
  }
}
export function text(value: unknown, max = 512): string {
  need(
    typeof value === 'string' &&
      Buffer.byteLength(value) <= max &&
      value.length > 0 &&
      !/[\p{Cc}]/u.test(value),
  )
  return value
}
export function id(value: unknown): string {
  const s = text(value, 128)
  assertFactId(s)
  return s
}
export function hash(value: unknown): string {
  need(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))
  return value
}
export function integer(value: unknown, max: number = L.artifacts): number {
  need(
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max,
    'limit_exceeded',
  )
  return value
}
export function iso(value: unknown): string {
  need(
    typeof value === 'string' &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
      Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString() === value,
  )
  return value
}
export function path(value: unknown, root?: string): string {
  const p = text(value, 512)
  const parts = p.split('/')
  need(
    !p.includes('\\') &&
      !p.includes('%') &&
      !p.includes(':') &&
      parts.length <= 8 &&
      parts.every((s) => s && s !== '.' && s !== '..') &&
      (!root || parts[0] === root),
    'unsupported_artifact',
  )
  return p
}
export function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}
export function knownScope(project: string): boolean {
  return (
    canonicalProjectId(project) === project && project !== 'global' && !project.startsWith('fp:')
  )
}
export function only(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> {
  const o = value as Record<string, unknown>
  need(o && typeof o === 'object' && !Array.isArray(o))
  need(
    !Object.keys(o).some((k) => !required.includes(k) && !optional.includes(k)),
    'unsupported_metadata',
  )
  need(required.every((k) => Object.hasOwn(o, k)))
  return o
}
export function strictJson(raw: string): unknown {
  const parsed: unknown = JSON.parse(raw)
  const doc = parseDocument(raw, {
    schema: 'json',
    strict: true,
    uniqueKeys: true,
    prettyErrors: false,
  })
  need(!doc.errors.length && !doc.warnings.length)
  visit(doc, (_, node) => {
    need(!isAlias(node))
  })
  return parsed
}
export function frontmatter(raw: string): Record<string, unknown> {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  need(m && Buffer.byteLength(m[1]) <= 65536, 'limit_exceeded')
  const doc = parseDocument(m[1], { strict: true, uniqueKeys: true, prettyErrors: false })
  need(!doc.errors.length && !doc.warnings.length)
  visit(doc, (_, node) => {
    need(!isAlias(node))
  })
  const o = clean(doc.toJS({ maxAliasCount: 0 }), L.record)
  need(o && typeof o === 'object' && !Array.isArray(o))
  return o as Record<string, unknown>
}
/** Bounded per-record copying, plus one aggregate visit budget for the supplied artifact population. */
export function admitContent(raw: string, max: number, budget: Budget): void {
  if (raw.startsWith('---')) {
    clean(frontmatter(raw), max, budget)
    return
  }
  const value = strictJson(raw)
  const object = value as Record<string, unknown>
  // Registry entries are independent bounded records: do not send all 1024 through data's 8192-node per-record cap.
  if (
    object &&
    typeof object === 'object' &&
    !Array.isArray(object) &&
    Object.hasOwn(object, 'entries')
  ) {
    const { entries, ...header } = object
    clean(header, max, budget)
    need(entries && typeof entries === 'object' && !Array.isArray(entries))
    need(Object.keys(entries).length <= 1024, 'limit_exceeded')
    for (const [key, entry] of Object.entries(entries)) {
      clean({ key, entry }, max, budget)
    }
  } else clean(value, max, budget)
}
export function descriptor(b: Uint8Array): Blob {
  return { sha256: bundleHash(b), bytes: b.byteLength }
}

type Rule = (v: unknown) => unknown
const s: Rule = (v) => text(v),
  h: Rule = hash,
  n: Rule = (v) => integer(v),
  b: Rule = (v) => {
    need(typeof v === 'boolean')
    return v
  },
  ident: Rule = id
const literal =
  (wanted: unknown): Rule =>
  (v) => {
    need(same(clean(v), wanted), 'unsupported_format')
    return clean(wanted)
  }
const choice =
  (...values: string[]): Rule =>
  (v) => {
    need(typeof v === 'string' && values.includes(v), 'unsupported_format')
    return v
  }
const nullable =
  (r: Rule): Rule =>
  (v) =>
    v === null ? null : r(v)
function shape(v: unknown, rules: Record<string, Rule>): Record<string, unknown> {
  const o = bundleObject(v, Object.keys(rules))
  return Object.fromEntries(Object.entries(rules).map(([k, r]) => [k, r(o[k])]))
}
const array =
  (r: Rule, max: number = L.artifacts): Rule =>
  (v) =>
    sequence(v, max).map(r)
export function ordered<T>(items: T[], key: (x: T) => string): T[] {
  const result = [...items].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))
  need(new Set(result.map(key)).size === result.length, 'duplicate_identity')
  return result
}
const set =
  (r: Rule, max: number = L.artifacts): Rule =>
  (v) =>
    ordered(sequence(v, max).map(r), (x) => JSON.stringify(x))
const origin: Rule = (v) => {
  const k = text(v, 80)
  need(/^(snapshot:s_|wallet:w_)[a-f0-9]{32}$/.test(k))
  return k
}
const wallet: Rule = (v) => {
  const k = text(v, 40)
  need(/^w_[a-f0-9]{32}$/.test(k))
  return k
}
const snapshotId: Rule = (v) => {
  const k = text(v, 40)
  need(/^s_[a-f0-9]{32}$/.test(k))
  return k
}
const generation: Rule = (v) => {
  const k = text(v, 32)
  need(/^[a-f0-9]{32}$/.test(k))
  return k
}
const privacyRev: Rule = (v) => {
  const k = text(v, 68)
  need(/^prv_[a-f0-9]{64}$/.test(k))
  return k
}
const blob: Rule = (v) => shape(v, { sha256: h, bytes: (v) => integer(v, L.plan) })
const ref: Rule = (v) =>
  shape(v, {
    originKey: origin,
    kind: choice(
      'turn',
      'fact',
      'archive',
      'capture',
      'batch',
      'operation',
      'lifecycle',
      'registry',
      'fence',
      'policy',
    ),
    id: ident,
    revision: h,
  })
const body: Rule = (v) => {
  const c = only(v, ['state'], ['blob', 'reason'])
  return c.state === 'included'
    ? shape(v, { state: literal('included'), blob })
    : shape(v, { state: literal('omitted'), reason: choice('raw-archive', 'embedded-raw-plan') })
}
export function mode(value: unknown): Mode {
  const v = clean(value)
  const c = only(v, ['kind', 'rawArchive'], ['acknowledgment', 'rawAcknowledgment'])
  return (
    c.kind === 'portable'
      ? shape(v, { kind: literal('portable'), rawArchive: literal('omit') })
      : shape(v, {
          kind: literal('private-backup'),
          rawArchive: literal('include'),
          acknowledgment: literal('sensitive-unencrypted'),
          rawAcknowledgment: literal('include-retained-raw'),
        })
  ) as Mode
}
export function identity(value: unknown): SnapshotIdentity {
  const v = shape(clean(value), {
    id: snapshotId,
    at: iso,
    sourceWalletId: nullable(wallet),
    originKey: origin,
  }) as unknown as SnapshotIdentity
  need(
    v.originKey === (v.sourceWalletId ? 'wallet:' + v.sourceWalletId : 'snapshot:' + v.id),
    'scope_mismatch',
  )
  return v
}
export function lineage(value: unknown, fact = false): unknown {
  const o = only(
    value,
    ['schemaVersion', 'precision', 'provenanceStatus', 'captureSources'],
    fact ? ['batchId', 'batchDigest'] : [],
  )
  for (const v of sequence(o.captureSources, 32)) {
    const c = only(v, ['eventId', 'planHash', 'archiveId', 'turns'])
    for (const t of sequence(c.turns, 128)) only(t, ['id', 'path', 'sha256'])
  }
  return fact ? parseAutomaticFactLineage(value) : parseAutomaticLineage(value)
}
export function stamp(value: unknown): unknown {
  need(validProcessingStamp(value))
  return shape(value, {
    version: literal(1),
    revision: privacyRev,
    sources: array(
      (v) =>
        shape(v, {
          eventId: s,
          planHash: h,
          archiveId: ident,
          projectId: s,
          tool: s,
          nativeSessionId: nullable(s),
        }),
      32,
    ),
  })
}
const sourceRef: Rule = (v) =>
  shape(v, { kind: literal('turn'), id: ident, revision: h, path: (v) => path(v, 'turns') })
const FACT_FIELDS = [
  'id',
  'projectId',
  'category',
  'confidence',
  'salienceScore',
  'salienceTier',
  'source',
  'operationId',
  'supersedes',
  'createdAt',
  'validFrom',
  'invalidatedAt',
  'expiresAt',
  'consolidated',
  'forgottenAt',
  'timestamp',
  'authority',
  'ownerConfirmed',
  'selectedSourceTurns',
  'lineage',
  'automaticLineage',
  'supersededBy',
  'retiredByOperation',
  'retiredFromVersion',
  'ownerRetiredBy',
  'ownerRetiredFromRevision',
  'consolidationPolicy',
  'consolidationSources',
]
export function fact(
  idValue: string,
  raw: string,
  at: string,
): ReturnType<typeof parseCanonicalFact> {
  const f = frontmatter(raw)
  only(f, ['id'], FACT_FIELDS)
  if (Object.hasOwn(f, 'salienceTier'))
    need(
      typeof f.salienceTier === 'string' && ['core', 'standard', 'trivia'].includes(f.salienceTier),
    )
  for (const k of [
    'createdAt',
    'validFrom',
    'invalidatedAt',
    'expiresAt',
    'forgottenAt',
    'timestamp',
  ])
    if (f[k] !== undefined && f[k] !== null && f[k] !== '' && f[k] !== 'null') iso(f[k])
  if (f.automaticLineage !== undefined) lineage(f.automaticLineage, true)
  if (f.selectedSourceTurns !== undefined) array(sourceRef, 8)(f.selectedSourceTurns)
  if (f.consolidationSources !== undefined)
    array((v) => shape(v, { id: ident, projectId: s, version: h }), 32)(f.consolidationSources)
  if (f.consolidationPolicy !== undefined)
    need(f.consolidationPolicy === 'exact-body-v1', 'unsupported_metadata')
  if (f.authority !== undefined) need(f.authority === 'owner-confirmed', 'unsupported_metadata')
  if (f.ownerConfirmed !== undefined) need(f.ownerConfirmed === true)
  if (f.lineage !== undefined) need(f.lineage === 'owner-selected', 'unsupported_metadata')
  for (const k of [
    'category',
    'confidence',
    'source',
    'operationId',
    'supersededBy',
    'retiredByOperation',
    'ownerRetiredBy',
  ])
    if (f[k] !== undefined) text(f[k], 512)
  for (const k of ['retiredFromVersion', 'ownerRetiredFromRevision'])
    if (f[k] !== undefined) hash(f[k])
  if (f.salienceScore !== undefined)
    need(
      typeof f.salienceScore === 'number' &&
        Number.isFinite(f.salienceScore) &&
        f.salienceScore >= 0 &&
        f.salienceScore <= 1,
    )
  if (f.category !== undefined)
    need(
      ['IDENTITY', 'PREFERENCE', 'CONTEXT', 'RELATIONSHIP', 'SKILL', 'EVENT'].includes(
        String(f.category),
      ),
    )
  if (f.confidence !== undefined) need(['HIGH', 'MEDIUM', 'LOW'].includes(String(f.confidence)))
  if (f.consolidated !== undefined) need(typeof f.consolidated === 'boolean')
  if (f.supersedes !== undefined) {
    if (Array.isArray(f.supersedes)) array(ident, 32)(f.supersedes)
    else id(f.supersedes)
  }
  return parseCanonicalFact(idValue, raw, new Date(at))
}
export function recordMetadata(raw: string, kind: 'turn' | 'archive'): Record<string, unknown> {
  const f = frontmatter(raw)
  const common = [
    'id',
    'tool',
    'timestamp',
    'projectId',
    'sessionId',
    'eventId',
    'sourceSessionId',
    'sourceTurnId',
    'sourceEventId',
    'captureLedger',
  ]
  only(
    f,
    ['id'],
    [
      ...common,
      ...(kind === 'turn'
        ? ['turnIndex', 'contextFingerprint', 'userRecorded']
        : ['provider', 'model', 'tokenEstimate', 'incognito']),
    ],
  )
  id(f.id)
  if (f.timestamp !== undefined) iso(f.timestamp)
  for (const key of ['projectId', 'tool', 'sessionId', 'contextFingerprint', 'provider', 'model'])
    if (f[key] !== undefined) text(f[key], 4096)
  for (const key of ['sourceSessionId', 'sourceTurnId', 'sourceEventId'])
    if (f[key] !== undefined)
      need(typeof f[key] === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(f[key] as string))
  if (f.eventId !== undefined)
    need(typeof f.eventId === 'string' && /^event_(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(f.eventId))
  if (f.captureLedger !== undefined) need(f.captureLedger === 1 && f.eventId !== undefined)
  if (f.incognito !== undefined) need(f.incognito === false)
  if (f.userRecorded !== undefined) need(typeof f.userRecorded === 'boolean')
  for (const key of ['tokenEstimate', 'turnIndex'])
    if (f[key] !== undefined) integer(f[key], Number.MAX_SAFE_INTEGER)
  if (kind === 'turn') need(f.sessionId !== undefined)
  return f
}
export function privacy(config: unknown, budget?: Budget): PrivacyV2 {
  const v = clean(config, L.config, budget) as Record<string, unknown>
  need(v && typeof v === 'object' && !Array.isArray(v) && typeof v.incognito === 'boolean')
  if (v.ownerPrivacy !== undefined)
    only(v.ownerPrivacy, ['schemaVersion', 'generation', 'captureExclusions', 'receipts'])
  const ext = Object.hasOwn(v, 'ownerPrivacy') ? validateOwnerPrivacy(v.ownerPrivacy) : null
  return {
    schemaVersion: 2,
    sourceStatus: ext ? 'enrolled' : 'legacy',
    sourceRevision: privacyRevision(v.incognito, ext),
    sourcePaused: v.incognito,
    sourceGeneration: ext?.generation ?? null,
    captureExclusions: ext?.captureExclusions ?? { projects: [], sessions: [] },
    receipts: 'omitted',
    observation: 'historical-not-authority',
  }
}
const privacyWire: Rule = (v) => {
  const p = shape(v, {
    schemaVersion: literal(2),
    sourceStatus: choice('legacy', 'enrolled'),
    sourceRevision: privacyRev,
    sourcePaused: b,
    sourceGeneration: nullable(generation),
    captureExclusions: exclusions,
    receipts: literal('omitted'),
    observation: literal('historical-not-authority'),
  }) as unknown as PrivacyV2
  need((p.sourceStatus === 'legacy') === (p.sourceGeneration === null))
  const ext =
    p.sourceGeneration === null
      ? null
      : {
          schemaVersion: 1 as const,
          generation: p.sourceGeneration,
          captureExclusions: p.captureExclusions,
          receipts: [],
        }
  need(p.sourceRevision === privacyRevision(p.sourcePaused, ext), 'payload_mismatch')
  if (!ext) need(same(p.captureExclusions, { projects: [], sessions: [] }))
  return p
}
export function suppressionLedger(value: unknown): SuppressionV1 {
  const selector: Rule = (v) => {
    const c = only(v, ['kind'], ['projectId', 'tool', 'nativeSessionId', 'id'])
    return c.kind === 'project'
      ? shape(v, { kind: literal('project'), projectId: s })
      : c.kind === 'session'
        ? shape(v, { kind: literal('session'), projectId: s, tool: s, nativeSessionId: s })
        : shape(v, { kind: choice('capture', 'turn', 'fact'), id: ident })
  }
  return shape(clean(value, L.privacy), {
    schemaVersion: literal(1),
    originKey: origin,
    generation: (v) => text(v, 128),
    entries: set(
      (v) => shape(v, { id: ident, at: iso, selector, effect: literal('no-import-no-replay') }),
      128,
    ),
  }) as unknown as SuppressionV1
}
const suppression: Rule = (v) => {
  const c = only(v, ['state', 'freshness'], ['ledger'])
  return c.state === 'not-recorded'
    ? shape(v, { state: literal('not-recorded'), freshness: literal('unknown') })
    : shape(v, {
        state: literal('carried'),
        freshness: literal('unknown'),
        ledger: suppressionLedger,
      })
}
const nativeId: Rule = (v) => {
  const x = text(v, 128)
  need(/^[A-Za-z0-9._:-]{1,128}$/.test(x))
  return x
}
const captureTool: Rule = (v) => {
  const x = text(v, 128)
  need(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(x))
  return x
}
const captureProject: Rule = (v) => {
  const x = text(v, 512)
  need(canonicalProjectId(x) === x, 'scope_mismatch')
  return x
}
const capture: Rule = (v) =>
  shape(v, {
    schemaVersion: literal(2),
    originKey: origin,
    eventId: s,
    originalPlan: blob,
    originalMarker: blob,
    requestDigest: h,
    tool: captureTool,
    projectId: captureProject,
    timestamp: iso,
    policyRevision: nullable((v) => text(v, 256)),
    sourceSessionId: nullable(nativeId),
    sourceTurnId: nullable(nativeId),
    sourceEventId: nullable(nativeId),
    intent: (v) => shape(v, { index: b, extract: b }),
    outputs: array(
      (v) =>
        shape(v, {
          kind: choice('turn', 'archive'),
          id: ident,
          path: (v) => path(v),
          sha256: h,
          bytes: (v) => integer(v, L.output),
          body,
        }),
      256,
    ),
    planBody: body,
    proof: choice('projected-original-completion', 'original-completion-bytes'),
  })
const batch: Rule = (v) =>
  shape(v, {
    schemaVersion: literal(2),
    originKey: origin,
    id: ident,
    originalJournal: blob,
    sourceDigest: h,
    projectId: s,
    timestamp: iso,
    completedAt: iso,
    memberIds: array(ident),
    lineage: nullable((v) => lineage(v)),
    processingPrivacy: nullable(stamp),
    factCount: (v) => integer(v, 32),
    actions: array(
      (v) =>
        shape(v, {
          index: (v) => integer(v, 31),
          operationId: h,
          kind: choice('ADD', 'UPDATE', 'INVALIDATE', 'NOOP'),
          target: nullable((v) => shape(v, { id: ident, projectId: s, version: h })),
          replacement: nullable(ref),
          applied: literal(true),
        }),
      32,
    ),
    completion: nullable((v) =>
      shape(v, {
        seal: h,
        dependencies: array((v) => shape(v, { id: ident, revision: h, operationId: h }), 32),
        noop: b,
      }),
    ),
    omissions: literal(['proposal-and-noop-prose', 'rolling-summary', 'derived-followup']),
    replay: literal('never'),
  })
export function normalizeSnapshot(value: unknown): CanonicalSnapshotV2 {
  const budget: Budget = { visits: 0, bytes: 0 }
  const rows =
    (rule: Rule, max: number = L.artifacts): Rule =>
    (v) =>
      ordered(
        sequence(v, max).map((x) => rule(clean(x, L.manifestBytes, budget))),
        (x) => JSON.stringify(x),
      )
  const single =
    (rule: Rule): Rule =>
    (v) =>
      rule(clean(v, L.manifestBytes, budget))
  const v = shape(value, {
    format: literal('dhakira-canonical-snapshot'),
    formatVersion: literal(2),
    minimumReaderVersion: literal(2),
    snapshot: identity,
    mode,
    origins: rows((v) => shape(v, { key: origin, sourceWalletId: nullable(wallet) }), 128),
    records: rows((v) =>
      shape(v, {
        ref,
        originalPath: nullable((v) => path(v)),
        body: blob,
        slot: choice('current', 'journal-original'),
        scope: choice('known-project', 'legacy-unknown'),
        provenance: choice(
          'capture',
          'owner-selected',
          'batch-input',
          'exact-body-ancestry',
          'unknown',
        ),
      }),
    ),
    captures: rows(capture),
    batches: rows(batch),
    controls: rows((v) => shape(v, { ref, originalPath: (v) => path(v), body: blob })),
    absent: set(choice('lifecycle', 'policy', 'registry', 'extraction-state'), 4),
    privacy: single(privacyWire),
    progress: single((v) =>
      shape(v, {
        schemaVersion: literal(2),
        originalState: nullable(blob),
        generations: array(
          (v) =>
            shape(v, {
              privacy: nullable(stamp),
              processedConversationIds: set(ident),
              lastRunAt: nullable(iso),
            }),
          2,
        ),
        replay: literal('never'),
        omissions: literal(['rolling-summaries', 'trigger-counters-and-intent']),
      }),
    ),
    legacyArchives: rows((v) =>
      shape(v, {
        ref,
        originalPath: (v) => path(v, 'conversations'),
        bytes: (v) => integer(v, L.output),
        body,
        provenance: literal('unknown'),
      }),
    ),
    suppression: single(suppression),
    blobs: rows(blob, L.blobs),
    counts: single((v) =>
      shape(v, { records: n, blobs: n, bytes: (v) => integer(v, L.totalBytes) }),
    ),
    omissions: rows((v) =>
      shape(v, {
        kind: choice(
          'raw',
          'plan-body',
          'journal-body',
          'derived',
          'config',
          'runtime',
          'progress',
        ),
        id: nullable(ident),
      }),
    ),
    scope: literal('supplied-canonical-set'),
    warnings: literal(SNAPSHOT_WARNINGS),
  })
  return v as unknown as CanonicalSnapshotV2
}

// Exact accepted no-logger knownSecret declaration is appended by the bounded preparation script.
export function scanOutgoing(snapshot: CanonicalSnapshotV2, payloads: Uint8Array[]): void {
  if (snapshot.mode.kind !== 'portable') return
  let total = 0,
    visits = 0
  const scan = (s: string, boundedToken = true): void => {
    total += Buffer.byteLength(s)
    need(total <= 2 * L.totalBytes + L.manifestBytes, 'content_scan_limit')
    if (boundedToken) need(!/\S{1025}/u.test(s), 'content_scan_limit')
    need(!knownSecret(s), 'known_secret_present')
  }
  const leaves = (v: unknown): void => {
    need(++visits <= L.visits, 'content_scan_limit')
    if (typeof v === 'string') scan(v)
    else if (v && typeof v === 'object')
      for (const [k, x] of Object.entries(v)) {
        scan(k)
        leaves(x)
      }
  }
  leaves(snapshot)
  for (const p of payloads) {
    const raw = bundleText(p)
    const structured = raw.trimStart().startsWith('{') || raw.trimStart().startsWith('[')
    // Compact structural punctuation is not a synthetic secret/token. Decode leaves separately.
    scan(raw, !structured)
    if (raw.startsWith('---')) leaves(frontmatter(raw))
    else if (structured) leaves(strictJson(raw))
  }
}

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
