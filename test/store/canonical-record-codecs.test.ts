import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  assertFactId,
  digest,
  emptyState,
  factLifecycle,
  factVersion,
  isVerifiedProject,
  MAX_OPERATION_BYTES,
  MAX_STATE_BYTES,
  type Plan,
  parseCanonicalFact,
  parseLifecycleOperation,
  parseLifecycleSnapshot,
  parseStoredRefs,
  parseVerifiedPolicyText,
  publicRef,
  receipt,
  replacementContent,
  validateOperationState,
} from '../../src/store/canonical-record-codecs.js'
import { LifecycleError } from '../../src/store/lifecycle-types.js'
import {
  projectDocumentReceipt,
  projectDocumentSettled,
  projectDocumentStats,
  validProjectDocumentReceipt,
} from '../../src/synthesis/project-receipt.js'

const at = '2026-10-30T08:00:00.000Z'
const op = 'op_' + 'a'.repeat(32)
const projectId = 'explicit:records'
const revision = 'b'.repeat(64)

function fact(fields = '', body = 'A canonical assertion.'): string {
  return '---\nid: legacy_1\nprojectId: explicit:records\n' + fields + '---\n\n' + body + '\n'
}

function plan(status: Plan['status'] = 'prepared', kind: 'correct' | 'retire' = 'correct'): Plan {
  const sources: Plan['sources'] = [
    { kind: 'turn', id: 'turn_one', revision, path: 'turns/events/turn_one.md' },
    { kind: 'turn', id: 'turn_two', revision: 'c'.repeat(64), path: 'turns/events/turn_two.md' },
  ]
  const result: Plan = {
    schemaVersion: 1,
    preview: {
      operationId: op,
      previewDigest: '',
      expiresAt: '2026-10-30T08:10:00.000Z',
      kind,
      projectId,
      target: { kind: 'claim', id: 'legacy_1', revision },
      sourceTurns: sources.map(publicRef),
      ...(kind === 'correct' ? { replacement: 'Use PostgreSQL; transactions matter.' } : {}),
      warnings: ['Selected sources are provenance, not entailment.'],
    },
    targetPath: 'memories/legacy_1.md',
    sources,
    policyRevision: 'd'.repeat(64),
    stateRevision: parseLifecycleSnapshot(null).revision,
    createdAt: at,
    status,
  }
  result.preview.previewDigest = digest(result)
  if (status === 'complete') result.receipt = receipt(result, true)
  return result
}

function reseal(value: Plan): Plan {
  value.preview.previewDigest = digest(value)
  return value
}

function code(action: () => unknown, expected: string): void {
  try {
    action()
    expect.fail('Expected a lifecycle rejection')
  } catch (error) {
    expect(error).toBeInstanceOf(LifecycleError)
    expect((error as LifecycleError).code).toBe(expected)
  }
}

