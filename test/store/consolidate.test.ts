import { spawn } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parse, stringify } from 'yaml'

// Mock buildExtractionHarness so runConsolidation gets our FAKE harness instead
// of a real model handle — this file must NEVER load the qmd/llama models. The
// store is mocked too (search/update). Mirrors the salience tests' injection.
vi.mock('../../src/extraction/extract.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/extraction/extract.js')>()
  return { ...actual, buildExtractionHarness: vi.fn() }
})

import { buildTurnFilePath, type TurnPair, writeTurnPair } from '../../src/capture/turns.js'
import { buildExtractionHarness } from '../../src/extraction/extract.js'
import { buildMemoryContent, writeMemoryFile } from '../../src/extraction/runner.ts'
import type { MemoryRecord } from '../../src/extraction/types.ts'
import type { ModelHarness } from '../../src/harness/harness.ts'
import type { HarnessRunOptions, HarnessRunResult, HarnessTask } from '../../src/harness/types.ts'
import type { Result } from '../../src/proxy/types.ts'
import {
  type ActiveMemory,
  applyConsolidation,
  canonicalizeId,
  clusterMemories,
  consolidateCluster,
  loadActiveMemories,
  type MergeDecision,
  runConsolidation,
  validateMerge,
  verifyMergeCoverage,
} from '../../src/store/consolidate.ts'
import { FactRepository } from '../../src/store/fact-repository.ts'
import { runForget } from '../../src/store/forget.js'
import {
  commitLifecycleMutation,
  inspectLifecycleRecord,
  previewLifecycleMutation,
  projectRecallLifecycle,
} from '../../src/store/lifecycle.js'
import { initializeVerifiedPolicy } from '../../src/store/policy.js'
import {
  assertWalletWriteLock,
  inspectWalletWriteLock,
  isWalletWriteLockError,
  WALLET_WRITE_RECOVERY_FILE,
  withWalletWriteLock,
} from '../../src/store/wallet-lock.js'

// ---------------------------------------------------------------------------
// Fakes — a consolidation-only ModelHarness + a mock QMDStore.
// Exact duplicate metadata is inherited; no salience model runs.
// ---------------------------------------------------------------------------

/**
 * Fake harness: `merge` = the MergeDecision to return for the consolidate task,
 * or null to simulate the unconstrained hard-fail ({ ok: false }).
 * Any unexpected extra model task fails the test.
 */
class FakeHarness {
  public consolidateCalls = 0

  constructor(private readonly merge: MergeDecision | null) {}

  run<T>(
    task: HarnessTask<T>,
    _prompt: string,
    _options?: HarnessRunOptions,
  ): Promise<Result<HarnessRunResult<T>>> {
    const meta = {
      task: task.name,
      constrained: false,
      attempts: 1,
      usedFloor: false,
      latencyMs: 0,
    }
    expect(task.name).toBe('consolidate')
    this.consolidateCalls += 1
    if (this.merge === null) {
      return Promise.resolve({ ok: false, error: new Error('mock unconstrained hard-fail') })
    }
    return Promise.resolve({ ok: true, value: { value: this.merge as unknown as T, meta } })
  }
}

const asHarness = (h: FakeHarness): ModelHarness => h as unknown as ModelHarness

interface MockHit {
  file: string
  score: number
}

/** Minimal QMDStore stub: only .search/.searchLex/.update are exercised here. */
function makeMockStore(searchImpl: (query: string) => MockHit[]): QMDStore {
  return {
    search: ({ query }: { query: string }) =>
      Promise.resolve(searchImpl(query).map((h) => ({ ...h, body: '' }))),
    searchLex: () => Promise.resolve([]),
    update: vi.fn().mockResolvedValue(undefined),
  } as unknown as QMDStore
}

function activeMem(id: string, body: string, overrides: Partial<ActiveMemory> = {}): ActiveMemory {
  return {
    id,
    body,
    category: 'IDENTITY',
    confidence: 'HIGH',
    salienceTier: 'standard',
    validFrom: new Date('2026-01-01T00:00:00.000Z'),
    consolidated: false,
    filePath: `/tmp/${id}.md`,
    projectId: 'global',
    source: 'conv_seed',
    salienceScore: 0.8,
    expiresAt: null,
    contentHash: '',
    consolidationProtected: false,
    ...overrides,
  }
}

const hit = (id: string, score: number): MockHit => ({ file: `qmd://memories/${id}.md`, score })

/**
 * Emit a hit whose file stem is the HANDELIZED form QMD actually stores/returns:
 * handelize() rewrites the indexed path stem (`mem_a1b2c3`→`mem-a1b2c3`,
 * lowercased). This reproduces the real `_`→`-` mangling that the plain `hit`
 * helper never did — the exact shape the id-matching bug hid behind.
 */
const hitMangled = (id: string, score: number): MockHit => ({
  file: `qmd://memories/${id.replace(/_/g, '-')}.md`,
  score,
})

const EXTRACTION_CONFIG = { model: 'x', apiKey: '', baseUrl: 'x' }

// ===========================================================================
// 1. validateMerge — pure validation/coercion
// ===========================================================================

describe('validateMerge', () => {
  it('accepts a well-formed MERGE (text + valid category)', () => {
    expect(
      validateMerge({ action: 'MERGE', text: 'Lives in Riyadh', category: 'IDENTITY' }),
    ).toEqual({ action: 'MERGE', text: 'Lives in Riyadh', category: 'IDENTITY' })
  })

  it('accepts LEAVE_AS_IS and trims/coerces the reason', () => {
    expect(validateMerge({ action: 'LEAVE_AS_IS', reason: '  distinct facts  ' })).toEqual({
      action: 'LEAVE_AS_IS',
      reason: 'distinct facts',
    })
  })

  it('MERGE missing text → null (triggers retry/floor)', () => {
    expect(validateMerge({ action: 'MERGE', category: 'IDENTITY' })).toBeNull()
    expect(validateMerge({ action: 'MERGE', text: '   ', category: 'IDENTITY' })).toBeNull()
  })

  it('MERGE with a bad category → null', () => {
    expect(validateMerge({ action: 'MERGE', text: 'x', category: 'BOGUS' })).toBeNull()
  })

  it('missing or unknown action → null', () => {
    expect(validateMerge({})).toBeNull()
    expect(validateMerge({ action: 'FROBNICATE' })).toBeNull()
    expect(validateMerge(null)).toBeNull()
    expect(validateMerge('nope')).toBeNull()
  })
})

// Exact source-body policy: equality is not a semantic-equivalence claim.
describe('verifyMergeCoverage (exact source preservation)', () => {
  it.each([
    'Lives in Riyadh',
    'عبدالله يسكن في الرياض ولا يستخدم ويندوز.',
    '甲欠乙十元。',
    'Does not use Windows; uses Linux.',
    'Line one.\n\nLine two — exactly.',
  ])('accepts identical duplicate bodies without language-specific tokenization: %s', (body) => {
    expect(verifyMergeCoverage([activeMem('m1', body), activeMem('m2', body)], body)).toEqual({
      ok: true,
    })
  })

  it.each([
    ['عبدالله يسكن في الرياض.', 'سارة تعمل في جدة.'],
    ['Ali owes Sara 50 riyals.', 'Sara owes Ali 50 riyals.'],
    ['Ali has 2 cats and Sara has 3 dogs.', 'Ali has 3 cats and Sara has 2 dogs.'],
    ['Does not use Windows; uses Linux.', 'Uses Windows; does not use Linux.'],
    ["Doesn't use Windows.", 'Uses Windows.'],
    ['Lives in Riyadh', 'Lives in Riyadh and owns three companies'],
    ['Lives in the Riyadh area', 'Lives Riyadh area'],
    ['Enjoys hiking and camping outdoors', 'Enjoys hiking outdoors'],
    ['Works with Sarah', 'Works closely with Sarah'],
    ['Has 2 cats', 'Has cats'],
    ['قَرَّرَ عدم السفر', 'قرر السفر'],
    ['Café', 'Café'],
  ])('rejects rewritten, negated, reordered or extended prose: %s', (body, proposed) => {
    expect(verifyMergeCoverage([activeMem('m1', body), activeMem('m2', body)], proposed)).toEqual({
      ok: false,
      missing: ['m1', 'm2'],
    })
  })

  it('rejects plausible paraphrase collapse and concatenating distinct facts', () => {
    expect(
      verifyMergeCoverage(
        [activeMem('m1', 'Resides in Riyadh'), activeMem('m2', 'Lives in Riyadh')],
        'Lives in Riyadh',
      ).ok,
    ).toBe(false)
    expect(
      verifyMergeCoverage(
        [activeMem('m1', 'Lives in Riyadh'), activeMem('m2', 'Drinks coffee black')],
        'Lives in Riyadh. Drinks coffee black',
      ).ok,
    ).toBe(false)
  })

  it('rejects empty sources and empty bodies instead of passing vacuously', () => {
    expect(verifyMergeCoverage([], 'Invented fact').ok).toBe(false)
    expect(verifyMergeCoverage([activeMem('m1', '')], '').ok).toBe(false)
  })
})

