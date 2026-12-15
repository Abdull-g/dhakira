// Internal cooperative processing authority. Durable stamps are evidence, not tickets.
import { AsyncLocalStorage } from 'node:async_hooks'
import { type CaptureReceipt, readCommittedCapture } from '../capture/commit.js'
import { captureScope } from '../capture/privacy.js'
import {
  type ProcessingSourceStamp,
  type ProcessingStamp,
  validProcessingStamp,
} from './canonical-processing-codecs.js'
import {
  admitOwnerPrivacy,
  assertOwnerPrivacyEffect,
  assertOwnerPrivacyTicket,
  OwnerPrivacyError,
  readOwnerPrivacy,
  withOwnerPrivacyEffect,
} from './owner-privacy.js'
import type { OwnerPrivacyTicket, PrivacyAdmissionRequest } from './owner-privacy-types.js'
import { WalletWriteLockError, withWalletWriteLock } from './wallet-lock.js'
import {
  currentWalletRuntime,
  type WalletRuntime,
  WalletRuntimeError,
  withWalletActivity,
} from './wallet-runtime.js'

export {
  type ProcessingSourceStamp,
  type ProcessingStamp,
  validProcessingStamp,
} from './canonical-processing-codecs.js'

interface Grant {
  ticket: OwnerPrivacyTicket
  binding: PrivacyAdmissionRequest
}
interface Frame {
  owner: WalletRuntime
  walletDir: string
  revision: string
  enrolled: boolean
  active: boolean
  root: Grant
  grants: Grant[]
  sources: ProcessingSourceStamp[]
}
const frames = new AsyncLocalStorage<Frame>()
export class ProcessingHeldError extends Error {
  readonly code = 'PROCESSING_HELD'
  constructor() {
    super('Automatic processing held by privacy policy')
  }
}
export function isProcessingHeld(error: unknown): error is ProcessingHeldError | OwnerPrivacyError {
  return error instanceof ProcessingHeldError || error instanceof OwnerPrivacyError
}
function frame(admitting = true): Frame {
  const f = frames.getStore()
  // Runtime activities intentionally survive drain for cleanup. That lifetime is
  // not authority to begin more managed work, even in an inherited/nested frame.
  if (
    !f?.active ||
    f.owner !== currentWalletRuntime() ||
    (admitting && f.owner.status().phase !== 'open')
  )
    throw new ProcessingHeldError()
  return f
}
export function processingRevision(): string {
  return frame().revision
}
export function processingEnrolled(): boolean {
  return frame().enrolled
}
export function processingStamp(): ProcessingStamp {
  const f = frame()
  return { version: 1, revision: f.revision, sources: f.sources.map((s) => ({ ...s })) }
}
export function processingStampCurrent(stamp: ProcessingStamp | undefined): boolean {
  const f = frame()
  return stamp === undefined
    ? !f.enrolled
    : validProcessingStamp(stamp) && stamp.revision === f.revision
}
/** Root checks are scheduling/publication only; enrolled model calls need source grants. */
export function assertProcessingPrivacy(model = false): void {
  const f = frames.getStore()
  // Pure arbitrary-text utilities are not wallet-authority APIs. An actual wallet
  // activity without the private processing frame must never borrow that exception.
  if (!f) {
    if (currentWalletRuntime()) throw new ProcessingHeldError()
    return
  }
  assertFramePrivacy(frame(), model)
}
function assertFramePrivacy(f: Frame, model = false): void {
  assertOwnerPrivacyTicket(f.owner, f.root.ticket, f.root.binding)
  if (model && f.enrolled && !f.grants.length) throw new ProcessingHeldError()
  for (const g of f.grants) assertOwnerPrivacyTicket(f.owner, g.ticket, g.binding)
}
export async function withProcessingActivity<T>(
  walletDir: string,
  work: () => Promise<T>,
  runtime?: WalletRuntime,
): Promise<T> {
  const prior = frames.getStore()
  if (prior) {
    frame()
    await prior.owner.assertWallet(walletDir)
    assertProcessingPrivacy()
    return work()
  }
  return withWalletActivity(
    walletDir,
    'automatic-processing',
    async () => {
      const owner = currentWalletRuntime()!
      const snapshot = await readOwnerPrivacy(owner)
      if (
        !snapshot.revision ||
        snapshot.effective.processing !== 'allowed' ||
        snapshot.barrier !== 'open'
      )
        throw new ProcessingHeldError()
      // Recall-purpose root checks pause/revision without fabricating an exempt source
      // to bypass exclusions. It never grants processing of content: each source below
      // receives purpose=processing. Legacy root has no exclusion rules.
      const binding: PrivacyAdmissionRequest = {
        purpose: 'recall',
        expectedRevision: snapshot.revision,
        scope: { projectId: null, projectSource: 'unknown', tool: null, nativeSessionId: null },
      }
      const root = { binding, ticket: await admitOwnerPrivacy(owner, binding) }
      const f: Frame = {
        owner,
        walletDir,
        revision: snapshot.revision,
        enrolled: snapshot.status === 'enrolled',
        active: true,
        root,
        grants: [],
        sources: [],
      }
      return frames.run(f, async () => {
        try {
          assertProcessingPrivacy()
          return await work()
        } finally {
          f.active = false
        }
      })
    },
    runtime,
  ).catch((error) => {
    // Preserve the established engine verb's fail-fast writer-busy classification.
    // No retry or alternate owner acquisition follows this denial.
    if (error instanceof WalletRuntimeError && error.code === 'WALLET_RUNTIME_BUSY')
      throw new WalletWriteLockError('WALLET_WRITE_BUSY', 'runtime-owner-busy')
    throw error
  })
}
/** Inspect only verified receipts; used BEFORE reconstruction/grouping/counting. */
export async function processingSourceAllowed(
  walletDir: string,
  receipt: CaptureReceipt,
): Promise<boolean> {
  const f = frame()
  await f.owner.assertWallet(walletDir)
  assertProcessingPrivacy()
  if (
    (f.enrolled || receipt.plan.policyRevision?.startsWith('prv_')) &&
    receipt.plan.policyRevision !== f.revision
  )
    return false
  try {
    await admitOwnerPrivacy(f.owner, {
      purpose: 'processing',
      scope: captureScope(receipt.plan),
      expectedRevision: f.revision,
    })
    assertProcessingPrivacy()
    return true
  } catch {
    assertProcessingPrivacy()
    return false
  }
}
export function sourceProcessingStamp(
  receipt: CaptureReceipt,
  archiveId: string,
): ProcessingSourceStamp {
  return {
    eventId: receipt.eventId,
    planHash: receipt.planHash,
    archiveId,
    projectId: receipt.plan.projectId,
    tool: receipt.plan.tool,
    nativeSessionId: receipt.plan.sourceSessionId ?? null,
  }
}
/** Replay re-proves source receipt/identity; stamps alone cannot mint authority. */
export async function withProcessingSources<T>(
  walletDir: string,
  stamp: ProcessingStamp | undefined,
  work: () => Promise<T>,
): Promise<T> {
  const f = frame()
  await f.owner.assertWallet(walletDir)
  assertProcessingPrivacy()
  if (!processingStampCurrent(stamp) || (f.enrolled && !stamp?.sources.length))
    throw new ProcessingHeldError()
  const grants: Grant[] = []
  for (const source of stamp?.sources ?? []) {
    const found = await readCommittedCapture(walletDir, source.eventId)
    if (
      !found.ok ||
      !found.value ||
      found.value.planHash !== source.planHash ||
      !found.value.plan.intent.extract ||
      !found.value.plan.outputs.some((o) => o.kind === 'archive' && o.id === source.archiveId) ||
      !Object.entries(sourceProcessingStamp(found.value, source.archiveId)).every(
        ([key, value]) => source[key as keyof ProcessingSourceStamp] === value,
      ) ||
      !(await processingSourceAllowed(walletDir, found.value))
    )
      throw new ProcessingHeldError()
    const binding: PrivacyAdmissionRequest = {
      purpose: 'processing',
      expectedRevision: f.revision,
      scope: captureScope(found.value.plan),
    }
    grants.push({ binding, ticket: await admitOwnerPrivacy(f.owner, binding) })
  }
  const scoped: Frame = {
    ...f,
    active: true,
    grants,
    sources: stamp?.sources.map((s) => ({ ...s })) ?? [],
  }
  return frames.run(scoped, async () => {
    try {
      assertProcessingPrivacy()
      return await work()
    } finally {
      scoped.active = false
    }
  })
}
/** No model/lock wait under a permit. Existing whole-fact ownership remains reentrant. */
export async function withProcessingEffect<T>(
  walletDir: string,
  effect: () => Promise<T>,
): Promise<T> {
  const f = frame()
  await f.owner.assertWallet(walletDir)
  return withWalletWriteLock(walletDir, async () => {
    assertProcessingPrivacy()
    // All grants share this owner/revision, and every grant is checked before entry.
    const g = f.grants[0] ?? f.root
    // A throwing publication may already have performed a native effect. Let
    // the core latch that uncertainty BEFORE preserving the caller's error.
    // Proven validation-only outcomes may be returned as values, not disguised
    // as a successful permit after an arbitrary write/close exception.
    let callbackFailure: { error: unknown } | undefined
    let result:
      | { entered: true; value: T }
      | { entered: false; error: ProcessingHeldError | OwnerPrivacyError }
    try {
      result = await withOwnerPrivacyEffect(f.owner, g.ticket, g.binding, async (permit) => {
        // Ownership/permit admission awaited native I/O. Recheck at the actual
        // callback entry, before invoking any effect. A proven zero-effect denial
        // is a typed outcome, not an uncertain publication that poisons the core.
        try {
          assertProcessingPrivacy()
        } catch (error) {
          if (!isProcessingHeld(error)) throw error
          return { entered: false, error } as const
        }
        let value: T
        try {
          value = await effect()
        } catch (error) {
          callbackFailure = { error }
          throw error
        }
        await assertOwnerPrivacyEffect(f.owner, permit)
        return { entered: true, value } as const
      })
    } catch (error) {
      throw callbackFailure ? callbackFailure.error : error
    }
    if (!result.entered) throw result.error
    // Drain alone cannot erase an entered effect's receipt. Keep the existing
    // ticket/failure checks; the next operation must pass open admission anew.
    assertFramePrivacy(frame(false))
    return result.value
  })
}
/** No current-generation source proof for these aggregate/opaque legacy APIs. */
export function assertLegacyProcessing(): void {
  assertProcessingPrivacy()
  if (processingEnrolled()) throw new ProcessingHeldError()
}
