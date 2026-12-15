// Explicit owner controls delegate to the running daemon. Never fall back to
// opening a second store or applying a mutation directly after a transport error.
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { classifyPrivacyOwnerResponse, parsePrivacyOwnerCommand } from './cli-owner-privacy.js'

export const OWNER_USAGE = [
  'dhakira owner policy',
  'dhakira owner policy-preview <request.json>',
  'dhakira owner policy-commit <operation-id> <preview-digest> <expected-revision> --confirm',
  'dhakira owner policy-operation <operation-id>',
  'dhakira owner enable --acknowledge-legacy-omission',
  'dhakira owner list <claim|turn> [project-id|-] [offset]',
  'dhakira owner inspect <claim|turn> <record-id>',
  'dhakira owner preview <request.json>',
  'dhakira owner pending',
  'dhakira owner operation <operation-id>',
  'dhakira owner commit <operation-id> <preview-digest> --confirm',
].join(String.fromCharCode(10))

interface OwnerRequest {
  method: 'GET' | 'POST'
  path: string
  body?: unknown
}
export interface OwnerCliDeps {
  port: number
  fetch?: typeof fetch
  output?: (text: string) => void
  error?: (text: string) => void
}
class OwnerInputError extends Error {}
function rejectInput(): never {
  throw new OwnerInputError(['Invalid owner command.', OWNER_USAGE].join(String.fromCharCode(10)))
}
function isRecordKind(value: string | undefined): value is 'claim' | 'turn' {
  return value === 'claim' || value === 'turn'
}
function isRecordId(value: string | undefined): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)
}
function isOperationId(value: string | undefined): value is string {
  return typeof value === 'string' && /^op_[a-f0-9]{32}$/.test(value)
}
async function readRequestFile(path: string): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > 128 * 1024) rejectInput()
    // A native short read is not EOF. Collect the bounded whole request before
    // parsing, including one overflow/EOF byte even if the file grows after stat.
    const bytes = Buffer.alloc(128 * 1024 + 1)
    let count = 0
    while (count < bytes.length) {
      const { bytesRead } = await file.read(bytes, count, bytes.length - count, count)
      if (bytesRead === 0) break
      count += bytesRead
    }
    if (count > 128 * 1024) rejectInput()
    const value: unknown = JSON.parse(bytes.subarray(0, count).toString('utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) rejectInput()
    return value
  } finally {
    await file.close()
  }
}
function get(path: string): OwnerRequest {
  return { method: 'GET', path }
}
function parseListCommand(args: string[]): OwnerRequest | null {
  const [, kind, project, offset] = args
  if (args.length < 2 || args.length > 4 || !isRecordKind(kind)) return null
  if (project !== undefined && (!project || project.length > 512)) rejectInput()
  if (offset !== undefined && (!/^[0-9]+$/.test(offset) || Number(offset) > 100_000)) rejectInput()
  const query = new URLSearchParams({ kind })
  if (project !== undefined && project !== '-') query.set('projectId', project)
  if (offset !== undefined) query.set('offset', offset)
  return get(`/api/lifecycle/records?${query.toString()}`)
}
function parseReadCommand(args: string[]): OwnerRequest | null {
  const [verb, first, second] = args
  if (verb === 'policy' && args.length === 1) return get('/api/policy')
  if (verb === 'pending' && args.length === 1) return get('/api/lifecycle/operations')
  if (verb === 'operation' && args.length === 2 && isOperationId(first))
    return get(`/api/lifecycle/operations/${first}`)
  if (verb === 'inspect' && args.length === 3 && isRecordKind(first) && isRecordId(second))
    return get(`/api/lifecycle/records/${first}/${second}`)
  if (verb === 'list') return parseListCommand(args)
  return null
}
async function parseOwnerCommand(args: string[]): Promise<OwnerRequest> {
  const privacy = await parsePrivacyOwnerCommand(args, readRequestFile)
  if (privacy.kind === 'request') return privacy.request
  if (privacy.kind === 'invalid') return rejectInput()
  const read = parseReadCommand(args)
  if (read) return read
  const [verb, first, second, confirmation] = args
  if (verb === 'enable' && args.length === 2 && first === '--acknowledge-legacy-omission')
    return {
      method: 'POST',
      path: '/api/policy',
      body: { mode: 'same-project', acknowledgeLegacyOmission: true },
    }
  if (verb === 'preview' && args.length === 2 && first)
    return { method: 'POST', path: '/api/lifecycle/preview', body: await readRequestFile(first) }
  if (
    verb === 'commit' &&
    args.length === 4 &&
    isOperationId(first) &&
    typeof second === 'string' &&
    /^[a-f0-9]{64}$/.test(second) &&
    confirmation === '--confirm'
  )
    return {
      method: 'POST',
      path: '/api/lifecycle/commit',
      body: { operationId: first, previewDigest: second, confirmation: 'apply' },
    }
  return rejectInput()
}
async function readResponse(response: Response): Promise<Record<string, unknown>> {
  if (!response.body) throw new Error('Missing response')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > 2 * 1024 * 1024) throw new Error('Response limit')
      chunks.push(value)
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid response')
  return value as Record<string, unknown>
}