// ===========================================================================
// 1b. canonicalizeId — pure normalizer that makes underscore frontmatter ids
// and handelized (hyphen) hit stems agree on one canonical key.
// ===========================================================================

describe('canonicalizeId', () => {
  it('maps the underscore id and its handelized hyphen stem to the SAME key', () => {
    expect(canonicalizeId('mem_a1b2c3')).toBe('mem-a1b2c3')
    expect(canonicalizeId('mem-a1b2c3')).toBe('mem-a1b2c3')
    expect(canonicalizeId('mem_a1b2c3')).toBe(canonicalizeId('mem-a1b2c3'))
  })

  it('is idempotent', () => {
    const once = canonicalizeId('mem_a1b2c3')
    expect(canonicalizeId(once)).toBe(once)
  })

  it('lowercases and collapses non-alphanumeric runs to a single dash', () => {
    expect(canonicalizeId('MEM_A1B2C3')).toBe('mem-a1b2c3')
    expect(canonicalizeId('mem__a1b2')).toBe('mem-a1b2')
  })

  it('trims leading/trailing dashes', () => {
    expect(canonicalizeId('_mem_a1_')).toBe('mem-a1')
    expect(canonicalizeId('--mem-a1--')).toBe('mem-a1')
  })
})

// ===========================================================================
// 2. consolidateCluster — model-first, LEAVE_AS_IS floor, never throws
// ===========================================================================

describe('consolidateCluster', () => {
  const cluster = [activeMem('mem_a', 'Lives in Riyadh'), activeMem('mem_b', 'Lives in Riyadh')]

  it('returns the harness MERGE when the run succeeds', async () => {
    const merge: MergeDecision = { action: 'MERGE', text: 'Lives in Riyadh', category: 'IDENTITY' }
    const result = await consolidateCluster(cluster, asHarness(new FakeHarness(merge)))
    expect(result).toEqual(merge)
  })

  it('degrades to LEAVE_AS_IS (floored, never throws) on an unconstrained hard-fail', async () => {
    const result = await consolidateCluster(cluster, asHarness(new FakeHarness(null)))
    expect(result).toEqual({ action: 'LEAVE_AS_IS', reason: 'harness floor' })
  })
})

// ===========================================================================
// 3. clusterMemories — mocked store.search (no model)
// ===========================================================================

describe('clusterMemories', () => {
  it('groups 3 mutual near-dups into ONE cluster of 3', async () => {
    const mems = [
      activeMem('mem_a', 'Lives in Riyadh'),
      activeMem('mem_b', 'Based in Riyadh'),
      activeMem('mem_c', 'Riyadh resident'),
    ]
    // Every query returns all three as high-score neighbors.
    const store = makeMockStore(() => [hit('mem_a', 0.9), hit('mem_b', 0.9), hit('mem_c', 0.9)])

    const clusters = await clusterMemories(mems, store)
    expect(clusters).toHaveLength(1)
    expect(clusters[0]).toHaveLength(3)
  })

  // REGRESSION (T05-FIX): real memory ids are `mem_<hex>` (underscore), but QMD
  // handelizes the indexed path stem to `mem-<hex>` (hyphen) and returns THAT in
  // search hits. Before the canonicalizeId fix, idFromHit's hyphen stem never
  // matched the underscore frontmatter id, every hit was dropped, and clustering
  // silently produced ZERO clusters on every real wallet. This test seeds
  // realistic ids and returns their neighbors as MANGLED (hyphen) stems; it FAILS
  // (0 clusters) on pre-CP2 code and PASSES now.
  it('groups memories even when QMD returns handelized (hyphen) hit stems', async () => {
    const mems = [
      activeMem('mem_a1b2c3', 'Lives in Riyadh'),
      activeMem('mem_d4e5f6', 'Based in Riyadh'),
      activeMem('mem_07a8b9', 'Riyadh resident'),
    ]
    // The store returns each neighbor as its HANDELIZED stem (`_`→`-`), exactly
    // as real QMD does — the shape the plain `hit` helper never reproduced.
    const store = makeMockStore(() => [
      hitMangled('mem_a1b2c3', 0.9),
      hitMangled('mem_d4e5f6', 0.9),
      hitMangled('mem_07a8b9', 0.9),
    ])

    const clusters = await clusterMemories(mems, store)
    expect(clusters).toHaveLength(1)
    expect(clusters[0]).toHaveLength(3)
    // Scores/clusters carry the REAL underscore ids, not the canonical match key.
    expect(clusters[0].map((m) => m.id).sort()).toEqual(['mem_07a8b9', 'mem_a1b2c3', 'mem_d4e5f6'])
  })

  it('leaves 3 distinct memories as singletons → zero mergeable clusters', async () => {
    const mems = [
      activeMem('mem_a', 'Lives in Riyadh'),
      activeMem('mem_b', 'Prefers PostgreSQL'),
      activeMem('mem_c', 'Has a dog named Rex'),
    ]
    // No neighbors above threshold for anyone.
    const store = makeMockStore(() => [])

    const clusters = await clusterMemories(mems, store)
    expect(clusters).toHaveLength(0)
  })

  it('skips a cluster of ONLY consolidated memories (idempotency guard)', async () => {
    const mems = [
      activeMem('mem_a', 'Lives in Riyadh', { consolidated: true }),
      activeMem('mem_b', 'Based in Riyadh', { consolidated: true }),
      activeMem('mem_c', 'Riyadh resident', { consolidated: true }),
    ]
    const store = makeMockStore(() => [hit('mem_a', 0.9), hit('mem_b', 0.9), hit('mem_c', 0.9)])

    const clusters = await clusterMemories(mems, store)
    expect(clusters).toHaveLength(0)
  })

  it('ignores neighbors below the score threshold', async () => {
    const mems = [activeMem('mem_a', 'Lives in Riyadh'), activeMem('mem_b', 'Based in Riyadh')]
    // Both retrieved but well below threshold → no edge.
    const store = makeMockStore(() => [hit('mem_a', 0.2), hit('mem_b', 0.2)])

    const clusters = await clusterMemories(mems, store)
    expect(clusters).toHaveLength(0)
  })

  // CP2 (a): a genuine MUTUAL near-dup pair still clusters. Scores sit in the
  // re-cal near-dup band (~0.554–0.558), ABOVE the raised 0.54 threshold, and
  // each memory appears in the OTHER's neighbors → bidirectional edge survives.
  it('clusters a mutual near-dup pair whose scores are in the near-dup band', async () => {
    const mems = [activeMem('mem_a', 'Lives in Riyadh'), activeMem('mem_b', 'Based in Riyadh')]
    // Each query returns the other above 0.54 (mutual) — true near-dups.
    const store = makeMockStore((query) =>
      query === 'Lives in Riyadh' ? [hit('mem_b', 0.556)] : [hit('mem_a', 0.556)],
    )

    const clusters = await clusterMemories(mems, store)
    expect(clusters).toHaveLength(1)
    expect(clusters[0].map((m) => m.id).sort()).toEqual(['mem_a', 'mem_b'])
  })

  // CP2 (b): the regression for tonight's chaining bug. B is a lexical hub that
  // pulls in C one-way (B→C high), but C does NOT pull B back (no C→B edge), and
  // A,C are unrelated. Under the OLD either-direction logic this fused {A,B,C}
  // and absorbed the "coffee black" fact. The MUTUAL-edge guard drops the
  // one-way B–C link, so C stays a separate singleton — A+B cluster alone.
  it('does NOT chain an A~B~C where the B–C link is one-way (coffee-fact regression)', async () => {
    const mems = [
      activeMem('mem_a', 'Lives in Riyadh'),
      activeMem('mem_b', 'Based in Riyadh'),
      activeMem('mem_c', 'Drinks coffee black'),
    ]
    const store = makeMockStore((query) => {
      // A ↔ B mutual; B → C one-way (hub); C → nothing.
      if (query === 'Lives in Riyadh') return [hit('mem_b', 0.9)]
      if (query === 'Based in Riyadh') return [hit('mem_a', 0.9), hit('mem_c', 0.9)]
      return [] // 'Drinks coffee black' returns no neighbors → no C→B edge
    })

    const clusters = await clusterMemories(mems, store)
    // Only {A,B} survives; C ("coffee black") is NOT absorbed.
    expect(clusters).toHaveLength(1)
    expect(clusters[0]).toHaveLength(2)
    expect(clusters[0].map((m) => m.id).sort()).toEqual(['mem_a', 'mem_b'])
    expect(clusters[0].some((m) => m.id === 'mem_c')).toBe(false)
  })

  // CP2 (c): singletons whose mutual scores sit in the re-cal singleton band
  // (0.516–0.517) fall BELOW the raised 0.54 threshold → never cluster. At the
  // OLD 0.5 threshold these would have unioned into a spurious cluster.
  it('never clusters singletons scoring in the 0.516–0.517 singleton band', async () => {
    const mems = [activeMem('mem_a', 'Lives in Riyadh'), activeMem('mem_b', 'Owns a bicycle')]
    // Mutual, but both below 0.54 — the kind of weak link the re-cal flagged.
    const store = makeMockStore((query) =>
      query === 'Lives in Riyadh' ? [hit('mem_b', 0.517)] : [hit('mem_a', 0.516)],
    )

    const clusters = await clusterMemories(mems, store)
    expect(clusters).toHaveLength(0)
  })
})

