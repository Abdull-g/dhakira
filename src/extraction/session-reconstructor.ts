// Session Reconstructor — Deduplicate overlapping captures into clean sessions
//
// Chat APIs send cumulative message history with every request. A 20-message
// conversation produces 20 captured files, each containing the previous messages
// plus one new exchange. This module identifies these overlapping captures and
// selects only the most complete file per session.
//
// The raw capture files are NEVER modified or deleted — they remain as ground
// truth. This module produces a list of "session representative" file paths
// that the extraction runner should process.
//
// HOOK ARCHIVES (v0.3.1, audit D1): a hook (Claude Code / Codex) fires once per
// real turn, so each hook archive (`provider: hook`) holds exactly ONE user +
// assistant exchange — it is a TURN of a session, not a session. Treating each
// as its own session meant every hook capture failed the "< 3 messages" gate and
// Layer 2 (extraction → salience → consolidation → forget → profile/project docs)
// never ran for hook-only wallets. Hook archives are now grouped into synthetic
// sessions by (tool, projectId, hook session_id — or calendar day when the tool
// did not send one) and the gate is applied to the GROUP's message count.
// Non-hook (proxy) archives keep the original cumulative-history algorithm.
// Ledger captures are admitted only after exact completion/output verification;
// legacy compatibility stays explicitly unproven, including within mixed groups.

import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'

import { parse } from 'yaml'

import type { CaptureReceipt } from '../capture/commit.js'
import { CaptureEligibilityReader } from '../capture/eligibility.js'
import { metadataScalar } from '../capture/formatter.js'
import { readRoleSections } from '../retrieval/loader.js'
import {
  type ProcessingSourceStamp,
  type ProcessingStamp,
  processingEnrolled,
  processingRevision,
  processingSourceAllowed,
  sourceProcessingStamp,
  withProcessingActivity,
} from '../store/automatic-privacy.js'
import { createLogger, type Logger } from '../utils/logger.js'

/** Actual, hash-verified published outputs; never inferred from archive/session IDs. */
export interface SessionCaptureSource {
  eventId: string
  planHash: string
  archiveId: string
  turns: Array<{ id: string; path: string; sha256: string }>
}

export interface SessionFile {
  processingPrivacy?: ProcessingStamp
  /** Path to the representative file for this session (first member for hook groups) */
  filePath: string
  /** Conversation ID from frontmatter (synthetic `hooksess_…` id for hook groups) */
  id: string
  /** Number of user+assistant messages */
  messageCount: number
  /** Model used */
  model: string
  /** Timestamp from frontmatter */
  timestamp: string
  /** Tool name */
  tool: string
  /**
   * Hook groups: pre-assembled frontmatter + members' User/Assistant sections.
   * Committed proxy representatives: the exact verified archive bytes, so the
   * runner consumes the verified snapshot rather than re-reading a changed file.
   * Legacy proxy representatives continue to be read from `filePath`.
   */
  content?: string
  /**
   * Hook groups only: the archive ids folded into this synthetic session. The
   * runner marks each one processed on success so a later run only groups the
   * turns that arrived since.
   */
  memberIds?: string[]
  /** Proof covers only these committed archives, not any legacy group members. */
  captureSources?: SessionCaptureSource[]
  /** Legacy compatibility never claims a complete ledger-backed source set. */
  provenanceStatus: 'committed' | 'legacy' | 'mixed'
}

export interface ReconstructOptions {
  /**
   * Conversation ids already processed by extraction. Hook archives in this set
   * are excluded BEFORE grouping, so each run groups only the not-yet-processed
   * turns of a session (incremental extraction over a long-lived session).
   */
  processedIds?: ReadonlySet<string>
}

interface CaptureInfo {
  processingSource?: ProcessingSourceStamp
  filePath: string
  id: string
  messageCount: number
  model: string
  timestamp: string
  tool: string
  incognito: boolean
  /** Capture provider from frontmatter ('hook' for hook-ingested archives). */
  provider: string
  /** Hook session id from frontmatter, when the tool sent one. */
  sessionId: string | null
  /** Resolved project scope ('global' when the archive carries no projectId). */
  projectId: string
  /** Markdown body after the frontmatter — retained for hook archives only. */
  body: string
  /** Present only after completion, output and exact archive matching succeeds. */
  captureSource?: SessionCaptureSource
  /** Keep the bytes associated with the verification for proxy representatives. */
  verifiedContent?: string
}

