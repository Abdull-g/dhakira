// Format captured conversations as Markdown with safe YAML frontmatter.
import type { NormalizedMessage } from '../proxy/types.js'
import { validCaptureDate } from './path-safety.js'
import type { CapturedConversation, CaptureIdentity } from './types.js'

const ROLE_HEADING: Record<NormalizedMessage['role'], string> = {
  system: '## System',
  user: '## User',
  assistant: '## Assistant',
}

/** Keep legacy simple values byte-compatible; JSON strings are safe YAML scalars. */
export function metadataScalar(value: string): string {
  if (typeof value !== 'string' || value.length > 4096) {
    throw new Error('Invalid capture metadata string')
  }
  return /^[A-Za-z_./][A-Za-z0-9_./:+-]*$/.test(value) &&
    !/^(?:true|false|null|\.nan|\.inf)$/i.test(value) &&
    !value.endsWith(':')
    ? value
    : JSON.stringify(value).replace(
        /[\u0085\u2028\u2029]/g,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
      )
}

export function metadataInteger(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid capture metadata number')
  return value
}

export function identityFrontmatter(identity: CaptureIdentity): string[] {
  if (identity.captureLedger !== undefined && (identity.captureLedger !== 1 || !identity.eventId))
    throw new Error('Invalid capture ledger metadata')
  const keys = ['eventId', 'sourceEventId', 'sourceSessionId', 'sourceTurnId'] as const
  const fields = keys.flatMap((key) => {
    const value = identity[key]
    return value === undefined ? [] : [`${key}: ${metadataScalar(value)}`]
  })
  return identity.captureLedger === 1 ? [...fields, 'captureLedger: 1'] : fields
}

/** The raw archive policy is unchanged; only metadata, not message bodies, is encoded. */
export function formatConversation(conversation: CapturedConversation): string {
  validCaptureDate(conversation.timestamp)
  if (typeof conversation.incognito !== 'boolean') throw new Error('Invalid incognito metadata')
  const lines = [
    '---',
    `id: ${metadataScalar(conversation.id)}`,
    `tool: ${metadataScalar(conversation.tool)}`,
    `provider: ${metadataScalar(conversation.provider)}`,
    `model: ${metadataScalar(conversation.model)}`,
    `timestamp: ${conversation.timestamp.toISOString()}`,
    `tokenEstimate: ${metadataInteger(conversation.tokenEstimate)}`,
    `incognito: ${conversation.incognito}`,
  ]
  if (conversation.projectId && conversation.projectId !== 'global') {
    lines.push(`projectId: ${metadataScalar(conversation.projectId)}`)
  }
  if (conversation.sessionId) lines.push(`sessionId: ${metadataScalar(conversation.sessionId)}`)
  lines.push(...identityFrontmatter(conversation), '---')
  const body = conversation.messages
    .map((msg) => `${ROLE_HEADING[msg.role]}\n${msg.content}`)
    .join('\n\n')
  return `${lines.join('\n')}\n\n${body}`
}
