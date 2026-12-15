// Internal owner-only observations. These DTOs never issue privacy authority.
import { randomBytes } from 'node:crypto'
import { type CapturePlan, readCapturePlan, readCommittedCapture } from './capture/commit.js'
import { canonicalCaptureId } from './capture/path-safety.js'
import { canonicalRecordContent, recordContentDigest } from './capture/record-content.js'
import { redactSecrets } from './capture/secrets.js'
import { readOwnerPrivacy } from './store/owner-privacy.js'
import type { PrivacySnapshot, RecordWhilePausedAcknowledgment } from './store/owner-privacy-types.js'
import { data, digest, object, revision } from './store/owner-privacy-validation.js'
import { currentWalletRuntime, type WalletRuntime } from './store/wallet-runtime.js'

export type OwnerRecordCode = 'invalid_input' | 'owner_required' | 'unavailable' |
  'stale_revision' | 'record_ack_required' | 'record_conflict' | 'record_inspection_unconfirmed'
export class OwnerRecordError extends Error {
  constructor(readonly code: OwnerRecordCode, readonly eventId?: string) {
    super(code)
    this.name = 'OwnerRecordError'
  }
}
export interface OwnerRecordInput {
  content: string
  eventId?: string
  privacyAcknowledgment?: RecordWhilePausedAcknowledgment
}
export interface OwnerRecordPreview {
  ok: true
  eventId: string
  normalizedContentDigest: string
  privacy: PrivacySnapshot
}
export interface OwnerRecordInspection {
  ok: true
  eventId: string
  state: 'committed' | 'pending' | 'unknown'
  durable: boolean
  record: null | {
    turnId: string
    normalizedContentDigest: string
    privacyRevision: string | null
    planHash: string | null
  }
  index: 'not-checked'
  extraction: 'not-required'
}
export function ownerRecordEventId(value: unknown): string {
  try {
    if (typeof value !== 'string') throw new Error('invalid')
    return canonicalCaptureId(value, 'event')
  } catch {
    throw new OwnerRecordError('invalid_input')
  }
}
export function parseOwnerRecordInput(value: unknown): OwnerRecordInput {
  try {
    const v = object(data(value), ['content'], ['eventId', 'privacyAcknowledgment'])
    if (typeof v.content !== 'string' || !v.content.trim() || v.content.length > 10_000)
      throw new OwnerRecordError('invalid_input')
    const eventId = Object.hasOwn(v, 'eventId') ? ownerRecordEventId(v.eventId) : undefined
    let privacyAcknowledgment: RecordWhilePausedAcknowledgment | undefined
    if (Object.hasOwn(v, 'privacyAcknowledgment')) {
      const ack = object(v.privacyAcknowledgment,
        ['kind', 'privacyRevision', 'eventId', 'normalizedContentDigest'])
      if (!eventId || ack.kind !== 'record-while-paused') throw new OwnerRecordError('invalid_input')
      privacyAcknowledgment = {
        kind: 'record-while-paused', privacyRevision: revision(ack.privacyRevision),
        eventId: ownerRecordEventId(ack.eventId), normalizedContentDigest: digest(ack.normalizedContentDigest),
      }
    }
    return { content: v.content, ...(eventId ? { eventId } : {}),
      ...(privacyAcknowledgment ? { privacyAcknowledgment } : {}) }
  } catch {
    throw new OwnerRecordError('invalid_input')
  }
}
async function live(owner: WalletRuntime): Promise<void> {
  try {
    if (!owner || currentWalletRuntime() !== owner || owner.status().phase !== 'open')
      throw new Error('owner')
    owner.assertCurrentActivity()
    await owner.assertWallet(owner.walletDir)
    owner.assertCurrentActivity()
    if (owner.status().phase !== 'open') throw new Error('owner')
  } catch {
    throw new OwnerRecordError('owner_required')
  }
}
async function observation(owner: WalletRuntime): Promise<PrivacySnapshot> {
  await live(owner)
  let privacy: PrivacySnapshot
  try { privacy = await readOwnerPrivacy(owner) } catch { throw new OwnerRecordError('unavailable') }
  await live(owner)
  if (privacy.status === 'needs-review' || !privacy.revision || privacy.paused === null || privacy.barrier !== 'open')
    throw new OwnerRecordError('unavailable')
  return privacy
}
function manual(plan: CapturePlan): string {
  const content = canonicalRecordContent(plan)
  if (content === undefined || plan.intent.index !== true || plan.intent.extract !== false)
    throw new OwnerRecordError('record_inspection_unconfirmed', plan.eventId)
  return content
}
async function evidence(owner: WalletRuntime, eventId: string) {
  await live(owner)
  const plan = await readCapturePlan(owner.walletDir, eventId).catch(() => { throw new OwnerRecordError('record_inspection_unconfirmed', eventId) })
  const committed = await readCommittedCapture(owner.walletDir, eventId).catch(() => { throw new OwnerRecordError('record_inspection_unconfirmed', eventId) })
  await live(owner)
  if (!plan.ok || !committed.ok) throw new OwnerRecordError('record_inspection_unconfirmed', eventId)
  const value = committed.value?.plan ?? plan.value
  if (value) {
    if (value.eventId !== eventId || (committed.value && (!plan.value ||
      JSON.stringify(plan.value) !== JSON.stringify(committed.value.plan))))
      throw new OwnerRecordError('record_inspection_unconfirmed', eventId)
  }
  return { plan: value, committed: committed.value }
}
async function binding(owner: WalletRuntime, input: OwnerRecordInput, privacy: PrivacySnapshot, preview = false) {
  const eventId = input.eventId ?? 'event_' + randomBytes(16).toString('hex')
  const normalizedContentDigest = recordContentDigest(input.content)
  const found = await evidence(owner, eventId)
  if (preview && found.committed) throw new OwnerRecordError('record_conflict', eventId)
  if (found.plan) {
    let retained: string
    try { retained = manual(found.plan) } catch { throw new OwnerRecordError('record_conflict', eventId) }
    if (found.plan.requestDigest !== normalizedContentDigest || retained !== redactSecrets(input.content.trim()).cleaned)
      throw new OwnerRecordError('record_conflict', eventId)
    if (!found.committed && found.plan.policyRevision !== privacy.revision)
      throw new OwnerRecordError('stale_revision', eventId)
  }
  return { eventId, normalizedContentDigest, privacy }
}
export async function previewOwnerRecord(owner: WalletRuntime, value: { content: string; eventId?: string }): Promise<OwnerRecordPreview> {
  // Preview accepts no acknowledgment or client-computed digest.
  try { object(data(value), ['content'], ['eventId']) } catch { throw new OwnerRecordError('invalid_input') }
  const input = parseOwnerRecordInput(value)
  const privacy = await observation(owner)
  return { ok: true, ...await binding(owner, input, privacy, true) }
}
export async function checkOwnerRecordInput(owner: WalletRuntime, value: OwnerRecordInput) {
  const input = parseOwnerRecordInput(value)
  const privacy = await observation(owner)
  const ack = input.privacyAcknowledgment
  // Always check an offered acknowledgment, even when unpaused or already complete.
  if (ack && ack.privacyRevision !== privacy.revision)
    throw new OwnerRecordError('stale_revision', input.eventId)
  if ((privacy.paused && !ack) || (ack && (ack.eventId !== input.eventId ||
    ack.normalizedContentDigest !== recordContentDigest(input.content))))
    throw new OwnerRecordError('record_ack_required', input.eventId)
  return binding(owner, input, privacy)
}
export async function inspectOwnerRecord(owner: WalletRuntime, value: string): Promise<OwnerRecordInspection> {
  const eventId = ownerRecordEventId(value)
  const found = await evidence(owner, eventId)
  if (found.plan) manual(found.plan)
  return {
    ok: true, eventId, state: found.committed ? 'committed' : found.plan ? 'pending' : 'unknown',
    durable: !!found.committed,
    record: found.plan ? {
      turnId: found.plan.outputs[0]!.id, normalizedContentDigest: found.plan.requestDigest,
      privacyRevision: found.plan.policyRevision, planHash: found.committed?.planHash ?? null,
    } : null,
    index: 'not-checked', extraction: 'not-required',
  }
}
/** Success means local durability, not current-policy permission or model readiness. */
export function confirmedOwnerRecord(value: unknown, eventId: string): boolean {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  const follow = v.followUp as Record<string, unknown> | undefined
  return v.eventId === eventId && v.id === 'turn_' + eventId.slice(6) && v.durable === true &&
    v.captureState === 'committed' && typeof v.duplicate === 'boolean' && typeof v.indexed === 'boolean' &&
    !!follow && follow.extraction === 'not-required' && follow.index === (v.indexed ? 'complete' : 'pending')
}
