// Shared stateless hook-adapter plumbing for "one daemon, two verbs, N adapters".
//
// Tool adapters supply only a tool stamp and a transcript parser. This module owns
// request shaping, the 1.5s fail-open boundary, and stdout dispatch so every adapter
// degrades the same way when Dhakira is unavailable.

import { createHash } from 'node:crypto'
import { createReadStream, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'

const DEFAULT_BASE_URL = 'http://127.0.0.1:4101'
const DEFAULT_TIMEOUT_MS = 1500
const RECHECK_DELAY_MS = 50
const MAX_RECHECK_BYTES = 128 * 1024

export interface HookMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface AdapterOptions {
  baseUrl?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
  readTranscript?: (path: string) => string
}

export interface LastTurn {
  user: string
  assistant: string
  sessionId?: string
  turnId?: string
  /** Append-only transcript position fallback when the source lacks a native ID. */
  sourcePosition?: number
}

export interface TurnContext {
  sessionId?: string
  turnId?: string
}

export interface UserPromptSubmitOutput {
  hookSpecificOutput: {
    hookEventName: 'UserPromptSubmit'
    additionalContext: string
  }
}

export interface StopOutcome {
  /** The daemon acknowledged the request, NOT a claim that capture/indexing occurred. */
  posted: boolean
  captured?: boolean
  durable?: boolean
  indexed?: boolean
  duplicate?: boolean
  eventId?: string
  messages?: HookMessage[]
  reason?: string
}

interface ResolvedOptions {
  baseUrl: string
  timeoutMs: number
  fetchImpl: typeof fetch
  readTranscript: (path: string) => string
}

export interface HookAdapterDefinition {
  tool: string
  extractLastTurn: (
    raw: string,
    lastAssistantMessage?: string,
    context?: TurnContext,
  ) => LastTurn | null
  /** Opt in only for an identified pending prompt. Verify just the newly appended bytes. */
  prepareRecheck?: (
    raw: string,
    payload: Record<string, unknown>,
  ) => ((suffix: string) => LastTurn | null) | null
  /** Preserve a source tool's native per-turn ID at the daemon boundary. */
  includeTurnId?: boolean
  /** Codex identifies subagent events explicitly; sidechains are not main-session turns. */
  skipSubagents?: boolean
  /** Forward the hook's model stamp on capture when the tool provides one. */
  includeModel?: boolean
}

function defaultReadTranscript(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

function resolveOptions(opts: AdapterOptions): ResolvedOptions {
  return {
    baseUrl: opts.baseUrl ?? process.env.DHAKIRA_DASHBOARD_URL ?? DEFAULT_BASE_URL,
    timeoutMs: Number.isFinite(opts.timeoutMs)
      ? Math.max(1, Math.min(opts.timeoutMs as number, DEFAULT_TIMEOUT_MS))
      : DEFAULT_TIMEOUT_MS,
    fetchImpl: opts.fetchImpl ?? fetch,
    readTranscript: opts.readTranscript ?? defaultReadTranscript,
  }
}

export function pickString(payload: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = payload[key]
    if (typeof value === 'string') return value
  }
  return ''
}

const INJECTED_TAG = /<dhakira_context>[\s\S]*?<\/dhakira_context>/gi
const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/gi

export function stripInjected(text: string): string {
  return text.replace(SYSTEM_REMINDER, '').replace(INJECTED_TAG, '').trim()
}

/** A completed transcript, not uncorroborated Stop text, establishes the pairing. */
export function confirmLastTurn(
  turn: LastTurn,
  lastAssistantMessage: string,
  context: TurnContext,
): LastTurn | null {
  if (!turn.user || !turn.assistant) return null
  const payloadAnswer = stripInjected(lastAssistantMessage)
  if (payloadAnswer && payloadAnswer !== turn.assistant) return null
  if (context.sessionId && turn.sessionId && context.sessionId !== turn.sessionId) return null
  if (context.turnId && turn.turnId && context.turnId !== turn.turnId) return null
  return turn
}

function captureMetadata(
  metadata: Record<string, string>,
  turn: LastTurn,
  tool: string,
  transcriptPath: string,
): void {
  if (turn.sessionId) metadata.sessionId ??= turn.sessionId
  if (turn.turnId) metadata.turnId ??= turn.turnId
  if (!metadata.eventId && !metadata.turnId && turn.sourcePosition !== undefined) {
    metadata.eventId = `transcript_${createHash('sha256')
      .update(JSON.stringify([tool, transcriptPath, turn.sourcePosition]))
      .digest('hex')}`
  }
}

function captureOutcome(body: unknown, messages: HookMessage[]): StopOutcome {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { posted: false, reason: 'invalid_acknowledgment' }
  }
  const acknowledgment = body as Record<string, unknown>
  const outcome: StopOutcome = { posted: acknowledgment.ok === true, messages }
  if (!outcome.posted) outcome.reason = 'ingest_rejected'
  for (const key of ['captured', 'durable', 'indexed', 'duplicate'] as const) {
    if (typeof acknowledgment[key] === 'boolean') outcome[key] = acknowledgment[key]
  }
  if (typeof acknowledgment.eventId === 'string') outcome.eventId = acknowledgment.eventId
  if (typeof acknowledgment.reason === 'string') outcome.reason = acknowledgment.reason
  return outcome
}

