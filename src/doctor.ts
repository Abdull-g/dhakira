// `dhakira doctor` — measure one representative recall against the 1.5 s hook
// budget and say PASS or WARN in plain words (D2, v0.3.1).
//
// Why this exists: the hook adapters fail open. A slow daemon does not produce an
// error the user can see — it produces "Claude just didn't remember". This check
// makes latency a first-class, measurable thing.
//
// NO NETWORK: the only I/O is (a) loopback HTTP to the user's OWN running daemon,
// which is the most faithful measurement of what a hook experiences, or (b) when
// the daemon is not running, an in-process search over the wallet. In case (b)
// hybrid search is attempted ONLY if QMD's models are already on disk — otherwise
// QMD would start downloading ~2 GB, which a diagnostic must never do.
//
// Engine-side module: imports retrieval + config only (Standing Order #7).

import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import type { QMDStore } from '@tobilu/qmd'

import type { WalletConfig } from './config/schema.js'
import { getRetrievalMetrics, type RetrievalMetrics } from './retrieval/metrics.js'
import { QMDBackend } from './retrieval/qmd-backend.js'
import { rankCandidates } from './retrieval/ranker.js'
import { HYBRID_DEADLINE_MS, searchTurns } from './retrieval/search.js'
import { createWalletStore } from './retrieval/store.js'

type Result<T> = import('./proxy/types.js').Result<T>

/** Mirrors src/hooks/shared-adapter.ts DEFAULT_TIMEOUT_MS — the product promise. */
export const HOOK_BUDGET_MS = 1500

/** A query shaped like what a hook sends: a real question about past work. */
export const REPRESENTATIVE_QUERY = 'what did we decide about the architecture of this project'

export type RecallPath =
  | 'daemon' // measured through the running daemon's /api/recall (what a hook sees)
  | 'hybrid' // legacy diagnostic label; not inferred merely from a search succeeding
  | 'retrieval-only' // in-process candidates; actual retrieval mode/delivery not established
  | 'bm25-deadline' // in-process hybrid missed the deadline; BM25 served
  | 'bm25-only' // in-process BM25 only — models not on disk, hybrid not attempted
  | 'error'
  | 'disabled' // incognito: no wallet lookup or recall was attempted

export interface DoctorReport {
  hookBudgetMs: number
  hybridDeadlineMs: number
  daemonRunning: boolean
  modelsPresent: boolean
  modelsResident: boolean
  recall: {
    path: RecallPath
    measuredMs: number
    turnCount: number
    claimCount?: number
    error?: string
    reason?: 'incognito' | 'empty' | 'needs-review' | 'scope-unknown'
  }
  /** Daemon-side counters when the daemon answered; null otherwise. */
  daemonMetrics: Pick<
    RetrievalMetrics,
    'recallCount' | 'recallTimeouts' | 'lastRecallTimeoutAt' | 'maxRecallMs'
  > | null
  verdict: 'pass' | 'warn'
  notes: string[]
}

export interface DoctorDeps {
  config: WalletConfig
  /** Loopback fetch to the daemon. Injectable so tests never open sockets. */
  fetchImpl?: typeof fetch
  /** Whether QMD's three search models are already on disk. */
  modelsPresent?: () => boolean
  /** Store opener for the in-process path. */
  openStore?: (walletDir: string) => Promise<Result<QMDStore>>
  /** Clock, for deterministic tests. */
  now?: () => number
  /** Project context for the diagnostic query, resolved locally by the daemon. */
  cwd?: string
}

/**
 * QMD 2.0.1 caches models under ~/.cache/qmd/models (llm.js MODEL_CACHE_DIR) as
 * `hf_<owner>_<file>.gguf`; a partial download carries a `.ipull` suffix. All
 * three (query-expansion, embedding, reranker) must be complete for hybrid
 * search to run without downloading.
 */
export function defaultModelsPresent(
  cacheDir = join(homedir(), '.cache', 'qmd', 'models'),
): boolean {
  let files: string[]
  try {
    files = readdirSync(cacheDir)
  } catch {
    return false
  }
  const complete = files.filter((f) => f.endsWith('.gguf'))
  const has = (needle: string): boolean => complete.some((f) => f.includes(needle))
  return has('query-expansion') && has('embeddinggemma') && has('reranker')
}

