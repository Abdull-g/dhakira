// Ledger capture admission is immutable; discovery, indexing and model work are
// owner-local background jobs. Only the legacy proxy path still increments state.
import { AsyncResource } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import {
  type CaptureLedgerScanner,
  type CaptureReceipt,
  openCaptureLedgerScan,
  readCommittedCapture,
} from '../capture/commit.js'
import { extractionMode } from '../config/extraction.js'
import type { WalletConfig } from '../config/schema.js'
import { getStoreRuntime } from '../retrieval/store.js'
import {
  assertProcessingPrivacy,
  processingEnrolled,
  processingRevision,
  processingSourceAllowed,
  processingStamp,
  withProcessingActivity,
} from '../store/automatic-privacy.js'
import {
  isWalletWriteLockError,
  queueAfterWalletWriteLock,
  withWalletWriteLock,
} from '../store/wallet-lock.js'
import { createLogger } from '../utils/logger.js'
import {
  type ExtractionState,
  readExtractionState,
  runExtraction,
  updateExtractionState,
} from './runner.js'

const FIRST_RUN_THRESHOLD = 10
const SUBSEQUENT_RUN_THRESHOLD = 50
const MAX_HINTS = 128
const pendingState = new Set<Promise<unknown>>()
const discoveries = new Map<string, DiscoveryController>()
const liveControllers = new Set<DiscoveryController>()
// Module lifetime scheduling context: neither a one-shot capture runtime frame
// nor its fact-writer lease may outlive the request and leak into admitted jobs.
const backgroundContext = new AsyncResource('committed-capture-discovery')

function threshold(lastRunAt: string | null): number {
  return lastRunAt === null ? FIRST_RUN_THRESHOLD : SUBSEQUENT_RUN_THRESHOLD
}

function warnFailure(error: unknown): void {
  createLogger('extraction:trigger').warn('Auto-extraction remains pending', {
    code: isWalletWriteLockError(error) ? error.code : 'EXTRACTION_RETRY_REQUIRED',
  })
}

export interface CommittedCaptureDiscoveryOptions {
  /** Admit the thunk BEFORE any work, and track its entire returned promise. */
  runJob?: (thunk: () => Promise<void>) => Promise<void>
  /**
   * Idempotent managed lane; failure leaves the ledger authoritative. Callers of
   * indexTurnPair must select processing mode for EVERY turn and retain all work
   * in this promise. Callback admission alone cannot authorize later SQL effects.
   */
  indexCapture?: (receipt: CaptureReceipt) => Promise<void>
  /** Maximum raw ledger entries or direct receipt lookups per background job. */
  pageSize?: number
}

export interface CommittedCaptureDiscovery {
  /** O(1) coalesced hint only: no I/O, state RMW, fact lock or model wait. */
  notify(receipt: CaptureReceipt): void
  /** Startup/explicit retry; also checks legacy persisted extraction intent. */
  resume(): void
  /** Call after ANY fact/index owner releases, not only after extraction. */
  jobCompleted(source?: 'observation'): void
  /** Irreversible for this handle. Admitted work finishes; queued roots cancel. */
  stopScheduling(): void
  /** Includes queued continuations and admitted work, not dormant durable intent. */
  settled(): Promise<void>
}

interface Scheduled {
  promise: Promise<void>
  resolve: () => void
  cancelled: boolean
}

class DiscoveryController implements CommittedCaptureDiscovery {
  stopped = false
  private readonly pageSize: number
  private readonly hints = new Set<string>()
  // A bounded trigger witness, NOT a consumer checkpoint. Only runner's actual
  // archive member IDs can acknowledge a source. Never persist this set/count.
  private readonly candidates = new Set<string>()
  // Fixed-size, order-independent scan identity detects changes beyond the
  // fifty retained witnesses; it is only a loop guard, never an acknowledgement.
  private witnessDigest = 0n
  private scanner: CaptureLedgerScanner | undefined
  private scanRequested = false
  private evaluateRequested = false
  private scheduled: Scheduled | undefined
  private running: Promise<void> | undefined
  private closing: Promise<void> | undefined
  private paused = false
  private ownerBusy = false
  private insideThunk = false
  private insideIndexCapture = false
  private ownerCompletedDuringJob = false
  private indexCompletedDuringJob = false
  private lastAttempt: string | undefined
  private privacyRevision: string | undefined
  private enrolled = false