// ===========================================================================
// 4 + 5. runConsolidation — idempotency + supersede-not-delete, on a REAL temp
// wallet with REAL writeMemoryFile/invalidateMemoryFile/loadActiveMemories, but
// a MOCK store (search/update) and a FAKE harness (no models anywhere).
// ===========================================================================

function sourceRecord(
  id: string,
  text: string,
  overrides: Partial<MemoryRecord> = {},
): MemoryRecord {
  return {
    id,
    text,
    category: 'IDENTITY',
    confidence: 'HIGH',
    salienceScore: 0.8,
    salienceTier: 'core',
    source: `conv_${id}`,
    projectId: 'global',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    validFrom: new Date('2026-01-01T00:00:00.000Z'),
    invalidatedAt: null,
    expiresAt: null,
    ...overrides,
  }
}

// Only unchanged, exact duplicate text is accepted.
const MERGE_DECISION: MergeDecision = {
  action: 'MERGE',
  text: 'Lives in Riyadh',
  category: 'IDENTITY',
}

describe('runConsolidation (mocked backend + fake harness, no models)', () => {
  let walletDir: string

  beforeEach(async () => {
    vi.clearAllMocks()
    walletDir = await mkdtemp(join(tmpdir(), 'consolidate-'))
    // Seed three near-duplicate source memories.
    await writeMemoryFile(walletDir, sourceRecord('mem_src1', 'Lives in Riyadh'))
    await writeMemoryFile(walletDir, sourceRecord('mem_src2', 'Lives in Riyadh'))
    await writeMemoryFile(walletDir, sourceRecord('mem_src3', 'Lives in Riyadh'))
    vi.mocked(buildExtractionHarness).mockReturnValue(asHarness(new FakeHarness(MERGE_DECISION)))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(walletDir, { recursive: true, force: true })
  })

  // The mock store always reports the three seeds as mutual high-score neighbors.
  const dupStore = () =>
    makeMockStore(() => [hit('mem_src1', 0.9), hit('mem_src2', 0.9), hit('mem_src3', 0.9)])

  it('supersedes sources (never deletes) and writes a consolidated memory', async () => {
    const result = await runConsolidation(walletDir, dupStore(), EXTRACTION_CONFIG)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.merged).toBe(1)
    expect(result.value.sourcesSuperseded).toBe(3)

    const memDir = join(walletDir, 'memories')

    // Sources STILL EXIST on disk and are now invalidated (marked, not deleted).
    for (const id of ['mem_src1', 'mem_src2', 'mem_src3']) {
      const content = await readFile(join(memDir, `${id}.md`), 'utf8')
      expect(content).toMatch(/^invalidatedAt: (?!null$).+$/m)
    }

    // A NEW consolidated memory exists with consolidated: true + its own lifecycle.
    const files = (await readdir(memDir)).filter((f) => f.endsWith('.md'))
    expect(files).toHaveLength(4)

    const consolidated: string[] = []
    for (const f of files) {
      const content = await readFile(join(memDir, f), 'utf8')
      if (/^consolidated: true$/m.test(content)) consolidated.push(content)
    }
    expect(consolidated).toHaveLength(1)
    expect(consolidated[0]).toMatch(/^salienceTier: (core|standard|trivia)$/m)
    expect(consolidated[0]).toMatch(/^expiresAt: /m)
    expect(consolidated[0]).toContain(MERGE_DECISION.text)
  })

  it('is idempotent — a second back-to-back run merges nothing', async () => {
    const store = dupStore()

    const run1 = await runConsolidation(walletDir, store, EXTRACTION_CONFIG)
    expect(run1.ok).toBe(true)
    if (!run1.ok) return
    expect(run1.value.merged).toBe(1)

    const run2 = await runConsolidation(walletDir, store, EXTRACTION_CONFIG)
    expect(run2.ok).toBe(true)
    if (!run2.ok) return
    // Sources are invalidated (excluded from loadActiveMemories) and the lone
    // surviving consolidated memory has no original neighbor → nothing to merge.
    expect(run2.value.merged).toBe(0)
    expect(run2.value.sourcesSuperseded).toBe(0)
  })
})

// ===========================================================================
// 6. runConsolidation verifier gate — a LOSSY merge proposed by the model is
// REJECTED at the write boundary, counted as leftAsIs, and supersedes nothing.
// Regression proof for this particular rejected rewrite; not semantic proof.
// ===========================================================================

describe('runConsolidation verifier gate (distinct facts remain unchanged)', () => {
  let walletDir: string

  beforeEach(async () => {
    vi.clearAllMocks()
    walletDir = await mkdtemp(join(tmpdir(), 'consolidate-verif-'))
    // Two DISTINCT facts a bad model might over-merge — the coffee scenario.
    await writeMemoryFile(walletDir, sourceRecord('mem_loc', 'Lives in Riyadh'))
    await writeMemoryFile(walletDir, sourceRecord('mem_cof', 'Drinks coffee black'))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(walletDir, { recursive: true, force: true })
  })

  // Both seeds reported as mutual high-score neighbors so they cluster.
  const mutualStore = () => makeMockStore(() => [hit('mem_loc', 0.9), hit('mem_cof', 0.9)])

  it('rejects a merge that drops the coffee fact → leftAsIs, sources untouched', async () => {
    // A bad model MERGES the two but its text silently drops the coffee fact.
    const lossy: MergeDecision = { action: 'MERGE', text: 'Lives in Riyadh', category: 'IDENTITY' }
    vi.mocked(buildExtractionHarness).mockReturnValue(asHarness(new FakeHarness(lossy)))

    const result = await runConsolidation(walletDir, mutualStore(), EXTRACTION_CONFIG)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.merged).toBe(0)
    expect(result.value.leftAsIs).toBe(1)
    expect(result.value.sourcesSuperseded).toBe(0)

    const memDir = join(walletDir, 'memories')
    // Both sources remain ACTIVE (not invalidated) — nothing was superseded.
    for (const id of ['mem_loc', 'mem_cof']) {
      const content = await readFile(join(memDir, `${id}.md`), 'utf8')
      expect(content).toMatch(/^invalidatedAt: null$/m)
    }
    // No consolidated memory was written — still just the two originals.
    const files = (await readdir(memDir)).filter((f) => f.endsWith('.md'))
    expect(files).toHaveLength(2)
  })
})

