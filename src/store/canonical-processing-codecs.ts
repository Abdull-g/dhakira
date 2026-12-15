// Exact processing data rules; parsed history is not runtime authority.
import { stringify } from 'yaml'
import type { SessionCaptureSource } from '../extraction/session-reconstructor.js'
import { factVersion, parseCanonicalFact } from './canonical-record-codecs.js'

export const AUTOMATIC_LINEAGE_LIMITS = {
  captures: 32,
  sources: 128,
  facts: 32,
  enrolledSources: 1024,
  recordBytes: 1024 * 1024,
  readBytes: 8 * 1024 * 1024,
  readRecords: 256,
  ancestryDepth: 8,
} as const

export interface AutomaticLineage {
  schemaVersion: 1
  precision: 'batch-input'
  provenanceStatus: 'committed' | 'mixed' | 'legacy'
  captureSources: SessionCaptureSource[]
}

export interface AutomaticFactLineage extends AutomaticLineage {
  batchId: string
  batchDigest: string
}

export interface AutomaticSource {
  id: string
  path: string
  sha256: string
  eventId: string
  planHash: string
  archiveId: string
}

export interface LineageJournal {
  version: 1
  id: string
  sourceDigest: string
  projectId: string
  facts: unknown[]
  automaticLineage?: AutomaticLineage
  actions: Array<{
    operationId: string
    applied: boolean
    decision: { action: string }
    replacement?: { id: string; content: string }
  }>
  completedAt: string | null
}

export interface AutomaticDependency {
  id: string
  revision: string
  operationId: string
}

export interface AutomaticFence {
  schemaVersion: 1
  source: AutomaticSource
  projectId: string
  batchId: string
  batchDigest: string
  status: 'pending' | 'complete'
  seal?: string
  dependencies?: AutomaticDependency[]
  noop?: boolean
}

export class AutomaticLineageError extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'AutomaticLineageError'
  }
}

export function lineageFail(code: string): never {
  throw new AutomaticLineageError(code)
}

export function lineageObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    lineageFail('automatic_lineage_invalid')
  return value as Record<string, unknown>
}

export function lineageId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)
}

export function lineageHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function turnRef(value: unknown): { id: string; path: string; sha256: string } {
  const v = lineageObject(value)
  if (
    !lineageId(v.id) ||
    !lineageHash(v.sha256) ||
    typeof v.path !== 'string' ||
    !/^turns\/[A-Za-z0-9_./-]+\.md$/.test(v.path) ||
    v.path.length > 512 ||
    v.path.split('/').some((part) => !part || part === '.' || part === '..')
  )
    lineageFail('automatic_lineage_invalid')
  return { id: v.id, path: v.path, sha256: v.sha256 }
}