  constructor(
    private readonly root: string,
    private readonly store: QMDStore,
    private readonly config: WalletConfig,
    private readonly options: CommittedCaptureDiscoveryOptions,
  ) {
    this.pageSize = options.pageSize ?? 32
    if (!Number.isSafeInteger(this.pageSize) || this.pageSize < 1 || this.pageSize > 128) {
      throw new RangeError('Committed capture discovery pageSize must be an integer from 1 to 128')
    }
  }

  notify(receipt: CaptureReceipt): void {
    if (this.stopped || this.config.incognito || receipt.durable !== true) return
    const eventId = receipt.eventId
    if (
      typeof eventId !== 'string' ||
      ![38, 70].includes(eventId.length) ||
      !/^event_[a-f0-9]+$/.test(eventId)
    )
      return
    // Do not trust the supplied plan/intent/content. The background reader verifies
    // marker, plan digest and every output before it can index/count the event.
    if (this.hints.size < MAX_HINTS) this.hints.add(receipt.eventId)
    else if (!this.hints.has(receipt.eventId)) this.scanRequested = true
    if (!this.ownerBusy) this.paused = false
    try {
      this.schedule()
    } catch (error) {
      warnFailure(error)
    }
  }

  resume(): void {
    if (this.stopped || this.config.incognito) return
    this.scanRequested = true
    this.lastAttempt = undefined
    this.paused = false
    this.ownerBusy = false
    this.schedule()
  }

  /** Compatibility callers have already persisted their short counter RMW. */
  legacyRequested(): void {
    if (this.stopped || this.config.incognito) return
    this.evaluateRequested = true
    if (!this.ownerBusy) this.paused = false
    this.schedule()
  }

  jobCompleted(source?: 'observation'): void {
    if (this.stopped || this.config.incognito) return
    // A read may release a lease that just blocked this job, but it cannot
    // create a missing publication. Only retry after actual contention.
    if (source === 'observation') {
      if (this.running) {
        this.indexCompletedDuringJob = true
        return
      }
      if (!this.ownerBusy) return
    }
    if (this.running) {
      // A runtime may call this from runJob's finally. Do not let discovery's
      // own completion generate an endless scan/completion feedback loop.
      // The blocking owner may finish while the failed scan is still closing.
      if (this.insideIndexCapture || this.ownerBusy) this.indexCompletedDuringJob = true
      else if (this.insideThunk) this.ownerCompletedDuringJob = true
      return
    }
    this.ownerBusy = false
    this.paused = false
    this.scanRequested = true
    this.schedule()
  }

  private hasWork(): boolean {
    return !!this.scanner || this.scanRequested || this.hints.size > 0 || this.evaluateRequested
  }

  private schedule(): void {
    if (
      this.stopped ||
      this.config.incognito ||
      this.paused ||
      this.scheduled ||
      this.running ||
      !this.hasWork()
    )
      return
    let finish!: () => void
    const scheduled: Scheduled = {
      promise: new Promise<void>((done) => {
        finish = done
      }),
      resolve: () => finish(),
      cancelled: false,
    }
    this.scheduled = scheduled
    const cancel = () => {
      scheduled.cancelled = true
      if (this.scheduled === scheduled) this.scheduled = undefined
      scheduled.resolve()
    }
    try {
      // This also strips fact-lock AsyncLocalStorage. Never inherit an expired
      // capture token, even when notification happens inside another operation.
      queueAfterWalletWriteLock(() => {
        if (scheduled.cancelled || this.stopped) {
          cancel()
          return
        }
        this.scheduled = undefined
        // The microtask ensures running is registered even for a synchronous
        // admission exception or a runtime callback from inside the thunk.
        const task = backgroundContext.runInAsyncScope(() =>
          Promise.resolve()
            .then(async () => {
              let entered = false
              this.ownerCompletedDuringJob = false
              this.indexCompletedDuringJob = false
              await (this.options.runJob ?? ((work) => work()))(async () => {
                entered = true
                this.insideThunk = true
                try {
                  await withProcessingActivity(
                    this.root,
                    () => this.step(),
                    getStoreRuntime(this.store),
                  )
                } finally {
                  this.insideThunk = false
                }
              })
              if (!entered) throw new Error('Discovery job was not admitted')
            })
            .catch(async (error: unknown) => {
              this.paused = true
              this.ownerBusy =
                isWalletWriteLockError(error) &&
                (error.code === 'WALLET_WRITE_BUSY' ||
                  error.code === 'WALLET_WRITE_RECOVERY_REQUIRED')
              this.scanRequested = true
              await this.closeScanner().catch(warnFailure)
              warnFailure(error)
            })
            .finally(() => {
              this.running = undefined
              if (
                this.ownerCompletedDuringJob ||
                (this.ownerBusy && this.indexCompletedDuringJob)
              ) {
                this.scanRequested = true
                this.ownerBusy = false
                this.paused = false
              }
              this.schedule()
            }),
        )
        this.running = task
        scheduled.resolve()
      }, cancel)
    } catch (error) {
      cancel()
      throw error
    }
  }

