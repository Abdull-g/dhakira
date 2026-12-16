// Dhakira — ingest core (the second daemon verb, sibling to src/recall.ts)
//
// A GENERIC trace-ingest path: it takes a raw message array from ANY adapter
// (Claude Code hook, Codex, MCP, file) and runs it through the FULL capture
// hygiene chain — the SAME exported functions the proxy capture path uses:
//
//   classifyConversation → sanitizeTrace → extractTurnPairs → quality gate
//     → redacted frozen plan → exclusive outputs → verified completion → optional index
//
// This is deliberately NOT a thin wrapper over captureConversationOnce. That
// function is built around provider WIRE FORMAT (ingestAnthropicTrace /
// ingestOpenAITrace) and, on a generic {messages} array, would fall to its v1
// path and SKIP classify + sanitize (the archive's bypass trap). Here we hand-
// build a ConversationTrace and run the clean chain explicitly, so hygiene
// ALWAYS runs (and the tests assert it).
//
// The committed conversation archive is REQUIRED: Layer-2 extraction reads the
// conversation files (reconstructSessions), and that is where cleanSessionContent
// — the SUGGESTION-mode poison filter (f1f036a) — runs. Skipping the conversation
// write would silently exclude ingested transcripts from the poison filter.

import { createHash, randomUUID } from 'node:crypto'
import type { QMDStore } from '@tobilu/qmd'

import { classifyConversation } from './capture/classifier.js'
import {
  type CapturePlan,
  type CaptureReceipt,
  commitCapturePlan,
  prepareCapturePlan,
  readCapturePlan,
  readCommittedCapture,
} from './capture/commit.js'
import {
  captureImportDenial,
  checkCaptureImportReservation,
  withCaptureImportRead,
  withCaptureImportReservation,
} from './capture/import-reservation.js'
import type { ContentBlock, ConversationTrace, TraceMessage } from './capture/ingest.js'
import {
  captureWalletRoot,
  normalizeSourceId,
  resolveContainedCapturePath,
  validCaptureDate,
} from './capture/path-safety.js'
import {
  admitCapturePrivacy,
  assertCapturePrivacy,
  type CapturePrivacyContext,
  capturePlanPrivacy,
  captureScope,
  observeCapturePrivacy,
  withCaptureActivity,
} from './capture/privacy.js'
import { planConversationCapture, publishedTurnReferences } from './capture/publication.js'
import { applyQualityGate } from './capture/quality-gate.js'
import { sanitizeTrace } from './capture/sanitizer.js'
import { extractTurnPairs, type TurnPair } from './capture/turns.js'
import type { CapturedConversation } from './capture/types.js'
import type { WalletConfig } from './config/schema.js'
import type { NormalizedMessage } from './proxy/types.js'
import { indexTurnPair } from './retrieval/indexer.js'
import { getStoreRuntime } from './retrieval/store.js'
import { reserveIngest } from './store/capture-recall.js'
import { computeContextFingerprint } from './store/fingerprint.js'
import { readGitIdentity } from './store/git-identity.js'
import type { PrivacySnapshot } from './store/owner-privacy-types.js'
import { canonicalProjectId, resolveProjectId } from './store/project.js'
import {
  assertWalletRuntimeActivity,
  currentWalletRuntime,
  WalletRuntimeError,
} from './store/wallet-runtime.js'
import { createLogger } from './utils/logger.js'
import { estimateMessagesTokens } from './utils/tokens.js'

const log = createLogger('ingest')
// Per-event only: unrelated captures remain concurrent; disk publication is the
// cross-process authority. A failed request always releases its transient gate.
const stableCaptureTails = new Map<string, Promise<void>>()

export interface CaptureIntegration {
  /** Request-lifetime core capability, not a config/callback permission. */
  privacy?: CapturePrivacyContext
  /** Composition root asserts its live admission lease and current policy/tombstones here. */
  authorize?: (plan: CapturePlan) => Promise<void>
  /** Legacy composition hint only; new ingest/record stamps always come from the core. */
  policyRevision?: string | null
  /** Busy native/index lanes leave durable capture acknowledged and follow-up pending. */
  deferIndex?: boolean
  /** Synchronous, owner-tracked scheduling hint; committed ledger is the durable intent. */
  onCommitted?: (receipt: CaptureReceipt) => void
  /** Injectable publication boundary for deterministic crash tests. */
  afterOutput?: (index: number) => Promise<void>
}

