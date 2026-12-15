// Internal owner controls. Production composition requires the same bound live config.
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  commitOwnerPrivacy,
  OwnerPrivacyError,
  type PrivacyCode,
  type PrivacyCommitRequest,
  type PrivacyPreviewRequest,
  previewOwnerPrivacy,
  readOwnerPrivacy,
  readOwnerPrivacyOperation,
} from '../store/owner-privacy.js'
import { data, object, resolveOwnerPrivacyProject } from '../store/owner-privacy-validation.js'
import { currentWalletRuntime, type WalletRuntime } from '../store/wallet-runtime.js'
import { observeOwnerPrivacySet } from './owner-privacy-set.js'
import { RequestBodyError, readBody } from './request-body.js'
import { DHAKIRA_CLIENT_HEADER, mutationGuard, requestGuard } from './request-security.js'

export interface OwnerPrivacyHttpOptions {
  /** Observer deadline only: expiry never cancels or repeats the actual mutation. */
  observerTimeoutMs?: number
}
const ERROR_STATUS: Record<PrivacyCode, number> = {
  invalid_input: 400,
  config_unavailable: 503,
  owner_required: 503,
  stale_revision: 409,
  preview_expired: 409,
  preview_mismatch: 409,
  preview_limit: 503,
  operation_unknown: 503,
  privacy_pending: 503,
  privacy_blocked: 503,
  paused: 503,
  excluded: 503,
  scope_unavailable: 503,
  ticket_invalid: 503,
  effect_invalid: 503,
  record_ack_required: 503,
  publication_unconfirmed: 503,
}
function json(res: ServerResponse, status: number, value: unknown): void {
  if (res.destroyed || res.writableEnded) return
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(body)
}
function errorResponse(res: ServerResponse, error: unknown): void {
  if (error instanceof RequestBodyError) {
    json(res, error.statusCode, { ok: false, code: 'invalid_input', error: error.message })
    return
  }
  const code: PrivacyCode =
    error instanceof SyntaxError
      ? 'invalid_input'
      : error instanceof OwnerPrivacyError && Object.hasOwn(ERROR_STATUS, error.code)
        ? error.code
        : 'config_unavailable'
  const status = ERROR_STATUS[code]
  json(res, status, {
    ok: false,
    code,
    error:
      status === 400
        ? 'Check the privacy request and exact identifiers.'
        : status === 409
          ? 'Inspect the operation and current privacy revision before retrying.'
          : 'Privacy operation unavailable or unconfirmed. Inspect its state before retrying.',
  })
}
type PrivacyRoute = { kind: 'preview' | 'commit' | 'set' | 'resolve-project' } | { kind: 'operation'; id: string }
function routeFor(method: string, url: URL): PrivacyRoute | undefined {
  if (method === 'GET') {
    const operation = /^\/api\/policy\/operations\/([^/]+)$/.exec(url.pathname)
    if (operation?.[1]) return { kind: 'operation', id: operation[1] }
  }
  if (method !== 'POST') return undefined
  if (url.pathname === '/api/incognito') return { kind: 'set' }
  if (url.pathname === '/api/policy/resolve-project') return { kind: 'resolve-project' }
  if (url.pathname === '/api/policy/preview') return { kind: 'preview' }
  if (url.pathname === '/api/policy/commit') return { kind: 'commit' }
  return undefined
}
function liveOwner(owner: WalletRuntime | undefined): WalletRuntime {
  try {
    // The accessor itself rejects expired inherited activities. Normalize that
    // failure too, rather than mislabeling it as unavailable configuration.
    if (!owner || currentWalletRuntime() !== owner) throw new OwnerPrivacyError('owner_required')
    owner.assertCurrentActivity()
    return owner
  } catch {
    throw new OwnerPrivacyError('owner_required')
  }
}
/** Inspection never creates an owner or substitutes recall consent. */
export async function privacyObservation(owner: WalletRuntime | undefined) {
  try {
    return { privacy: await readOwnerPrivacy(liveOwner(owner)) }
  } catch {
    return { privacy: null, privacyError: 'owner_required' as const }
  }
}
async function respond(
  req: IncomingMessage,
  res: ServerResponse,
  route: PrivacyRoute,
  owner: WalletRuntime,
  options: OwnerPrivacyHttpOptions,
): Promise<void> {
  if (route.kind === 'operation') {
    if (!/^pop_[a-f0-9]{32}$/.test(route.id)) throw new OwnerPrivacyError('invalid_input')
    // Inspection success is distinct from receipt success or current policy readiness.
    json(res, 200, await readOwnerPrivacyOperation(owner, route.id))
    return
  }
  const body: unknown = JSON.parse(await readBody(req))
  liveOwner(owner)
  if (owner.status().phase !== 'open' || (req.destroyed && !req.complete) || res.destroyed)
    throw new OwnerPrivacyError('owner_required')
  if (route.kind === 'resolve-project') {
    const input = object(data(body), ['input']).input
    if (typeof input !== 'string') throw new OwnerPrivacyError('invalid_input')
    const projectId = resolveOwnerPrivacyProject(input)
    if (projectId === 'global' || projectId.startsWith('fp:')) throw new OwnerPrivacyError('invalid_input')
    json(res, 200, { projectId })
    return
  }
  if (route.kind === 'set') {
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      Object.keys(body).length !== 1 ||
      !Object.hasOwn(body, 'enabled') ||
      typeof (body as { enabled: unknown }).enabled !== 'boolean'
    )
      throw new OwnerPrivacyError('invalid_input')
    const observation = await observeOwnerPrivacySet(
      owner,
      (body as { enabled: boolean }).enabled,
      res,
      options.observerTimeoutMs ?? 2000,
    )
    if ('receipt' in observation) {
      json(
        res,
        { complete: 200, pending: 202, unconfirmed: 503 }[observation.receipt.state],
        observation.receipt,
      )
    } else {
      json(res, 503, {
        ok: false,
        code: 'publication_unconfirmed',
        error: 'Privacy operation unconfirmed. Inspect its state before retrying.',
        ...(observation.operationId ? { operationId: observation.operationId } : {}),
      })
    }
    return
  }
  if (route.kind === 'preview') {
    json(res, 200, await previewOwnerPrivacy(owner, body as PrivacyPreviewRequest))
    return
  }
  const receipt = await commitOwnerPrivacy(owner, body as PrivacyCommitRequest, {
    timeoutMs: options.observerTimeoutMs ?? 2000,
  })
  const status = { complete: 200, pending: 202, unconfirmed: 503 }[receipt.state]
  json(res, status, receipt)
}
/** No runtime creation or wallet fallback. The composition root must own this request. */
export async function handleOwnerPrivacyApi(
  req: IncomingMessage,
  res: ServerResponse,
  owner: WalletRuntime | undefined,
  options: OwnerPrivacyHttpOptions = {},
): Promise<boolean> {
  let url: URL
  try {
    url = new URL(req.url ?? '/', 'http://localhost')
  } catch {
    return false
  }
  if (!url.pathname.startsWith('/api/policy/') && url.pathname !== '/api/incognito') return false
  const method = req.method ?? 'GET'
  const denied = method === 'GET' || method === 'HEAD' ? requestGuard(req) : mutationGuard(req)
  if (denied) {
    json(res, denied.status, { ok: false, error: denied.error })
    return true
  }
  const route = routeFor(method, url)
  if (!route) {
    json(res, 404, { ok: false, error: 'Not found' })
    return true
  }
  const client = req.headers[DHAKIRA_CLIENT_HEADER]
  if (route.kind !== 'operation' && client !== 'dashboard' && client !== 'cli') {
    json(res, 403, { ok: false, error: 'Owner controls require the dashboard or CLI.' })
    return true
  }
  try {
    if (url.search) throw new OwnerPrivacyError('invalid_input')
    await respond(req, res, route, liveOwner(owner), options)
  } catch (error) {
    if (!res.headersSent) errorResponse(res, error)
  }
  return true
}
