// Thin local-owner HTTP adapter. The engine owns revision, scope and commit rules.
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  commitLifecycleMutation,
  inspectLifecycleRecord,
  listLifecycleRecords,
  listPendingLifecycleOperations,
  previewLifecycleMutation,
  readLifecycleOperation,
} from '../store/lifecycle.js'
import {
  LifecycleError,
  type LifecycleListOptions,
  type LifecycleMutationInput,
  type LifecycleRef,
} from '../store/lifecycle-types.js'
import { initializeVerifiedPolicy, readVerifiedPolicy } from '../store/policy.js'
import { isWalletWriteLockError } from '../store/wallet-lock.js'
import type { WalletRuntime } from '../store/wallet-runtime.js'
import { privacyObservation } from './owner-privacy-api.js'
import { RequestBodyError, readBody } from './request-body.js'
import { DHAKIRA_CLIENT_HEADER } from './request-security.js'

function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(JSON.stringify(value))
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new LifecycleError('invalid_request')
  return value as Record<string, unknown>
}
function ref(value: unknown): LifecycleRef {
  const source = object(value)
  if (
    (source.kind !== 'claim' && source.kind !== 'turn') ||
    typeof source.id !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(source.id) ||
    typeof source.revision !== 'string' ||
    !/^[a-f0-9]{64}$/.test(source.revision)
  )
    throw new LifecycleError('invalid_target')
  return { kind: source.kind, id: source.id, revision: source.revision }
}
function mutationInput(value: unknown): LifecycleMutationInput {
  const body = object(value)
  if (
    (body.kind !== 'correct' && body.kind !== 'retire') ||
    typeof body.projectId !== 'string' ||
    body.projectId.length > 512
  )
    throw new LifecycleError('invalid_request')
  if (
    body.replacement !== undefined &&
    (typeof body.replacement !== 'string' || body.replacement.length > 4000)
  )
    throw new LifecycleError('invalid_replacement')
  let sourceTurns: LifecycleRef[] | undefined
  if (body.sourceTurns !== undefined) {
    if (!Array.isArray(body.sourceTurns) || body.sourceTurns.length > 8)
      throw new LifecycleError('invalid_sources')
    sourceTurns = body.sourceTurns.map(ref)
    if (sourceTurns.some((source) => source.kind !== 'turn'))
      throw new LifecycleError('invalid_sources')
  }
  return {
    kind: body.kind,
    projectId: body.projectId,
    target: ref(body.target),
    sourceTurns,
    replacement: body.replacement as string | undefined,
  }
}
const errorStatuses: Record<string, number> = {
  invalid_request: 400,
  invalid_target: 400,
  invalid_replacement: 400,
  invalid_sources: 400,
  invalid_query: 400,
  invalid_confirmation: 400,
  invalid_id: 400,
  invalid_kind: 400,
  invalid_operation: 400,
  invalid_pagination: 400,
  invalid_ref: 400,
  invalid_source_path: 400,
  source_selection_required: 400,
  owner_confirmation_required: 400,
  not_found: 404,
  operation_not_found: 404,
  stale_preview: 409,
  stale_source: 409,
  stale_policy: 409,
  preview_expired: 409,
  preview_mismatch: 409,
  scope_mismatch: 409,
  policy_needs_review: 409,
  operation_pending: 409,
  operation_state_conflict: 409,
  target_not_current: 409,
  owner_acknowledgment_required: 409,
  lifecycle_capacity: 507,
  operation_inventory_capacity: 507,
  catalog_limit: 507,
  record_too_large: 413,
  invalid_lifecycle_state: 503,
  invalid_operation_inventory: 503,
  operation_unreadable: 503,
  operation_state_missing: 503,
  invalid_record: 503,
  invalid_policy: 503,
  ambiguous_source_id: 503,
}
function ownerErrorMessage(status: number): string {
  const messages: Record<number, string> = {
    409: 'Inspect the operation, memory and policy before retrying. A fresh preview may be required.',
    400: 'Check the operation and source identifiers.',
    507: 'The safe control or inspection limit was reached. No records were silently dropped.',
  }
  return (
    messages[status] ?? 'The operation could not be confirmed. Inspect its state before retrying.'
  )
}
function reportError(res: ServerResponse, error: unknown): void {
  if (error instanceof RequestBodyError) {
    json(res, error.statusCode, { ok: false, code: 'invalid_body', error: error.message })
    return
  }
  if (error instanceof SyntaxError) {
    json(res, 400, { ok: false, code: 'invalid_json', error: 'Request must contain valid JSON.' })
    return
  }
  if (isWalletWriteLockError(error)) {
    const busy = error.code === 'WALLET_WRITE_BUSY'
    json(res, 503, {
      ok: false,
      code: busy ? 'writer_busy' : 'writer_recovery_required',
      error: busy
        ? 'Another wallet operation is active. Inspect this operation before retrying.'
        : 'Wallet ownership needs explicit inspection and recovery. Nothing was retried automatically.',
    })
    return
  }
  const code =
    error instanceof LifecycleError && Object.hasOwn(errorStatuses, error.code)
      ? error.code
      : 'operation_unavailable'
  const status = errorStatuses[code] ?? 503
  json(res, status, {
    ok: false,
    code,
    error: ownerErrorMessage(status),
  })
}