export interface IngestDeps {
  store: QMDStore
  config: WalletConfig
  capture?: CaptureIntegration
}

export interface IngestInput {
  /** The conversation to ingest, provider-agnostic. */
  messages: NormalizedMessage[]
  /** Source tool, e.g. "claude-code". Stamped on the conversation + turns. */
  tool: string
  /** Optional model id (used for classifier rules + frontmatter). */
  model?: string
  /** Explicit client project signal — canonicalized via resolveProjectId (symmetric with /api/recall). */
  projectId?: string
  /** Local cwd to resolve a projectId from when none is explicit. Local read, NO network. */
  cwd?: string
  /**
   * The tool's own session id (hook payload `session_id`). Persisted on the
   * archive so Layer-2 can group one-turn hook captures into exact sessions (D1).
   */
  sessionId?: string
  /** Stable native turn ID; retries must reuse it, not generate a new ID. */
  turnId?: string
  /** Optional client event/idempotency key, namespaced by tool + source session. */
  eventId?: string
  /** Capture timestamp (defaults to now). */
  timestamp?: Date
}

/**
 * Frontmatter-safe session id: the hook payload is trusted local input, but the
 * value lands on a YAML line, so anything outside a conservative charset (or
 * over-long) is dropped rather than risk a malformed archive. Returns undefined
 * when absent or unusable — grouping then falls back to the calendar day.
 */
export function normalizeSessionId(raw: string | undefined): string | undefined {
  return normalizeSourceId(raw)
}

export interface IngestResult {
  /** False for rejected metadata or a failed/partial durable capture. */
  ok: boolean
  /** Whether a complete new-format batch was accepted (pending plan bytes may still be retained). */
  captured: boolean
  /** Number of gated turn pairs durable on disk (including an identical replay). */
  turnPairs: number
  /** The projectId used for scoping. */
  projectId: string
  /** No-op, rejection, partial-write or indexing diagnostic when relevant. */
  reason?: string
  /** Archive AND all accepted turn pairs are durable; not an extraction claim. */
  durable?: boolean
  indexed?: boolean
  indexedTurnPairs?: number
  duplicate?: boolean
  /** Canonical engine event ID, not a replacement for the client idempotency key. */
  eventId?: string
  captureState?: 'pending' | 'committed'
  /** Actual verified publication references, never archive-derived guesses. */
  turnRefs?: Array<{ id: string; path: string; sha256: string }>
  firstTimestamp?: string
  followUp?: {
    index: 'pending' | 'complete' | 'not-required'
    extraction: 'pending' | 'not-required'
  }
}

/**
 * projectId precedence mirrors recallOnce: explicit id → cwd sniff (local git
 * read, never network) → 'global'. An adapter sends the SAME signal to both
 * /api/ingest and /api/recall so capture and recall scope to one project.
 *
 * v0.3.1 (audit D12): the explicit id goes through the SAME pure resolver the
 * proxy path uses, so a human tag becomes `explicit:<slug>` on every delivery
 * path (it used to be stored raw here and slugged there — one tag, two scopes),
 * while an already-canonical id (`git:…`, `folder:…`, `explicit:…`, `fp:…`,
 * `global`) passes through untouched.
 */
export async function resolveIngestProjectId(input: {
  projectId?: string
  cwd?: string
}): Promise<string> {
  const explicit = input.projectId?.trim()
  if (explicit !== undefined && explicit.length > 0) {
    return resolveProjectId({ explicitTag: explicit })
  }

  const cwd = input.cwd?.trim()
  if (cwd === undefined || cwd.length === 0) return 'global'

  const git = await readGitIdentity(cwd)
  return resolveProjectId({ cwd, gitRemote: git.gitRemote, gitRoot: git.gitRoot })
}

function hashSystemPrompt(systemPrompt: string): string {
  if (systemPrompt.length === 0) return 'default'
  return createHash('sha256').update(systemPrompt).digest('hex').slice(0, 12)
}

function toTraceMessages(messages: NormalizedMessage[]): TraceMessage[] {
  return messages.map((message) => ({
    role: message.role,
    content: [{ type: 'text', text: message.content }],
  }))
}

function buildTrace(messages: NormalizedMessage[], tool: string, model: string): ConversationTrace {
  const systemPrompt = messages
    .filter((message) => message.role === 'system')
    .map((message) => message.content)
    .join('\n\n')

  return {
    messages: toTraceMessages(messages),
    systemPromptHash: hashSystemPrompt(systemPrompt),
    systemPrompt,
    model,
    maxTokens: 0,
    streamResponse: false,
    rawRequest: { messages },
    rawResponse: null,
    sourceTool: tool,
  }
}