// Scope and application tests use only temporary synthetic canonical records.
describe('consolidation scope, provenance and partial application', () => {
  let walletDir: string
  const ids = ['mem_a', 'mem_b', 'mem_c']
  const body = 'عبدالله لا يستخدم ويندوز في هذا المشروع.'
  const merge: MergeDecision = { action: 'MERGE', text: body, category: 'IDENTITY' }
  const harness = () => asHarness(new FakeHarness(merge))
  const store = () => makeMockStore(() => ids.map((id) => hit(id, 0.9)))

  beforeEach(async () => {
    vi.clearAllMocks()
    walletDir = await mkdtemp(join(tmpdir(), 'consolidation-safe-'))
    for (const id of ids) {
      await writeMemoryFile(
        walletDir,
        sourceRecord(id, body, { projectId: 'path:/synthetic/project-a' }),
      )
    }
    vi.mocked(buildExtractionHarness).mockReturnValue(harness())
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(walletDir, { recursive: true, force: true })
  })

  async function decisions() {
    return [{ cluster: await loadActiveMemories(walletDir), decision: merge }]
  }

  async function originals() {
    return Promise.all(ids.map((id) => readFile(join(walletDir, 'memories', `${id}.md`), 'utf8')))
  }

  async function replacements() {
    const files = await readdir(join(walletDir, 'memories'))
    return Promise.all(
      files
        .filter((name) => name.endsWith('.md') && !ids.includes(name.slice(0, -3)))
        .map((name) => readFile(join(walletDir, 'memories', name), 'utf8')),
    )
  }

  it('retains Arabic text, project, every source/version, and readable original provenance', async () => {
    const cluster = await loadActiveMemories(walletDir)
    const before = await originals()
    const backend = store()
    const result = await applyConsolidation(
      walletDir,
      backend,
      [{ cluster, decision: merge }],
      harness(),
    )
    expect(result).toMatchObject({
      merged: 1,
      leftAsIs: 0,
      sourcesSuperseded: 3,
      replacementsPersisted: 1,
      partial: 0,
      failed: 0,
      reindexed: true,
    })
    const outputs = await replacements()
    expect(outputs).toHaveLength(1)
    const replacement = outputs[0]
    const metadata = parse(replacement.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '')
    expect(metadata.projectId).toBe('path:/synthetic/project-a')
    expect(metadata.source).toBe(ids.join('+'))
    expect(metadata.consolidationPolicy).toBe('exact-body-v1')
    expect(metadata.consolidationSources).toEqual(
      cluster
        .map((m) => ({ id: m.id, projectId: m.projectId, version: m.contentHash }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    )
    expect(replacement.split('\n---\n')[1].trim()).toBe(body)
    expect(metadata.salienceTier).toBe('core')
    expect(metadata.expiresAt).toBeNull()
    const after = await originals()
    for (let i = 0; i < ids.length; i++) {
      expect(after[i].split('\n---\n')[1]).toBe(before[i].split('\n---\n')[1])
      expect(after[i]).toContain(`source: conv_${ids[i]}`)
      expect(after[i]).toContain(`supersededBy: ${metadata.id}`)
    }
    expect(backend.update).toHaveBeenCalledOnce()
  })

  it('rechecks temporal grounding from disk instead of trusting caller-altered metadata', async () => {
    await writeFile(
      join(walletDir, 'memories', 'mem_b.md'),
      buildMemoryContent(
        sourceRecord('mem_b', body, {
          projectId: 'path:/synthetic/project-a',
          validFrom: new Date('2026-06-01T00:00:00.000Z'),
        }),
      ),
    )
    const planned = await decisions()
    // A caller cannot conceal distinct temporal context by changing the DTO.
    for (const memory of planned[0].cluster) memory.validFrom = new Date('2026-01-01T00:00:00.000Z')
    const before = await originals()
    const result = await applyConsolidation(walletDir, store(), planned, harness())
    expect(result).toMatchObject({
      merged: 0,
      failed: 1,
      sourcesSuperseded: 0,
      reindexAttempted: false,
    })
    expect(await originals()).toEqual(before)
    expect(await replacements()).toEqual([])
  })

  it('does not raise confidence above the weakest source or demote durable lifetime', async () => {
    await writeFile(
      join(walletDir, 'memories', 'mem_b.md'),
      buildMemoryContent(
        sourceRecord('mem_b', body, {
          projectId: 'path:/synthetic/project-a',
          confidence: 'LOW',
          salienceTier: 'trivia',
          salienceScore: 0.1,
          expiresAt: new Date('2099-01-01T00:00:00.000Z'),
        }),
      ),
    )
    const result = await applyConsolidation(walletDir, store(), await decisions(), harness())
    expect(result.merged).toBe(1)
    const replacement = (await replacements())[0]
    expect(replacement).toContain('confidence: LOW')
    expect(replacement).toContain('salienceTier: core')
    expect(replacement).toContain('expiresAt: null')
  })

  it.each([
    'سارة تعمل في جدة.',
    `${body} وهو مدير الشركة.`,
    'عبدالله يستخدم ويندوز في هذا المشروع.',
  ])('rejects changed Arabic at the exported apply boundary: %s', async (text) => {
    const before = await originals()
    const cluster = await loadActiveMemories(walletDir)
    const backend = store()
    const result = await applyConsolidation(
      walletDir,
      backend,
      [{ cluster, decision: { ...merge, text } }],
      harness(),
    )
    expect(result).toMatchObject({
      merged: 0,
      leftAsIs: 1,
      sourcesSuperseded: 0,
      replacementsPersisted: 0,
      failed: 0,
    })
    expect(await originals()).toEqual(before)
    expect(await replacements()).toEqual([])
    expect(backend.update).not.toHaveBeenCalled()
  })

  it('does not group cross-project/global lookalikes, even with mutual perfect scores', async () => {
    const memories = [
      activeMem('mem_a', 'Uses PostgreSQL', { projectId: 'path:/project-a' }),
      activeMem('mem_b', 'Uses PostgreSQL', { projectId: 'path:/project-b' }),
      activeMem('mem_c', 'Uses PostgreSQL', { projectId: 'global' }),
    ]
    expect(await clusterMemories(memories, store())).toEqual([])
  })

  it('rejects a manually supplied cross-scope cluster and category mutation at apply', async () => {
    await writeFile(
      join(walletDir, 'memories', 'mem_b.md'),
      buildMemoryContent(sourceRecord('mem_b', body, { projectId: 'path:/synthetic/project-b' })),
    )
    const before = await originals()
    const backend = store()
    expect(
      (await applyConsolidation(walletDir, backend, await decisions(), harness())).leftAsIs,
    ).toBe(1)
    const sameScope = (await loadActiveMemories(walletDir)).filter((m) => m.id !== 'mem_b')
    expect(
      (
        await applyConsolidation(
          walletDir,
          backend,
          [{ cluster: sameScope, decision: { ...merge, category: 'EVENT' } }],
          harness(),
        )
      ).leftAsIs,
    ).toBe(1)
    expect(await originals()).toEqual(before)
    expect(await replacements()).toEqual([])
  })

  it('fails closed on stale source snapshots before persisting a replacement', async () => {
    const planned = await decisions()
    const file = join(walletDir, 'memories', 'mem_b.md')
    await writeFile(file, `${await readFile(file, 'utf8')}\nChanged after the decision.`)
    const before = await originals()
    const backend = store()
    const result = await applyConsolidation(walletDir, backend, planned, harness())
    expect(result).toMatchObject({
      merged: 0,
      sourcesSuperseded: 0,
      failed: 1,
      partial: 0,
      reindexAttempted: false,
    })
    expect(await originals()).toEqual(before)
    expect(await replacements()).toEqual([])
  })

  it('does not retire anything when replacement persistence fails', async () => {
    const planned = await decisions()
    const before = await originals()
    const backend = store()
    vi.spyOn(FactRepository.prototype, 'create').mockRejectedValue(new Error('synthetic disk full'))
    const retirement = vi.spyOn(FactRepository.prototype, 'supersede')
    const result = await applyConsolidation(walletDir, backend, planned, harness())
    expect(result).toMatchObject({
      merged: 0,
      sourcesSuperseded: 0,
      failed: 1,
      partial: 0,
      replacementsPersisted: 0,
      reindexAttempted: false,
      reindexed: false,
      reindexNeeded: true,
      processingHeld: 'privacy-unavailable',
    })
    expect(retirement).not.toHaveBeenCalled()
    expect(await originals()).toEqual(before)
    expect(await replacements()).toEqual([])
    expect(backend.update).not.toHaveBeenCalled()
  })

  it('leaves originals active after a truncated replacement and holds automatic reindex', async () => {
    const planned = await decisions()
    const before = await originals()
    vi.spyOn(FactRepository.prototype, 'create').mockImplementation(async (_id, content) => {
      const id = content.match(/^id: (.+)$/m)?.[1]
      await writeFile(join(walletDir, 'memories', `${id}.md`), content.slice(0, 25))
      throw new Error('synthetic interrupted write')
    })
    const retirement = vi.spyOn(FactRepository.prototype, 'supersede')
    const backend = store()
    const result = await applyConsolidation(walletDir, backend, planned, harness())
    expect(result).toMatchObject({
      merged: 0,
      sourcesSuperseded: 0,
      failed: 1,
      replacementsPersisted: 0,
      reindexAttempted: false,
      reindexed: false,
      reindexNeeded: true,
      processingHeld: 'privacy-unavailable',
    })
    expect(backend.update).not.toHaveBeenCalled()
    expect(retirement).not.toHaveBeenCalled()
    expect(await originals()).toEqual(before)
  })

  it('reports a write-then-throw as partial; exact replay reuses rather than overwrites', async () => {
    const planned = await decisions()
    const before = await originals()
    const originalCreate = FactRepository.prototype.create
    const failure = vi.spyOn(FactRepository.prototype, 'create').mockImplementation(async function (
      this: FactRepository,
      id,
      content,
    ) {
      await originalCreate.call(this, id, content)
      throw new Error('synthetic post-publication failure')
    })
    const backend = store()
    const result = await applyConsolidation(walletDir, backend, planned, harness())
    expect(result).toMatchObject({
      merged: 0,
      sourcesSuperseded: 0,
      partial: 1,
      failed: 0,
      replacementsPersisted: 1,
      reindexAttempted: false,
      reindexed: false,
      reindexNeeded: true,
      processingHeld: 'privacy-unavailable',
    })
    expect(backend.update).not.toHaveBeenCalled()
    const persisted = await replacements()
    expect(persisted).toHaveLength(1)
    expect(await originals()).toEqual(before)
    failure.mockRestore()
    const retry = await applyConsolidation(walletDir, store(), planned, harness())
    expect(retry).toMatchObject({ merged: 1, sourcesSuperseded: 3, partial: 0, failed: 0 })
    expect(await replacements()).toEqual(persisted)
  })

  it.each([
    false,
    true,
  ])('counts partial second-source failure and holds automatic reindex (after publication=%s)', async (afterPublication) => {
    const planned = await decisions()
    const originalSupersede = FactRepository.prototype.supersede
    let calls = 0
    const failure = vi
      .spyOn(FactRepository.prototype, 'supersede')
      .mockImplementation(async function (this: FactRepository, ...args) {
        calls++
        // Every source retirement observes a complete persisted replacement.
        const replacement = await this.read(args[2])
        expect(replacement?.content).toBe(args[3])
        if (calls === 2 && !afterPublication) throw new Error('synthetic second source failure')
        await originalSupersede.apply(this, args)
        if (calls === 2) throw new Error('synthetic post-retirement failure')
      })
    const backend = store()
    const result = await applyConsolidation(walletDir, backend, planned, harness())
    const retired = afterPublication ? 2 : 1
    expect(result).toMatchObject({
      merged: 0,
      partial: 1,
      failed: 0,
      sourcesSuperseded: retired,
      replacementsPersisted: 1,
      reindexAttempted: false,
      reindexed: false,
      reindexNeeded: true,
      processingHeld: 'privacy-unavailable',
    })
    expect(calls).toBe(2)
    expect(await originals()).toHaveLength(3)
    const persisted = await replacements()
    expect(persisted).toHaveLength(1)
    expect((await originals()).filter((text) => /^invalidatedAt: null$/m.test(text))).toHaveLength(
      3 - retired,
    )
    expect(backend.update).not.toHaveBeenCalled()
    failure.mockRestore()
    // Fresh sweep with a stale index must not nest another merge of leftovers.
    const sweep = await runConsolidation(walletDir, store(), EXTRACTION_CONFIG)
    expect(sweep.ok && sweep.value.merged).toBe(0)
    expect(await replacements()).toEqual(persisted)
    // Replaying the original immutable plan completes only pending retirements.
    const retry = await applyConsolidation(walletDir, store(), planned, harness())
    expect(retry).toMatchObject({
      merged: 1,
      sourcesSuperseded: 3 - retired,
      partial: 0,
      failed: 0,
    })
    expect(await replacements()).toEqual(persisted)
  })

  it('does not count an unconfirmed no-op retirement as success', async () => {
    const planned = await decisions()
    vi.spyOn(FactRepository.prototype, 'supersede').mockResolvedValue(undefined)
    const result = await applyConsolidation(walletDir, store(), planned, harness())
    expect(result).toMatchObject({
      merged: 0,
      sourcesSuperseded: 0,
      partial: 1,
      failed: 0,
      reindexed: true,
    })
    expect((await originals()).every((text) => /^invalidatedAt: null$/m.test(text))).toBe(true)
  })

  it('distinguishes completed persistence from failed derived-index refresh', async () => {
    const backend = store()
    vi.mocked(backend.update).mockRejectedValue(new Error('synthetic index failure'))
    const result = await applyConsolidation(walletDir, backend, await decisions(), harness())
    expect(result).toMatchObject({
      merged: 1,
      sourcesSuperseded: 3,
      reindexAttempted: true,
      reindexed: false,
    })
  })

  it('excludes malformed explicit project scope and symlink records without reading them', async () => {
    const invalid = buildMemoryContent(sourceRecord('mem_invalid', body)).replace(
      '\n---\n',
      '\nprojectId: null\n---\n',
    )
    await writeFile(join(walletDir, 'memories', 'mem_invalid.md'), invalid)
    await symlink(
      join(walletDir, 'memories', 'mem_a.md'),
      join(walletDir, 'memories', 'mem_link.md'),
    )
    expect((await loadActiveMemories(walletDir)).map((record) => record.id).sort()).toEqual(ids)
  })

  it('keeps transitive lineage when an earlier consolidated source joins a new duplicate', async () => {
    await applyConsolidation(walletDir, store(), await decisions(), harness())
    const first = (await loadActiveMemories(walletDir))[0]
    await writeMemoryFile(walletDir, sourceRecord('mem_new', body, { projectId: first.projectId }))
    const cluster = await loadActiveMemories(walletDir)
    expect(cluster).toHaveLength(2)
    const result = await applyConsolidation(
      walletDir,
      store(),
      [{ cluster, decision: merge }],
      harness(),
    )
    expect(result.merged).toBe(1)
    const current = (await loadActiveMemories(walletDir))[0]
    expect(current.source.split('+').sort()).toEqual([first.id, 'mem_new'].sort())
    const history = await new FactRepository(walletDir).read(first.id)
    expect(history?.active).toBe(false)
    expect(history?.metadata.source).toBe(ids.join('+'))
    expect(history?.text).toBe(body)
    expect(await originals()).toHaveLength(3)
  })
})

describe('consolidation conservative proposal boundary', () => {
  it.each([
    { projectId: 'path:/different-project' },
    { category: 'EVENT' as const },
    { validFrom: new Date('2026-06-01T00:00:00.000Z') },
    { validFrom: new Date(Number.NaN) },
    { body: 'Based in Riyadh' },
  ])('abstains before the harness when context or prose differs: %o', async (overrides) => {
    const fake = new FakeHarness({ action: 'MERGE', text: 'Lives in Riyadh', category: 'IDENTITY' })
    const cluster = [
      activeMem('mem_a', 'Lives in Riyadh'),
      activeMem('mem_b', 'Lives in Riyadh', overrides),
    ]
    expect((await consolidateCluster(cluster, asHarness(fake))).action).toBe('LEAVE_AS_IS')
    expect(fake.consolidateCalls).toBe(0)
  })

  it.each([
    { action: 'MERGE' as const, text: 'Riyadh resident', category: 'IDENTITY' as const },
    { action: 'MERGE' as const, text: 'Lives in Riyadh', category: 'EVENT' as const },
  ])('rejects rewriting or category promotion from a successful model call: %o', async (proposal) => {
    const cluster = [activeMem('mem_a', 'Lives in Riyadh'), activeMem('mem_b', 'Lives in Riyadh')]
    expect((await consolidateCluster(cluster, asHarness(new FakeHarness(proposal)))).action).toBe(
      'LEAVE_AS_IS',
    )
  })

  it('does not coerce non-string proposed text or strip significant whitespace', () => {
    expect(validateMerge({ action: 'MERGE', text: { body: 'x' }, category: 'IDENTITY' })).toBeNull()
    const proposal = validateMerge({
      action: 'MERGE',
      text: ' Lives in Riyadh ',
      category: 'IDENTITY',
    })
    expect(proposal).toMatchObject({ text: ' Lives in Riyadh ' })
    expect(
      verifyMergeCoverage([activeMem('mem_a', 'Lives in Riyadh')], ' Lives in Riyadh ').ok,
    ).toBe(false)
  })

  it('keeps same-project candidates separate from perfect-scoring cross-project neighbors', async () => {
    const memories = [
      activeMem('mem_a', 'Uses PostgreSQL', { projectId: 'path:/a' }),
      activeMem('mem_b', 'Uses PostgreSQL', { projectId: 'path:/a' }),
      activeMem('mem_c', 'Uses PostgreSQL', { projectId: 'path:/b' }),
    ]
    const store = makeMockStore(() => memories.map((m) => hit(m.id, 1)))
    expect(
      (await clusterMemories(memories, store)).map((cluster) => cluster.map((m) => m.id)),
    ).toEqual([['mem_a', 'mem_b']])
  })

  it('does not resolve an ambiguous search-index slug to an arbitrary canonical record', async () => {
    const memories = [
      activeMem('mem_a', 'Same'),
      activeMem('mem-a', 'Same'),
      activeMem('mem_b', 'Same'),
    ]
    const store = makeMockStore(() => memories.map((m) => hitMangled(m.id, 1)))
    expect(await clusterMemories(memories, store)).toEqual([])
  })
})

describe('owner authority is not consolidation permission', () => {
  let walletDir: string
  const projectId = 'tag:owner-consolidation'
  const body = 'We chose PostgreSQL because transactions matter.'
  const merge: MergeDecision = { action: 'MERGE', text: body, category: 'CONTEXT' }
  const harness = () => asHarness(new FakeHarness(merge))

  beforeEach(async () => {
    vi.clearAllMocks()
    walletDir = await mkdtemp(join(tmpdir(), 'consolidation-owner-'))
    vi.mocked(buildExtractionHarness).mockReturnValue(harness())
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(walletDir, { recursive: true, force: true })
  })

  async function ownerCorrection() {
    const turn: TurnPair = {
      id: 'turn_owner_source',
      projectId,
      userContent: 'Which database did we choose?',
      assistantContent: 'We chose MongoDB.',
      timestamp: '2026-10-07T01:00:00.000Z',
      tool: 'claude-code',
      sessionId: 'sess_owner',
      turnIndex: 0,
      contextFingerprint: 'default',
    }
    expect((await writeTurnPair(turn, walletDir)).ok).toBe(true)
    await initializeVerifiedPolicy(walletDir, {
      mode: 'same-project',
      acknowledgeLegacyOmission: true,
    })
    const detail = await inspectLifecycleRecord(walletDir, { kind: 'turn', id: turn.id })
    if (!detail) throw new Error('Missing source fixture')
    const preview = await previewLifecycleMutation(walletDir, {
      kind: 'correct',
      projectId,
      target: detail.ref,
      replacement: body,
    })
    const receipt = await commitLifecycleMutation(walletDir, {
      operationId: preview.operationId,
      previewDigest: preview.previewDigest,
      confirmation: 'apply',
    })
    expect(receipt.state).toBe('complete')
    if (!receipt.replacementId) throw new Error('Missing owner replacement')
    const repository = new FactRepository(walletDir)
    const owner = await repository.read(receipt.replacementId)
    if (!owner) throw new Error('Missing owner fact')
    expect(owner.metadata).toMatchObject({ authority: 'owner-confirmed', ownerConfirmed: true })
    await writeMemoryFile(
      walletDir,
      sourceRecord('mem_inferred', body, {
        projectId,
        category: 'CONTEXT',
        salienceTier: 'standard',
        validFrom: new Date(String(owner.metadata.validFrom)),
      }),
    )
    return { owner, turn, repository }
  }

  it('retains actual owner correction projection when an exact mixed cluster is supplied directly', async () => {
    const { owner, turn, repository } = await ownerCorrection()
    const cluster = await loadActiveMemories(walletDir)
    expect(cluster).toHaveLength(2)
    const projection = await projectRecallLifecycle(walletDir, projectId, [])
    expect(projection.claims.map((claim) => claim.ref.id)).toEqual([owner.id])
    const inferredBefore = (await repository.read('mem_inferred'))?.content
    const turnBefore = await readFile(buildTurnFilePath(walletDir, turn), 'utf8')
    const backend = makeMockStore(() => cluster.map((m) => hit(m.id, 1)))
    const stats = await applyConsolidation(
      walletDir,
      backend,
      [{ cluster, decision: merge }],
      harness(),
    )
    expect.soft(stats.merged).toBe(0)
    expect
      .soft(
        (await projectRecallLifecycle(walletDir, projectId, [])).claims.map(
          (claim) => claim.ref.id,
        ),
      )
      .toEqual([owner.id])
    expect.soft((await repository.read(owner.id))?.active).toBe(true)
    expect((await repository.read(owner.id))?.content).toBe(owner.content)
    expect((await repository.read('mem_inferred'))?.content).toBe(inferredBefore)
    expect(await readFile(buildTurnFilePath(walletDir, turn), 'utf8')).toBe(turnBefore)
    expect(
      (await readdir(join(walletDir, 'memories'))).filter((name) => name.endsWith('.md')),
    ).toHaveLength(2)
    expect(backend.update).not.toHaveBeenCalled()
  })

  it('rechecks canonical owner authority when a DTO falsely claims it is unprotected', async () => {
    const { owner, repository } = await ownerCorrection()
    const cluster = (await loadActiveMemories(walletDir)).map((memory) => ({
      ...memory,
      consolidationProtected: false,
    }))
    const before = await Promise.all(cluster.map((m) => repository.read(m.id)))
    const create = vi.spyOn(FactRepository.prototype, 'create')
    const supersede = vi.spyOn(FactRepository.prototype, 'supersede')
    const backend = makeMockStore(() => cluster.map((m) => hit(m.id, 1)))
    const result = await applyConsolidation(
      walletDir,
      backend,
      [{ cluster, decision: merge }],
      harness(),
    )
    expect(result).toMatchObject({
      merged: 0,
      failed: 1,
      sourcesSuperseded: 0,
      replacementsPersisted: 0,
      reindexAttempted: false,
    })
    expect(create).not.toHaveBeenCalled()
    expect(supersede).not.toHaveBeenCalled()
    expect(await Promise.all(cluster.map((m) => repository.read(m.id)))).toEqual(before)
    expect(
      (await projectRecallLifecycle(walletDir, projectId, [])).claims.map((claim) => claim.ref.id),
    ).toEqual([owner.id])
  })

  it('merges only inferred duplicates while a current owner correction remains mapped and unchanged', async () => {
    const { owner, repository } = await ownerCorrection()
    await writeMemoryFile(
      walletDir,
      sourceRecord('mem_inferred_2', body, {
        projectId,
        category: 'CONTEXT',
        salienceTier: 'standard',
        validFrom: new Date(String(owner.metadata.validFrom)),
      }),
    )
    const memories = await loadActiveMemories(walletDir)
    expect(memories.find((m) => m.id === owner.id)?.consolidationProtected).toBe(true)
    const backend = makeMockStore(() => memories.map((m) => hit(m.id, 1)))
    const search = vi.spyOn(backend, 'search')
    const clusters = await clusterMemories(memories, backend)
    expect(clusters.map((cluster) => cluster.map((m) => m.id).sort())).toEqual([
      ['mem_inferred', 'mem_inferred_2'],
    ])
    expect(search).toHaveBeenCalledTimes(2)
    const result = await runConsolidation(walletDir, backend, EXTRACTION_CONFIG)
    expect(result.ok && result.value.merged).toBe(1)
    expect((await repository.read(owner.id))?.content).toBe(owner.content)
    expect(
      (await projectRecallLifecycle(walletDir, projectId, [])).claims.map((claim) => claim.ref.id),
    ).toEqual([owner.id])
    const output = (await repository.listActive(projectId)).find((fact) => fact.id !== owner.id)
    expect(output?.metadata.source).toBe('mem_inferred+mem_inferred_2')
    expect(output?.metadata.authority).toBeUndefined()
    expect(output?.metadata.ownerConfirmed).toBeUndefined()
  })

  async function markerFixture(metadata: Record<string, unknown>) {
    const repository = new FactRepository(walletDir)
    const source = sourceRecord('mem_marked', body, { projectId, category: 'CONTEXT' })
    const extra = Object.keys(metadata).length > 0 ? stringify(metadata) : ''
    const content = buildMemoryContent(source).replace(/^---\n/, `---\n${extra}`)
    await repository.create(source.id, content)
    await writeMemoryFile(
      walletDir,
      sourceRecord('mem_inferred', body, { projectId, category: 'CONTEXT' }),
    )
    return { repository, cluster: await loadActiveMemories(walletDir) }
  }

  it.each([
    { authority: 'owner-confirmed', ownerConfirmed: true },
    { authority: 'owner-confirmed' },
    { ownerConfirmed: true },
    { authority: 'owner-confirmed', ownerConfirmed: false },
    { authority: 'inferred', ownerConfirmed: true },
    { authority: 'owner-confirmed', ownerConfirmed: 'false' },
    { authority: 'future-authority' },
    { authority: null },
    { authority: ['owner-confirmed'] },
    { ownerConfirmed: 'true' },
    { ownerConfirmed: 'false' },
    { ownerConfirmed: null },
    { ownerConfirmed: 0 },
    { ownerConfirmed: {} },
  ])('preserves owner/ambiguous canonical authority markers: %o', async (metadata) => {
    const { repository, cluster } = await markerFixture(metadata)
    const marked = cluster.find((m) => m.id === 'mem_marked')
    expect(marked?.consolidationProtected).toBe(true)
    const before = await Promise.all(cluster.map((m) => repository.read(m.id)))
    const backend = makeMockStore(() => cluster.map((m) => hit(m.id, 1)))
    expect(await clusterMemories(cluster, backend)).toEqual([])
    const fake = new FakeHarness(merge)
    expect((await consolidateCluster(cluster, asHarness(fake))).action).toBe('LEAVE_AS_IS')
    expect(fake.consolidateCalls).toBe(0)
    const direct = await applyConsolidation(
      walletDir,
      backend,
      [{ cluster, decision: merge }],
      harness(),
    )
    expect(direct).toMatchObject({
      merged: 0,
      leftAsIs: 1,
      sourcesSuperseded: 0,
      reindexAttempted: false,
    })
    // Even a well-shaped DTO explicitly denying protection cannot authorize it.
    const bypass = cluster.map((m) => ({ ...m, consolidationProtected: false }))
    const result = await applyConsolidation(
      walletDir,
      backend,
      [{ cluster: bypass, decision: merge }],
      harness(),
    )
    expect(result).toMatchObject({
      merged: 0,
      failed: 1,
      replacementsPersisted: 0,
      reindexAttempted: false,
    })
    expect(await Promise.all(cluster.map((m) => repository.read(m.id)))).toEqual(before)
    expect(backend.update).not.toHaveBeenCalled()
    expect(
      (await readdir(join(walletDir, 'memories'))).filter((name) => name.endsWith('.md')),
    ).toHaveLength(2)
  })

  it.each([
    undefined,
    null,
    'false',
    0,
    true,
  ])('fails closed on a malformed/absent DTO protection flag: %s', async (protection) => {
    const { repository, cluster } = await markerFixture({
      authority: 'owner-confirmed',
      ownerConfirmed: true,
    })
    const markedIndex = cluster.findIndex((m) => m.id === 'mem_marked')
    cluster[markedIndex] = {
      ...cluster[markedIndex],
      consolidationProtected: protection,
    } as ActiveMemory
    if (protection === undefined)
      Reflect.deleteProperty(cluster[markedIndex], 'consolidationProtected')
    const before = await Promise.all(cluster.map((m) => repository.read(m.id)))
    const backend = makeMockStore(() => cluster.map((m) => hit(m.id, 1)))
    expect(await clusterMemories(cluster, backend)).toEqual([])
    const result = await applyConsolidation(
      walletDir,
      backend,
      [{ cluster, decision: merge }],
      harness(),
    )
    expect(result).toMatchObject({ merged: 0, leftAsIs: 1, reindexAttempted: false })
    expect(await Promise.all(cluster.map((m) => repository.read(m.id)))).toEqual(before)
  })

  it.each([
    {},
    { authority: 'inferred' },
    { ownerConfirmed: false },
    { authority: 'inferred', ownerConfirmed: false },
  ])('preserves the ordinary inferred/legacy exact-duplicate path: %o', async (metadata) => {
    const { repository, cluster } = await markerFixture(metadata)
    expect(cluster.every((m) => m.consolidationProtected === false)).toBe(true)
    const backend = makeMockStore(() => cluster.map((m) => hit(m.id, 1)))
    const result = await applyConsolidation(
      walletDir,
      backend,
      [{ cluster, decision: merge }],
      harness(),
    )
    expect(result).toMatchObject({ merged: 1, sourcesSuperseded: 2, partial: 0, failed: 0 })
    const current = await repository.listActive(projectId)
    expect(current).toHaveLength(1)
    expect(current[0].metadata.authority).toBeUndefined()
    expect(current[0].metadata.ownerConfirmed).toBeUndefined()
  })

  it('rejects null/incomplete candidate DTOs without a model call or mutation', async () => {
    const fake = new FakeHarness(merge)
    const backend = makeMockStore(() => [])
    for (const candidate of [null, {}, { consolidationProtected: false, validFrom: null }]) {
      const cluster = [candidate, activeMem('mem_other', body)] as ActiveMemory[]
      expect(await clusterMemories(cluster, backend)).toEqual([])
      expect((await consolidateCluster(cluster, asHarness(fake))).action).toBe('LEAVE_AS_IS')
      expect(
        (await applyConsolidation(walletDir, backend, [{ cluster, decision: merge }], harness()))
          .leftAsIs,
      ).toBe(1)
    }
    expect(fake.consolidateCalls).toBe(0)
    expect(backend.update).not.toHaveBeenCalled()
  })
})

function ownershipGate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** Existing installed fixture in another process; no model or network. */
function independentLockProbe(walletDir: string): Promise<{ result: string; code?: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        fileURLToPath(new URL('./fixtures/wallet-lock-child.ts', import.meta.url)),
        'probe',
        walletDir,
      ],
      {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: { ...process.env, DHAKIRA_E2E_MODELS: '0' },
      },
    )
    let reply: { result: string; code?: string } | undefined
    const timeout = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('Lock probe timed out'))
    }, 8000)
    child.once('message', (value) => {
      reply = value as typeof reply
    })
    child.once('error', (error) => {
      clearTimeout(timeout)
      reject(error)
    })
    child.once('exit', (code) => {
      clearTimeout(timeout)
      if (code === 0 && reply) resolve(reply)
      else reject(new Error('Lock probe did not complete'))
    })
  })
}

