// Retrieval LOAD path (OPEN): backend plumbing + turn-pair parsing.
// QMD-free — talks only to the RetrievalBackend seam.
import { parseTurnPairFromBody } from '../capture/canonical-capture-codecs.js'

export {
  parseTurnPairFromBody,
  type RoleSection,
  readRoleSections,
} from '../capture/canonical-capture-codecs.js'

import { CaptureEligibilityReader } from '../capture/eligibility.js'
import { currentWalletRuntime, type WalletRuntime } from '../store/wallet-runtime.js'
import { createLogger } from '../utils/logger.js'
import type { RawCandidate, RetrievalBackend } from './backend.js'

/** An index body is a hint: known declared outputs cannot fall back to legacy. */
export async function committedTurnBody(
  walletDir: string | undefined,
  body: string,
  expectedRelativePath?: string,
): Promise<boolean> {
  return createTurnBodyVerifier(walletDir)(body, expectedRelativePath)
}

/** Operation-local only; no receipt/verdict cache and no cross-wallet state. */
export function createTurnBodyVerifier(walletDir: string | undefined) {
  const reader = new CaptureEligibilityReader(walletDir)
  return async (body: string, expectedRelativePath?: string): Promise<boolean> => {
    const eligibility = await reader.inspect(body, 'turn', expectedRelativePath)
    if (eligibility.status === 'legacy') return true // ordinary parser/ranker still applies
    return eligibility.status === 'committed' && parseTurnPairFromBody(body) !== null
  }
}
async function committedCandidates(
  walletDir: string | undefined,
  candidates: RawCandidate[],
): Promise<RawCandidate[]> {
  const verify = createTurnBodyVerifier(walletDir)
  const verified: RawCandidate[] = []
  // Full ledger receipts may each retain bounded but large plans. Do not fan out
  // all candidate proofs concurrently or multiply reverse inventories per hit.
  for (const candidate of candidates) if (await verify(candidate.body)) verified.push(candidate)
  return verified.length === candidates.length ? candidates : verified
}

/** One actual hybrid operation per runtime, with no waiting queue. This is a
 * structural safety bound, not a latency claim or machine-tuned setting. */
export const MAX_RUNTIME_HYBRID_JOBS = 1
const hybridSlots = new WeakMap<WalletRuntime, { reported: boolean }>()
function admitHybrid(
  runtime: WalletRuntime | undefined,
  start: () => Promise<RawCandidate[]>,
  saturated: (first: boolean) => void,
): Promise<RawCandidate[]> | undefined {
  if (!runtime) return start() // Explicit unowned/injected backend compatibility.
  const occupied = hybridSlots.get(runtime)
  if (occupied) {
    const first = !occupied.reported
    occupied.reported = true
    saturated(first)
    return undefined
  }
  const slot = { reported: false }
  hybridSlots.set(runtime, slot)
  // Start/reserve the registered child synchronously, before its first await.
  const task = start()
  const release = (): void => {
    if (hybridSlots.get(runtime) === slot) hybridSlots.delete(runtime)
  }
  void task.then(release, release)
  return task
}

export interface LoadCandidatesOptions {
  /**
   * Daemon-side deadline (ms) for the hybrid search. When it fires, BM25
   * (`searchLex`) is served immediately and the hybrid search is left running in
   * the background (it warms the models for the next call). Undefined = no
   * deadline (wait for hybrid).
   */
  deadlineMs?: number
  /** Called once if the deadline fires (telemetry). */
  onDeadline?: () => void
  /** Immediate lexical fallback due to an occupied runtime hybrid slot; NOT a timeout. */
  onSaturated?: () => void
}

/** Sentinel returned by the race when the deadline wins. */
const DEADLINE: unique symbol = Symbol('hybrid-deadline')

function raceDeadline<T>(promise: Promise<T>, ms: number): Promise<T | typeof DEADLINE> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(DEADLINE), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err: unknown) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

/**
 * Load raw candidates from the backend.
 *
 * Order of preference (v0.3.1, audit D2 + defect #13):
 *   1. hybrid search (BM25 + vector + rerank) when it answers in time with hits;
 *   2. BM25 (`searchLex`) when hybrid
 *      a. misses the daemon deadline (cold models — hybrid keeps running in the
 *         background so the NEXT call is warm),
 *      b. returns EMPTY but successful (previously returned as the final answer;
 *         BM25 hits were the hybrid seed set, so this can never add noise), or
 *      c. throws (models unavailable).
 * Never throws for a hybrid failure; a BM25 failure propagates to searchTurns.
 */
export async function loadCandidates(
  backend: RetrievalBackend,
  query: string,
  fetchLimit: number,
  options: LoadCandidatesOptions = {},
): Promise<RawCandidate[]> {
  const logger = createLogger('retrieval')
  const runtime = currentWalletRuntime()
  const tracked = (kind: string, work: () => Promise<RawCandidate[]>): Promise<RawCandidate[]> =>
    runtime ? runtime.run(kind, work) : work()
  const lex = (): Promise<RawCandidate[]> =>
    tracked('retrieval:lex', async () =>
      committedCandidates(
        runtime?.walletDir,
        await backend.searchLex(query, { collection: 'turns', limit: fetchLimit }),
      ),
    )

  const hybrid = admitHybrid(
    runtime,
    () =>
      tracked('retrieval:hybrid', async () =>
        backend.search({ query, collection: 'turns', limit: fetchLimit }),
      ),
    (first) => {
      // At most one warning per occupied operation; bursts cannot amplify logs
      // without bound while the same slow model work remains outstanding.
      if (first)
        logger.warn('Hybrid capacity occupied, serving lexical fallback', {
          failureCode: 'HYBRID_CAPACITY_SATURATED',
          limit: MAX_RUNTIME_HYBRID_JOBS,
        })
      try {
        options.onSaturated?.()
      } catch {
        /* telemetry cannot prevent lexical fallback */
      }
    },
  )
  if (hybrid === undefined) return lex()

  let hits: RawCandidate[] | typeof DEADLINE
  try {
    hits =
      options.deadlineMs === undefined
        ? await hybrid
        : await raceDeadline(hybrid, options.deadlineMs)
  } catch {
    logger.warn('Hybrid search unavailable, falling back to BM25', {
      failureCode: 'HYBRID_SEARCH_FAILED',
    })
    return lex()
  }

  if (hits === DEADLINE) {
    logger.warn('Hybrid search missed the daemon deadline, serving BM25', {
      deadlineMs: options.deadlineMs,
    })
    options.onDeadline?.()
    // Let hybrid finish in the background — it is what loads/warms the models.
    hybrid.then(
      (late) => logger.debug('Late hybrid result discarded', { candidates: late.length }),
      () =>
        logger.debug('Late hybrid search failed', {
          failureCode: 'LATE_HYBRID_SEARCH_FAILED',
        }),
    )
    return lex()
  }

  const committed = await committedCandidates(runtime?.walletDir, hits)
  if (committed.length > 0) return committed

  logger.debug('Hybrid returned 0 candidates, trying BM25')
  return lex()
}