function captureSource(value: unknown): SessionCaptureSource {
  const v = lineageObject(value)
  if (
    typeof v.eventId !== 'string' ||
    !/^event_(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(v.eventId) ||
    !lineageHash(v.planHash) ||
    !lineageId(v.archiveId) ||
    !Array.isArray(v.turns) ||
    v.turns.length > AUTOMATIC_LINEAGE_LIMITS.sources
  )
    lineageFail('automatic_lineage_invalid')
  return {
    eventId: v.eventId,
    planHash: v.planHash,
    archiveId: v.archiveId,
    turns: v.turns.map(turnRef),
  }
}

export function parseAutomaticLineage(value: unknown): AutomaticLineage {
  const v = lineageObject(value)
  if (
    v.schemaVersion !== 1 ||
    v.precision !== 'batch-input' ||
    !['committed', 'mixed', 'legacy'].includes(String(v.provenanceStatus)) ||
    !Array.isArray(v.captureSources) ||
    v.captureSources.length > AUTOMATIC_LINEAGE_LIMITS.captures
  )
    lineageFail('automatic_lineage_invalid')
  const sources = v.captureSources.map(captureSource)
  const turns = sources.flatMap((source) => source.turns)
  if (
    turns.length > AUTOMATIC_LINEAGE_LIMITS.sources ||
    new Set(turns.map((turn) => turn.id)).size !== turns.length ||
    new Set(turns.map((turn) => turn.path)).size !== turns.length ||
    new Set(sources.map((source) => source.eventId)).size !== sources.length ||
    new Set(sources.map((source) => source.archiveId)).size !== sources.length ||
    (v.provenanceStatus === 'legacy' ? sources.length !== 0 : sources.length === 0)
  )
    lineageFail('automatic_lineage_capacity_or_ambiguous')
  return {
    schemaVersion: 1,
    precision: 'batch-input',
    provenanceStatus: v.provenanceStatus as AutomaticLineage['provenanceStatus'],
    captureSources: sources,
  }
}

export function automaticSources(lineage: AutomaticLineage): AutomaticSource[] {
  return lineage.captureSources.flatMap(({ eventId, planHash, archiveId, turns }) =>
    turns.map((turn) => ({ ...turn, eventId, planHash, archiveId })),
  )
}

export function automaticFactLineage(journal: LineageJournal): AutomaticFactLineage | undefined {
  if (!journal.automaticLineage) return undefined // no invented migration of old journals
  if (!lineageId(journal.id) || !lineageHash(journal.sourceDigest))
    lineageFail('automatic_lineage_invalid')
  return {
    ...parseAutomaticLineage(journal.automaticLineage),
    batchId: journal.id,
    batchDigest: journal.sourceDigest,
  }
}

export function parseAutomaticFactLineage(value: unknown): AutomaticFactLineage {
  const v = lineageObject(value)
  if (!lineageId(v.batchId) || !lineageHash(v.batchDigest)) lineageFail('automatic_lineage_invalid')
  return { ...parseAutomaticLineage(value), batchId: v.batchId, batchDigest: v.batchDigest }
}

export function withAutomaticFactLineage(content: string, journal: LineageJournal): string {
  const lineage = automaticFactLineage(journal)
  return lineage
    ? content.replace(
        /^---\n/,
        `---\n${stringify({ automaticLineage: lineage }, { lineWidth: 0 })}`,
      )
    : content
}

export function matchesAutomaticFactLineage(metadata: unknown, journal: LineageJournal): boolean {
  if (!journal.automaticLineage) return metadata === undefined
  try {
    return (
      JSON.stringify(parseAutomaticFactLineage(metadata)) ===
      JSON.stringify(automaticFactLineage(journal))
    )
  } catch {
    return false
  }
}

export function automaticFencePath(id: string): string {
  if (!lineageId(id)) lineageFail('automatic_lineage_invalid')
  return `.automatic-lineage/sources/${factVersion(id)}.json`
}

export function automaticJournalPath(id: string): string {
  if (!lineageId(id)) lineageFail('automatic_lineage_invalid')
  return `.extraction-journal/${factVersion(id)}.json`
}

export function parseAutomaticFence(raw: string): AutomaticFence {
  const v = lineageObject(JSON.parse(raw))
  const source = lineageObject(v.source)
  const normalized = captureSource({ ...source, turns: [source] })
  if (
    v.schemaVersion !== 1 ||
    !lineageId(v.batchId) ||
    !lineageHash(v.batchDigest) ||
    typeof v.projectId !== 'string' ||
    !v.projectId.trim() ||
    /[\r\n]/.test(v.projectId) ||
    !['pending', 'complete'].includes(String(v.status))
  )
    lineageFail('automatic_lineage_invalid')
  const fence: AutomaticFence = {
    schemaVersion: 1,
    source: {
      ...normalized.turns[0],
      eventId: normalized.eventId,
      planHash: normalized.planHash,
      archiveId: normalized.archiveId,
    },
    projectId: v.projectId,
    batchId: v.batchId,
    batchDigest: v.batchDigest,
    status: v.status as AutomaticFence['status'],
  }
  if (fence.status === 'complete') {
    if (
      !lineageHash(v.seal) ||
      typeof v.noop !== 'boolean' ||
      !Array.isArray(v.dependencies) ||
      v.dependencies.length > AUTOMATIC_LINEAGE_LIMITS.facts
    )
      lineageFail('automatic_lineage_invalid')
    fence.seal = v.seal
    fence.noop = v.noop
    fence.dependencies = v.dependencies.map((item) => {
      const d = lineageObject(item)
      if (!lineageId(d.id) || !lineageHash(d.revision) || !lineageHash(d.operationId))
        lineageFail('automatic_lineage_invalid')
      return { id: d.id, revision: d.revision, operationId: d.operationId }
    })
  }
  return fence
}

export function pendingAutomaticFence(
  journal: LineageJournal,
  source: AutomaticSource,
): AutomaticFence {
  return {
    schemaVersion: 1,
    source,
    projectId: journal.projectId,
    batchId: journal.id,
    batchDigest: journal.sourceDigest,
    status: 'pending',
  }
}

export function sameAutomaticFenceIdentity(a: AutomaticFence, b: AutomaticFence): boolean {
  return (
    JSON.stringify({
      ...a,
      status: 'pending',
      seal: undefined,
      dependencies: undefined,
      noop: undefined,
    }) ===
    JSON.stringify({
      ...b,
      status: 'pending',
      seal: undefined,
      dependencies: undefined,
      noop: undefined,
    })
  )
}

export function boundLineageJournal(journal: LineageJournal): void {
  if (
    journal.version !== 1 ||
    !Array.isArray(journal.facts) ||
    journal.facts.length > AUTOMATIC_LINEAGE_LIMITS.facts ||
    !Array.isArray(journal.actions) ||
    journal.actions.length > journal.facts.length ||
    Buffer.byteLength(JSON.stringify(journal, null, 2)) > AUTOMATIC_LINEAGE_LIMITS.recordBytes
  )
    lineageFail('automatic_lineage_capacity')
}

function completedDependency(journal: LineageJournal, index: number): AutomaticDependency | null {
  const action = journal.actions[index]
  if (
    action.applied !== true ||
    action.operationId !== factVersion(`${journal.id}:${journal.sourceDigest}:${index}`)
  )
    lineageFail('automatic_lineage_pending')
  if (action.decision?.action === 'NOOP') {
    if (action.replacement !== undefined) lineageFail('automatic_lineage_invalid')
    return null
  }
  const replacement = action.replacement
  if (
    !['ADD', 'UPDATE', 'INVALIDATE'].includes(action.decision?.action) ||
    !replacement ||
    replacement.id !== `mem_${action.operationId.slice(0, 32)}`
  )
    lineageFail('automatic_lineage_invalid')
  const fact = parseCanonicalFact(replacement.id, replacement.content)
  if (
    fact.projectId !== journal.projectId ||
    fact.metadata.operationId !== action.operationId ||
    fact.metadata.authority === 'owner-confirmed' ||
    !matchesAutomaticFactLineage(fact.metadata.automaticLineage, journal)
  )
    lineageFail('automatic_lineage_invalid')
  return { id: fact.id, revision: fact.version, operationId: action.operationId }
}

export function completedLineage(journal: LineageJournal): {
  seal: string
  dependencies: AutomaticDependency[]
  noop: boolean
} {
  boundLineageJournal(journal)
  if (
    !journal.automaticLineage ||
    typeof journal.completedAt !== 'string' ||
    !journal.completedAt ||
    !Number.isFinite(Date.parse(journal.completedAt)) ||
    journal.actions.length !== journal.facts.length
  )
    lineageFail('automatic_lineage_pending')
  const dependencies: AutomaticDependency[] = []
  let noop = false
  for (let i = 0; i < journal.actions.length; i++) {
    const dependency = completedDependency(journal, i)
    if (dependency) dependencies.push(dependency)
    else noop = true
  }
  const seal = automaticLineageSeal({
    batchId: journal.id,
    batchDigest: journal.sourceDigest,
    projectId: journal.projectId,
    lineage: parseAutomaticLineage(journal.automaticLineage),
    factCount: journal.facts.length,
    dependencies,
    noop,
  })
  return { seal, dependencies, noop }
}

export interface Enrollment {
  fence: AutomaticFence
  /** Exact published complete fence bytes; null means pending. */
  fenceHash: string | null
}

export interface AutomaticRegistry {
  schemaVersion: 1
  legacyCoverage: 'unknown'
  entries: Record<string, Enrollment>
}

export function registryText(registry: AutomaticRegistry): string {
  const raw = JSON.stringify(registry)
  if (
    Object.keys(registry.entries).length > AUTOMATIC_LINEAGE_LIMITS.enrolledSources ||
    Buffer.byteLength(raw) > AUTOMATIC_LINEAGE_LIMITS.recordBytes
  )
    lineageFail('automatic_lineage_capacity')
  return raw
}

export function parseAutomaticRegistryText(raw: string): AutomaticRegistry {
  const value = lineageObject(JSON.parse(raw))
  const entries = lineageObject(value.entries)
  if (
    value.schemaVersion !== 1 ||
    value.legacyCoverage !== 'unknown' ||
    Object.keys(entries).length > AUTOMATIC_LINEAGE_LIMITS.enrolledSources
  )
    lineageFail('automatic_lineage_invalid')
  const result: AutomaticRegistry = { schemaVersion: 1, legacyCoverage: 'unknown', entries: {} }
  for (const [id, item] of Object.entries(entries)) {
    const v = lineageObject(item)
    const fence = parseAutomaticFence(JSON.stringify(v.fence))
    if (
      id !== fence.source.id ||
      fence.status !== 'pending' ||
      (v.fenceHash !== null && !lineageHash(v.fenceHash))
    )
      lineageFail('automatic_lineage_invalid')
    result.entries[id] = { fence, fenceHash: v.fenceHash as string | null }
  }
  return result
}

export interface ProcessingSourceStamp {
  eventId: string
  planHash: string
  archiveId: string
  projectId: string
  tool: string
  nativeSessionId: string | null
}

export interface ProcessingStamp {
  version: 1
  revision: string
  sources: ProcessingSourceStamp[]
}

export function validProcessingStamp(value: unknown): value is ProcessingStamp {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const s = value as ProcessingStamp
  if (
    Object.keys(s).some((k) => !['version', 'revision', 'sources'].includes(k)) ||
    s.version !== 1 ||
    typeof s.revision !== 'string' ||
    !/^prv_[a-f0-9]{64}$/.test(s.revision) ||
    !Array.isArray(s.sources) ||
    s.sources.length > 32
  )
    return false
  const ids = new Set<string>()
  return s.sources.every((p) => {
    if (
      !p ||
      typeof p !== 'object' ||
      Array.isArray(p) ||
      typeof p.eventId !== 'string' ||
      typeof p.planHash !== 'string' ||
      Object.keys(p).some(
        (k) =>
          !['eventId', 'planHash', 'archiveId', 'projectId', 'tool', 'nativeSessionId'].includes(k),
      ) ||
      !/^event_(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(p.eventId) ||
      !/^[a-f0-9]{64}$/.test(p.planHash) ||
      typeof p.archiveId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(p.archiveId) ||
      typeof p.projectId !== 'string' ||
      p.projectId.length > 512 ||
      !p.projectId ||
      [...p.projectId].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ||
      typeof p.tool !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(p.tool) ||
      (p.nativeSessionId !== null &&
        (typeof p.nativeSessionId !== 'string' ||
          !/^[A-Za-z0-9._:-]{1,128}$/.test(p.nativeSessionId))) ||
      ids.has(p.eventId)
    )
      return false
    ids.add(p.eventId)
    return true
  })
}

export interface ExtractionState {
  processingPrivacy?: ProcessingStamp
  /** Current-generation work is separate; old counters/summaries remain inspectable. */
  processingCurrent?: {
    privacy: ProcessingStamp
    processedConversationIds: string[]
    rollingSummaries: Record<string, string>
    lastRunAt: string | null
  }
  processedConversationIds: string[]
  rollingSummary: string
  rollingSummaries?: Record<string, string>
  lastRunAt: string | null
  /** Owned by trigger.ts (D14) — preserved here so a save never resets it. */
  capturedSinceLastTrigger?: number
  /** Durable trigger intent; cleared only after successful extraction. */
  extractionRequested?: boolean
}

const EMPTY_STATE: ExtractionState = {
  processedConversationIds: [],
  rollingSummary: '',
  lastRunAt: null,
}

export class ExtractionStateError extends Error {
  readonly code = 'EXTRACTION_STATE_CORRUPT'
  constructor() {
    super('Extraction state is corrupt; repair required without resetting progress')
  }
}

function validStringMap(value: unknown): value is Record<string, string> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value).every((entry) => typeof entry === 'string')
  )
}