async function daemonStatus(
  baseUrl: string,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetchImpl(`${baseUrl}/api/status`, {
      signal: AbortSignal.timeout(HOOK_BUDGET_MS),
    })
    if (!res.ok) return null
    const body: unknown = await res.json()
    return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : null
  } catch {
    return null
  }
}

async function measureViaDaemon(
  baseUrl: string,
  fetchImpl: typeof fetch,
  now: () => number,
  cwd: string,
): Promise<{
  measuredMs: number
  turnCount: number
  claimCount?: number
  error?: string
  reason?: 'incognito' | 'empty' | 'needs-review' | 'scope-unknown'
}> {
  const started = now()
  try {
    const res = await fetchImpl(`${baseUrl}/api/recall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Dhakira-Client': 'cli' },
      body: JSON.stringify({ query: REPRESENTATIVE_QUERY, tool: 'doctor', cwd }),
      // Deliberately generous: we want the TRUE latency, not the hook's abort.
      signal: AbortSignal.timeout(HOOK_BUDGET_MS * 10),
    })
    if (!res.ok) return { measuredMs: now() - started, turnCount: 0, error: `HTTP ${res.status}` }
    const body: unknown = await res.json()
    const measuredMs = now() - started
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { measuredMs, turnCount: 0, error: 'Invalid recall response' }
    }
    const result = body as Record<string, unknown>
    if (result.reason === 'incognito') return { measuredMs, turnCount: 0, reason: 'incognito' }
    const hasText = typeof result.text === 'string' && result.text.trim().length > 0
    const count = result.turnCount
    const turnCount =
      hasText && typeof count === 'number' && Number.isInteger(count) && count > 0 ? count : 0
    const receipt = result.receipt && typeof result.receipt === 'object'
      ? result.receipt as Record<string, unknown> : {}
    const ids = receipt.includedClaimIds
    const claimCount = hasText && Array.isArray(ids) && ids.length <= 128 && ids.every((id) => typeof id === 'string')
      ? new Set(ids).size : 0
    let reason: 'empty' | 'needs-review' | 'scope-unknown' | undefined
    if (result.policyStatus === 'needs-review' || result.reason === 'policy_needs_review') reason = 'needs-review'
    else if (result.reason === 'scope-unknown' || result.reason === 'scope_unknown') reason = 'scope-unknown'
    else if (turnCount + claimCount === 0) reason = 'empty'
    return { measuredMs, turnCount, claimCount, ...(reason ? { reason } : {}) }
  } catch (err) {
    return {
      measuredMs: now() - started,
      turnCount: 0,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

async function measureInProcess(
  deps: Required<Pick<DoctorDeps, 'config' | 'openStore' | 'now'>>,
  modelsPresent: boolean,
): Promise<{ path: RecallPath; measuredMs: number; turnCount: number; error?: string }> {
  const storeResult = await deps.openStore(deps.config.walletDir)
  if (!storeResult.ok) {
    return { path: 'error', measuredMs: 0, turnCount: 0, error: storeResult.error.message }
  }
  const store = storeResult.value
  const started = deps.now()
  try {
    if (!modelsPresent) {
      // Never trigger a model download from a diagnostic: BM25 only.
      const backend = new QMDBackend(store)
      const raw = await backend.searchLex(REPRESENTATIVE_QUERY, { collection: 'turns', limit: 16 })
      const ranked = rankCandidates(raw, { query: REPRESENTATIVE_QUERY, limit: 8 })
      return { path: 'bm25-only', measuredMs: deps.now() - started, turnCount: ranked.length }
    }
    const before = getRetrievalMetrics().recallTimeouts
    const result = await searchTurns(store, { query: REPRESENTATIVE_QUERY, limit: 8 })
    const measuredMs = deps.now() - started
    if (!result.ok) return { path: 'error', measuredMs, turnCount: 0, error: result.error.message }
    const deadlineHit = getRetrievalMetrics().recallTimeouts > before
    return {
      path: deadlineHit ? 'bm25-deadline' : 'retrieval-only',
      measuredMs,
      turnCount: result.value.length,
    }
  } finally {
    try {
      await store.close()
    } catch {
      // best effort
    }
  }
}

function blockedReport(config: WalletConfig, modelsPresent: boolean): DoctorReport | null {
  const { host } = config.dashboard
  const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host.toLowerCase())
  if (config.incognito || !loopback) {
    return {
      hookBudgetMs: HOOK_BUDGET_MS,
      hybridDeadlineMs: HYBRID_DEADLINE_MS,
      daemonRunning: false,
      modelsPresent,
      modelsResident: config.retrieval.modelsResident,
      recall: config.incognito
        ? { path: 'disabled', measuredMs: 0, turnCount: 0, reason: 'incognito' }
        : {
            path: 'error',
            measuredMs: 0,
            turnCount: 0,
            error: 'Doctor only contacts a loopback dashboard',
          },
      daemonMetrics: null,
      verdict: 'warn',
      notes: [
        config.incognito
          ? 'Incognito is enabled. Recall was not attempted; disable it deliberately before a capture/recall check.'
          : 'Remote dashboard configuration was not contacted. Use a loopback endpoint.',
      ],
    }
  }
  return null
}

function daemonRecallPath(measured: { error?: string; reason?: string }): RecallPath {
  if (measured.error) return 'error'
  if (measured.reason === 'incognito') return 'disabled'
  return 'daemon'
}

function snapshotDaemonMetrics(status: Record<string, unknown>): DoctorReport['daemonMetrics'] {
  return {
    recallCount: numberOr(status.recallCount, 0),
    recallTimeouts: numberOr(status.recallTimeouts, 0),
    lastRecallTimeoutAt:
      typeof status.lastRecallTimeoutAt === 'string' ? status.lastRecallTimeoutAt : null,
    maxRecallMs: typeof status.maxRecallMs === 'number' ? status.maxRecallMs : null,
  }
}

/**
 * Run the doctor check. Prefers the running daemon (hook's-eye view); falls back
 * to an in-process measurement. Never throws.
 */
async function runDoctorChecks(deps: DoctorDeps): Promise<DoctorReport> {
  const fetchImpl = deps.fetchImpl ?? fetch
  const now = deps.now ?? Date.now
  const modelsPresent = (deps.modelsPresent ?? defaultModelsPresent)()
  const openStore =
    deps.openStore ??
    ((walletDir: string) => createWalletStore(walletDir, { modelsResident: false }))
  const { host, port } = deps.config.dashboard
  const blocked = blockedReport(deps.config, modelsPresent)
  if (blocked) return blocked
  const baseUrl = `http://${host === '::1' ? '[::1]' : host}:${port}`
  const notes: string[] = []

  const status = await daemonStatus(baseUrl, fetchImpl)
  const daemonRunning = status !== null

  let recall: DoctorReport['recall']
  let daemonMetrics: DoctorReport['daemonMetrics'] = null
  if (daemonRunning) {
    const measured =
      status.incognito === true
        ? { measuredMs: 0, turnCount: 0, reason: 'incognito' as const }
        : await measureViaDaemon(baseUrl, fetchImpl, now, deps.cwd ?? process.cwd())
    recall = {
      path: daemonRecallPath(measured),
      ...measured,
    }
    // Take counters after the measurement, so this recall is not omitted.
    const latest = (await daemonStatus(baseUrl, fetchImpl)) ?? status
    daemonMetrics = snapshotDaemonMetrics(latest)
  } else {
    notes.push(
      'Daemon not running or unreachable — measured candidates in-process.',
    )
    recall = await measureInProcess({ config: deps.config, openStore, now }, modelsPresent)
  }

  const partial = {
    hookBudgetMs: HOOK_BUDGET_MS,
    hybridDeadlineMs: HYBRID_DEADLINE_MS,
    daemonRunning,
    modelsPresent,
    modelsResident: deps.config.retrieval.modelsResident,
    recall,
    daemonMetrics,
  }
  notes.push(...explain(partial))
  return { ...partial, verdict: judge(partial), notes }
}

/** Report infrastructure failures as diagnostics rather than throwing from the CLI. */
export async function runDoctor(deps: DoctorDeps): Promise<DoctorReport> {
  try {
    return await runDoctorChecks(deps)
  } catch {
    return {
      hookBudgetMs: HOOK_BUDGET_MS,
      hybridDeadlineMs: HYBRID_DEADLINE_MS,
      daemonRunning: false,
      modelsPresent: false,
      modelsResident: deps.config.retrieval.modelsResident,
      recall: {
        path: 'error',
        measuredMs: 0,
        turnCount: 0,
        error: 'Diagnostic could not complete',
      },
      daemonMetrics: null,
      verdict: 'warn',
      notes: [
        'Diagnostic infrastructure failed; model readiness and recall were not verified. No success is claimed.',
      ],
    }
  }
}

type Findings = Omit<DoctorReport, 'verdict' | 'notes'>

/** A diagnostic pass requires evidence, not merely a fast HTTP 200 or empty result. */
function judge(f: Findings): DoctorReport['verdict'] {
  const withinBudget = f.recall.measuredMs < HOOK_BUDGET_MS
  const healthyPath = f.recall.path === 'daemon'
  // Cache files are neither necessary for lexical evidence nor proof of active models.
  return withinBudget && healthyPath && !f.recall.error && !f.recall.reason &&
    f.recall.turnCount + (f.recall.claimCount ?? 0) > 0
    ? 'pass'
    : 'warn'
}

/** Human-readable reasons behind the verdict — every WARN has at least one. */
function explain(f: Findings): string[] {
  const notes: string[] = [
    'This is a single-query diagnostic, not proof of correct or useful cross-tool memory. Verify the returned sources in a capture/recall workflow.',
  ]
  if (!f.daemonRunning && f.recall.path !== 'error' && f.recall.path !== 'disabled') {
    notes.push(
      'In-process results are retrieved candidates only. Current-policy composition and adapter delivery were not tested, so this path cannot PASS.',
    )
  }
  if (f.recall.reason === 'needs-review') {
    notes.push('Verified recall needs owner policy review. Open Connections & privacy in the dashboard; no legacy content is silently approved.')
  }
  if (f.recall.reason === 'scope-unknown') {
    notes.push('No project scope was established. Run the check inside the project used by your connected tool.')
  }
  if (f.recall.path === 'disabled') {
    notes.push('Incognito is enabled on the daemon; no memory was requested.')
  } else if (f.recall.turnCount + (f.recall.claimCount ?? 0) === 0 && !f.recall.error) {
    notes.push(
      'No conversation evidence was returned. An empty or unrelated wallet can answer quickly without demonstrating working recall.',
    )
  }
  if (!f.modelsPresent) {
    notes.push(
      'Some optional search models are not downloaded or were not detected. Keyword recall can work without them.',
    )
  }
  if (f.recall.path === 'bm25-deadline') {
    notes.push(
      `Hybrid search missed the ${HYBRID_DEADLINE_MS} ms daemon deadline; BM25 fallback was attempted. Cold models, query work or load can cause this; model residency alone does not prove the problem is one-time.`,
    )
  }
  if (f.daemonMetrics && f.daemonMetrics.recallTimeouts > 0) {
    const last = f.daemonMetrics.lastRecallTimeoutAt
    notes.push(
      `The daemon attempted BM25 on ${f.daemonMetrics.recallTimeouts} of ${f.daemonMetrics.recallCount} recalls after the hybrid deadline${last ? ` (last: ${last})` : ''}.`,
    )
  }
  if (!f.modelsResident) {
    notes.push(
      'retrieval.modelsResident is false. This setting is a preference, not evidence of which search path ran.',
    )
  }
  if (f.recall.error) notes.push(`Recall failed: ${f.recall.error}`)
  if (f.recall.measuredMs >= HOOK_BUDGET_MS) {
    notes.push(
      `Measured ${f.recall.measuredMs} ms exceeds the ${HOOK_BUDGET_MS} ms hook budget — hooks would have aborted (fail-open) and injected nothing.`,
    )
  }
  return notes
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' ? value : fallback
}
