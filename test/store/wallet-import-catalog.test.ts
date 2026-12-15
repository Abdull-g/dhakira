import { describe, expect, it } from 'vitest'
import { parse, stringify } from 'yaml'
import { createCapturePlan, markerFor } from '../../src/capture/canonical-capture-codecs.js'
import { operationIdentity, type SessionJournal } from '../../src/extraction/journal.js'
import {
  type AutomaticLineage,
  automaticFencePath,
  automaticJournalPath,
  automaticSources,
  completedLineage,
  pendingAutomaticFence,
} from '../../src/store/canonical-processing-codecs.js'
import {
  digest,
  EMPTY_STATE_REVISION,
  emptyState,
  factVersion,
  type Plan,
  parseCanonicalFact,
  receipt,
  replacementContent,
} from '../../src/store/canonical-record-codecs.js'
import { encodeCanonicalSnapshotV2 } from '../../src/store/wallet-snapshot.js'
import { projectCanonicalSnapshotV2 } from '../../src/store/wallet-snapshot-projection.js'
import { planFreshSnapshotRestoreV2 } from '../../src/store/wallet-snapshot-restore-plan.js'
import {
  type CanonicalSourceSetV2,
  type Mode,
  type ProjectionResult,
  SOURCE_ROLES,
  type SourceRole,
} from '../../src/store/wallet-snapshot-types.js'

const AT = '2026-10-30T06:45:00.000Z',
  BEFORE = '2026-10-30T06:30:00.000Z',
  P = 'explicit:orders',
  E = 'event_' + 'a'.repeat(32),
  T = 'turn_' + 'b'.repeat(32),
  A = 'conv_' + 'c'.repeat(32),
  OP = 'op_' + 'd'.repeat(32),
  RET = 'op_' + 'e'.repeat(32),
  OWNER = 'mem_owner_' + 'd'.repeat(32)
const h = factVersion,
  b = (s: string) => new Uint8Array(Buffer.from(s)),
  raw = (v: Uint8Array) => Buffer.from(v).toString(),
  json = (v: unknown) => b(JSON.stringify(v, null, 2))
const md = (fm: object, body: string) =>
  '---\n' + stringify(fm, { lineWidth: 0 }) + '---\n\n' + body + '\n'
