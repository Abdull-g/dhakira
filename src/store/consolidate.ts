// Off-line consolidation. Similarity is only a candidate prefilter, not proof
// of equivalence. Only exact same-scope/category duplicate bodies may retire
// sources; all rewriting, including plausible paraphrases, is LEAVE_AS_IS.
// Originals remain readable as historical records. Automatic mode stays off
// by default; this policy does not establish semantic or transaction correctness.

import { createHash } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'

import type { QMDStore } from '@tobilu/qmd'
import { parse, stringify } from 'yaml'

import type { WalletConfig } from '../config/schema.js'
import { buildExtractionHarness } from '../extraction/extract.js'
import { CONSOLIDATE_PROMPT, fillTemplate } from '../extraction/prompts.js'
import {
  buildMemoryContent,
  readMemoryConsolidated,
  readMemoryExpiresAt,
  readMemorySalience,
} from '../extraction/runner.js'
import type { ExtractedFact, FactAuthorization, MemoryRecord } from '../extraction/types.js'
import type { ModelHarness } from '../harness/harness.js'
import type { HarnessTask } from '../harness/types.js'
import { getStoreRuntime } from '../retrieval/store.js'
import type { SalienceTier } from '../salience/types.js'
import { createLogger } from '../utils/logger.js'
import {
  assertLegacyProcessing,
  assertProcessingPrivacy,
  isProcessingHeld,
  withProcessingActivity,
  withProcessingEffect,
} from './automatic-privacy.js'
import { type CanonicalFact, FactRepository } from './fact-repository.js'
import { isWalletWriteLockError, withWalletWriteLock } from './wallet-lock.js'

type Result<T> = import('../proxy/types.js').Result<T>

const logger = createLogger('consolidate')

const SALIENCE_TIERS: readonly SalienceTier[] = ['core', 'standard', 'trivia']
const VALID_CATEGORIES: readonly ExtractedFact['category'][] = [
  'IDENTITY',
  'PREFERENCE',
  'CONTEXT',
  'RELATIONSHIP',
  'SKILL',
  'EVENT',
]
const VALID_CONFIDENCES: readonly ExtractedFact['confidence'][] = ['HIGH', 'MEDIUM', 'LOW']

/**
 * Inherited candidate threshold for the pinned QMD 2.0.1 hybrid score blend.
 * No new calibration is claimed here. Mutual edges reduce candidate noise;
 * scores and prompts cannot prove that retiring a source is safe.
 */
const CLUSTER_SCORE_THRESHOLD = 0.54

/** Top-N neighbors pulled per memory (same limit update.ts uses for dedup search). */
const CLUSTER_NEIGHBOR_LIMIT = 5

/**
 * Hard cap on cluster size. A near-dup cluster should be small; a component that
 * blows past this is almost certainly a lexical-hub artifact (a common term
 * linking unrelated memories transitively). We never feed an oversized cluster
 * to the model — it's skipped + LOUDLY logged (LEAVE_AS_IS by omission).
 */
const MAX_CLUSTER_SIZE = 6

/**
 * A single ACTIVE slow-store memory, loaded for consolidation. Active means
 * `invalidatedAt` is null/unset (superseded sources are excluded). `consolidated`
 * marks an output of a PRIOR consolidation run — the idempotency guard treats
 * those specially (see clusterMemories).
 */
export interface ActiveMemory {
  id: string
  body: string
  category: ExtractedFact['category']
  confidence: ExtractedFact['confidence']
  salienceTier: SalienceTier
  /** Temporal grounding must be valid and identical across the cluster. */
  validFrom: Date
  /** True if this memory was itself produced by a previous consolidation. */
  consolidated: boolean
  filePath: string
  projectId: string
  /** Direct lineage; linked historical records retain their own full sources. */
  source: string
  salienceScore: number
  expiresAt: Date | null
  /** Whole-file snapshot, not a semantic fingerprint. */
  contentHash: string
  /** Canonical owner/unknown authority must never enter a model-driven merge. */
  consolidationProtected: boolean
}

function coerceCategory(raw: unknown): ExtractedFact['category'] {
  const v = String(raw ?? '')
  return (VALID_CATEGORIES as readonly string[]).includes(v)
    ? (v as ExtractedFact['category'])
    : 'CONTEXT'
}

function coerceConfidence(raw: unknown): ExtractedFact['confidence'] {
  const v = String(raw ?? '')
  return (VALID_CONFIDENCES as readonly string[]).includes(v)
    ? (v as ExtractedFact['confidence'])
    : 'LOW'
}

/** Missing/invalid temporal grounding remains invalid: eligibility must abstain. */
function coerceDate(raw: unknown): Date {
  return new Date(String(raw ?? ''))
}

/**
 * Owner lifecycle identity is more than prose. Do not merge either owner marker
 * or malformed/unknown explicit authority into an inferred replacement. Only
 * legacy absent markers or explicit inferred/false metadata are mergeable.
 */
