// REST API handler for the dashboard

import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'

import type { QMDStore } from '@tobilu/qmd'

import { recordTurn } from '../capture/record.js'
import { extractionMode } from '../config/extraction.js'
import type { WalletConfig } from '../config/schema.js'
import { runExtraction } from '../extraction/runner.js'
import { type CaptureIntegration, ingestTrace } from '../ingest.js'
import {
  checkOwnerRecordInput, confirmedOwnerRecord, inspectOwnerRecord,
  OwnerRecordError, ownerRecordEventId, parseOwnerRecordInput, previewOwnerRecord,
} from '../owner-record-adapter.js'
import type { NormalizedMessage } from '../proxy/types.js'
import { recallOnce, takePreparedRecall } from '../recall.js'
import { getRetrievalMetrics } from '../retrieval/metrics.js'
import { normalizeRecallQuery } from '../retrieval/query.js'
import { searchTurns } from '../retrieval/search.js'
import { getStoreRuntime } from '../retrieval/store.js'
import { isOwnerPrivacyMirrorBound } from '../store/owner-privacy-mirror.js'
import {
  assertWalletRuntimeActivity,
  currentWalletRuntime,
  type WalletRuntime,
  WalletRuntimeError,
  withWalletActivity,
} from '../store/wallet-runtime.js'
import { createLogger } from '../utils/logger.js'

import {
  type CaptureReadbackCoverage,
  type InspectedTurn,
  inspectDashboardTurns,
} from './capture-readback.js'
import { handleLifecycleApi } from './lifecycle-api.js'
import { handleOwnerPrivacyApi, privacyObservation } from './owner-privacy-api.js'
import { deliverHttpRecall, recallDenial, resolveHttpRecallScope } from './recall-delivery.js'
import { RequestBodyError, readBody } from './request-body.js'
import { DHAKIRA_CLIENT_HEADER, mutationGuard, requestGuard } from './request-security.js'

export { DHAKIRA_CLIENT_HEADER, mutationGuard } from './request-security.js'

const log = createLogger('dashboard-api')

export type ParsedTurn = InspectedTurn

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(body)
}

function sendBodyFailure(
  res: ServerResponse,
  error: unknown,
  fallback: Record<string, unknown>,
): void {
  if (error instanceof RequestBodyError) {
    // Let overflow drain without buffering; closing mid-upload can reset the
    // socket before a client receives the 413. Incomplete bodies still time out.
    if (error.statusCode === 408) res.setHeader('Connection', 'close')
    sendJson(res, error.statusCode, { ...fallback, error: error.message })
  } else {
    sendJson(res, 400, fallback)
  }
}

function sendInspectionHeaders(res: ServerResponse, coverage: CaptureReadbackCoverage): void {
  res.setHeader('X-Dhakira-Capture-Inspection', coverage.complete ? 'complete' : 'partial')
  res.setHeader('X-Dhakira-Capture-Skipped', String(coverage.skippedEntries))
  res.setHeader('X-Dhakira-Capture-Limited', String(coverage.limited))
}

async function handleGetTurns(res: ServerResponse, walletDir: string): Promise<void> {
  const { turns, captureInspection } = await inspectDashboardTurns(walletDir)
  sendInspectionHeaders(res, captureInspection)
  sendJson(res, 200, turns)
}

async function handleGetTurn(res: ServerResponse, walletDir: string, id: string): Promise<void> {
  const { turns, captureInspection } = await inspectDashboardTurns(walletDir)
  sendInspectionHeaders(res, captureInspection)
  const matches = turns.filter((turn) => turn.id === id)
  // Do not pick arbitrary bytes when duplicated IDs name different retained files.
  if (matches.length > 1) {
    sendJson(res, 409, { error: 'Turn identity is ambiguous', code: 'turn_identity_ambiguous' })
  } else if (matches[0]) {
    sendJson(res, 200, matches[0])
  } else if (!captureInspection.complete) {
    sendJson(res, 503, {
      error: 'Turn inspection is incomplete',
      code: 'turn_inspection_incomplete',
    })
  } else {
    sendJson(res, 404, { error: 'Turn not found' })
  }
}

async function handleGetProfile(res: ServerResponse, walletDir: string): Promise<void> {
  try {
    const content = await readFile(join(walletDir, 'profile.md'), 'utf8')
    sendJson(res, 200, { content })
  } catch {
    sendJson(res, 200, { content: '' })
  }
}

