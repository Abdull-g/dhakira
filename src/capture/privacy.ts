// Engine-only admission. Config mirrors/caller callbacks never grant permission.
import { resolve } from 'node:path'
import { withYieldingWalletLock } from '../store/capture-recall.js'
import {
  admitOwnerPrivacy,
  assertOwnerPrivacyEffect,
  assertOwnerPrivacyTicket,
  readOwnerPrivacy,
  withOwnerPrivacyEffect,
} from '../store/owner-privacy.js'
import type {
  OwnerPrivacyTicket,
  PrivacyAdmissionRequest,
  PrivacyScope,
  PrivacySnapshot,
} from '../store/owner-privacy-types.js'
import { withWalletWriteLock } from '../store/wallet-lock.js'
import {
  currentWalletRuntime,
  type WalletRuntime,
  withWalletActivity,
} from '../store/wallet-runtime.js'
import type { CapturePlan } from './commit.js'
import { canonicalRecordContent, recordContentDigest } from './record-content.js'
import { redactSecrets } from './secrets.js'

declare const brand: unique symbol
export interface CapturePrivacyContext {
  readonly [brand]: true
  readonly revision: string
  readonly enrolled: boolean
}
interface Admission {
  owner: WalletRuntime
  ticket: OwnerPrivacyTicket
  binding: PrivacyAdmissionRequest
  /** Sanitized bytes derived only from a verified normalized-input preimage. */
  recordContent?: string
}
const standaloneTails = new Map<string, Promise<void>>()
const effectTails = new WeakMap<WalletRuntime, Promise<void>>()
const observations = new WeakSet<PrivacySnapshot>()
const admissions = new WeakMap<CapturePrivacyContext, Admission>()
function owner(): WalletRuntime {
  const runtime = currentWalletRuntime()
  if (!runtime) throw new Error('privacy_owner_required')
  return runtime
}
export async function observeCapturePrivacy(walletDir: string): Promise<PrivacySnapshot> {
  const runtime = owner()
  await runtime.assertWallet(walletDir)
  const snapshot = await readOwnerPrivacy(runtime)
  if (!snapshot.revision || snapshot.barrier !== 'open' || snapshot.status === 'needs-review')
    throw new Error('privacy_unavailable')
  observations.add(snapshot)
  return snapshot
}
export function captureScope(source: {
  projectId: string
  tool: string
  sourceSessionId?: string
}): PrivacyScope {
  return {
    projectId: source.projectId,
    projectSource:
      source.projectId === 'global'
        ? 'unknown'
        : source.projectId.startsWith('fp:')
          ? 'fingerprint'
          : 'historical',
    tool: /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(source.tool) ? source.tool : null,
    // TurnPair.sessionId and conv_/hooksess IDs are NOT native identity.
    nativeSessionId: source.sourceSessionId ?? null,
  }
}
export async function admitCapturePrivacy(
  walletDir: string,
  scope: PrivacyScope,
  options: Omit<PrivacyAdmissionRequest, 'scope' | 'expectedRevision' | 'purpose'> & {
    snapshot?: PrivacySnapshot
    purpose?: PrivacyAdmissionRequest['purpose']
    /** Optional input preimage for redacted records; its digest MUST match record. */
    recordInput?: string
  } = {},
): Promise<CapturePrivacyContext> {
  const runtime = owner()
  await runtime.assertWallet(walletDir)
  const snapshot = options.snapshot ?? (await observeCapturePrivacy(walletDir))
  if (!observations.has(snapshot)) throw new Error('privacy_observation_invalid')
  if (!snapshot.revision) throw new Error('privacy_unavailable')
  const binding: PrivacyAdmissionRequest = {
    purpose: options.purpose ?? 'capture',
    scope: { ...scope },
    expectedRevision: snapshot.revision,
    ...(options.record ? { record: { ...options.record } } : {}),
    ...(options.acknowledgment ? { acknowledgment: { ...options.acknowledgment } } : {}),
  }
  let recordContent: string | undefined
  const recordInput = options.recordInput
  if (recordInput !== undefined) {
    if (
      (binding.purpose !== 'record' && binding.purpose !== 'record-index') ||
      typeof recordInput !== 'string' ||
      recordContentDigest(recordInput) !== binding.record?.normalizedContentDigest
    )
      throw new Error('privacy_record_mismatch')
    recordContent = redactSecrets(recordInput.trim()).cleaned
  }
  const ticket = await admitOwnerPrivacy(runtime, binding)
  const context = Object.freeze({
    revision: snapshot.revision,
    enrolled: snapshot.status === 'enrolled',
  }) as CapturePrivacyContext
  admissions.set(context, { owner: runtime, ticket, binding, recordContent })
  return context
}
function admission(context: CapturePrivacyContext): Admission {
  const entry = admissions.get(context)
  if (!entry || entry.owner !== owner()) throw new Error('privacy_ticket_invalid')
  assertOwnerPrivacyTicket(entry.owner, entry.ticket, entry.binding)
  return entry
}
export function assertCapturePrivacy(context: CapturePrivacyContext): void {
  admission(context)
}
/** Existing static revisions are compatible ONLY before privacy enrollment. */
export async function capturePlanPrivacy(
  walletDir: string,
  plan: CapturePlan,
  supplied?: CapturePrivacyContext,
): Promise<CapturePrivacyContext> {
  return planPrivacy(walletDir, plan, supplied, false)
}
async function planPrivacy(
  walletDir: string,
  plan: CapturePlan,
  supplied: CapturePrivacyContext | undefined,
  lexicalOnly: boolean,
): Promise<CapturePrivacyContext> {
  const context = supplied ?? (await admitCapturePrivacy(walletDir, captureScope(plan)))
  const { binding, owner: runtime, recordContent } = admission(context)
  await runtime.assertWallet(walletDir)
  assertCapturePrivacy(context)
  if (
    binding.purpose !== 'capture' &&
    binding.purpose !== 'record' &&
    !(lexicalOnly && binding.purpose === 'record-index')
  )
    throw new Error('privacy_purpose_invalid')
  if (
    binding.scope.projectId !== plan.projectId ||
    binding.scope.tool !== plan.tool ||
    binding.scope.nativeSessionId !== (plan.sourceSessionId ?? null)
  )
    throw new Error('privacy_scope_mismatch')
  if (
    (context.enrolled || plan.policyRevision?.startsWith('prv_')) &&
    plan.policyRevision !== context.revision
  )
    throw new Error('privacy_revision_held')
  if (
    binding.purpose !== 'capture' &&
    (plan.intent.extract ||
      binding.record?.eventId !== plan.eventId ||
      binding.record.normalizedContentDigest !== plan.requestDigest ||
      !recordPlanContentMatches(plan, recordContent))
  )
    throw new Error('privacy_record_mismatch')
  return context
}
/** No new digest field is evidence: derive the retained bytes from a proven preimage. */
function recordPlanContentMatches(plan: CapturePlan, verifiedContent?: string): boolean {
  const content = canonicalRecordContent(plan)
  if (content === undefined) return false
  if (verifiedContent !== undefined) return content === verifiedContent
  return (
    recordContentDigest(content) === plan.requestDigest &&
    content === redactSecrets(content.trim()).cleaned
  )
}
/** Record acknowledgment never becomes processing/capture permission. */
export async function captureIndexPrivacy(
  walletDir: string,
  plan: CapturePlan,
  supplied?: CapturePrivacyContext,
): Promise<CapturePrivacyContext> {
  const context = await planPrivacy(walletDir, plan, supplied, true)
  const { binding, recordContent } = admission(context)
  if (binding.purpose !== 'record') return context
  const snapshot = await observeCapturePrivacy(walletDir)
  if (snapshot.revision !== context.revision) throw new Error('privacy_revision_held')
  const lexical = await admitCapturePrivacy(walletDir, binding.scope, {
    snapshot,
    purpose: 'record-index',
    record: binding.record,
    acknowledgment: binding.acknowledgment,
  })
  // Transfer only this privately verified proof, never caller-supplied digest metadata.
  admissions.set(lexical, { ...admission(lexical), recordContent })
  return lexical
}
/** Lock acquisition is OUTSIDE the reservation; never put model/observer awaits here. */
export async function withCapturePrivacyEffect<T>(
  walletDir: string,
  context: CapturePrivacyContext,
  effect: (reassert: () => Promise<void>) => Promise<T>,
  afterLock?: () => Promise<void>,
  priority: 'capture' | 'deferred-index' = 'capture',
): Promise<T> {
  const entry = admission(context)
  // Serialize only short local publications. No permit is held in this wait,
  // and a queued capability is rechecked after the fact lock is acquired.
  const previous = effectTails.get(entry.owner)
  let release!: () => void
  const tail = new Promise<void>((r) => {
    release = r
  })
  effectTails.set(entry.owner, tail)
  return (async () => {
    try {
      await previous
      const publish = async () => {
        admission(context)
        if (afterLock) {
          await afterLock()
          admission(context)
        }
        return withOwnerPrivacyEffect(entry.owner, entry.ticket, entry.binding, async (permit) => {
          const value = await effect(() => assertOwnerPrivacyEffect(entry.owner, permit))
          // A reserved file may have completed while ownership/config failed.
          // Retain truthful bytes, but never acknowledge that failure as completion.
          await assertOwnerPrivacyEffect(entry.owner, permit)
          return value
        })
      }
      // Yield before acquiring the lock file, never from inside a privacy permit.
      return priority === 'deferred-index'
        ? await withYieldingWalletLock(entry.owner, walletDir, publish)
        : await withWalletWriteLock(walletDir, publish)
    } finally {
      release()
      if (effectTails.get(entry.owner) === tail) effectTails.delete(entry.owner)
    }
  })()
}
/** Standalone calls share no fabricated owner: wait outside, then acquire the real one.
 * Already-owned calls retain their actual activity and admission lifetime. */
