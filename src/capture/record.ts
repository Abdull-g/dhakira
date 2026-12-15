// Explicit owner records use the same immutable capture ledger as automatic capture.
import { randomBytes } from 'node:crypto'
import type { QMDStore } from '@tobilu/qmd'
import type { CaptureIntegration } from '../ingest.js'
import type { Result } from '../proxy/types.js'
import { indexTurnPair } from '../retrieval/indexer.js'
import { getStoreRuntime } from '../retrieval/store.js'
import type { RecordWhilePausedAcknowledgment } from '../store/owner-privacy-types.js'
import { assertWalletRuntimeActivity, WalletRuntimeError } from '../store/wallet-runtime.js'
import { createLogger } from '../utils/logger.js'
import {
  type CapturePlan,
  type CaptureReceipt,
  createCapturePlan,
  readCommittedCapture,
} from './commit.js'
import {
  canonicalCaptureId,
  captureWalletRoot,
  resolveContainedCapturePath,
} from './path-safety.js'
import {
  admitCapturePrivacy,
  assertCapturePrivacy,
  type CapturePrivacyContext,
  captureScope,
  observeCapturePrivacy,
  withCaptureActivity,
} from './privacy.js'
import { publishCaptureEvent } from './publication.js'
import { canonicalRecordContent, recordContentDigest } from './record-content.js'
import { redactSecrets } from './secrets.js'
import { formatTurnPair, type TurnPair } from './turns.js'

export { recordContentDigest } from './record-content.js'

const MAX_INPUT_LENGTH = 10_000
export interface RecordTurnOptions {
  privacyAcknowledgment?: RecordWhilePausedAcknowledgment
  /** Runtime-owned store only. No store is opened implicitly by recordTurn. */
  store?: QMDStore
  incognito?: boolean
  capture?: CaptureIntegration
  /** Optional engine-generated idempotency key for an explicit retry. */
  eventId?: string
}
export interface RecordedTurn extends TurnPair {
  eventId: string
  captureLedger: 1
  durable: true
  indexed: boolean
  duplicate: boolean
  captureState: 'committed'
  followUp: { index: 'pending' | 'complete'; extraction: 'not-required' }
}

/**
 * Persist a sanitized owner-authored turn before optional free index registration.
 * The display ordinal is event-local (0), never a full-wallet allocation scan.
 * Existing dated/ordinal records remain unchanged and readable. Runtime admission
 * surrounds this whole call internally; capture.authorize adds restrictions to
 * the mandatory runtime/core admission.
 */
export async function recordTurn(
  walletDir: string,
  userInput: string,
  opts: RecordTurnOptions = {},
): Promise<Result<RecordedTurn>> {
  if (opts.incognito && !opts.privacyAcknowledgment)
    return { ok: false, error: new Error('incognito') }
  if (typeof userInput !== 'string' || !userInput.trim())
    return { ok: false, error: new Error('recordTurn: empty input') }
  if (userInput.length > MAX_INPUT_LENGTH)
    return { ok: false, error: new Error('recordTurn: input exceeds 10000 chars') }
  try {
    return await withCaptureActivity(
      walletDir,
      'capture:record',
      () => recordWithinActivity(walletDir, userInput, opts),
      opts.store ? getStoreRuntime(opts.store) : undefined,
    )
  } catch (error) {
    return {
      ok: false,
      error: new Error(error instanceof WalletRuntimeError ? error.code : 'record_capture_failed'),
    }
  }
}