async function getTurnStats(walletDir: string): Promise<{
  turnCount: number
  sessionCount: number
  lastCaptureAt: string | null
  userRecordsCount: number
  retainedTurnCount: number
  captureCounts: Record<InspectedTurn['capture']['state'], number>
  captureInspection: CaptureReadbackCoverage
}> {
  const { turns, captureInspection } = await inspectDashboardTurns(walletDir)
  const sessions = new Set<string>()
  let userRecordsCount = 0
  let lastCaptureAt: string | null = null
  const captureCounts = {
    verified_complete: 0,
    pending: 0,
    corrupt: 0,
    legacy_unknown: 0,
    unverified: 0,
  }
  for (const turn of turns) {
    captureCounts[turn.capture.state]++
    if (turn.capture.state !== 'verified_complete') continue
    // Native sessions span capture events. Vendor namespaces must not collide.
    sessions.add(
      JSON.stringify([
        turn.tool,
        turn.sourceSessionId === undefined ? 'engine' : 'source',
        turn.sourceSessionId ?? turn.sessionId,
      ]),
    )
    if (turn.userRecorded === true || turn.tool === 'user-recorded') userRecordsCount++
    const timestamp = new Date(turn.timestamp).toISOString()
    if (lastCaptureAt === null || timestamp > lastCaptureAt) lastCaptureAt = timestamp
  }
  return {
    turnCount: captureCounts.verified_complete,
    sessionCount: sessions.size,
    lastCaptureAt,
    userRecordsCount,
    retainedTurnCount: turns.length,
    captureCounts,
    captureInspection,
  }
}

async function getLastExtractionAt(walletDir: string): Promise<string | null> {
  try {
    const raw = await readFile(join(walletDir, '.extraction-state.json'), 'utf8')
    const parsed = JSON.parse(raw) as { lastRunAt?: unknown }
    return typeof parsed.lastRunAt === 'string' ? parsed.lastRunAt : null
  } catch {
    return null
  }
}

async function handleGetStatus(res: ServerResponse, deps: ApiDeps): Promise<void> {
  const config = deps.config
  const [turnStats, lastExtractionAt] = await Promise.all([
    getTurnStats(config.walletDir),
    getLastExtractionAt(config.walletDir),
  ])
  // D2 visibility: fail-open hides slow recalls from the user; the daemon counts
  // them here so a silent "no memory" streak is diagnosable (see dhakira doctor).
  const retrieval = getRetrievalMetrics()
  const privacy = await privacyObservation(privacyOwner(deps))
  sendJson(res, 200, {
    walletDir: config.walletDir,
    incognito: config.incognito,
    ...privacy,
    toolCount: config.tools.length,
    ...turnStats,
    lastExtractionAt,
    recallCount: retrieval.recallCount,
    recallTimeouts: retrieval.recallTimeouts,
    lastRecallTimeoutAt: retrieval.lastRecallTimeoutAt,
    lastRecallMs: retrieval.lastRecallMs,
    maxRecallMs: retrieval.maxRecallMs,
    modelsResident: config.retrieval.modelsResident,
  })
}