  private async closeScanner(): Promise<void> {
    const scanner = this.scanner
    this.scanner = undefined
    await scanner?.close()
  }

  private prune(state: ExtractionState): Set<string> {
    const processed = new Set(
      this.enrolled
        ? state.processingCurrent?.privacy.revision === this.privacyRevision
          ? (state.processingCurrent?.processedConversationIds ?? [])
          : []
        : state.processedConversationIds,
    )
    for (const id of this.candidates) {
      if (!processed.has(id)) continue
      this.candidates.delete(id)
      this.mixWitness(id)
    }
    return processed
  }

  private mixWitness(id: string): void {
    this.witnessDigest ^= BigInt(`0x${createHash('sha256').update(id).digest('hex')}`)
  }

  private remember(id: string, scanning: boolean): void {
    if (this.candidates.has(id)) return
    this.mixWitness(id)
    if (this.candidates.size >= SUBSEQUENT_RUN_THRESHOLD) {
      // Scans retain a deterministic bounded witness, independent of directory
      // order. Direct hints may replace its largest member so new arrivals can
      // wake an otherwise unchanged failed/ineligible batch.
      const largest = [...this.candidates].sort().at(-1)
      if (largest !== undefined) {
        if (scanning && id > largest) return
        this.candidates.delete(largest)
      }
    }
    this.candidates.add(id)
  }

  private async observe(
    receipt: CaptureReceipt,
    processed: Set<string>,
    scanning: boolean,
  ): Promise<void> {
    if (!(await processingSourceAllowed(this.root, receipt))) return
    assertProcessingPrivacy()
    if (receipt.plan.intent.extract) {
      for (const output of receipt.plan.outputs) {
        if (output.kind === 'archive' && !processed.has(output.id))
          this.remember(output.id, scanning)
      }
    }
    if (receipt.plan.intent.index && this.options.indexCapture) {
      // Completion of this very lane is already covered by the current job;
      // it must not restart its own scan. External owner releases observed
      // during other page/model work request one coalesced fresh scan.
      this.insideIndexCapture = true
      try {
        await this.options.indexCapture(receipt)
      } finally {
        this.insideIndexCapture = false
      }
    }
  }

  private async scanPage(processed: Set<string>): Promise<void> {
    if (!this.scanner) {
      this.scanRequested = false
      this.candidates.clear()
      this.witnessDigest = 0n
      this.scanner = await openCaptureLedgerScan(this.root)
    }
    const page = await this.scanner.nextPage(this.pageSize)
    for (const entry of page.entries) {
      if (entry.status === 'committed') await this.observe(entry.receipt, processed, true)
      // Pending/corrupt entries are not acknowledged, indexed or counted.
    }
    if (page.done || this.stopped) await this.closeScanner()
    if (page.done) this.evaluateRequested = true
  }

  private async hintPage(processed: Set<string>): Promise<void> {
    const ids = [...this.hints].slice(0, this.pageSize)
    for (const id of ids) {
      this.hints.delete(id)
      const found = await readCommittedCapture(this.root, id)
      if (found.ok && found.value) await this.observe(found.value, processed, false)
    }
    this.evaluateRequested = true
  }