export async function withCaptureActivity<T>(
  walletDir: string,
  kind: string,
  work: () => Promise<T>,
  runtime?: WalletRuntime,
  standalone?: { queued: () => Promise<void>; beforeOwner: () => Promise<void> },
): Promise<T> {
  if (runtime || currentWalletRuntime()) return withWalletActivity(walletDir, kind, work, runtime)
  const key = resolve(walletDir)
  const previous = standaloneTails.get(key)
  let release!: () => void
  const tail = new Promise<void>((r) => {
    release = r
  })
  standaloneTails.set(key, tail)
  try {
    // A queued rejection cannot let a third caller overtake the actual owner.
    try {
      if (previous && standalone) await standalone.queued()
    } finally {
      await previous
    }
    if (standalone) await standalone.beforeOwner()
    return await withWalletActivity(walletDir, kind, work)
  } finally {
    release()
    if (standaloneTails.get(key) === tail) standaloneTails.delete(key)
  }
}
/** Unmanaged writers lack frozen provenance/revision. Never enroll or restamp them. */
export function withLegacyCapturePublication<T>(
  walletDir: string,
  source: { projectId: string; tool: string; sourceSessionId?: string },
  effect: () => Promise<T>,
): Promise<T> {
  return withCaptureActivity(walletDir, 'capture:legacy-publication', async () => {
    const snapshot = await observeCapturePrivacy(walletDir)
    if (snapshot.status !== 'legacy') throw new Error('privacy_managed_capture_required')
    const context = await admitCapturePrivacy(walletDir, captureScope(source), { snapshot })
    return withCapturePrivacyEffect(walletDir, context, effect)
  })
}