const patchFact = (raw: string, patch: object) => {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n/)
  if (!m) throw Error('fixture')
  return (
    '---\n' +
    stringify({ ...parse(m[1]), ...patch }, { lineWidth: 0 }) +
    '---\n' +
    raw.slice(m[0].length)
  )
}
function blank(): CanonicalSourceSetV2 {
  const ident = 's_' + '1'.repeat(32)
  return {
    snapshot: { id: ident, at: AT, sourceWalletId: null, originKey: 'snapshot:' + ident },
    mode: { kind: 'portable', rawArchive: 'omit' },
    config: {
      incognito: false,
      ownerPrivacy: {
        schemaVersion: 1,
        generation: '2'.repeat(32),
        captureExclusions: { projects: ['explicit:private'], sessions: [] },
        receipts: [],
      },
      provider: { apiKey: 'CONFIG_SENTINEL' },
      hooks: 'HOOK_SENTINEL',
    },
    artifacts: Object.fromEntries(
      SOURCE_ROLES.map((r) => [r, []]),
    ) as unknown as CanonicalSourceSetV2['artifacts'],
    omittedArtifacts: [
      { role: 'derived', count: 1 },
      { role: 'runtime', count: 2 },
    ],
    suppression: null,
  }
}
function put(x: CanonicalSourceSetV2, role: SourceRole, path: string, value: Uint8Array): void {
  x.artifacts[role].push({ originalPath: path, bytes: value })
}
function capture(
  x: CanonicalSourceSetV2,
  kinds: ('archive' | 'turn')[] = ['archive', 'turn'],
  secondTurn = false,
): { lineage: AutomaticLineage; turn: string } {
  const common = {
    tool: 'codex',
    timestamp: BEFORE,
    projectId: P,
    captureLedger: 1,
    eventId: E,
    sourceSessionId: 'native:orders-1',
    sourceTurnId: 'turn:7',
  }
  const turn = md(
    { id: T, sessionId: 'hooksess_orders', turnIndex: 0, ...common },
    '## User\nUse SQLite for orders?\n\n## Assistant\nSQLite was the proposal.',
  )
  const archive = md(
    { id: A, ...common },
    '## User\nRAW_ONLY_SENTINEL retained original\n\n## Assistant\nVerbose original',
  )
  const outputs = kinds.map((kind) => ({
    kind,
    id: kind === 'turn' ? T : A,
    path:
      (kind === 'turn' ? 'turns' : 'conversations') +
      '/events/' +
      (kind === 'turn' ? T : A) +
      '.md',
    content: kind === 'turn' ? turn : archive,
  }))
  if (secondTurn) {
    const ident = 'turn_' + 'f'.repeat(32)
    outputs.push({
      kind: 'turn',
      id: ident,
      path: 'turns/events/' + ident + '.md',
      content: md(
        { id: ident, sessionId: 'hooksess_orders', turnIndex: 1, ...common },
        '## User\nThen compare PostgreSQL.\n\n## Assistant\nConsider transactions.',
      ),
    })
  }
  const plan = createCapturePlan({
    eventId: E,
    requestDigest: h('request'),
    tool: common.tool,
    projectId: P,
    timestamp: BEFORE,
    sourceSessionId: common.sourceSessionId,
    sourceTurnId: common.sourceTurnId,
    policyRevision: null,
    intent: { index: true, extract: true },
    outputs,
  })
  const planRaw = JSON.stringify(plan) + '\n',
    hash = h(planRaw)
  put(x, 'capture-plan', 'sources/capture-plans/' + E + '.json', b(planRaw))
  put(
    x,
    'capture-marker',
    'sources/captures/' + E + '.json',
    b(JSON.stringify(markerFor({ plan, hash })) + '\n'),
  )
  for (const o of outputs) put(x, o.kind, o.path, b(o.content))
  return {
    turn,
    lineage: {
      schemaVersion: 1,
      precision: 'batch-input',
      provenanceStatus: 'committed',
      captureSources: [
        {
          eventId: E,
          planHash: hash,
          archiveId: A,
          turns: outputs
            .filter((o) => o.kind === 'turn')
            .map((o) => ({ id: o.id, path: o.path, sha256: h(o.content) })),
        },
      ],
    },
  }
}
function plan(
  kind: 'correct' | 'retire',
  op: string,
  target: string,
  revision: string,
  turn: string,
): Plan {
  const sources = [
    { kind: 'turn' as const, id: T, revision: h(turn), path: 'turns/events/' + T + '.md' },
  ]
  const p: Plan = {
    schemaVersion: 1,
    preview: {
      operationId: op,
      kind,
      target: { kind: 'claim', id: target, revision },
      projectId: P,
      sourceTurns: sources.map(({ kind, id, revision }) => ({ kind, id, revision })),
      previewDigest: h('pending'),
      expiresAt: '2026-10-30T07:00:00.000Z',
      warnings: [],
      ...(kind === 'correct' ? { replacement: 'Use PostgreSQL; transactions matter.' } : {}),
    },
    targetPath: 'memories/' + target + '.md',
    sources,
    policyRevision: h('policy'),
    stateRevision: EMPTY_STATE_REVISION,
    createdAt: kind === 'correct' ? '2026-10-30T06:35:00.000Z' : '2026-10-30T06:40:00.000Z',
    status: 'complete',
  }
  p.preview.previewDigest = digest(p)
  p.receipt = receipt(p, true)
  return p
}
function persistBatch(x: CanonicalSourceSetV2, j: SessionJournal): void {
  x.artifacts['extraction-journal'] = [{ originalPath: automaticJournalPath(j.id), bytes: json(j) }]
  if (!j.automaticLineage) return
  const entries: Record<string, unknown> = {}
  x.artifacts['lineage-fence'] = []
  for (const source of automaticSources(j.automaticLineage)) {
    const pending = pendingAutomaticFence(j, source)
    const f = { ...pending, status: 'complete', ...completedLineage(j) }
    const bytes = json(f)
    put(x, 'lineage-fence', automaticFencePath(source.id), bytes)
    entries[source.id] = { fence: pending, fenceHash: h(raw(bytes)) }
  }
  x.artifacts['lineage-registry'] = [
    {
      originalPath: '.automatic-lineage/registry.json',
      bytes: json({ schemaVersion: 1, legacyCoverage: 'unknown', entries }),
    },
  ]
}
function fixture(retired = false): {
  input: CanonicalSourceSetV2
  j: SessionJournal
  birth: string
  f: string
  owner: string
  correction: Plan
} {
  const input = blank(),
    cap = capture(input),
    sourceDigest = h('source')
  const proposed = {
    text: 'Use SQLite for orders.',
    category: 'CONTEXT' as const,
    confidence: 'HIGH' as const,
    salience: { score: 0.7, tier: 'standard' as const, reason: 'fixture' },
  }
  const j: SessionJournal = {
    version: 1,
    id: 'b1',
    sourceDigest,
    memberIds: [A],
    projectId: P,
    timestamp: BEFORE,
    facts: [proposed],
    summaryUpdate: 'RAW_SUMMARY_SENTINEL',
    actions: [],
    completedAt: '2026-10-30T06:31:00.000Z',
    automaticLineage: cap.lineage,
  }
  const op = operationIdentity(j, 0),
    f = 'mem_' + op.slice(0, 32)
  const birth = md(
    {
      automaticLineage: { ...cap.lineage, batchId: j.id, batchDigest: sourceDigest },
      id: f,
      projectId: P,
      category: proposed.category,
      confidence: proposed.confidence,
      salienceScore: 0.7,
      salienceTier: 'standard',
      source: 'b1',
      operationId: op,
      createdAt: BEFORE,
      validFrom: BEFORE,
      invalidatedAt: null,
      expiresAt: null,
    },
    proposed.text,
  )
  j.actions = [
    {
      operationId: op,
      decision: {
        action: 'ADD',
        fact: { text: proposed.text, category: proposed.category, confidence: proposed.confidence },
      },
      replacement: { id: f, content: birth },
      applied: true,
    },
  ]
  persistBatch(input, j)
  const correction = plan('correct', OP, f, h(birth), cap.turn),
    owner0 = replacementContent(correction, OWNER)
  const f1 = patchFact(birth, {
    invalidatedAt: correction.createdAt,
    supersededBy: OWNER,
    retiredByOperation: OP,
    retiredFromVersion: h(birth),
  })
  put(input, 'fact', 'memories/' + f + '.md', b(f1))
  put(input, 'lifecycle-operation', '.lifecycle/operations/' + OP + '.json', json(correction))
  const state = emptyState()
  state.generation = 2
  state.suppressedTurns[T] = { projectId: P, operationId: OP }
  state.suppressedClaims[f] = { projectId: P, operationId: OP }
  state.ownerClaims[OWNER] = { projectId: P }
  let owner = owner0
  if (retired) {
    const retire = plan('retire', RET, OWNER, h(owner0), cap.turn)
    owner = patchFact(owner0, {
      forgottenAt: retire.createdAt,
      ownerRetiredBy: RET,
      ownerRetiredFromRevision: h(owner0),
    })
    put(input, 'lifecycle-operation', '.lifecycle/operations/' + RET + '.json', json(retire))
    state.generation = 4
    state.suppressedTurns[T] = { projectId: P, operationId: RET }
    state.suppressedClaims[OWNER] = { projectId: P, operationId: RET }
    delete state.ownerClaims[OWNER]
  }
  put(input, 'fact', 'memories/' + OWNER + '.md', b(owner))
  put(input, 'lifecycle-state', '.lifecycle/state.json', json(state))
  put(
    input,
    'policy',
    '.lifecycle/policy.json',
    json({
      schemaVersion: 1,
      mode: 'same-project',
      legacyGlobal: 'inspect-only',
      automaticLineage: 'registry-v1',
      initializedAt: BEFORE,
    }),
  )
  put(
    input,
    'extraction-state',
    '.extraction-state.json',
    json({
      processedConversationIds: [A],
      rollingSummary: 'RAW_SUMMARY_SENTINEL',
      lastRunAt: BEFORE,
      capturedSinceLastTrigger: 9,
      extractionRequested: true,
      processingCurrent: {
        privacy: { version: 1, revision: 'prv_' + '3'.repeat(64), sources: [] },
        processedConversationIds: ['legacy_next'],
        rollingSummaries: { [P]: 'CACHE_SENTINEL' },
        lastRunAt: AT,
      },
    }),
  )
  return { input, j, birth, f, owner, correction }
}
function ready(input: CanonicalSourceSetV2): Extract<ProjectionResult, { status: 'ready' }> {
  const r = projectCanonicalSnapshotV2(input)
  expect(r.status, JSON.stringify(r.status === 'ready' ? {} : r)).toBe('ready')
  if (r.status !== 'ready') throw Error('projection refused ' + r.code)
  return r
}
const backup: Mode = {
  kind: 'private-backup',
  rawArchive: 'include',
  acknowledgment: 'sensitive-unencrypted',
  rawAcknowledgment: 'include-retained-raw',
}
const restoreOptions = {
  targetDataWalletId: 'w_' + '4'.repeat(32),
  targetPrivacyGeneration: '5'.repeat(32),
  restoredAt: AT,
  currentSuppression: null,
  acceptHistoricalSnapshot: false,
}