/** Synthetic-session id prefix for grouped hook turns (never collides with `conv_`). */
export const HOOK_SESSION_ID_PREFIX = 'hooksess_'

/** Minimum user+assistant messages a session (or hook group) needs to be extracted. */
const MIN_SESSION_MESSAGES = 3

/** Shared source-bridge budget: no emitted batch invents or truncates lineage. */
export const SESSION_CAPTURE_BATCH_LIMITS = { captures: 32, turns: 128 } as const

function isHookCapture(info: CaptureInfo): boolean {
  return info.provider === 'hook'
}

function stripFrontmatter(content: string): string {
  const match = content.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/)
  return match ? content.slice(match[0].length) : content
}

/** The grouping key: same tool + same project + same hook session (or same calendar day). */
function hookGroupKey(info: CaptureInfo): string {
  const scope = info.sessionId ?? `day:${info.timestamp.slice(0, 10)}`
  return `${info.tool}|${info.projectId}|${scope}`
}

/**
 * Deterministic synthetic id for a hook group: same members → same id, so a run
 * that fails mid-way (not marked processed) rebuilds the identical group and
 * retries, while a group whose membership changed gets a fresh id.
 */
function hookSessionId(key: string, memberIds: string[]): string {
  const digest = createHash('sha256')
    .update(`${key}\n${memberIds.join('\n')}`)
    .digest('hex')
  return `${HOOK_SESSION_ID_PREFIX}${digest.slice(0, 16)}`
}

/**
 * Assemble one synthetic session from a group of hook turns. The frontmatter
 * mirrors a real capture file (id / incognito / timestamp / projectId are exactly
 * what the runner's parseConvFrontmatter reads) and the body is every member's
 * User/Assistant sections in chronological order, so cleanSessionContent and
 * hasSubstantiveContent work unchanged.
 */
function buildHookSession(key: string, members: CaptureInfo[]): SessionFile {
  const first = members[0] as CaptureInfo
  const memberIds = members.map((m) => m.id)
  const id = hookSessionId(key, memberIds)
  const model = members.find((m) => m.model.length > 0)?.model ?? ''
  const frontmatter = [
    '---',
    `id: ${id}`,
    `tool: ${metadataScalar(first.tool)}`,
    'provider: hook',
    `model: ${metadataScalar(model)}`,
    `timestamp: ${metadataScalar(first.timestamp)}`,
    'incognito: false',
    ...(first.projectId === 'global' ? [] : [`projectId: ${metadataScalar(first.projectId)}`]),
    ...(first.sessionId === null ? [] : [`sessionId: ${metadataScalar(first.sessionId)}`]),
    '---',
  ].join('\n')
  const body = members.map((m) => m.body.trim()).filter((b) => b.length > 0)
  const captureSources = members.flatMap((m) => (m.captureSource ? [m.captureSource] : []))

  return {
    processingPrivacy: {
      version: 1,
      revision: processingRevision(),
      sources: members.flatMap((m) => (m.processingSource ? [m.processingSource] : [])),
    },
    filePath: first.filePath,
    id,
    messageCount: members.reduce((sum, m) => sum + m.messageCount, 0),
    model,
    timestamp: first.timestamp,
    tool: first.tool,
    content: `${frontmatter}\n\n${body.join('\n\n')}\n`,
    memberIds,
    ...(captureSources.length > 0 ? { captureSources } : {}),
    provenanceStatus:
      captureSources.length === 0
        ? 'legacy'
        : captureSources.length === members.length
          ? 'committed'
          : 'mixed',
  }
}

/**
 * A 50-capture trigger must not hand one unprocessable >32-source batch to the
 * bounded lineage consumer. Partition only ledger-backed/mixed groups; preserve
 * legacy grouping. A single oversized event stays explicit (never truncate refs).
 */
function boundedHookBatches(members: CaptureInfo[]): CaptureInfo[][] {
  const batches: CaptureInfo[][] = []
  let batch: CaptureInfo[] = []
  let captures = 0
  let turns = 0
  for (const member of members) {
    const source = member.captureSource
    const nextCaptures = source ? 1 : 0
    const nextTurns = source?.turns.length ?? 0
    if (
      batch.length > 0 &&
      (captures + nextCaptures > SESSION_CAPTURE_BATCH_LIMITS.captures ||
        turns + nextTurns > SESSION_CAPTURE_BATCH_LIMITS.turns)
    ) {
      batches.push(batch)
      batch = []
      captures = 0
      turns = 0
    }
    batch.push(member)
    captures += nextCaptures
    turns += nextTurns
  }
  if (batch.length > 0) batches.push(batch)
  return batches
}