function recordRequestOwner(req: IncomingMessage, res: ServerResponse, deps: ApiDeps): WalletRuntime {
  const owner = privacyOwner(deps)
  try {
    if (!owner || currentWalletRuntime() !== owner || owner.status().phase !== 'open' ||
      (req.destroyed && !req.complete) || res.destroyed || res.writableEnded)
      throw new OwnerRecordError('owner_required')
    owner.assertCurrentActivity()
    return owner
  } catch { throw new OwnerRecordError('owner_required') }
}
function recordFailure(res: ServerResponse, error: unknown, eventId?: string, entered = false): void {
  if (res.destroyed || res.writableEnded || res.headersSent) return
  if (error instanceof RequestBodyError) {
    sendBodyFailure(res, error, { ok: false, code: 'invalid_input' })
    return
  }
  const code = entered ? 'record_unconfirmed' : error instanceof SyntaxError ? 'invalid_input' :
    error instanceof OwnerRecordError ? error.code : 'unavailable'
  const status = code === 'invalid_input' ? 400 :
    ['stale_revision', 'record_ack_required', 'record_conflict'].includes(code) ? 409 : 503
  sendJson(res, status, { ok: false, code, ...(eventId ? { eventId } : {}),
    error: status === 400 ? 'Check the exact record input and identifiers.' :
      'Record unavailable or unconfirmed. Inspect this event before choosing any further action.' })
}
async function handlePostRecord(
  req: IncomingMessage, res: ServerResponse, deps: ApiDeps, preview = false,
): Promise<void> {
  let eventId: string | undefined
  let entered = false
  const client = req.headers[DHAKIRA_CLIENT_HEADER]
  if (client !== 'dashboard' && client !== 'cli') {
    sendJson(res, 403, { ok: false, error: 'Local record requires the dashboard or CLI.' })
    return
  }
  try {
    if (new URL(req.url ?? '/', 'http://localhost').search) throw new OwnerRecordError('invalid_input')
    const raw: unknown = JSON.parse(await readBody(req))
    const input = parseOwnerRecordInput(raw)
    eventId = input.eventId
    if (preview && input.privacyAcknowledgment) throw new OwnerRecordError('invalid_input')
    // A1 owns body lifetime. Recheck actual activity/phase/connection after it awaits.
    const owner = recordRequestOwner(req, res, deps)
    if (preview) {
      const value = await previewOwnerRecord(owner, input)
      recordRequestOwner(req, res, deps)
      sendJson(res, 200, value)
      return
    }
    const checked = await checkOwnerRecordInput(owner, input)
    eventId = checked.eventId
    recordRequestOwner(req, res, deps)
    entered = true
    const result = await recordTurn(deps.config.walletDir, input.content, {
      store: deps.store, incognito: deps.config.incognito, eventId,
      ...(input.privacyAcknowledgment ? { privacyAcknowledgment: input.privacyAcknowledgment } : {}),
      // Do not forward the automatic authorizer, deferred index or discovery callback.
      capture: { authorize: () => assertWalletRuntimeActivity(deps.config.walletDir),
        ...(deps.capture?.afterOutput ? { afterOutput: deps.capture.afterOutput } : {}) },
    })
    if (!result.ok || !confirmedOwnerRecord(result.value, eventId)) {
      recordFailure(res, undefined, eventId, true)
      return
    }
    if (res.destroyed || res.writableEnded) return
    sendJson(res, 200, { ok: true, turnPair: result.value, submitted: {
      eventId, normalizedContentDigest: checked.normalizedContentDigest,
      acknowledgedPrivacyRevision: input.privacyAcknowledgment?.privacyRevision ?? null,
    } })
  } catch (error) {
    recordFailure(res, error, eventId ?? (error instanceof OwnerRecordError ? error.eventId : undefined), entered)
  }
}
async function handleRecordInspection(req: IncomingMessage, res: ServerResponse, deps: ApiDeps, id: string): Promise<void> {
  let eventId: string | undefined
  try {
    if (new URL(req.url ?? '/', 'http://localhost').search) throw new OwnerRecordError('invalid_input')
    eventId = ownerRecordEventId(id)
    const result = await inspectOwnerRecord(recordRequestOwner(req, res, deps), eventId)
    recordRequestOwner(req, res, deps)
    sendJson(res, 200, result)
  } catch (error) { recordFailure(res, error, eventId) }
}

async function handleSearch(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ApiDeps,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const rawQuery = url.searchParams.get('q') ?? ''
  const query = normalizeRecallQuery(rawQuery)
  if (query === null) {
    sendJson(res, 400, {
      error: rawQuery.trim()
        ? 'Search query exceeds the supported size'
        : 'q parameter is required',
    })
    return
  }

  const parsedLimit = Number.parseInt(url.searchParams.get('limit') ?? '', 10)
  const limit = Number.isNaN(parsedLimit) ? 10 : Math.min(50, Math.max(1, parsedLimit))
  const result = await searchTurns(deps.store, { query, limit })
  if (!result.ok) {
    log.error('Dashboard search failed', { failureClass: 'search_unavailable' })
    sendJson(res, 500, {
      code: 'search_unavailable',
      error: 'Search results could not be confirmed.',
    })
    return
  }

  sendJson(res, 200, { results: result.value })
}

async function handlePostExtract(res: ServerResponse, deps: ApiDeps): Promise<void> {
  if (extractionMode(deps.config.extraction) === 'off') {
    sendJson(res, 409, {
      ok: false,
      code: 'extraction_disabled',
      error: 'Fact extraction is off. Check your extraction settings and restart Dhakira.',
    })
    return
  }
  const result = await runExtraction(deps.config.walletDir, deps.store, deps.config.extraction)
  if (!result.ok) {
    sendJson(res, 500, {
      ok: false,
      code: 'extraction_unconfirmed',
      error: 'Extraction did not complete. Inspect its operation state before retrying.',
    })
    return
  }

  sendJson(res, 200, { ok: true, stats: result.value })
}

/**
 * Defensively coerce an incoming `messages` value into NormalizedMessage[].
 * Reject a malformed batch as a whole. Dropping a user row could pair an older
 * question with the newer question's answer and fabricate durable evidence.
 */
