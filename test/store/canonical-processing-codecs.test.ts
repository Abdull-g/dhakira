import { describe, expect, it, vi } from 'vitest'
import { stringify } from 'yaml'
import {
  completedWithoutProjectChange,
  operationIdentity,
  parseExtractionJournal,
  type SessionJournal,
  validJournalAction,
} from '../../src/extraction/journal.js'
import type { ScoredFact, UpdateAction } from '../../src/extraction/types.js'
import {
  AUTOMATIC_LINEAGE_LIMITS,
  type AutomaticLineage,
  AutomaticLineageError,
  automaticFactLineage,
  automaticFencePath,
  automaticJournalPath,
  automaticLineageSeal,
  automaticSources,
  boundLineageJournal,
  completedLineage,
  ExtractionStateError,
  lineageFail,
  matchesAutomaticFactLineage,
  type ProcessingStamp,
  parseAutomaticFactLineage,
  parseAutomaticFence,
  parseAutomaticLineage,
  parseAutomaticRegistryText,
  parseExtractionStateText,
  pendingAutomaticFence,
  registryText,
  sameAutomaticFenceIdentity,
  validProcessingStamp,
  withAutomaticFactLineage,
} from '../../src/store/canonical-processing-codecs.js'
import { factVersion, parseCanonicalFact } from '../../src/store/canonical-record-codecs.js'
import { projectDocumentKey, projectDocumentReceipt } from '../../src/synthesis/project-receipt.js'

const at = '2026-11-02T00:00:00.000Z'
const projectId = 'explicit:processing'
const hash = 'b'.repeat(64)
const eventId = 'event_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

function lineage(status: AutomaticLineage['provenanceStatus'] = 'committed'): AutomaticLineage {
  return {
    schemaVersion: 1,
    precision: 'batch-input',
    provenanceStatus: status,
    captureSources:
      status === 'legacy'
        ? []
        : [
            {
              eventId,
              planHash: hash,
              archiveId: 'archive_one',
              turns: [
                { id: 'turn_one', path: 'turns/events/turn_one.md', sha256: 'c'.repeat(64) },
                { id: 'turn_two', path: 'turns/events/turn_two.md', sha256: 'd'.repeat(64) },
              ],
            },
          ],
  }
}

function stamp(): ProcessingStamp {
  return {
    version: 1,
    revision: 'prv_' + 'e'.repeat(64),
    sources: [
      {
        eventId,
        planHash: hash,
        archiveId: 'archive_one',
        projectId,
        tool: 'codex',
        nativeSessionId: 'session:one',
      },
    ],
  }
}

function journal(
  kinds: UpdateAction['action'][] = ['ADD', 'UPDATE', 'INVALIDATE', 'NOOP'],
): SessionJournal {
  const facts: ScoredFact[] = kinds.map((_, i) => ({
    text: 'Canonical assertion ' + i,
    category: 'CONTEXT',
    confidence: 'HIGH',
    salience: { score: 0.5, tier: 'trivia', reason: 'synthetic' },
  }))
  const j: SessionJournal = {
    version: 1,
    id: 'batch_one',
    sourceDigest: hash,
    memberIds: ['archive_one'],
    projectId,
    timestamp: at,
    facts,
    summaryUpdate: 'Synthetic summary',
    actions: [],
    completedAt: at,
    automaticLineage: lineage(),
    processingPrivacy: stamp(),
  }
  j.actions = kinds.map((kind, index) => {
    const operationId = operationIdentity(j, index)
    const target = { id: 'prior_' + index, projectId, version: hash }
    const decision: UpdateAction =
      kind === 'NOOP'
        ? { action: kind, reason: 'Unchanged', target }
        : kind === 'ADD'
          ? { action: kind, fact: facts[index] }
          : { action: kind, fact: facts[index], target, targetId: target.id }
    const id = 'mem_' + operationId.slice(0, 32)
    const content =
      '---\n' +
      stringify(
        {
          id,
          projectId,
          source: j.id,
          operationId,
          automaticLineage: automaticFactLineage(j),
          category: facts[index].category,
          confidence: facts[index].confidence,
          salienceScore: facts[index].salience.score,
          salienceTier: facts[index].salience.tier,
          invalidatedAt: null,
          expiresAt: at,
          ...(kind !== 'ADD' ? { supersedes: target.id } : {}),
        },
        { lineWidth: 0 },
      ) +
      '---\n\n' +
      facts[index].text +
      '\n'
    return {
      decision,
      operationId,
      applied: true,
      ...(kind !== 'NOOP' ? { replacement: { id, content } } : {}),
    }
  })
  return j
}