/**
 * Group hook archives into synthetic sessions. Members are already sorted by
 * timestamp; groups are emitted in first-seen order. Groups below the message
 * gate are dropped here (the caller only sees representatives).
 */
function groupHookCaptures(captures: CaptureInfo[], minMessages: number): SessionFile[] {
  const groups = new Map<string, CaptureInfo[]>()
  for (const capture of captures) {
    const key = hookGroupKey(capture)
    const members = groups.get(key)
    if (members) members.push(capture)
    else groups.set(key, [capture])
  }

  const sessions: SessionFile[] = []
  for (const [key, members] of groups) {
    for (const batch of boundedHookBatches(members)) {
      const session = buildHookSession(key, batch)
      if (session.messageCount < minMessages) continue
      sessions.push(session)
    }
  }
  return sessions
}

function parseFrontmatter(content: string): Record<string, unknown> | null {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match?.[1] || match[1].length > 65_536) return null
  try {
    const value: unknown = parse(match[1], { maxAliasCount: 0, logLevel: 'error' })
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
    const fields = value as Record<string, unknown>
    const invalid = ['id', 'tool', 'model', 'timestamp', 'projectId', 'sessionId'].some((key) => {
      const scalar = fields[key]
      if (scalar === null || scalar === undefined) return false
      return (
        !['string', 'number', 'boolean'].includes(typeof scalar) || String(scalar).length > 4096
      )
    })
    return invalid ? null : fields
  } catch {
    return null
  }
}

function countMessages(content: string): number {
  const sections = readRoleSections(stripFrontmatter(content)) ?? []
  return sections.filter((section) => section.role === 'User' || section.role === 'Assistant')
    .length
}

/** Check if a file is an internal tool call (Haiku with very few messages, no real user content) */
function isInternalToolCall(info: CaptureInfo): boolean {
  // Haiku calls with ≤ 2 messages are typically title generation, quota checks, etc.
  if (info.model.includes('haiku') && info.messageCount <= 2) return true
  return false
}

/** Read + parse every capture file under conversations/. null = directory unreadable/missing. */
async function loadCaptures(walletDir: string, logger: Logger): Promise<CaptureInfo[] | null> {
  const convDir = join(walletDir, 'conversations')
  let relPaths: string[] = []
  try {
    const entries = (await readdir(convDir, { recursive: true })) as string[]
    relPaths = entries.filter((f) => f.endsWith('.md')).sort()
  } catch {
    return null
  }

  const captures: CaptureInfo[] = []
  const eligibility = new CaptureEligibilityReader(walletDir)
  for (const rel of relPaths) {
    const filePath = join(convDir, rel)
    let content: string
    try {
      content = await readFile(filePath, 'utf8')
    } catch {
      continue
    }
    const fm = parseFrontmatter(content)
    if (fm === null) {
      // A parser diagnostic can quote private archive bytes. Emit a fixed reason only.
      logger.warn('Capture skipped during reconstruction', { reason: 'invalid_frontmatter' })
      continue
    }
    const info = toCaptureInfo(filePath, content, fm)
    if (info === null) {
      logger.warn('Capture skipped during reconstruction', { reason: 'invalid_archive_id' })
      continue
    }
    const source = await verifiedCaptureSource(walletDir, content, info, logger, eligibility)
    if (source === null) continue
    if (source !== undefined) {
      info.captureSource = source
      info.verifiedContent = content
    }
    captures.push(info)
  }
  return captures
}

/** Frontmatter → CaptureInfo. null when the file has no parseable id. */
function toCaptureInfo(
  filePath: string,
  content: string,
  fm: Record<string, unknown>,
): CaptureInfo | null {
  if (!fm.id) return null

  const provider = String(fm.provider ?? '')
  const rawSessionId = typeof fm.sessionId === 'string' ? fm.sessionId.trim() : ''
  return {
    filePath,
    id: String(fm.id),
    messageCount: countMessages(content),
    model: String(fm.model ?? ''),
    timestamp: String(fm.timestamp ?? ''),
    tool: String(fm.tool ?? ''),
    incognito: Boolean(fm.incognito),
    provider,
    sessionId: rawSessionId.length > 0 ? rawSessionId : null,
    projectId: fm.projectId ? String(fm.projectId) : 'global',
    // Hook bodies are concatenated into a synthetic session. Committed proxy
    // bytes are retained separately, only after the ledger check succeeds.
    body: provider === 'hook' ? stripFrontmatter(content) : '',
  }
}