function hasProtectedAuthority(metadata: Record<string, unknown>): boolean {
  return (
    (metadata.authority !== undefined && metadata.authority !== 'inferred') ||
    (metadata.ownerConfirmed !== undefined && metadata.ownerConfirmed !== false)
  )
}

/** Canonical repository parsing owns identity, scope, activity and containment. */
function activeMemoryFromFact(record: CanonicalFact, filePath: string): ActiveMemory {
  const salience = readMemorySalience(record.content)
  return {
    id: record.id,
    body: record.text,
    projectId: record.projectId,
    filePath,
    source: typeof record.metadata.source === 'string' ? record.metadata.source : '',
    category: coerceCategory(record.metadata.category),
    confidence: coerceConfidence(record.metadata.confidence),
    salienceTier: salience.salienceTier,
    salienceScore: salience.salienceScore,
    validFrom: coerceDate(record.metadata.validFrom),
    expiresAt: readMemoryExpiresAt(record.content),
    contentHash: record.version,
    consolidated: readMemoryConsolidated(record.content),
    consolidationProtected: hasProtectedAuthority(record.metadata),
  }
}

/**
 * Enumerate canonical top-level active records, regardless of confidence.
 * Malformed, inactive, expired and symlinked records are conservatively omitted.
 * Nested paths are not canonical IDs and cannot authorize retirement.
 */
export async function loadActiveMemories(walletDir: string): Promise<ActiveMemory[]> {
  const memoriesDir = join(walletDir, 'memories')
  let relPaths: string[]
  try {
    const entries = await readdir(memoriesDir)
    relPaths = entries.filter((f) => f.endsWith('.md'))
  } catch {
    return []
  }

  const active: ActiveMemory[] = []
  const repository = new FactRepository(walletDir)
  for (const rel of relPaths) {
    const filePath = join(memoriesDir, rel)
    try {
      const record = await repository.read(basename(rel, '.md'))
      if (!record?.active) continue
      if (!record.text) continue
      active.push(activeMemoryFromFact(record, filePath))
    } catch {
      // Skip unreadable files silently — never abort the sweep on one bad file.
    }
  }

  return active
}

/** A single neighbor hit, normalized across hybrid (.file) and lex (.filepath) shapes. */
interface NeighborHit {
  score: number
  file?: string
  filepath?: string
}

/**
 * Canonicalize a memory id for cross-matching QMD search hits against our
 * in-memory set. QMD's handelize() rewrites the filename stem (e.g. `_`→`-`,
 * lowercasing) when it indexes, so a hit's stem (`mem-a1b2c3`) will not ===
 * our frontmatter id (`mem_a1b2c3`). Normalizing BOTH sides the same way makes
 * the comparison robust to that rewrite. Mirrors the biting part of QMD
 * handelize (store.js): lowercase + collapse non-alphanumeric runs to '-'.
 */
