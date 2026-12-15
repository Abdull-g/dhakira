// Dhakira — Claude Code hook adapter (first adapter of "one daemon, two verbs").
//
// This is a THIN, dependency-free client over the daemon's two HTTP verbs. It does
// NOT import the engine: it talks to /api/recall and /api/ingest over localhost and
// lets the daemon do every bit of hygiene/retrieval. That is the whole point of the
// adapter architecture — adapters are stateless field-shapers, the daemon is the brain.
//
//   UserPromptSubmit  → POST /api/recall  → return text as `additionalContext`
//   Stop              → read transcript   → POST /api/ingest (the just-finished turn)
//
// ⚠️ FAIL-OPEN IS THE LAW. A daemon that is down / slow / 500 / timing out must NEVER
// block the user's prompt or crash Claude Code. Every daemon call has a hard 1–2s
// timeout, returns empty on ANY failure, and swallows all errors. Dhakira being down
// means the user's AI works normally — just without memory.
//
// HOOK CONTRACT — verified against live Claude Code docs (docs.claude.com hooks
// reference) + a real transcript on disk, 2026-06-19. See the field map in the report.

import {
  confirmLastTurn,
  createHookAdapter,
  type LastTurn,
  pickString,
  stripInjected,
  type TurnContext,
} from './shared-adapter.js'

export type {
  AdapterOptions,
  HookMessage,
  LastTurn,
  StopOutcome,
  UserPromptSubmitOutput,
} from './shared-adapter.js'

/**
 * Extract plain text from a transcript record's `content`, which is either a string
 * (typical user prompt) or an array of content blocks (assistant turns, tool I/O).
 * Only `text` blocks are kept — tool_use / tool_result / thinking / image are dropped,
 * so a tool-result-only user record yields '' and is treated as "not a real prompt".
 */
function extractText(content: unknown): string {
  if (typeof content === 'string') return stripInjected(content)
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const b = block as Record<string, unknown>
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
  }
  return stripInjected(parts.join('\n'))
}

interface TranscriptEntry {
  role: 'user' | 'assistant'
  text: string
  sessionId?: string
  /** Explicit turn_id/turnId, comparable across the paired user and assistant. */
  nativeTurnId?: string
  /** Per-message UUID: stable user-side fallback, never a cross-role turn check. */
  messageId?: string
}

function isToolResultOnly(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every(
      (block) => typeof block === 'object' && block !== null && block.type === 'tool_result',
    )
  )
}

function parseRecord(line: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(line)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function entryFromLine(line: string): TranscriptEntry | null {
  const record = parseRecord(line)
  if (record === null) return null

  // Skip Claude Code meta/caveat records and subagent sidechains — not real turns.
  if (record.isMeta === true || record.isSidechain === true) return null

  const type = record.type
  if (type !== 'user' && type !== 'assistant') return null

  const message = record.message
  if (typeof message !== 'object' || message === null) return null
  const msg = message as Record<string, unknown>
  if (msg.role !== type) return null
  // A tool-result user record is a continuation, not a new prompt. A genuine
  // image-only/empty prompt is still a boundary and must clear the prior pair.
  if (msg.role === 'user' && isToolResultOnly(msg.content)) return null
  const text = extractText(msg.content)
  if (text.length === 0 && msg.role === 'assistant') return null
  return {
    role: type,
    text,
    sessionId: pickString(record, ['sessionId', 'session_id']) || undefined,
    nativeTurnId: pickString(record, ['turn_id', 'turnId']) || undefined,
    messageId: pickString(record, ['uuid']) || undefined,
  }
}

function hasConflictingIdentity(user: TranscriptEntry, assistant: TranscriptEntry): boolean {
  if (user.sessionId && assistant.sessionId && user.sessionId !== assistant.sessionId) return true
  return !!(
    user.nativeTurnId &&
    assistant.nativeTurnId &&
    user.nativeTurnId !== assistant.nativeTurnId
  )
}

/**
 * Select a completed pair after the latest real user boundary. Stop text must be
 * corroborated by that pair; an unwritten/new answer cannot be grafted onto a stale
 * prompt. Native IDs are additive; the old two-argument parser API still works.
 */
export function extractLastTurn(
  raw: string,
  lastAssistantMessage = '',
  context: TurnContext = {},
): LastTurn | null {
  let user: TranscriptEntry | null = null
  let assistant: TranscriptEntry | null = null
  let sourcePosition = 0
  const lines = raw.split('\n')
  for (let index = 0; index < lines.length; index++) {
    const entry = entryFromLine(lines[index] ?? '')
    if (entry === null) continue
    if (entry.role === 'user') {
      user = entry
      assistant = null
      sourcePosition = index
    } else if (user !== null) {
      assistant = entry
    }
  }
  if (user === null || assistant === null) return null
  if (hasConflictingIdentity(user, assistant)) return null
  const sessionId = user.sessionId ?? assistant.sessionId
  const turnId = user.nativeTurnId ?? user.messageId
  return confirmLastTurn(
    {
      user: user.text,
      assistant: assistant.text,
      sourcePosition,
      ...(sessionId ? { sessionId } : {}),
      ...(turnId ? { turnId } : {}),
    },
    lastAssistantMessage,
    context,
  )
}

function hasId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
}

