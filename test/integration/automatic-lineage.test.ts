// Real ingest/ledger/reconstruction/runner/files/recall; deterministic lexical hints and stubbed models.
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parse, stringify } from 'yaml'

vi.mock('../../src/extraction/extract.js', async (original) => ({
  ...(await original<typeof import('../../src/extraction/extract.js')>()),
  extractFacts: vi.fn(),
  resolveExtractor: vi.fn(),
  buildExtractionHarness: vi.fn(() => ({})),
}))
vi.mock('../../src/salience/salience.js', () => ({ scoreSalience: vi.fn() }))
vi.mock('../../src/extraction/profile-gen.js', () => ({
  regenerateProfile: vi.fn().mockResolvedValue({ ok: true, value: '' }),
}))
vi.mock('../../src/synthesis/regenerate.js', async () => {
  const { syntheticProjectDocumentBatch } = await import('../helpers/project-document-receipts.js')
  return { regenerateProjectDocs: vi.fn(syntheticProjectDocumentBatch) }
})
vi.mock('../../src/extraction/trigger.js', () => ({ maybeTriggerExtraction: vi.fn() }))
vi.mock('../../src/utils/atomic-file.js', async (original) => {
  const actual = await original<typeof import('../../src/utils/atomic-file.js')>()
  return { ...actual, atomicWriteContained: vi.fn(actual.atomicWriteContained) }
})

import { type CaptureReceipt, readCommittedCapture } from '../../src/capture/commit.js'
import { getDefaults } from '../../src/config/defaults.js'
import {
  buildExtractionHarness,
  extractFacts,
  resolveExtractor,
} from '../../src/extraction/extract.js'
import { runExtraction, softForgetMemoryFile } from '../../src/extraction/runner.js'
import { reconstructSessions } from '../../src/extraction/session-reconstructor.js'
import type { ExtractedFact } from '../../src/extraction/types.js'
import { ingestTrace } from '../../src/ingest.js'
import { recallOnce } from '../../src/recall.js'
import { parseTurnPairFromBody } from '../../src/retrieval/loader.js'
import { scoreSalience } from '../../src/salience/salience.js'
import {
  AUTOMATIC_LINEAGE_LIMITS,
  automaticFencePath,
  automaticJournalPath,
  type LineageJournal,
} from '../../src/store/automatic-lineage.js'
import {
  AUTOMATIC_REGISTRY_PATH,
  initializeAutomaticLineage,
} from '../../src/store/automatic-lineage-registry.js'
import { FactRepository, factVersion } from '../../src/store/fact-repository.js'
import {
  commitLifecycleMutation,
  inspectLifecycleRecord,
  previewLifecycleMutation,
  projectRecallLifecycle,
} from '../../src/store/lifecycle.js'
import { initializeVerifiedPolicy, readVerifiedPolicy } from '../../src/store/policy.js'
import { withWalletActivity } from '../../src/store/wallet-runtime.js'
import { atomicWriteContained } from '../../src/utils/atomic-file.js'

const io = await vi.importActual<typeof import('../../src/utils/atomic-file.js')>(
  '../../src/utils/atomic-file.js',
)
const PROJECT = 'explicit:lineage-fixture'
const FACT: ExtractedFact = {
  text: 'Choose PostgreSQL for order storage.',
  category: 'CONTEXT',
  confidence: 'HIGH',
}
let wallet: string
let store: QMDStore
let config: ReturnType<typeof getDefaults>
let facts: ExtractedFact[]
let captured: Array<{ id: string; path: string; sha256: string }>
const model = vi.fn()
const nativeTimeout = globalThis.setTimeout
function required<T>(v: T | undefined | null): T {
  if (v == null) throw new Error('missing fixture')
  return v
}
async function relativeRead(path: string) {
  return readFile(join(wallet, path), 'utf8')
}
async function relativeWrite(path: string, content: string) {
  await mkdir(dirname(join(wallet, path)), { recursive: true })
  await writeFile(join(wallet, path), content)
}
async function capture(seed: string, sessionId = 'native-session') {
  const result = await ingestTrace(
    { store, config, capture: { deferIndex: true } },
    {
      tool: 'codex',
      projectId: PROJECT,
      sessionId,
      turnId: seed,
      timestamp: new Date(Date.parse('2026-10-07T01:00:00Z') + captured.length * 60_000),
      messages: [
        {
          role: 'user',
          content: `We chose PostgreSQL for order storage because relational transactions are required. This is the accepted architectural decision for ${seed}.`,
        },
        {
          role: 'assistant',
          content:
            'PostgreSQL provides transactional safety and preserves the order invariants during retries.',
        },
        {
          role: 'user',
          content:
            'Remember why PostgreSQL was selected: maintain the constraints and preserve reproducible behavior across concurrent requests.',
        },
        {
          role: 'assistant',
          content: 'The database decision and reasoning will remain part of the project history.',
        },
      ],
    },
  )
  expect(result).toMatchObject({ ok: true, durable: true, captureState: 'committed' })
  expect(result.turnRefs).toHaveLength(2)
  captured.push(...required(result.turnRefs))
  const receipt = await readCommittedCapture(wallet, required(result.eventId))
  if (!receipt.ok || !receipt.value) throw new Error('capture not committed')
  return { result, receipt: receipt.value }
}
async function stripCaptureIdentity(receipt: CaptureReceipt, identity: 'removed' | 'substituted') {
  for (const output of receipt.plan.outputs) {
    await relativeWrite(
      output.path,
      output.content
        .replace(/^captureLedger: 1\n/m, '')
        .replace(
          /^eventId:.*\n/m,
          identity === 'removed' ? '' : 'eventId: event_' + 'f'.repeat(32) + '\n',
        ),
    )
  }
}
async function candidates() {
  return Promise.all(
    captured.map(async (ref) => ({
      turnPair: required(parseTurnPairFromBody(await relativeRead(ref.path))),
      score: 0.95,
      source: 'qmd://turns/untrusted',
    })),
  )
}
// Both captured pairs contain PostgreSQL and decision. Only the second contains
// database. An overbroad stub must not turn a partial hint into a matching row.
async function recall(query = 'PostgreSQL decision') {
  return withWalletActivity(wallet, 'read:test-recall', () =>
    recallOnce({ store, config }, { query, projectId: PROJECT }),
  )
}
async function journals() {
  return Promise.all(
    (await readdir(join(wallet, '.extraction-journal')))
      .filter((name) => name.endsWith('.json'))
      .map(
        async (name) =>
          JSON.parse(await relativeRead(`.extraction-journal/${name}`)) as LineageJournal,
      ),
  )
}
async function extract() {
  return runExtraction(wallet, store, config.extraction)
}
function decision(action: string) {
  model.mockResolvedValue({
    ok: true,
    value: {
      choices: [{ message: { content: JSON.stringify({ action, targetId: 'candidate_1' }) } }],
    },
  })
}
async function changeFact(id: string, change: (fm: Record<string, unknown>) => void) {
  const path = `memories/${id}.md`
  const raw = await relativeRead(path)
  const match = required(raw.match(/^---\n([\s\S]*?)\n---\n/))
  const fm = parse(match[1]) as Record<string, unknown>
  change(fm)
  await relativeWrite(
    path,
    `---\n${stringify(fm, { lineWidth: 0 })}---\n${raw.slice(match[0].length)}`,
  )
}
beforeEach(async () => {
  vi.clearAllMocks()
  model.mockReset()
  vi.mocked(atomicWriteContained).mockImplementation(io.atomicWriteContained)
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    callback: (...args: unknown[]) => void,
    _ms?: number,
    ...args: unknown[]
  ) =>
    nativeTimeout(callback, _ms === 2000 || _ms === 5000 ? 0 : _ms, ...args)) as typeof setTimeout)
  wallet = await mkdtemp(join(tmpdir(), 'dhakira-auto-lineage-'))
  config = { ...getDefaults(), walletDir: wallet, incognito: false }
  config.extraction = {
    ...config.extraction,
    model: 'synthetic',
    local: true,
    apiKey: '',
    baseUrl: 'https://invalid.example',
    consolidate: false,
  }
  facts = [FACT]
  captured = []
  store = {
    update: vi.fn(async () => undefined),
    embed: vi.fn(async () => undefined),
    search: vi.fn(async () => []),
    // These current-file lexical rows are hints, never owner or canonical authority.
    searchLex: vi.fn(async () =>
      Promise.all(
        [...captured].reverse().map(async (ref) => ({
          score: 0.95,
          filepath: 'qmd://turns/untrusted',
          body: await relativeRead(ref.path),
        })),
      ),
    ),
  } as unknown as QMDStore
  vi.mocked(extractFacts).mockImplementation(async (_text, _profile, _summary, _config, id) => ({
    ok: true,
    value: { facts, summaryUpdate: 'Synthetic summary', conversationId: id },
  }))
  vi.mocked(scoreSalience).mockResolvedValue({ score: 0.9, tier: 'core', reason: 'synthetic' })
  vi.mocked(resolveExtractor).mockReturnValue({ extract: model } as never)
  decision('ADD')
  expect(
    (
      await initializeVerifiedPolicy(wallet, {
        mode: 'same-project',
        acknowledgeLegacyOmission: true,
      })
    ).status,
  ).toBe('ready')
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(wallet, { recursive: true, force: true })
})

