// Orchestrate the full nightly extraction pipeline

import { readdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import type { QMDStore } from '@tobilu/qmd'
import { parse } from 'yaml'

import { extractionMode } from '../config/extraction.js'
import type { WalletConfig } from '../config/schema.js'
import { getStoreRuntime } from '../retrieval/store.js'
import { clampScore, heuristicSalience } from '../salience/heuristic.js'
import { scoreSalience } from '../salience/salience.js'
import type { SalienceTier } from '../salience/types.js'
import {
  boundLineageJournal,
  freezeAutomaticLineage,
  withAutomaticFactLineage,
} from '../store/automatic-lineage.js'
import {
  beginAutomaticLineage,
  completeAutomaticLineage,
  readAutomaticRegistry,
} from '../store/automatic-lineage-registry.js'
import {
  assertProcessingPrivacy,
  isProcessingHeld,
  processingEnrolled,
  processingStamp,
  processingStampCurrent,
  withProcessingActivity,
  withProcessingEffect,
  withProcessingSources,
} from '../store/automatic-privacy.js'
import {
  type ExtractionState,
  ExtractionStateError,
  parseExtractionStateText,
  validateState,
} from '../store/canonical-processing-codecs.js'
import type { ConsolidationStats } from '../store/consolidate.js'
import { FactRepository, factVersion } from '../store/fact-repository.js'
import {
  type ForgetReceipt,
  forgetReceipt,
  LEXICAL_REPAIR_GUIDANCE,
  SWEEP_INSPECTION_GUIDANCE,
  safeFailureCode,
} from '../store/sweep-receipt.js'
import { computeExpiresAt } from '../store/tier-policy.js'
import { isWalletWriteLockError, withWalletWriteLock } from '../store/wallet-lock.js'
import {
  PROJECT_DOCUMENT_BATCH_SIZE,
  type ProjectDocumentReceipt,
  type ProjectDocumentStats,
  projectDocumentKey,
  projectDocumentReceipt,
  projectDocumentSettled,
  projectDocumentStats,
  validProjectDocumentReceipt,
} from '../synthesis/project-receipt.js'
import { atomicWriteContained, containedPath, readContainedText } from '../utils/atomic-file.js'
import { generateId } from '../utils/ids.js'
import { createLogger } from '../utils/logger.js'
import { buildExtractionHarness, extractFacts } from './extract.js'
import {
  completedWithoutProjectChange,
  operationIdentity,
  type PlannedAction,
  parseExtractionJournal,
  type SessionJournal,
  validJournalAction,
} from './journal.js'
import { regenerateProfile } from './profile-gen.js'
import {
  cleanSessionContent,
  hasSubstantiveContent,
  reconstructSessions,
  type SessionFile,
} from './session-reconstructor.js'
import type { ExtractedFact, MemoryRecord, ScoredFact } from './types.js'
import { processUpdates } from './update.js'

export { type ExtractionState, ExtractionStateError } from '../store/canonical-processing-codecs.js'

type Result<T> = import('../proxy/types.js').Result<T>

export interface ExtractionStats {
  /** Qualifies held optional work; never revokes already-durable source receipts. */
  processingHeld?: 'derived-source-proof-unavailable' | 'privacy-unavailable'
  conversationsProcessed: number
  factsExtracted: number
  memoriesCreated: number
  memoriesUpdated: number
  memoriesInvalidated: number
  memoriesNoop: number
  /** Canonical facts committed, but index/profile/document follow-up still needs retry. */
  derivedRefreshPending?: boolean
  /** Optional consolidation effects; partial/failure is not a completed follow-up. */
  consolidation?: ConsolidationStats
  /** Consolidation failed before it supplied a usable effects receipt. */
  consolidationFailed?: boolean
  /** Scheduled sweep accounting, NOT source/journal retry or index freshness proof. */
  forget?: ForgetReceipt
  /** Publication-time metadata only; not authority for later document freshness. */
  projectDocs?: ProjectDocumentStats
}

interface ConvFrontmatter {
  id: string
  incognito: boolean
  timestamp: string
  projectId: string
}

const STATE_FILE = '.extraction-state.json'

/** Validated compatibility state; only absence (not malformed content) means first run. */
export async function readExtractionState(walletDir: string): Promise<ExtractionState> {
  const raw = await readContainedText(walletDir, STATE_FILE)
  return parseExtractionStateText(raw)
}

/** Shared locked RMW for runner and trigger; unknown additive fields survive caller merges. */
export async function updateExtractionState(
  walletDir: string,
  update: (state: ExtractionState) => ExtractionState,
): Promise<ExtractionState> {
  return withWalletWriteLock(walletDir, async () => {
    const next = validateState(update(await readExtractionState(walletDir)))
    await withProcessingActivity(walletDir, () =>
      withProcessingEffect(walletDir, () =>
        atomicWriteContained(walletDir, STATE_FILE, JSON.stringify(next, null, 2)),
      ),
    )
    return next
  })
}

async function saveState(walletDir: string, state: ExtractionState): Promise<void> {
  if (processingEnrolled()) {
    await updateExtractionState(walletDir, (onDisk) => ({
      ...onDisk,
      processingCurrent: {
        privacy: processingStamp(),
        processedConversationIds: state.processedConversationIds,
        rollingSummaries:
          state.rollingSummaries ??
          (onDisk.processingCurrent && processingStampCurrent(onDisk.processingCurrent.privacy)
            ? onDisk.processingCurrent.rollingSummaries
            : {}),
        lastRunAt: state.lastRunAt,
      },
    }))
    return
  }
  await updateExtractionState(walletDir, (onDisk) => ({
    ...onDisk,
    ...state,
    capturedSinceLastTrigger: onDisk.capturedSinceLastTrigger,
    extractionRequested: onDisk.extractionRequested,
  }))
}

function parseConvFrontmatter(content: string): ConvFrontmatter | null {
  const match = content.match(/^---\n([\s\S]*?)\n---/)
  if (!match?.[1]) return null
  try {
    const parsed = parse(match[1]) as Record<string, unknown>
    if (!parsed || typeof parsed.id !== 'string' || !parsed.id.trim()) return null
    if (
      parsed.projectId !== undefined &&
      (typeof parsed.projectId !== 'string' ||
        !parsed.projectId.trim() ||
        /[\r\n]/.test(parsed.projectId))
    )
      return null
    return {
      id: parsed.id,
      incognito: Boolean(parsed.incognito),
      timestamp: String(parsed.timestamp ?? new Date().toISOString()),
      // Backward-compat: pre-T08 conversations have no projectId line → 'global'
      // (mirrors loader.ts:41 / turns.ts default). Never break on old files.
      projectId: parsed.projectId === undefined ? 'global' : String(parsed.projectId),
    }
  } catch {
    return null
  }
}

function yamlScalar(value: string): string {
  return /^[A-Za-z0-9_./@:-]+$/.test(value) && !['null', 'true', 'false'].includes(value)
    ? value
    : JSON.stringify(value)
}

export function buildMemoryContent(memory: MemoryRecord): string {
  const lines = [
    '---',
    `id: ${memory.id}`,
    `category: ${memory.category}`,
    `confidence: ${memory.confidence}`,
    `salienceScore: ${memory.salienceScore}`,
    `salienceTier: ${memory.salienceTier}`,
    `source: ${yamlScalar(memory.source)}`,
    `createdAt: ${memory.createdAt.toISOString()}`,
    `validFrom: ${memory.validFrom.toISOString()}`,
    `invalidatedAt: ${memory.invalidatedAt ? memory.invalidatedAt.toISOString() : 'null'}`,
    `expiresAt: ${memory.expiresAt ? memory.expiresAt.toISOString() : 'null'}`,
  ]
  // Additive + backward-compat (T08): only EMIT projectId when it resolved to a
  // real scope, so a 'global' memory produces byte-identical frontmatter to
  // pre-T08 (same discipline as consolidated/forgottenAt below).
  if (memory.projectId && memory.projectId !== 'global') {
    lines.push(`projectId: ${yamlScalar(memory.projectId)}`)
  }
  // Additive + backward-compat: only EMIT this line when true, so a normal
  // (non-consolidated) memory produces byte-identical frontmatter to pre-T05.
  if (memory.operationId) lines.push(`operationId: ${yamlScalar(memory.operationId)}`)
  if (memory.supersedes) lines.push(`supersedes: ${yamlScalar(memory.supersedes)}`)
  if (memory.consolidated) lines.push('consolidated: true')
  // Additive + backward-compat (T06): only EMIT when soft-forgotten, so an
  // active memory produces byte-identical frontmatter to pre-T06.
  if (memory.forgottenAt) lines.push(`forgottenAt: ${memory.forgottenAt.toISOString()}`)
  lines.push('---')
  return `${lines.join('\n')}\n\n${memory.text}`
}

const DEFAULT_SALIENCE_SCORE = 0.5
const DEFAULT_SALIENCE_TIER: SalienceTier = 'standard'
const SALIENCE_TIERS: readonly SalienceTier[] = ['core', 'standard', 'trivia']

/**
 * Read salience from a memory file's frontmatter. Backward-compatible (REQUIRED):
 * OLD memory files written before salience existed have no salience lines, so
 * they default to a neutral 0.5 / 'standard' rather than failing to parse.
 * (Step 4's two-tier store will consume this; exposed now for that + tests.)
 */
export function readMemorySalience(content: string): {
  salienceScore: number
  salienceTier: SalienceTier
} {
  const fallback = { salienceScore: DEFAULT_SALIENCE_SCORE, salienceTier: DEFAULT_SALIENCE_TIER }
  const match = content.match(/^---\n([\s\S]*?)\n---/)
  if (!match?.[1]) return fallback
  try {
    const parsed = parse(match[1]) as Record<string, unknown>
    const rawScore = Number(parsed.salienceScore)
    const salienceScore = Number.isFinite(rawScore) ? clampScore(rawScore) : DEFAULT_SALIENCE_SCORE
    const rawTier = String(parsed.salienceTier ?? '')
    const salienceTier = SALIENCE_TIERS.includes(rawTier as SalienceTier)
      ? (rawTier as SalienceTier)
      : DEFAULT_SALIENCE_TIER
    return { salienceScore, salienceTier }
  } catch {
    return fallback
  }
}

/**
 * Read expiresAt from a memory file's frontmatter. Backward-compatible:
 * memory files written before T04 have no expiresAt line → null (durable).
 * Step 6 (Forget) consumes this; exposed now for that + tests.
 */
export function readMemoryExpiresAt(content: string): Date | null {
  const match = content.match(/^---\n([\s\S]*?)\n---/)
  if (!match?.[1]) return null
  try {
    const parsed = parse(match[1]) as Record<string, unknown>
    if (parsed.expiresAt === null || parsed.expiresAt === undefined) return null
    const raw = String(parsed.expiresAt)
    if (raw === 'null' || raw === '') return null
    const d = new Date(raw)
    return Number.isNaN(d.getTime()) ? null : d
  } catch {
    return null
  }
}

/**
 * Read invalidatedAt from a memory file's frontmatter. Backward-compatible:
 * memory files with no/`null`/empty invalidatedAt → null (still active). Mirrors
 * readMemoryExpiresAt's null/'null'/empty handling. Step 6 (Forget) consumes
 * this for the superseded-aged eligibility path; exposed standalone (NOT reusing
 * the inline parse paths in consolidate.ts/profile-gen.ts) so the reader stays
 * clean and independently unit-tested.
 */
export function readMemoryInvalidatedAt(content: string): Date | null {
  const match = content.match(/^---\n([\s\S]*?)\n---/)
  if (!match?.[1]) return null
  try {
    const parsed = parse(match[1]) as Record<string, unknown>
    if (parsed.invalidatedAt === null || parsed.invalidatedAt === undefined) return null
    const raw = String(parsed.invalidatedAt)
    if (raw === 'null' || raw === '') return null
    const d = new Date(raw)
    return Number.isNaN(d.getTime()) ? null : d
  } catch {
    return null
  }
}

/**
 * Read forgottenAt from a memory file's frontmatter. Backward-compatible:
 * memory files with no/`null`/empty forgottenAt → null (still active). Mirrors
 * readMemoryExpiresAt's null/'null'/empty handling. Step 6 (Forget) consumes
 * this for the idempotency guard AND the read-path active filters.
 */
export function readMemoryForgottenAt(content: string): Date | null {
  const match = content.match(/^---\n([\s\S]*?)\n---/)
  if (!match?.[1]) return null
  try {
    const parsed = parse(match[1]) as Record<string, unknown>
    if (parsed.forgottenAt === null || parsed.forgottenAt === undefined) return null
    const raw = String(parsed.forgottenAt)
    if (raw === 'null' || raw === '') return null
    const d = new Date(raw)
    return Number.isNaN(d.getTime()) ? null : d
  } catch {
    return null
  }
}

/**
 * Read the `consolidated` marker from a memory file's frontmatter. Backward-
 * compatible: pre-T05 memory files have no such line → false. Only the literal
 * `true` counts. Consumed by consolidation's loadActiveMemories (idempotency).
 */
export function readMemoryConsolidated(content: string): boolean {
  const match = content.match(/^---\n([\s\S]*?)\n---/)
  if (!match?.[1]) return false
  try {
    const parsed = parse(match[1]) as Record<string, unknown>
    return parsed.consolidated === true || String(parsed.consolidated ?? '') === 'true'
  } catch {
    return false
  }
}

export async function writeMemoryFile(walletDir: string, memory: MemoryRecord): Promise<void> {
  await new FactRepository(walletDir).create(memory.id, buildMemoryContent(memory))
}

/** Trusted legacy lifecycle adapter. Model proposals must use repository.supersede. */
export async function invalidateMemoryFile(walletDir: string, memoryId: string): Promise<void> {
  await new FactRepository(walletDir).stamp(memoryId, 'invalidatedAt')
}

export async function softForgetMemoryFile(walletDir: string, memoryId: string): Promise<void> {
  try {
    await new FactRepository(walletDir).stamp(memoryId, 'forgottenAt')
  } catch (error) {
    // Preserve the legacy soft-forget skip guard, but never swallow path/I/O failures.
    if (error instanceof Error && error.message === 'Invalid fact frontmatter') {
      createLogger('extraction').warn('soft-forget skipped: no parseable frontmatter', {
        id: memoryId,
      })
      return
    }
    throw error
  }
}

function factToMemory(
  fact: ExtractedFact,
  sourceId: string,
  convTimestamp: Date,
  projectId: string,
): MemoryRecord {
  // Salience rides on the fact as a ScoredFact through processUpdates. Defensive
  // default: if an unscored fact ever reaches storage, fall back to the
  // deterministic heuristic so we NEVER persist an undefined salience.
  const salience = (fact as ScoredFact).salience ?? heuristicSalience(fact)
  // Compute createdAt ONCE so the stored field and the expiry derived from it
  // are consistent (no second new Date() drift).
  const createdAt = new Date()
  // TODO(T06): thread config.store TTLs once forgetting enforces expiry (constants are the source until then)
  return {
    id: generateId('mem'),
    text: fact.text,
    category: fact.category,
    confidence: fact.confidence,
    salienceScore: salience.score,
    salienceTier: salience.tier,
    source: sourceId,
    projectId,
    createdAt,
    validFrom: convTimestamp,
    invalidatedAt: null,
    expiresAt: computeExpiresAt(salience.tier, createdAt),
  }
}

const JOURNAL_DIR = '.extraction-journal'
function journalPath(id: string): string {
  return `${JOURNAL_DIR}/${factVersion(id)}.json`
}
async function saveJournal(
  walletDir: string,
  journal: SessionJournal,
  exclusive = false,
): Promise<void> {
  if (journal.automaticLineage) boundLineageJournal(journal)
  await withProcessingEffect(walletDir, () =>
    atomicWriteContained(walletDir, journalPath(journal.id), JSON.stringify(journal, null, 2), {
      exclusive,
    }),
  )
}
function unchangedProjectReceipt(
  projectId: string,
  journals: SessionJournal[],
): ProjectDocumentReceipt {
  if (
    journals.length === 0 ||
    journals.some(
      (journal) => journal.projectId !== projectId || !completedWithoutProjectChange(journal),
    )
  )
    throw new Error('Project no-change receipt lacks completed canonical actions')
  return {
    projectKey: projectDocumentKey(projectId),
    status: 'not-applicable',
    diagnosticCode: 'PROJECT_DOC_NO_CHANGE',
  }
}

async function loadJournals(walletDir: string): Promise<SessionJournal[]> {
  let names: string[]
  try {
    const path = await containedPath(walletDir, `${JOURNAL_DIR}/.scan`)
    names = await readdir(dirname(path))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const journals: SessionJournal[] = []
  for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) throw new Error('Invalid extraction journal filename')
    const text = await readContainedText(walletDir, `${JOURNAL_DIR}/${name}`)
    if (text === null) throw new Error('Extraction journal disappeared')
    const j = parseExtractionJournal(text, name)
    journals.push(j)
  }
  return journals.sort(
    (a, b) =>
      (a.completedAt ?? a.timestamp).localeCompare(b.completedAt ?? b.timestamp) ||
      a.id.localeCompare(b.id),
  )
}

