// Runtime lifetime ownership is distinct from mutable fact serialization.
// This is cooperating-process exclusion and registered-work drain, NOT a claim
// that every legacy engine export or native resource is maintenance-safe.
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { constants, type Dir, type Stats } from 'node:fs'
import {
  chmod,
  type FileHandle,
  lstat,
  mkdir,
  open,
  opendir,
  realpath,
  rename,
  unlink,
} from 'node:fs/promises'
import { basename, relative, resolve } from 'node:path'
import { acquireLeasedRuntimeOwner, type RuntimeOwnershipCapability } from './runtime-lease.js'
import type { BundlePayload, BundleProjectionResult } from './wallet-bundle-types.js'
import { classifyWalletInventoryPath } from './wallet-inventory-paths.js'
import {
  acquireRuntimeOwnerFile,
  inspectRuntimeOwnerFile,
  recoverRuntimeOwnerFile,
  type WalletOwnerInspection,
  WalletWriteLockError,
} from './wallet-lock.js'
import type {
  NormalizedExportRequest,
  NormalizedVerifyRequest,
  OfflinePortabilityReceipt,
  PortabilityCode,
  PortabilityProjectionCode,
  PortabilityStage,
  PortabilitySummary,
  StandaloneFactExportOptions,
  StandaloneFactExportReceipt,
  StandaloneFactVerifyOptions,
  StandaloneFactVerifyReceipt,
} from './wallet-portability-types.js'
import type { WalletPreflight, WalletPreflightLimits } from './wallet-preflight.js'
import type {
  NativeSnapshotExportRequest,
  NativeSnapshotObservation,
  NativeSnapshotVerifyRequest,
  NativeSourceAssembly,
  NativeSourceEntry,
} from './wallet-snapshot-native.js'
import type { ProjectionResult, SnapshotIdentity } from './wallet-snapshot-types.js'
export type WalletRuntimeCode =
  | 'WALLET_RUNTIME_BUSY'
  | 'WALLET_RUNTIME_RECOVERY_REQUIRED'
  | 'WALLET_RUNTIME_OWNERSHIP_LOST'
  | 'WALLET_RUNTIME_CONTEXT_EXPIRED'
  | 'WALLET_ADMISSION_CLOSED'
  | 'WALLET_DRAIN_PENDING'
  | 'WALLET_RESOURCE_CLOSE_FAILED'
  | 'WALLET_RESOURCE_CLOSE_UNPROVEN'
export class WalletRuntimeError extends Error {
  constructor(
    readonly code: WalletRuntimeCode,
    readonly reason: string,
  ) {
    super(`${code}: ${reason}`)
    this.name = 'WalletRuntimeError'
  }
}
function translate(error: unknown): never {
  if (error instanceof WalletWriteLockError) {
    const code =
      error.code === 'WALLET_WRITE_BUSY'
        ? 'WALLET_RUNTIME_BUSY'
        : error.code === 'WALLET_WRITE_OWNERSHIP_LOST'
          ? 'WALLET_RUNTIME_OWNERSHIP_LOST'
          : 'WALLET_RUNTIME_RECOVERY_REQUIRED'
    throw new WalletRuntimeError(code, error.reason)
  }
  throw error
}
interface Frame {
  runtime: WalletRuntime
  active: boolean
  /** Revoked content context; only the captured shutdown seam can mint it. */
  shutdown?: true
}
const activity = new AsyncLocalStorage<Frame>()
type Owner = Awaited<ReturnType<typeof acquireRuntimeOwnerFile>> & {
  capability?: RuntimeOwnershipCapability
}
export type ResourceCloseProof = 'closed' | 'process-exit-required'
interface Resource {
  name: string
  close: () => Promise<ResourceCloseProof>
  closing?: Promise<ResourceCloseProof>
}
const construction = Symbol('owned-runtime')

/** Stateful owner; construct only through openWalletRuntime. No fact lock held. */
export class WalletRuntime {
  readonly walletDir: string
  readonly mode: 'daemon' | 'standalone'
  private phase: 'open' | 'draining' | 'closed' = 'open'
  private tasks = new Map<Promise<unknown>, string>()
  private resources: Resource[] = []
  private closing: Promise<void> | undefined
  private released = false
  private terminalIntent: 'ordinary-close' | 'offline-operation' | undefined
  private shutdownCreated = false
  private rootSettled = new Set<(kind: string) => void>()

  constructor(
    key: typeof construction,
    private readonly owner: Owner,
    mode: 'daemon' | 'standalone',
  ) {
    if (key !== construction)
      throw new WalletRuntimeError('WALLET_RUNTIME_CONTEXT_EXPIRED', 'invalid-construction')
    this.walletDir = owner.root
    this.mode = mode
    const session = offlineFrame.getStore()?.session
    if (session) {
      offlineRuntimes.set(this, session)
      session.runtime = this
      this.terminalIntent = 'offline-operation'
      session.drain = () => this.idle()
      session.closeHeld = () => this.closeResourcesHeld()
      session.release = () => this.releaseClosedOwner()
      session.cutoff = () => {
        this.terminalIntent = 'offline-operation'
        this.beginDrain()
      }
    }
  }
  status(): { phase: 'open' | 'draining' | 'closed'; pending: string[]; resources: string[] } {
    return {
      phase: this.phase,
      pending: [...this.tasks.values()],
      resources: this.resources.map((r) => r.name),
    }
  }
  /** Selected mechanism only, not current ownership or a closure/death certificate. */
  ownershipCapability(): RuntimeOwnershipCapability {
    return (
      this.owner.capability ??
      Object.freeze({
        mode: 'file-nonce-only',
        maintenance: false,
        reason: 'lease-adoption-pending',
      })
    )
  }
  /** Private local-control capability, captured from this acquisition, never from
   * a fresh breadcrumb. Do not include it in diagnostics, UI or portable data. */
  captureControlIdentity(): Readonly<{ walletDir: string; nonce: string }> {
    if (this.phase !== 'open' || this.released)
      throw new WalletRuntimeError('WALLET_ADMISSION_CLOSED', 'cannot-create-control')
    return Object.freeze({ walletDir: this.walletDir, nonce: this.owner.owner.token })
  }
  /** Owner-only shutdown seam. The callback is not a content activity: draining
   * an ordinary request from inside itself would deadlock. Cut roots before the
   * first await, even when invoked by an inherited HTTP/signal callback. */
  createShutdownRequest(shutdown: () => Promise<void>): () => Promise<void> {
    const frame = activity.getStore()
    if (
      this.shutdownCreated ||
      this.phase !== 'open' ||
      (frame && (!frame.active || frame.runtime !== this))
    )
      throw new WalletRuntimeError('WALLET_RUNTIME_CONTEXT_EXPIRED', 'cannot-create-shutdown')
    this.shutdownCreated = true
    let requested: Promise<void> | undefined
    return () =>
      activity.exit(() => {
        if (!requested) {
          if (this.released)
            return Promise.reject(
              new WalletRuntimeError('WALLET_ADMISSION_CLOSED', 'runtime-released'),
            )
          this.beginDrain()
          requested = activity.run({ runtime: this, active: false, shutdown: true }, () =>
            Promise.resolve().then(shutdown),
          )
        }
        return requested
      })
  }
  async assertOwned(): Promise<void> {
    const session = offlineRuntimes.get(this)
    if (session) liveIO(session)
    if (this.released)
      throw new WalletRuntimeError('WALLET_RUNTIME_CONTEXT_EXPIRED', 'runtime-released')
    try {
      await this.owner.assert()
    } catch (error) {
      const session = offlineRuntimes.get(this)
      if (session) poison(session)
      // A changed anchor/nonce is not a temporary admission failure. Retain all
      // ownership/resources, but permanently stop accepting fresh roots.
      if (this.phase === 'open') this.phase = 'draining'
      translate(error)
    }
  }
  assertCurrentActivity(): void {
    const session = offlineRuntimes.get(this)
    if (session) liveIO(session)
    const frame = activity.getStore()
    if (!frame?.active || frame.runtime !== this || this.released) {
      throw new WalletRuntimeError('WALLET_RUNTIME_CONTEXT_EXPIRED', 'no-live-activity')
    }
  }
  async assertWallet(walletDir: string): Promise<void> {
    if ((await realpath(walletDir)) !== this.walletDir) {
      throw new WalletRuntimeError('WALLET_RUNTIME_CONTEXT_EXPIRED', 'wallet-mismatch')
    }
    await this.assertOwned()
  }
  run<T>(kind: string, work: () => Promise<T>): Promise<T> {
    const inherited = activity.getStore()
    if (inherited && (!inherited.active || inherited.runtime !== this)) {
      return Promise.reject(
        new WalletRuntimeError(
          'WALLET_RUNTIME_CONTEXT_EXPIRED',
          'expired-or-cross-wallet-activity',
        ),
      )
    }
    if (this.released || (this.phase !== 'open' && !inherited)) {
      return Promise.reject(
        new WalletRuntimeError('WALLET_ADMISSION_CLOSED', 'runtime-not-accepting-roots'),
      )
    }
    const frame: Frame = { runtime: this, active: true }
    // Reservation before the first await means beginDrain cannot miss queued work.
    const task = activity.run(frame, async () => {
      try {
        await this.assertOwned()
        return await work()
      } finally {
        frame.active = false
      }
    })
    this.tasks.set(task, kind)
    void task
      .finally(() => {
        this.tasks.delete(task)
        if (!inherited)
          activity.run({ runtime: this, active: false }, () => {
            for (const callback of [...this.rootSettled]) {
              try {
                callback(kind)
              } catch {
                /* notification is not source durability */
              }
            }
          })
      })
      .catch(() => {})
    return task
  }
  /** Intent must already be durable; this only reserves independent in-process work. */
  detach<T>(kind: string, work: () => Promise<T>): Promise<T> {
    const inherited = activity.getStore()
    if (inherited && (!inherited.active || inherited.runtime !== this)) {
      return Promise.reject(
        new WalletRuntimeError('WALLET_RUNTIME_CONTEXT_EXPIRED', 'cannot-detach-expired-activity'),
      )
    }
    return activity.exit(() => this.run(kind, work))
  }
  /** Explicit owner-lifetime controller seam; unlike detach, this may be invoked
   * by timers/after-release callbacks whose original activity has expired.
   * Every invocation still needs open admission and reserves before starting. */
  createJobRunner(kind: string): (work: () => Promise<void>) => Promise<void> {
    const frame = activity.getStore()
    if (this.phase !== 'open' || (frame && (!frame.active || frame.runtime !== this)))
      throw new WalletRuntimeError('WALLET_RUNTIME_CONTEXT_EXPIRED', 'cannot-create-scheduler')
    return (work) => activity.exit(() => this.run(kind, work))
  }
  onRootSettled(callback: (kind: string) => void): () => void {
    const frame = activity.getStore()
    if (frame && (!frame.active || frame.runtime !== this))
      throw new WalletRuntimeError(
        'WALLET_RUNTIME_CONTEXT_EXPIRED',
        'cannot-subscribe-expired-activity',
      )
    if (this.phase !== 'open')
      throw new WalletRuntimeError('WALLET_ADMISSION_CLOSED', 'cannot-subscribe')
    this.rootSettled.add(callback)
    return () => {
      this.rootSettled.delete(callback)
    }
  }
  registerResource(name: string, close: () => Promise<ResourceCloseProof>): void {
    this.assertCurrentActivity()
    const session = offlineRuntimes.get(this)
    if (session) {
      poison(session)
      throw new WalletRuntimeError('WALLET_RESOURCE_CLOSE_UNPROVEN', 'generic-resource-denied')
    }
    this.resources.push({ name, close })
  }
  beginDrain(): void {
    const frame = activity.getStore()
    if (frame && (!frame.active || frame.runtime !== this))
      throw new WalletRuntimeError(
        'WALLET_RUNTIME_CONTEXT_EXPIRED',
        'cannot-drain-expired-activity',
      )
    if (this.phase === 'open') this.phase = 'draining'
  }
  private async idle(): Promise<void> {
    while (this.tasks.size) await Promise.allSettled([...this.tasks.keys()])
  }
  /** Fails closed on unknown native disposal. No maintenance capability is issued. */
  close(options: { timeoutMs?: number } = {}): Promise<void> {
    // Joining the offline task from its own action creates a self-dependency.
    // Match the inherited private generation, not phase: outside callers must
    // still join a concurrently running action. Expired action callbacks deny too.
    const session = offlineRuntimes.get(this)
    if (session && actionFrame.getStore() && offlineFrame.getStore()?.session === session)
      return Promise.reject(
        new WalletRuntimeError('WALLET_RUNTIME_CONTEXT_EXPIRED', 'cannot-drain-from-owned-action'),
      )
    const frame = activity.getStore()
    if (frame?.runtime === this) {
      // The private shutdown context cannot admit content or descendants. Only
      // close itself leaves that frame, so it cannot count/drain its own request.
      if (frame.shutdown) return activity.exit(() => this.close(options))
      return Promise.reject(
        new WalletRuntimeError(
          'WALLET_RUNTIME_CONTEXT_EXPIRED',
          'cannot-drain-from-owned-activity',
        ),
      )
    }
    if (this.released) return Promise.resolve()
    if (this.terminalIntent === 'offline-operation') {
      const task = offlineRuntimes.get(this)?.task
      return task
        ? deadline(
            task.then((result) => {
              if (result.release !== 'complete')
                throw new WalletRuntimeError('WALLET_RESOURCE_CLOSE_UNPROVEN', 'offline-not-closed')
            }),
            options.timeoutMs,
          )
        : Promise.reject(new WalletRuntimeError('WALLET_ADMISSION_CLOSED', 'offline-terminal'))
    }
    this.terminalIntent = 'ordinary-close'
    this.beginDrain()
    if (!this.closing) {
      const task = this.closeOwnedResources()
      this.closing = task
      void task.catch(() => {
        if (this.closing === task) this.closing = undefined
      })
    }
    return deadline(this.closing, options.timeoutMs)
  }
  private async closeOwnedResources(): Promise<void> {
    await this.closeResourcesHeld()
    await this.releaseClosedOwner()
  }
  private async closeResourcesHeld(): Promise<void> {
    await this.idle()
    await this.assertOwned()
    for (const resource of [...this.resources].reverse()) {
      // Resource close is a revoked context: late descendants cannot become
      // fresh standalone owners after this runtime releases.
      resource.closing ??= activity.run({ runtime: this, active: false }, () =>
        Promise.resolve().then(resource.close),
      )
      let proof: ResourceCloseProof
      try {
        proof = await resource.closing
      } catch {
        throw new WalletRuntimeError('WALLET_RESOURCE_CLOSE_FAILED', resource.name)
      }
      if (proof !== 'closed')
        throw new WalletRuntimeError('WALLET_RESOURCE_CLOSE_UNPROVEN', resource.name)
    }
    await this.assertOwned()
  }
  private async releaseClosedOwner(): Promise<void> {
    try {
      await this.owner.release()
    } catch (error) {
      translate(error)
    }
    this.released = true
    this.phase = 'closed'
    this.rootSettled.clear()
  }
}
function deadline<T>(task: Promise<T>, timeoutMs?: number): Promise<T> {
  if (timeoutMs === undefined) return task
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0)
    return Promise.reject(new Error('Invalid drain timeout'))
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(new WalletRuntimeError('WALLET_DRAIN_PENDING', 'registered-work-or-close-pending')),
      timeoutMs,
    )
    task.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}