function validLastRunAt(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && Number.isFinite(new Date(value).getTime()))
}

export function validateState(value: unknown): ExtractionState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ExtractionStateError()
  const state = value as Partial<ExtractionState>
  const ids = state.processedConversationIds === undefined ? [] : state.processedConversationIds
  const summary = state.rollingSummary === undefined ? '' : state.rollingSummary
  const lastRunAt = state.lastRunAt === undefined ? null : state.lastRunAt
  const count = state.capturedSinceLastTrigger === undefined ? 0 : state.capturedSinceLastTrigger
  if (
    !Array.isArray(ids) ||
    ids.some((id) => typeof id !== 'string') ||
    typeof summary !== 'string'
  )
    throw new ExtractionStateError()
  if (!validLastRunAt(lastRunAt)) throw new ExtractionStateError()
  if (state.rollingSummaries !== undefined && !validStringMap(state.rollingSummaries))
    throw new ExtractionStateError()
  if (
    !Number.isSafeInteger(count) ||
    count < 0 ||
    (state.extractionRequested !== undefined && typeof state.extractionRequested !== 'boolean')
  )
    throw new ExtractionStateError()
  if (state.processingPrivacy !== undefined && !validProcessingStamp(state.processingPrivacy))
    throw new ExtractionStateError()
  const current = state.processingCurrent
  if (
    current !== undefined &&
    (!current ||
      !validProcessingStamp(current.privacy) ||
      !Array.isArray(current.processedConversationIds) ||
      current.processedConversationIds.some((id) => typeof id !== 'string') ||
      !validStringMap(current.rollingSummaries) ||
      !validLastRunAt(current.lastRunAt))
  )
    throw new ExtractionStateError()
  return {
    ...state,
    processedConversationIds: ids,
    rollingSummary: summary,
    lastRunAt,
    capturedSinceLastTrigger: count,
    extractionRequested: state.extractionRequested ?? false,
  }
}

export function parseExtractionStateText(raw: string | null): ExtractionState {
  if (raw === null) return validateState(EMPTY_STATE)
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new ExtractionStateError()
  }
  return validateState(value)
}

export function automaticLineageSeal(input: {
  batchId: string
  batchDigest: string
  projectId: string
  lineage: AutomaticLineage
  factCount: number
  dependencies: AutomaticDependency[]
  noop: boolean
}): string {
  return factVersion(
    JSON.stringify({
      batchId: input.batchId,
      batchDigest: input.batchDigest,
      projectId: input.projectId,
      lineage: input.lineage,
      factCount: input.factCount,
      dependencies: input.dependencies,
      noop: input.noop,
    }),
  )
}