function queryNumber(url: URL, key: string, fallback: number, maximum: number): number {
  const raw = url.searchParams.get(key)
  if (raw === null) return fallback
  if (!/^[0-9]+$/.test(raw)) throw new LifecycleError('invalid_query')
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value > maximum) throw new LifecycleError('invalid_query')
  return value
}
function listOptions(url: URL): LifecycleListOptions {
  const kind = url.searchParams.get('kind') ?? 'claim'
  const state = url.searchParams.get('state')
  const projectId = url.searchParams.get('projectId') ?? undefined
  if (
    (kind !== 'claim' && kind !== 'turn') ||
    (state !== null && state !== 'current' && state !== 'historical') ||
    (projectId !== undefined && projectId.length > 512)
  )
    throw new LifecycleError('invalid_query')
  return {
    kind,
    state: state ?? undefined,
    projectId,
    offset: queryNumber(url, 'offset', 0, 100_000),
    limit: queryNumber(url, 'limit', 50, 100),
  }
}
async function handleOwnerRead(
  url: URL,
  res: ServerResponse,
  walletDir: string,
  owner?: WalletRuntime,
): Promise<boolean> {
  if (url.pathname === '/api/policy') {
    const consent = await readVerifiedPolicy(walletDir)
    json(res, 200, { ...consent, ...(await privacyObservation(owner)) })
    return true
  }
  if (url.pathname === '/api/lifecycle/records') {
    json(res, 200, await listLifecycleRecords(walletDir, listOptions(url)))
    return true
  }
  if (url.pathname === '/api/lifecycle/operations') {
    json(res, 200, { operationIds: await listPendingLifecycleOperations(walletDir) })
    return true
  }
  const operation = /^\/api\/lifecycle\/operations\/([^/]+)$/.exec(url.pathname)
  if (operation) {
    const id = operation[1]
    if (typeof id !== 'string' || !/^op_[a-f0-9]{32}$/.test(id))
      throw new LifecycleError('invalid_operation')
    json(res, 200, await readLifecycleOperation(walletDir, id))
    return true
  }
  const record =
    /^\/api\/lifecycle\/records\/(claim|turn)\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})$/.exec(
      url.pathname,
    )
  if (!record) return false
  const kind = record[1] as 'claim' | 'turn'
  const id = record[2]
  if (!id) throw new LifecycleError('invalid_target')
  const detail = await inspectLifecycleRecord(walletDir, { kind, id })
  json(res, detail ? 200 : 404, detail ?? { ok: false, code: 'not_found' })
  return true
}
function commitInput(body: Record<string, unknown>): {
  operationId: string
  previewDigest: string
  confirmation: 'apply'
} {
  if (
    typeof body.operationId !== 'string' ||
    !/^op_[a-f0-9]{32}$/.test(body.operationId) ||
    typeof body.previewDigest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(body.previewDigest) ||
    body.confirmation !== 'apply'
  )
    throw new LifecycleError('invalid_confirmation')
  return { operationId: body.operationId, previewDigest: body.previewDigest, confirmation: 'apply' }
}
async function handleOwnerWrite(
  req: IncomingMessage,
  url: URL,
  res: ServerResponse,
  walletDir: string,
): Promise<boolean> {
  if (!['/api/policy', '/api/lifecycle/preview', '/api/lifecycle/commit'].includes(url.pathname))
    return false
  const client = req.headers[DHAKIRA_CLIENT_HEADER]
  if (client !== 'dashboard' && client !== 'cli') {
    json(res, 403, { error: 'Owner controls require the dashboard or CLI.' })
    return true
  }
  const body = object(JSON.parse(await readBody(req)))
  if (url.pathname === '/api/policy') {
    if (body.mode !== 'same-project' || body.acknowledgeLegacyOmission !== true)
      throw new LifecycleError('owner_acknowledgment_required')
    json(
      res,
      200,
      await initializeVerifiedPolicy(walletDir, {
        mode: 'same-project',
        acknowledgeLegacyOmission: true,
      }),
    )
  } else if (url.pathname === '/api/lifecycle/preview') {
    json(res, 200, await previewLifecycleMutation(walletDir, mutationInput(body)))
  } else {
    json(res, 200, await commitLifecycleMutation(walletDir, commitInput(body)))
  }
  return true
}
/** Called only after the parent common Host/Origin/client boundary. */
export async function handleLifecycleApi(
  req: IncomingMessage,
  res: ServerResponse,
  walletDir: string,
  owner?: WalletRuntime,
): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://localhost')
  if (!url.pathname.startsWith('/api/lifecycle/') && url.pathname !== '/api/policy') return false
  try {
    if (req.method === 'GET' && (await handleOwnerRead(url, res, walletDir, owner))) return true
    if (req.method === 'POST' && (await handleOwnerWrite(req, url, res, walletDir))) return true
    json(res, 404, { error: 'Not found' })
  } catch (error) {
    reportError(res, error)
  }
  return true
}