export async function openWalletRuntime(
  walletDir: string,
  options: { mode?: 'daemon' | 'standalone' } = {},
): Promise<WalletRuntime> {
  return openWithOwner(walletDir, options, acquireRuntimeOwnerFile)
}
/** Internal adoption seam, not wired to daemon/CLI/SDK defaults in this slice.
 * Enabling across existing wallets requires the private-namespace scanner and
 * controlled legacy-launch cutover gates; do not silently enroll real wallets.
 * The ordinary >=22.0 API above remains conservative and maintenance-incapable. */
export async function openLeasedWalletRuntime(
  walletDir: string,
  options: { mode?: 'daemon' | 'standalone' } = {},
): Promise<WalletRuntime> {
  return openWithOwner(walletDir, options, acquireLeasedRuntimeOwner)
}
async function openWithOwner(
  walletDir: string,
  options: { mode?: 'daemon' | 'standalone' },
  acquire: (walletDir: string, mode: 'daemon' | 'standalone') => Promise<Owner>,
): Promise<WalletRuntime> {
  if (options.mode !== undefined && options.mode !== 'daemon' && options.mode !== 'standalone') {
    throw new WalletRuntimeError('WALLET_RUNTIME_CONTEXT_EXPIRED', 'invalid-runtime-mode')
  }
  const inherited = activity.getStore()
  if (offlineFrame.getStore() || (inherited && !inherited.active)) {
    throw new WalletRuntimeError(
      'WALLET_RUNTIME_CONTEXT_EXPIRED',
      'cannot-open-from-expired-activity',
    )
  }
  // Only the empty directory may predate ownership; no store/content initialization.
  await mkdir(walletDir, { recursive: true, mode: 0o700 })
  try {
    return new WalletRuntime(
      construction,
      await acquire(walletDir, options.mode ?? 'standalone'),
      options.mode ?? 'standalone',
    )
  } catch (error) {
    return translate(error)
  }
}
export async function inspectWalletRuntime(walletDir: string): Promise<WalletOwnerInspection> {
  try {
    return await inspectRuntimeOwnerFile(walletDir)
  } catch (error) {
    return translate(error)
  }
}
export async function recoverWalletRuntime(
  walletDir: string,
  expectedOwnerNonce: string,
): Promise<void> {
  try {
    await recoverRuntimeOwnerFile(walletDir, expectedOwnerNonce)
  } catch (error) {
    translate(error)
  }
}
export function currentWalletRuntime(): WalletRuntime | undefined {
  const frame = activity.getStore()
  if (!frame) return undefined
  frame.runtime.assertCurrentActivity()
  return frame.runtime
}
export async function assertWalletRuntimeActivity(walletDir: string): Promise<void> {
  const runtime = currentWalletRuntime()
  if (!runtime) throw new WalletRuntimeError('WALLET_RUNTIME_CONTEXT_EXPIRED', 'runtime-required')
  await runtime.assertWallet(walletDir)
  runtime.assertCurrentActivity()
}
export async function withWalletActivity<T>(
  walletDir: string,
  kind: string,
  work: () => Promise<T>,
  runtime?: WalletRuntime,
): Promise<T> {
  const existing = runtime ?? currentWalletRuntime()
  if (existing) {
    // Reserve before asynchronous root validation or parent completion.
    return existing.run(kind, async () => {
      await existing.assertWallet(walletDir)
      return work()
    })
  }
  const owned = await openWalletRuntime(walletDir)
  try {
    return await owned.run(kind, work)
  } finally {
    await owned.close()
  }
}

// Private origin and lifetime state. None of the exported filesystem consumers
// below can create a session, issue a context, adopt a handle, or clear a fault.
// This is cooperating API provenance, not a sandbox against patched builtins.
type OfflinePhase =
  | 'acquiring'
  | 'preparing'
  | 'draining'
  | 'sealed-held'
  | 'action'
  | 'finalizing'
  | 'releasing'
  | 'closed'
  | 'blocked-held'
  | 'release-unconfirmed'
