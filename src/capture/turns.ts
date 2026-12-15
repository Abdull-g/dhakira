// Parse captured conversations into individual turn pairs and write them to disk

import type { NormalizedMessage, Result } from '../proxy/types.js'
import { generateId } from '../utils/ids.js'
import { createLogger } from '../utils/logger.js'
import { collapseForStorage } from './code-collapse.js'
import { identityFrontmatter, metadataInteger, metadataScalar } from './formatter.js'
import type { ContentBlock, TraceMessage, TraceRole } from './ingest.js'
import {
  canonicalCaptureId,
  idPathSlug,
  publishCapture,
  resolveContainedCapturePath,
  validCaptureDate,
} from './path-safety.js'
import { withLegacyCapturePublication } from './privacy.js'
import { redactSecrets } from './secrets.js'
import type { CaptureIdentity } from './types.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TurnPair extends CaptureIdentity {
  /** Unique ID for this turn pair */
  id: string
  /** The user's message */
  userContent: string
  /** The assistant's response */
  assistantContent: string
  /** ISO timestamp of when this exchange happened */
  timestamp: string
  /** Which tool generated this (e.g., "claude-code") */
  tool: string
  /** Session ID — groups turn pairs from the same conversation */
  sessionId: string
  /** Turn index within the session (0-based) */
  turnIndex: number
  /** SHA-256 fingerprint of the tool's system prompt (first 12 hex chars).
   *  "default" when no system prompt was present. Used to boost same-project turns. */
  contextFingerprint: string
  /** Stable, project-scoped identity resolved from git/cwd/header signals (Step 7).
   *  "global" when no project signal was present. Promotes the dumb fingerprint
   *  into a real, cross-tool/cross-machine scope. */
  projectId: string
  /** True when the turn was explicitly recorded by the user. */
  userRecorded?: boolean
  /** Non-searchable capture metadata for tool-aware extraction. */
  metadata?: {
    toolsUsed: string[]
  }
}

type ExtractionState = 'awaiting_user' | 'awaiting_assistant' | 'awaiting_tool_result'

interface ExtractionContext {
  pairs: TurnPair[]
  turnIndex: number
  state: ExtractionState
  pendingUser: string
  assistantParts: string[]
  toolsUsed: Set<string>
  tool: string
  sessionId: string
  timestamp: Date
  contextFingerprint: string
  projectId: string
}

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

/**
 * Extract turn pairs from a list of normalized messages.
 *
 * Walks the conversation with a small state machine so assistant tool-use
 * roundtrips are stitched into one searchable user → assistant pair.
 */
export function extractTurnPairs(
  messages: Array<NormalizedMessage | TraceMessage>,
  tool: string,
  sessionId: string,
  timestamp: Date,
  contextFingerprint = 'default',
  projectId = 'global',
): TurnPair[] {
  const context: ExtractionContext = {
    pairs: [],
    turnIndex: 0,
    state: 'awaiting_user',
    pendingUser: '',
    assistantParts: [],
    toolsUsed: new Set<string>(),
    tool,
    sessionId,
    timestamp,
    contextFingerprint,
    projectId,
  }

  for (const message of messages) {
    advanceExtraction(context, message)
  }

  return context.pairs
}

function advanceExtraction(
  context: ExtractionContext,
  message: NormalizedMessage | TraceMessage,
): void {
  const role = getRole(message)
  if (role === 'system') return

  if (context.state === 'awaiting_user') {
    beginUserIfPresent(context, message)
    return
  }

  if (context.state === 'awaiting_assistant') {
    handleAwaitingAssistant(context, message)
    return
  }

  handleAwaitingToolResult(context, message)
}

function beginUserIfPresent(
  context: ExtractionContext,
  message: NormalizedMessage | TraceMessage,
): void {
  if (getRole(message) === 'user' && !isToolResultMessage(message)) {
    resetForUser(context, getText(message))
  }
}

function handleAwaitingAssistant(
  context: ExtractionContext,
  message: NormalizedMessage | TraceMessage,
): void {
  if (getRole(message) === 'user' && !isToolResultMessage(message)) {
    resetForUser(context, getText(message))
    return
  }

  if (getRole(message) !== 'assistant') return
  appendAssistant(message, context.assistantParts, context.toolsUsed)
  if (hasToolUse(message)) {
    context.state = 'awaiting_tool_result'
    return
  }
  emitPair(context)
  reset(context)
}

function handleAwaitingToolResult(
  context: ExtractionContext,
  message: NormalizedMessage | TraceMessage,
): void {
  if (isToolResultMessage(message)) {
    context.state = 'awaiting_assistant'
    return
  }

  if (getRole(message) === 'assistant') {
    appendAssistant(message, context.assistantParts, context.toolsUsed)
    if (!hasToolUse(message)) {
      emitPair(context)
      reset(context)
    }
    return
  }

  beginUserIfPresent(context, message)
}