function skipCapture(logger: Logger, reason: string): null {
  logger.warn('Capture skipped during reconstruction', { reason })
  return null
}

function matchCaptureSource(
  walletDir: string,
  content: string,
  info: CaptureInfo,
  eventId: string,
  receipt: CaptureReceipt,
  logger: Logger,
): SessionCaptureSource | null {
  if (receipt.eventId !== eventId || receipt.plan.eventId !== eventId || !receipt.durable) {
    return skipCapture(logger, 'capture_commit_mismatch')
  }
  if (!receipt.plan.intent.extract) return skipCapture(logger, 'capture_extraction_disabled')
  const archivePath = relative(walletDir, info.filePath).split(sep).join('/')
  const archive = receipt.plan.outputs.find(
    (output) => output.kind === 'archive' && output.id === info.id && output.path === archivePath,
  )
  if (archive === undefined || archive.content !== content) {
    return skipCapture(logger, 'capture_archive_mismatch')
  }
  return {
    eventId: receipt.eventId,
    planHash: receipt.planHash,
    archiveId: archive.id,
    turns: receipt.plan.outputs
      .filter((output) => output.kind === 'turn')
      .map(({ id, path, sha256 }) => ({ id, path, sha256 })),
  }
}

/** undefined = explicitly bounded legacy compatibility; null = omit, retain file. */
async function verifiedCaptureSource(
  walletDir: string,
  content: string,
  info: CaptureInfo,
  logger: Logger,
  eligibility: CaptureEligibilityReader,
): Promise<SessionCaptureSource | null | undefined> {
  const path = relative(walletDir, info.filePath).split(sep).join('/')
  const result = await eligibility.inspect(content, 'archive', path)
  if (result.status === 'legacy') return processingEnrolled() ? null : undefined
  if (result.status !== 'committed') return skipCapture(logger, result.reason)
  if (!(await processingSourceAllowed(walletDir, result.receipt))) return null
  if (
    result.receipt.plan.projectId !== info.projectId ||
    result.receipt.plan.tool !== info.tool ||
    (processingEnrolled() &&
      isHookCapture(info) &&
      (result.receipt.plan.sourceSessionId ?? null) !== info.sessionId)
  )
    return null
  info.processingSource = sourceProcessingStamp(result.receipt, info.id)
  return matchCaptureSource(
    walletDir,
    content,
    info,
    result.receipt.eventId,
    result.receipt,
    logger,
  )
}

/**
 * The original proxy algorithm: a session is a sequence of files from the same
 * tool where message count is monotonically increasing (each file is the
 * previous + more messages). When message count drops, it's a new session.
 * Skips incognito captures and internal tool calls.
 */
function groupProxyCaptures(captures: CaptureInfo[]): CaptureInfo[][] {
  const sessions: CaptureInfo[][] = []
  let currentSession: CaptureInfo[] = []
  let prevMsgCount = -1
  let prevTool = ''

  for (const capture of captures) {
    if (capture.incognito) continue
    if (isInternalToolCall(capture)) continue

    const isContinuation = capture.tool === prevTool && capture.messageCount > prevMsgCount
    if (isContinuation) {
      currentSession.push(capture)
    } else {
      // New session — flush the previous one
      if (currentSession.length > 0) sessions.push(currentSession)
      currentSession = [capture]
    }

    prevMsgCount = capture.messageCount
    prevTool = capture.tool
  }

  // Don't forget the last session
  if (currentSession.length > 0) sessions.push(currentSession)
  return sessions
}

/**
 * Scan the conversations directory, identify overlapping captures,
 * and return one representative file per real session.
 *
 * Algorithm:
 * 1. Read all capture files and extract metadata (tool, model, msg count, timestamp)
 * 2. Sort by timestamp
 * 3. Walk through in order: if the current file has MORE messages than the previous
 *    file for the same tool/model family, it's a continuation (same session).
 *    The newer file supersedes the older one.
 * 4. If the current file has FEWER or equal messages, it's a new session.
 * 5. Return the last (most complete) file from each session group.
 *
 * Also filters out:
 * - Internal tool calls (Haiku with ≤ 2 messages)
 * - Incognito conversations
 * - Files with < 3 total messages (too short for extraction)
 *
 * Hook archives (`provider: hook`) bypass the cumulative walk: they are grouped
 * into synthetic sessions (see the header) and the < 3 gate applies to the group.
 */