const PUBLIC_ERRORS = new Set([
  'operation_inventory_capacity',
  'invalid_operation_inventory',
  'operation_unreadable',
  'operation_state_missing',
  'operation_state_conflict',
  'writer_busy',
  'writer_recovery_required',
  'policy_needs_review',
  'stale_policy',
  'stale_preview',
  'stale_source',
  'preview_expired',
  'lifecycle_capacity',
  'operation_pending',
  'invalid_request',
  'invalid_confirmation',
  'operation_not_found',
  'preview_mismatch',
])
function matchingCommitReceipt(request: OwnerRequest, body: Record<string, unknown>): boolean {
  if (request.path !== '/api/lifecycle/commit') return true
  const expected = request.body as { operationId: string }
  const complete = body.state === 'complete' && body.durable === true
  const partial = body.state === 'partial' && body.durable === false
  return body.operationId === expected.operationId && (complete || partial) && body.ok !== false
}
async function sendOwnerRequest(request: OwnerRequest, deps: OwnerCliDeps): Promise<number> {
  const output = deps.output ?? console.log
  const error = deps.error ?? console.error
  try {
    const response = await (deps.fetch ?? fetch)(`http://127.0.0.1:${deps.port}${request.path}`, {
      method: request.method,
      headers: { 'Content-Type': 'application/json', 'X-Dhakira-Client': 'cli' },
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
    })
    const body = await readResponse(response)
    const classification = classifyPrivacyOwnerResponse(request, body)
    if (classification !== 'not-privacy') {
      const commit = request.path === '/api/policy/commit'
      const expectedStatus = commit
        ? body.state === 'complete'
          ? 200
          : body.state === 'pending'
            ? 202
            : body.state === 'unconfirmed'
              ? 503
              : undefined
        : 200
      if (classification === 'invalid' || response.status !== expectedStatus) {
        error(
          'Privacy response unconfirmed or mismatched. Inspect the same operation ID; no retry was attempted.',
        )
        return 1
      }
      output(JSON.stringify(body, null, 2))
      // A historical receipt describes an operation, never today's readiness.
      return response.ok && classification === 'ok' && body.historical !== true ? 0 : 1
    }
    if (!response.ok) {
      const safeCode =
        typeof body.code === 'string' && PUBLIC_ERRORS.has(body.code)
          ? body.code
          : 'operation_unavailable'
      error(
        `Owner operation not confirmed (${safeCode}, HTTP ${response.status}). Inspect the operation before retrying.`,
      )
      return 1
    }
    if (!matchingCommitReceipt(request, body)) {
      error(
        'Commit outcome is unconfirmed: response does not match the requested operation. Inspect the same operation ID before retrying.',
      )
      return 1
    }
    output(JSON.stringify(body, null, 2))
    return body.state === 'partial' || body.durable === false ? 1 : 0
  } catch {
    error(
      'Owner operation outcome is unconfirmed. Check the local daemon and inspect the same operation ID before retrying. No direct-wallet fallback was attempted.',
    )
    return 1
  }
}
/** Return an exit code; output is JSON for intentional owner inspection. */
export async function runOwnerCommand(args: string[], deps: OwnerCliDeps): Promise<number> {
  const output = deps.output ?? console.log
  const error = deps.error ?? console.error
  if (
    args.length === 0 ||
    (args.length === 1 && ['help', '--help', '-h'].includes(args[0] ?? ''))
  ) {
    output(OWNER_USAGE)
    return 0
  }
  if (!Number.isInteger(deps.port) || deps.port < 1 || deps.port > 65535) {
    error('Owner controls unavailable: invalid local daemon port.')
    return 1
  }
  let request: OwnerRequest
  try {
    request = await parseOwnerCommand(args)
  } catch (cause) {
    error(
      cause instanceof OwnerInputError
        ? cause.message
        : 'Owner input could not be read as bounded JSON.',
    )
    return 2
  }
  return sendOwnerRequest(request, deps)
}