interface TrackedHandle {
  kind: 'file' | 'directory'
  state: 'constructing' | 'open' | 'closing' | 'closed' | 'unknown'
  actual?: FileHandle | Dir
  construction?: Promise<unknown>
  closing?: Promise<void>
  portabilityContent?: true
}
interface OfflineSession {
  root: string
  phase: OfflinePhase
  epoch: number
  fault: boolean
  timedOut: boolean
  releaseState: 'none' | 'attempted' | 'complete'
  runtime?: WalletRuntime
  owner?: Owner
  claim?: TrackedHandle
  handles: Set<TrackedHandle>
  pending: Set<Promise<unknown>>
  task?: Promise<OfflineCheckReceipt | StandaloneFactExportReceipt | NativeSnapshotObservation>
  portability?: PortabilityAttempt
  drain?: () => Promise<void>
  keys: Set<string>
  closeHeld?: () => Promise<void>
  release?: () => Promise<void>
  cutoff?: () => void
}
interface OfflineFrame {
  session: OfflineSession
  epoch: number
  active: boolean
}
const offlineFrame = new AsyncLocalStorage<OfflineFrame>()
const offlineRuntimes = new WeakMap<WalletRuntime, OfflineSession>()
const offlineAttempts = new Set<OfflineSession>()
const offlineRoots = new Map<string, OfflineSession>()
const contexts = new WeakMap<object, { session: OfflineSession; epoch: number; used: boolean }>()
const actionFrame = new AsyncLocalStorage<{ context: object; active: boolean }>()
function poison(session: OfflineSession): void {
  session.fault = true
  session.epoch++
}
function liveIO(session: OfflineSession, closing = false): void {
  const frame = offlineFrame.getStore()
  const preparation = activity.getStore()
  const action = actionFrame.getStore()
  // Acquisition/finalization legitimately have no content frame. A revoked
  // preparation/action callback must not borrow that outer control scope.
  // Actual already-owned handle closure remains allowed during safe cleanup.
  const staleCaller =
    (preparation && (!preparation.active || preparation.runtime !== session.runtime)) ||
    (action &&
      (!action.active ||
        contexts.get(action.context)?.session !== session ||
        session.phase !== 'action'))
  if (
    !frame?.active ||
    frame.session !== session ||
    session.phase === 'closed' ||
    session.phase === 'release-unconfirmed' ||
    (!closing && (session.fault || staleCaller))
  )
    throw new WalletRuntimeError('WALLET_RUNTIME_CONTEXT_EXPIRED', 'offline-io-denied')
}
function pendingIO<T>(
  session: OfflineSession,
  work: () => Promise<T>,
  expected: readonly string[] = [],
): Promise<T> {
  // Reserve before invoking even a synchronously throwing factory. The original
  // task, not an observer deadline, remains strongly reachable until settlement.
  let start!: () => void
  const task = new Promise<void>((resolve) => {
    start = resolve
  })
    .then(work)
    .catch((error) => {
      if (!expected.includes((error as NodeJS.ErrnoException)?.code ?? '')) poison(session)
      throw error
    })
  session.pending.add(task)
  void task.finally(() => session.pending.delete(task)).catch(() => {})
  start()
  return task
}
function currentIO(): OfflineSession | undefined {
  const session = offlineFrame.getStore()?.session
  if (session) liveIO(session)
  return session
}
/** A retained attempt blocks new owners, including ordinary same-process opens. */
export function assertNoRetainedOfflineAttempt(root: string): void {
  const held = offlineRoots.get(root)
  if (held && offlineFrame.getStore()?.session !== held)
    throw new WalletRuntimeError('WALLET_RUNTIME_BUSY', 'offline-attempt-retained')
}
/** Negative historical fault only. Cannot mint origin or authorize release. */
export function noteOfflineReleaseStarted(): void {
  const session = offlineFrame.getStore()?.session
  if (session) {
    requireClean(session)
    session.releaseState = 'attempted'
  }
}
export function noteOfflineReleaseFinished(): void {
  const session = offlineFrame.getStore()?.session
  if (session) {
    requireClean(session)
    session.releaseState = 'complete'
  }
}
export function hasTrackedWalletControlIO(): boolean {
  return currentIO() !== undefined
}
export function offlineControlFault(): boolean {
  return offlineFrame.getStore()?.session.fault === true
}
/** Source-level ownership verification failure is sticky even if caught later. */
export function noteOfflineControlFault(): void {
  const session = offlineFrame.getStore()?.session
  if (session) poison(session)
}
/** Reader registration adaptation, never a generic closer proof. */
export function usesTrackedOfflineIO(runtime: WalletRuntime): boolean {
  const session = offlineRuntimes.get(runtime)
  if (!session) return false
  liveIO(session)
  return true
}
function safeFactoryPath(
  session: OfflineSession,
  path: string,
  control: boolean,
  directory: boolean,
): void {
  const rel = relative(session.root, path).split('\\').join('/')
  if (resolve(path) !== path || rel === '..' || rel.startsWith('../')) {
    poison(session)
    throw new Error('offline-path-denied')
  }
  if (control) {
    if (
      path !== session.root &&
      rel !== '.wallet-runtime.lock' &&
      rel !== '.wallet-runtime.recovery' &&
      rel !== '.wallet-runtime-lease'
    ) {
      poison(session)
      throw new Error('offline-control-path-denied')
    }
    return
  }
  const role = classifyWalletInventoryPath(rel)
  if (
    !(directory && path === session.root) &&
    (role.expected !== (directory ? 'directory' : 'file') ||
      role.artifact === 'sensitive-config' ||
      role.artifact === 'derived-sqlite')
  ) {
    poison(session)
    throw new Error('offline-content-path-denied')
  }
  session.runtime?.assertCurrentActivity()
  if (session.phase !== 'preparing' && session.phase !== 'draining')
    throw new Error('offline-content-phase-denied')
}
function trackedFactory<T extends FileHandle | Dir>(
  session: OfflineSession,
  kind: 'file' | 'directory',
  factory: () => Promise<T>,
  expected: readonly string[] = [],
  claimPath?: string,
  portabilityContent?: true,
): Promise<T> {
  const record: TrackedHandle = {
    kind,
    state: 'constructing',
    ...(portabilityContent ? { portabilityContent } : {}),
  }
  session.handles.add(record)
  const task = pendingIO(session, factory, expected).then(
    (actual) => {
      // Capture FIRST, even if cutoff/fault happened while the factory was pending.
      record.actual = actual
      record.state = 'open'
      if (claimPath === resolve(session.root, '.wallet-runtime.lock')) session.claim = record
      return new Proxy(actual, {
        get(target, key) {
          if (key === 'close') return () => closeTracked(session, record)
          const value = Reflect.get(target, key, target)
          if (typeof value !== 'function') return value
          return (...args: unknown[]) => {
            liveIO(session)
            if (record.state !== 'open') throw new Error('offline-handle-not-open')
            if (session.portability && record.portabilityContent)
              portabilityStep(session.portability)
            return pendingIO(session, () => {
              if (session.portability) {
                portabilityGuard(session.portability)
              }
              return Reflect.apply(value, target, args)
            })
          }
        },
      })
    },
    (error) => {
      // Known ENOENT/EEXIST returned by native open produced no descriptor. Any
      // unsupported rejection may conceal a created handle and remains retained.
      record.state = expected.includes((error as NodeJS.ErrnoException)?.code ?? '')
        ? 'closed'
        : 'unknown'
      throw error
    },
  )
  record.construction = task
  return task
}
function closeTracked(session: OfflineSession, record: TrackedHandle): Promise<void> {
  if (record.closing) return record.closing
  if (record.state === 'closed') return Promise.resolve()
  liveIO(session, true)
  record.state = 'closing'
  record.closing = pendingIO(session, async () => {
    const actual = record.actual
    if (!actual) throw new Error('offline-construction-unconfirmed')
    await actual.close()
    if (record.kind === 'file' && (actual as FileHandle).fd !== -1)
      throw new Error('offline-file-close-unconfirmed')
    record.state = 'closed'
  }).catch((error) => {
    record.state = 'unknown'
    throw error
  })
  return record.closing
}
// These fixed factories consume an already-private scope. Ordinary callers keep
// their native fs behavior; supplying a path/flag never creates offline origin.
export function openWalletControlFile(
  path: string,
  flags: number,
  mode?: number,
): Promise<FileHandle> {
  const session = currentIO()
  if (!session) return open(path, flags, mode)
  safeFactoryPath(session, path, true, false)
  const expected =
    (flags & constants.O_EXCL) !== 0
      ? ['EEXIST']
      : ['.wallet-runtime.lock', '.wallet-runtime.recovery'].includes(basename(path))
        ? ['ENOENT']
        : []
  return trackedFactory(
    session,
    'file',
    () => open(path, flags, mode),
    expected,
    (flags & constants.O_EXCL) !== 0 ? path : undefined,
  )
}
export function openWalletInspectionFile(path: string, flags: number): Promise<FileHandle> {
  const session = currentIO()
  if (!session) return open(path, flags)
  safeFactoryPath(session, path, false, false)
  return trackedFactory(session, 'file', () => open(path, flags))
}
export function openWalletDirectory(path: string, control = false): Promise<Dir> {
  const session = currentIO()
  if (!session) return opendir(path, { bufferSize: 1 })
  safeFactoryPath(session, path, control, true)
  return trackedFactory(session, 'directory', () => opendir(path, { bufferSize: 1 }))
}
export function walletControlLstat(path: string, missing = false): Promise<Stats> {
  const session = currentIO()
  return session ? pendingIO(session, () => lstat(path), missing ? ['ENOENT'] : []) : lstat(path)
}
export function walletControlRealpath(path: string): Promise<string> {
  const session = currentIO()
  return session ? pendingIO(session, () => realpath(path)) : realpath(path)
}
export function walletControlMkdir(path: string): Promise<void> {
  const session = currentIO()
  return session
    ? pendingIO(session, () => mkdir(path, { mode: 0o700 }), ['EEXIST'])
    : mkdir(path, { mode: 0o700 })
}
export function walletControlChmod(path: string, mode: number): Promise<void> {
  const session = currentIO()
  return session ? pendingIO(session, () => chmod(path, mode)) : chmod(path, mode)
}
export function walletControlUnlink(path: string): Promise<void> {
  const session = currentIO()
  return session ? pendingIO(session, () => unlink(path)) : unlink(path)
}
async function drainIO(session: OfflineSession): Promise<void> {
  while (session.pending.size) await Promise.allSettled([...session.pending])
  // Include construction continuations, which attach returned native references.
  await Promise.allSettled([...session.handles].map((handle) => handle.construction))
  while (session.pending.size) await Promise.allSettled([...session.pending])
}
async function closeOfflineHandles(session: OfflineSession): Promise<void> {
  await drainIO(session)
  for (const handle of [...session.handles].reverse()) {
    if (handle.state === 'open') await closeTracked(session, handle).catch(() => {})
  }
  await drainIO(session)
}
function requireClean(session: OfflineSession): void {
  if (
    session.fault ||
    session.pending.size ||
    [...session.handles].some((handle) => handle.state !== 'closed')
  )
    throw new Error('offline-lifetime-unconfirmed')
}
function validatedContext(context: object, root: string) {
  const record = contexts.get(context)
  const frame = actionFrame.getStore()
  if (
    !record ||
    !frame?.active ||
    frame.context !== context ||
    record.session.root !== root ||
    record.epoch !== record.session.epoch ||
    record.session.phase !== 'action' ||
    !record.used ||
    !record.session.runtime
  )
    throw new Error('offline-context-denied')
  requireClean(record.session)
  return { record, runtime: record.session.runtime }
}
async function assertContext(context: object, root: string): Promise<void> {
  const before = validatedContext(context, root)
  await before.runtime.assertOwned()
  const after = validatedContext(context, root)
  if (before.record !== after.record) throw new Error('offline-context-expired')
}
async function noOpSealedAction(session: OfflineSession): Promise<void> {
  requireClean(session)
  session.phase = 'sealed-held'
  const context = Object.freeze(Object.create(null)) as object
  const record = { session, epoch: session.epoch, used: false }
  contexts.set(context, record)
  const frame = { context, active: true }
  try {
    record.used = true
    session.phase = 'action'
    await actionFrame.run(frame, () => assertContext(context, session.root))
  } finally {
    frame.active = false
    contexts.delete(context)
    session.epoch++
  }
}
export interface OfflineCheckReceipt {
  outcome: 'checked' | 'blocked' | 'pending'
  code:
    | 'checked'
    | 'invalid-input'
    | 'context-denied'
    | 'owner-unavailable'
    | 'root-retained'
    | 'unsupported-runtime-lease'
    | 'lifetime-unconfirmed'
    | 'release-unconfirmed'
    | 'wait-expired'
  stage: OfflinePhase | 'validation'
  release: 'complete' | 'not-attempted' | 'unconfirmed'
  authority: 'none'
  maintenanceReady: false
  semanticComplete: false
  preflight?: WalletPreflight
}
function receipt(
  outcome: OfflineCheckReceipt['outcome'],
  code: OfflineCheckReceipt['code'],
  stage: OfflineCheckReceipt['stage'],
  release: OfflineCheckReceipt['release'],
  preflight?: WalletPreflight,
): OfflineCheckReceipt {
  return {
    outcome,
    code,
    stage,
    release,
    authority: 'none',
    maintenanceReady: false,
    semanticComplete: false,
    ...(preflight ? { preflight } : {}),
  }
}
function dataObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return (
    (proto === Object.prototype || proto === null) &&
    Reflect.ownKeys(value).every(
      (key) =>
        typeof key === 'string' &&
        Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value'),
    )
  )
}
/** Fixed native/model/controller-free dispatcher. No callbacks, caller runtime,
 * resource adoption, context issuer or maintenance-authority output. waitMs is
 * an observer deadline only; semantic/owner-read bounds are not a total IO cap. */