/** A much narrower contract than ordinary completed-turn parsing. No skipped records,
 * partial lines, duplicate JSON keys, conflicting identity aliases or sidechains. */
function directRecord(
  line: string,
  session: string,
  role: 'user' | 'assistant',
  parent: string | null,
): { uuid: string; message: Record<string, unknown> } | null {
  const row = parseRecord(line)
  if (!row || line.includes('\uFFFD') || line !== `${JSON.stringify(row)}\n`) return null
  if (row.type !== role || row.sessionId !== session || row.parentUuid !== parent) return null
  if (
    !hasId(row.uuid) ||
    row.uuid === parent ||
    row.isMeta ||
    row.isSidechain !== false ||
    row.isApiErrorMessage
  ) {
    return null
  }
  if (
    ['session_id', 'parent_uuid', 'turnId', 'turn_id', 'agentId', 'agent_id'].some(
      (key) => key in row,
    )
  ) {
    return null
  }
  const message = row.message
  if (typeof message !== 'object' || !message || !('role' in message) || message.role !== role) {
    return null
  }
  return { uuid: row.uuid, message: message as Record<string, unknown> }
}

/** Claude Stop has no turn ID. Only recover a single root prompt and its direct
 * end_turn child. History, continuations and unresolved branches stay no_turn. */
function prepareRecheck(
  raw: string,
  payload: Record<string, unknown>,
): ((suffix: string) => LastTurn | null) | null {
  const session = payload.session_id
  const answer = payload.last_assistant_message
  if (payload.hook_event_name !== 'Stop' || payload.stop_hook_active !== false) return null
  if (!hasId(session) || typeof answer !== 'string' || !stripInjected(answer)) return null
  const unsupported = [
    'sessionId',
    'lastAssistantMessage',
    'transcriptPath',
    'turnId',
    'turn_id',
    'agentId',
    'agent_id',
    'agent_type',
    'event_id',
    'eventId',
    'prompt',
  ]
  if (unsupported.some((key) => key in payload)) return null

  const user = directRecord(raw, session, 'user', null)
  if (!user || typeof user.message.content !== 'string' || !stripInjected(user.message.content)) {
    return null
  }
  return (suffix) => {
    const reply = directRecord(suffix, session, 'assistant', user.uuid)
    if (!reply || reply.message.stop_reason !== 'end_turn') return null
    const blocks = reply.message.content
    const text =
      Array.isArray(blocks) && blocks.length === 1 && blocks[0]?.type === 'text'
        ? blocks[0].text
        : blocks
    if (text !== answer) return null
    return extractLastTurn(raw + suffix, answer, { sessionId: session, turnId: user.uuid })
  }
}

const adapter = createHookAdapter({
  tool: 'claude-code',
  extractLastTurn,
  prepareRecheck,
  includeTurnId: true,
})

/** UserPromptSubmit → /api/recall. Shared fail-open behavior remains byte-identical. */
export const runUserPromptSubmit = adapter.runUserPromptSubmit
/** Stop → transcript parser → /api/ingest. */
export const runStop = adapter.runStop
/** Event dispatcher used by the Claude stdin/stdout shim. */
export const handleEvent = adapter.handleEvent