interface ConversationContext {
  walletDir: string
  store: QMDStore
  config: WalletConfig['extraction']
  repository: FactRepository
}

interface ConversationResult {
  succeeded: boolean
  rollingSummary: string
  stats: Partial<ExtractionStats>
  projectId: string
  changedMemories: boolean
}

function emptyStats(): ExtractionStats {
  return {
    conversationsProcessed: 0,
    factsExtracted: 0,
    memoriesCreated: 0,
    memoriesUpdated: 0,
    memoriesInvalidated: 0,
    memoriesNoop: 0,
  }
}

async function prepareAction(
  journal: SessionJournal,
  index: number,
  ctx: ConversationContext,
): Promise<PlannedAction> {
  const decision = await processUpdates([journal.facts[index]], ctx.store, ctx.config, {
    repository: ctx.repository,
    projectId: journal.projectId,
  })
  if (!decision.ok) throw decision.error
  if (decision.value.length !== 1) throw new Error('Expected one fact decision')
  const action = decision.value[0]
  const operationId = operationIdentity(journal, index)
  const planned: PlannedAction = { decision: action, operationId, applied: false }
  if (action.action !== 'NOOP') {
    const memory = factToMemory(
      journal.facts[index],
      journal.id,
      new Date(journal.timestamp),
      journal.projectId,
    )
    memory.id = `mem_${operationId.slice(0, 32)}`
    memory.operationId = operationId
    if (action.action !== 'ADD') memory.supersedes = action.targetId
    planned.replacement = {
      id: memory.id,
      content: withAutomaticFactLineage(buildMemoryContent(memory), journal),
    }
  }
  if (!validJournalAction(planned, journal, index))
    throw new Error('Invalid action plan; input remains retryable')
  return planned
}