  private async step(): Promise<void> {
    if (this.stopped || this.config.incognito) return
    assertProcessingPrivacy()
    const revision = processingRevision()
    this.enrolled = processingEnrolled()
    if (revision !== this.privacyRevision) {
      await this.closeScanner()
      this.candidates.clear()
      this.witnessDigest = 0n
      this.lastAttempt = undefined
      const changedGeneration = this.privacyRevision !== undefined
      this.privacyRevision = revision
      if (changedGeneration) this.scanRequested = true
    }
    const state = await readExtractionState(this.root)
    const processed = this.prune(state)
    if (this.scanner) return this.scanPage(processed)
    // A completed, eligible scan gets its attempt before a redundant rescan.
    // Otherwise a steady stream of unrelated owner completions can starve it.
    if (this.evaluateRequested && this.eligible(state)) {
      this.evaluateRequested = false
      await this.extractIfEligible(state)
      return
    }
    if (this.scanRequested) return this.scanPage(processed)
    // Continuous ingestion must not starve a threshold-ready extraction job.
    if (this.hints.size && !(this.evaluateRequested && this.eligible(state))) {
      return this.hintPage(processed)
    }
    this.evaluateRequested = false
    await this.extractIfEligible(state)
  }

  private attemptKey(state: ExtractionState): string {
    return JSON.stringify([
      this.witnessDigest.toString(16),
      this.candidates.size,
      this.enrolled ? 0 : (state.capturedSinceLastTrigger ?? 0),
    ])
  }

  private eligible(state: ExtractionState): boolean {
    // Discovery still indexes verified turns when model processing is off.
    if (extractionMode(this.config.extraction) === 'off') return false
    const lastRunAt = this.enrolled
      ? state.processingCurrent?.privacy.revision === this.privacyRevision
        ? (state.processingCurrent?.lastRunAt ?? null)
        : null
      : state.lastRunAt
    const limit = threshold(lastRunAt)
    return (
      (!this.enrolled && state.extractionRequested === true) ||
      (!this.enrolled && (state.capturedSinceLastTrigger ?? 0) >= limit) ||
      this.candidates.size >= limit
    )
  }

  private async extractIfEligible(state: ExtractionState): Promise<void> {
    if (!this.eligible(state) || this.lastAttempt === this.attemptKey(state)) return
    // Admission already surrounds this entire job, including the real runner,
    // its nested fact work and every awaited derived-index/model follow-up.
    await withWalletWriteLock(this.root, async () => {
      assertProcessingPrivacy()
      const current = await readExtractionState(this.root)
      this.prune(current)
      const key = this.attemptKey(current)
      if (!this.eligible(current) || this.lastAttempt === key) return
      this.lastAttempt = key
      const captured = current.capturedSinceLastTrigger ?? 0
      const legacy =
        !this.enrolled && (current.extractionRequested || captured >= threshold(current.lastRunAt))
      try {
        const result = await runExtraction(this.root, this.store, this.config.extraction)
        if (!result.ok) {
          warnFailure(result.error)
          return
        }
        if (legacy) {
          // Compatibility for legacy/injected runners. Never append receipt IDs
          // or invent ledger progress: production runner owns actual memberIds.
          await updateExtractionState(this.root, (latest) => ({
            ...latest,
            capturedSinceLastTrigger: Math.max(
              0,
              (latest.capturedSinceLastTrigger ?? 0) - captured,
            ),
            extractionRequested: result.value.derivedRefreshPending === true,
            lastRunAt: latest.lastRunAt ?? new Date().toISOString(),
          }))
          // Consuming a legacy counter is not new work for our follow-up scan.
          this.lastAttempt = this.attemptKey(await readExtractionState(this.root))
        }
      } finally {
        // Captures admitted during a model job may be outside the frozen runner
        // member set. A fresh bounded scan discovers them without another Stop.
        // An unchanged failed/ineligible witness cannot trigger itself forever.
        this.scanRequested = true
      }
    })
  }

  stopScheduling(): void {
    if (this.stopped) return
    this.stopped = true
    this.hints.clear()
    this.scanRequested = false
    this.evaluateRequested = false
    if (this.scheduled) {
      this.scheduled.cancelled = true
      this.scheduled.resolve()
      this.scheduled = undefined
    }
    // An admitted page closes its cursor before settling; an idle/cancelled page
    // can close immediately. Closing a cursor is cleanup, not a new root job.
    this.closing = (this.running ?? Promise.resolve()).then(async () => {
      await this.closeScanner()
      liveControllers.delete(this)
    })
    void this.closing.catch(warnFailure)
  }