function isSubagent(payload: Record<string, unknown>): boolean {
  return pickString(payload, ['agent_id', 'agentId']).length > 0
}

function requestMetadata(
  payload: Record<string, unknown>,
  definition: HookAdapterDefinition,
  includeModel: boolean,
): Record<string, string> {
  const metadata: Record<string, string> = {}
  const cwd = pickString(payload, ['cwd'])
  const projectId = pickString(payload, ['projectId', 'project_id'])
  // `session_id` is a documented common field on EVERY Claude Code and Codex hook
  // payload (Codex subagent hooks carry the parent session id). The daemon uses it
  // to group one-turn hook captures into exact sessions for Layer-2 extraction.
  const sessionId = pickString(payload, ['session_id', 'sessionId'])
  const turnId = definition.includeTurnId ? pickString(payload, ['turn_id', 'turnId']) : ''
  const eventId = includeModel ? pickString(payload, ['event_id', 'eventId']) : ''
  const model = includeModel && definition.includeModel ? pickString(payload, ['model']) : ''

  if (cwd.length > 0) metadata.cwd = cwd
  if (projectId.length > 0) metadata.projectId = projectId
  if (sessionId.length > 0) metadata.sessionId = sessionId
  if (turnId.length > 0) metadata.turnId = turnId
  if (eventId.length > 0) metadata.eventId = eventId
  if (model.length > 0) metadata.model = model
  return metadata
}

function recalledText(body: unknown): string {
  if (typeof body !== 'object' || body === null) return ''
  const text = (body as Record<string, unknown>).text
  return typeof text === 'string' ? text : ''
}

function startTimeout(ms: number) {
  const deadline = performance.now() + ms
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  return {
    signal: controller.signal,
    hasTime: (cost = 0) => !controller.signal.aborted && performance.now() + cost < deadline,
    // Synchronous parsing/serialization can outlast a timer callback's scheduled time.
    check: () => {
      if (performance.now() >= deadline) controller.abort()
      controller.signal.throwIfAborted()
    },
    dispose: () => clearTimeout(timer),
  }
}

/** Abort signals request cancellation, but an outstanding read or response may not
 * settle promptly. Stop can return without it; late results cannot start a send. */