async function reconstructSessionsOwned(
  walletDir: string,
  options: ReconstructOptions = {},
): Promise<SessionFile[]> {
  const logger = createLogger('session-reconstructor')
  const processedIds = options.processedIds ?? new Set<string>()

  const captures = await loadCaptures(walletDir, logger)
  if (captures === null) return []

  // Sort by timestamp for chronological processing
  captures.sort((a, b) => a.timestamp.localeCompare(b.timestamp))

  // Hook archives: turns of a session, grouped separately (D1). Already-processed
  // turns are excluded first so a long-lived session is extracted incrementally.
  const hookCaptures = captures.filter(
    (c) => isHookCapture(c) && !c.incognito && !processedIds.has(c.id),
  )
  const hookSessions = groupHookCaptures(hookCaptures, MIN_SESSION_MESSAGES)

  // Proxy archives: the original cumulative-history walk (hook archives excluded).
  const sessions = groupProxyCaptures(captures.filter((c) => !isHookCapture(c)))

  // From each session, pick the LAST file (most complete)
  const representatives: SessionFile[] = []
  for (const session of sessions) {
    const best = session[session.length - 1]

    // Skip sessions with very few messages (not enough content for extraction)
    if (best.messageCount < MIN_SESSION_MESSAGES) continue

    representatives.push({
      processingPrivacy: {
        version: 1,
        revision: processingRevision(),
        sources: best.processingSource ? [best.processingSource] : [],
      },
      filePath: best.filePath,
      id: best.id,
      messageCount: best.messageCount,
      model: best.model,
      timestamp: best.timestamp,
      tool: best.tool,
      ...(best.captureSource ? { captureSources: [best.captureSource] } : {}),
      ...(best.verifiedContent === undefined ? {} : { content: best.verifiedContent }),
      provenanceStatus: best.captureSource ? 'committed' : 'legacy',
    })
  }

  // Hook groups join the proxy representatives; keep chronological order overall.
  representatives.push(...hookSessions)
  representatives.sort((a, b) => a.timestamp.localeCompare(b.timestamp))

  logger.info('Sessions reconstructed', {
    totalCaptures: captures.length,
    sessions: sessions.length,
    hookTurns: hookCaptures.length,
    hookSessions: hookSessions.length,
    representatives: representatives.length,
    filtered: sessions.length - (representatives.length - hookSessions.length),
  })

  return representatives
}

export function reconstructSessions(
  walletDir: string,
  options: ReconstructOptions = {},
): Promise<SessionFile[]> {
  return withProcessingActivity(walletDir, () => reconstructSessionsOwned(walletDir, options))
}

/**
 * Strip everything except User and Assistant exchanges from a captured conversation.
 * This is provider-agnostic — works regardless of which AI tool generated the conversation.
 *
 * Instead of trying to strip specific boilerplate patterns (which differ per tool),
 * we ONLY KEEP content under ## User and ## Assistant headings. Everything else
 * (system prompts, injected memory, tool-specific tags, billing headers) is dropped.
 *
 * Returns the cleaned conversation text ready for extraction.
 */
export function cleanSessionContent(rawContent: string): string {
  const sections = readRoleSections(stripFrontmatter(rawContent)) ?? []
  const kept: string[] = []
  for (const section of sections) {
    if (section.role === 'System') continue
    let body = section.content
    body = body.replace(/<memory_context>[\s\S]*?<\/memory_context>/g, '')
    body = body.replace(/<dhakira_context>[\s\S]*?<\/dhakira_context>/g, '')
    body = body.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()
    // Retain the existing poison filter; role-looking code remains inside its
    // original section and cannot manufacture additional user statements.
    if (section.role === 'User' && body.replace(/^[\s>*_-]+/, '').startsWith('[SUGGESTION'))
      continue
    if (body.length > 0) kept.push(`## ${section.role}\n${body}`)
  }
  return kept.join('\n\n')
}

/**
 * Check if a cleaned session has enough real user content to be worth extracting.
 * Returns true if there are at least 2 user messages with substantive content (>20 chars).
 */
export function hasSubstantiveContent(cleanedContent: string): boolean {
  const sections = readRoleSections(cleanedContent) ?? []
  return (
    sections.filter((section) => section.role === 'User' && section.content.length > 20).length >= 2
  )
}