  async settled(): Promise<void> {
    while (this.scheduled || this.running || this.closing) {
      const closing = this.closing
      await Promise.all([this.scheduled?.promise, this.running, closing])
      if (closing === this.closing) this.closing = undefined
    }
  }
}

/**
 * One owner-local controller per wallet path. Construct with options before
 * intake/startup; use the runtime's canonical wallet root consistently. Stopped
 * handles stay stopped; a subsequent factory call creates a fresh controller.
 */
export function createCommittedCaptureDiscovery(
  walletDir: string,
  store: QMDStore,
  config: WalletConfig,
  options: CommittedCaptureDiscoveryOptions = {},
): CommittedCaptureDiscovery {
  return discovery(walletDir, store, config, options, true)
}

function discovery(
  walletDir: string,
  store: QMDStore,
  config: WalletConfig,
  options: CommittedCaptureDiscoveryOptions = {},
  replaceStopped = false,
): DiscoveryController {
  const root = resolve(walletDir)
  const existing = discoveries.get(root)
  if (existing && (!existing.stopped || !replaceStopped)) return existing
  const controller = new DiscoveryController(root, store, config, options)
  discoveries.set(root, controller)
  liveControllers.add(controller)
  return controller
}

// Startup/legacy continuation may do I/O; intake notifications may not. Bind
// lexical and canonical aliases here so resume cannot silently replace a runtime-
// configured (or stopped) controller on platforms with symlinked temp roots.
async function canonicalDiscovery(
  walletDir: string,
  store: QMDStore,
  config: WalletConfig,
): Promise<DiscoveryController> {
  const input = resolve(walletDir)
  const canonical = await realpath(walletDir)
  const controller =
    discoveries.get(input) ?? discoveries.get(canonical) ?? discovery(canonical, store, config)
  discoveries.set(input, controller)
  discoveries.set(canonical, controller)
  return controller
}

/**
 * New ledger receipts select the O(1) hint path. The three-argument legacy proxy
 * path preserves its short durable counter RMW and propagates persistence errors.
 */
export function maybeTriggerExtraction(
  walletDir: string,
  store: QMDStore,
  config: WalletConfig,
  receipt?: CaptureReceipt,
): Promise<void> {
  if (config.incognito) return Promise.resolve()
  if (receipt) {
    discovery(walletDir, store, config).notify(receipt)
    return Promise.resolve()
  }
  const task = withWalletWriteLock(walletDir, () =>
    withProcessingActivity(
      walletDir,
      async () => {
        // An unbound legacy notification never creates current-generation intent.
        if (processingEnrolled()) return
        const state = await updateExtractionState(walletDir, (current) => {
          const count = (current.capturedSinceLastTrigger ?? 0) + 1
          return {
            ...current,
            capturedSinceLastTrigger: count,
            processingPrivacy: processingStamp(),
            extractionRequested:
              current.extractionRequested || count >= threshold(current.lastRunAt),
          }
        })
        if (state.extractionRequested)
          (await canonicalDiscovery(walletDir, store, config)).legacyRequested()
      },
      getStoreRuntime(store),
    ),
  )
  return trackTriggerState(task)
}

function trackTriggerState(task: Promise<void>): Promise<void> {
  pendingState.add(task)
  void task.finally(() => pendingState.delete(task)).catch(() => {})
  return task
}

/** Startup resumes ledger discovery and legacy intent through ONE scheduler. */
export function resumePendingExtraction(
  walletDir: string,
  store: QMDStore,
  config: WalletConfig,
): Promise<void> {
  if (config.incognito) return Promise.resolve()
  return trackTriggerState(
    (async () => {
      ;(await canonicalDiscovery(walletDir, store, config)).resume()
    })(),
  )
}

/** Short legacy persistence only. Ledger receipts already ARE the durable intent. */
export async function flushTriggerState(): Promise<void> {
  while (pendingState.size) await Promise.all([...pendingState])
}

/** Tests/graceful shutdown only, OUTSIDE any wallet owner callback. */
export async function flushTriggeredExtraction(): Promise<void> {
  await flushTriggerState()
  await Promise.all([...liveControllers].map((controller) => controller.settled()))
}
