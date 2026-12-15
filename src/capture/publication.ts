// Frozen capture publication shared by hook, explicit-record and proxy composition roots.
// Caller admission belongs to the wallet runtime, never the model-held fact lock.
import { relative } from 'node:path'
import type { Result } from '../proxy/types.js'
import {
  type CapturePlan,
  type CaptureReceipt,
  commitCapturePlan,
  createCapturePlan,
  prepareCapturePlan,
  readCapturePlan,
} from './commit.js'
import { formatConversation } from './formatter.js'
import {
  captureImportDenial,
  withCaptureImportRead,
  withCaptureImportReservation,
} from './import-reservation.js'
import { captureWalletRoot } from './path-safety.js'
import type { CapturePrivacyContext } from './privacy.js'
import { withCaptureActivity } from './privacy.js'
import { redactSecrets } from './secrets.js'
import { buildTurnFilePath, formatTurnPair, type TurnPair } from './turns.js'
import type { CapturedConversation } from './types.js'
import { buildFilePath } from './writer.js'

export interface CapturePublicationOptions {
  privacy?: CapturePrivacyContext
  /** Runtime lease + current policy/tombstones; called before every retained publication. */
  authorize: (plan: CapturePlan) => Promise<void>
  /** Deterministic fault-injection / tracked publication observer; never a model call. */
  afterOutput?: (index: number) => Promise<void>
}

/**
 * An existing event uses frozen bytes before invoking any parser/policy transform.
 * Policy authorizes or denies those bytes; it must never silently rewrite them.
 * The factory must classify/sanitize/policy-check before returning an accepted plan.
 */
export async function publishCaptureEvent(
  walletDir: string,
  identity: { eventId: string; requestDigest: string },
  build: () => Promise<CapturePlan>,
  options: CapturePublicationOptions,
): Promise<Result<CaptureReceipt>> {
  try {
    return await withCaptureImportReservation(walletDir, identity, () =>
      withCaptureActivity(walletDir, 'capture:publish', () =>
        publishWithinActivity(walletDir, identity, build, options),
      ),
    )
  } catch (error) {
    return {
      ok: false,
      error: new Error(captureImportDenial(error) ?? 'capture_publication_failed'),
    }
  }
}
async function publishWithinActivity(
  walletDir: string,
  identity: { eventId: string; requestDigest: string },
  build: () => Promise<CapturePlan>,
  options: CapturePublicationOptions,
): Promise<Result<CaptureReceipt>> {
  const existing = await withCaptureImportRead(() => readCapturePlan(walletDir, identity.eventId))
  if (!existing.ok) return existing
  if (existing.value && existing.value.requestDigest !== identity.requestDigest)
    return { ok: false, error: new Error('capture_identity_conflict') }
  try {
    const candidate = existing.value ?? (await withCaptureImportRead(build))
    if (
      candidate.eventId !== identity.eventId ||
      candidate.requestDigest !== identity.requestDigest
    )
      return { ok: false, error: new Error('capture_identity_conflict') }
    const prepared = await prepareCapturePlan(walletDir, candidate, options)
    if (!prepared.ok) return prepared
    return await commitCapturePlan(walletDir, prepared.value.plan, options)
  } catch (error) {
    return {
      ok: false,
      error: new Error(captureImportDenial(error) ?? 'capture_publication_failed'),
    }
  }
}

/** Only actual frozen turn outputs, not inferred archive ordinals or legacy paths. */
export function publishedTurnReferences(
  receipt: CaptureReceipt,
): Array<{ id: string; path: string; sha256: string }> {
  return receipt.plan.outputs
    .filter((output) => output.kind === 'turn')
    .map(({ id, path, sha256 }) => ({ id, path, sha256 }))
}

/**
 * Build byte-exact outputs AFTER classification/sanitizer/quality gate. The extra
 * known-secret pass covers archive and ledger bytes as well as searchable turns.
 * No changes to old files/raw-retention policy are implied by this new-format API.
 */
export function planConversationCapture(
  walletDir: string,
  conversation: CapturedConversation,
  pairs: TurnPair[],
  context: { requestDigest: string; policyRevision: string | null },
): CapturePlan {
  if (!conversation.eventId || conversation.incognito) throw new Error('capture_not_authorized')
  const archive: CapturedConversation = {
    ...conversation,
    captureLedger: 1,
    model: redactSecrets(conversation.model).cleaned,
    messages: conversation.messages.map((message) => ({
      ...message,
      content: redactSecrets(message.content).cleaned,
    })),
  }
  const turns = pairs.map((pair) => ({
    ...pair,
    captureLedger: 1 as const,
    eventId: conversation.eventId,
    userContent: redactSecrets(pair.userContent).cleaned,
    assistantContent: redactSecrets(pair.assistantContent).cleaned,
  }))
  return createCapturePlan({
    schemaVersion: 1,
    eventId: conversation.eventId,
    requestDigest: context.requestDigest,
    tool: conversation.tool,
    projectId: conversation.projectId,
    timestamp: conversation.timestamp.toISOString(),
    policyRevision: context.policyRevision,
    sourceSessionId: conversation.sourceSessionId,
    sourceTurnId: conversation.sourceTurnId,
    sourceEventId: conversation.sourceEventId,
    intent: { index: turns.length > 0, extract: true },
    outputs: [
      {
        kind: 'archive',
        id: archive.id,
        path: relative(captureWalletRoot(walletDir), buildFilePath(walletDir, archive)),
        content: formatConversation(archive),
      },
      ...turns.map((pair) => ({
        kind: 'turn' as const,
        id: pair.id,
        path: relative(captureWalletRoot(walletDir), buildTurnFilePath(walletDir, pair)),
        content: formatTurnPair(pair),
      })),
    ],
  })
}