function normalizeIngestMessages(value: unknown): NormalizedMessage[] | null {
  if (!Array.isArray(value)) return null
  const out: NormalizedMessage[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return null
    const { role, content } = item as Record<string, unknown>
    if (
      (role === 'user' || role === 'assistant' || role === 'system') &&
      typeof content === 'string'
    ) {
      out.push({ role, content })
    } else {
      return null
    }
  }
  return out
}

function isUnsafeIngestTool(tool: string): boolean {
  return tool.includes('..') || tool.includes('/') || tool.includes('\\')
}

/**
 * POST /api/ingest — the generic capture verb. Runs the full hygiene chain via
 * ingestTrace (classify+sanitize+gate ALWAYS run). Honors incognito at the daemon
 * edge (mirrors how the proxy server gates capture). Localhost-only (the dashboard
 * server binds 127.0.0.1). Fail-safe on malformed bodies (400, never throws).
 */
async function handleIngest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ApiDeps,
): Promise<void> {
  let bodyRaw: string
  try {
    bodyRaw = await readBody(req)
  } catch (error) {
    sendBodyFailure(res, error, {
      ok: false,
      captured: false,
      turnPairs: 0,
      reason: 'unreadable_body',
    })
    return
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(bodyRaw)
  } catch {
    sendJson(res, 400, { ok: false, captured: false, turnPairs: 0, reason: 'invalid_json' })
    return
  }

  const body = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<
    string,
    unknown
  >
  for (const key of ['model', 'projectId', 'cwd', 'sessionId', 'turnId', 'eventId']) {
    if (body[key] !== undefined && typeof body[key] !== 'string') {
      sendJson(res, 400, {
        ok: false,
        captured: false,
        turnPairs: 0,
        reason: `invalid_body: ${key} must be a string`,
      })
      return
    }
  }

  const tool = typeof body.tool === 'string' ? body.tool : ''
  const messages = normalizeIngestMessages(body.messages)
  if (messages === null || tool.length === 0) {
    sendJson(res, 400, {
      ok: false,
      captured: false,
      turnPairs: 0,
      reason: 'invalid_body: expected messages[] and tool',
    })
    return
  }
  if (isUnsafeIngestTool(tool)) {
    sendJson(res, 400, {
      ok: false,
      captured: false,
      turnPairs: 0,
      reason: 'invalid_body: tool must not contain path separators or ..',
    })
    return
  }

  // Honor incognito: skip capture entirely (no write), same intent as the proxy
  // server not invoking captureConversation when incognito is on.
  if (deps.config.incognito) {
    sendJson(res, 200, { ok: true, captured: false, turnPairs: 0, reason: 'incognito' })
    return
  }

  const result = await ingestTrace(deps, {
    messages,
    tool,
    model: typeof body.model === 'string' ? body.model : undefined,
    projectId: typeof body.projectId === 'string' ? body.projectId : undefined,
    cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
    sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
    turnId: typeof body.turnId === 'string' ? body.turnId : undefined,
    eventId: typeof body.eventId === 'string' ? body.eventId : undefined,
  })
  sendJson(res, 200, result)
}

/**
 * POST /api/recall — the generic inject verb. Wraps recallOnce (CP1) and returns
 * the composed injection text for an adapter to deliver however it likes (Claude
 * Code hook → additionalContext, etc). Localhost-only (the dashboard server binds
 * 127.0.0.1). Fail-safe on malformed bodies (400, never throws).
 *
 * projectId resolution is the SAME ladder as /api/ingest (resolveIngestProjectId:
 * explicit id → cwd sniff (local git read, never network) → 'global'). An adapter
 * sends the SAME { projectId?, cwd? } signal to both verbs, so what it captures and
 * what it recalls scope to one project. The resolved id is passed to recallOnce as
 * an explicit projectId, so recall never needs the proxy's request-sniff path.
 */