async function commitAction(
  planned: PlannedAction,
  journal: SessionJournal,
  index: number,
  repository: FactRepository,
): Promise<void> {
  // Revalidate the complete envelope at the last point before any effect, not
  // merely when deserializing a previous run's journal.
  if (!validJournalAction(planned, journal, index))
    throw new Error('Invalid action plan; input remains retryable')
  const action = planned.decision
  if (action.action === 'NOOP') {
    await repository.validate(action.target, journal.projectId)
    return
  }
  const replacement = planned.replacement
  if (!replacement || replacement.id !== `mem_${planned.operationId.slice(0, 32)}`)
    throw new Error('Missing replacement plan')
  if (action.action === 'ADD') {
    await repository.create(replacement.id, replacement.content)
    return
  }
  if (!action.target || action.targetId !== action.target.id)
    throw new Error('Missing target authorization')
  const current = await repository.read(action.targetId)
  if (current?.metadata.authority === 'owner-confirmed') {
    throw new Error('Owner-confirmed fact requires explicit owner correction')
  }
  await repository.supersede(
    action.target,
    journal.projectId,
    replacement.id,
    replacement.content,
    planned.operationId,
  )
}

/** Resume a frozen plan without re-extraction, including effects whose acknowledgement failed. */
async function applyJournal(
  journal: SessionJournal,
  ctx: ConversationContext,
): Promise<ConversationResult> {
  await withProcessingEffect(ctx.walletDir, () => beginAutomaticLineage(ctx.walletDir, journal))
  const stats = emptyStats()
  stats.factsExtracted = journal.facts.length
  for (let i = 0; i < journal.facts.length; i++) {
    let planned = journal.actions[i]
    if (!planned) {
      planned = await prepareAction(journal, i, ctx)
      journal.actions[i] = planned
      await saveJournal(ctx.walletDir, journal)
    }
    if (planned.operationId !== operationIdentity(journal, i))
      throw new Error('Extraction operation identity mismatch')
    if (!planned.applied) {
      await withProcessingEffect(ctx.walletDir, () =>
        commitAction(planned, journal, i, ctx.repository),
      )
      planned.applied = true
      await saveJournal(ctx.walletDir, journal)
    }
    const countField = {
      ADD: 'memoriesCreated',
      UPDATE: 'memoriesUpdated',
      INVALIDATE: 'memoriesInvalidated',
      NOOP: 'memoriesNoop',
    } as const
    stats[countField[planned.decision.action]]++
  }
  journal.completedAt = new Date().toISOString()
  await saveJournal(ctx.walletDir, journal)
  await withProcessingEffect(ctx.walletDir, () => completeAutomaticLineage(ctx.walletDir, journal))
  return {
    succeeded: true,
    rollingSummary: journal.summaryUpdate,
    stats,
    projectId: journal.projectId,
    changedMemories: stats.memoriesCreated + stats.memoriesUpdated + stats.memoriesInvalidated > 0,
  }
}