function parsed(j: SessionJournal): SessionJournal {
  return parseExtractionJournal(JSON.stringify(j), factVersion(j.id) + '.json')
}

function rejects(action: () => unknown, code: string): void {
  try {
    action()
    expect.fail('Expected rejection')
  } catch (error) {
    expect(error).toBeInstanceOf(AutomaticLineageError)
    expect((error as AutomaticLineageError).code).toBe(code)
  }
}

describe('canonical processing codecs with no live processing authority', () => {
  it('preserves lineage provenance states, finite bounds and duplicate rejection', () => {
    for (const status of ['committed', 'mixed', 'legacy'] as const)
      expect(parseAutomaticLineage(lineage(status))).toEqual(lineage(status))
    const duplicate = lineage()
    duplicate.captureSources[0].turns.push({ ...duplicate.captureSources[0].turns[0] })
    rejects(() => parseAutomaticLineage(duplicate), 'automatic_lineage_capacity_or_ambiguous')
    const badPath = lineage()
    badPath.captureSources[0].turns[0].path = 'turns/../escape.md'
    rejects(() => parseAutomaticLineage(badPath), 'automatic_lineage_invalid')
    for (const bad of [
      { ...lineage(), captureSources: [] },
      { ...lineage(), provenanceStatus: 'legacy' },
      { ...lineage(), captureSources: [lineage().captureSources[0], lineage().captureSources[0]] },
      {
        ...lineage(),
        captureSources: Array.from({ length: 33 }, () => lineage().captureSources[0]),
      },
    ])
      expect(() => parseAutomaticLineage(bad)).toThrow(AutomaticLineageError)
    const excessive = lineage()
    excessive.captureSources[0].turns = Array.from({ length: 129 }, (_, i) => ({
      id: 'turn_' + i,
      path: 'turns/t' + i + '.md',
      sha256: hash,
    }))
    rejects(() => parseAutomaticLineage(excessive), 'automatic_lineage_invalid')
  })

  it('keeps exact fact lineage metadata, ordered sources and hashed canonical path formulas', () => {
    const j = journal(['ADD'])
    const metadata = automaticFactLineage(j)
    expect(parseAutomaticFactLineage(metadata)).toEqual(metadata)
    expect(matchesAutomaticFactLineage(metadata, j)).toBe(true)
    expect(matchesAutomaticFactLineage({ ...metadata, batchDigest: 'f'.repeat(64) }, j)).toBe(false)
    expect(automaticSources(lineage()).map((s) => s.id)).toEqual(['turn_one', 'turn_two'])
    expect(automaticFencePath('turn_one')).toBe(
      '.automatic-lineage/sources/' + factVersion('turn_one') + '.json',
    )
    expect(automaticJournalPath(j.id)).toBe('.extraction-journal/' + factVersion(j.id) + '.json')
    rejects(() => automaticFencePath('../outside'), 'automatic_lineage_invalid')
    const raw = '---\nid: x\n---\nbody\n'
    expect(withAutomaticFactLineage(raw, j)).toBe(
      '---\n' + stringify({ automaticLineage: metadata }, { lineWidth: 0 }) + raw.slice(4),
    )
    delete j.automaticLineage
    expect(automaticFactLineage(j)).toBeUndefined()
    expect(withAutomaticFactLineage(raw, j)).toBe(raw)
    expect(matchesAutomaticFactLineage(undefined, j)).toBe(true)
    expect(matchesAutomaticFactLineage(metadata, j)).toBe(false)
  })

  it('validates pending/complete fence shapes while keeping exact identity and dependency order', () => {
    const j = journal()
    const pending = pendingAutomaticFence(j, automaticSources(lineage())[0])
    expect(parseAutomaticFence(JSON.stringify(pending))).toEqual(pending)
    const complete = { ...pending, status: 'complete' as const, ...completedLineage(j) }
    expect(parseAutomaticFence(JSON.stringify(complete))).toEqual(complete)
    expect(sameAutomaticFenceIdentity(pending, complete)).toBe(true)
    expect(sameAutomaticFenceIdentity(pending, { ...complete, batchDigest: 'f'.repeat(64) })).toBe(
      false,
    )
    for (const bad of [
      { ...complete, seal: 'bad' },
      { ...complete, noop: null },
      { ...complete, dependencies: [{ id: 'x', revision: hash, operationId: 'bad' }] },
      { ...pending, source: { ...pending.source, path: 'turns//x.md' } },
    ])
      rejects(() => parseAutomaticFence(JSON.stringify(bad)), 'automatic_lineage_invalid')
    // Existing pending parser discards completion-only fields; transport strictness is separate.
    expect(
      parseAutomaticFence(JSON.stringify({ ...pending, seal: 'ignored', dependencies: 'ignored' })),
    ).toEqual(pending)
  })

  it('extracts registry parsing without changing pending enrollment identities or coverage', () => {
    const fence = pendingAutomaticFence(journal(), automaticSources(lineage())[0])
    const registry = {
      schemaVersion: 1 as const,
      legacyCoverage: 'unknown' as const,
      entries: { turn_one: { fence, fenceHash: null } },
    }
    expect(parseAutomaticRegistryText(registryText(registry))).toEqual(registry)
    expect(
      parseAutomaticRegistryText(JSON.stringify({ ...registry, extraLegacy: true })).legacyCoverage,
    ).toBe('unknown')
    expect(
      parseAutomaticRegistryText(
        JSON.stringify({ ...registry, entries: { turn_one: { fence, fenceHash: hash } } }),
      ).entries.turn_one.fenceHash,
    ).toBe(hash)
    for (const bad of [
      { ...registry, legacyCoverage: 'complete' },
      { ...registry, entries: { wrong: { fence, fenceHash: null } } },
      { ...registry, entries: { turn_one: { fence, fenceHash: 'bad' } } },
      {
        ...registry,
        entries: {
          turn_one: {
            fence: { ...fence, status: 'complete', ...completedLineage(journal()) },
            fenceHash: hash,
          },
        },
      },
    ])
      rejects(() => parseAutomaticRegistryText(JSON.stringify(bad)), 'automatic_lineage_invalid')
    expect(() => parseAutomaticRegistryText('{')).toThrow(SyntaxError)
    rejects(
      () =>
        registryText({
          ...registry,
          entries: Object.fromEntries(
            Array.from({ length: 1025 }, (_, i) => ['turn_' + i, { fence, fenceHash: null }]),
          ),
        }),
      'automatic_lineage_capacity',
    )
  })

  it('accepts inert stamp generations but rejects unknown fields, bad sources and duplicates', () => {
    const valid = stamp()
    expect(validProcessingStamp(valid)).toBe(true)
    expect(validProcessingStamp({ ...valid, revision: 'prv_' + 'f'.repeat(64) })).toBe(true)
    expect(validProcessingStamp({ ...valid, sources: [] })).toBe(true)
    for (const bad of [
      null,
      { ...valid, ticket: true },
      { ...valid, revision: hash },
      { ...valid, sources: [valid.sources[0], valid.sources[0]] },
      { ...valid, sources: [{ ...valid.sources[0], permission: 'granted' }] },
      { ...valid, sources: [{ ...valid.sources[0], projectId: 'bad\nproject' }] },
      { ...valid, sources: [{ ...valid.sources[0], nativeSessionId: '../unsafe' }] },
      { ...valid, sources: Array(33).fill(valid.sources[0]) },
    ])
      expect(validProcessingStamp(bad)).toBe(false)
  })

  it('validates all four journal actions and rejects stale identity, target and replacement bindings', () => {
    const j = journal()
    expect(parsed(j)).toEqual(j)
    j.actions.forEach((a, i) => {
      expect(validJournalAction(a, j, i)).toBe(true)
    })
    expect(validJournalAction({ ...j.actions[0], operationId: hash }, j, 0)).toBe(false)
    const update = structuredClone(j.actions[1])
    if (update.decision.action !== 'UPDATE') throw new Error('fixture')
    update.decision.target.projectId = 'explicit:other'
    expect(validJournalAction(update, j, 1)).toBe(false)
    const wrongText = structuredClone(j.actions[0])
    if (!wrongText.replacement) throw new Error('fixture')
    wrongText.replacement.content += 'different body'
    expect(validJournalAction(wrongText, j, 0)).toBe(false)
    const noop = { ...j.actions[3], replacement: j.actions[0].replacement }
    expect(validJournalAction(noop, j, 3)).toBe(false)
    const badPrivacy = structuredClone(j)
    if (!badPrivacy.processingPrivacy) throw new Error('fixture')
    badPrivacy.processingPrivacy.sources[0].planHash = 'f'.repeat(64)
    expect(() => parsed(badPrivacy)).toThrow('privacy source binding')
    expect(() => parseExtractionJournal(JSON.stringify(j), 'wrong.json')).toThrow('filename')
  })

  it('binds completed and derived follow-up evidence without granting generator NO_CHANGE authority', () => {
    const j = journal(['ADD'])
    j.derivedFollowUp = {
      version: 1,
      baseRefreshedAt: at,
      projectDocumentAttemptedAt: at,
      projectDocumentAttempts: 1,
      projectDocument: projectDocumentReceipt(projectId, 'verified'),
    }
    j.followUpAt = at
    expect(parsed(j)).toEqual(j)
    expect(() => parsed({ ...j, completedAt: null })).toThrow('Invalid extraction journal')
    expect(() => parsed({ ...j, actions: [{ ...j.actions[0], applied: false }] })).toThrow(
      'Invalid extraction journal',
    )
    expect(() =>
      parsed({
        ...j,
        derivedFollowUp: { ...j.derivedFollowUp, version: 1, projectDocumentAttempts: 0 },
      }),
    ).toThrow()
    const noChange = {
      projectKey: projectDocumentKey(projectId),
      status: 'not-applicable' as const,
      diagnosticCode: 'PROJECT_DOC_NO_CHANGE' as const,
    }
    expect(() =>
      parsed({
        ...j,
        derivedFollowUp: { ...j.derivedFollowUp, version: 1, projectDocument: noChange },
      }),
    ).toThrow()
    const noops = journal(['NOOP'])
    noops.derivedFollowUp = {
      version: 1,
      projectDocumentAttemptedAt: at,
      projectDocument: noChange,
    }
    expect(completedWithoutProjectChange(noops)).toBe(true)
    expect(parsed(noops)).toEqual(noops)
    const legacy = journal([])
    legacy.followUpAt = at
    expect(parsed(legacy).derivedFollowUp).toBeUndefined()
  })

  it('shares the original ordered seal formula including source/dependency order and noop', () => {
    const j = journal()
    const result = completedLineage(j)
    const original = factVersion(
      JSON.stringify({
        batchId: j.id,
        batchDigest: j.sourceDigest,
        projectId: j.projectId,
        lineage: parseAutomaticLineage(j.automaticLineage),
        factCount: j.facts.length,
        dependencies: result.dependencies,
        noop: result.noop,
      }),
    )
    expect(result.seal).toBe(original)
    expect(result.dependencies.map((d) => d.id)).toEqual(
      j.actions.slice(0, 3).map((a) => a.replacement?.id),
    )
    expect(result.noop).toBe(true)
    const input = {
      noop: result.noop,
      dependencies: result.dependencies,
      factCount: j.facts.length,
      lineage: parseAutomaticLineage(j.automaticLineage),
      projectId: j.projectId,
      batchDigest: j.sourceDigest,
      batchId: j.id,
    }
    expect(automaticLineageSeal(input)).toBe(original)
    expect(
      automaticLineageSeal({ ...input, dependencies: [...input.dependencies].reverse() }),
    ).not.toBe(original)
    const reordered = structuredClone(input)
    reordered.lineage.captureSources[0].turns.reverse()
    expect(automaticLineageSeal(reordered)).not.toBe(original)
    const empty = completedLineage(journal([]))
    expect(empty.dependencies).toEqual([])
    expect(empty.noop).toBe(false)
    expect(completedLineage(journal(['NOOP'])).noop).toBe(true)
  })

  it('rejects incomplete or malformed completion while evaluating seal fields in fixed order', () => {
    const j = journal(['ADD'])
    rejects(() => completedLineage({ ...j, completedAt: null }), 'automatic_lineage_pending')
    rejects(() => completedLineage({ ...j, actions: [] }), 'automatic_lineage_pending')
    rejects(
      () => completedLineage({ ...j, actions: [{ ...j.actions[0], operationId: hash }] }),
      'automatic_lineage_pending',
    )
    const bad = structuredClone(j)
    if (!bad.actions[0].replacement) throw new Error('fixture')
    bad.actions[0].replacement.content = bad.actions[0].replacement.content.replace(
      'projectId: explicit:processing',
      'projectId: explicit:other',
    )
    rejects(() => completedLineage(bad), 'automatic_lineage_invalid')
    rejects(
      () =>
        boundLineageJournal({ ...j, facts: Array(AUTOMATIC_LINEAGE_LIMITS.facts + 1).fill({}) }),
      'automatic_lineage_capacity',
    )
    const keys = [
      'batchId',
      'batchDigest',
      'projectId',
      'lineage',
      'factCount',
      'dependencies',
      'noop',
    ] as const
    const value = {
      batchId: j.id,
      batchDigest: j.sourceDigest,
      projectId,
      lineage: lineage(),
      factCount: 1,
      dependencies: completedLineage(j).dependencies,
      noop: false,
    }
    const reads: string[] = []
    const observed = Object.defineProperties(
      {},
      Object.fromEntries(
        [...keys].reverse().map((k) => [
          k,
          {
            get: () => {
              reads.push(k)
              return value[k]
            },
            enumerable: true,
          },
        ]),
      ),
    ) as typeof value
    expect(automaticLineageSeal(observed)).toBe(automaticLineageSeal(value))
    expect(reads).toEqual(keys)
  })

  it('preserves absent/default extraction state, unknown fields and separate current/legacy progress', () => {
    const defaults = {
      processedConversationIds: [],
      rollingSummary: '',
      lastRunAt: null,
      capturedSinceLastTrigger: 0,
      extractionRequested: false,
    }
    expect(parseExtractionStateText(null)).toEqual(defaults)
    expect(parseExtractionStateText('{}')).toEqual(defaults)
    const value = {
      ...defaults,
      processedConversationIds: ['legacy_id'],
      rollingSummary: 'Legacy summary',
      rollingSummaries: { legacy: 'old' },
      capturedSinceLastTrigger: 7,
      extractionRequested: true,
      extraFutureField: { keep: true },
      processingPrivacy: { ...stamp(), revision: 'prv_' + 'f'.repeat(64) },
      processingCurrent: {
        privacy: stamp(),
        processedConversationIds: ['current_id'],
        rollingSummaries: { current: 'new' },
        lastRunAt: at,
      },
    }
    expect(parseExtractionStateText(JSON.stringify(value))).toEqual(value)
    for (const bad of [
      'null',
      '[]',
      '{',
      JSON.stringify({ ...defaults, lastRunAt: 'bad' }),
      JSON.stringify({ ...defaults, capturedSinceLastTrigger: -1 }),
      JSON.stringify({
        ...value,
        processingCurrent: { ...value.processingCurrent, rollingSummaries: [] },
      }),
    ])
      expect(() => parseExtractionStateText(bad)).toThrow(ExtractionStateError)
  })

  it('uses one exported constructor per error family and retains exact error classifications', () => {
    try {
      lineageFail('specific_code')
    } catch (error) {
      expect((error as Error).constructor).toBe(AutomaticLineageError)
      expect((error as Error).name).toBe('AutomaticLineageError')
      expect((error as Error).message).toBe('specific_code')
    }
    for (const raw of ['{', 'null', '{"processedConversationIds":[1]}']) {
      try {
        parseExtractionStateText(raw)
        expect.fail('must reject')
      } catch (error) {
        expect((error as Error).constructor).toBe(ExtractionStateError)
        expect((error as ExtractionStateError).code).toBe('EXTRACTION_STATE_CORRUPT')
        expect((error as Error).message).toBe(
          'Extraction state is corrupt; repair required without resetting progress',
        )
      }
    }
  })

  it('keeps journal and lineage outcomes invariant across a real trivia expiry boundary', () => {
    const j = journal(['ADD'])
    const replacement = j.actions[0].replacement
    if (!replacement) throw new Error('fixture')
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-11-01T23:59:59.999Z'))
      expect(parseCanonicalFact(replacement.id, replacement.content).active).toBe(true)
      const before = {
        journal: parsed(j),
        valid: validJournalAction(j.actions[0], j, 0),
        lineage: completedLineage(j),
      }
      vi.setSystemTime(new Date('2026-11-02T00:00:00.001Z'))
      expect(parseCanonicalFact(replacement.id, replacement.content).active).toBe(false)
      const after = {
        journal: parsed(j),
        valid: validJournalAction(j.actions[0], j, 0),
        lineage: completedLineage(j),
      }
      expect(after).toEqual(before)
      expect(after.valid).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})
