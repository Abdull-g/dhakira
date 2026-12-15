// Private recall admission and the existing one-use byte-bound final send cut.
import {
  admitOwnerPrivacy,
  assertOwnerPrivacyTicket,
  type OwnerPrivacyTicket,
  type PrivacyAdmissionRequest,
  type PrivacyScope,
  readOwnerPrivacy,
} from '../store/owner-privacy.js'
import { currentWalletRuntime, type WalletRuntime } from '../store/wallet-runtime.js'

declare const contextBrand: unique symbol
declare const deliveryBrand: unique symbol
export interface RecallPrivacyContext {
  readonly [contextBrand]: true
}
export interface PreparedPrivacyDelivery {
  readonly [deliveryBrand]: true
}
interface Admission {
  owner: WalletRuntime
  ticket: OwnerPrivacyTicket
  binding: PrivacyAdmissionRequest
  revision: string
  enrolled: boolean
  window?: { active: boolean; validUntil: number }
}
interface Delivery extends Admission {
  original: Buffer
  proposed: Buffer
}
// Typed-array intrinsics ignore caller valueOf/iterator/length overrides.
const typedLength = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  'length',
)?.get
const typedSet = Uint8Array.prototype.set
export function copyPrivacyBody(value: Buffer): Buffer {
  if (!Buffer.isBuffer(value)) throw new Error('Invalid privacy delivery')
  if (!typedLength) throw new Error('Invalid privacy delivery')
  const copy = Buffer.alloc(typedLength.call(value) as number)
  typedSet.call(copy, value)
  return copy
}
const contexts = new WeakMap<RecallPrivacyContext, Admission>()
const deliveries = new WeakMap<PreparedPrivacyDelivery, Delivery>()
function assertAdmission(admission: Admission): void {
  if (
    currentWalletRuntime() !== admission.owner ||
    admission.owner.status().phase !== 'open' ||
    (admission.window && (!admission.window.active || !(Date.now() < admission.window.validUntil)))
  )
    throw new Error('Recall privacy unavailable')
  assertOwnerPrivacyTicket(admission.owner, admission.ticket, admission.binding)
}
function admissionFor(context: RecallPrivacyContext): Admission {
  const admission = contexts.get(context)
  if (!admission) throw new Error('Recall privacy unavailable')
  assertAdmission(admission)
  return admission
}
/** No asynchronous work producing memory may precede this admission. */
export async function admitRecallPrivacy(
  owner: WalletRuntime,
  scope: PrivacyScope,
): Promise<RecallPrivacyContext> {
  if (owner.status().phase !== 'open') throw new Error('Recall privacy unavailable')
  const frozenScope = Object.freeze({
    projectId: scope.projectId,
    projectSource: scope.projectSource,
    tool: scope.tool,
    nativeSessionId: scope.nativeSessionId,
  })
  const snapshot = await readOwnerPrivacy(owner)
  if (!snapshot.revision || snapshot.effective.recall !== 'allowed')
    throw new Error('Recall privacy unavailable')
  const binding: PrivacyAdmissionRequest = Object.freeze({
    purpose: 'recall',
    expectedRevision: snapshot.revision,
    scope: frozenScope,
  })
  const ticket = await admitOwnerPrivacy(owner, binding)
  const admission: Admission = {
    owner,
    ticket,
    binding,
    revision: snapshot.revision,
    enrolled: snapshot.status === 'enrolled',
  }
  assertAdmission(admission)
  const context = Object.freeze({}) as RecallPrivacyContext
  contexts.set(context, admission)
  return context
}
/** Diagnostic projection of a real private context, never admission from a DTO. */
export function recallPrivacyState(context: RecallPrivacyContext): Readonly<{
  revision: string
  enrolled: boolean
  scope: PrivacyScope
}> {
  const a = admissionFor(context)
  return Object.freeze({ revision: a.revision, enrolled: a.enrolled, scope: a.binding.scope })
}
export function assertRecallPrivacy(context: RecallPrivacyContext): void {
  admissionFor(context)
}
/** Observe current configuration/ownership without minting another ticket. */
export async function refreshRecallPrivacy(
  context: RecallPrivacyContext,
  walletDir: string,
): Promise<void> {
  const a = admissionFor(context)
  await a.owner.assertWallet(walletDir)
  assertAdmission(a)
  const snapshot = await readOwnerPrivacy(a.owner)
  assertAdmission(a)
  if (snapshot.revision !== a.revision || snapshot.effective.recall !== 'allowed')
    throw new Error('Recall privacy unavailable')
}
/** Source engine calls this only after final canonical validation under its lease.
 * A retained context/delivery cannot escape this synchronous submission window.
 * Returning a thenable is deliberately not awaited here. */
export function withRecallPrivacySubmission<T>(
  context: RecallPrivacyContext,
  validUntil: number,
  submit: () => T,
): T {
  const a = admissionFor(context)
  if (a.window || !(Date.now() < validUntil)) throw new Error('Recall privacy unavailable')
  const window = { active: true, validUntil }
  a.window = window
  try {
    assertAdmission(a)
    return submit()
  } finally {
    window.active = false
    contexts.delete(context)
  }
}

/** Consumes the context; never admits a fresh generation to revive old work. */
export function preparePrivacyDelivery(
  context: RecallPrivacyContext,
  original: Buffer,
  proposed: Buffer,
): PreparedPrivacyDelivery | undefined {
  const admission = contexts.get(context)
  contexts.delete(context)
  if (!admission || !Buffer.isBuffer(original) || !Buffer.isBuffer(proposed)) return undefined
  const raw = copyPrivacyBody(original)
  const augmented = copyPrivacyBody(proposed)
  try {
    assertAdmission(admission)
  } catch {
    return undefined
  }
  const delivery = Object.freeze({}) as PreparedPrivacyDelivery
  deliveries.set(delivery, { ...admission, original: raw, proposed: augmented })
  return delivery
}

/**
 * Synchronous one-use final send cut. Inputs must be stable private copies.
 * Unknown/mismatched tokens never expose another request's stored raw body.
 * No callbacks, getters or awaits may separate this check from body submission.
 */
export function selectPrivacyDelivery(
  delivery: PreparedPrivacyDelivery | undefined,
  original: Buffer,
  proposed: Buffer,
): Buffer {
  const prepared = delivery && deliveries.get(delivery)
  if (delivery) deliveries.delete(delivery)
  const raw = copyPrivacyBody(original)
  const augmented = copyPrivacyBody(proposed)
  if (!prepared || !raw.equals(prepared.original) || !augmented.equals(prepared.proposed))
    return raw
  try {
    assertAdmission(prepared)
  } catch {
    return raw
  }
  return prepared.proposed
}