async function handleRecall(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ApiDeps,
): Promise<void> {
  let bodyRaw: string
  try {
    bodyRaw = await readBody(req)
  } catch (error) {
    sendBodyFailure(res, error, {
      text: null,
      turnCount: 0,
      projectId: 'global',
      reason: 'unreadable_body',
    })
    return
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(bodyRaw)
  } catch {
    sendJson(res, 400, { text: null, turnCount: 0, projectId: 'global', reason: 'invalid_json' })
    return
  }

  const body = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<
    string,
    unknown
  >
  const query = normalizeRecallQuery(body.query)
  if (query === null) {
    sendJson(res, 400, {
      text: null,
      turnCount: 0,
      projectId: 'global',
      reason: 'invalid_query',
    })
    return
  }

  // Honor incognito on the INJECT side too (v0.3.1, audit D3). "Incognito" means
  // Dhakira is out of the loop entirely — no capture AND no injection — exactly as
  // the proxy path behaves. Before this, hooks still injected memory in incognito.
  if (deps.config.incognito) {
    sendJson(res, 200, { text: null, turnCount: 0, projectId: 'global', reason: 'incognito' })
    return
  }

  const scope = await resolveHttpRecallScope(body)
  if (!scope) {
    sendJson(res, 400, {
      text: null,
      turnCount: 0,
      projectId: 'global',
      reason: 'invalid_metadata',
    })
    return
  }
  const denied = recallDenial(scope.projectId)
  const result = await recallOnce(deps, { query, ...scope })
  await deliverHttpRecall(res, takePreparedRecall(result), denied)
}

export interface ApiDeps {
  config: WalletConfig
  store: QMDStore
  /** Real stores derive their owner; explicit injection also supports wrapped stores. */
  runtime?: WalletRuntime
  capture?: CaptureIntegration
}

type RouteHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>

function buildRoutes(deps: ApiDeps): Map<string, RouteHandler> {
  const routes = new Map<string, RouteHandler>()
  const config = deps.config
  const w = config.walletDir

  routes.set('GET /api/turns', (_, res) => handleGetTurns(res, w))
  routes.set('GET /api/profile', (_, res) => handleGetProfile(res, w))
  routes.set('GET /api/status', (_, res) => handleGetStatus(res, deps))
  routes.set('POST /api/record', (req, res) => handlePostRecord(req, res, deps))
  routes.set('POST /api/record/preview', (req, res) => handlePostRecord(req, res, deps, true))
  routes.set('GET /api/search', (req, res) => handleSearch(req, res, deps))
  routes.set('POST /api/extract', (_, res) => handlePostExtract(res, deps))
  routes.set('POST /api/ingest', (req, res) => handleIngest(req, res, deps))
  routes.set('POST /api/recall', (req, res) => handleRecall(req, res, deps))

  return routes
}

function privacyOwner(deps: ApiDeps): WalletRuntime | undefined {
  const owner = deps.runtime ?? getStoreRuntime(deps.store)
  return isOwnerPrivacyMirrorBound(deps.config, owner) ? owner : undefined
}

async function dispatchApiRequest(
  deps: ApiDeps,
  routes: Map<string, RouteHandler>,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = (req.url ?? '/').split('?')[0] ?? '/'
  const method = req.method ?? 'GET'
  const owner = privacyOwner(deps)
  if (await handleOwnerPrivacyApi(req, res, owner)) return
  if (await handleLifecycleApi(req, res, deps.config.walletDir, owner)) return
  const route = routes.get(`${method} ${url}`)
  if (route) return route(req, res)
  const record = /^\/api\/record\/events\/([^/]+)$/.exec(url)
  if (record?.[1] && method === 'GET') return handleRecordInspection(req, res, deps, record[1])
  const turn = /^\/api\/turns\/([^/]+)$/.exec(url)
  if (turn?.[1] && method === 'GET') return handleGetTurn(res, deps.config.walletDir, turn[1])
  sendJson(res, 404, { error: 'Not found' })
}
async function runOwnedApi(
  deps: ApiDeps,
  res: ServerResponse,
  dispatch: () => Promise<void>,
): Promise<void> {
  const runtime = deps.runtime ?? getStoreRuntime(deps.store)
  try {
    // Real production stores/servers supply an owner. Injected test/custom
    // backends without one are not evidence of maintenance-safe ownership.
    if (runtime) await withWalletActivity(deps.config.walletDir, 'api:request', dispatch, runtime)
    else await dispatch()
  } catch (error) {
    if (!(error instanceof WalletRuntimeError)) throw error
    if (!res.headersSent)
      sendJson(res, 503, {
        ok: false,
        code: error.code,
        error: 'Wallet operation unavailable or unconfirmed. Inspect its state before retrying.',
      })
  }
}
export function createApiHandler(
  deps: ApiDeps,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const routes = buildRoutes(deps)
  return async (req, res) => {
    const method = req.method ?? 'GET'
    const denied =
      method === 'GET' || method === 'HEAD'
        ? requestGuard(req, deps.config.dashboard.port)
        : mutationGuard(req, deps.config.dashboard.port)
    if (denied) {
      log.warn('Rejected API request', { reason: denied.error })
      sendJson(res, denied.status, { ok: false, error: denied.error })
      return
    }
    await runOwnedApi(deps, res, () => dispatchApiRequest(deps, routes, req, res))
  }
}