export async function checkWalletOffline(
  walletDir: string,
  options: { limits?: Partial<WalletPreflightLimits>; waitMs?: number } = {},
): Promise<OfflineCheckReceipt> {
  // Ordinary inventory-first imports must not eagerly evaluate preflight while
  // its inventory defaults are still initializing. Load the fixed engine graph
  // here, still before option normalization and any wallet acquisition/I/O.
  const { preflightWallet, resolveWalletPreflightLimits } = await import('./wallet-preflight.js')
  let limits: WalletPreflightLimits | null = null
  let waitMs = 30000
  try {
    if (
      typeof walletDir !== 'string' ||
      !walletDir ||
      walletDir.includes('\0') ||
      Buffer.byteLength(walletDir) > 4096 ||
      !dataObject(options) ||
      Reflect.ownKeys(options).some((key) => key !== 'limits' && key !== 'waitMs')
    )
      throw new Error('input')
    waitMs = options.waitMs === undefined ? 30000 : options.waitMs
    if (
      !Number.isSafeInteger(waitMs) ||
      waitMs < 1 ||
      waitMs > 300000 ||
      (options.limits !== undefined && !dataObject(options.limits))
    )
      throw new Error('input')
    limits = resolveWalletPreflightLimits(options.limits ?? {})
    if (!limits) throw new Error('input')
  } catch {
    return receipt('blocked', 'invalid-input', 'validation', 'not-attempted')
  }
  if (activity.getStore() || offlineFrame.getStore() || actionFrame.getStore())
    return receipt('blocked', 'context-denied', 'validation', 'not-attempted')
  const requestedRoot = resolve(walletDir)
  if (offlineRoots.has(requestedRoot))
    return receipt('blocked', 'root-retained', 'acquiring', 'not-attempted')
  const session: OfflineSession = {
    root: requestedRoot,
    phase: 'acquiring',
    epoch: 0,
    fault: false,
    timedOut: false,
    releaseState: 'none',
    handles: new Set(),
    pending: new Set(),
    keys: new Set([requestedRoot]),
  }
  offlineRoots.set(requestedRoot, session)
  // Strong retention precedes even root creation/canonicalization and acquisition.
  offlineAttempts.add(session)
  const frame = { session, epoch: 0, active: true }
  const task = offlineFrame.run(frame, async () => {
    let preflight: WalletPreflight | undefined
    try {
      await pendingIO(session, () => mkdir(walletDir, { recursive: true, mode: 0o700 }))
      session.root = await walletControlRealpath(walletDir)
      if (offlineRoots.has(session.root) && offlineRoots.get(session.root) !== session)
        return receipt('blocked', 'root-retained', 'acquiring', 'not-attempted')
      offlineRoots.set(session.root, session)
      session.keys.add(session.root)
      session.owner = await acquireLeasedRuntimeOwner(session.root)
      // A private scope alone is not an empty-registry proof. The actual nonce
      // claim must have been captured by this factory instance before admission.
      if (!session.claim?.actual || session.claim.state !== 'closed') {
        poison(session)
        throw new Error('offline-control-origin-unconfirmed')
      }
      requireClean(session)
      if (session.owner.capability?.mode !== 'sqlite-writer-and-file-nonce') {
        await session.owner.assert()
        requireClean(session)
        session.phase = 'releasing'
        await session.owner.release()
        requireClean(session)
        session.phase = 'closed'
        return receipt('blocked', 'unsupported-runtime-lease', 'closed', 'complete')
      }
      const runtime = new WalletRuntime(construction, session.owner, 'standalone')
      session.phase = 'preparing'
      preflight = await runtime.run('offline:preflight', () =>
        preflightWallet(session.root, limits!),
      )
      session.cutoff!()
      session.phase = 'draining'
      await session.closeHeld!()
      await closeOfflineHandles(session)
      requireClean(session)
      if (!session.timedOut) await noOpSealedAction(session)
      session.phase = 'finalizing'
      await closeOfflineHandles(session)
      await runtime.assertOwned()
      requireClean(session)
      session.phase = 'releasing'
      await session.release!()
      requireClean(session)
      session.phase = 'closed'
      return receipt('checked', 'checked', 'closed', 'complete', preflight)
    } catch {
      if (session.phase === 'releasing' || session.releaseState === 'attempted') {
        session.phase = 'release-unconfirmed'
        return receipt('blocked', 'release-unconfirmed', session.phase, 'unconfirmed')
      }
      session.cutoff?.()
      await session.drain?.()
      await closeOfflineHandles(session)
      const uncertain =
        session.fault || [...session.handles].some((handle) => handle.state !== 'closed')
      if (uncertain || session.owner) {
        poison(session)
        session.phase = 'blocked-held'
        return receipt('blocked', 'lifetime-unconfirmed', session.phase, 'not-attempted')
      }
      return session.releaseState === 'complete'
        ? receipt('blocked', 'owner-unavailable', 'closed', 'complete')
        : receipt('blocked', 'owner-unavailable', 'acquiring', 'not-attempted')
    } finally {
      frame.active = false
      if (
        !session.fault &&
        session.phase !== 'release-unconfirmed' &&
        (session.phase === 'closed' || !session.owner)
      ) {
        offlineAttempts.delete(session)
        for (const key of session.keys)
          if (offlineRoots.get(key) === session) offlineRoots.delete(key)
      }
    }
  })
  session.task = task
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      session.timedOut = true
      resolve(
        receipt(
          'pending',
          'wait-expired',
          session.phase,
          session.releaseState === 'attempted' ||
            session.phase === 'releasing' ||
            session.phase === 'release-unconfirmed'
            ? 'unconfirmed'
            : 'not-attempted',
        ),
      )
    }, waitMs)
    task.then(
      (result) => {
        clearTimeout(timer)
        resolve(result)
      },
      () => {
        clearTimeout(timer)
        poison(session)
        session.phase = 'blocked-held'
        resolve(receipt('blocked', 'lifetime-unconfirmed', session.phase, 'not-attempted'))
      },
    )
  })
}

// Fixed, private portability engine. The historical check/no-op branch above is
// deliberately unchanged. Export-local labels are NOT durable source identity,
// restore/deduplication keys, or authentication. Lookup is observation only.
type PortabilityKit = typeof import('./wallet-portability.js') &
  typeof import('./wallet-bundle.js') &
  typeof import('./wallet-bundle-projection.js')
type LimitedProjection = Extract<BundleProjectionResult, { status: 'limited' }>
type NativeSnapshotKit = typeof import('./wallet-snapshot-native.js') &
  typeof import('./wallet-snapshot.js')
type NativeProjection = Extract<ProjectionResult, { status: 'ready' }>
type FixedPortabilityReceipt = OfflinePortabilityReceipt | NativeSnapshotObservation
type FixedPortabilityRequest =
  | NormalizedExportRequest
  | NormalizedVerifyRequest
  | NativeSnapshotExportRequest
  | NativeSnapshotVerifyRequest
type FixedPortabilityKind =
  | 'export-standalone-facts'
  | 'verify-standalone-fact-bundle'
  | 'export-canonical-snapshot'
  | 'verify-canonical-snapshot'
function exportOperation(kind: FixedPortabilityKind): boolean {
  switch (kind) {
    case 'export-standalone-facts':
    case 'export-canonical-snapshot':
      return true
    case 'verify-standalone-fact-bundle':
    case 'verify-canonical-snapshot':
      return false
    default: {
      const impossible: never = kind
      throw new Error(String(impossible))
    }
  }
}
function canonicalOperation(kind: FixedPortabilityKind): boolean {
  switch (kind) {
    case 'export-canonical-snapshot':
    case 'verify-canonical-snapshot':
      return true
    case 'export-standalone-facts':
    case 'verify-standalone-fact-bundle':
      return false
    default: {
      const impossible: never = kind
      throw new Error(String(impossible))
    }
  }
}
interface CanonicalNativeSource {
  metadata: NativeSourceEntry[]
  nodes: PortabilityNode[]
  assembly: NativeSourceAssembly
}
function nativeKit(a: PortabilityAttempt): NativeSnapshotKit {
  if (!a.nativeKit || !canonicalOperation(a.kind)) portabilityChanged(a, 'context-denied')
  return a.nativeKit
}