function resetForUser(context: ExtractionContext, userContent: string): void {
  context.pendingUser = userContent
  context.assistantParts = []
  context.toolsUsed = new Set<string>()
  context.state = userContent.trim().length > 0 ? 'awaiting_assistant' : 'awaiting_user'
}

function emitPair(context: ExtractionContext): void {
  // Storage hygiene, in order: redact secrets (so a short kept snippet never
  // carries one), then collapse long code fences + repeated output (v0.3.1 G4 —
  // "reasoning over code": the stored, indexed, injected turn keeps the WHY, not
  // the file). The verbatim archive in conversations/ is written elsewhere.
  const userContent = collapseForStorage(redactSecrets(context.pendingUser).cleaned)
  const assistantContent = collapseForStorage(
    redactSecrets(context.assistantParts.join('\n')).cleaned,
  )
  if (userContent.trim().length === 0 || assistantContent.trim().length === 0) return

  context.pairs.push({
    id: generateId('turn'),
    userContent,
    assistantContent,
    timestamp: context.timestamp.toISOString(),
    tool: context.tool,
    sessionId: context.sessionId,
    turnIndex: context.turnIndex,
    contextFingerprint: context.contextFingerprint,
    projectId: context.projectId,
    metadata: { toolsUsed: [...context.toolsUsed] },
  })

  context.turnIndex++
}

function reset(context: ExtractionContext): void {
  context.pendingUser = ''
  context.assistantParts = []
  context.toolsUsed = new Set<string>()
  context.state = 'awaiting_user'
}

function getRole(message: NormalizedMessage | TraceMessage): NormalizedMessage['role'] | TraceRole {
  return message.role
}

function getText(message: NormalizedMessage | TraceMessage): string {
  if (typeof message.content === 'string') return message.content
  return message.content
    .flatMap((block) => (block.type === 'text' && block.text.length > 0 ? [block.text] : []))
    .join('\n')
}

function hasToolUse(message: NormalizedMessage | TraceMessage): boolean {
  return (
    Array.isArray(message.content) && message.content.some((block) => block.type === 'tool_use')
  )
}

function isToolResultMessage(message: NormalizedMessage | TraceMessage): boolean {
  if (message.role === 'tool') return true
  return (
    Array.isArray(message.content) &&
    message.content.length > 0 &&
    message.content.every((block) => block.type === 'tool_result')
  )
}

function appendAssistant(
  message: NormalizedMessage | TraceMessage,
  assistantParts: string[],
  toolsUsed: Set<string>,
): void {
  const text = getText(message)
  if (text.trim().length > 0) assistantParts.push(text)

  if (Array.isArray(message.content)) {
    for (const block of message.content) {
      addToolName(block, toolsUsed)
    }
  }
}

function addToolName(block: ContentBlock, toolsUsed: Set<string>): void {
  if (block.type === 'tool_use' && block.name.length > 0) {
    toolsUsed.add(block.name)
  }
}

// ---------------------------------------------------------------------------
// File format
// ---------------------------------------------------------------------------

function pad2(n: number): string {
  return n.toString().padStart(2, '0')
}

/**
 * Build the file path for a turn pair.
 * New events use turns/events/<canonical-id>.md; explicit records use dated
 * event-ID filenames. Legacy pairs retain their dated session/ordinal address.
 */
export function buildTurnFilePath(walletDir: string, pair: TurnPair): string {
  const d = validCaptureDate(new Date(pair.timestamp))
  if (pair.eventId !== undefined) {
    canonicalCaptureId(pair.eventId, 'event')
    return resolveContainedCapturePath(
      walletDir,
      'turns',
      'events',
      `${canonicalCaptureId(pair.id, 'turn')}.md`,
    )
  }
  // Old user-records-<ordinal> files keep their historical address. Only new
  // high-entropy record IDs select the event-ID filename scheme.
  if (pair.userRecorded && !/^turn_[a-f0-9]{12}$/.test(pair.id)) {
    const date = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
    return resolveContainedCapturePath(
      walletDir,
      'turns',
      date,
      `${canonicalCaptureId(pair.id, 'turn')}.md`,
    )
  }
  const date = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
  const sessionId = idPathSlug(pair.sessionId)
  const turnIndex = idPathSlug(String(pair.turnIndex), '0')
  const filename = `${sessionId}-${turnIndex}.md`
  return resolveContainedCapturePath(walletDir, 'turns', date, filename)
}

/**
 * Render a TurnPair as a markdown string with YAML frontmatter.
 *
 * Keep the section headings stable: indexing and turn reconstruction depend on them.
 */