/** Extract once, durably freeze the plan, then commit each authorized effect. */
async function processConversation(
  session: SessionFile,
  rollingSummary: string,
  ctx: ConversationContext,
): Promise<ConversationResult | null> {
  const rawContent = session.content ?? (await readFile(session.filePath, 'utf8'))
  const fm = parseConvFrontmatter(rawContent)
  if (!fm?.id || fm.id !== session.id) throw new Error('Invalid source conversation identity')
  if (fm.incognito) return null
  if (!Number.isFinite(new Date(fm.timestamp).getTime()))
    throw new Error('Invalid source conversation timestamp')
  const cleanedContent = cleanSessionContent(rawContent)
  if (!hasSubstantiveContent(cleanedContent)) return null
  const automaticLineage = await freezeAutomaticLineage(ctx.walletDir, session, fm.projectId)
  // Explicit rollout must exist before model work or a new managed journal.
  if (automaticLineage.captureSources.some((source) => source.turns.length > 0))
    await readAutomaticRegistry(ctx.walletDir)
  assertProcessingPrivacy(true)
  const extracted = await extractFacts(
    cleanedContent,
    // A legacy generated profile has no applicability/source manifest. The
    // canonical update step supplies dedup context; do not promote profile prose.
    '',
    rollingSummary,
    ctx.config,
    fm.id,
    fm.timestamp.split('T')[0],
  )
  assertProcessingPrivacy(true)
  if (!extracted.ok) throw extracted.error
  const facts: ScoredFact[] = []
  if (extracted.value.facts.length) {
    const harness = buildExtractionHarness(ctx.config)
    for (const fact of extracted.value.facts) {
      assertProcessingPrivacy(true)
      const salience = await scoreSalience(fact, harness)
      assertProcessingPrivacy(true)
      facts.push({ ...fact, salience })
    }
  }
  assertProcessingPrivacy()
  const journal: SessionJournal = {
    processingPrivacy: processingStamp(),
    automaticLineage,
    version: 1,
    id: fm.id,
    sourceDigest: factVersion(rawContent),
    memberIds: session.memberIds ?? [],
    projectId: fm.projectId,
    timestamp: fm.timestamp,
    facts,
    summaryUpdate: extracted.value.summaryUpdate,
    actions: [],
    completedAt: null,
  }
  // No memory action can occur before this durable extraction checkpoint.
  await saveJournal(ctx.walletDir, journal, true)
  return applyJournal(journal, ctx)
}