describe('shared canonical record codecs without native stores', () => {
  it('preserves fact identity, byte hashes, legacy scope and exact caller/default clock rules', () => {
    const raw = fact('salienceTier: trivia\nexpiresAt: 2026-10-30T08:00:00.000Z\n')
    const parsed = parseCanonicalFact('legacy_1', raw, new Date(at))
    expect(parsed.active).toBe(true)
    expect(parsed.version).toBe(createHash('sha256').update(raw).digest('hex'))
    expect(parsed.content).toBe(raw)
    expect(parsed.text).toBe('A canonical assertion.')
    expect(parseCanonicalFact('legacy_1', raw, new Date('2026-10-30T08:00:00.001Z')).active).toBe(
      false,
    )
    expect(
      parseCanonicalFact('legacy_1', fact('expiresAt: 2000-01-01\n'), new Date(at)).active,
    ).toBe(true)
    expect(parseCanonicalFact('legacy_1', '---\nid: legacy_1\n---\nlegacy').projectId).toBe(
      'global',
    )
    expect(() => assertFactId('../escape')).toThrow('Invalid canonical fact ID')
    expect(() => parseCanonicalFact('other', raw)).toThrow('does not match')
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-10-30T08:00:00.001Z'))
      expect(parseCanonicalFact('legacy_1', raw).active).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('retains retirement, supersession, expiry and suppression precedence and metadata errors', () => {
    const state = emptyState()
    state.suppressedClaims.legacy_1 = { projectId, operationId: op }
    const current = parseCanonicalFact('legacy_1', fact(), new Date(at))
    expect(factLifecycle(current, emptyState())).toBe('active')
    expect(factLifecycle(current, state)).toBe('source-suppressed')
    const retired = parseCanonicalFact('legacy_1', fact('forgottenAt: 2026-01-01\n'), new Date(at))
    expect(retired.active).toBe(false)
    expect(factLifecycle(retired, state)).toBe('retired')
    const superseded = parseCanonicalFact(
      'legacy_1',
      fact('invalidatedAt: 2026-01-01\nforgottenAt: 2026-02-01\n'),
      new Date(at),
    )
    expect(factLifecycle(superseded, state)).toBe('superseded')
    const expired = parseCanonicalFact(
      'legacy_1',
      fact('salienceTier: trivia\nexpiresAt: 2000-01-01\n'),
      new Date(at),
    )
    expect(factLifecycle(expired, state)).toBe('expired')
    for (const fields of [
      'forgottenAt: false\n',
      'expiresAt: nonsense\n',
      'salienceTier: unknown\n',
    ])
      expect(() => parseCanonicalFact('legacy_1', fact(fields), new Date(at))).toThrow()
    expect(() => parseCanonicalFact('legacy_1', 'not frontmatter')).toThrow('frontmatter')
  })

  it('preserves verified-project boundaries without normalization or consent', () => {
    for (const value of ['explicit:records', 'x'.repeat(512), 'أسباب القرار'])
      expect(isVerifiedProject(value)).toBe(true)
    for (const value of [
      undefined,
      null,
      {},
      '',
      'global',
      ' padded',
      'padded ',
      'a\nb',
      'a\u007fb',
      'x'.repeat(513),
    ])
      expect(isVerifiedProject(value)).toBe(false)
  })

  it('extracts policy parsing with exact revision, legacy options and throwing invalid semantics', () => {
    const value = {
      schemaVersion: 1,
      mode: 'same-project',
      legacyGlobal: 'inspect-only',
      initializedAt: at,
    }
    const raw = JSON.stringify({ ...value, extraLegacyField: true }, null, 2)
    expect(parseVerifiedPolicyText(raw)).toEqual({
      status: 'ready',
      revision: factVersion(raw),
      policy: { ...value, extraLegacyField: true },
    })
    expect(
      parseVerifiedPolicyText(JSON.stringify({ ...value, automaticLineage: 'registry-v1' })).status,
    ).toBe('ready')
    for (const bad of [
      null,
      [],
      {},
      { ...value, schemaVersion: 2 },
      { ...value, mode: 'global' },
      { ...value, legacyGlobal: 'share' },
      { ...value, automaticLineage: 'future' },
      { ...value, initializedAt: 'bad' },
    ])
      expect(() => parseVerifiedPolicyText(JSON.stringify(bad))).toThrow('invalid')
    expect(() => parseVerifiedPolicyText('{')).toThrow(SyntaxError)
    // The pure helper owns no file-size decision: the unchanged native reader owns its 4096-byte stat guard.
    expect(
      parseVerifiedPolicyText(JSON.stringify({ ...value, ignored: 'x'.repeat(5000) })).status,
    ).toBe('ready')
  })

  it('parses absent and valid snapshots and rejects oversized, malformed and excessive state', () => {
    const absent = parseLifecycleSnapshot(null)
    expect(absent).toEqual({
      exists: false,
      state: emptyState(),
      revision: factVersion('empty-lifecycle-v1'),
    })
    const state = emptyState()
    state.generation = 3
    state.pending = [op]
    state.suppressedTurns.turn_one = { projectId, operationId: op }
    state.ownerClaims.owner_one = { projectId }
    const raw = JSON.stringify(state)
    expect(parseLifecycleSnapshot(raw)).toEqual({ exists: true, state, revision: factVersion(raw) })
    code(() => parseLifecycleSnapshot(' '.repeat(MAX_STATE_BYTES + 1)), 'record_too_large')
    for (const raw of [
      '{',
      '[]',
      JSON.stringify({ ...state, generation: -1 }),
      JSON.stringify({ ...state, pending: ['bad'] }),
      JSON.stringify({ ...state, ownerClaims: { x: { projectId: 'global' } } }),
    ])
      expect(() => parseLifecycleSnapshot(raw)).toThrow(LifecycleError)
    code(
      () =>
        parseLifecycleSnapshot(
          JSON.stringify({
            ...state,
            ownerClaims: Object.fromEntries(
              Array.from({ length: 129 }, (_, i) => ['owner_' + i, { projectId }]),
            ),
          }),
        ),
      'lifecycle_capacity',
    )
  })

  it('validates prepared, applying and completed correction/retirement plans without applying them', () => {
    for (const status of ['prepared', 'applying', 'complete'] as const) {
      for (const kind of ['correct', 'retire'] as const) {
        const value = plan(status, kind)
        expect(parseLifecycleOperation(JSON.stringify(value), op)).toEqual(value)
      }
    }
    code(() => parseLifecycleOperation(null, op), 'operation_not_found')
    code(() => parseLifecycleOperation('{}', 'bad'), 'invalid_operation')
    code(() => parseLifecycleOperation(' '.repeat(MAX_OPERATION_BYTES + 1), op), 'record_too_large')
    code(() => parseLifecycleOperation('{', op), 'invalid_operation')
  })

  it('binds preview digest and exact ordered sources independently of caller resealing', () => {
    const changed = plan()
    changed.preview.replacement += ' changed'
    code(() => parseLifecycleOperation(JSON.stringify(changed), op), 'invalid_operation')
    const mutations: Array<(p: Plan) => void> = [
      (p) => {
        p.sources.reverse()
      },
      (p) => {
        p.sources[1] = { ...p.sources[0] }
        p.preview.sourceTurns = p.sources.map(publicRef)
      },
      (p) => {
        p.sources[0].path = 'turns/../escape'
      },
      (p) => {
        p.targetPath = 'memories/other.md'
      },
      (p) => {
        p.preview.expiresAt = p.createdAt
      },
      (p) => {
        p.preview.projectId = 'global'
      },
      (p) => {
        p.preview.sourceTurns[0].revision = 'e'.repeat(64)
      },
    ]
    for (const mutate of mutations) {
      const value = plan()
      mutate(value)
      code(() => parseLifecycleOperation(JSON.stringify(reseal(value)), op), 'invalid_operation')
    }
    const turnTarget = plan()
    turnTarget.preview.target = publicRef(turnTarget.sources[0])
    turnTarget.targetPath = turnTarget.sources[0].path
    expect(parseLifecycleOperation(JSON.stringify(reseal(turnTarget)), op)).toEqual(turnTarget)
    turnTarget.preview.target.revision = 'f'.repeat(64)
    code(() => parseLifecycleOperation(JSON.stringify(reseal(turnTarget)), op), 'invalid_operation')
  })

  it('rejects forged complete receipts and receipts on incomplete plans', () => {
    const value = plan('complete')
    expect(receipt(value, false, 'interrupted', [])).toMatchObject({
      durable: false,
      state: 'partial',
      suppressedTurnIds: [],
      errorCode: 'interrupted',
    })
    for (const change of [
      { durable: false },
      { operationId: 'op_' + 'f'.repeat(32) },
      { suppressedTurnIds: ['turn_two', 'turn_one'] },
      { errorCode: 'unexpected' },
      { replacementId: 'wrong' },
      { index: 'updated' },
    ]) {
      code(
        () =>
          parseLifecycleOperation(
            JSON.stringify({ ...value, receipt: { ...value.receipt, ...change } }),
            op,
          ),
        'invalid_operation',
      )
    }
    const prepared = plan()
    prepared.receipt = receipt(prepared, true)
    code(() => parseLifecycleOperation(JSON.stringify(prepared), op), 'invalid_operation')
  })

  it('preserves pending and operation/state coherence without inventing durable suppression', () => {
    const absent = parseLifecycleSnapshot(null)
    expect(() => validateOperationState(plan(), absent)).not.toThrow()
    code(() => validateOperationState(plan('complete'), absent), 'operation_state_missing')
    const value = plan()
    value.stateRevision = revision
    code(() => validateOperationState(value, absent), 'operation_state_missing')
    const state = emptyState()
    state.pending = [op]
    const snapshot = () => parseLifecycleSnapshot(JSON.stringify(state))
    code(() => validateOperationState(plan(), snapshot()), 'operation_state_conflict')
    code(() => validateOperationState(plan('complete'), snapshot()), 'operation_state_conflict')
    code(() => validateOperationState(plan('applying'), snapshot()), 'operation_state_conflict')
    for (const source of plan().sources)
      state.suppressedTurns[source.id] = { projectId, operationId: op }
    expect(() => validateOperationState(plan('applying'), snapshot())).not.toThrow()
    state.pending = []
    code(() => validateOperationState(plan(), snapshot()), 'operation_state_conflict')
    state.suppressedTurns.turn_two.projectId = 'explicit:other'
    code(() => validateOperationState(plan('applying'), snapshot()), 'operation_state_conflict')
  })

  it('formats byte-exact owner correction metadata and selected source order', () => {
    const value = plan()
    const id = 'mem_owner_' + 'a'.repeat(32)
    const expected = [
      '---',
      'id: ' + id,
      'projectId: explicit:records',
      'category: CONTEXT',
      'confidence: HIGH',
      'salienceScore: 1',
      'salienceTier: standard',
      'source: owner:' + op,
      'authority: owner-confirmed',
      'ownerConfirmed: true',
      'operationId: ' + op,
      'selectedSourceTurns:',
      '  - kind: turn',
      '    id: turn_one',
      '    revision: ' + revision,
      '    path: turns/events/turn_one.md',
      '  - kind: turn',
      '    id: turn_two',
      '    revision: ' + 'c'.repeat(64),
      '    path: turns/events/turn_two.md',
      'lineage: owner-selected',
      'supersedes:',
      '  - legacy_1',
      'createdAt: ' + at,
      'validFrom: ' + at,
      'invalidatedAt: null',
      'forgottenAt: null',
      'expiresAt: null',
      '---',
      '',
      'Use PostgreSQL; transactions matter.',
      '',
    ].join('\n')
    const raw = replacementContent(value, id)
    expect(raw).toBe(expected)
    const parsed = parseCanonicalFact(id, raw, new Date(at))
    expect(parsed.active).toBe(true)
    expect(parsed.metadata).toMatchObject({
      authority: 'owner-confirmed',
      ownerConfirmed: true,
      selectedSourceTurns: value.sources,
    })
    expect(parseStoredRefs(parsed.metadata.selectedSourceTurns)).toEqual(value.sources)
    expect(parseStoredRefs([{ ...value.sources[0], path: 'turns/../escape' }])).toEqual([])
    value.preview.target = publicRef(value.sources[0])
    expect(replacementContent(value, id)).toContain('supersedes: []\n')
  })

  it('uses the original LifecycleError constructor for every validation error family', () => {
    for (const action of [
      () => parseLifecycleSnapshot('[]'),
      () => parseLifecycleOperation(null, op),
      () => validateOperationState(plan('complete'), parseLifecycleSnapshot(null)),
    ]) {
      try {
        action()
        expect.fail('must reject')
      } catch (error) {
        expect((error as Error).constructor).toBe(LifecycleError)
        expect((error as Error).name).toBe('LifecycleError')
        expect((error as Error).message).toBe((error as LifecycleError).code)
      }
    }
  })

  it('keeps existing project receipt validation pure without widening its evidence authority', () => {
    const ready = projectDocumentReceipt(projectId, 'verified')
    expect(validProjectDocumentReceipt(ready, projectId)).toBe(true)
    expect(projectDocumentSettled(ready)).toBe(true)
    expect(validProjectDocumentReceipt({ ...ready, authority: true }, projectId)).toBe(false)
    expect(validProjectDocumentReceipt(ready, 'explicit:other')).toBe(false)
    expect(
      validProjectDocumentReceipt(projectDocumentReceipt('global', 'verified'), 'global'),
    ).toBe(false)
    const skipped = projectDocumentReceipt('global', 'not-applicable')
    expect(validProjectDocumentReceipt(skipped, 'global')).toBe(true)
    const failed = projectDocumentReceipt(projectId, 'failed', {
      code: 'PRIVATE_PATH',
      message: 'not public',
    })
    expect(failed.diagnosticCode).toBe('PROJECT_DOC_REFRESH_FAILED')
    expect(validProjectDocumentReceipt(failed, projectId)).toBe(true)
    expect(projectDocumentStats([ready, skipped, failed], 1)).toMatchObject({
      status: 'limited',
      requested: 4,
      verified: 1,
      notApplicable: 1,
      pending: 2,
    })
  })
})
