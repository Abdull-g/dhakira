import { OutgoingMessage, type ServerResponse } from 'node:http'
import { normalizeSessionId } from '../ingest.js'
import {
  type PreparedPrivacyDelivery,
  preparePrivacyDelivery,
  selectPrivacyDelivery,
} from '../injection/privacy.js'
import { resolveProjectScope } from '../proxy/recall-adapter.js'
import { type PreparedRecall, withValidatedRecallDelivery } from '../recall.js'
import { readGitIdentity } from '../store/git-identity.js'
import type { PrivacyScope } from '../store/owner-privacy.js'
import { canonicalProjectId } from '../store/project.js'

function invalidMetadata(value: unknown, limit: number): boolean {
  return (
    value !== undefined &&
    (typeof value !== 'string' ||
      value.length > limit ||
      [...value].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127))
  )
}

// Match ingest's project-signal contract before the pure human-tag resolver or cwd I/O.
function invalidProjectMetadata(value: unknown): boolean {
  if (value === undefined) return false
  if (typeof value !== 'string' || value.length > 512) return true
  if (
    [...value].some((char) => {
      const code = char.charCodeAt(0)
      return code < 32 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029
    })
  )
    return true
  return /^(?:explicit|git|folder|fp):/.test(value.trim()) && canonicalProjectId(value) === null
}

/** JSON-decoded data only. Invalid supplied identity is not silently demoted. */
export async function resolveHttpRecallScope(
  body: Record<string, unknown>,
): Promise<(PrivacyScope & { projectId: string }) | null> {
  if (invalidProjectMetadata(body.projectId)) return null
  for (const key of ['cwd', 'tool', 'sessionId']) {
    const value = body[key]
    if (invalidMetadata(value, key === 'cwd' ? 4096 : 512)) return null
  }
  const tool = typeof body.tool === 'string' ? body.tool : null
  if (tool !== null && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(tool)) return null
  const session =
    typeof body.sessionId === 'string' ? normalizeSessionId(body.sessionId) : undefined
  if (body.sessionId !== undefined && (!session || !tool)) return null
  const explicitTag = typeof body.projectId === 'string' ? body.projectId.trim() : undefined
  const cwd = typeof body.cwd === 'string' ? body.cwd.trim() : undefined
  const git = !explicitTag && cwd ? await readGitIdentity(cwd) : {}
  const scope = resolveProjectScope(explicitTag ? { explicitTag } : { ...git, cwd })
  return { ...scope, tool, nativeSessionId: session ?? null }
}

export function recallDenial(projectId: string): Buffer {
  return Buffer.from(
    JSON.stringify({ text: null, turnCount: 0, projectId, reason: 'recall_unavailable' }),
  )
}

/** One whole native response, with all getters/header values stable before selection. */
function submitJson(
  res: ServerResponse,
  denied: Buffer,
  proposed: Buffer,
  prepared?: PreparedPrivacyDelivery,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = () => settle()
    const close = () =>
      settle(res.writableFinished ? undefined : new Error('Recall response closed'))
    const error = () => {
      if (res.closed) settle(new Error('Recall response failed'))
      else res.destroy()
    }
    function settle(failure?: Error): void {
      if (settled) return
      settled = true
      res.removeListener('finish', finish)
      res.removeListener('close', close)
      res.removeListener('error', error)
      if (failure) reject(failure)
      else resolve()
    }
    res.once('finish', finish)
    res.once('close', close)
    res.once('error', error)
    try {
      const end = res.end.bind(res)
      const writeHead = res.writeHead.bind(res)
      const setHeader = OutgoingMessage.prototype.setHeader.bind(res)
      if (res.destroyed || res.closed) {
        settle(new Error('Recall response closed'))
        return
      }
      // Header/method access can itself run code. Complete it before the final cut.
      setHeader('Content-Type', 'application/json')
      setHeader('Cache-Control', 'no-store')
      setHeader('X-Content-Type-Options', 'nosniff')
      const selected = selectPrivacyDelivery(prepared, denied, proposed)
      setHeader('Content-Length', String(selected.length))
      writeHead(200)
      end(selected)
    } catch {
      if (res.closed) settle(new Error('Recall response failed'))
      else res.destroy() // The close listener owns rejection and native disposal.
    }
  })
}

export async function deliverHttpRecall(
  res: ServerResponse,
  handle: PreparedRecall | undefined,
  denied: Buffer,
): Promise<void> {
  // Undefined is strictly zero-callback denial. A post-entry error is never a retry.
  const sent = await withValidatedRecallDelivery(handle, (fresh, privacy) => {
    const proposed = Buffer.from(
      JSON.stringify({
        text: fresh.text,
        turnCount: fresh.turnCount,
        projectId: fresh.projectId,
        policyStatus: fresh.policyStatus,
        reason: fresh.reason,
        receipt: fresh.receipt,
      }),
    )
    const prepared = preparePrivacyDelivery(privacy, denied, proposed)
    return { response: submitJson(res, denied, proposed, prepared) }
  })
  await (sent ? sent.response : submitJson(res, denied, denied))
}