function mergeStats(into: ExtractionStats, partial: Partial<ExtractionStats>): void {
  into.factsExtracted += partial.factsExtracted ?? 0
  into.memoriesCreated += partial.memoriesCreated ?? 0
  into.memoriesUpdated += partial.memoriesUpdated ?? 0
  into.memoriesInvalidated += partial.memoriesInvalidated ?? 0
  into.memoriesNoop += partial.memoriesNoop ?? 0
}

/** Delay helper for rate limiting */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Minimum delay between extraction API calls (ms).
 * Anthropic's Haiku rate limit is 50K input tokens/min. Each conversation
 * is ~2-5K tokens after system prompt stripping, so ~10-25 calls/min is safe.
 * 3 seconds between calls = ~20 calls/min = well within limits.
 */
const EXTRACTION_DELAY_MS = 5000

/** Journals own durable session acknowledgements; legacy state is checkpointed per session. */
async function processAllConversations(
  walletDir: string,
  processedIds: Set<string>,
  initialSummary: string,
  ctx: ConversationContext,
): Promise<{
  rollingSummary: string
  stats: ExtractionStats
  failedCount: number
  touchedProjectIds: Set<string>
}> {
  const stats = emptyStats()
  const touchedProjectIds = new Set<string>()
  const summaries = new Map<string, string>([['global', initialSummary]])
  const journals = (await loadJournals(walletDir)).filter((j) =>
    processingStampCurrent(j.processingPrivacy),
  )
  const acknowledge = (id: string, memberIds: string[]) => {
    processedIds.add(id)
    for (const memberId of memberIds) processedIds.add(memberId)
  }
  // Recover durable commits even if trigger.ts or a failed final save lost the shared state view.
  for (const journal of journals.filter((j) => j.completedAt)) {
    // Recovery after final journal commit but before complete fence publication.
    try {
      await withProcessingSources(walletDir, journal.processingPrivacy, () =>
        withProcessingEffect(walletDir, () => completeAutomaticLineage(walletDir, journal)),
      )
      acknowledge(journal.id, journal.memberIds)
      summaries.set(journal.projectId, journal.summaryUpdate)
    } catch (error) {
      if (!isProcessingHeld(error)) throw error
    }
  }
  const checkpoint = async () =>
    saveState(walletDir, {
      processedConversationIds: [...processedIds],
      rollingSummary: summaries.get('global') ?? '',
      rollingSummaries: Object.fromEntries(summaries),
      lastRunAt: new Date().toISOString(),
    })
  const accepted = async (id: string, memberIds: string[], result: ConversationResult | null) => {
    if (result) {
      acknowledge(id, memberIds)
      summaries.set(result.projectId, result.rollingSummary)
      stats.conversationsProcessed++
      mergeStats(stats, result.stats)
      if (result.changedMemories) touchedProjectIds.add(result.projectId)
    } else processedIds.add(id)
    await checkpoint()
  }
  let failedCount = 0
  try {
    // Resume before grouping new captures: incoming hook members must not change
    // a pending synthetic session's identity and orphan its partially applied plan.
    for (const journal of journals.filter((j) => !j.completedAt)) {
      try {
        await withProcessingSources(walletDir, journal.processingPrivacy, async () => {
          const result = await applyJournal(journal, ctx)
          await accepted(journal.id, journal.memberIds, result)
        })
      } catch (error) {
        if (!isProcessingHeld(error)) throw error
      }
    }
    const sessions = await reconstructSessions(walletDir, { processedIds })
    const pending = sessions.filter((s) => !processedIds.has(s.id))
    for (let i = 0; i < pending.length; i++) {
      const session = pending[i]
      // Session metadata determines scope; old shared rolling text is not a
      // license to blend unrelated project histories into the next extraction.
      const content = session.content ?? (await readFile(session.filePath, 'utf8'))
      const projectId = parseConvFrontmatter(content)?.projectId ?? 'global'
      await withProcessingSources(walletDir, session.processingPrivacy, async () => {
        const result = await processConversation(session, summaries.get(projectId) ?? '', ctx)
        await accepted(session.id, session.memberIds ?? [], result)
      })
      if (i < pending.length - 1) await delay(EXTRACTION_DELAY_MS)
    }
  } catch (error) {
    // Earlier session receipts remain durable. Revoked work is held, not promised
    // automatic replay merely because the underlying exception was an I/O error.
    failedCount++
    let held = isProcessingHeld(error)
    try {
      assertProcessingPrivacy()
    } catch {
      held = true
    }
    createLogger('extraction').warn(
      held
        ? 'Automatic processing held; inspect current policy before new work'
        : 'Extraction session incomplete; retry required',
    )
  }
  return { rollingSummary: summaries.get('global') ?? '', stats, failedCount, touchedProjectIds }
}

