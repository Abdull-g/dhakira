// Explicit-record wire contract, independent of turns/record to avoid value cycles.
import { createHash } from 'node:crypto'
import type { CapturePlan } from './commit.js'
import { identityFrontmatter, metadataScalar } from './formatter.js'

/** Published retry/acknowledgment identity: keep this pre-redaction algorithm stable. */
export function recordContentDigest(userInput: string): string {
  return createHash('sha256')
    .update(JSON.stringify(['owner-record-v1', userInput.trim()]))
    .digest('hex')
}

/**
 * Only the canonical single explicit-record output is covered by a record ticket.
 * Check the complete envelope too: extra metadata/outputs cannot carry content
 * under an acknowledgment for the user body. This is byte-compatible with the
 * actual formatTurnPair record writer, including its final empty assistant line.
 * Embedded Markdown headings/delimiters remain owner text, never parsing fences.
 * Returns only the exact retained user body; it does not grant authorization.
 */
export function canonicalRecordContent(plan: CapturePlan): string | undefined {
  const output = plan.outputs[0]
  const id = 'turn_' + plan.eventId.slice('event_'.length)
  if (
    plan.tool !== 'user-recorded' ||
    plan.projectId !== 'global' ||
    plan.sourceSessionId !== undefined ||
    plan.sourceTurnId !== undefined ||
    plan.sourceEventId !== undefined ||
    plan.outputs.length !== 1 ||
    output?.kind !== 'turn' ||
    output.id !== id ||
    output.path !== 'turns/events/' + id + '.md'
  )
    return undefined
  const prefix = [
    '---',
    'id: ' + metadataScalar(id),
    'sessionId: user-records',
    'tool: user-recorded',
    'timestamp: ' + plan.timestamp,
    'turnIndex: 0',
    'contextFingerprint: default',
    'userRecorded: true',
    ...identityFrontmatter({ eventId: plan.eventId, captureLedger: 1 }),
    '---',
    '',
    '## User',
    '',
  ].join('\n')
  const suffix = '\n\n## Assistant\n\n'
  if (!output.content.startsWith(prefix) || !output.content.endsWith(suffix)) return undefined
  return output.content.slice(prefix.length, -suffix.length)
}