function withinStop<T>(work: Promise<T>, budget?: ReturnType<typeof startTimeout>): Promise<T> {
  if (!budget) return work
  const { signal } = budget
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

/** The normal parser gets first refusal. At most one bounded second snapshot. */
async function readWithRecheck(
  path: string,
  read: AdapterOptions['readTranscript'],
  budget: ReturnType<typeof startTimeout>,
  parse: (raw: string) => LastTurn | null,
  prepare: (raw: string) => ((suffix: string) => LastTurn | null) | null,
): Promise<LastTurn | null> {
  const raw = read
    ? read(path)
    : await readFile(path, { encoding: 'utf8', signal: budget.signal }).catch(() => '')
  if (!raw || !budget.hasTime()) return null
  const turn = parse(raw)
  if (turn || raw.length >= MAX_RECHECK_BYTES || Buffer.byteLength(raw) >= MAX_RECHECK_BYTES) {
    return turn
  }
  const verify = prepare(raw)
  if (!verify || !budget.hasTime(RECHECK_DELAY_MS)) return null
  await new Promise<void>((resolve) => setTimeout(resolve, RECHECK_DELAY_MS))
  if (!budget.hasTime()) return null

  let next = ''
  if (read) {
    next = read(path)
  } else {
    // Inclusive end reads one extra byte so a size limit cannot masquerade as EOF.
    const stream = createReadStream(path, {
      encoding: 'utf8',
      end: MAX_RECHECK_BYTES,
      signal: budget.signal,
    })
    for await (const chunk of stream) next += chunk
  }
  if (!budget.hasTime() || Buffer.byteLength(next) > MAX_RECHECK_BYTES || !next.startsWith(raw)) {
    return null
  }
  return verify(next.slice(raw.length))
}

async function postJson(
  url: string,
  payload: unknown,
  options: ResolvedOptions,
  budget?: ReturnType<typeof startTimeout>,
): Promise<unknown | null> {
  const timeout = budget ?? startTimeout(options.timeoutMs)
  try {
    const body = JSON.stringify(payload)
    budget?.check()
    const response = await options.fetchImpl(url, {
      method: 'POST',
      // X-Dhakira-Client identifies a trusted local client to the daemon's mutation
      // guard (D8): browsers cannot send this header cross-origin without a CORS
      // preflight the daemon never answers, so drive-by pages fail closed.
      headers: { 'Content-Type': 'application/json', 'X-Dhakira-Client': 'hook' },
      body,
      signal: timeout.signal,
    })
    const result: unknown = response.ok ? await response.json() : null
    budget?.check()
    return result
  } finally {
    if (!budget) timeout.dispose()
  }
}

export function createHookAdapter(definition: HookAdapterDefinition): {
  runUserPromptSubmit: (
    payload: Record<string, unknown>,
    opts?: AdapterOptions,
  ) => Promise<UserPromptSubmitOutput | null>
  runStop: (payload: Record<string, unknown>, opts?: AdapterOptions) => Promise<StopOutcome>
  handleEvent: (
    event: string,
    payload: Record<string, unknown>,
    opts?: AdapterOptions,
  ) => Promise<string>
} {
  async function runUserPromptSubmit(
    payload: Record<string, unknown>,
    opts: AdapterOptions = {},
  ): Promise<UserPromptSubmitOutput | null> {
    if (definition.skipSubagents && isSubagent(payload)) return null

    const options = resolveOptions(opts)
    const query = pickString(payload, ['prompt', 'message', 'text']).trim()
    if (query.length === 0) return null

    let text = ''
    try {
      const body = await postJson(
        `${options.baseUrl}/api/recall`,
        {
          query,
          tool: definition.tool,
          ...requestMetadata(payload, definition, false),
        },
        options,
      )
      text = recalledText(body)
    } catch {
      return null
    }

    if (text.length === 0) return null
    return {
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text },
    }
  }

  async function runStop(
    payload: Record<string, unknown>,
    opts: AdapterOptions = {},
  ): Promise<StopOutcome> {
    if (definition.skipSubagents && isSubagent(payload)) {
      return { posted: false, reason: 'subagent' }
    }

    const options = resolveOptions(opts)
    // Opted-in adapters share one deadline from before the first read through the ACK.
    const prepare = definition.prepareRecheck
    const budget = prepare && startTimeout(options.timeoutMs)
    try {
      const transcriptPath = pickString(payload, ['transcript_path', 'transcriptPath'])
      if (transcriptPath.length === 0) return { posted: false, reason: 'no_transcript_path' }

      const lastAssistant = pickString(payload, ['last_assistant_message', 'lastAssistantMessage'])
      const metadata = requestMetadata(payload, definition, true)
      const context = { sessionId: metadata.sessionId, turnId: metadata.turnId }
      const parse = (raw: string) => definition.extractLastTurn(raw, lastAssistant, context)
      const turn =
        budget && prepare
          ? await withinStop(
              readWithRecheck(transcriptPath, opts.readTranscript, budget, parse, (raw) =>
                prepare(raw, payload),
              ),
              budget,
            )
          : parse(options.readTranscript(transcriptPath))
      if (turn === null) return { posted: false, reason: 'no_turn' }
      captureMetadata(metadata, turn, definition.tool, transcriptPath)

      const messages: HookMessage[] = [
        { role: 'user', content: turn.user },
        { role: 'assistant', content: turn.assistant },
      ]

      const request = postJson(
        `${options.baseUrl}/api/ingest`,
        {
          messages,
          tool: definition.tool,
          ...metadata,
        },
        options,
        budget,
      )
      return captureOutcome(await withinStop(request, budget), messages)
    } catch {
      return { posted: false, reason: 'error' }
    } finally {
      budget?.dispose()
    }
  }

  async function handleEvent(
    event: string,
    payload: Record<string, unknown>,
    opts: AdapterOptions = {},
  ): Promise<string> {
    try {
      if (event === 'UserPromptSubmit') {
        const out = await runUserPromptSubmit(payload, opts)
        return out === null ? '' : JSON.stringify(out)
      }
      if (event === 'Stop') {
        await runStop(payload, opts)
        return ''
      }
      return ''
    } catch {
      return ''
    }
  }

  return { runUserPromptSubmit, runStop, handleEvent }
}