/**
 * Off-line consolidation sweep (Step 5), gated behind extraction.consolidate
 * (DEFAULT FALSE → dark). Fully non-fatal: a consolidation failure must NEVER
 * abort extraction. The dynamic import avoids a static runner↔consolidate cycle
 * (consolidate imports writeMemoryFile/invalidateMemoryFile from here).
 */
type ConsolidationOutcome = { ok: true; stats?: ConsolidationStats } | { ok: false }

async function maybeConsolidate(
  walletDir: string,
  store: QMDStore,
  config: WalletConfig['extraction'],
): Promise<ConsolidationOutcome> {
  if (!config.consolidate) return { ok: true }
  const logger = createLogger('extraction')
  try {
    // The legacy consolidation API does not retain authority in its candidate
    // snapshots. Until that outer verb is integrated, disable this automatic
    // sweep conservatively rather than let it retire an owner's confirmation.
    const canonical = await new FactRepository(walletDir).list()
    if (canonical.some((fact) => fact.active && fact.metadata.authority === 'owner-confirmed')) {
      logger.warn('Automatic consolidation skipped: protected owner-confirmed facts present')
      return { ok: true }
    }
    const { runConsolidation } = await import('../store/consolidate.js')
    const cr = await runConsolidation(walletDir, store, config)
    if (!cr.ok) {
      logger.warn('Consolidation follow-up incomplete; effects unknown', {
        failureCode: safeFailureCode(cr.error, 'CONSOLIDATION_INCOMPLETE'),
        repair: LEXICAL_REPAIR_GUIDANCE,
      })
      return { ok: false }
    }
    if (!cr.value) return { ok: false }
    return { ok: true, stats: cr.value }
  } catch (error) {
    logger.warn('Consolidation follow-up incomplete; effects unknown', {
      failureCode: safeFailureCode(error, 'CONSOLIDATION_INCOMPLETE'),
      repair: LEXICAL_REPAIR_GUIDANCE,
    })
    return { ok: false }
  }
}

/**
 * Scheduled forget sweep (v0.3.1, audit D6). `runForget` used to be reachable only
 * through `dhakira forget`, so TTLs never fired on their own. It is model-free and
 * laptop-safe (forget.ts header), so it runs at the end of EVERY extraction run —
 * even one that processed nothing — and once at daemon start (src/index.ts).
 * Fully non-fatal; the dynamic import avoids a static runner↔forget cycle
 * (forget imports the frontmatter readers + softForgetMemoryFile from here).
 */
async function maybeForget(walletDir: string, store: QMDStore): Promise<ForgetReceipt> {
  let receipt: ForgetReceipt
  try {
    const { runForget } = await import('../store/forget.js')
    receipt = forgetReceipt(await runForget(walletDir, store))
  } catch (error) {
    receipt = forgetReceipt(undefined, safeFailureCode(error, 'FORGET_SWEEP_INCOMPLETE'))
  }
  if (receipt.incomplete)
    createLogger('extraction').warn('Scheduled forget incomplete (non-fatal)', {
      ...receipt,
      guidance: SWEEP_INSPECTION_GUIDANCE,
      ...(receipt.indexRefreshPending ? { repair: LEXICAL_REPAIR_GUIDANCE } : {}),
    })
  return receipt
}

/** Optional model-free publication; a resolved promise alone is never proof. */
async function maybeRegenerateProjectDocs(
  walletDir: string,
  config: WalletConfig['extraction'],
  projectIds: string[],
): Promise<ProjectDocumentReceipt[]> {
  if (projectIds.length === 0) return []
  try {
    const { regenerateProjectDocs } = await import('../synthesis/regenerate.js')
    const batch = await regenerateProjectDocs(walletDir, config, projectIds)
    if (
      !batch ||
      batch.version !== 1 ||
      batch.consumedInputs !== projectIds.length ||
      batch.nextInputOffset !== null ||
      !Array.isArray(batch.results) ||
      batch.results.length !== projectIds.length ||
      !projectIds.every((projectId, index) =>
        validProjectDocumentReceipt(batch.results[index], projectId),
      )
    )
      throw new Error('Invalid project document receipt')
    return batch.results
  } catch (error) {
    createLogger('extraction').warn('project-doc regeneration failed (non-fatal)', {
      failureCode: safeFailureCode(error, 'PROJECT_DOC_REFRESH_FAILED'),
      projectsRequested: projectIds.length,
    })
    return projectIds.map((id) => projectDocumentReceipt(id, 'failed', error))
  }
}

function assessConsolidation(
  outcome: ConsolidationOutcome,
  priorIndexed: boolean,
  extractionStats: ExtractionStats,
): { complete: boolean; indexed: boolean } {
  if (!outcome.ok) {
    extractionStats.consolidationFailed = true
    return { complete: false, indexed: false } // possible effects, no trustworthy receipt
  }
  if (!outcome.stats) return { complete: true, indexed: priorIndexed }
  const receipt = outcome.stats
  extractionStats.consolidation = receipt
  const indexed =
    receipt.reindexNeeded === true
      ? false
      : receipt.reindexAttempted === true
        ? receipt.reindexed === true
        : priorIndexed
  const noEffects = receipt.sourcesSuperseded === 0 && receipt.replacementsPersisted === 0
  const complete =
    receipt.processingHeld === undefined &&
    (receipt.heldClusters ?? 0) === 0 &&
    receipt.reindexNeeded !== true &&
    receipt.partial === 0 &&
    receipt.failed === 0 &&
    (receipt.reindexAttempted === true
      ? receipt.reindexed === true
      : receipt.reindexAttempted === false && noEffects)
  if (!complete)
    createLogger('extraction').warn('Consolidation follow-up incomplete', {
      partial: receipt.partial,
      failed: receipt.failed,
      reindexAttempted: receipt.reindexAttempted,
      reindexed: receipt.reindexed,
      repair: LEXICAL_REPAIR_GUIDANCE,
    })
  return { complete, indexed }
}