interface PortabilityNode {
  path: string
  info: BigIntStats
}
interface PortabilitySource {
  names: string[]
  ids: string[]
  nodes: PortabilityNode[]
  configHash: string | null
  factHashes: string[]
  config: import('./wallet-portability.js').SourcePrivacy
  facts: Array<{ role: string; id: string; bytes: Uint8Array }>
}
interface PortabilityAttempt {
  id: string
  kind: FixedPortabilityKind
  s: OfflineSession
  kit: PortabilityKit
  nativeKit?: NativeSnapshotKit
  limits: Readonly<{
    entries: number
    observations: number
    steps: number
    readBytes: number
    writeBytes: number
  }>
  canonicalSource?: CanonicalNativeSource
  nativeIdentity?: SnapshotIdentity
  nativeMode?: import('./wallet-snapshot-types.js').Mode
  canonicalRechecked?: boolean
  stage: PortabilityStage
  context?: object
  source?: PortabilitySource
  rechecking?: boolean
  publication: 'none' | 'staging-only' | 'rename-unconfirmed' | 'verified-visible'
  durability: 'not-applicable' | 'unconfirmed' | 'directory-sync-confirmed'
  remainder: 'none' | 'private-envelope-retained' | 'unknown'
  steps: number
  observations: number
  readBytes: number
  writeBytes: number
  directoryPins: Map<string, PortabilityNode>
  controlInodes: PortabilityNode[]
  summary?: PortabilitySummary
  code?: PortabilityCode
  projectionCode?: PortabilityProjectionCode
  result?: FixedPortabilityReceipt
  task?: Promise<FixedPortabilityReceipt>
}
const portabilityLive = new Map<string, PortabilityAttempt>()
const portabilityTerminal = new Map<string, FixedPortabilityReceipt>()
const verificationRoots = new Map<string, OfflineSession>()
function portabilityGuard(a: PortabilityAttempt): void {
  liveIO(a.s)
  if (!portabilityLive.has(a.id) || a.s.portability !== a) throw new Error('portability-origin')
  if (a.context) {
    const r = contexts.get(a.context),
      f = actionFrame.getStore()
    if (
      !r ||
      !r.used ||
      r.session !== a.s ||
      r.epoch !== a.s.epoch ||
      !f?.active ||
      f.context !== a.context ||
      a.s.phase !== 'action' ||
      !a.s.runtime
    )
      throw new Error('portability-context')
  }
}
async function portabilityOwned(a: PortabilityAttempt): Promise<void> {
  portabilityGuard(a)
  if (a.context) await a.s.runtime!.assertOwned()
  portabilityGuard(a)
}
function portabilityFailure(a: PortabilityAttempt, error: unknown): boolean {
  // Private provenance, not the exception class/code, decides clean refusal.
  // remainder becomes unknown BEFORE entering destination mkdir, and survives
  // expected-looking native errors. Never clear an already latched fault.
  const refusal = error instanceof a.kit.PortabilityRefusal
  const clean =
    refusal && !a.s.fault && !a.rechecking && a.publication === 'none' && a.remainder === 'none'
  if (!clean) {
    poison(a.s)
    if (refusal) a.code ??= error.code
  }
  return clean
}
function portabilityDeny(a: PortabilityAttempt, code: PortabilityCode): never {
  const error = new a.kit.PortabilityRefusal(code)
  portabilityFailure(a, error)
  throw error
}
function portabilityChanged(a: PortabilityAttempt, code: PortabilityCode): never {
  poison(a.s)
  a.code = code
  throw new Error(code)
}
function portabilityStep(a: PortabilityAttempt): void {
  portabilityGuard(a)
  if (++a.steps > a.limits.steps) portabilityDeny(a, 'limit-exceeded')
}
async function portabilityIO<T>(
  a: PortabilityAttempt,
  work: () => Promise<T>,
  expected: string[] = [],
): Promise<T> {
  await portabilityOwned(a)
  portabilityStep(a)
  return pendingIO(
    a.s,
    () => {
      portabilityGuard(a)
      return work()
    },
    expected,
  )
}
async function portabilityStat(
  a: PortabilityAttempt,
  path: string,
  missing = false,
): Promise<PortabilityNode | null> {
  try {
    return {
      path,
      info: await portabilityIO(a, () => lstat(path, { bigint: true }), missing ? ['ENOENT'] : []),
    }
  } catch (e) {
    if (missing && (e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
}
function samePortabilityNode(x: PortabilityNode, y: PortabilityNode, exact = true): boolean {
  const keys: Array<keyof BigIntStats> = ['dev', 'ino', 'mode', 'uid', 'gid']
  if (exact || !x.info.isDirectory()) keys.push('nlink')
  if (exact) keys.push('size', 'mtimeNs', 'ctimeNs')
  return keys.every((k) => x.info[k] === y.info[k])
}
function portabilityPrivate(
  a: PortabilityAttempt,
  n: PortabilityNode,
  directory: boolean,
  metadataOnlyControl = false,
): void {
  const i = n.info
  if (
    i.isSymbolicLink() ||
    (directory ? !i.isDirectory() : !i.isFile()) ||
    i.uid !== BigInt(process.getuid!()) ||
    (i.mode & 0o077n) !== 0n ||
    (directory ? (i.mode & 0o777n) !== 0o700n : i.nlink !== 1n)
  )
    portabilityDeny(a, exportOperation(a.kind) ? 'invalid-source' : 'invalid-bundle')
  if (
    !directory &&
    !metadataOnlyControl &&
    a.controlInodes.some((c) => c.info.dev === i.dev && c.info.ino === i.ino)
  )
    portabilityChanged(a, 'source-changed')
}
function rememberPortabilityDirectory(a: PortabilityAttempt, node: PortabilityNode): void {
  const previous = a.directoryPins.get(node.path)
  if (previous && !samePortabilityNode(previous, node, false))
    portabilityChanged(a, 'destination-changed')
  if (!previous) a.directoryPins.set(node.path, node)
}
async function portabilityPath(
  a: PortabilityAttempt,
  path: string,
  directory: boolean,
): Promise<PortabilityNode[]> {
  if (Buffer.byteLength(path) > 4096) portabilityDeny(a, 'limit-exceeded')
  const parts = path.split('/').filter(Boolean),
    nodes: PortabilityNode[] = []
  let current = '',
    sticky = false
  for (let i = 0; i < parts.length; i++) {
    current += '/' + parts[i]
    const n = (await portabilityStat(a, current))!
    const prior = a.directoryPins.get(current)
    if (prior && !samePortabilityNode(prior, n, false)) portabilityChanged(a, 'source-changed')
    if (i === parts.length - 1) portabilityPrivate(a, n, directory)
    else {
      const s = n.info,
        uid = BigInt(process.getuid!())
      const isSticky = s.uid === 0n && (s.mode & 0o1000n) !== 0n
      if (
        !s.isDirectory() ||
        s.isSymbolicLink() ||
        (s.uid !== uid && s.uid !== 0n) ||
        ((s.mode & 0o022n) !== 0n && !isSticky) ||
        (sticky && (s.uid !== uid || (s.mode & 0o777n) !== 0o700n))
      )
        portabilityDeny(a, 'destination-unsafe')
      sticky = isSticky
    }
    if (n.info.isDirectory()) rememberPortabilityDirectory(a, n)
    nodes.push(n)
  }
  if (sticky && nodes.at(-1)!.info.uid !== BigInt(process.getuid!()))
    portabilityDeny(a, 'destination-unsafe')
  if ((await portabilityIO(a, () => realpath(path))) !== path)
    portabilityChanged(a, 'source-changed')
  return nodes
}
async function portabilityRecheck(
  a: PortabilityAttempt,
  nodes: readonly PortabilityNode[],
  exact = true,
): Promise<void> {
  for (const n of nodes) {
    const now = await portabilityStat(a, n.path)
    if (!now || !samePortabilityNode(n, now, exact)) portabilityChanged(a, 'source-changed')
  }
}
async function portabilityOpen(
  a: PortabilityAttempt,
  path: string,
  flags: number,
  mode?: number,
): Promise<FileHandle> {
  await portabilityOwned(a)
  portabilityStep(a)
  portabilityStep(a) // Reserve the mandatory actual close before construction.
  return trackedFactory(
    a.s,
    'file',
    () => {
      portabilityGuard(a)
      return open(path, flags, mode)
    },
    [],
    undefined,
    true,
  )
}
async function portabilityNames(a: PortabilityAttempt, path: string): Promise<string[]> {
  const chain = await portabilityPath(a, path, true)
  await portabilityOwned(a)
  portabilityStep(a)
  portabilityStep(a) // Cleanup cannot be refused after a handle was created.
  const dir = await trackedFactory(
    a.s,
    'directory',
    () => {
      portabilityGuard(a)
      return opendir(path, { bufferSize: 1 })
    },
    [],
    undefined,
    true,
  )
  const names: string[] = []
  try {
    for (;;) {
      await portabilityOwned(a)
      portabilityStep(a)
      const entry = await dir.read()
      if (!entry) break
      if (++a.observations > a.limits.observations || names.length >= a.limits.entries)
        portabilityDeny(a, 'limit-exceeded')
      names.push(entry.name)
    }
    await portabilityRecheck(a, chain.slice(0, -1), false)
    await portabilityRecheck(a, chain.slice(-1))
    return names.sort()
  } catch (error) {
    portabilityFailure(a, error)
    throw error
  } finally {
    await dir.close()
  }
}
async function portabilityRead(
  a: PortabilityAttempt,
  path: string,
  max: number,
): Promise<{ bytes: Uint8Array; node: PortabilityNode }> {
  const chain = await portabilityPath(a, path, false),
    node = chain.at(-1)!
  if (node.info.size > BigInt(max)) portabilityDeny(a, 'limit-exceeded')
  const handle = await portabilityOpen(
    a,
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const opened = { path, info: await handle.stat({ bigint: true }) }
    if (!samePortabilityNode(node, opened)) portabilityChanged(a, 'source-changed')
    const buffer = Buffer.alloc(Number(node.info.size) + 1)
    let used = 0
    for (;;) {
      await portabilityOwned(a)
      portabilityStep(a)
      if (a.readBytes + buffer.length - used > a.limits.readBytes)
        portabilityDeny(a, 'limit-exceeded')
      const { bytesRead } = await handle.read(buffer, used, buffer.length - used, used)
      a.readBytes += bytesRead || 1
      if (!bytesRead) break
      used += bytesRead
      if (used > Number(node.info.size)) portabilityChanged(a, 'source-changed')
    }
    if (
      used !== Number(node.info.size) ||
      !samePortabilityNode(node, { path, info: await handle.stat({ bigint: true }) })
    )
      portabilityChanged(a, 'source-changed')
    await portabilityRecheck(a, chain.slice(0, -1), false)
    await portabilityRecheck(a, [node])
    return { bytes: new Uint8Array(buffer.subarray(0, used)), node }
  } catch (error) {
    portabilityFailure(a, error)
    throw error
  } finally {
    await handle.close()
  }
}
async function snapshotStandaloneSource(a: PortabilityAttempt): Promise<PortabilitySource> {
  a.stage = 'source-snapshot'
  const root = a.s.root,
    names = await portabilityNames(a, root)
  const layout = a.kit.selectSourceLayout(names)
  const memory = resolve(root, 'memories'),
    ids = a.kit.selectSourceFacts(await portabilityNames(a, memory))
  const nodes: PortabilityNode[] = [
    (await portabilityStat(a, root))!,
    (await portabilityStat(a, memory))!,
  ]
  for (const cache of layout.caches) {
    const n = (await portabilityStat(a, resolve(root, cache)))!
    portabilityPrivate(a, n, false)
    nodes.push(n) // metadata only, never raw-open caches
  }
  let configHash: string | null = null,
    configBytes: Uint8Array | null = null
  if (layout.config) {
    const read = await portabilityRead(
      a,
      resolve(root, 'config.yaml'),
      a.kit.PORTABILITY_LIMITS.configBytes,
    )
    configBytes = read.bytes
    configHash = a.kit.bundleHash(read.bytes)
    nodes.push(read.node)
  } else if (await portabilityStat(a, resolve(root, 'config.yaml'), true))
    portabilityChanged(a, 'source-changed')
  const config = a.kit.parseSourcePrivacy(configBytes)
  const facts: PortabilitySource['facts'] = [],
    factHashes: string[] = []
  let total = 0
  for (const id of ids) {
    const read = await portabilityRead(
      a,
      resolve(memory, id + '.md'),
      a.kit.PORTABILITY_LIMITS.fileBytes,
    )
    total += read.bytes.byteLength
    if (total > a.kit.PORTABILITY_LIMITS.payloadBytes) portabilityDeny(a, 'limit-exceeded')
    nodes.push(read.node)
    factHashes.push(a.kit.bundleHash(read.bytes))
    facts.push({ role: 'fact', id, bytes: read.bytes })
  }
  await portabilityRecheck(a, nodes)
  return { names, ids, nodes, configHash, factHashes, config, facts }
}
async function verifyPortabilityDirectory(
  a: PortabilityAttempt,
  root: string,
  expected?: LimitedProjection,
) {
  a.stage = 'verify'
  const nodes: PortabilityNode[] = []
  const invalid = (): never =>
    expected ? portabilityChanged(a, 'invalid-bundle') : portabilityDeny(a, 'invalid-bundle')
  const exactNames = async (dir: string, names: string[]) => {
    if (JSON.stringify(await portabilityNames(a, dir)) !== JSON.stringify([...names].sort()))
      invalid()
    nodes.push((await portabilityStat(a, dir))!)
  }
  await exactNames(root, ['manifest.json', 'data'])
  const manifestRead = await portabilityRead(
    a,
    resolve(root, 'manifest.json'),
    a.kit.PORTABILITY_LIMITS.manifestBytes,
  )
  let manifest: ReturnType<PortabilityKit['parseBundleManifest']>
  try {
    manifest = a.kit.parseBundleManifest(manifestRead.bytes)
    a.kit.fixedBundleLayout(manifest)
  } catch {
    return invalid()
  }
  await exactNames(resolve(root, 'data'), ['facts', 'privacy'])
  await exactNames(
    resolve(root, 'data/facts'),
    manifest.entries.filter((e) => e.role === 'fact').map((e) => e.id + '.md'),
  )
  await exactNames(resolve(root, 'data/privacy'), ['owner.json'])
  const payloads: BundlePayload[] = []
  nodes.push(manifestRead.node)
  for (const e of manifest.entries) {
    const read = await portabilityRead(a, resolve(root, e.path), a.kit.PORTABILITY_LIMITS.fileBytes)
    payloads.push({ path: e.path, bytes: read.bytes })
    nodes.push(read.node)
  }
  try {
    a.kit.verifyBundlePayloads(manifestRead.bytes, payloads)
    if (
      expected &&
      a.kit.bundleHash(manifestRead.bytes) !==
        a.kit.bundleHash(a.kit.encodeBundleManifest(expected.manifest))
    )
      invalid()
  } catch {
    return invalid()
  }
  await portabilityRecheck(a, nodes)
  const summary = {
    files: manifest.counts.files,
    payloadBytes: manifest.counts.bytes,
    manifestSha256: a.kit.bundleHash(manifestRead.bytes),
  }
  return { nodes, summary }
}
async function syncPortabilityDirectory(a: PortabilityAttempt, path: string): Promise<void> {
  const chain = await portabilityPath(a, path, true),
    node = chain.at(-1)!
  const h = await portabilityOpen(
    a,
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  )
  try {
    if (!samePortabilityNode(node, { path, info: await h.stat({ bigint: true }) }))
      portabilityChanged(a, 'destination-changed')
    await portabilityOwned(a)
    portabilityStep(a)
    await h.sync()
    await portabilityRecheck(a, chain.slice(0, -1), false)
    await portabilityRecheck(a, [node])
  } catch (error) {
    portabilityFailure(a, error)
    throw error
  } finally {
    await h.close()
  }
}
async function writePortabilityFile(
  a: PortabilityAttempt,
  path: string,
  bytes: Uint8Array,
): Promise<void> {
  const h = await portabilityOpen(
    a,
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  )
  try {
    const n = { path, info: await h.stat({ bigint: true }) }
    portabilityPrivate(a, n, false)
    let offset = 0
    while (offset < bytes.byteLength) {
      await portabilityOwned(a)
      portabilityStep(a)
      if (a.writeBytes + bytes.byteLength - offset > a.limits.writeBytes)
        portabilityDeny(a, 'limit-exceeded')
      const { bytesWritten } = await h.write(bytes, offset, bytes.byteLength - offset, offset)
      if (!bytesWritten) portabilityChanged(a, 'io-unconfirmed')
      offset += bytesWritten
      a.writeBytes += bytesWritten
    }
    await portabilityOwned(a)
    portabilityStep(a)
    await h.sync()
    const after = { path, info: await h.stat({ bigint: true }) }
    if (!samePortabilityNode(n, after, false) || after.info.size !== BigInt(bytes.byteLength))
      portabilityChanged(a, 'destination-changed')
    await portabilityRecheck(a, [after])
  } catch (error) {
    portabilityFailure(a, error)
    throw error
  } finally {
    await h.close()
  }
}
async function publishProjectedBundle(
  a: PortabilityAttempt,
  source: PortabilitySource,
  projection: LimitedProjection,
  target: NormalizedExportRequest['destination'],
): Promise<void> {
  if (a.source !== source) portabilityChanged(a, 'context-denied')
  a.stage = 'destination-create'
  const envelope = resolve(target.parentDir, target.name),
    stage = resolve(envelope, '.stage_' + a.id.slice(3)),
    final = resolve(envelope, 'bundle')
  const relativeSource = relative(a.s.root, envelope),
    relativeTarget = relative(envelope, a.s.root)
  if (
    !relativeSource ||
    !relativeTarget ||
    !relativeSource.startsWith('../') ||
    !relativeTarget.startsWith('../')
  )
    portabilityDeny(a, 'destination-unsafe')
  const parentChain = await portabilityPath(a, target.parentDir, true)
  // A tracked READ-ONLY observation may refuse a genuinely preexisting
  // envelope before destination effects. A later mkdir race is NOT this case.
  if (await portabilityStat(a, envelope, true)) portabilityDeny(a, 'destination-exists')
  await syncPortabilityDirectory(a, target.parentDir)
  await portabilityIO(a, () => {
    a.remainder = 'unknown'
    return mkdir(envelope, { mode: 0o700 })
  })
  a.remainder = 'private-envelope-retained'
  a.publication = 'staging-only'
  a.durability = 'unconfirmed'
  const envelopeNode = (await portabilityStat(a, envelope))!
  portabilityPrivate(a, envelopeNode, true)
  rememberPortabilityDirectory(a, envelopeNode)
  const directories = [
    stage,
    resolve(stage, 'data'),
    resolve(stage, 'data/facts'),
    resolve(stage, 'data/privacy'),
  ]
  for (const dir of directories) {
    await portabilityIO(a, () => mkdir(dir, { mode: 0o700 }))
    const created = (await portabilityStat(a, dir))!
    portabilityPrivate(a, created, true)
    rememberPortabilityDirectory(a, created)
  }
  a.stage = 'write'
  for (const payload of projection.payloads)
    await writePortabilityFile(a, resolve(stage, payload.path), payload.bytes)
  await writePortabilityFile(
    a,
    resolve(stage, 'manifest.json'),
    a.kit.encodeBundleManifest(projection.manifest),
  )
  for (const dir of [...directories].reverse()) await syncPortabilityDirectory(a, dir)
  const verified = await verifyPortabilityDirectory(a, stage, projection)
  a.rechecking = true
  const current = await snapshotStandaloneSource(a)
  a.rechecking = false
  if (
    JSON.stringify(source.names) !== JSON.stringify(current.names) ||
    JSON.stringify(source.ids) !== JSON.stringify(current.ids) ||
    source.configHash !== current.configHash ||
    JSON.stringify(source.factHashes) !== JSON.stringify(current.factHashes) ||
    source.nodes.length !== current.nodes.length ||
    source.nodes.some(
      (n, i) => n.path !== current.nodes[i].path || !samePortabilityNode(n, current.nodes[i]),
    )
  )
    portabilityChanged(a, 'source-changed')
  await portabilityRecheck(a, parentChain, false)
  if (!samePortabilityNode(envelopeNode, (await portabilityStat(a, envelope))!, false))
    portabilityChanged(a, 'destination-changed')
  if (JSON.stringify(await portabilityNames(a, envelope)) !== JSON.stringify([basename(stage)]))
    portabilityChanged(a, 'destination-changed')
  await portabilityRecheck(a, verified.nodes)
  if (await portabilityStat(a, final, true)) portabilityChanged(a, 'destination-changed')
  requireClean(a.s)
  a.stage = 'publication'
  await portabilityIO(a, () => {
    a.publication = 'rename-unconfirmed'
    return rename(stage, final)
  })
  const published = (await portabilityStat(a, final))!
  // Rename may change ctime; only the known name transition is accepted here.
  if (!samePortabilityNode(verified.nodes[0], published, false))
    portabilityChanged(a, 'destination-changed')
  a.publication = 'verified-visible'
  a.summary = verified.summary
  await syncPortabilityDirectory(a, envelope)
  await syncPortabilityDirectory(a, target.parentDir)
  await portabilityRecheck(a, parentChain, false)
  if (
    !samePortabilityNode(envelopeNode, (await portabilityStat(a, envelope))!, false) ||
    !samePortabilityNode(published, (await portabilityStat(a, final))!)
  )
    portabilityChanged(a, 'destination-changed')
  if (JSON.stringify(await portabilityNames(a, envelope)) !== JSON.stringify(['bundle']))
    portabilityChanged(a, 'destination-changed')
  a.durability = 'directory-sync-confirmed'
}
function portabilitySnapshot(a: PortabilityAttempt, pending = false): FixedPortabilityReceipt {
  const s = a.s,
    resources =
      s.pending.size ||
      [...s.handles].some(
        (h) => h.state === 'constructing' || h.state === 'closing' || h.state === 'open',
      )
        ? 'pending'
        : s.fault || [...s.handles].some((h) => h.state !== 'closed')
          ? 'unconfirmed'
          : 'closed'
  const success = !pending && !a.code && s.phase === 'closed' && resources === 'closed'
  const common = {
    operation: a.kind,
    operationId: a.id,
    outcome: pending ? 'pending' : 'blocked',
    code: pending ? 'wait-expired' : (a.code ?? 'lifetime-unconfirmed'),
    stage: a.stage,
    resources,
  }
  if (canonicalOperation(a.kind)) {
    const exported =
      success &&
      exportOperation(a.kind) &&
      a.canonicalRechecked === true &&
      s.releaseState === 'complete' &&
      a.publication === 'verified-visible' &&
      a.durability === 'directory-sync-confirmed'
    const verified = success && a.kind === 'verify-canonical-snapshot' && !!a.summary
    return nativeKit(a).nativeSnapshotReceipt({
      ...common,
      ...(exported
        ? { outcome: 'exported', code: 'canonical-snapshot-exported', stage: 'closed' }
        : verified
          ? { outcome: 'verified', code: 'supplied-set-intact', stage: 'closed' }
          : {}),
      sourceEnumeration: exportOperation(a.kind)
        ? a.canonicalRechecked
          ? 'held-two-cut'
          : 'unproven'
        : 'not-applicable',
      publication: a.publication,
      durability: a.durability,
      release: exportOperation(a.kind)
        ? s.releaseState === 'complete'
          ? 'complete'
          : s.releaseState === 'attempted'
            ? 'unconfirmed'
            : 'not-attempted'
        : 'not-applicable',
      remainder: exported ? 'none' : a.remainder,
      files: a.summary?.files ?? 0,
    })
  }
  if (a.kind === 'verify-standalone-fact-bundle')
    return a.kit.portabilityReceipt(
      success
        ? {
            ...common,
            outcome: 'verified-provided-set',
            code: 'provided-set-intact',
            stage: 'closed',
            sourceOwnership: 'not-applicable',
            summary: a.summary,
          }
        : { ...common, sourceOwnership: 'not-applicable' },
    )
  const exported =
    success &&
    s.releaseState === 'complete' &&
    a.publication === 'verified-visible' &&
    a.durability === 'directory-sync-confirmed'
  return a.kit.portabilityReceipt({
    ...common,
    ...(exported
      ? { outcome: 'exported-limited', code: 'standalone-facts-only', stage: 'closed' }
      : {}),
    publication: a.publication,
    durability: a.durability,
    release:
      s.releaseState === 'complete'
        ? 'complete'
        : s.releaseState === 'attempted'
          ? 'unconfirmed'
          : 'not-attempted',
    remainder: exported ? 'none' : a.remainder,
    ...(a.summary ? { summary: a.summary } : {}),
    ...(a.projectionCode && a.code === 'unsupported-projection' && !pending
      ? { projectionCode: a.projectionCode }
      : {}),
  })
}
async function runSealedExport(
  a: PortabilityAttempt,
  request: NormalizedExportRequest | NativeSnapshotExportRequest,
): Promise<void> {
  const s = a.s
  requireClean(s)
  if (s.timedOut) portabilityDeny(a, 'observation-expired-before-action')
  s.phase = 'sealed-held'
  const context = Object.freeze(Object.create(null)) as object
  const record = { session: s, epoch: s.epoch, used: true },
    frame = { context, active: true }
  contexts.set(context, record)
  a.context = context
  s.phase = 'action'
  try {
    await actionFrame.run(frame, async () => {
      await portabilityOwned(a)
      a.controlInodes = [
        (await portabilityStat(a, resolve(s.root, '.wallet-runtime.lock')))!,
        (await portabilityStat(a, resolve(s.root, '.wallet-runtime-lease/owner.sqlite')))!,
      ] // never open/read/hash/sync the held SQLite inode
      if (a.kind === 'export-canonical-snapshot') {
        await runCanonicalExportAction(a, request as NativeSnapshotExportRequest)
        return
      }
      if (a.kind !== 'export-standalone-facts') portabilityChanged(a, 'context-denied')
      const source = await snapshotStandaloneSource(a)
      a.source = source
      a.stage = 'projection'
      const projection = a.kit.projectBundleRecords({
        mode: (request as NormalizedExportRequest).mode,
        snapshot: {
          id: 'exp_' + randomBytes(16).toString('hex'),
          walletId: 'export_local_' + randomBytes(16).toString('hex'),
          at: new Date().toISOString(),
        },
        config: source.config,
        records: source.facts,
        lifecycle: null,
        recallPolicy: null,
        suppression: null,
        grants: null,
      })
      if (projection.status === 'unsupported')
        throw new a.kit.PortabilityRefusal('unsupported-projection', projection.code)
      if (projection.status !== 'limited') portabilityDeny(a, 'invalid-source')
      a.kit.fixedBundleLayout(projection.manifest)
      await publishProjectedBundle(a, source, projection, request.destination)
    })
  } catch (e) {
    portabilityFailure(a, e)
    throw e
  } finally {
    frame.active = false
    contexts.delete(context)
    a.context = undefined
    s.epoch++
  }
}
async function runPortability(
  a: PortabilityAttempt,
  request: FixedPortabilityRequest,
): Promise<FixedPortabilityReceipt> {
  const s = a.s,
    frame = { session: s, epoch: s.epoch, active: true }
  return offlineFrame.run(frame, async () => {
    try {
      if (!process.getuid || !constants.O_NOFOLLOW || !constants.O_DIRECTORY)
        portabilityDeny(a, 'unsupported-runtime-lease')
      if (!(await portabilityStat(a, s.root, true)))
        portabilityDeny(a, exportOperation(a.kind) ? 'invalid-source' : 'invalid-bundle')
      const initialChain = await portabilityPath(a, s.root, true)
      if (exportOperation(a.kind)) {
        a.stage = 'acquiring'
        s.owner = await acquireLeasedRuntimeOwner(s.root)
        if (!s.claim?.actual || s.claim.state !== 'closed')
          portabilityChanged(a, 'lifetime-unconfirmed')
        requireClean(s)
        if (s.owner.capability?.mode !== 'sqlite-writer-and-file-nonce')
          portabilityDeny(a, 'unsupported-runtime-lease')
        await portabilityRecheck(a, initialChain, false)
        new WalletRuntime(construction, s.owner, 'standalone')
        a.stage = 'sealing'
        s.phase = 'preparing'
        s.cutoff!()
        s.phase = 'draining'
        await s.closeHeld!()
        await closeOfflineHandles(s)
        requireClean(s)
        if (s.timedOut) portabilityDeny(a, 'observation-expired-before-action')
        await runSealedExport(a, request as NormalizedExportRequest | NativeSnapshotExportRequest)
      } else {
        s.phase = 'preparing'
        if (s.timedOut) portabilityDeny(a, 'observation-expired-before-action')
        switch (a.kind) {
          case 'verify-standalone-fact-bundle':
            a.summary = (await verifyPortabilityDirectory(a, s.root)).summary
            break
          case 'verify-canonical-snapshot':
            a.summary = (await verifyCanonicalDirectory(a, s.root)).summary
            break
          default:
            portabilityChanged(a, 'context-denied')
        }
        await portabilityRecheck(a, initialChain)
      }
    } catch (e) {
      if (portabilityFailure(a, e) && e instanceof a.kit.PortabilityRefusal) {
        a.code = e.code
        a.projectionCode = e.projectionCode
      } else {
        a.code ??= !exportOperation(a.kind)
          ? 'io-unconfirmed'
          : s.owner
            ? 'lifetime-unconfirmed'
            : 'owner-unavailable'
        poison(s)
      }
    }
    // Outside the revoked action ALS frame. Faults are latched BEFORE cleanup.
    try {
      a.stage = 'finalizing'
      s.phase = 'finalizing'
      s.cutoff?.()
      await s.drain?.()
      await closeOfflineHandles(s)
      requireClean(s)
      if (s.owner) {
        await s.owner.assert()
        requireClean(s)
        s.phase = 'releasing'
        a.stage = 'releasing'
        if (s.release) await s.release()
        else await s.owner.release()
        requireClean(s)
        s.releaseState = 'complete'
      }
      s.phase = 'closed'
      a.stage = 'closed'
    } catch {
      if (s.phase === 'releasing' || s.releaseState === 'attempted') {
        s.phase = 'release-unconfirmed'
        a.stage = 'release-unconfirmed'
        a.code = 'release-unconfirmed'
      } else {
        poison(s)
        s.phase = 'blocked-held'
        a.stage = 'blocked-held'
        a.code ??= 'lifetime-unconfirmed'
      }
    } finally {
      frame.active = false
    }
    const result = portabilitySnapshot(a)
    a.result = result
    if (!s.fault && s.phase === 'closed') {
      portabilityLive.delete(a.id)
      offlineAttempts.delete(s)
      if (offlineRoots.get(s.root) === s) offlineRoots.delete(s.root)
      if (verificationRoots.get(s.root) === s) verificationRoots.delete(s.root)
      portabilityTerminal.set(a.id, result)
      while (portabilityTerminal.size > 64)
        portabilityTerminal.delete(portabilityTerminal.keys().next().value!)
    }
    return result
  })
}
async function loadPortabilityKit(): Promise<PortabilityKit> {
  const [data, bundle, projection] = await Promise.all([
    import('./wallet-portability.js'),
    import('./wallet-bundle.js'),
    import('./wallet-bundle-projection.js'),
  ])
  return { ...data, ...bundle, ...projection }
}
function deniedPortability(
  kit: PortabilityKit,
  kind: PortabilityAttempt['kind'],
  code: PortabilityCode,
  native?: NativeSnapshotKit,
): FixedPortabilityReceipt {
  const common = {
    operation: kind,
    operationId: null,
    outcome: 'blocked',
    code,
    stage: 'validation',
    resources: 'closed',
  }
  if (canonicalOperation(kind)) {
    if (!native) throw new Error('native-kit-required')
    return native.nativeSnapshotReceipt({
      ...common,
      sourceEnumeration: exportOperation(kind) ? 'unproven' : 'not-applicable',
      publication: 'none',
      durability: 'not-applicable',
      release: exportOperation(kind) ? 'not-attempted' : 'not-applicable',
      remainder: 'none',
      files: 0,
    })
  }
  return kit.portabilityReceipt(
    kind === 'export-standalone-facts'
      ? {
          ...common,
          publication: 'none',
          durability: 'not-applicable',
          release: 'not-attempted',
          remainder: 'none',
        }
      : { ...common, sourceOwnership: 'not-applicable' },
  )
}
async function dispatchPortability(
  kit: PortabilityKit,
  kind: PortabilityAttempt['kind'],
  request: FixedPortabilityRequest,
  native?: NativeSnapshotKit,
): Promise<FixedPortabilityReceipt> {
  if (canonicalOperation(kind) !== !!native) throw new Error('native-kit-mismatch')
  if (canonicalOperation(kind) && (!('operation' in request) || request.operation !== kind))
    throw new Error('native-operation-mismatch')
  if (exportOperation(kind) !== 'walletDir' in request) throw new Error('operation-root-mismatch')
  if (activity.getStore() || offlineFrame.getStore() || actionFrame.getStore())
    return deniedPortability(kit, kind, 'context-denied', native)
  const root = 'walletDir' in request ? request.walletDir : request.bundleDir
  if (portabilityLive.size >= 16) return deniedPortability(kit, kind, 'capacity', native)
  if (offlineRoots.has(root) || verificationRoots.has(root))
    return deniedPortability(kit, kind, 'root-retained', native)
  const s: OfflineSession = {
    root,
    phase: 'acquiring',
    epoch: 0,
    fault: false,
    timedOut: false,
    releaseState: 'none',
    handles: new Set(),
    pending: new Set(),
    keys: new Set([root]),
  }
  const a: PortabilityAttempt = {
    id: 'op_' + randomBytes(16).toString('hex'),
    kind,
    s,
    kit,
    nativeKit: native,
    limits: native ? native.NATIVE_SNAPSHOT_LIMITS : kit.PORTABILITY_LIMITS,
    stage: 'validation',
    publication: 'none',
    durability: 'not-applicable',
    remainder: 'none',
    steps: 0,
    observations: 0,
    readBytes: 0,
    writeBytes: 0,
    directoryPins: new Map(),
    controlInodes: [],
  }
  s.portability = a
  portabilityLive.set(a.id, a)
  offlineAttempts.add(s)
  if (exportOperation(kind)) offlineRoots.set(root, s)
  else verificationRoots.set(root, s)
  const task = runPortability(a, request)
  a.task = task
  if (exportOperation(kind))
    s.task = task as Promise<StandaloneFactExportReceipt | NativeSnapshotObservation>
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      s.timedOut = true
      resolve(portabilitySnapshot(a, true))
    }, request.waitMs)
    task.then(
      (result) => {
        clearTimeout(timer)
        resolve(result)
      },
      () => {
        clearTimeout(timer)
        poison(s)
        s.phase = 'blocked-held'
        a.stage = 'blocked-held'
        a.code = 'lifetime-unconfirmed'
        resolve(portabilitySnapshot(a))
      },
    )
  })
}
// Copy caller data synchronously before even the fixed pure-module import await.
function copyPortabilityOptions(value: unknown, depth = 0): unknown {
  if (
    value === undefined ||
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'number'
  )
    return value
  if (typeof value === 'string') {
    if (Buffer.byteLength(value) > 4096) throw new Error('input')
    return value
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 2)
    throw new Error('input')
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) throw new Error('input')
  const keys = Reflect.ownKeys(value)
  if (keys.length > 4) throw new Error('input')
  const copied: Record<string, unknown> = Object.create(null)
  for (const key of keys) {
    if (typeof key !== 'string') throw new Error('input')
    const d = Object.getOwnPropertyDescriptor(value, key)!
    if (!d.enumerable || !('value' in d)) throw new Error('input')
    copied[key] = copyPortabilityOptions(d.value, depth + 1)
  }
  return copied
}
/** Both modes omit raw. Export-local walletId is NOT durable source identity. */
export async function exportStandaloneFactsOffline(
  walletDir: string,
  options: StandaloneFactExportOptions,
): Promise<StandaloneFactExportReceipt> {
  let copied: unknown,
    invalid = false
  try {
    copied = copyPortabilityOptions(options)
  } catch {
    invalid = true
  }
  const kit = await loadPortabilityKit()
  let request: NormalizedExportRequest
  try {
    if (invalid) throw new Error('input')
    request = kit.normalizeExportRequest(walletDir, copied)
  } catch {
    return deniedPortability(
      kit,
      'export-standalone-facts',
      'invalid-input',
    ) as StandaloneFactExportReceipt
  }
  return dispatchPortability(
    kit,
    'export-standalone-facts',
    request,
  ) as Promise<StandaloneFactExportReceipt>
}
/** Read-only provided-set integrity; no source owner, controls or restore proof. */
export async function verifyStandaloneFactBundleOffline(
  bundleDir: string,
  options: StandaloneFactVerifyOptions = {},
): Promise<StandaloneFactVerifyReceipt> {
  let copied: unknown,
    invalid = false
  try {
    copied = copyPortabilityOptions(options)
  } catch {
    invalid = true
  }
  const kit = await loadPortabilityKit()
  let request: NormalizedVerifyRequest
  try {
    if (invalid) throw new Error('input')
    request = kit.normalizeVerifyRequest(bundleDir, copied)
  } catch {
    return deniedPortability(
      kit,
      'verify-standalone-fact-bundle',
      'invalid-input',
    ) as StandaloneFactVerifyReceipt
  }
  return dispatchPortability(
    kit,
    'verify-standalone-fact-bundle',
    request,
  ) as Promise<StandaloneFactVerifyReceipt>
}
/** No I/O or retries. Unknown/evicted IDs are NOT permission to repeat. */
export function observeOfflinePortability(
  operationId: string,
): FixedPortabilityReceipt | { readonly outcome: 'unknown-operation'; readonly authority: 'none' } {
  if (typeof operationId !== 'string' || !/^op_[a-f0-9]{32}$/.test(operationId))
    return Object.freeze({ outcome: 'unknown-operation', authority: 'none' })
  const a = portabilityLive.get(operationId)
  return a
    ? (a.result ?? portabilitySnapshot(a, true))
    : (portabilityTerminal.get(operationId) ??
        Object.freeze({ outcome: 'unknown-operation', authority: 'none' }))
}