describe('automatic capture → fact → historical source lifecycle', () => {
  it('requires both terms in the exchange even if lexical hints include a partial hit', async () => {
    await capture('partial-hit')
    const match = await recall('PostgreSQL database decision')
    expect(store.searchLex).toHaveBeenCalledWith(
      'postgresql database',
      expect.objectContaining({ collection: 'turns' }),
    )
    expect(match.receipt?.includedTurnIds).toEqual([captured[1].id])
    expect(match.turnCount).toBe(1)
    expect((await recall('PostgreSQL restaurant decision')).text).toBeNull()
  })

  it('preserves immediate unenriched source recall, freezes exact refs, and protects them after ADD', async () => {
    const { receipt } = await capture('add')
    const immediate = await recall()
    expect(immediate.text).toContain('PostgreSQL')
    expect(immediate.receipt?.includedTurnIds.slice().sort()).toEqual(
      captured.map((ref) => ref.id).sort(),
    )
    expect(store.search).not.toHaveBeenCalled()
    expect(store.searchLex).toHaveBeenCalledWith(
      'PostgreSQL decision',
      expect.objectContaining({ collection: 'turns' }),
    )
    expect(
      (await projectRecallLifecycle(wallet, PROJECT, await candidates())).automaticLineage,
    ).toMatchObject({ unmanaged: 2, managed: 0 })
    const [session] = await reconstructSessions(wallet)
    expect(session.provenanceStatus).toBe('committed')
    expect((await extract()).ok).toBe(true)
    const [journal] = await journals()
    expect(journal.automaticLineage).toEqual({
      schemaVersion: 1,
      precision: 'batch-input',
      provenanceStatus: 'committed',
      captureSources: session.captureSources,
    })
    expect(journal.automaticLineage?.captureSources[0].planHash).toBe(receipt.planHash)
    const fact = required((await new FactRepository(wallet).listActive(PROJECT))[0])
    const detail = required(await inspectLifecycleRecord(wallet, { kind: 'claim', id: fact.id }))
    expect(detail).toMatchObject({
      lineage: 'batch-input',
      lineageCoverage: 'committed',
      authority: 'inferred',
    })
    expect(detail.sourceRefs.map((ref) => ref.id)).toEqual(captured.map((ref) => ref.id))
    expect(
      (await projectRecallLifecycle(wallet, PROJECT, await candidates())).automaticLineage,
    ).toMatchObject({ managed: 2, unmanaged: 0 })
    expect((await recall()).text).toContain('PostgreSQL')
    await softForgetMemoryFile(wallet, fact.id)
    expect((await recall()).text).toBeNull()
    for (const source of captured)
      expect(factVersion(await relativeRead(source.path))).toBe(source.sha256)
  })

  it.each([
    'removed',
    'substituted',
  ] as const)('rejects %s capture identity before recall or creation of inferred lineage', async (identity) => {
    const { receipt } = await capture('downgrade')
    expect((await recall()).text).toContain('PostgreSQL') // no enrichment required
    for (const output of receipt.plan.outputs) {
      const stripped = output.content
        .replace(/^captureLedger: 1\n/m, '')
        .replace(
          /^eventId:.*\n/m,
          identity === 'removed' ? '' : 'eventId: event_' + 'f'.repeat(32) + '\n',
        )
      await relativeWrite(output.path, stripped)
    }
    vi.mocked(store.searchLex).mockClear()
    expect((await recall()).text).toBeNull()
    expect(store.searchLex).toHaveBeenCalledOnce()
    expect(store.search).not.toHaveBeenCalled()
    expect(await reconstructSessions(wallet)).toEqual([])
    expect((await extract()).ok).toBe(true)
    expect(extractFacts).not.toHaveBeenCalled()
    expect(await new FactRepository(wallet).listActive(PROJECT)).toEqual([])
    await expect(readdir(join(wallet, '.extraction-journal'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it.each([
    'UPDATE',
    'INVALIDATE',
  ])('applies real model-stub %s and suppresses old sources without injecting inferred replacement', async (action) => {
    await capture('old')
    expect((await extract()).ok).toBe(true)
    const oldIds = captured.map((r) => r.id)
    facts = [{ ...FACT, text: 'Choose SQLite for order storage.' }]
    await capture('new')
    decision(action)
    model.mockImplementationOnce(async () => {
      const frozen = (await journals()).find((j) => j.completedAt === null)
      expect(frozen?.automaticLineage?.captureSources).toHaveLength(1)
      for (const ref of captured.slice(2))
        expect(JSON.parse(await relativeRead(automaticFencePath(ref.id))).status).toBe('pending')
      return {
        ok: true,
        value: {
          choices: [{ message: { content: JSON.stringify({ action, targetId: 'candidate_1' }) } }],
        },
      }
    })
    expect((await extract()).ok).toBe(true)
    const projection = await projectRecallLifecycle(wallet, PROJECT, await candidates())
    expect(projection.turns.map((r) => r.turnPair.id)).toEqual(captured.slice(2).map((r) => r.id))
    expect(projection.claims).toEqual([])
    const response = await recall()
    expect(response.receipt?.includedTurnIds.some((id) => oldIds.includes(id))).toBe(false)
    expect(response.text).not.toContain('Choose SQLite for order storage.')
    expect((await new FactRepository(wallet).listActive(PROJECT)).map((f) => f.text)).toEqual([
      'Choose SQLite for order storage.',
    ])
  })

  it('NOOP never attaches inferred ancestry to an existing fact or silently clears the dependency set', async () => {
    await capture('first')
    expect((await extract()).ok).toBe(true)
    const [existing] = await new FactRepository(wallet).listActive(PROJECT)
    await capture('duplicate')
    expect((await extract()).ok).toBe(true)
    expect((await new FactRepository(wallet).read(existing.id))?.version).toBe(existing.version)
    const projection = await projectRecallLifecycle(wallet, PROJECT, await candidates())
    expect(projection.turns.map((r) => r.turnPair.id)).toEqual(
      captured.slice(0, 2).map((r) => r.id),
    )
    const duplicateJournal = (await journals()).find((j) => j.actions[0].decision.action === 'NOOP')
    expect(duplicateJournal).toBeDefined()
    expect(JSON.parse(await relativeRead(automaticFencePath(captured[2].id)))).toMatchObject({
      status: 'complete',
      noop: true,
      dependencies: [],
    })
  })

  it('zero-fact completion is explicit and not confused with missing fences', async () => {
    facts = []
    await capture('nothing')
    expect((await extract()).ok).toBe(true)
    expect(JSON.parse(await relativeRead(automaticFencePath(captured[0].id)))).toMatchObject({
      status: 'complete',
      noop: false,
      dependencies: [],
    })
    expect((await recall()).text).toContain('PostgreSQL')
  })

  it.each([
    'registry',
    'fence',
    'journal',
    'fact',
  ] as const)('fails closed on a missing expected %s and never rebuilds from search', async (kind) => {
    await capture('missing')
    expect((await extract()).ok).toBe(true)
    const [j] = await journals()
    const id = required(j.actions[0].replacement).id
    const path = {
      registry: AUTOMATIC_REGISTRY_PATH,
      fence: automaticFencePath(captured[0].id),
      journal: automaticJournalPath(j.id),
      fact: `memories/${id}.md`,
    }[kind]
    await rm(join(wallet, path))
    const result = await projectRecallLifecycle(wallet, PROJECT, (await candidates()).slice(0, 1))
    expect(result.status).toBe('ready')
    expect(result.turns).toEqual([])
    await expect(relativeRead(path)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each([
    'registry',
    'fence',
    'journal',
    'fact',
  ] as const)('fails closed on a corrupt expected %s', async (kind) => {
    await capture('corrupt')
    expect((await extract()).ok).toBe(true)
    const [j] = await journals()
    const id = required(j.actions[0].replacement).id
    const path = {
      registry: AUTOMATIC_REGISTRY_PATH,
      fence: automaticFencePath(captured[0].id),
      journal: automaticJournalPath(j.id),
      fact: `memories/${id}.md`,
    }[kind]
    await relativeWrite(path, '{invalid synthetic record')
    expect(
      (await projectRecallLifecycle(wallet, PROJECT, (await candidates()).slice(0, 1))).turns,
    ).toEqual([])
  })

  it.each([
    'scope',
    'version',
    'reciprocal',
    'superseded',
    'expired',
  ])('omits whole sources on changed fact %s', async (kind) => {
    await capture('changed')
    expect((await extract()).ok).toBe(true)
    const [fact] = await new FactRepository(wallet).listActive(PROJECT)
    await changeFact(fact.id, (fm) => {
      if (kind === 'scope') fm.projectId = 'explicit:other'
      if (kind === 'version') fm.category = 'PREFERENCE'
      if (kind === 'reciprocal') delete fm.automaticLineage
      if (kind === 'superseded') fm.supersededBy = 'mem_other'
      if (kind === 'expired') {
        fm.salienceTier = 'trivia'
        fm.expiresAt = '2020-01-01T00:00:00Z'
      }
    })
    expect((await recall()).text).toBeNull()
  })

  it('does not trust a truncated dependency list even with a matching root checksum', async () => {
    await capture('truncated')
    facts = [FACT, { ...FACT, text: 'Prefer reproducible deterministic deployment.' }]
    expect((await extract()).ok).toBe(true)
    const path = automaticFencePath(captured[0].id)
    const fence = JSON.parse(await relativeRead(path))
    fence.dependencies.pop()
    const raw = JSON.stringify(fence)
    await relativeWrite(path, raw)
    const registry = JSON.parse(await relativeRead(AUTOMATIC_REGISTRY_PATH))
    registry.entries[captured[0].id].fenceHash = factVersion(raw)
    await relativeWrite(AUTOMATIC_REGISTRY_PATH, JSON.stringify(registry))
    expect(
      (await projectRecallLifecycle(wallet, PROJECT, (await candidates()).slice(0, 1))).turns,
    ).toEqual([])
  })

  it('preserves owner correction when inferred dependencies retire or automatic metadata is unavailable', async () => {
    await capture('owner')
    expect((await extract()).ok).toBe(true)
    const [inferred] = await new FactRepository(wallet).listActive(PROJECT)
    const source = required(
      await inspectLifecycleRecord(wallet, { kind: 'turn', id: captured[0].id }),
    )
    const preview = await previewLifecycleMutation(wallet, {
      kind: 'correct',
      projectId: PROJECT,
      target: source.ref,
      replacement: 'SQLite is the current owner-approved database.',
    })
    const receipt = await commitLifecycleMutation(wallet, {
      operationId: preview.operationId,
      previewDigest: preview.previewDigest,
      confirmation: 'apply',
    })
    expect(receipt.durable).toBe(true)
    await softForgetMemoryFile(wallet, inferred.id)
    await rm(join(wallet, AUTOMATIC_REGISTRY_PATH))
    // PostgreSQL exists only in the verified old turn, database only in its correction.
    const result = await recall('PostgreSQL database decision')
    expect(result.text).toContain('SQLite is the current owner-approved database.')
    expect(result.text).not.toContain('PostgreSQL')
    expect((await recall('PostgreSQL restaurant decision')).text).toBeNull()
    expect(result.receipt?.includedClaimIds).toEqual([receipt.replacementId])
    expect(result.turnCount).toBe(0)
  })

  it('stops before a predecessor retirement when pending fence publication fails', async () => {
    await capture('first')
    expect((await extract()).ok).toBe(true)
    const [old] = await new FactRepository(wallet).listActive(PROJECT)
    facts = [{ ...FACT, text: 'Choose SQLite for order storage.' }]
    await capture('second')
    decision('UPDATE')
    vi.mocked(atomicWriteContained).mockImplementation(async (root, path, raw, options) => {
      if (path === automaticFencePath(captured[2].id)) throw new Error('synthetic fence fault')
      return io.atomicWriteContained(root, path, raw, options)
    })
    expect((await extract()).ok).toBe(false)
    expect((await new FactRepository(wallet).read(old.id))?.version).toBe(old.version)
    const projection = await projectRecallLifecycle(wallet, PROJECT, await candidates())
    expect(projection.turns.map((r) => r.turnPair.id)).toEqual(
      captured.slice(0, 2).map((r) => r.id),
    )
  })

  it.each([
    'fact-published',
    'journal-complete',
    'fence-complete',
  ])('restarts after %s without re-extraction, then keeps new captures out of frozen ancestry', async (point) => {
    await capture('retry-first')
    let tripped = false
    vi.mocked(atomicWriteContained).mockImplementation(async (root, path, raw, options) => {
      const hit =
        !tripped &&
        (point === 'fact-published'
          ? path.startsWith('memories/')
          : point === 'journal-complete'
            ? path.startsWith('.extraction-journal/') && JSON.parse(raw).completedAt !== null
            : path.startsWith('.automatic-lineage/sources/') &&
              JSON.parse(raw).status === 'complete')
      await io.atomicWriteContained(root, path, raw, options)
      if (hit) {
        tripped = true
        throw new Error('synthetic lost acknowledgment')
      }
    })
    expect((await extract()).ok).toBe(false)
    expect(tripped).toBe(true)
    expect((await recall()).text).toBeNull()
    const original = (await journals())[0]
    const oldRefs = original.automaticLineage
    const extractedCalls = vi.mocked(extractFacts).mock.calls.length
    await capture('retry-later')
    vi.mocked(atomicWriteContained).mockImplementation(io.atomicWriteContained)
    facts = [{ ...FACT, text: 'Prefer reproducible deterministic deployments.' }]
    expect((await extract()).ok).toBe(true)
    const replayed = (await journals()).find((j) => j.id === original.id)
    expect(replayed?.automaticLineage).toEqual(oldRefs)
    expect(vi.mocked(extractFacts).mock.calls.length).toBe(extractedCalls + 1)
    expect(await new FactRepository(wallet).list()).toHaveLength(2)
    expect((await extract()).ok).toBe(true)
    expect(await new FactRepository(wallet).list()).toHaveLength(2)
  })

  it('bounds action capacity before any effect and preserves retryable frozen input', async () => {
    await capture('capacity')
    facts = Array.from({ length: AUTOMATIC_LINEAGE_LIMITS.facts + 1 }, (_, i) => ({
      ...FACT,
      text: `Fact ${i}`,
    }))
    expect((await extract()).ok).toBe(false)
    expect(await new FactRepository(wallet).list()).toEqual([])
    // No enrollment/fact effects have occurred; the capture remains unenriched historical evidence.
    expect(
      Object.keys(JSON.parse(await relativeRead(AUTOMATIC_REGISTRY_PATH)).entries),
    ).toHaveLength(0)
  })

  it('rejects cross-project candidate source projection', async () => {
    await capture('scope')
    expect((await extract()).ok).toBe(true)
    expect(
      (await projectRecallLifecycle(wallet, 'explicit:other', await candidates())).turns,
    ).toEqual([])
  })

  it('does not recreate a missing enrolled registry through policy replay or bootstrap', async () => {
    await capture('missing-root')
    expect((await extract()).ok).toBe(true)
    const prior = await relativeRead('.lifecycle/policy.json')
    await rm(join(wallet, AUTOMATIC_REGISTRY_PATH))
    await initializeVerifiedPolicy(wallet, {
      mode: 'same-project',
      acknowledgeLegacyOmission: true,
    })
    expect(await relativeRead('.lifecycle/policy.json')).toBe(prior)
    await expect(
      initializeAutomaticLineage(wallet, { acknowledgeUnmanagedHistory: true }),
    ).rejects.toMatchObject({ code: 'automatic_lineage_recovery_required' })
    expect((await recall()).text).toBeNull()
  })

  it('keeps old policy byte-identical and unmanaged instead of silently initializing', async () => {
    const policy = required(
      (await readVerifiedPolicy(wallet)).status === 'ready'
        ? JSON.parse(await relativeRead('.lifecycle/policy.json'))
        : null,
    )
    delete policy.automaticLineage
    const raw = JSON.stringify(policy)
    await relativeWrite('.lifecycle/policy.json', raw)
    await rm(join(wallet, AUTOMATIC_REGISTRY_PATH))
    await initializeVerifiedPolicy(wallet, {
      mode: 'same-project',
      acknowledgeLegacyOmission: true,
    })
    expect(await relativeRead('.lifecycle/policy.json')).toBe(raw)
    await capture('old-policy')
    expect((await recall()).text).toContain('PostgreSQL')
    expect((await extract()).ok).toBe(false)
    await expect(relativeRead(AUTOMATIC_REGISTRY_PATH)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

it('retains typed exact-duplicate ancestry without reviving retired historical sources', async () => {
  const { applyConsolidation, loadActiveMemories } = await import('../../src/store/consolidate.js')
  await capture('ancestry')
  expect((await extract()).ok).toBe(true)
  const repository = new FactRepository(wallet)
  const [original] = await repository.listActive(PROJECT)
  // A genuine legacy duplicate carries no fabricated turn IDs or automatic enrollment.
  await repository.create(
    'mem_legacy_duplicate',
    original.content
      .replace(/^id: .*$/m, 'id: mem_legacy_duplicate')
      .replace(/^automaticLineage:\n(?:^[ \t].*\n)*/m, '')
      .replace(/^operationId: .*\n/m, ''),
  )
  const cluster = await loadActiveMemories(wallet)
  expect(cluster).toHaveLength(2)
  const result = await applyConsolidation(
    wallet,
    store,
    [
      {
        cluster,
        decision: {
          action: 'MERGE',
          text: FACT.text,
          category: FACT.category,
        },
      },
    ],
    buildExtractionHarness(config.extraction),
  )
  expect(result).toMatchObject({ merged: 1, sourcesSuperseded: 2 })
  const [successor] = await repository.listActive(PROJECT)
  expect(successor.metadata.consolidationSources).toHaveLength(2)
  const detail = required(await inspectLifecycleRecord(wallet, { kind: 'claim', id: successor.id }))
  expect(detail.sourceRefs.map((r) => r.id)).toEqual(captured.map((r) => r.id))
  expect(detail.lineageCoverage).toBe('unknown')
  expect((await recall()).text).toBeNull()
  expect((await repository.read(original.id))?.metadata.automaticLineage).toEqual(
    original.metadata.automaticLineage,
  )
  // Second generation preserves transitive edges, never parses plus-joined IDs as turns.
  const copy = successor.content
    .replace(/^id: .*$/m, 'id: mem_later_duplicate')
    .replace(/^consolidationPolicy: .*\n/m, '')
    .replace(/^consolidationSources:\n(?:^[ \t-].*\n)*/m, '')
    .replace(/^consolidated: true\n/m, '')
    .replace(/^operationId: .*\n/m, '')
  await repository.create('mem_later_duplicate', copy)
  const next = await applyConsolidation(
    wallet,
    store,
    [
      {
        cluster: await loadActiveMemories(wallet),
        decision: {
          action: 'MERGE',
          text: FACT.text,
          category: FACT.category,
        },
      },
    ],
    buildExtractionHarness(config.extraction),
  )
  expect(next.merged).toBe(1)
  const [latest] = await repository.listActive(PROJECT)
  expect(
    required(await inspectLifecycleRecord(wallet, { kind: 'claim', id: latest.id })).sourceRefs.map(
      (r) => r.id,
    ),
  ).toEqual(captured.map((r) => r.id))
  expect((await recall()).text).toBeNull()
})

it('mixed coverage protects only exact ledger sources and leaves legacy ancestry explicitly unknown', async () => {
  const { writeTurnPairWithContent, buildTurnFilePath } = await import('../../src/capture/turns.js')
  const { receipt } = await capture('mixed')
  const archive = required(receipt.plan.outputs.find((o) => o.kind === 'archive'))
  await relativeWrite(
    'conversations/legacy.md',
    archive.content
      .replace(/^id: .*$/m, 'id: conv_legacy')
      .replace(/^captureLedger: .*\n/m, '')
      .replace(/^eventId: .*\n/m, ''),
  )
  const pair = {
    ...required(parseTurnPairFromBody(await relativeRead(captured[0].path))),
    id: 'turn_legacy',
    sessionId: 'conv_legacy',
    eventId: undefined,
    captureLedger: undefined,
  }
  expect((await writeTurnPairWithContent(pair, wallet)).ok).toBe(true)
  const path = buildTurnFilePath(wallet, pair).slice(wallet.length + 1)
  captured.push({ id: pair.id, path, sha256: factVersion(await relativeRead(path)) })
  const [session] = await reconstructSessions(wallet)
  expect(session.provenanceStatus).toBe('mixed')
  expect((await extract()).ok).toBe(true)
  const [fact] = await new FactRepository(wallet).listActive(PROJECT)
  const detail = required(await inspectLifecycleRecord(wallet, { kind: 'claim', id: fact.id }))
  expect(detail.lineageCoverage).toBe('mixed')
  expect(detail.sourceRefs).toHaveLength(2)
  await softForgetMemoryFile(wallet, fact.id)
  const result = await projectRecallLifecycle(wallet, PROJECT, await candidates())
  expect(result.turns.map((r) => r.turnPair.id)).toEqual(['turn_legacy'])
  expect(result.automaticLineage).toMatchObject({
    managed: 0,
    unmanaged: 1,
    omitted: 2,
    legacyCoverage: 'unknown',
  })
})

it('publishes the exact trivia deadline and observes real scheduled forget without rewriting sources', async () => {
  const { runForget } = await import('../../src/store/forget.js')
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(new Date('2026-10-07T03:00:00Z'))
    vi.mocked(scoreSalience).mockResolvedValue({ score: 0.1, tier: 'trivia', reason: 'synthetic' })
    await capture('expiry')
    expect((await extract()).ok).toBe(true)
    const [fact] = await new FactRepository(wallet).listActive(PROJECT)
    const expires = String(fact.metadata.expiresAt)
    expect((await projectRecallLifecycle(wallet, PROJECT, await candidates())).validUntil).toBe(
      expires,
    )
    vi.setSystemTime(new Date(Date.parse(expires) + 86_400_000))
    expect((await recall()).text).toBeNull()
    const result = await runForget(wallet, store)
    expect(result.ok).toBe(true)
    expect((await new FactRepository(wallet).read(fact.id))?.metadata.forgottenAt).toBeTruthy()
    for (const ref of captured) expect(factVersion(await relativeRead(ref.path))).toBe(ref.sha256)
  } finally {
    vi.useRealTimers()
  }
})

it('runs capture → committed reconstruction → journal → fact → real SQLite lexical recall without model search', async () => {
  const { createWalletStore, getStoreRuntime } = await import('../../src/retrieval/store.js')
  const opened = await createWalletStore(wallet, { modelsResident: false })
  if (!opened.ok) throw opened.error
  const native = opened.value
  store = new Proxy(native, {
    get(target, key) {
      if (key === 'search' || key === 'embed')
        return async () => {
          throw new Error('synthetic models disabled')
        }
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  try {
    await withWalletActivity(
      wallet,
      'test:lexical-lineage',
      async () => {
        await capture('real-lexical')
        await store.update()
        expect((await recall()).text).toContain('PostgreSQL')
        expect((await extract()).ok).toBe(true)
        const [journal] = await journals()
        const [fact] = await new FactRepository(wallet).listActive(PROJECT)
        expect(journal.actions[0].replacement?.id).toBe(fact.id)
        expect((await recall()).text).toContain('PostgreSQL')
        await softForgetMemoryFile(wallet, fact.id)
        expect((await recall()).text).toBeNull()
        for (const ref of captured)
          expect(factVersion(await relativeRead(ref.path))).toBe(ref.sha256)
      },
      getStoreRuntime(native),
    )
  } finally {
    await native.close()
  }
}, 20_000)

it('keeps all source fences pending across a partially applied multi-fact batch', async () => {
  await capture('partial-batch')
  facts = [FACT, { ...FACT, text: 'Prefer reproducible deterministic deployments.' }]
  let writes = 0
  vi.mocked(atomicWriteContained).mockImplementation(async (root, path, raw, options) => {
    if (path.startsWith('memories/') && ++writes === 2)
      throw new Error('synthetic second-fact failure')
    return io.atomicWriteContained(root, path, raw, options)
  })
  expect((await extract()).ok).toBe(false)
  expect(await new FactRepository(wallet).list()).toHaveLength(1)
  expect((await recall()).text).toBeNull()
  expect((await journals())[0].actions.map((a) => a.applied)).toEqual([true, false])
  vi.mocked(atomicWriteContained).mockImplementation(io.atomicWriteContained)
  expect((await extract()).ok).toBe(true)
  expect(vi.mocked(extractFacts)).toHaveBeenCalledTimes(1)
  expect(await new FactRepository(wallet).list()).toHaveLength(2)
  expect((await recall()).text).toContain('PostgreSQL')
})

it('reads only candidate dependencies, not unrelated canonical fact files', async () => {
  await capture('bounded-read')
  expect((await extract()).ok).toBe(true)
  await relativeWrite('memories/mem_unrelated.md', 'invalid unrelated canonical record')
  vi.spyOn(FactRepository.prototype, 'list').mockRejectedValue(
    new Error('full wallet scan forbidden'),
  )
  expect((await recall()).text).toContain('PostgreSQL')
})

it('rejects oversized dependent files before parsing them', async () => {
  await capture('oversized')
  expect((await extract()).ok).toBe(true)
  const [fact] = await new FactRepository(wallet).listActive(PROJECT)
  await relativeWrite(
    `memories/${fact.id}.md`,
    'x'.repeat(AUTOMATIC_LINEAGE_LIMITS.recordBytes + 1),
  )
  expect((await recall()).text).toBeNull()
})

it('does not evict older enrollment when the canonical registry reaches capacity', async () => {
  await capture('capacity-old')
  expect((await extract()).ok).toBe(true)
  const before = JSON.parse(await relativeRead(AUTOMATIC_REGISTRY_PATH))
  const exemplar = before.entries[captured[0].id]
  for (let i = 2; i < AUTOMATIC_LINEAGE_LIMITS.enrolledSources; i++) {
    const id = `turn_capacity_${i}`
    before.entries[id] = {
      ...exemplar,
      fence: { ...exemplar.fence, source: { ...exemplar.fence.source, id } },
    }
  }
  await relativeWrite(AUTOMATIC_REGISTRY_PATH, JSON.stringify(before))
  await capture('capacity-new')
  facts = [{ ...FACT, text: 'Choose SQLite for order storage.' }]
  decision('UPDATE')
  expect((await extract()).ok).toBe(false)
  expect(await new FactRepository(wallet).listActive(PROJECT)).toHaveLength(1)
  const after = JSON.parse(await relativeRead(AUTOMATIC_REGISTRY_PATH))
  expect(after).toEqual(before)
  expect(after.entries[captured[0].id].fenceHash).toBe(exemplar.fenceHash)
})

it('requires owner confirmation even when a new managed extraction proposes an UPDATE', async () => {
  await capture('protected-first')
  expect((await extract()).ok).toBe(true)
  const [inferred] = await new FactRepository(wallet).listActive(PROJECT)
  const source = required(
    await inspectLifecycleRecord(wallet, { kind: 'turn', id: captured[0].id }),
  )
  const preview = await previewLifecycleMutation(wallet, {
    kind: 'correct',
    projectId: PROJECT,
    target: source.ref,
    replacement: 'PostgreSQL is the current owner-approved database.',
  })
  const receipt = await commitLifecycleMutation(wallet, {
    operationId: preview.operationId,
    previewDigest: preview.previewDigest,
    confirmation: 'apply',
  })
  const owner = required(await new FactRepository(wallet).read(required(receipt.replacementId)))
  await softForgetMemoryFile(wallet, inferred.id)
  await capture('protected-new')
  facts = [{ ...FACT, text: 'SQLite is the inferred current database.' }]
  decision('UPDATE')
  expect((await extract()).ok).toBe(false)
  expect((await new FactRepository(wallet).read(owner.id))?.version).toBe(owner.version)
  expect((await recall()).text).toContain('PostgreSQL is the current owner-approved database.')
  expect((await new FactRepository(wallet).listActive(PROJECT)).map((fact) => fact.id)).toEqual([
    owner.id,
  ])
})

it.each([
  'missing-version',
  'wrong-version',
  'applied-string',
  'completion-number',
])('rejects a corrupted journal envelope: %s', async (kind) => {
  await capture('envelope')
  expect((await extract()).ok).toBe(true)
  const [journal] = await journals()
  const damaged = JSON.parse(await relativeRead(automaticJournalPath(journal.id)))
  if (kind === 'missing-version') delete damaged.version
  if (kind === 'wrong-version') damaged.version = 2
  if (kind === 'applied-string') damaged.actions[0].applied = 'false'
  if (kind === 'completion-number') damaged.completedAt = 1
  await relativeWrite(automaticJournalPath(journal.id), JSON.stringify(damaged))
  expect((await recall()).text).toBeNull()
})

it('accounts for all capture-output bytes once per event and honors the aggregate projection budget', async () => {
  const { AutomaticSourceReader } = await import('../../src/store/automatic-lineage-reader.js')
  const captureModule = await import('../../src/capture/commit.js')
  const { receipt } = await capture('budget-first')
  await capture('budget-second')
  const normalizer = vi.spyOn(captureModule, 'createCapturePlan')
  const reader = new AutomaticSourceReader(wallet, true)
  for (const ref of captured.slice(0, 2)) {
    const raw = await relativeRead(ref.path)
    expect(
      (await reader.resolve(required(parseTurnPairFromBody(raw)), ref.path, raw)).allowed,
    ).toBe(true)
  }
  expect(normalizer).toHaveBeenCalledTimes(1)
  const expectedBytes = await Promise.all(
    [
      AUTOMATIC_REGISTRY_PATH,
      `sources/capture-plans/${receipt.eventId}.json`,
      `sources/captures/${receipt.eventId}.json`,
      ...receipt.plan.outputs.map((output) => output.path),
    ].map(async (path) => Buffer.byteLength(await relativeRead(path))),
  )
  expect(reader.budget.bytes).toBe(expectedBytes.reduce((a, b) => a + b, 0))
  // Deterministic near-capacity seam: prior candidates consumed this projection's budget.
  reader.budget.bytes = AUTOMATIC_LINEAGE_LIMITS.readBytes
  const next = captured[2]
  const raw = await relativeRead(next.path)
  expect((await reader.resolve(required(parseTurnPairFromBody(raw)), next.path, raw)).allowed).toBe(
    false,
  )
})

it('preserves independent owner claims when an inferred dependency expires before projection returns', async () => {
  const { AutomaticSourceReader } = await import('../../src/store/automatic-lineage-reader.js')
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(new Date('2026-10-07T03:00:00Z'))
    await capture('clock-owner')
    expect((await extract()).ok).toBe(true)
    const source = required(
      await inspectLifecycleRecord(wallet, { kind: 'turn', id: captured[0].id }),
    )
    const preview = await previewLifecycleMutation(wallet, {
      kind: 'correct',
      projectId: PROJECT,
      target: source.ref,
      replacement: 'Owner statement remains independent.',
    })
    const receipt = await commitLifecycleMutation(wallet, {
      operationId: preview.operationId,
      previewDigest: preview.previewDigest,
      confirmation: 'apply',
    })
    facts = [{ ...FACT, text: 'Prefer reproducible deterministic deployments.' }]
    vi.mocked(scoreSalience).mockResolvedValue({ score: 0.1, tier: 'trivia', reason: 'synthetic' })
    await capture('clock-inferred')
    expect((await extract()).ok).toBe(true)
    const original = AutomaticSourceReader.prototype.resolve
    vi.spyOn(AutomaticSourceReader.prototype, 'resolve').mockImplementation(async function (
      this: InstanceType<typeof AutomaticSourceReader>,
      pair,
      path,
      raw,
    ) {
      const result = await original.call(this, pair, path, raw)
      if (result.validUntil) vi.setSystemTime(new Date(Date.parse(result.validUntil) + 1))
      return result
    })
    const result = await projectRecallLifecycle(wallet, PROJECT, await candidates())
    expect(result.status).toBe('ready')
    expect(result.turns).toEqual([])
    expect(result.validUntil).toBeNull()
    expect(result.claims.map((claim) => claim.ref.id)).toEqual([receipt.replacementId])
  } finally {
    vi.useRealTimers()
  }
})

it('does not downgrade an enrolled source after markers and the expected fence are removed', async () => {
  const { writeTurnPairWithContent, buildTurnFilePath } = await import('../../src/capture/turns.js')
  await capture('no-downgrade')
  expect((await extract()).ok).toBe(true)
  const original = captured[0]
  const pair = {
    ...required(parseTurnPairFromBody(await relativeRead(original.path))),
    eventId: undefined,
    captureLedger: undefined,
  }
  expect((await writeTurnPairWithContent(pair, wallet)).ok).toBe(true)
  const path = buildTurnFilePath(wallet, pair).slice(wallet.length + 1)
  await rm(join(wallet, automaticFencePath(pair.id)))
  captured = [{ id: pair.id, path, sha256: factVersion(await relativeRead(path)) }]
  expect((await recall()).text).toBeNull()
})

it('does not trust a managed source after its committed capture proof becomes unavailable', async () => {
  const { receipt } = await capture('capture-proof')
  expect((await extract()).ok).toBe(true)
  await rm(join(wallet, `sources/captures/${receipt.eventId}.json`))
  expect((await projectRecallLifecycle(wallet, PROJECT, await candidates())).turns).toEqual([])
})

it.each([
  'composition',
  'lease release',
] as const)('full recall recomposes only current owner claims after inferred expiry during %s', async (boundary) => {
  const builder = await import('../../src/injection/builder.js')
  const locks = await import('../../src/store/wallet-lock.js')
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(new Date('2026-10-07T03:00:00Z'))
    await capture('late-owner')
    expect((await extract()).ok).toBe(true)
    const source = required(
      await inspectLifecycleRecord(wallet, { kind: 'turn', id: captured[0].id }),
    )
    const preview = await previewLifecycleMutation(wallet, {
      kind: 'correct',
      projectId: PROJECT,
      target: source.ref,
      replacement: 'Owner statement remains independent of inferred expiry.',
    })
    const receipt = await commitLifecycleMutation(wallet, {
      operationId: preview.operationId,
      previewDigest: preview.previewDigest,
      confirmation: 'apply',
    })
    facts = [{ ...FACT, text: 'Prefer reproducible deterministic deployments.' }]
    vi.mocked(scoreSalience).mockResolvedValue({ score: 0.1, tier: 'trivia', reason: 'synthetic' })
    await capture('late-inferred')
    expect((await extract()).ok).toBe(true)
    const inferred = required(
      (await new FactRepository(wallet).listActive(PROJECT)).find(
        (f) => f.metadata.salienceTier === 'trivia',
      ),
    )
    const expiry = Date.parse(String(inferred.metadata.expiresAt))
    expect(Number.isFinite(expiry)).toBe(true)
    vi.setSystemTime(new Date(expiry - 1))
    let advanced = false
    if (boundary === 'composition') {
      const compose = builder.buildInjectionBlock
      vi.spyOn(builder, 'buildInjectionBlock').mockImplementation((...args) => {
        const value = compose(...args)
        if (!advanced) {
          advanced = true
          vi.setSystemTime(new Date(expiry + 1))
        }
        return value
      })
    } else {
      const locked = locks.withWalletWriteLock
      vi.spyOn(locks, 'withWalletWriteLock').mockImplementation(
        async <T>(dir: string, work: () => Promise<T>): Promise<T> => {
          const value = await locked(dir, work)
          // Recall separates a callback failure from an unconfirmed lease release.
          // Advance only after the real lock has returned a successful snapshot.
          const snapshot = value && typeof value === 'object' && 'ok' in value && value.ok === true && 'value' in value
            ? value.value
            : value
          if (
            !advanced &&
            snapshot &&
            typeof snapshot === 'object' &&
            'result' in snapshot &&
            'validUntil' in snapshot
          ) {
            advanced = true
            vi.setSystemTime(new Date(expiry + 1))
          }
          return value
        },
      )
    }
    // Only the verified source supplies these terms, not the replacement text.
    const result = await recall('PostgreSQL order storage')
    expect(advanced).toBe(true)
    expect(result.text).toContain('Owner statement remains independent')
    expect(result.text).not.toContain('PostgreSQL')
    expect(result.turnCount).toBe(0)
    expect(result.receipt).toMatchObject({
      includedTurnIds: [],
      includedClaimIds: [receipt.replacementId],
      delivery: 'unverified',
      fallback: 'source-expired-owner-only',
      outcome: 'prepared',
    })
    expect(result.receipt?.outputHash).toBe(factVersion(required(result.text)))
    expect(await relativeRead(captured[0].path)).toContain('PostgreSQL')
  } finally {
    vi.useRealTimers()
  }
})

// Post-retrieval cuts: the index/loader snapshot is valid before canonical files change.
describe('canonical capture eligibility recheck', () => {
  it.each([
    'removed',
    'substituted',
  ] as const)('rejects previously retrieved candidates after capture identity is %s', async (identity) => {
    const { receipt } = await capture('canonical-cut')
    const prior = await candidates()
    expect((await projectRecallLifecycle(wallet, PROJECT, prior)).turns).toHaveLength(2)
    await stripCaptureIdentity(receipt, identity)
    const projected = await projectRecallLifecycle(wallet, PROJECT, prior)
    expect(projected.status).toBe('ready')
    expect(projected.turns).toEqual([])
    expect(projected.automaticLineage).toMatchObject({ omitted: 2 })
    expect(extractFacts).not.toHaveBeenCalled()
  })

  it.each([
    'removed',
    'substituted',
  ] as const)('full recall rejects %s identity changed after real search returns', async (identity) => {
    const search = await import('../../src/retrieval/search.js')
    const { receipt } = await capture('full-recall-cut')
    expect((await recall()).text).toContain('PostgreSQL')
    const original = search.searchTurns
    let retrieved = 0
    vi.spyOn(search, 'searchTurns').mockImplementation(async (...args) => {
      const result = await original(...args)
      if (result.ok) retrieved = result.value.length
      await stripCaptureIdentity(receipt, identity)
      return result
    })
    const result = await recall()
    expect(retrieved).toBe(2)
    expect(result.text).toBeNull()
    expect(result.turnCount).toBe(0)
    expect(result.receipt?.includedTurnIds ?? []).toEqual([])
    expect(extractFacts).not.toHaveBeenCalled()
  })

  it.each([
    'removed',
    'substituted',
  ] as const)('keeps independent owner claims while rejecting unrelated %s capture identity', async (identity) => {
    await capture('owner-source')
    const source = required(
      await inspectLifecycleRecord(wallet, { kind: 'turn', id: captured[0].id }),
    )
    const preview = await previewLifecycleMutation(wallet, {
      kind: 'correct',
      projectId: PROJECT,
      target: source.ref,
      replacement: 'SQLite is the current independent owner-approved database.',
    })
    const committed = await commitLifecycleMutation(wallet, {
      operationId: preview.operationId,
      previewDigest: preview.previewDigest,
      confirmation: 'apply',
    })
    expect(committed.durable).toBe(true)
    const { receipt } = await capture('unrelated-source')
    const prior = (await candidates()).slice(2)
    await stripCaptureIdentity(receipt, identity)
    const projected = await projectRecallLifecycle(wallet, PROJECT, prior)
    expect(projected.status).toBe('ready')
    expect(projected.turns).toEqual([])
    expect(projected.claims.map((claim) => claim.ref.id)).toEqual([committed.replacementId])
    const result = await recall('PostgreSQL database decision')
    expect(result.text).toContain('SQLite is the current independent owner-approved database.')
    expect(
      result.receipt?.includedTurnIds.some((id) => captured.slice(2).some((r) => r.id === id)),
    ).toBe(false)
    expect(result.receipt?.includedClaimIds).toEqual([committed.replacementId])
    expect(extractFacts).not.toHaveBeenCalled()
  })

  it.each([
    'complete',
    'corrupt-plan',
    'orphan-marker',
  ] as const)('allows genuine legacy compatibility only with a complete negative inventory: %s', async (inventory) => {
    const { writeTurnPairWithContent, buildTurnFilePath } = await import(
      '../../src/capture/turns.js'
    )
    await capture('unrelated-ledger')
    const pair = {
      ...required(parseTurnPairFromBody(await relativeRead(captured[0].path))),
      id: 'turn_legacy_control',
      eventId: undefined,
      captureLedger: undefined,
    }
    expect((await writeTurnPairWithContent(pair, wallet)).ok).toBe(true)
    const path = buildTurnFilePath(wallet, pair).slice(wallet.length + 1)
    const raw = await relativeRead(path)
    if (inventory !== 'complete') {
      const dir = inventory === 'corrupt-plan' ? 'capture-plans' : 'captures'
      await relativeWrite('sources/' + dir + '/event_' + 'e'.repeat(32) + '.json', '{}')
    }
    const projected = await projectRecallLifecycle(wallet, PROJECT, [
      { turnPair: pair, score: 0.95, source: 'synthetic-legacy-candidate' },
    ])
    expect(projected.status).toBe('ready')
    expect(projected.turns).toHaveLength(inventory === 'complete' ? 1 : 0)
    if (inventory === 'complete') {
      expect(projected.automaticLineage).toMatchObject({ unmanaged: 1, legacyCoverage: 'unknown' })
    }
    expect(await relativeRead(path)).toBe(raw)
    expect(extractFacts).not.toHaveBeenCalled()
  })
})