/** Existing index/embed/consolidation/profile work; checkpoint separately from documents. */
async function refreshBaseDerivedViews(
  walletDir: string,
  store: QMDStore,
  config: WalletConfig['extraction'],
  pendingFollowUp: SessionJournal[],
  extractionStats: ExtractionStats,
): Promise<boolean> {
  const logger = createLogger('extraction')
  let indexed = false
  try {
    assertProcessingPrivacy()
    await store.update()
    assertProcessingPrivacy()
    indexed = true
  } catch (err) {
    logger.warn('QMD re-index failed', {
      failureCode: safeFailureCode(err, 'LEXICAL_REFRESH_FAILED'),
      reindexAttempted: true,
      reindexed: false,
      pendingJournals: pendingFollowUp.length,
      repair: LEXICAL_REPAIR_GUIDANCE,
    })
  }

  // Generate vector embeddings for new memories — enables hybrid search
  // (BM25 + semantic similarity + reranking). Runs locally via llama.cpp.
  try {
    logger.info('Generating embeddings for hybrid search...')
    assertProcessingPrivacy()
    await store.embed()
    assertProcessingPrivacy()
    logger.info('Embeddings generated')
  } catch (err) {
    logger.warn('Embedding generation failed (non-fatal; lexical freshness is separate)', {
      failureCode: safeFailureCode(err, 'EMBEDDING_FAILED'),
      embeddingAttempted: true,
    })
  }

  // Off-line consolidation sweep (Step 5), gated + dark by default. Runs
  // BEFORE regenerateProfile so the profile is built from the already-
  // consolidated store. Extracted to a helper to keep runExtraction simple.
  const consolidation = assessConsolidation(
    await maybeConsolidate(walletDir, store, config),
    indexed,
    extractionStats,
  )

  const profile = await regenerateProfile(walletDir, config)

  return consolidation.indexed && consolidation.complete && profile.ok
}

/** Durable fact commits schedule derived follow-up independently of source acknowledgement. */
async function refreshCommittedJournals(
  walletDir: string,
  store: QMDStore,
  config: WalletConfig['extraction'],
  pendingFollowUp: SessionJournal[],
  extractionStats: ExtractionStats,
): Promise<boolean> {
  const basePending = pendingFollowUp.filter((j) => !j.derivedFollowUp?.baseRefreshedAt)
  if (
    basePending.length &&
    (await refreshBaseDerivedViews(walletDir, store, config, basePending, extractionStats))
  ) {
    const baseRefreshedAt = new Date().toISOString()
    for (const journal of basePending) {
      journal.derivedFollowUp = { ...journal.derivedFollowUp, version: 1, baseRefreshedAt }
      // Persist BEFORE any document attempt. A document failure/crash can then
      // resume without repeating embedding, consolidation or profile work.
      await saveJournal(walletDir, journal)
    }
  }

  const groups = new Map<
    string,
    { journals: SessionJournal[]; attempts: number; changed: boolean }
  >()
  for (const journal of pendingFollowUp) {
    const attempts = journal.derivedFollowUp?.projectDocumentAttempts ?? 0
    const group = groups.get(journal.projectId)
    const changed = journal.actions.some((a) => a.decision.action !== 'NOOP')
    if (group) {
      group.journals.push(journal)
      // A new unattempted source in a project also gets a fair first attempt.
      group.attempts = Math.min(attempts, group.attempts)
      group.changed ||= changed
    } else groups.set(journal.projectId, { journals: [journal], attempts, changed })
  }
  // Least-attempted first, independently of wall time: a failed full page cannot starve later
  // projects. Successful groups leave the pending set through their own receipt.
  const selected = [...groups.entries()]
    .sort((a, b) => a[1].attempts - b[1].attempts)
    .slice(0, PROJECT_DOCUMENT_BATCH_SIZE)
  const generationIds = selected.filter(([, group]) => group.changed).map(([id]) => id)
  const generated = await maybeRegenerateProjectDocs(walletDir, config, generationIds)
  const byProject = new Map(generationIds.map((id, index) => [id, generated[index]]))
  const results: ProjectDocumentReceipt[] = selected.map(([id, group]) =>
    group.changed
      ? (byProject.get(id) ?? projectDocumentReceipt(id, 'failed'))
      : unchangedProjectReceipt(id, group.journals),
  )
  // Capture publication accounting before the separate durable receipt writes.
  extractionStats.projectDocs = projectDocumentStats(
    results,
    groups.size - selected.length,
    extractionStats.projectDocs?.legacyUnverifiedJournals,
  )
  for (const [index, [, group]] of selected.entries()) {
    const receipt = results[index]
    const attemptedAt = new Date().toISOString()
    for (const journal of group.journals) {
      journal.derivedFollowUp = {
        ...journal.derivedFollowUp,
        version: 1,
        projectDocumentAttemptedAt: attemptedAt,
        projectDocumentAttempts: Math.min(Number.MAX_SAFE_INTEGER, group.attempts + 1),
        projectDocument: receipt,
      }
      if (journal.derivedFollowUp.baseRefreshedAt && projectDocumentSettled(receipt))
        journal.followUpAt = attemptedAt
      await saveJournal(walletDir, journal)
    }
  }
  if (extractionStats.projectDocs.pending)
    createLogger('extraction').warn('Project document follow-up pending', {
      ...extractionStats.projectDocs,
    })
  return pendingFollowUp.every((j) => !!j.followUpAt)
}

/**
 * Run the full extraction pipeline:
 * 1. Find unprocessed conversations (tracked in .extraction-state.json)
 * 2. Skip conversations with < 3 messages or flagged incognito
 * 3. Extract facts from each conversation via LLM (Phase 1)
 * 4. Decide ADD/UPDATE/INVALIDATE/NOOP for each fact (Phase 2)
 * 5. Write memory files and apply invalidations
 * 6. Regenerate profile.md from HIGH-confidence memories
 * 7. Re-index QMD store, run the forget sweep, and save updated state
 */