async function snapshotCanonicalSource(a: PortabilityAttempt): Promise<CanonicalNativeSource> {
  const kit = nativeKit(a)
  if (a.kind !== 'export-canonical-snapshot' || !a.nativeIdentity || !a.context)
    portabilityChanged(a, 'context-denied')
  a.stage = 'source-snapshot'
  const metadata: NativeSourceEntry[] = []
  const nodes: PortabilityNode[] = [(await portabilityStat(a, a.s.root))!]
  const aliases = new Set<string>()
  const walk = async (relativeDir: string): Promise<void> => {
    const names = await portabilityNames(a, resolve(a.s.root, relativeDir))
    for (const name of names) {
      const p = relativeDir ? relativeDir + '/' + name : name
      if (
        Buffer.byteLength(p) > 512 ||
        p.split('/').length > 8 ||
        p.includes('\\') ||
        p.includes('%') ||
        p.includes(':') ||
        /[\p{Cc}]/u.test(p)
      )
        portabilityDeny(a, 'unsupported-source-layout')
      const alias = p.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC')
      if (aliases.has(alias)) portabilityDeny(a, 'unsupported-source-layout')
      aliases.add(alias)
      if (metadata.length >= kit.NATIVE_SNAPSHOT_LIMITS.entries)
        portabilityDeny(a, 'limit-exceeded')
      const role = classifyWalletInventoryPath(p)
      if (role.expected === 'unsupported' || role.artifact === 'staging')
        portabilityDeny(a, 'unsupported-source-layout')
      const n = (await portabilityStat(a, resolve(a.s.root, p)))!
      const directory = n.info.isDirectory()
      // Controls are metadata only. They can match held owner inodes, but must
      // still pass the same private kind/mode/link checks; no control open follows.
      portabilityPrivate(a, n, directory, role.artifact === 'control')
      if (role.artifact === 'control') {
        if (directory && p !== '.wallet-runtime-lease')
          portabilityDeny(a, 'unsupported-source-layout')
      } else if ((directory ? 'directory' : 'file') !== role.expected)
        portabilityDeny(a, 'unsupported-source-layout')
      metadata.push({ path: p, kind: directory ? 'directory' : 'file' })
      nodes.push(n)
      if (directory) await walk(p)
    }
  }
  await walk('')
  const selected = kit.selectNativeSnapshotEntries(metadata)
  const supplied: { path: string; bytes: Uint8Array }[] = []
  let total = 0
  for (const entry of selected) {
    if (!entry.maxBytes) continue // known metadata omissions and directories
    const max =
      entry.role === 'config'
        ? entry.maxBytes
        : Math.min(entry.maxBytes, kit.NATIVE_SNAPSHOT_LIMITS.payloadBytes - total)
    const read = await portabilityRead(a, resolve(a.s.root, entry.path), max)
    if (entry.role !== 'config') total += read.bytes.byteLength
    supplied.push({ path: entry.path, bytes: read.bytes })
  }
  await portabilityRecheck(a, nodes)
  const assembly = kit.assembleNativeSnapshotSource(
    metadata,
    supplied,
    a.nativeIdentity,
    a.nativeMode!,
  )
  return { metadata: selected.map(({ path, kind }) => ({ path, kind })), nodes, assembly }
}
async function verifyCanonicalDirectory(
  a: PortabilityAttempt,
  root: string,
  expected?: NativeProjection,
) {
  const kit = nativeKit(a)
  a.stage = 'verify'
  const nodes: PortabilityNode[] = []
  const invalid = (): never =>
    expected ? portabilityChanged(a, 'invalid-bundle') : portabilityDeny(a, 'invalid-bundle')
  const exactNames = async (dir: string, names: string[]) => {
    if (JSON.stringify(await portabilityNames(a, dir)) !== JSON.stringify([...names].sort()))
      invalid()
    nodes.push((await portabilityStat(a, dir))!)
  }
  await exactNames(root, ['snapshot.json', 'blobs'])
  const manifest = await portabilityRead(
    a,
    resolve(root, 'snapshot.json'),
    kit.NATIVE_SNAPSHOT_LIMITS.manifestBytes,
  )
  let layout: ReturnType<NativeSnapshotKit['nativeSnapshotDiskLayout']>
  try {
    layout = kit.nativeSnapshotDiskLayout(manifest.bytes)
  } catch {
    return invalid()
  }
  await exactNames(
    resolve(root, 'blobs'),
    layout.payloads.map((p) => basename(p.path)),
  )
  nodes.push(manifest.node)
  const payloads: { path: string; bytes: Uint8Array }[] = []
  for (const p of layout.payloads) {
    const read = await portabilityRead(a, resolve(root, p.path), p.bytes)
    nodes.push(read.node)
    payloads.push({ path: p.path, bytes: read.bytes })
  }
  const verification = kit.verifyNativeSnapshotFiles(manifest.bytes, payloads)
  if (verification.status !== 'intact-closed-supplied-set') invalid()
  if (
    expected &&
    a.kit.bundleHash(manifest.bytes) !==
      a.kit.bundleHash(kit.encodeCanonicalSnapshotV2(expected.snapshot))
  )
    invalid()
  await portabilityRecheck(a, nodes)
  return {
    nodes,
    summary: {
      files: payloads.length + 1,
      payloadBytes: payloads.reduce((sum, p) => sum + p.bytes.byteLength, 0),
      manifestSha256: a.kit.bundleHash(manifest.bytes),
    },
  }
}
async function runCanonicalExportAction(
  a: PortabilityAttempt,
  request: NativeSnapshotExportRequest,
): Promise<void> {
  const kit = nativeKit(a)
  const id = 's_' + randomBytes(16).toString('hex')
  a.nativeIdentity = {
    id,
    at: new Date().toISOString(),
    sourceWalletId: null,
    originKey: 'snapshot:' + id,
  }
  a.nativeMode = request.mode
  const source = await snapshotCanonicalSource(a)
  a.canonicalSource = source
  a.stage = 'projection'
  const projection = kit.projectNativeSnapshotSource(source.assembly)
  if (projection.status !== 'ready') portabilityDeny(a, 'unsupported-projection')
  kit.nativeSnapshotDiskLayout(kit.encodeCanonicalSnapshotV2(projection.snapshot))
  await publishCanonicalSnapshot(a, source, projection, request.destination)
}
async function loadNativeSnapshotKit(): Promise<NativeSnapshotKit> {
  const [data, wire] = await Promise.all([
    import('./wallet-snapshot-native.js'),
    import('./wallet-snapshot.js'),
  ])
  return { ...data, ...wire }
}
/** Fixed native v2 export. Observations and options are data, never authority. */
export async function exportCanonicalSnapshotOffline(
  walletDir: string,
  options: {
    destination: { parentDir: string; name: string }
    mode: import('./wallet-snapshot-types.js').Mode
    waitMs?: number
  },
): Promise<NativeSnapshotObservation> {
  let copied: unknown,
    invalid = false
  try {
    copied = copyPortabilityOptions(options)
  } catch {
    invalid = true
  }
  const [kit, native] = await Promise.all([loadPortabilityKit(), loadNativeSnapshotKit()])
  let request: NativeSnapshotExportRequest
  try {
    if (invalid) throw new Error('input')
    request = native.normalizeNativeSnapshotExport(walletDir, copied)
  } catch {
    return deniedPortability(
      kit,
      'export-canonical-snapshot',
      'invalid-input',
      native,
    ) as NativeSnapshotObservation
  }
  return dispatchPortability(
    kit,
    'export-canonical-snapshot',
    request,
    native,
  ) as Promise<NativeSnapshotObservation>
}
/** Reads only a supplied snapshot directory; cannot attest source enumeration. */
export async function verifyCanonicalSnapshotDirectoryOffline(
  bundleDir: string,
  options: { waitMs?: number } = {},
): Promise<NativeSnapshotObservation> {
  let copied: unknown,
    invalid = false
  try {
    copied = copyPortabilityOptions(options)
  } catch {
    invalid = true
  }
  const [kit, native] = await Promise.all([loadPortabilityKit(), loadNativeSnapshotKit()])
  let request: NativeSnapshotVerifyRequest
  try {
    if (invalid) throw new Error('input')
    request = native.normalizeNativeSnapshotVerify(bundleDir, copied)
  } catch {
    return deniedPortability(
      kit,
      'verify-canonical-snapshot',
      'invalid-input',
      native,
    ) as NativeSnapshotObservation
  }
  return dispatchPortability(
    kit,
    'verify-canonical-snapshot',
    request,
    native,
  ) as Promise<NativeSnapshotObservation>
}