const PLANNER_PREIMAGE_HASHES = [
  'f9ead42e18c0e1fbc9f4cda8699512727bdf2f1d6df9c58d83e96b056d03da33',
  'c9ee6c2682ea58986dadc6bd7efeb033e31c34cec9d2732aa39d62c115a13d82',
  'aab39725a27e479b1f91ad1326977b67370c50300bcd4901acbc5860cbf591d1',
  'c059950f5e235c945961c7cc553e6ee23ae95c625617a98ad2b193f1455222b4',
]

import { bundleHash } from '../../src/store/wallet-bundle.js'
import {
  classifyImportedCaptureReservationV1,
  inspectImportedSnapshotV1,
  readImportedBatchEvidenceV1,
  readImportedSourceEvidenceV1,
} from '../../src/store/wallet-import-catalog.js'
import type { ImportSetInputV1 } from '../../src/store/wallet-import-types.js'
import { SNAPSHOT_LIMITS as L } from '../../src/store/wallet-snapshot-types.js'

function restored(retired = false, privateBackup = false) {
  const x = fixture(retired)
  if (privateBackup) x.input.mode = backup
  return fromInput(x.input)
}
function fromInput(input: CanonicalSourceSetV2) {
  const r = ready(input),
    p = planFreshSnapshotRestoreV2(
      encodeCanonicalSnapshotV2(r.snapshot),
      r.payloads,
      restoreOptions,
    )
  if (p.status !== 'planned-paused') throw Error(p.code)
  const value: ImportSetInputV1 = {
    targetDataWalletId: restoreOptions.targetDataWalletId,
    snapshotId: r.snapshot.snapshot.id,
    files: p.files.filter((f) => f.path.startsWith('.portability/')),
  }
  const turn = r.snapshot.captures[0].outputs.find((o) => o.kind === 'turn')!
  return {
    value,
    r,
    p,
    selector: {
      originKey: r.snapshot.snapshot.originKey,
      eventId: E,
      turn: {
        id: turn.id,
        path: turn.path,
        bytes: p.files.find((f) => f.path === turn.path)!.bytes,
      },
    },
  }
}
function bad(v: unknown): void {
  expect(inspectImportedSnapshotV1(v).status).not.toBe('validated-import-set')
}
function changeOrigin(
  v: ImportSetInputV1,
  fn: (o: Record<string, unknown>) => void,
): ImportSetInputV1 {
  const copy = structuredClone(v),
    f = copy.files.find((f) => f.path.endsWith('/origin.json'))!,
    o = JSON.parse(raw(f.bytes))
  fn(o)
  f.bytes = b(JSON.stringify(o))
  return copy
}
function serialPlan(p: ReturnType<typeof planFreshSnapshotRestoreV2>): string {
  return JSON.stringify(
    p.status === 'planned-paused'
      ? {
          ...p,
          files: p.files.map((f) => ({
            path: f.path,
            bytes: Buffer.from(f.bytes).toString('base64'),
          })),
        }
      : p,
  )
}
describe('imported history is validated data, never live authority', () => {
  it('01 preserves corrected and retired owner history and exact original provenance', () => {
    for (const retired of [false, true]) {
      const { value, r } = restored(retired),
        result = inspectImportedSnapshotV1(value)
      expect(result.status).toBe('validated-import-set')
      if (result.status !== 'validated-import-set') throw Error(result.code)
      expect(result.catalog.origins).toEqual(r.snapshot.origins)
      expect(result.catalog.recordBindings.map((b) => b.revision)).toEqual(
        r.snapshot.records.map((r) => r.ref.revision),
      )
      expect(result.catalog.omissions).toEqual(r.snapshot.omissions)
      expect(result.catalog.suppression).toEqual({ state: 'not-recorded', freshness: 'unknown' })
      expect(result.catalog.importCatalogRevision).toMatch(/^icv1_[a-f0-9]{64}$/)
      expect(inspectImportedSnapshotV1({ ...value, files: [...value.files].reverse() })).toEqual(
        result,
      )
    }
  })
  it('02 preserves every pre-extraction planned file byte and ordering', () => {
    let i = 0
    for (const retired of [false, true])
      for (const privateBackup of [false, true]) {
        const { p } = restored(retired, privateBackup)
        expect(bundleHash(b(serialPlan(p)))).toBe(PLANNER_PREIMAGE_HASHES[i++])
        expect(p.activation).toBe('blocked')
        expect(p.authority).toBe('none')
        const config = parse(raw(p.files.find((f) => f.path === 'config.yaml')!.bytes))
        expect(config.incognito).toBe(true)
        expect(config.ownerPrivacy.receipts).toEqual([])
      }
  })
  it('03 keeps portable and private raw evidence distinct and batches non-executable', () => {
    for (const backup of [false, true]) {
      const { value, selector, r } = restored(false, backup),
        source = readImportedSourceEvidenceV1(value, selector)
      expect(source).toMatchObject({
        kind: 'imported',
        raw: backup ? 'present' : 'omitted',
        authority: 'none',
      })
      expect(source).not.toHaveProperty('plan')
      expect(source).not.toHaveProperty('receipt')
      const batch = readImportedBatchEvidenceV1(value, {
        originKey: selector.originKey,
        batchId: 'b1',
      })
      expect(batch).toMatchObject({
        kind: 'imported-batch',
        batch: r.snapshot.batches[0],
        processing: 'held-import-history',
      })
      expect(batch).not.toHaveProperty('journal')
    }
    const x = blank()
    const c = capture(x)
    const j: SessionJournal = {
      version: 1,
      id: 'noop',
      sourceDigest: h('noop'),
      memberIds: [A],
      projectId: P,
      timestamp: BEFORE,
      facts: [],
      summaryUpdate: '',
      actions: [],
      completedAt: AT,
      automaticLineage: c.lineage,
    }
    j.facts = [
      {
        text: 'No new claim.',
        category: 'CONTEXT',
        confidence: 'HIGH',
        salience: { score: 0.7, tier: 'standard', reason: 'fixture' },
      },
    ]
    const existing = md(
      {
        id: 'mem_existing',
        projectId: P,
        createdAt: BEFORE,
        category: 'CONTEXT',
        confidence: 'HIGH',
      },
      'Existing claim.',
    )
    put(x, 'fact', 'memories/mem_existing.md', b(existing))
    j.actions = [
      {
        operationId: operationIdentity(j, 0),
        decision: {
          action: 'NOOP',
          reason: 'Already retained',
          target: { id: 'mem_existing', projectId: P, version: h(existing) },
        },
        applied: true,
      },
    ]
    persistBatch(x, j)
    const n = fromInput(x),
      batch = readImportedBatchEvidenceV1(n.value, {
        originKey: n.selector.originKey,
        batchId: 'noop',
      })
    expect(batch).toMatchObject({
      kind: 'imported-batch',
      batch: { completion: { noop: true }, replay: 'never' },
    })
    const legacy = blank()
    capture(legacy)
    put(legacy, 'fact', 'memories/mem_existing.md', b(existing))
    const legacyJournal = { ...j, id: 'legacy', automaticLineage: undefined }
    legacyJournal.actions = [{ ...j.actions[0], operationId: operationIdentity(legacyJournal, 0) }]
    persistBatch(legacy, legacyJournal)
    const l = fromInput(legacy)
    expect(
      readImportedBatchEvidenceV1(l.value, { originKey: l.selector.originKey, batchId: 'legacy' }),
    ).toMatchObject({ kind: 'imported-batch', batch: { completion: null, replay: 'never' } })
  })
  it('04 rejects missing expected files and extra roots or children', () => {
    const { value } = restored()
    for (const suffix of ['identity.json', 'origin.json', 'snapshot.json', '.bin'])
      bad({ ...value, files: value.files.filter((f) => !f.path.endsWith(suffix)) })
    for (const path of [
      'other',
      'config.yaml',
      '.portability/imports/s_' + '6'.repeat(32) + '/origin.json',
    ])
      bad({ ...value, files: [...value.files, { path, bytes: b('{}') }] })
    bad({ ...value, files: [] })
  })
  it('05 rejects metadata hashes identities counts paths and duplicate JSON keys', () => {
    const { value } = restored()
    for (const field of [
      'targetDataWalletId',
      'sourceWalletId',
      'originKey',
      'manifestHash',
      'snapshotId',
      'recordBindings',
      'captureBindings',
      'batchBindings',
      'processing',
      'deletionFreshness',
    ])
      bad(
        changeOrigin(value, (o) => {
          o[field] = field.endsWith('Bindings') ? [] : 'changed'
        }),
      )
    const v = structuredClone(value),
      ident = v.files.find((f) => f.path.endsWith('/identity.json'))!
    ident.bytes = b(
      '{"schemaVersion":1,"schemaVersion":1,"dataWalletId":"' +
        value.targetDataWalletId +
        '","createdAt":"' +
        AT +
        '"}',
    )
    bad(v)
    bad({ ...value, targetDataWalletId: 'w_' + '7'.repeat(32) })
  })
  it('06 rejects truncated replaced extra blobs and snapshot closure tampering', () => {
    const { value } = restored()
    for (const replacement of [b(''), b('different')]) {
      const v = structuredClone(value)
      v.files.find((f) => f.path.endsWith('.bin'))!.bytes = replacement
      bad(v)
    }
    bad({
      ...value,
      files: [
        ...value.files,
        {
          path: '.portability/imports/' + value.snapshotId + '/blobs/' + h('extra') + '.bin',
          bytes: b('extra'),
        },
      ],
    })
    const v = structuredClone(value),
      m = v.files.find((f) => f.path.endsWith('/snapshot.json'))!,
      s = JSON.parse(raw(m.bytes))
    s.captures[0].requestDigest = h('different')
    m.bytes = encodeCanonicalSnapshotV2(s)
    bad(v)
  })
  it('07 rejects duplicate identities aliases and cross-origin selector confusion', () => {
    const { value, selector } = restored()
    bad({ ...value, files: [...value.files, value.files[0]] })
    bad({
      ...value,
      files: [...value.files, { ...value.files[0], path: value.files[0].path.toUpperCase() }],
    })
    for (const key of ['recordBindings', 'captureBindings', 'batchBindings'])
      bad(
        changeOrigin(value, (o) => {
          const a = o[key] as unknown[]
          a.push(a[0])
        }),
      )
    expect(
      readImportedSourceEvidenceV1(value, {
        ...selector,
        originKey: 'snapshot:s_' + '7'.repeat(32),
      }),
    ).toEqual({ kind: 'unavailable' })
    expect(
      readImportedBatchEvidenceV1(value, { originKey: selector.originKey, batchId: 'absent' }),
    ).toEqual({ kind: 'unavailable' })
  })
  it('08 binds exact current turn bytes without making mutable facts permanent', () => {
    const { value, selector } = restored(),
      before = inspectImportedSnapshotV1(value)
    for (const turn of [
      { ...selector.turn, id: 'turn_other' },
      { ...selector.turn, path: 'turns/other.md' },
      { ...selector.turn, bytes: b('changed') },
    ])
      expect(readImportedSourceEvidenceV1(value, { ...selector, turn })).not.toHaveProperty(
        'kind',
        'imported',
      )
    const liveFact = fixture().owner
    expect(patchFact(liveFact, { forgottenAt: AT })).not.toBe(liveFact)
    expect(inspectImportedSnapshotV1(value)).toEqual(before)
    expect(before).not.toHaveProperty('active')
  })
  it('09 reserves repeated historical events without writes or scheduling', () => {
    const { value } = restored(),
      q = { eventId: E, requestDigest: h('request') }
    expect(classifyImportedCaptureReservationV1(value, q)).toMatchObject({
      status: 'imported-history',
      write: 'none',
      schedule: 'none',
      authority: 'none',
    })
    expect(
      classifyImportedCaptureReservationV1(value, { ...q, requestDigest: h('other') }),
    ).toEqual({ status: 'conflict', code: 'capture_identity_conflict', authority: 'none' })
    expect(
      classifyImportedCaptureReservationV1(value, { ...q, eventId: 'event_' + '8'.repeat(32) }),
    ).toEqual({ status: 'unreserved', authority: 'none' })
    expect(classifyImportedCaptureReservationV1({ ...value, files: [] }, q).status).not.toBe(
      'unreserved',
    )
    expect(
      classifyImportedCaptureReservationV1(inspectImportedSnapshotV1(value), q).status,
    ).not.toBe('imported-history')
  })
  it('10 bounds descriptor-safe envelopes and intrinsic byte views without caller accessors', () => {
    const { value, selector } = restored()
    let calls = 0
    const getter = () => {
      calls++
      throw Error('accessor')
    }
    const evil = { ...value }
    Object.defineProperty(evil, 'files', { get: getter })
    bad(evil)
    const q = { ...selector }
    Object.defineProperty(q, 'turn', { get: getter })
    expect(readImportedSourceEvidenceV1(value, q)).not.toHaveProperty('kind', 'imported')
    const row = { ...value.files[0] }
    Object.defineProperty(row, 'bytes', { get: getter })
    bad({ ...value, files: [row, ...value.files.slice(1)] })
    const shadow = new Uint8Array(value.files[0].bytes)
    for (const k of ['buffer', 'byteLength', 'byteOffset', Symbol.iterator])
      Object.defineProperty(shadow, k, { get: getter })
    expect(
      inspectImportedSnapshotV1({
        ...value,
        files: [{ ...value.files[0], bytes: shadow }, ...value.files.slice(1)],
      }).status,
    ).toBe('validated-import-set')
    const detached = new Uint8Array(4)
    structuredClone(detached, { transfer: [detached.buffer] })
    for (const invalid of [
      new Uint8Array(new SharedArrayBuffer(4)),
      detached,
      new Uint8Array(4097),
    ]) {
      const v = structuredClone(value)
      v.files.find((f) => f.path.endsWith('/identity.json'))!.bytes = invalid
      bad(v)
    }
    bad({ ...value, files: new Array(L.blobs + 4) })
    bad({ ...value, files: [{ path: '../outside', bytes: b('x') }] })
    const tooLarge = structuredClone(value)
    tooLarge.files.find((f) => f.path.endsWith('/snapshot.json'))!.bytes = new Uint8Array(
      L.manifestBytes + 1,
    )
    bad(tooLarge)
    const reservation = { eventId: E, requestDigest: h('request') }
    Object.defineProperty(reservation, 'requestDigest', { get: getter })
    expect(classifyImportedCaptureReservationV1(value, reservation).status).not.toBe(
      'imported-history',
    )
    const nested = { ...selector.turn }
    Object.defineProperty(nested, 'id', { get: getter })
    expect(readImportedSourceEvidenceV1(value, { ...selector, turn: nested })).not.toHaveProperty(
      'kind',
      'imported',
    )
    const backing = new ArrayBuffer(8, { maxByteLength: 16 }),
      oob = new Uint8Array(backing, 4, 4)
    backing.resize(2)
    const v = structuredClone(value)
    v.files.find((f) => f.path.endsWith('/identity.json'))!.bytes = oob
    bad(v)
    const large = new Uint8Array(L.plan),
      root = '.portability/imports/' + value.snapshotId + '/'
    const overflow = Array.from({ length: Math.floor(L.totalBytes / L.plan) + 1 }, (_, i) => ({
      path: root + 'blobs/' + h('overflow' + i) + '.bin',
      bytes: large,
    }))
    expect(inspectImportedSnapshotV1({ ...value, files: overflow })).toMatchObject({
      status: 'corrupt',
      code: 'limit_exceeded',
    })
    expect(calls).toBe(0)
  })
  it('11 keeps journal-original revisions separate from snapshot-current history', () => {
    const { value, r } = restored(true),
      result = inspectImportedSnapshotV1(value)
    if (result.status !== 'validated-import-set') throw Error(result.code)
    const original = result.catalog.recordBindings.find((b) => b.slot === 'journal-original')!
    expect(original.path).toContain('/blobs/')
    expect(original.revision).toBe(h(fixture(true).birth))
    const current = result.catalog.recordBindings.find(
      (b) => b.id === original.id && b.slot === 'current',
    )!
    expect(current.revision).not.toBe(original.revision)
    expect(result.catalog.recordBindings.map((b) => b.slot)).toEqual(
      r.snapshot.records.map((r) => r.slot),
    )
    expect(parseCanonicalFact(OWNER, fixture(true).owner, new Date(AT)).active).toBe(false)
  })
  it('12 returns owned inert data and freshly verifies every call', () => {
    const { value, selector } = restored(),
      a = inspectImportedSnapshotV1(value)
    expect(a).toMatchObject({
      authority: 'none',
      review: 'required',
      processing: 'held-import-history',
      deletionFreshness: 'unknown',
      sourceEnumeration: 'unproven',
    })
    if (a.status !== 'validated-import-set') throw Error(a.code)
    a.catalog.origins[0].key = 'mutated'
    expect(inspectImportedSnapshotV1(value)).not.toEqual(a)
    const source = readImportedSourceEvidenceV1(value, selector)
    if (!('kind' in source) || source.kind !== 'imported') throw Error('source')
    source.capture.eventId = 'changed'
    expect(readImportedSourceEvidenceV1(value, selector)).toMatchObject({
      capture: { eventId: E },
      review: 'required',
    })
    value.files.find((f) => f.path.endsWith('/origin.json'))!.bytes[0] = 0
    expect(readImportedSourceEvidenceV1(value, selector)).not.toHaveProperty('kind', 'imported')
    expect(
      readImportedBatchEvidenceV1(value, { originKey: selector.originKey, batchId: 'b1' }),
    ).not.toHaveProperty('kind', 'imported-batch')
  })
})

