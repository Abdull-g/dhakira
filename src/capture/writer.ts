// Write conversations to immutable Markdown files.

import type { Result } from '../proxy/types.js'
import { createLogger } from '../utils/logger.js'
import { formatConversation } from './formatter.js'
import {
  canonicalCaptureId,
  idPathSlug,
  type PublishedCapture,
  publishCapture,
  resolveContainedCapturePath,
  toolPathSlug,
  validCaptureDate,
} from './path-safety.js'
import { withLegacyCapturePublication } from './privacy.js'
import type { CapturedConversation } from './types.js'

function pad2(n: number): string {
  return n.toString().padStart(2, '0')
}

/**
 * Stable hook events live in conversations/events, independent of retry date.
 * Legacy/proxy captures retain the original dated path; no existing file moves.
 */
export function buildFilePath(walletDir: string, conversation: CapturedConversation): string {
  const d = validCaptureDate(conversation.timestamp)
  if (conversation.eventId !== undefined) {
    canonicalCaptureId(conversation.eventId, 'event')
    return resolveContainedCapturePath(
      walletDir,
      'conversations',
      'events',
      `${canonicalCaptureId(conversation.id, 'conv')}.md`,
    )
  }
  const date = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
  const time = `${pad2(d.getHours())}h${pad2(d.getMinutes())}m`
  const shortId = idPathSlug(conversation.id.slice(-6))
  const filename = `${toolPathSlug(conversation.tool)}-${time}-${shortId}.md`
  return resolveContainedCapturePath(walletDir, 'conversations', date, filename)
}

export interface StoredConversation extends PublishedCapture {
  filePath: string
}

/** Return the first durable bytes on retries, not a newly fabricated timestamp. */
export async function writeConversationWithContent(
  conversation: CapturedConversation,
  walletDir: string,
): Promise<Result<StoredConversation>> {
  const logger = createLogger('capture')
  try {
    if (conversation.incognito) throw new Error('incognito')
    const filePath = buildFilePath(walletDir, conversation)
    const published = await withLegacyCapturePublication(walletDir, conversation, () =>
      publishCapture(
        walletDir,
        filePath,
        formatConversation(conversation),
        conversation.eventId !== undefined,
      ),
    )
    logger.info('Conversation saved', { id: conversation.id, path: filePath })
    return { ok: true, value: { filePath, ...published } }
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err))
    logger.error('Failed to write conversation', { error: error.message })
    return { ok: false, error }
  }
}

/** Backward-compatible Result<filePath> API. Existing artifacts are never overwritten. */
export async function writeConversation(
  conversation: CapturedConversation,
  walletDir: string,
): Promise<Result<string>> {
  const result = await writeConversationWithContent(conversation, walletDir)
  return result.ok ? { ok: true, value: result.value.filePath } : result
}