async function publishCanonicalSnapshot(
  a: PortabilityAttempt,
  source: CanonicalNativeSource,
  projection: NativeProjection,
  target: NormalizedExportRequest['destination'],
): Promise<void> {
  if (a.canonicalSource !== source) portabilityChanged(a, 'context-denied')
  a.stage = 'destination-create'
  const envelope = resolve(target.parentDir, target.name),
    stage = resolve(envelope, '.stage_' + a.id.slice(3)),
    final = resolve(envelope, 'bundle')
  const relativeSource = relative(a.s.root, envelope),
    relativeTarget = relative(envelope, a.s.root)
  if (
    !relativeSource ||
    !relativeTarget ||
    !relativeSource.startsWith('../') ||
    !relativeTarget.startsWith('../')
  )
    portabilityDeny(a, 'destination-unsafe')
  const parentChain = await portabilityPath(a, target.parentDir, true)
  // A tracked READ-ONLY observation may refuse a genuinely preexisting
  // envelope before destination effects. A later mkdir race is NOT this case.
  if (await portabilityStat(a, envelope, true)) portabilityDeny(a, 'destination-exists')
  await syncPortabilityDirectory(a, target.parentDir)
  await portabilityIO(a, () => {
    a.remainder = 'unknown'
    return mkdir(envelope, { mode: 0o700 })
  })
  a.remainder = 'private-envelope-retained'
  a.publication = 'staging-only'
  a.durability = 'unconfirmed'
  const envelopeNode = (await portabilityStat(a, envelope))!
  portabilityPrivate(a, envelopeNode, true)
  rememberPortabilityDirectory(a, envelopeNode)
  const directories = [stage, resolve(stage, 'blobs')]
  for (const dir of directories) {
    await portabilityIO(a, () => mkdir(dir, { mode: 0o700 }))
    const created = (await portabilityStat(a, dir))!
    portabilityPrivate(a, created, true)
    rememberPortabilityDirectory(a, created)
  }
  a.stage = 'write'
  for (const payload of projection.payloads)
    await writePortabilityFile(a, resolve(stage, payload.path), payload.bytes)
  await writePortabilityFile(
    a,
    resolve(stage, 'snapshot.json'),
    nativeKit(a).encodeCanonicalSnapshotV2(projection.snapshot),
  )
  for (const dir of [...directories].reverse()) await syncPortabilityDirectory(a, dir)
  const verified = await verifyCanonicalDirectory(a, stage, projection)
  a.rechecking = true
  const current = await snapshotCanonicalSource(a)
  a.rechecking = false
  if (
    JSON.stringify(source.metadata) !== JSON.stringify(current.metadata) ||
    JSON.stringify(source.assembly.sourceHashes) !==
      JSON.stringify(current.assembly.sourceHashes) ||
    source.nodes.length !== current.nodes.length ||
    source.nodes.some(
      (n, i) => n.path !== current.nodes[i].path || !samePortabilityNode(n, current.nodes[i]),
    )
  )
    portabilityChanged(a, 'source-changed')
  await portabilityRecheck(a, parentChain, false)
  if (!samePortabilityNode(envelopeNode, (await portabilityStat(a, envelope))!, false))
    portabilityChanged(a, 'destination-changed')
  if (JSON.stringify(await portabilityNames(a, envelope)) !== JSON.stringify([basename(stage)]))
    portabilityChanged(a, 'destination-changed')
  await portabilityRecheck(a, verified.nodes)
  if (await portabilityStat(a, final, true)) portabilityChanged(a, 'destination-changed')
  // Final complete source identity observation, including directory membership metadata.
  // Only mandatory tracked ownership may await between this gate and rename;
  // uncooperative filesystem writers are not atomically excluded by these observations.
  a.rechecking = true
  await portabilityRecheck(a, current.nodes)
  a.canonicalRechecked = true
  requireClean(a.s)
  a.stage = 'publication'
  await portabilityIO(a, () => {
    a.publication = 'rename-unconfirmed'
    return rename(stage, final)
  })
  const published = (await portabilityStat(a, final))!
  // Rename may change ctime; only the known name transition is accepted here.
  if (!samePortabilityNode(verified.nodes[0], published, false))
    portabilityChanged(a, 'destination-changed')
  a.publication = 'verified-visible'
  a.summary = verified.summary
  await syncPortabilityDirectory(a, envelope)
  await syncPortabilityDirectory(a, target.parentDir)
  await portabilityRecheck(a, parentChain, false)
  if (
    !samePortabilityNode(envelopeNode, (await portabilityStat(a, envelope))!, false) ||
    !samePortabilityNode(published, (await portabilityStat(a, final))!)
  )
    portabilityChanged(a, 'destination-changed')
  if (JSON.stringify(await portabilityNames(a, envelope)) !== JSON.stringify(['bundle']))
    portabilityChanged(a, 'destination-changed')
  a.durability = 'directory-sync-confirmed'
}