import { verifyCanonicalSnapshotV2 } from '../../src/store/wallet-snapshot.js'
import type { CanonicalSnapshotV2 } from '../../src/store/wallet-snapshot-types.js'

// Independent unchanged-ADD recipe: original defaults/corrected fixtures stay untouched.
function unchangedAddImport(captureBearing: boolean) {
  const input = blank()
  const captured = captureBearing ? capture(input) : null
  const archiveId = captured ? A : 'legacy_unchanged_archive'
  if (!captured)
    put(
      input,
      'archive',
      'conversations/legacy-unchanged.md',
      b(md({ id: archiveId, projectId: P }, 'Retained source decision.')),
    )
  const proposed = {
    text: 'Keep the unchanged decision.',
    category: 'CONTEXT' as const,
    confidence: 'HIGH' as const,
    salience: { score: 0.5, tier: 'standard' as const, reason: 'fixture' },
  }
  const j: SessionJournal = {
    version: 1,
    id: captureBearing ? 'unchanged_capture_batch' : 'unchanged_legacy_batch',
    sourceDigest: h('unchanged source'),
    memberIds: [archiveId],
    projectId: P,
    timestamp: BEFORE,
    facts: [proposed],
    summaryUpdate: '',
    actions: [],
    completedAt: AT,
    ...(captured ? { automaticLineage: captured.lineage } : {}),
  }
  const operationId = operationIdentity(j, 0),
    factId = 'mem_' + operationId.slice(0, 32)
  const content = md(
    {
      ...(captured
        ? { automaticLineage: { ...captured.lineage, batchId: j.id, batchDigest: j.sourceDigest } }
        : {}),
      id: factId,
      projectId: P,
      category: proposed.category,
      confidence: proposed.confidence,
      salienceScore: 0.5,
      salienceTier: 'standard',
      source: j.id,
      operationId,
      createdAt: BEFORE,
      validFrom: BEFORE,
      invalidatedAt: null,
      expiresAt: null,
    },
    proposed.text,
  )
  j.actions = [
    {
      operationId,
      decision: {
        action: 'ADD',
        fact: { text: proposed.text, category: proposed.category, confidence: proposed.confidence },
      },
      replacement: { id: factId, content },
      applied: true,
    },
  ]
  put(input, 'fact', 'memories/' + factId + '.md', b(content))
  persistBatch(input, j)
  const projected = ready(input),
    wire = encodeCanonicalSnapshotV2(projected.snapshot)
  expect(verifyCanonicalSnapshotV2(wire, projected.payloads).status).toBe(
    'intact-closed-supplied-set',
  )
  const planned = planFreshSnapshotRestoreV2(wire, projected.payloads, restoreOptions)
  expect(planned.status).toBe('planned-paused')
  if (planned.status !== 'planned-paused') throw Error(planned.code)
  const records = projected.snapshot.records.filter((r) => r.ref.id === factId)
  expect(records).toHaveLength(2)
  expect(new Set(records.map((r) => r.slot))).toEqual(new Set(['current', 'journal-original']))
  expect(records[0].ref).toEqual(records[1].ref)
  expect(records[0].body).toEqual(records[1].body)
  const value: ImportSetInputV1 = {
    targetDataWalletId: restoreOptions.targetDataWalletId,
    snapshotId: projected.snapshot.snapshot.id,
    files: planned.files.filter((f) => f.path.startsWith('.portability/')),
  }
  return {
    value,
    projected,
    planned,
    records,
    factId,
    batchId: j.id,
    originKey: projected.snapshot.snapshot.originKey,
    content,
  }
}
function expectUnchangedSlots(x: ReturnType<typeof unchangedAddImport>): void {
  const inspected = inspectImportedSnapshotV1(x.value)
  expect.soft(inspected.status).toBe('validated-import-set')
  if (inspected.status !== 'validated-import-set') return
  const bindings = inspected.catalog.recordBindings.filter((r) => r.id === x.factId)
  expect(bindings).toHaveLength(2)
  expect(bindings).toEqual(
    x.records.map((r) => ({
      ...r.ref,
      path:
        r.slot === 'current'
          ? 'memories/' + x.factId + '.md'
          : '.portability/imports/' + x.value.snapshotId + '/blobs/' + h(x.content) + '.bin',
      slot: r.slot,
    })),
  )
  expect(new Set(bindings.map((r) => r.path)).size).toBe(2)
  expect(inspected).toMatchObject({
    authority: 'none',
    review: 'required',
    processing: 'held-import-history',
    deletionFreshness: 'unknown',
  })
}
describe('C1 verified snapshot-slot identity', () => {
  it('13 C1 accepts unchanged legacy ADD in current and journal-original slots', () => {
    const x = unchangedAddImport(false)
    expectUnchangedSlots(x)
    expect
      .soft(readImportedBatchEvidenceV1(x.value, { originKey: x.originKey, batchId: x.batchId }))
      .toMatchObject({
        kind: 'imported-batch',
        batch: x.projected.snapshot.batches[0],
        authority: 'none',
        review: 'required',
        processing: 'held-import-history',
      })
    expect
      .soft(
        classifyImportedCaptureReservationV1(x.value, {
          eventId: 'event_' + '8'.repeat(32),
          requestDigest: h('request'),
        }),
      )
      .toEqual({ status: 'unreserved', authority: 'none' })
  })
  it('14 C1 preserves unchanged capture ADD source evidence and event reservations', () => {
    const x = unchangedAddImport(true)
    expectUnchangedSlots(x)
    const turn = x.planned.files.find((f) => f.path === 'turns/events/' + T + '.md')
    if (!turn) throw Error('missing fixture turn')
    expect
      .soft(
        readImportedSourceEvidenceV1(x.value, {
          originKey: x.originKey,
          eventId: E,
          turn: { id: T, path: turn.path, bytes: turn.bytes },
        }),
      )
      .toMatchObject({
        kind: 'imported',
        capture: x.projected.snapshot.captures[0],
        authority: 'none',
        review: 'required',
        processing: 'held-import-history',
      })
    expect
      .soft(readImportedBatchEvidenceV1(x.value, { originKey: x.originKey, batchId: x.batchId }))
      .toMatchObject({ kind: 'imported-batch', batch: x.projected.snapshot.batches[0] })
    expect
      .soft(
        classifyImportedCaptureReservationV1(x.value, { eventId: E, requestDigest: h('request') }),
      )
      .toMatchObject({
        status: 'imported-history',
        write: 'none',
        schedule: 'none',
        authority: 'none',
      })
    expect
      .soft(
        classifyImportedCaptureReservationV1(x.value, {
          eventId: E,
          requestDigest: h('conflicting'),
        }),
      )
      .toEqual({ status: 'conflict', code: 'capture_identity_conflict', authority: 'none' })
  })
  it('15 C1 still refuses duplicate same-slot identities and path or origin corruption', () => {
    const x = unchangedAddImport(true)
    const refuseSnapshot = (
      change: (s: CanonicalSnapshotV2) => void,
      expectedCode?: string,
    ): void => {
      const s = structuredClone(x.projected.snapshot)
      change(s)
      s.counts.records = s.records.length
      const wire = encodeCanonicalSnapshotV2(s)
      const upstream = verifyCanonicalSnapshotV2(wire, x.projected.payloads)
      expect(upstream.status).not.toBe('intact-closed-supplied-set')
      if (expectedCode) expect(upstream).toMatchObject({ code: expectedCode })
      const value = structuredClone(x.value),
        manifest = value.files.find((f) => f.path.endsWith('/snapshot.json'))
      if (!manifest) throw Error('missing fixture manifest')
      manifest.bytes = wire
      // Accepted closure rejects first; this is not isolated inner-catalog-guard coverage.
      expect(inspectImportedSnapshotV1(value)).toEqual(upstream)
    }
    refuseSnapshot((s) => {
      const r = s.records.find((r) => r.slot === 'current' && r.ref.id === x.factId)
      if (!r) throw Error('fixture current')
      s.records.push({ ...r, originalPath: 'memories/zz_wrong.md' })
    }, 'duplicate_identity')
    refuseSnapshot((s) => {
      const r = s.records.find((r) => r.slot === 'journal-original' && r.ref.id === x.factId)
      if (!r) throw Error('fixture original')
      s.records.push({ ...r, scope: 'legacy-unknown' })
    }, 'duplicate_identity')
    refuseSnapshot((s) => {
      const r = s.records.find((r) => r.slot === 'current' && r.ref.id === x.factId)
      if (!r) throw Error('fixture path')
      r.originalPath = 'turns/events/' + T + '.md'
    })
    refuseSnapshot((s) => {
      s.records[0].ref.originKey = 'snapshot:s_' + '9'.repeat(32)
    })
    // Caller-supplied slots never enter the exact on-disk origin schema.
    bad(
      changeOrigin(x.value, (o) => {
        ;(o.recordBindings as Record<string, unknown>[])[0].slot = 'journal-original'
      }),
    )
  })
})