describe('whole-operation consolidation ownership', () => {
  let walletDir: string
  const body = 'Uses PostgreSQL.'
  const merge: MergeDecision = { action: 'MERGE', text: body, category: 'IDENTITY' }
  const harness = () => asHarness(new FakeHarness(merge))
  const store = () => makeMockStore(() => [hit('mem_one', 1), hit('mem_two', 1)])

  beforeEach(async () => {
    vi.clearAllMocks()
    walletDir = await mkdtemp(join(tmpdir(), 'consolidation-lease-'))
    await writeMemoryFile(walletDir, sourceRecord('mem_one', body))
    await writeMemoryFile(walletDir, sourceRecord('mem_two', body))
    vi.mocked(buildExtractionHarness).mockReturnValue(harness())
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(walletDir, { recursive: true, force: true })
  })

  it('owns the standalone sweep from candidate search through awaited reindex', async () => {
    const cluster = await loadActiveMemories(walletDir)
    const backend = store()
    const entered = ownershipGate()
    const finish = ownershipGate()
    vi.spyOn(backend, 'search').mockImplementation(async () => {
      await assertWalletWriteLock(walletDir)
      entered.resolve()
      await finish.promise
      return [hit('mem_one', 1), hit('mem_two', 1)] as never
    })
    vi.mocked(backend.update).mockImplementation(async () => {
      await assertWalletWriteLock(walletDir)
      return { collections: 0, indexed: 0, updated: 0, unchanged: 0, removed: 0, needsEmbedding: 0 }
    })
    const running = runConsolidation(walletDir, backend, EXTRACTION_CONFIG)
    await entered.promise
    try {
      expect(await independentLockProbe(walletDir)).toMatchObject({
        result: 'error',
        code: 'WALLET_WRITE_BUSY',
      })
      await expect(
        applyConsolidation(walletDir, store(), [{ cluster, decision: merge }], harness()),
      ).rejects.toMatchObject({ code: 'WALLET_WRITE_BUSY' })
      const otherSweep = await runForget(walletDir, backend)
      expect(!otherSweep.ok && isWalletWriteLockError(otherSweep.error)).toBe(true)
      expect(!otherSweep.ok && otherSweep.stats.mutationAttempted).toBe(false)
    } finally {
      finish.resolve()
    }
    const completed = await running
    expect(completed.ok && completed.value.merged).toBe(1)
    expect(completed.ok && completed.value.reindexed).toBe(true)
    expect(await inspectWalletWriteLock(walletDir)).toEqual({ status: 'unlocked' })
  }, 15000)

  it('keeps direct apply ownership after known writes until the index refresh settles', async () => {
    const cluster = await loadActiveMemories(walletDir)
    const backend = store()
    const entered = ownershipGate()
    const finish = ownershipGate()
    vi.mocked(backend.update).mockImplementation(async () => {
      await assertWalletWriteLock(walletDir)
      entered.resolve()
      await finish.promise
      return { collections: 0, indexed: 0, updated: 0, unchanged: 0, removed: 0, needsEmbedding: 0 }
    })
    const running = applyConsolidation(
      walletDir,
      backend,
      [{ cluster, decision: merge }],
      harness(),
    )
    await entered.promise
    try {
      expect((await loadActiveMemories(walletDir)).filter((m) => m.consolidated)).toHaveLength(1)
      expect(await independentLockProbe(walletDir)).toMatchObject({
        result: 'error',
        code: 'WALLET_WRITE_BUSY',
      })
      const other = await runConsolidation(walletDir, store(), EXTRACTION_CONFIG)
      expect(!other.ok && isWalletWriteLockError(other.error)).toBe(true)
      expect(!other.ok && (other.error as { code?: string }).code).toBe('WALLET_WRITE_BUSY')
      expect(buildExtractionHarness).not.toHaveBeenCalled()
    } finally {
      finish.resolve()
    }
    expect((await running).sourcesSuperseded).toBe(2)
    expect(await inspectWalletWriteLock(walletDir)).toEqual({ status: 'unlocked' })
  }, 15000)

  it('reenters an outer owner lease through sweep, direct apply and repository writes', async () => {
    await withWalletWriteLock(walletDir, async () => {
      const before = await inspectWalletWriteLock(walletDir)
      const result = await runConsolidation(walletDir, store(), EXTRACTION_CONFIG)
      expect(result.ok && result.value.merged).toBe(1)
      const direct = await applyConsolidation(walletDir, store(), [], harness())
      expect(direct.clustersFound).toBe(0)
      expect((await runForget(walletDir, store())).ok).toBe(true)
      await assertWalletWriteLock(walletDir)
      expect(await inspectWalletWriteLock(walletDir)).toEqual(before)
    })
    expect(await inspectWalletWriteLock(walletDir)).toEqual({ status: 'unlocked' })
  })

  it('preserves recovery-required outcomes without inspecting or mutating sources', async () => {
    const cluster = await loadActiveMemories(walletDir)
    const before = await new FactRepository(walletDir).list()
    await writeFile(join(walletDir, WALLET_WRITE_RECOVERY_FILE), 'operator review required')
    const result = await runConsolidation(walletDir, store(), EXTRACTION_CONFIG)
    expect(!result.ok && isWalletWriteLockError(result.error)).toBe(true)
    expect(!result.ok && (result.error as { code?: string }).code).toBe(
      'WALLET_WRITE_RECOVERY_REQUIRED',
    )
    await expect(
      applyConsolidation(walletDir, store(), [{ cluster, decision: merge }], harness()),
    ).rejects.toMatchObject({ code: 'WALLET_WRITE_RECOVERY_REQUIRED' })
    expect(buildExtractionHarness).not.toHaveBeenCalled()
    expect(await new FactRepository(walletDir).list()).toEqual(before)
  })

  it('sanitizes unexpected public errors and releases the operation lease', async () => {
    vi.mocked(buildExtractionHarness).mockImplementation(() => {
      throw new Error('private source /private/path secret-fixture')
    })
    const result = await runConsolidation(walletDir, store(), EXTRACTION_CONFIG)
    expect(!result.ok && result.error.message).toBe('Consolidation sweep failed')
    await expect(applyConsolidation(walletDir, store(), null as never, harness())).rejects.toThrow(
      'Consolidation application failed',
    )
    expect(await inspectWalletWriteLock(walletDir)).toEqual({ status: 'unlocked' })
  })
})
