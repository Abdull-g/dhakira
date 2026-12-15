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
import {
  encodeCanonicalSnapshotV2,
  verifyCanonicalSnapshotV2,
} from '../../src/store/wallet-snapshot.js'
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
function rejected(input: CanonicalSourceSetV2): void {
  const r = projectCanonicalSnapshotV2(input)
  expect(r.status).not.toBe('ready')
  expect(r).not.toHaveProperty('payloads')
  expect(r).not.toHaveProperty('snapshot')
}
function tamperJson(
  input: CanonicalSourceSetV2,
  role: SourceRole,
  change: (v: Record<string, unknown>) => void,
  index = 0,
): void {
  const row = input.artifacts[role][index]
  const obj = JSON.parse(raw(row.bytes))
  change(obj)
  row.bytes = json(obj)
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

describe('actual canonical snapshot projection and history', () => {
  it('01 roundtrips nonempty source batch and independent owner correction with exact current bytes', () => {
    const x = fixture(),
      r = ready(x.input),
      wire = encodeCanonicalSnapshotV2(r.snapshot)
    expect(verifyCanonicalSnapshotV2(wire, r.payloads).status).toBe('intact-closed-supplied-set')
    const plan = planFreshSnapshotRestoreV2(wire, r.payloads, restoreOptions)
    expect(plan.status).toBe('planned-paused')
    if (plan.status !== 'planned-paused') throw Error('plan')
    for (const row of [
      ...x.input.artifacts.turn,
      ...x.input.artifacts.fact,
      ...x.input.artifacts.policy,
    ])
      expect(plan.files.find((f) => f.path === row.originalPath)?.bytes).toEqual(row.bytes)
    expect(parseCanonicalFact(OWNER, x.owner, new Date(AT)).active).toBe(true)
    expect(r.snapshot.records.find((f) => f.slot === 'journal-original')?.ref.revision).toBe(
      h(x.birth),
    )
    expect(r.snapshot.captures[0].sourceSessionId).toBe('native:orders-1')
    expect(r.snapshot.batches[0].completion?.dependencies[0].revision).toBe(h(x.birth))
    expect(plan.activation).toBe('blocked')
  })
  it('02 preserves retired owner correction and historical operations despite later source control ownership', () => {
    const x = fixture(true),
      r = ready(x.input)
    expect(parseCanonicalFact(OWNER, x.owner, new Date(AT)).active).toBe(false)
    expect(r.snapshot.controls.filter((c) => c.ref.kind === 'operation')).toHaveLength(2)
    const state = JSON.parse(raw(x.input.artifacts['lifecycle-state'][0].bytes))
    expect(state.suppressedTurns[T].operationId).toBe(RET)
    expect(state.ownerClaims).toEqual({})
    expect(r.snapshot.records.filter((r) => r.ref.id === OWNER)).toHaveLength(1)
    expect(r.snapshot.records.find((r) => r.ref.id === OWNER)?.ref.revision).toBe(h(x.owner))
    expect(r.snapshot.batches[0].completion?.dependencies[0].revision).not.toBe(
      r.snapshot.records.find((r) => r.ref.id === x.f && r.slot === 'current')?.ref.revision,
    )
  })
  it('03 removes raw embedded plans config hooks summaries and derived content without mutating inputs; scans decoded outgoing secrets', () => {
    const x = fixture(),
      before = Object.values(x.input.artifacts)
        .flat()
        .map((r) => h(raw(r.bytes))),
      r = ready(x.input)
    const all =
      raw(encodeCanonicalSnapshotV2(r.snapshot)) + r.payloads.map((p) => raw(p.bytes)).join('\n')
    for (const token of [
      'RAW_ONLY_SENTINEL',
      'CONFIG_SENTINEL',
      'HOOK_SENTINEL',
      'RAW_SUMMARY_SENTINEL',
      'CACHE_SENTINEL',
    ])
      expect(all).not.toContain(token)
    expect(
      Object.values(x.input.artifacts)
        .flat()
        .map((r) => h(raw(r.bytes))),
    ).toEqual(before)
    const secret = blank()
    put(secret, 'fact', 'memories/secret.md', b(md({ id: 'secret' }, 'sk-' + 'q'.repeat(24))))
    expect(projectCanonicalSnapshotV2(secret)).toMatchObject({ code: 'known_secret_present' })
    const opFixture = fixture()
    const op = opFixture.correction
    op.preview.replacement = 'sk-' + 'q'.repeat(24)
    op.preview.previewDigest = digest(op)
    opFixture.input.artifacts['lifecycle-operation'][0].bytes = json(op)
    opFixture.input.artifacts.fact[1].bytes = b(replacementContent(op, OWNER))
    expect(projectCanonicalSnapshotV2(opFixture.input)).toMatchObject({
      code: 'known_secret_present',
    })

    const escaped = fixture()
    escaped.correction.preview.warnings = ['sk-' + 'q'.repeat(24)]
    escaped.correction.preview.previewDigest = digest(escaped.correction)
    escaped.input.artifacts['lifecycle-operation'][0].bytes = b(
      JSON.stringify(escaped.correction).replaceAll('q', '\u0071'),
    )
    expect(projectCanonicalSnapshotV2(escaped.input)).toMatchObject({
      code: 'known_secret_present',
    })
    const compact = fixture().input
    for (const role of [
      'lifecycle-operation',
      'lifecycle-state',
      'policy',
      'lineage-registry',
      'lineage-fence',
    ] as const)
      for (const row of compact.artifacts[role])
        row.bytes = b(JSON.stringify(JSON.parse(raw(row.bytes))))
    const fenceHash = h(raw(compact.artifacts['lineage-fence'][0].bytes))
    tamperJson(compact, 'lineage-registry', (v) => {
      ;(Object.values(v.entries as object)[0] as { fenceHash: string }).fenceHash = fenceHash
    })
    ready(compact)
  })
  it('04 requires both raw acknowledgments and keeps original completion bytes without credentials or replay', () => {
    const x = fixture()
    x.input.mode = backup
    const r = ready(x.input)
    expect(r.snapshot.captures[0].proof).toBe('original-completion-bytes')
    for (const original of [
      ...x.input.artifacts['capture-plan'],
      ...x.input.artifacts.archive,
      ...x.input.artifacts['capture-marker'],
    ])
      expect(r.payloads.some((p) => h(raw(p.bytes)) === h(raw(original.bytes)))).toBe(true)
    const all = r.payloads.map((p) => raw(p.bytes)).join('\n')
    expect(all).toContain('RAW_ONLY_SENTINEL')
    for (const s of ['CONFIG_SENTINEL', 'HOOK_SENTINEL', 'RAW_SUMMARY_SENTINEL', 'CACHE_SENTINEL'])
      expect(all).not.toContain(s)
    expect(r.snapshot.batches[0].replay).toBe('never')
    for (const key of ['acknowledgment', 'rawAcknowledgment']) {
      const bad = fixture().input
      bad.mode = { ...backup, [key]: 'no' } as Mode
      rejected(bad)
    }
  })
  it('05 supports archive-only turn-only and ordinary unenriched completed captures', () => {
    for (const kinds of [['archive'], ['turn'], ['archive', 'turn']] as ('archive' | 'turn')[][]) {
      const x = blank()
      capture(x, kinds)
      const r = ready(x)
      expect(r.snapshot.captures[0].outputs.map((o) => o.kind)).toEqual(kinds)
      expect(r.snapshot.batches).toEqual([])
      expect(r.snapshot.absent).toContain('registry')
      expect(r.snapshot.records).toHaveLength(kinds.includes('turn') ? 1 : 0)
    }
  })
  it('06 refuses missing modified originals and duplicate capture association before portable omission', () => {
    for (const role of ['capture-plan', 'capture-marker', 'archive', 'turn'] as const) {
      const x = fixture().input
      x.artifacts[role] = []
      rejected(x)
      const y = fixture().input
      y.artifacts[role][0].bytes = b(raw(y.artifacts[role][0].bytes) + 'changed')
      rejected(y)
    }
    const x = fixture().input
    x.artifacts['capture-plan'].push({ ...x.artifacts['capture-plan'][0] })
    rejected(x)
  })
  it('07 binds journal identity action index birth bytes and ordered complete dependencies', () => {
    for (const mutation of [
      (j: SessionJournal) => {
        j.id = 'other'
      },
      (j: SessionJournal) => {
        j.sourceDigest = h('changed')
      },
      (j: SessionJournal) => {
        j.actions[0].operationId = h('wrong')
      },
      (j: SessionJournal) => {
        if (j.actions[0].replacement) j.actions[0].replacement.content += 'wrong'
      },
    ]) {
      const x = fixture()
      mutation(x.j)
      x.input.artifacts['extraction-journal'][0].bytes = json(x.j)
      rejected(x.input)
    }
    const r = ready(fixture().input),
      s = structuredClone(r.snapshot)
    s.batches[0].completion!.dependencies = []
    expect(verifyCanonicalSnapshotV2(encodeCanonicalSnapshotV2(s), r.payloads).status).not.toBe(
      'intact-closed-supplied-set',
    )
    const q = structuredClone(r.snapshot)
    q.records.find((r) => r.slot === 'journal-original')!.ref.revision = h('wrong')
    expect(verifyCanonicalSnapshotV2(encodeCanonicalSnapshotV2(q), r.payloads).status).not.toBe(
      'intact-closed-supplied-set',
    )
    expect(r.snapshot.captures[0].outputs.map((o) => o.kind)).toEqual(['archive', 'turn'])
    expect(r.snapshot.batches[0].lineage?.captureSources[0].turns[0].id).toBe(T)

    const multi = blank(),
      cap = capture(multi, ['archive', 'turn'], true)
    const empty: SessionJournal = {
      version: 1,
      id: 'ordered',
      sourceDigest: h('ordered'),
      memberIds: [A],
      projectId: P,
      timestamp: BEFORE,
      facts: [],
      summaryUpdate: '',
      actions: [],
      completedAt: BEFORE,
      automaticLineage: cap.lineage,
    }
    persistBatch(multi, empty)
    const ordered = ready(multi)
    expect(ordered.snapshot.batches[0].lineage?.captureSources[0].turns.map((t) => t.id)).toEqual([
      T,
      'turn_' + 'f'.repeat(32),
    ])
    const reversed = structuredClone(ordered.snapshot)
    reversed.batches[0].lineage!.captureSources[0].turns.reverse()
    expect(
      verifyCanonicalSnapshotV2(encodeCanonicalSnapshotV2(reversed), ordered.payloads),
    ).toMatchObject({ code: 'stale_ref' })
    for (const action of ['UPDATE', 'INVALIDATE'] as const) {
      const x = fixture()
      const predecessor = md({ id: 'predecessor', projectId: P }, 'Earlier belief.')
      const f = x.j.facts[0],
        a = x.j.actions[0]
      a.decision = {
        action,
        fact: { text: f.text, category: f.category, confidence: f.confidence },
        targetId: 'predecessor',
        target: { id: 'predecessor', projectId: P, version: h(predecessor) },
      }
      a.replacement!.content = patchFact(x.birth, { supersedes: 'predecessor' })
      x.input.artifacts.fact = [
        { originalPath: 'memories/' + x.f + '.md', bytes: b(a.replacement!.content) },
        {
          originalPath: 'memories/predecessor.md',
          bytes: b(
            patchFact(predecessor, {
              invalidatedAt: AT,
              supersededBy: x.f,
              retiredByOperation: a.operationId,
              retiredFromVersion: h(predecessor),
            }),
          ),
        },
      ]
      x.input.artifacts['lifecycle-operation'] = []
      x.input.artifacts['lifecycle-state'] = []
      persistBatch(x.input, x.j)
      const result = ready(x.input)
      expect(result.snapshot.batches[0].actions[0].target?.version).toBe(h(predecessor))
      expect(result.snapshot.records.some((r) => r.ref.revision === h(predecessor))).toBe(false)
      const stale = structuredClone(result.snapshot)
      stale.batches[0].actions[0].target!.version = h('not-the-authorized-version')
      expect(
        verifyCanonicalSnapshotV2(encodeCanonicalSnapshotV2(stale), result.payloads).status,
      ).not.toBe('intact-closed-supplied-set')
    }
  })
  it('08 distinguishes completed zero facts and NOOP and never exports proposed or reason prose', () => {
    const outcomes = []
    for (const noop of [false, true]) {
      const x = blank(),
        cap = capture(x)
      const target = md({ id: 'existing', projectId: P }, 'Already known.')
      put(x, 'fact', 'memories/existing.md', b(target))
      const j: SessionJournal = {
        version: 1,
        id: 'empty_batch',
        sourceDigest: h('empty'),
        memberIds: [A],
        projectId: P,
        timestamp: BEFORE,
        facts: noop
          ? [
              {
                text: 'PROPOSED_SENTINEL',
                category: 'CONTEXT',
                confidence: 'HIGH',
                salience: { score: 0.5, tier: 'standard', reason: 'why' },
              },
            ]
          : [],
        summaryUpdate: 'SUMMARY_SENTINEL',
        actions: [],
        completedAt: BEFORE,
        automaticLineage: cap.lineage,
      }
      if (noop)
        j.actions = [
          {
            operationId: operationIdentity(j, 0),
            decision: {
              action: 'NOOP',
              reason: 'NOOP_SENTINEL',
              target: { id: 'existing', projectId: P, version: h(target) },
            },
            applied: true,
          },
        ]
      persistBatch(x, j)
      const r = ready(x)
      expect(r.snapshot.batches[0].completion?.noop).toBe(noop)
      expect(r.snapshot.batches[0].completion?.dependencies).toEqual([])
      const wire = raw(encodeCanonicalSnapshotV2(r.snapshot))
      expect(wire).not.toContain('PROPOSED_SENTINEL')
      expect(wire).not.toContain('NOOP_SENTINEL')
      outcomes.push(r.snapshot.batches[0].completion?.seal)
    }
    expect(outcomes[0]).not.toBe(outcomes[1])
  })
  it('09 requires positive enrollment roots exact fence hashes and no orphan or pending fences', () => {
    for (const role of ['lineage-registry', 'lineage-fence', 'extraction-journal'] as const) {
      const x = fixture().input
      x.artifacts[role] = []
      rejected(x)
    }
    const x = fixture().input
    tamperJson(x, 'lineage-registry', (r) => {
      ;(Object.values(r.entries as object)[0] as { fenceHash: string | null }).fenceHash = null
    })
    expect(projectCanonicalSnapshotV2(x)).toMatchObject({ status: 'pending' })
    const y = fixture().input
    tamperJson(y, 'lineage-registry', (r) => {
      ;(Object.values(r.entries as object)[0] as { fenceHash: string }).fenceHash = h('bad')
    })
    rejected(y)
    const z = fixture().input
    tamperJson(z, 'lineage-fence', (r) => {
      r.status = 'pending'
      delete r.seal
      delete r.noop
      delete r.dependencies
    })
    expect(projectCanonicalSnapshotV2(z)).toMatchObject({ status: 'pending' })
  })
  it('10 permits recognized historical lifecycle deltas but forbids immutable birth drift', () => {
    const x = fixture().input
    x.artifacts.fact[0].bytes = b(patchFact(raw(x.artifacts.fact[0].bytes), { forgottenAt: AT }))
    ready(x)
    for (const patch of [
      { category: 'IDENTITY' },
      { projectId: 'explicit:other' },
      { authority: 'owner-confirmed' },
      { source: 'other' },
      {
        automaticLineage: {
          schemaVersion: 1,
          precision: 'batch-input',
          provenanceStatus: 'legacy',
          captureSources: [],
          batchId: 'b1',
          batchDigest: h('source'),
        },
      },
    ]) {
      const y = fixture().input
      y.artifacts.fact[0].bytes = b(patchFact(raw(y.artifacts.fact[0].bytes), patch))
      rejected(y)
    }
    const y = fixture().input
    y.artifacts.fact[0].bytes = b(
      raw(y.artifacts.fact[0].bytes).replace('Use SQLite for orders.', 'Use Redis for orders.'),
    )
    rejected(y)

    const formatted = fixture().input
    formatted.artifacts.fact[1].bytes = b(
      raw(formatted.artifacts.fact[1].bytes).replace('confidence: HIGH', 'confidence: "HIGH"'),
    )
    rejected(formatted)
  })
  it('11 validates typed exact-body ancestry retirement bridges and rejects cycles stale revisions wrong scope body and excess depth', () => {
    const build = () => {
      const x = blank(),
        body = 'Exactly the same statement.',
        p1 = md({ id: 'p1', projectId: P }, body),
        p2 = md({ id: 'p2', projectId: P }, body),
        edges = [
          { id: 'p1', projectId: P, version: h(p1) },
          { id: 'p2', projectId: P, version: h(p2) },
        ],
        op = h(JSON.stringify({ policy: 'exact-body-v1', targets: edges }))
      const child = md(
        {
          id: 'joined',
          projectId: P,
          operationId: op,
          consolidated: true,
          consolidationPolicy: 'exact-body-v1',
          consolidationSources: edges,
        },
        body,
      )
      put(x, 'fact', 'memories/joined.md', b(child))
      put(
        x,
        'fact',
        'memories/p1.md',
        b(
          patchFact(p1, {
            invalidatedAt: AT,
            retiredByOperation: op,
            retiredFromVersion: h(p1),
            supersededBy: 'joined',
          }),
        ),
      )
      put(x, 'fact', 'memories/p2.md', b(p2))
      return x
    }
    ready(build())
    for (const patch of [
      { projectId: 'explicit:other' },
      {
        consolidationSources: [
          { id: 'joined', projectId: P, version: h('x') },
          { id: 'p2', projectId: P, version: h('x') },
        ],
      },
    ]) {
      const x = build()
      x.artifacts.fact[0].bytes = b(patchFact(raw(x.artifacts.fact[0].bytes), patch))
      rejected(x)
    }
    const x = build()
    x.artifacts.fact[2].bytes = b(
      raw(x.artifacts.fact[2].bytes).replace('Exactly the same statement.', 'different'),
    )
    rejected(x)
    const stale = build()
    stale.artifacts.fact[1].bytes = b(
      patchFact(raw(stale.artifacts.fact[1].bytes), { retiredFromVersion: h('wrong') }),
    )
    rejected(stale)
    const deep = blank()
    let refs: { id: string; projectId: string; version: string }[] = []
    for (let level = 10; level >= 0; level--) {
      const next = []
      for (let k = 0; k < 2; k++) {
        const ident = 'n' + level + '_' + k,
          content = md(
            {
              id: ident,
              projectId: P,
              ...(refs.length
                ? { consolidationPolicy: 'exact-body-v1', consolidationSources: refs }
                : {}),
            },
            'same',
          )
        put(deep, 'fact', 'memories/' + ident + '.md', b(content))
        next.push({ id: ident, projectId: P, version: h(content) })
      }
      refs = next
    }
    expect(projectCanonicalSnapshotV2(deep)).toMatchObject({ code: 'limit_exceeded' })

    // All individual retirement bridges resolve; only the whole ancestry walk detects this cycle.
    const cyclic = blank(),
      leafC = md({ id: 'leaf_c', projectId: P }, 'same'),
      leafD = md({ id: 'leaf_d', projectId: P }, 'same'),
      opA = h('op-a'),
      opB = h('op-b'),
      versionA = h('birth-a'),
      versionB = h('birth-b')
    const cycleA = md(
      {
        id: 'cycle_a',
        projectId: P,
        operationId: opA,
        consolidationPolicy: 'exact-body-v1',
        consolidationSources: [
          { id: 'cycle_b', projectId: P, version: versionB },
          { id: 'leaf_c', projectId: P, version: h(leafC) },
        ],
        invalidatedAt: AT,
        supersededBy: 'cycle_b',
        retiredByOperation: opB,
        retiredFromVersion: versionA,
      },
      'same',
    )
    const cycleB = md(
      {
        id: 'cycle_b',
        projectId: P,
        operationId: opB,
        consolidationPolicy: 'exact-body-v1',
        consolidationSources: [
          { id: 'cycle_a', projectId: P, version: versionA },
          { id: 'leaf_d', projectId: P, version: h(leafD) },
        ],
        invalidatedAt: AT,
        supersededBy: 'cycle_a',
        retiredByOperation: opA,
        retiredFromVersion: versionB,
      },
      'same',
    )
    for (const [ident, content] of [
      ['cycle_a', cycleA],
      ['cycle_b', cycleB],
      ['leaf_c', leafC],
      ['leaf_d', leafD],
    ])
      put(cyclic, 'fact', 'memories/' + ident + '.md', b(content))
    expect(projectCanonicalSnapshotV2(cyclic)).toMatchObject({ code: 'limit_exceeded' })
  })
  it('12 rejects fabricated owner truth missing operations stale selected sources and formatter drift', () => {
    for (const variant of ['missing', 'source', 'format', 'authority']) {
      const x = fixture()
      if (variant === 'missing') x.input.artifacts['lifecycle-operation'] = []
      if (variant === 'source')
        x.input.artifacts.turn[0].bytes = b(raw(x.input.artifacts.turn[0].bytes) + 'changed')
      if (variant === 'format')
        x.input.artifacts.fact[1].bytes = b(
          raw(x.input.artifacts.fact[1].bytes).replace(
            'transactions matter.',
            'transactions do not matter.',
          ),
        )
      if (variant === 'authority')
        x.input.artifacts.fact[1].bytes = b(
          patchFact(raw(x.input.artifacts.fact[1].bytes), { ownerConfirmed: false }),
        )
      rejected(x.input)
    }
  })
  it('13 refuses prepared applying unindexed operations incomplete journals and corrupt controls without partial payloads', () => {
    for (const status of ['prepared', 'applying']) {
      const x = fixture()
      x.correction.status = status as Plan['status']
      delete x.correction.receipt
      x.input.artifacts['lifecycle-operation'][0].bytes = json(x.correction)
      expect(projectCanonicalSnapshotV2(x.input)).toMatchObject({ status: 'pending' })
    }
    const x = fixture()
    x.j.completedAt = null
    x.j.actions[0].applied = false
    x.input.artifacts['extraction-journal'][0].bytes = json(x.j)
    expect(projectCanonicalSnapshotV2(x.input)).toMatchObject({ status: 'pending' })
    const y = fixture().input
    tamperJson(y, 'lifecycle-state', (s) => {
      s.pending = [OP]
    })
    expect(projectCanonicalSnapshotV2(y)).toMatchObject({ status: 'pending' })
    const z = fixture().input
    z.artifacts['lifecycle-state'][0].bytes = b('{broken')
    rejected(z)
  })
  it('14 preserves exact or missing recall consent separately from historical privacy and generation-separated progress', () => {
    const x = fixture(),
      r = ready(x.input)
    expect(r.snapshot.privacy).toMatchObject({
      sourcePaused: false,
      sourceGeneration: '2'.repeat(32),
      receipts: 'omitted',
      observation: 'historical-not-authority',
    })
    expect(r.snapshot.progress.generations.map((g) => g.processedConversationIds)).toEqual([
      [A],
      ['legacy_next'],
    ])
    expect(r.snapshot.progress.generations[0].privacy).toBe(null)
    const y = fixture().input
    y.artifacts.policy = []
    const out = ready(y)
    expect(out.snapshot.absent).toContain('policy')
    const p = planFreshSnapshotRestoreV2(
      encodeCanonicalSnapshotV2(out.snapshot),
      out.payloads,
      restoreOptions,
    )
    expect(p.status).toBe('planned-paused')
    if (p.status === 'planned-paused')
      expect(p.files.some((f) => f.path === '.lifecycle/policy.json')).toBe(false)
    const bad = fixture().input
    tamperJson(bad, 'policy', (v) => {
      v.localOnly = true
    })
    expect(projectCanonicalSnapshotV2(bad)).toMatchObject({ code: 'unsupported_metadata' })
  })
  it('15 keeps global fingerprint legacy and mixed provenance unknown without guessed source linkage', () => {
    const x = blank()
    for (const [ident, scope] of [
      ['global_fact', 'global'],
      ['fingerprint', 'fp:abc'],
      ['ordinary', 'explicit:orders'],
    ])
      put(
        x,
        'fact',
        'memories/' + ident + '.md',
        b(md({ id: ident, projectId: scope, source: 'ambiguous+source' }, 'retained')),
      )
    put(
      x,
      'archive',
      'conversations/old/history.md',
      b(md({ id: 'legacy_archive' }, 'unverified history')),
    )
    put(
      x,
      'turn',
      'turns/2026-10-30/legacy.md',
      b(
        md(
          { id: 'legacy_turn', sessionId: 'legacy_session', timestamp: BEFORE, tool: 'codex' },
          '## User\nAn old question.\n\n## Assistant\nA retained answer.',
        ),
      ),
    )
    const r = ready(x)
    expect(r.snapshot.records.filter((r) => r.scope === 'legacy-unknown')).toHaveLength(3)
    expect(r.snapshot.records.every((r) => r.provenance === 'unknown')).toBe(true)
    expect(r.snapshot.legacyArchives[0].provenance).toBe('unknown')
    const mixed = fixture()
    mixed.j.automaticLineage!.provenanceStatus = 'mixed'
    mixed.j.memberIds.push('legacy_archive')
    put(
      mixed.input,
      'archive',
      'conversations/old.md',
      b(md({ id: 'legacy_archive', projectId: P }, 'unknown')),
    )
    const replacement = mixed.j.actions[0].replacement!
    replacement.content = patchFact(replacement.content, {
      automaticLineage: {
        ...mixed.j.automaticLineage,
        batchId: mixed.j.id,
        batchDigest: mixed.j.sourceDigest,
      },
    })
    mixed.input.artifacts.fact = [
      { originalPath: 'memories/' + replacement.id + '.md', bytes: b(replacement.content) },
    ]
    mixed.input.artifacts['lifecycle-operation'] = []
    mixed.input.artifacts['lifecycle-state'] = []
    persistBatch(mixed.input, mixed.j)
    const result = ready(mixed.input)
    expect(result.snapshot.batches[0].lineage?.provenanceStatus).toBe('mixed')
    expect(result.snapshot.captures).toHaveLength(1)
    const missing = blank()
    put(missing, 'archive', 'conversations/noid.md', b(md({ tool: 'codex' }, 'unknown')))
    rejected(missing)
  })
})

// R1/R2 repairs: supplied bytes, no native wallet or imported test helpers.
function repairLegacyBatch(scope: string | null = P): CanonicalSourceSetV2 {
  const input = blank()
  put(
    input,
    'archive',
    'conversations/legacy.md',
    b(
      md(
        {
          id: 'legacy_archive',
          ...(scope === null ? {} : { projectId: scope }),
        },
        'Retained archive.',
      ),
    ),
  )
  const scored = {
    text: 'A retained decision.',
    category: 'CONTEXT' as const,
    confidence: 'HIGH' as const,
    salience: { score: 0.5, tier: 'standard' as const, reason: 'fixture' },
  }
  const j: SessionJournal = {
    version: 1,
    id: 'repair_batch',
    sourceDigest: h('repair source'),
    memberIds: ['legacy_archive'],
    projectId: P,
    timestamp: AT,
    facts: [scored],
    summaryUpdate: '',
    actions: [],
    completedAt: AT,
  }
  const operationId = operationIdentity(j, 0),
    ident = 'mem_' + operationId.slice(0, 32)
  const content = md(
    {
      id: ident,
      projectId: P,
      category: scored.category,
      confidence: scored.confidence,
      salienceScore: 0.5,
      salienceTier: 'standard',
      source: j.id,
      operationId,
      createdAt: AT,
      validFrom: AT,
      invalidatedAt: null,
      expiresAt: null,
    },
    scored.text,
  )
  j.actions = [
    {
      operationId,
      decision: {
        action: 'ADD',
        fact: {
          text: scored.text,
          category: scored.category,
          confidence: scored.confidence,
        },
      },
      replacement: { id: ident, content },
      applied: true,
    },
  ]
  put(input, 'fact', 'memories/' + ident + '.md', b(content))
  persistBatch(input, j)
  return input
}
function repairWireIntegrity(r: Extract<ProjectionResult, { status: 'ready' }>): void {
  expect(r.payloads).toHaveLength(r.snapshot.blobs.length)
  for (const blob of r.snapshot.blobs) {
    const payload = r.payloads.find((p) => p.path === 'blobs/' + blob.sha256 + '.bin')
    if (!payload) throw Error('Missing regression payload')
    expect(payload.bytes.byteLength).toBe(blob.bytes)
    expect(h(raw(payload.bytes))).toBe(blob.sha256)
  }
  expect(r.snapshot.counts.bytes).toBe(r.snapshot.blobs.reduce((n, blob) => n + blob.bytes, 0))
}
function repairBaseline(r: Extract<ProjectionResult, { status: 'ready' }>): void {
  repairWireIntegrity(r)
  const wire = encodeCanonicalSnapshotV2(r.snapshot)
  expect(verifyCanonicalSnapshotV2(wire, r.payloads).status).toBe('intact-closed-supplied-set')
  expect(planFreshSnapshotRestoreV2(wire, r.payloads, restoreOptions).status).toBe('planned-paused')
}
it('R1 binds every journal-original slot and action to the complete origin-kind-id-revision Ref', () => {
  const baseline = ready(fixture().input)
  repairBaseline(baseline)
  const foreign = 'snapshot:s_' + '9'.repeat(32)
  for (const retainOriginal of [false, true]) {
    const snapshot = structuredClone(baseline.snapshot)
    snapshot.origins.push({ key: foreign, sourceWalletId: null })
    const history = snapshot.records.find((r) => r.slot === 'journal-original')
    if (!history) throw Error('Missing baseline history')
    if (retainOriginal) {
      snapshot.records.push({
        ...structuredClone(history),
        ref: { ...history.ref, originKey: foreign },
      })
      snapshot.counts.records++
    } else history.ref.originKey = foreign
    const changed = { ...baseline, snapshot }
    repairWireIntegrity(changed)
    const wire = encodeCanonicalSnapshotV2(snapshot)
    expect(verifyCanonicalSnapshotV2(wire, baseline.payloads)).toMatchObject({
      status: 'corrupt',
      code: 'missing_ref',
    })
    const plan = planFreshSnapshotRestoreV2(wire, baseline.payloads, restoreOptions)
    expect(plan).toMatchObject({ status: 'corrupt', code: 'missing_ref' })
    expect(plan).not.toHaveProperty('files')
  }
  repairBaseline(baseline)
})
it('R2 rejects known cross-project archive members before omission and in available wire evidence', () => {
  for (const scope of [P, null, 'global', 'fp:unknown', 'unrecognized-origin']) {
    const accepted = ready(repairLegacyBatch(scope))
    repairBaseline(accepted)
    expect(accepted.snapshot.legacyArchives[0].provenance).toBe('unknown')
  }
  const bad = repairLegacyBatch('explicit:other')
  expect(projectCanonicalSnapshotV2(bad)).toEqual({
    status: 'corrupt',
    code: 'scope_mismatch',
    ids: [],
  })
  const secondMember = repairLegacyBatch()
  put(
    secondMember,
    'archive',
    'conversations/other.md',
    b(
      md(
        {
          id: 'other_archive',
          projectId: 'explicit:other',
        },
        'Different project.',
      ),
    ),
  )
  tamperJson(secondMember, 'extraction-journal', (j) => {
    ;(j.memberIds as string[]).push('other_archive')
  })
  expect(projectCanonicalSnapshotV2(secondMember)).toMatchObject({ code: 'scope_mismatch' })

  const privateInput = repairLegacyBatch()
  privateInput.mode = backup
  const privateBaseline = ready(privateInput)
  repairBaseline(privateBaseline)
  const snapshot = structuredClone(privateBaseline.snapshot)
  const archive = snapshot.legacyArchives[0]
  if (archive.body.state !== 'included') throw Error('Missing private archive')
  const old = archive.body.blob
  const content = b(md({ id: archive.ref.id, projectId: 'explicit:other' }, 'Retained archive.'))
  const blob = { sha256: h(raw(content)), bytes: content.byteLength }
  archive.body.blob = blob
  archive.ref.revision = blob.sha256
  archive.bytes = blob.bytes
  snapshot.blobs = snapshot.blobs.map((d) => (d.sha256 === old.sha256 ? blob : d))
  snapshot.counts.bytes += blob.bytes - old.bytes
  const payloads = privateBaseline.payloads.map((p) =>
    p.path === 'blobs/' + old.sha256 + '.bin'
      ? { path: 'blobs/' + blob.sha256 + '.bin', bytes: content }
      : p,
  )
  repairWireIntegrity({ ...privateBaseline, snapshot, payloads })
  const wire = encodeCanonicalSnapshotV2(snapshot)
  expect(verifyCanonicalSnapshotV2(wire, payloads)).toMatchObject({ code: 'scope_mismatch' })
  expect(planFreshSnapshotRestoreV2(wire, payloads, restoreOptions)).toMatchObject({
    code: 'scope_mismatch',
  })

  // An archive-only capture member is not an automatic captureSources edge.
  const captured = repairLegacyBatch()
  captured.artifacts.archive = []
  capture(captured, ['archive'])
  tamperJson(captured, 'extraction-journal', (j) => {
    j.memberIds = [A]
  })
  const captureBaseline = ready(captured)
  repairBaseline(captureBaseline)
  expect(captureBaseline.snapshot.batches[0].lineage).toBe(null)
  const captureWire = structuredClone(captureBaseline.snapshot)
  captureWire.captures[0].projectId = 'explicit:other'
  repairWireIntegrity({ ...captureBaseline, snapshot: captureWire })
  const encoded = encodeCanonicalSnapshotV2(captureWire)
  expect(verifyCanonicalSnapshotV2(encoded, captureBaseline.payloads)).toMatchObject({
    code: 'scope_mismatch',
  })
  expect(
    planFreshSnapshotRestoreV2(encoded, captureBaseline.payloads, restoreOptions),
  ).toMatchObject({ code: 'scope_mismatch' })
})