async function recordWithinActivity(
  walletDir: string,
  userInput: string,
  opts: RecordTurnOptions,
): Promise<Result<RecordedTurn>> {
  const eventId = canonicalCaptureId(
    opts.eventId ?? 'event_' + randomBytes(16).toString('hex'),
    'event',
  )
  const requestDigest = recordContentDigest(userInput)
  const snapshot = await observeCapturePrivacy(walletDir)
  const completed = await readCommittedCapture(walletDir, eventId)
  if (!completed.ok) return completed
  if (completed.value) {
    if (
      completed.value.plan.requestDigest !== requestDigest ||
      canonicalRecordContent(completed.value.plan) !== redactSecrets(userInput.trim()).cleaned
    )
      return { ok: false, error: new Error('capture_identity_conflict') }
    if (snapshot.status === 'enrolled')
      return { ok: true, value: recordedTurnFromReceipt(completed.value, false) }
  }
  const privacy = await admitCapturePrivacy(
    walletDir,
    captureScope({ projectId: 'global', tool: 'user-recorded' }),
    {
      snapshot,
      purpose: 'record',
      record: { eventId, normalizedContentDigest: requestDigest },
      recordInput: userInput,
      acknowledgment: opts.privacyAcknowledgment,
    },
  )
  const authorize = async (plan: CapturePlan): Promise<void> => {
    await assertWalletRuntimeActivity(walletDir)
    if (opts.incognito && !opts.privacyAcknowledgment) throw new Error('incognito')
    assertCapturePrivacy(privacy)
    await opts.capture?.authorize?.(plan)
    if (opts.incognito && !opts.privacyAcknowledgment) throw new Error('incognito')
    assertCapturePrivacy(privacy)
  }
  const result = await publishCaptureEvent(
    walletDir,
    { eventId, requestDigest },
    async () => {
      const turn: TurnPair = {
        id: 'turn_' + eventId.slice('event_'.length),
        eventId,
        captureLedger: 1,
        userContent: redactSecrets(userInput.trim()).cleaned,
        assistantContent: '',
        timestamp: new Date().toISOString(),
        tool: 'user-recorded',
        sessionId: 'user-records',
        turnIndex: 0,
        contextFingerprint: 'default',
        projectId: 'global',
        userRecorded: true,
      }
      return createCapturePlan({
        schemaVersion: 1,
        eventId,
        requestDigest,
        tool: turn.tool,
        projectId: turn.projectId,
        timestamp: turn.timestamp,
        policyRevision: privacy.revision,
        intent: { index: true, extract: false },
        outputs: [
          {
            kind: 'turn',
            id: turn.id,
            path: 'turns/events/' + turn.id + '.md',
            content: formatTurnPair(turn),
          },
        ],
      })
    },
    { privacy, authorize, afterOutput: opts.capture?.afterOutput },
  )
  if (!result.ok) return result
  const indexed = await indexRecordedCapture(walletDir, result.value, opts, privacy)
  if (!result.value.duplicate && !privacy.enrolled && !opts.privacyAcknowledgment) {
    try {
      assertCapturePrivacy(privacy)
      opts.capture?.onCommitted?.(result.value)
    } catch {
      /* Ledger keeps follow-up pending. */
    }
  }
  return { ok: true, value: recordedTurnFromReceipt(result.value, indexed) }
}

function recordedTurnFromReceipt(receipt: CaptureReceipt, indexed: boolean): RecordedTurn {
  const output = receipt.plan.outputs[0]
  if (!output || output.kind !== 'turn') throw new Error('record_capture_corrupt')
  const boundary = output.content.indexOf('\n---\n')
  const body = output.content.slice(boundary + 5)
  const prefix = '\n## User\n'
  const suffix = '\n\n## Assistant\n\n'
  if (boundary < 0 || !body.startsWith(prefix) || !body.endsWith(suffix))
    throw new Error('record_capture_corrupt')
  const userContent = body.slice(prefix.length, -suffix.length)
  return {
    id: output.id,
    eventId: receipt.eventId,
    captureLedger: 1,
    userContent,
    assistantContent: '',
    timestamp: receipt.plan.timestamp,
    tool: receipt.plan.tool,
    sessionId: 'user-records',
    turnIndex: 0,
    contextFingerprint: 'default',
    projectId: receipt.plan.projectId,
    userRecorded: true,
    durable: true,
    indexed,
    duplicate: receipt.duplicate,
    captureState: 'committed',
    followUp: { index: indexed ? 'complete' : 'pending', extraction: 'not-required' },
  }
}

async function indexRecordedCapture(
  walletDir: string,
  receipt: CaptureReceipt,
  opts: RecordTurnOptions,
  privacy: CapturePrivacyContext,
): Promise<boolean> {
  if (!opts.store || opts.capture?.deferIndex) return false
  const output = receipt.plan.outputs[0]
  if (!output) return false
  try {
    await indexTurnPair(
      opts.store,
      resolveContainedCapturePath(walletDir, output.path),
      output.content,
      captureWalletRoot(walletDir),
      { privacy },
    )
    return true
  } catch {
    createLogger('capture:record').warn('Record index registration pending', {
      failureCode: 'CAPTURE_INDEX_PENDING',
    })
    return false
  }
}