function traceContentToText(content: ContentBlock[]): string {
  return content
    .flatMap((block): string[] => {
      if (block.type === 'text') return [block.text]
      if (block.type === 'thinking') return [block.thinking]
      if (block.type === 'tool_use') return [`[tool_use: ${block.name}]`]
      if (block.type === 'tool_result') return [block.content]
      if (block.type === 'image') return ['[image]']
      return []
    })
    .join('\n')
}

function traceMessagesToNormalized(messages: TraceMessage[]): NormalizedMessage[] {
  return messages.flatMap((message): NormalizedMessage[] =>
    message.role === 'tool'
      ? []
      : [{ role: message.role, content: traceContentToText(message.content) }],
  )
}

function identityHash(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function validMessages(messages: NormalizedMessage[]): boolean {
  return (
    Array.isArray(messages) &&
    messages.every(
      (message) =>
        message &&
        ['system', 'user', 'assistant'].includes(message.role) &&
        typeof message.content === 'string',
    )
  )
}

function validSourceIdentity(input: IngestInput): boolean {
  for (const value of [input.turnId, input.eventId]) {
    if (value !== undefined && normalizeSourceId(value) === undefined) return false
  }
  const stable = input.turnId !== undefined || input.eventId !== undefined
  return (
    !stable || input.sessionId === undefined || normalizeSessionId(input.sessionId) !== undefined
  )
}

function validProjectSignal(projectId: string | undefined): boolean {
  if (projectId === undefined) return true
  if (typeof projectId !== 'string' || projectId.length > 512) return false
  const control = Array.from(projectId).some((char) => {
    const code = char.charCodeAt(0)
    return code < 32 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029
  })
  if (control) return false
  return (
    !/^(?:explicit|git|folder|fp):/.test(projectId.trim()) || canonicalProjectId(projectId) !== null
  )
}

function withinCaptureBounds(messages: NormalizedMessage[]): boolean {
  return (
    messages.length <= 512 &&
    messages.reduce((sum, message) => sum + Buffer.byteLength(message.content, 'utf8'), 0) <=
      1_048_576
  )
}

/** Validate the core boundary too: an SDK call must not bypass adapter checks. */
function inputError(input: IngestInput): string | undefined {
  if (!input || typeof input !== 'object') return 'invalid_input'
  if (typeof input.tool !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(input.tool))
    return 'invalid_tool'
  if (input.model !== undefined && (typeof input.model !== 'string' || input.model.length > 256))
    return 'invalid_model'
  if (!validMessages(input.messages)) return 'invalid_messages'
  if (!withinCaptureBounds(input.messages)) return 'capture_too_large'
  if (!validSourceIdentity(input)) return 'invalid_source_id'
  if (!validProjectSignal(input.projectId)) return 'invalid_project_id'
  if (input.cwd !== undefined && typeof input.cwd !== 'string') return 'invalid_cwd'
  try {
    if (input.timestamp !== undefined) validCaptureDate(input.timestamp)
  } catch {
    return 'invalid_timestamp'
  }
  return undefined
}

export async function ingestTrace(deps: IngestDeps, input: IngestInput): Promise<IngestResult> {
  // Do not even resolve cwd/read .git when the exported core is paused.
  if (deps.config.incognito) {
    return {
      ok: true,
      captured: false,
      turnPairs: 0,
      projectId: 'global',
      durable: false,
      indexed: false,
      indexedTurnPairs: 0,
      reason: 'incognito',
    }
  }
  const invalid = inputError(input)
  if (invalid !== undefined) {
    return {
      ok: false,
      captured: false,
      turnPairs: 0,
      projectId: 'global',
      durable: false,
      indexed: false,
      indexedTurnPairs: 0,
      reason: invalid,
    }
  }
  let reservation: ReturnType<typeof reserveIngest>
  try {
    const accepted: IngestInput = {
      tool: input.tool,
      model: input.model,
      projectId: input.projectId,
      cwd: input.cwd,
      sessionId: input.sessionId,
      turnId: input.turnId,
      eventId: input.eventId,
      timestamp: input.timestamp === undefined ? undefined : new Date(input.timestamp.getTime()),
      messages: input.messages.map((message) => ({ role: message.role, content: message.content })),
    }
    // Freeze identity once, including unkeyed random events, before any reservation.
    const identity = ingestIdentity(accepted)
    const requestDigest = ingestRequestDigest(accepted, identity)
    const runtime = getStoreRuntime(deps.store)
    reservation = reserveIngest(runtime ?? currentWalletRuntime())
    const previous = reservation?.previous
    let queued: PrivacySnapshot | undefined
    return await withCaptureImportReservation(
      deps.config.walletDir,
      { eventId: identity.eventId, requestDigest },
      () =>
        withCaptureActivity(deps.config.walletDir, 'capture:ingest', async () => {
          const observed = await withCaptureImportRead(() =>
            observeCapturePrivacy(deps.config.walletDir),
          )
          if (
            queued &&
            (queued.revision !== observed.revision || observed.paused || deps.config.incognito)
          )
            throw new Error('capture_not_authorized')
          return serializeStableCapture(deps, accepted, observed, identity, requestDigest)
        }),
      runtime,
      previous
        ? async () => {
            queued = await observeCapturePrivacy(deps.config.walletDir)
            if (queued.paused || deps.config.incognito || !(await previous))
              throw new Error('capture_not_authorized')
          }
        : undefined,
    )
  } catch (error) {
    log.error('Ingest failed', { failureCode: 'CAPTURE_FAILED' })
    return {
      ok: false,
      captured: false,
      turnPairs: 0,
      projectId: 'global',
      durable: false,
      indexed: false,
      indexedTurnPairs: 0,
      reason:
        captureImportDenial(error) === 'capture_identity_conflict'
          ? 'capture_identity_conflict'
          : captureImportDenial(error) || error instanceof WalletRuntimeError
            ? 'capture_not_admitted'
            : 'ingest_failed',
    }
  } finally {
    reservation?.release()
  }
}

async function serializeStableCapture(
  deps: IngestDeps,
  input: IngestInput,
  observed: PrivacySnapshot,
  identity: ReturnType<typeof ingestIdentity>,
  requestDigest: string,
): Promise<IngestResult> {
  const sourceId = normalizeSourceId(input.eventId) ?? normalizeSourceId(input.turnId)
  if (sourceId === undefined)
    return ingestWithinActivity(deps, input, observed, identity, requestDigest)
  const key = identityHash([
    deps.config.walletDir,
    input.tool,
    normalizeSessionId(input.sessionId),
    input.eventId === undefined ? 'turn' : 'event',
    sourceId,
  ])
  const previous = stableCaptureTails.get(key)
  let release = (): void => {}
  const tail = new Promise<void>((resolve) => {
    release = resolve
  })
  stableCaptureTails.set(key, tail)
  try {
    await previous
    await checkCaptureImportReservation()
    return await ingestWithinActivity(deps, input, observed, identity, requestDigest)
  } finally {
    release()
    if (stableCaptureTails.get(key) === tail) stableCaptureTails.delete(key)
  }
}

function ingestWithinActivity(
  deps: IngestDeps,
  input: IngestInput,
  observed: PrivacySnapshot,
  identity: ReturnType<typeof ingestIdentity>,
  requestDigest: string,
): Promise<IngestResult> {
  return ingestValidatedTrace(deps, input, observed, identity, requestDigest)
}

function ingestRequestDigest(
  input: IngestInput,
  identity: ReturnType<typeof ingestIdentity>,
): string {
  // Digest raw validated input without retaining it. Timestamp is deliberately not
  // identity: a retry after midnight must still replay the first accepted bytes.
  return identityHash([
    'ingest-request-v1',
    input.tool,
    input.model ?? '',
    identity.sourceSessionId ?? null,
    identity.sourceTurnId ?? null,
    identity.sourceEventId ?? null,
    input.projectId ?? null,
    input.cwd ?? null,
    input.messages,
  ])
}

async function ingestValidatedTrace(
  deps: IngestDeps,
  input: IngestInput,
  snapshot: PrivacySnapshot,
  identity: ReturnType<typeof ingestIdentity>,
  requestDigest: string,
): Promise<IngestResult> {
  const walletDir = deps.config.walletDir
  const empty: IngestResult = {
    ok: true,
    captured: false,
    turnPairs: 0,
    projectId: 'global',
    durable: false,
    indexed: false,
    indexedTurnPairs: 0,
  }
  if (input.messages.length === 0) return { ...empty, reason: 'empty_messages' }
  // Raw core state before any cwd/git lookup; a stale loaded config cannot grant capture.
  const existing = await withCaptureImportRead(() => readCapturePlan(walletDir, identity.eventId))
  if (!existing.ok)
    return { ...empty, ok: false, eventId: identity.eventId, reason: 'capture_ledger_corrupt' }
  if (existing.value && existing.value.requestDigest !== requestDigest)
    return { ...empty, ok: false, eventId: identity.eventId, reason: 'capture_identity_conflict' }

  let plan = existing.value
  if (plan) {
    const completed = await withCaptureImportRead(() =>
      readCommittedCapture(walletDir, identity.eventId),
    )
    if (!completed.ok) return { ...empty, ok: false, reason: 'capture_ledger_corrupt' }
    if (completed.value && snapshot.status === 'enrolled')
      return acknowledgeCommittedCapture(deps, completed.value, undefined, true)
  }
  if (snapshot.paused) return { ...empty, reason: 'incognito' }
  let privacy: CapturePrivacyContext | undefined
  if (plan === null) {
    const projectId = await withCaptureImportRead(() => resolveIngestProjectId(input))
    empty.projectId = projectId
    privacy =
      deps.capture?.privacy ??
      (await admitCapturePrivacy(
        walletDir,
        captureScope({ projectId, tool: input.tool, sourceSessionId: identity.sourceSessionId }),
        { snapshot },
      ))
    assertCapturePrivacy(privacy)
    await checkCaptureImportReservation()
    const trace = buildTrace(input.messages, input.tool, input.model ?? '')
    const classification = classifyConversation(trace)
    if (!classification.keep)
      return { ...empty, reason: 'classified_skip:' + classification.category }
    const sanitized = sanitizeTrace(trace).trace
    const conversation = buildIngestConversation(input, sanitized, projectId, identity)
    const pairs = buildIngestPairs(conversation, sanitized, conversation.timestamp)
    plan = planConversationCapture(walletDir, conversation, pairs, {
      requestDigest,
      policyRevision: privacy.revision,
    })
  }
  privacy = await capturePlanPrivacy(walletDir, plan, privacy ?? deps.capture?.privacy)
  const authorize = async (frozen: CapturePlan): Promise<void> => {
    await assertWalletRuntimeActivity(walletDir)
    if (deps.config.incognito) throw new Error('capture_not_authorized')
    await deps.capture?.authorize?.(frozen)
    await assertWalletRuntimeActivity(walletDir)
    if (deps.config.incognito) throw new Error('capture_not_authorized')
  }
  const options = { privacy, authorize, afterOutput: deps.capture?.afterOutput }
  const prepared = await prepareCapturePlan(walletDir, plan, options)
  if (!prepared.ok)
    return {
      ...empty,
      ok: false,
      projectId: plan.projectId,
      eventId: plan.eventId,
      reason:
        prepared.error.message === 'capture_identity_conflict'
          ? 'capture_identity_conflict'
          : 'capture_not_authorized_or_prepare_failed',
    }
  const committed = await commitCapturePlan(walletDir, prepared.value.plan, options)
  if (!committed.ok)
    return {
      ...empty,
      ok: false,
      projectId: plan.projectId,
      eventId: plan.eventId,
      captureState: 'pending',
      reason: 'capture_incomplete',
    }
  return acknowledgeCommittedCapture(deps, committed.value, privacy)
}

async function acknowledgeCommittedCapture(
  deps: IngestDeps,
  receipt: CaptureReceipt,
  privacy?: CapturePrivacyContext,
  held = false,
): Promise<IngestResult> {
  await checkCaptureImportReservation()
  const turnRefs = publishedTurnReferences(receipt)
  const indexed =
    held || deps.capture?.deferIndex
      ? 0
      : await indexIngestReceipt(receipt, deps.store, deps.config.walletDir, privacy)
  await checkCaptureImportReservation()
  if (!held && privacy) {
    try {
      assertCapturePrivacy(privacy)
      notifyCommittedCapture(deps, receipt)
    } catch {
      /* held, no replay */
    }
  }
  return {
    ok: true,
    captured: true,
    durable: true,
    captureState: 'committed',
    turnPairs: turnRefs.length,
    projectId: receipt.plan.projectId,
    eventId: receipt.eventId,
    indexed: turnRefs.length > 0 && indexed === turnRefs.length,
    indexedTurnPairs: indexed,
    duplicate: receipt.duplicate,
    turnRefs,
    firstTimestamp: receipt.plan.timestamp,
    followUp: {
      index: !turnRefs.length
        ? 'not-required'
        : indexed === turnRefs.length
          ? 'complete'
          : 'pending',
      extraction: receipt.plan.intent.extract ? 'pending' : 'not-required',
    },
    reason: held
      ? 'privacy_followup_held'
      : captureReceiptReason(turnRefs.length, indexed, deps.capture?.deferIndex === true),
  }
}

function notifyCommittedCapture(deps: IngestDeps, receipt: CaptureReceipt): void {
  if (receipt.duplicate || !deps.capture?.onCommitted) return
  try {
    deps.capture.onCommitted(receipt)
  } catch {
    /* Durable discovery retries the hint. */
  }
  // A bare SDK/standalone caller must not launch unregistered model work. The
  // ledger keeps follow-up pending until an explicit runtime-owned controller
  // is supplied, or the next daemon startup discovers this committed capture.
}

function captureReceiptReason(
  total: number,
  indexed: number,
  deferred: boolean,
): string | undefined {
  if (total === 0) return 'no_turn_pairs'
  if (indexed === total) return undefined
  return deferred ? 'index_pending' : 'index_registration_failed'
}

function ingestIdentity(input: IngestInput): {
  id: string
  eventId: string
  sourceSessionId?: string
  sourceTurnId?: string
  sourceEventId?: string
} {
  const sourceSessionId = normalizeSessionId(input.sessionId)
  const sourceTurnId = normalizeSourceId(input.turnId)
  const sourceEventId = normalizeSourceId(input.eventId)
  const eventHash = identityHash([
    'capture-v1',
    input.tool,
    sourceSessionId ?? null,
    sourceEventId !== undefined ? 'event' : sourceTurnId !== undefined ? 'turn' : 'capture',
    sourceEventId ?? sourceTurnId ?? randomUUID(),
  ])
  return {
    id: 'conv_' + eventHash,
    eventId: 'event_' + eventHash,
    sourceSessionId,
    sourceTurnId,
    sourceEventId,
  }
}

function buildIngestConversation(
  input: IngestInput,
  sanitized: ConversationTrace,
  projectId: string,
  identity: ReturnType<typeof ingestIdentity>,
): CapturedConversation {
  const { sourceSessionId } = identity
  const conversationMessages = traceMessagesToNormalized(sanitized.messages)
  return {
    tool: input.tool,
    provider: 'hook',
    model: input.model ?? '',
    messages: conversationMessages,
    timestamp: input.timestamp ?? new Date(),
    tokenEstimate: estimateMessagesTokens(conversationMessages),
    incognito: false,
    projectId,
    sessionId: sourceSessionId,
    ...identity,
  }
}

function buildIngestPairs(
  conversation: CapturedConversation,
  sanitized: ConversationTrace,
  timestamp: Date,
): TurnPair[] {
  const { eventId, sourceSessionId, sourceEventId, sourceTurnId } = conversation
  const sessionId =
    sourceSessionId === undefined
      ? conversation.id
      : `sess_${identityHash(['session-v1', conversation.tool, sourceSessionId])}`
  const pairs = extractTurnPairs(
    sanitized.messages,
    conversation.tool,
    sessionId,
    timestamp,
    computeContextFingerprint(sanitized.systemPrompt),
    conversation.projectId,
  ).map((pair) => ({
    ...pair,
    eventId,
    sourceSessionId,
    sourceEventId,
    sourceTurnId,
    id: `turn_${identityHash([eventId, pair.turnIndex])}`,
  }))
  return applyQualityGate(pairs)
}

async function indexIngestReceipt(
  receipt: CaptureReceipt,
  store: QMDStore,
  walletDir: string,
  privacy?: CapturePrivacyContext,
): Promise<number> {
  let indexed = 0
  for (const output of receipt.plan.outputs) {
    if (output.kind !== 'turn') continue
    await checkCaptureImportReservation()
    try {
      await indexTurnPair(
        store,
        resolveContainedCapturePath(walletDir, output.path),
        output.content,
        captureWalletRoot(walletDir),
        { privacy },
      )
      indexed++
    } catch {
      log.error('Ingest index registration pending', { failureCode: 'CAPTURE_INDEX_PENDING' })
    }
    await checkCaptureImportReservation()
  }
  return indexed
}
