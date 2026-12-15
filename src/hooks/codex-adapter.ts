// Dhakira — OpenAI Codex hook adapter.
//
// Codex uses the same stdin/stdout hook mechanics and output schema as Claude Code,
// so request shaping and fail-open behavior come from shared-adapter. The only runtime
// divergence here is Codex's rollout JSONL shape.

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

function textFromContent(content: unknown, blockTypes: ReadonlySet<string>): string {
  if (typeof content === 'string') return stripInjected(content)
  if (!Array.isArray(content)) return ''

  const parts: string[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const value = block as Record<string, unknown>
    if (
      typeof value.type === 'string' &&
      blockTypes.has(value.type) &&
      typeof value.text === 'string'
    ) {
      parts.push(value.text)
    }
  }
  return stripInjected(parts.join('\n'))
}

const USER_BLOCK_TYPES = new Set(['input_text', 'text'])
const ASSISTANT_BLOCK_TYPES = new Set(['output_text', 'text'])

function parseRecord(line: string): Record<string, unknown> | null {
  const trimmed = line.trim()
  if (trimmed.length === 0) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

interface CodexTranscriptEntry {
  kind: 'explicit-user' | 'user' | 'assistant'
  text: string
}

function entryFromRecord(record: Record<string, unknown>): CodexTranscriptEntry | null {
  if (typeof record.payload !== 'object' || record.payload === null) return null
  const payload = record.payload as Record<string, unknown>

  if (record.type === 'event_msg' && payload.type === 'user_message') {
    const text = textFromContent(payload.message, USER_BLOCK_TYPES)
    return { kind: 'explicit-user', text }
  }

  if (record.type !== 'response_item' || payload.type !== 'message') return null
  if (payload.role === 'user') {
    const text = textFromContent(payload.content, USER_BLOCK_TYPES)
    return { kind: 'user', text }
  }
  if (payload.role === 'assistant') {
    const text = textFromContent(payload.content, ASSISTANT_BLOCK_TYPES)
    return text.length > 0 ? { kind: 'assistant', text } : null
  }
  return null
}

interface RolloutTurn {
  sessionId: string
  turnId: string
  user: string
  assistant: string
  explicit: boolean
  freshContext: boolean
  sourcePosition: number
}

function setSession(state: RolloutTurn, payload: Record<string, unknown>): void {
  const nextSession = pickString(payload, ['id', 'session_id', 'sessionId'])
  if (!nextSession || nextSession === state.sessionId) return
  state.sessionId = nextSession
  state.turnId = state.user = state.assistant = ''
  state.explicit = state.freshContext = false
}

function setNativeTurn(state: RolloutTurn, nativeTurn: string): void {
  if (!nativeTurn || nativeTurn === state.turnId) return
  // A first context can appear immediately after its user record. Otherwise a
  // changed context starts a boundary and cannot reuse an earlier completed pair.
  if (state.turnId || state.assistant) {
    state.user = state.assistant = ''
    state.explicit = false
  }
  state.turnId = nativeTurn
  state.freshContext = !state.user
}

function acceptUser(
  state: RolloutTurn,
  entry: CodexTranscriptEntry,
  index: number,
  nativeTurn: string,
): void {
  if (
    entry.kind === 'user' &&
    /^<(?:environment_context|user_instructions|permissions|instructions)(?:>|\s)/i.test(entry.text)
  ) {
    state.user = state.assistant = ''
    state.explicit = false
    return
  }
  const mirroredPrompt =
    entry.text === state.user &&
    !state.assistant &&
    ((entry.kind === 'explicit-user' && !state.explicit) ||
      (entry.kind === 'user' && state.explicit))
  if (mirroredPrompt) {
    state.explicit = state.explicit || entry.kind === 'explicit-user'
    return
  }
  // A new prompt cannot inherit the last turn ID when context follows the prompt.
  if (!nativeTurn && !state.freshContext) state.turnId = ''
  state.freshContext = false
  state.user = entry.text
  state.assistant = ''
  state.explicit = entry.kind === 'explicit-user'
  state.sourcePosition = index
}

function advanceRollout(state: RolloutTurn, record: Record<string, unknown>, index: number): void {
  if (typeof record.payload !== 'object' || record.payload === null) return
  const payload = record.payload as Record<string, unknown>
  if (record.type === 'session_meta') {
    setSession(state, payload)
    return
  }
  const nativeTurn = pickString(payload, ['turn_id', 'turnId'])
  setNativeTurn(state, nativeTurn)
  const entry = entryFromRecord(record)
  if (entry === null) return
  if (entry.kind === 'assistant') {
    if (state.user) state.assistant = entry.text
    return
  }
  acceptUser(state, entry, index, nativeTurn)
}

/**
 * Explicit prompts are preferred within the CURRENT turn, not across the whole
 * rollout. A new prompt/context clears any old answer. Payload text must agree
 * with a completed transcript pair. Optional context adds source-ID checks while
 * preserving the two-argument parser API.
 */
export function extractLastTurn(
  raw: string,
  lastAssistantMessage = '',
  context: TurnContext = {},
): LastTurn | null {
  const state: RolloutTurn = {
    sessionId: '',
    turnId: '',
    user: '',
    assistant: '',
    explicit: false,
    freshContext: false,
    sourcePosition: 0,
  }
  const lines = raw.split('\n')
  for (let index = 0; index < lines.length; index++) {
    const record = parseRecord(lines[index] ?? '')
    if (record !== null) advanceRollout(state, record, index)
  }
  return confirmLastTurn(
    {
      user: state.user,
      assistant: state.assistant,
      sourcePosition: state.sourcePosition,
      ...(state.sessionId ? { sessionId: state.sessionId } : {}),
      ...(state.turnId ? { turnId: state.turnId } : {}),
    },
    lastAssistantMessage,
    context,
  )
}

const adapter = createHookAdapter({
  tool: 'codex',
  extractLastTurn,
  includeTurnId: true,
  includeModel: true,
  // Codex marks subagent hook payloads explicitly. Skip sidechains to avoid duplicate
  // capture and injecting main-session memory into internal delegated prompts.
  skipSubagents: true,
})

export const runUserPromptSubmit = adapter.runUserPromptSubmit
export const runStop = adapter.runStop
export const handleEvent = adapter.handleEvent