export function canonicalizeId(id: string): string {
  return id
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/**
 * Resolve the memory id from a hit's filepath (e.g. qmd://memories/mem_x.md).
 * Returns the RAW stem — callers must NOT compare it directly to a frontmatter
 * id; QMD handelizes the stem (`_`→`-`, lowercased), so run both sides through
 * canonicalizeId before matching (see buildNeighborScores).
 */
function idFromHit(hit: NeighborHit): string {
  return basename(String(hit.file ?? hit.filepath ?? ''), '.md')
}

/**
 * Tracks the search mode for a sweep: hybrid first, degrade to BM25 (searchLex)
 * ONCE if hybrid is unavailable (cold env / CI / missing models / low-RAM host)
 * — never retry hybrid per-memory after it fails. This fallback is LOAD-BEARING,
 * not merely defensive: on hosts that can't run the embedding/rerank models it
 * is the path that actually executes. The lex fallback only catches near-EXACT
 * dups (BM25 is AND-of-terms), so we log the degrade LOUDLY.
 */
class NeighborSearcher {
  private useHybrid = true

  constructor(private readonly store: QMDStore) {}

  async neighbors(body: string): Promise<NeighborHit[]> {
    assertProcessingPrivacy(true)
    if (this.useHybrid) {
      try {
        return (await this.store.search({
          query: body,
          collection: 'memories',
          limit: CLUSTER_NEIGHBOR_LIMIT,
        })) as NeighborHit[]
      } catch {
        this.useHybrid = false
        logger.warn(
          'Hybrid search unavailable for consolidation, degrading to BM25 (exact-dup recall only)',
        )
      }
    }
    assertProcessingPrivacy(true)
    try {
      return (await this.store.searchLex(body, {
        collection: 'memories',
        limit: CLUSTER_NEIGHBOR_LIMIT,
      })) as NeighborHit[]
    } catch {
      logger.warn('searchLex failed while clustering, treating as no neighbors')
      return []
    }
  }
}

/**
 * For each memory, pull its top neighbors via HYBRID search (BM25 + vector +
 * rerank) on the `memories` collection — the vector half is what catches
 * PARAPHRASE drift (the whole point of consolidation), which BM25-only misses.
 * Consolidation is OFF the hot path, so it can afford the embedding-model load
 * update.ts deliberately avoids. Returns neighborScore[a][b] = similarity of b
 * when a's body is the query (self + non-active hits dropped).
 */
async function buildNeighborScores(
  memories: ActiveMemory[],
  store: QMDStore,
  byId: Map<string, ActiveMemory>,
): Promise<Map<string, Map<string, number>>> {
  const searcher = new NeighborSearcher(store)
  // Match QMD hits to our in-memory set on a CANONICAL key: handelize rewrites
  // the indexed path stem (`mem_x`→`mem-x`, lowercased) so a raw hit stem never
  // === our underscore frontmatter id. canonicalizeId normalizes BOTH sides.
  // The canonical form is for MATCHING ONLY — scores are stored under the REAL
  // neighbor id (m.id), so downstream Union-Find/clustering/apply keep using
  // real ids unchanged.
  const canonById = new Map<string, ActiveMemory>()
  const ambiguous = new Set<string>()
  for (const m of byId.values()) {
    const key = canonicalizeId(m.id)
    if (canonById.has(key)) ambiguous.add(key)
    else canonById.set(key, m)
  }
  for (const key of ambiguous) canonById.delete(key)
  const neighborScore = new Map<string, Map<string, number>>()
  for (const m of memories) {
    const scores = new Map<string, number>()
    const canonSelf = canonicalizeId(m.id)
    const hits = await searcher.neighbors(m.body)
    assertProcessingPrivacy(true)
    for (const r of hits) {
      const canonId = canonicalizeId(idFromHit(r))
      if (canonId === canonSelf) continue
      const neighbor = canonById.get(canonId)
      if (!neighbor || neighbor.projectId !== m.projectId || neighbor.category !== m.category)
        continue
      scores.set(neighbor.id, r.score)
    }
    neighborScore.set(m.id, scores)
  }
  return neighborScore
}

/** Minimal Union-Find (disjoint set) with path compression, keyed by memory id. */
class UnionFind {
  private readonly parent = new Map<string, string>()

  constructor(ids: string[]) {
    for (const id of ids) this.parent.set(id, id)
  }

  find(x: string): string {
    let root = x
    while (this.parent.get(root) !== root) root = this.parent.get(root) as string
    let cur = x
    while (this.parent.get(cur) !== root) {
      const next = this.parent.get(cur) as string
      this.parent.set(cur, root)
      cur = next
    }
    return root
  }

  union(a: string, b: string): void {
    const ra = this.find(a)
    const rb = this.find(b)
    if (ra !== rb) this.parent.set(ra, rb)
  }
}

/** Bucket memories into connected components by their Union-Find root. */
function bucketByComponent(memories: ActiveMemory[], uf: UnionFind): ActiveMemory[][] {
  const components = new Map<string, ActiveMemory[]>()
  for (const m of memories) {
    const root = uf.find(m.id)
    const bucket = components.get(root)
    if (bucket) bucket.push(m)
    else components.set(root, [m])
  }
  return [...components.values()]
}

/**
 * Reduce raw connected components to the clusters we actually send to the model:
 *   - drop singletons (nothing to merge),
 *   - drop all-consolidated clusters (idempotency guard — a prior output only
 *     re-fires once a NEW original memory joins it),
 *   - drop + LOUDLY log oversized clusters (lexical-hub artifacts — never feed
 *     a huge cluster to the model; leave them as-is).
 */
function selectMergeableClusters(components: ActiveMemory[][]): ActiveMemory[][] {
  const clusters: ActiveMemory[][] = []
  for (const c of components) {
    if (c.length < 2) continue
    if (!c.some((m) => !m.consolidated)) continue
    if (c.length > MAX_CLUSTER_SIZE) {
      logger.warn('oversized cluster skipped (exceeds cap), leaving as-is', {
        size: c.length,
        cap: MAX_CLUSTER_SIZE,
        ids: c.map((m) => m.id),
      })
      continue
    }
    clusters.push(c)
  }
  return clusters
}

/**
 * Same-scope/category connected components of mutual high-score neighbors.
 * Hybrid search falls back to lexical search; neither is semantic authority.
 * Exact body and temporal checks still run before any model proposal/write.
 * All-consolidated, oversized and already-represented source groups are skipped.
 */
export async function clusterMemories(
  memories: ActiveMemory[],
  store: QMDStore,
): Promise<ActiveMemory[][]> {
  // Never query/group protected authority. Missing or malformed protection DTOs
  // are not a permit; canonical authority is independently re-read before writes.
  memories = memories.filter(isConsolidationCandidate)
  // Partial retirement can leave a persisted replacement next to originals.
  // Do not produce another replacement for those pending historical sources.
  const represented = new Set(
    memories.filter((m) => m.consolidated).flatMap((m) => m.source.split('+')),
  )
  memories = memories.filter((m) => !represented.has(m.id))
  const byId = new Map(memories.map((m) => [m.id, m]))
  const neighborScore = await buildNeighborScores(memories, store, byId)

  // Mutual edges reduce asymmetric candidate chains, but do not establish
  // equivalence. Application must independently pass the exact-source policy.
  const uf = new UnionFind(memories.map((m) => m.id))
  for (const m of memories) {
    const out = neighborScore.get(m.id)
    if (!out) continue
    for (const [other, score] of out) {
      if (score < CLUSTER_SCORE_THRESHOLD) continue
      const back = neighborScore.get(other)?.get(m.id) ?? 0
      if (back >= CLUSTER_SCORE_THRESHOLD) uf.union(m.id, other)
    }
  }

  return selectMergeableClusters(bucketByComponent(memories, uf))
}

// ===========================================================================
// The model may propose MERGE / LEAVE_AS_IS, but may not rewrite source prose.
// Invalid, failed, rewritten or cross-scope proposals change nothing.
// ===========================================================================

/**
 * The model's decision for one cluster. MERGE carries the consolidated fact +
 * its category; LEAVE_AS_IS carries a short reason. LEAVE_AS_IS is the floor —
 * the safe direction on any whiff.
 */
export type MergeDecision =
  | { action: 'MERGE'; text: string; category: ExtractedFact['category'] }
  | { action: 'LEAVE_AS_IS'; reason: string }

/** JSON-schema constraining the merge-decision shape (GBNF grammar for the local model). */
const MERGE_JSON_SCHEMA = {
  type: 'object',
  properties: {
    action: { enum: ['MERGE', 'LEAVE_AS_IS'] },
    text: { type: 'string' },
    category: {
      enum: ['IDENTITY', 'PREFERENCE', 'CONTEXT', 'RELATIONSHIP', 'SKILL', 'EVENT'],
    },
    reason: { type: 'string' },
  },
} as const

/**
 * Local constrained path: 2 attempts then the LEAVE_AS_IS floor (a grammar-
 * constrained model that stutters is recoverable). The unconstrained (external)
 * path can't floor — consolidateCluster catches its hard-fail and degrades to
 * LEAVE_AS_IS itself, so a merge decision NEVER blocks the sweep.
 */
const CONSOLIDATE_MAX_ATTEMPTS = 2

/** The safe floor: change nothing. Used by the harness floor AND the caller's degrade. */
function leaveAsIsFloor(): MergeDecision {
  return { action: 'LEAVE_AS_IS', reason: 'harness floor' }
}

function isCategory(value: string): value is ExtractedFact['category'] {
  return (VALID_CATEGORIES as readonly string[]).includes(value)
}

/**
 * Validate + coerce parsed merge JSON into a MergeDecision.
 *   - action: must be 'MERGE' or 'LEAVE_AS_IS', else → null (retry/floor)
 *   - MERGE: requires a non-empty text AND a valid category, else → null
 *   - LEAVE_AS_IS: reason coerced to a trimmed string (may be empty)
 * Returns null on anything unusable, which triggers the harness retry/floor.
 */
export function validateMerge(parsed: unknown): MergeDecision | null {
  if (typeof parsed !== 'object' || parsed === null) return null
  const obj = parsed as Record<string, unknown>

  const action = String(obj.action ?? '')
  if (action === 'LEAVE_AS_IS') {
    return { action: 'LEAVE_AS_IS', reason: String(obj.reason ?? '').trim() }
  }
  if (action === 'MERGE') {
    if (typeof obj.text !== 'string') return null
    const text = obj.text
    const category = String(obj.category ?? '')
    if (!text.trim() || !isCategory(category)) return null
    return { action: 'MERGE', text, category }
  }
  return null
}

/**
 * Build the per-cluster HarnessTask. `floor` returns LEAVE_AS_IS — the safe
 * direction when a constrained model whiffs after retries. `failureMessage` is
 * only surfaced on the unconstrained no-floor path (handled by consolidateCluster).
 */
export function buildMergeTask(): HarnessTask<MergeDecision> {
  return {
    name: 'consolidate',
    schema: {
      jsonSchema: MERGE_JSON_SCHEMA,
      validate: validateMerge,
    },
    floor: leaveAsIsFloor,
    failureMessage: 'Consolidate response missing or invalid action',
  }
}

/** Render a cluster as the numbered, category-tagged list the prompt expects. */
function formatClusterForPrompt(cluster: ActiveMemory[]): string {
  return cluster.map((m, i) => `${i + 1}. [${m.category}] ${m.body}`).join('\n')
}

/**
 * Decide MERGE / LEAVE_AS_IS for one cluster through the (warm) harness. ALWAYS
 * resolves to a MergeDecision: the constrained path floors to LEAVE_AS_IS inside
 * the harness; the unconstrained path hard-fails and is caught here and degraded
 * to LEAVE_AS_IS — loudly. A merge decision must never block or throw out of the
 * consolidation sweep, and the safe direction is ALWAYS "change nothing".
 */
export async function consolidateCluster(
  cluster: ActiveMemory[],
  harness: ModelHarness,
): Promise<MergeDecision> {
  assertProcessingPrivacy(true)
  if (!eligibleCluster(cluster)) {
    return { action: 'LEAVE_AS_IS', reason: 'not eligible inferred exact duplicates' }
  }
  const task = buildMergeTask()
  const prompt = fillTemplate(CONSOLIDATE_PROMPT, {
    memories: formatClusterForPrompt(cluster),
  })

  const result = await harness
    .run(task, prompt, { maxAttempts: CONSOLIDATE_MAX_ATTEMPTS })
    .catch(() => ({ ok: false as const, error: new Error('consolidation harness failed') }))
  assertProcessingPrivacy(true)
  if (result.ok) {
    const decision = result.value.value
    if (
      decision.action === 'MERGE' &&
      (decision.category !== cluster[0].category || !verifyMergeCoverage(cluster, decision.text).ok)
    ) {
      return { action: 'LEAVE_AS_IS', reason: 'proposal changes source text or category' }
    }
    return decision
  }

  // Unconstrained (external) hard-fail: degrade to LEAVE_AS_IS rather than
  // forcing a merge. LOUD — never a silent fallback, never a fabricated merge.
  logger.warn('consolidate decision failed, leaving cluster as-is', {
    clusterSize: cluster.length,
    ids: cluster.map((m) => m.id),
  })
  return leaveAsIsFloor()
}

// ===========================================================================
// Exact-source gate. This deliberately proves much less than semantic
// equivalence: every parsed source body must exactly equal the proposed body.
// No tokenization, normalization, word-order tolerance, or model verdict can
// authorize a rewrite. Arabic, negation, punctuation and additions receive
// the same treatment as any other characters. False negatives are intentional.
// ===========================================================================

/** Legacy name retained for callers: now exact-body equality, not lexical
 * coverage. The missing field contains source IDs, NEVER source text/tokens. */
export function verifyMergeCoverage(
  sources: ActiveMemory[],
  mergedText: string,
): { ok: true } | { ok: false; missing: string[] } {
  if (sources.length === 0 || !mergedText.trim()) {
    return { ok: false, missing: sources.map((source) => source.id) }
  }
  const missing = sources.filter((source) => !source.body.trim() || source.body !== mergedText)
  return missing.length === 0
    ? { ok: true }
    : { ok: false, missing: missing.map((source) => source.id) }
}

/** Fail closed on a malformed/legacy DTO instead of treating missing flags as permission. */
function isConsolidationCandidate(memory: ActiveMemory): boolean {
  return (
    !!memory &&
    typeof memory === 'object' &&
    memory.consolidationProtected === false &&
    typeof memory.id === 'string' &&
    typeof memory.body === 'string' &&
    !!memory.body.trim() &&
    typeof memory.projectId === 'string' &&
    typeof memory.source === 'string' &&
    memory.validFrom instanceof Date &&
    Number.isFinite(memory.validFrom.getTime())
  )
}

/** Exact text is insufficient: authority, scope, category, validFrom and IDs must agree. */
function eligibleCluster(cluster: ActiveMemory[]): boolean {
  if (!Array.isArray(cluster) || !cluster.every(isConsolidationCandidate)) return false
  const first = cluster[0]
  return (
    !!first &&
    Number.isFinite(first.validFrom.getTime()) &&
    cluster.length >= 2 &&
    cluster.length <= MAX_CLUSTER_SIZE &&
    new Set(cluster.map((source) => source.id)).size === cluster.length &&
    cluster.every(
      (source) =>
        /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(source.id) &&
        source.projectId === first.projectId &&
        !!source.projectId.trim() &&
        source.category === first.category &&
        source.validFrom.getTime() === first.validFrom.getTime() &&
        source.body === first.body,
    )
  )
}

function hashContent(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

// ===========================================================================
// Apply: write the consolidated memory + supersede the sources. Mechanical and
// supersede-ONLY — sources are marked invalidatedAt (reversible), NEVER deleted.
// Uses the shared canonical repository for scope/version authorization.
// ===========================================================================

/** Counts confirmed effects separately from complete, partial and failed merges. */
export interface ConsolidationStats {
  clustersFound: number
  /** Every source was confirmed retired into the persisted replacement. */
  merged: number
  /** Policy/model abstentions; failed writes are NOT counted as untouched. */
  leftAsIs: number
  /** Newly retired sources, including those in incomplete clusters. */
  sourcesSuperseded: number
  /** Confirmed replacements (including a reused replay plan). */
  replacementsPersisted: number
  /** Replacement exists, but one or more retirements failed. */
  partial: number
  /** No confirmed replacement / stale or unauthorized input. */
  failed: number
  reindexAttempted: boolean
  reindexed: boolean
  /** Potentially stale derived index; automatic repair was held or unconfirmed. */
  reindexNeeded?: boolean
  processingHeld?: 'privacy-unavailable'
  /** Decisions not entered after authority was revoked; not policy abstentions. */
  heldClusters?: number
}

export interface ClusterDecision {
  cluster: ActiveMemory[]
  decision: MergeDecision
}

const CONFIDENCE_RANK: Record<ExtractedFact['confidence'], number> = {
  HIGH: 0,
  MEDIUM: 1,
  LOW: 2,
}

/** Never upgrade uncertain source evidence merely because duplicates exist. */
function lowestConfidence(cluster: ActiveMemory[]): ExtractedFact['confidence'] {
  return cluster.reduce<ExtractedFact['confidence']>(
    (lowest, m) =>
      CONFIDENCE_RANK[m.confidence] > CONFIDENCE_RANK[lowest] ? m.confidence : lowest,
    'HIGH',
  )
}

function sourceTargets(cluster: ActiveMemory[]): FactAuthorization[] {
  return cluster
    .map((source) => ({
      id: source.id,
      projectId: source.projectId,
      version: source.contentHash,
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
}

/** Exact duplicate collapse inherits metadata; no salience/model reclassification. */
function buildConsolidatedMemory(cluster: ActiveMemory[], operationId: string): MemoryRecord {
  const first = cluster[0]
  const tier =
    SALIENCE_TIERS.find((tier) => cluster.some((source) => source.salienceTier === tier)) ??
    'standard'
  const expiry =
    tier !== 'trivia' || cluster.some((source) => source.expiresAt === null)
      ? null
      : new Date(Math.max(...cluster.map((source) => source.expiresAt?.getTime() ?? 0)))
  return {
    id: `mem_${operationId}`,
    operationId,
    text: first.body,
    category: first.category,
    confidence: lowestConfidence(cluster),
    salienceScore: Math.max(...cluster.map((source) => source.salienceScore)),
    salienceTier: tier,
    source: sourceTargets(cluster)
      .map((source) => source.id)
      .join('+'),
    projectId: first.projectId,
    createdAt: new Date(),
    validFrom: new Date(Math.min(...cluster.map((source) => source.validFrom.getTime()))),
    invalidatedAt: null,
    expiresAt: expiry,
    consolidated: true,
  }
}

interface MergeApplication {
  replacementPersisted: boolean
  sourcesSuperseded: number
  complete: boolean
  mutationAttempted: boolean
}

function retiredByPlan(
  record: CanonicalFact | null,
  target: FactAuthorization,
  replacementId: string,
  operationId: string,
): boolean {
  return (
    !!record &&
    record.projectId === target.projectId &&
    !!record.metadata.invalidatedAt &&
    record.metadata.retiredByOperation === operationId &&
    record.metadata.retiredFromVersion === target.version &&
    record.metadata.supersededBy === replacementId
  )
}

interface ConsolidationPlan {
  memory: MemoryRecord
  targets: FactAuthorization[]
  content: string
  existing: boolean
}

/** Reload all metadata from authorized source snapshots, not caller-supplied values. */
async function authorizedSources(
  repository: FactRepository,
  cluster: ActiveMemory[],
  replacementId: string,
  operationId: string,
  replacementExists: boolean,
): Promise<ActiveMemory[]> {
  const authorized: ActiveMemory[] = []
  for (const source of cluster) {
    const target = { id: source.id, projectId: source.projectId, version: source.contentHash }
    const current = await repository.read(source.id)
    const ownRetirement =
      replacementExists && retiredByPlan(current, target, replacementId, operationId)
    if (
      !current ||
      hasProtectedAuthority(current.metadata) ||
      current.text !== source.body ||
      current.projectId !== source.projectId ||
      current.metadata.category !== source.category ||
      (!ownRetirement && (!current.active || current.version !== target.version))
    ) {
      throw new Error('Stale or unauthorized consolidation source')
    }
    authorized.push({
      ...activeMemoryFromFact(current, source.filePath),
      contentHash: target.version,
    })
  }
  if (!eligibleCluster(authorized)) throw new Error('Sources are not exact same-context duplicates')
  return authorized
}

function replayContent(existing: CanonicalFact, memory: MemoryRecord, expected: string): string {
  const match = expected.match(/^---\n([\s\S]*?)\n---/)
  const expectedMetadata = parse(match?.[1] ?? '') as Record<string, unknown>
  // createdAt is assigned once at first publication, never again on replay.
  const { createdAt, ...actualFields } = existing.metadata
  const { createdAt: _expectedCreated, ...expectedFields } = expectedMetadata
  if (
    !existing.active ||
    existing.text !== memory.text ||
    typeof createdAt !== 'string' ||
    !Number.isFinite(new Date(createdAt).getTime()) ||
    JSON.stringify(actualFields) !== JSON.stringify(expectedFields)
  ) {
    throw new Error('Consolidation replay mismatch')
  }
  return existing.content
}

async function prepareConsolidation(
  repository: FactRepository,
  cluster: ActiveMemory[],
): Promise<ConsolidationPlan> {
  const targets = sourceTargets(cluster)
  const operationId = hashContent(JSON.stringify({ policy: 'exact-body-v1', targets }))
  const replacementId = `mem_${operationId}`
  const existing = await repository.read(replacementId)
  const sources = await authorizedSources(
    repository,
    cluster,
    replacementId,
    operationId,
    !!existing,
  )
  const memory = buildConsolidatedMemory(sources, operationId)
  const active = await repository.listActive(memory.projectId)
  const sourceIds = new Set(targets.map((target) => target.id))
  // Refuse another replacement for leftovers even if index refresh failed.
  if (
    active.some(
      (record) =>
        record.id !== memory.id &&
        record.metadata.consolidated === true &&
        String(record.metadata.source ?? '')
          .split('+')
          .some((id) => sourceIds.has(id)),
    )
  ) {
    throw new Error('Source already represented by another consolidation')
  }
  const provenance = stringify(
    { consolidationPolicy: 'exact-body-v1', consolidationSources: targets },
    { lineWidth: 0 },
  )
  const content = buildMemoryContent(memory).replace(/^---\n/, `---\n${provenance}`)
  return {
    memory,
    targets,
    content: existing ? replayContent(existing, memory, content) : content,
    existing: !!existing,
  }
}

async function replacementConfirmed(
  repository: FactRepository,
  plan: ConsolidationPlan,
): Promise<boolean> {
  try {
    const persisted = await repository.read(plan.memory.id)
    return !!persisted?.active && persisted.content === plan.content
  } catch (error) {
    if (isWalletWriteLockError(error)) throw error
    return false
  }
}

async function retireSource(
  repository: FactRepository,
  plan: ConsolidationPlan,
  target: FactAuthorization,
): Promise<{ confirmed: boolean; newlyRetired: boolean }> {
  const { memory, content } = plan
  const operationId = memory.operationId as string
  const wasRetired = retiredByPlan(await repository.read(target.id), target, memory.id, operationId)
  // An uncertain native retirement must reach the enclosing core effect latch.
  // The caller reconciles observable partial effects only AFTER that latch fires.
  await repository.supersede(target, memory.projectId, memory.id, content, operationId)
  const retired = retiredByPlan(await repository.read(target.id), target, memory.id, operationId)
  return { confirmed: retired, newlyRetired: !wasRetired && retired }
}

/**
 * Persist the replacement before retirement using the canonical repository.
 * The public entry points hold the shared operation lease; repository writes
 * reenter that live lease. This remains NOT a multi-file crash transaction.
 * Source versions authorize exact replay; readable originals retain provenance.
 */
async function applyMerge(walletDir: string, cluster: ActiveMemory[]): Promise<MergeApplication> {
  const outcome: MergeApplication = {
    replacementPersisted: false,
    sourcesSuperseded: 0,
    complete: false,
    mutationAttempted: false,
  }
  const repository = new FactRepository(walletDir)
  let plan: ConsolidationPlan | undefined
  let pendingTarget: FactAuthorization | undefined
  let wasRetired = false
  try {
    plan = await prepareConsolidation(repository, cluster)
    outcome.mutationAttempted = !plan.existing
    if (!plan.existing)
      await withProcessingEffect(walletDir, () => repository.create(plan!.memory.id, plan!.content))
    outcome.replacementPersisted = await replacementConfirmed(repository, plan)
    if (!outcome.replacementPersisted) throw new Error('Replacement persistence not confirmed')
    for (const target of plan.targets) {
      outcome.mutationAttempted = true
      pendingTarget = target
      wasRetired = retiredByPlan(
        await repository.read(target.id),
        target,
        plan.memory.id,
        plan.memory.operationId as string,
      )
      const retirement = await withProcessingEffect(walletDir, () =>
        retireSource(repository, plan!, target),
      )
      pendingTarget = undefined
      if (retirement.newlyRetired) outcome.sourcesSuperseded++
      if (!retirement.confirmed) throw new Error('Source retirement not confirmed')
    }
    outcome.complete = true
  } catch (error) {
    if (isWalletWriteLockError(error)) throw error
    // Read-only reconciliation is not authority to launch another mutation.
    // A retirement may have taken effect before its native call rejected.
    if (
      plan &&
      pendingTarget &&
      !wasRetired &&
      retiredByPlan(
        await repository.read(pendingTarget.id),
        pendingTarget,
        plan.memory.id,
        plan.memory.operationId as string,
      )
    )
      outcome.sourcesSuperseded++
    // Even a failed publication may have produced a complete file. Report
    // only observable effects, never raw source text or filesystem/model errors.
    if (plan && !outcome.replacementPersisted && outcome.mutationAttempted) {
      outcome.replacementPersisted = await replacementConfirmed(repository, plan)
    }
    logger.warn('Consolidation application incomplete', {
      sources: cluster.map((source) => source.id),
      replacementPersisted: outcome.replacementPersisted,
      sourcesSuperseded: outcome.sourcesSuperseded,
    })
  }
  return outcome
}

/** Reindex potential mutations only while the original processing grant remains valid. */
async function reindexAfterConsolidation(store: QMDStore): Promise<boolean> {
  try {
    assertProcessingPrivacy()
    await store.update()
    assertProcessingPrivacy()
    return true
  } catch (error) {
    if (isWalletWriteLockError(error)) throw error
    logger.warn('QMD re-index after consolidation failed')
    return false
  }
}

export async function applyConsolidation(
  walletDir: string,
  store: QMDStore,
  decisions: ClusterDecision[],
  _harness: ModelHarness,
): Promise<ConsolidationStats> {
  try {
    return await withProcessingActivity(
      walletDir,
      async () => {
        assertLegacyProcessing()
        return withWalletWriteLock(walletDir, () =>
          applyConsolidationOwned(walletDir, store, decisions),
        )
      },
      getStoreRuntime(store),
    )
  } catch (error) {
    if (isWalletWriteLockError(error) || isProcessingHeld(error)) throw error
    throw new Error('Consolidation application failed')
  }
}

async function applyConsolidationOwned(
  walletDir: string,
  store: QMDStore,
  decisions: ClusterDecision[],
): Promise<ConsolidationStats> {
  const stats: ConsolidationStats = {
    clustersFound: decisions.length,
    merged: 0,
    leftAsIs: 0,
    sourcesSuperseded: 0,
    replacementsPersisted: 0,
    partial: 0,
    failed: 0,
    reindexAttempted: false,
    reindexed: false,
  }
  let needsReindex = false
  const held = (remaining: number): boolean => {
    try {
      assertProcessingPrivacy()
      return false
    } catch {
      stats.processingHeld = 'privacy-unavailable'
      stats.heldClusters = remaining
      if (needsReindex) stats.reindexNeeded = true
      return true
    }
  }
  for (const [index, { cluster, decision }] of decisions.entries()) {
    if (held(decisions.length - index)) return stats
    if (
      decision.action !== 'MERGE' ||
      !eligibleCluster(cluster) ||
      decision.category !== cluster[0].category ||
      !verifyMergeCoverage(cluster, decision.text).ok
    ) {
      stats.leftAsIs++
      continue
    }
    assertProcessingPrivacy()
    const outcome = await applyMerge(walletDir, cluster)
    // Preserve confirmed partial counts even when publication has blocked the
    // runtime. These receipts grant no permission for later clusters or QMD.
    stats.sourcesSuperseded += outcome.sourcesSuperseded
    needsReindex ||= outcome.mutationAttempted
    if (outcome.replacementPersisted) stats.replacementsPersisted++
    if (outcome.complete) stats.merged++
    else if (outcome.replacementPersisted) stats.partial++
    else stats.failed++
    if (held(decisions.length - index - 1)) return stats
  }
  if (needsReindex) {
    if (held(0)) return stats
    stats.reindexAttempted = true
    stats.reindexed = await reindexAfterConsolidation(store)
    held(0)
  }
  return stats
}

// ===========================================================================
// Public entry: the whole sweep, end to end.
// ===========================================================================

/**
 * Run one off-line consolidation sweep over the wallet's active slow store.
 * Pipeline (end-to-end):
 *   1. loadActiveMemories — enumerate ACTIVE slow-store memories
 *   2. clusterMemories — mutual-edge clustering at threshold 0.54 (CP2 guard)
 *   3. consolidateCluster — scoped dup-collapse prompt (CP1); model MERGE / LEAVE_AS_IS
 *   4. applyConsolidation — exact-source/category/scope/time and version gates
 *   5. re-index possible mutations only if still admitted; otherwise report held repair
 * Policy rejections count as leftAsIs; partial/failed applications are separate.
 * sourcesSuperseded counts confirmed retirements, including incomplete clusters. Reuses the WARM extraction handle via
 * buildExtractionHarness (NO second model). NEVER throws — any failure is
 * captured in the Result (mirrors runExtraction). An empty store is a clean
 * no-op: clustersFound = 0.
 *
 * OFF the hot path: invoked by `dhakira consolidate` or, when the (default-OFF)
 * extraction.consolidate flag is on, after extraction — never in the proxy path.
 */
export async function runConsolidation(
  walletDir: string,
  store: QMDStore,
  config: WalletConfig['extraction'],
): Promise<Result<ConsolidationStats>> {
  try {
    const stats = await withProcessingActivity(
      walletDir,
      async () => {
        assertLegacyProcessing()
        return withWalletWriteLock(walletDir, async () => {
          const harness = buildExtractionHarness(config)
          const memories = await loadActiveMemories(walletDir)
          const clusters = await clusterMemories(memories, store)

          const decisions: ClusterDecision[] = []
          for (const cluster of clusters) {
            const decision = await consolidateCluster(cluster, harness)
            decisions.push({ cluster, decision })
          }

          assertProcessingPrivacy()
          return applyConsolidation(walletDir, store, decisions, harness)
        })
      },
      getStoreRuntime(store),
    )
    logger.info('Consolidation sweep finished', { ...stats })
    return { ok: true, value: stats }
  } catch (error) {
    return {
      ok: false,
      error:
        isWalletWriteLockError(error) || isProcessingHeld(error)
          ? error
          : new Error('Consolidation sweep failed'),
    }
  }
}