async function runExtractionUnlocked(
  walletDir: string,
  store: QMDStore,
  config: WalletConfig['extraction'],
): Promise<Result<ExtractionStats>> {
  const logger = createLogger('extraction')

  const state = await readExtractionState(walletDir)
  const current = state.processingCurrent
  const activeCurrent = current && processingStampCurrent(current.privacy) ? current : undefined
  const processedIds = new Set(
    processingEnrolled()
      ? (activeCurrent?.processedConversationIds ?? [])
      : state.processedConversationIds,
  )

  const ctx: ConversationContext = {
    walletDir,
    store,
    config,
    repository: new FactRepository(walletDir),
  }
  const { rollingSummary, stats, failedCount } = await processAllConversations(
    walletDir,
    processedIds,
    // Pre-journal rollingSummary mixed all projects; do not reuse it as global evidence.
    processingEnrolled()
      ? (activeCurrent?.rollingSummaries.global ?? '')
      : typeof state.rollingSummaries?.global === 'string'
        ? state.rollingSummaries.global
        : '',
    ctx,
  )

  assertProcessingPrivacy()
  if (failedCount > 0) {
    // Do not run other lifecycle writers over an unresolved partial plan.
    await saveState(walletDir, {
      processedConversationIds: [...processedIds],
      rollingSummary,
      lastRunAt: state.lastRunAt,
    })
    return {
      ok: false,
      error: new Error('Extraction incomplete; pending sessions will be retried'),
    }
  }

  const journals = await loadJournals(walletDir)
  const pendingFollowUp = journals.filter(
    (j) => j.completedAt && !j.followUpAt && processingStampCurrent(j.processingPrivacy),
  )
  const legacyUnverified = journals.filter(
    (j) => j.completedAt && j.followUpAt && !j.derivedFollowUp,
  ).length
  // Historical attempt-only journals stay untouched. No automatic migration or
  // retroactive freshness claim is made from their legacy followUpAt field.
  if (legacyUnverified) stats.projectDocs = projectDocumentStats([], 0, legacyUnverified)
  if (processingEnrolled()) {
    stats.derivedRefreshPending = pendingFollowUp.length > 0
    if (pendingFollowUp.length) stats.processingHeld = 'derived-source-proof-unavailable'
  } else if (stats.conversationsProcessed > 0 || pendingFollowUp.length > 0) {
    try {
      if (!(await refreshCommittedJournals(walletDir, store, config, pendingFollowUp, stats)))
        stats.derivedRefreshPending = true
    } catch (error) {
      // Follow-up persistence cannot revoke already committed source receipts.
      stats.derivedRefreshPending = true
      if (stats.projectDocs) stats.projectDocs.checkpointPending = true
      logger.warn(
        'Derived follow-up checkpoint incomplete; committed sources remain acknowledged',
        {
          failureCode: safeFailureCode(error, 'PROJECT_DOC_REFRESH_FAILED'),
        },
      )
    }
  }

  // Canonical session receipts are already durable. A failed optional
  // publication may block the runtime, but must not erase those acknowledgements
  // or start a sweep/checkpoint under revoked authority.
  try {
    assertProcessingPrivacy()
  } catch {
    stats.derivedRefreshPending = true
    stats.processingHeld = 'privacy-unavailable'
    return { ok: true, value: stats }
  }

  // v0.3.1 (D6): the forget sweep runs on every extraction run, processed or not.
  // Keep this receipt separate: repeating extraction/acknowledgements is not
  // memory-index repair, and a later no-op forget cannot prove prior freshness.
  assertProcessingPrivacy()
  if (!processingEnrolled()) stats.forget = await maybeForget(walletDir, store)
  assertProcessingPrivacy()

  // Save state — only successfully processed IDs are in processedIds
  // Failed conversations are NOT included, so they'll be retried next run
  await saveState(walletDir, {
    processedConversationIds: [...processedIds],
    rollingSummary,
    lastRunAt: new Date().toISOString(),
  })

  logger.info('Extraction run complete', { ...stats, failedCount })
  return { ok: true, value: stats }
}

/** Whole extraction ownership includes plans, fact effects, checkpoints and derived follow-up. */
export async function runExtraction(
  walletDir: string,
  store: QMDStore,
  config: WalletConfig['extraction'],
): Promise<Result<ExtractionStats>> {
  if (extractionMode(config) === 'off')
    return { ok: false, error: new Error('Fact extraction is off.') }
  try {
    return await withProcessingActivity(
      walletDir,
      () =>
        withWalletWriteLock(walletDir, async () => {
          assertProcessingPrivacy()
          // Even explicit/manual extraction leaves restart-resumable intent before
          // preparing plans or calling a model. Failure never consumes this request.
          const requested = processingEnrolled()
            ? await readExtractionState(walletDir)
            : await updateExtractionState(walletDir, (state) => ({
                ...state,
                extractionRequested: true,
                processingPrivacy: processingStamp(),
              }))
          const captured = requested.capturedSinceLastTrigger ?? 0
          const result = await runExtractionUnlocked(walletDir, store, config)
          // This is a partial canonical receipt, never permission for another effect.
          if (result.ok && result.value.processingHeld === 'privacy-unavailable') return result
          assertProcessingPrivacy()
          if (result.ok && !processingEnrolled()) {
            await updateExtractionState(walletDir, (state) => ({
              ...state,
              capturedSinceLastTrigger: Math.max(
                0,
                (state.capturedSinceLastTrigger ?? 0) - captured,
              ),
              extractionRequested: result.value.derivedRefreshPending === true,
            }))
          }
          return result
        }),
      getStoreRuntime(store),
    )
  } catch (error) {
    return {
      ok: false,
      error:
        isWalletWriteLockError(error) ||
        isProcessingHeld(error) ||
        error instanceof ExtractionStateError
          ? error
          : new Error('Extraction persistence failed; pending sessions remain retryable'),
    }
  }
}