export function formatTurnPair(pair: TurnPair): string {
  validCaptureDate(new Date(pair.timestamp))
  if (pair.userRecorded !== undefined && typeof pair.userRecorded !== 'boolean') {
    throw new Error('Invalid userRecorded metadata')
  }
  const frontmatter = [
    '---',
    `id: ${metadataScalar(pair.id)}`,
    `sessionId: ${metadataScalar(pair.sessionId)}`,
    `tool: ${metadataScalar(pair.tool)}`,
    `timestamp: ${validCaptureDate(new Date(pair.timestamp)).toISOString()}`,
    `turnIndex: ${metadataInteger(pair.turnIndex)}`,
    `contextFingerprint: ${metadataScalar(pair.contextFingerprint)}`,
    // Only emit projectId when it resolved to a real scope — turns that resolve to
    // the "global" default stay byte-identical to the pre-T07 format (T06 discipline).
    ...(pair.projectId === 'global' ? [] : [`projectId: ${metadataScalar(pair.projectId)}`]),
    ...(pair.userRecorded === undefined ? [] : [`userRecorded: ${pair.userRecorded}`]),
    ...identityFrontmatter(pair),
    '---',
  ].join('\n')

  return `${frontmatter}\n\n## User\n${pair.userContent}\n\n## Assistant\n${pair.assistantContent}\n`
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

/**
 * Write one immutable turn pair at its canonical or legacy-compatible address.
 *
 * - Creates parent directories automatically.
 * - Returns Result<filePath> — never throws.
 */
export async function writeTurnPair(pair: TurnPair, walletDir: string): Promise<Result<string>> {
  const result = await writeTurnPairWithContent(pair, walletDir)
  return result.ok ? { ok: true, value: result.value.filePath } : result
}

/**
 * Result from writing a turn pair that includes the file content for direct indexing.
 */
export interface StoredTurnPair {
  /** Absolute path to the written .md file */
  filePath: string
  /** Full markdown content of the file (same as what was written to disk) */
  content: string
  /** False when the same immutable event already existed. */
  created?: boolean
}

/**
 * Write a single turn pair to disk and return both path and content.
 *
 * Same as writeTurnPair but also returns the generated content so callers
 * can register it directly into the search index without re-reading the file.
 */
export async function writeTurnPairWithContent(
  pair: TurnPair,
  walletDir: string,
): Promise<Result<StoredTurnPair>> {
  const logger = createLogger('capture:turns')

  try {
    const filePath = buildTurnFilePath(walletDir, pair)
    const content = formatTurnPair(pair)
    const published = await withLegacyCapturePublication(walletDir, pair, () =>
      publishCapture(walletDir, filePath, content, pair.eventId !== undefined),
    )
    logger.info('Turn pair saved', { id: pair.id, path: filePath })
    return { ok: true, value: { filePath, ...published } }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    logger.error('Failed to write turn pair', { id: pair.id, error: message })
    return { ok: false, error: err instanceof Error ? err : new Error(message) }
  }
}

/**
 * Write already-extracted turn pairs to disk and return path+content for indexing.
 *
 * Unlike storeTurnPairsWithContent, this does not re-run extraction. Use it when
 * earlier capture stages have already sanitized, extracted, and filtered pairs.
 */
export async function writeExtractedPairs(
  pairs: TurnPair[],
  walletDir: string,
): Promise<Array<Result<StoredTurnPair>>> {
  return Promise.all(pairs.map((pair) => writeTurnPairWithContent(pair, walletDir)))
}

/**
 * Extract turn pairs from a conversation and write each one to disk.
 *
 * This is the main entry point called from the capture pipeline.
 * Errors from individual writes are logged but do not abort the remaining writes.
 *
 * Returns an array of Results (one per pair) for callers that want to inspect outcomes.
 */
export async function storeTurnPairs(
  messages: NormalizedMessage[],
  tool: string,
  sessionId: string,
  timestamp: Date,
  walletDir: string,
  contextFingerprint = 'default',
  projectId = 'global',
): Promise<Array<Result<string>>> {
  const pairs = extractTurnPairs(
    messages,
    tool,
    sessionId,
    timestamp,
    contextFingerprint,
    projectId,
  )
  return Promise.all(pairs.map((pair) => writeTurnPair(pair, walletDir)))
}

/**
 * Extract turn pairs from a conversation, write each to disk, and return
 * both path and content for direct index registration.
 *
 * This is the new entry point for the capture → index pipeline.
 */
export async function storeTurnPairsWithContent(
  messages: NormalizedMessage[],
  tool: string,
  sessionId: string,
  timestamp: Date,
  walletDir: string,
  contextFingerprint = 'default',
  projectId = 'global',
): Promise<Array<Result<StoredTurnPair>>> {
  const pairs = extractTurnPairs(
    messages,
    tool,
    sessionId,
    timestamp,
    contextFingerprint,
    projectId,
  )
  return Promise.all(pairs.map((pair) => writeTurnPairWithContent(pair, walletDir)))
}
