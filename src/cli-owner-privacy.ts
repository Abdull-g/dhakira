// Internal client protocol preparation. Not wired to CLI routing or mutation endpoints.
// Caller must supply the existing bounded owner JSON reader. No fs/fetch/store
// fallback lives here; receipt settlement is not current/global privacy authority.
export interface PrivacyOwnerRequest {
  method: 'GET' | 'POST'
  path: string
  body?: unknown
}
export type ParsedPrivacyOwnerCommand =
  | { kind: 'unrecognized' | 'invalid' }
  | { kind: 'request'; request: PrivacyOwnerRequest }
export type PrivacyOwnerResponse = 'not-privacy' | 'invalid' | 'ok' | 'unconfirmed'
type Data = Record<string, unknown>
const COVERAGE = 'enrolled-core-effects-only'
const WARNING_CODES = [
  'no-erasure',
  'no-replay',
  'already-delivered-not-retractable',
  'core-effects-only',
]
const ERROR_CODES = new Set([
  'invalid_input',
  'config_unavailable',
  'owner_required',
  'stale_revision',
  'preview_expired',
  'preview_mismatch',
  'preview_limit',
  'operation_unknown',
  'privacy_pending',
  'privacy_blocked',
  'paused',
  'excluded',
  'scope_unavailable',
  'ticket_invalid',
  'effect_invalid',
  'record_ack_required',
  'publication_unconfirmed',
])
function object(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): value is Data {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  try {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return false
    const keys = Reflect.ownKeys(value)
    return (
      required.every((key) => Object.hasOwn(value, key)) &&
      keys.every(
        (key) =>
          typeof key === 'string' &&
          (required.includes(key) || optional.includes(key)) &&
          Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value'),
      )
    )
  } catch {
    return false
  }
}
function operationId(value: unknown): value is string {
  return typeof value === 'string' && /^pop_[a-f0-9]{32}$/.test(value)
}
function revision(value: unknown): value is string {
  return typeof value === 'string' && /^prv_[a-f0-9]{64}$/.test(value)
}
function digest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}
function selector(value: unknown, maximum: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.trim() === value &&
    Buffer.byteLength(value) <= maximum &&
    !/[\p{Cc}\p{Cf}]/u.test(value)
  )
}
function change(value: unknown): value is Data {
  if (!value || typeof value !== 'object') return false
  const kind = Object.getOwnPropertyDescriptor(value, 'kind')?.value
  if (kind === 'set-paused')
    return object(value, ['kind', 'enabled']) && typeof value.enabled === 'boolean'
  if (kind === 'exclude-project' || kind === 'remove-project-exclusion')
    return object(value, ['kind', 'projectId']) && selector(value.projectId, 512)
  if (kind === 'exclude-session' || kind === 'remove-session-exclusion')
    return (
      object(value, ['kind', 'projectId', 'tool', 'sessionId']) &&
      selector(value.projectId, 512) &&
      selector(value.tool, 128) &&
      selector(value.sessionId, 128)
    )
  return false
}
function sameChange(a: unknown, b: unknown): boolean {
  return (
    change(a) &&
    change(b) &&
    Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every((key) => a[key] === b[key])
  )
}
function previewInput(value: unknown): value is Data {
  return (
    object(value, ['expectedRevision', 'change']) &&
    revision(value.expectedRevision) &&
    change(value.change)
  )
}
/** Parse only these three new verbs. Existing owner commands remain untouched. */
export async function parsePrivacyOwnerCommand(
  args: string[],
  readBoundedJson: (path: string) => Promise<unknown>,
): Promise<ParsedPrivacyOwnerCommand> {
  const [verb, first, second, third, fourth] = args
  if (!['policy-preview', 'policy-commit', 'policy-operation'].includes(verb))
    return { kind: 'unrecognized' }
  if (verb === 'policy-preview' && args.length === 2 && first) {
    const body = await readBoundedJson(first)
    return previewInput(body)
      ? { kind: 'request', request: { method: 'POST', path: '/api/policy/preview', body } }
      : { kind: 'invalid' }
  }
  if (verb === 'policy-operation' && args.length === 2 && operationId(first))
    return { kind: 'request', request: { method: 'GET', path: '/api/policy/operations/' + first } }
  if (
    verb === 'policy-commit' &&
    args.length === 5 &&
    operationId(first) &&
    digest(second) &&
    revision(third) &&
    fourth === '--confirm'
  )
    return {
      kind: 'request',
      request: {
        method: 'POST',
        path: '/api/policy/commit',
        body: {
          operationId: first,
          previewDigest: second,
          expectedRevision: third,
          confirmation: 'apply',
        },
      },
    }
  return { kind: 'invalid' }
}
function exclusions(value: unknown): boolean {
  if (
    !object(value, ['projects', 'sessions']) ||
    !Array.isArray(value.projects) ||
    !Array.isArray(value.sessions) ||
    value.projects.length + value.sessions.length > 128
  )
    return false
  if (
    !value.projects.every((v) => selector(v, 512)) ||
    new Set(value.projects).size !== value.projects.length
  )
    return false
  const seen = new Set<string>()
  for (const row of value.sessions) {
    if (
      !object(row, ['projectId', 'tool', 'sessionId']) ||
      !selector(row.projectId, 512) ||
      !selector(row.tool, 128) ||
      !selector(row.sessionId, 128)
    )
      return false
    const key = JSON.stringify([row.projectId, row.tool, row.sessionId])
    if (seen.has(key)) return false
    seen.add(key)
  }
  return true
}
function effective(value: unknown): boolean {
  return (
    object(value, ['capture', 'recall', 'processing']) &&
    Object.values(value).every(
      (v) => typeof v === 'string' && ['allowed', 'blocked', 'pending', 'unavailable'].includes(v),
    )
  )
}
function errorCode(value: Data): boolean {
  return (
    !Object.hasOwn(value, 'errorCode') ||
    (typeof value.errorCode === 'string' && ERROR_CODES.has(value.errorCode))
  )
}
function snapshot(value: unknown): value is Data {
  if (
    !object(
      value,
      ['coverage', 'status', 'revision', 'paused', 'captureExclusions', 'barrier', 'effective'],
      ['errorCode'],
    )
  )
    return false
  if (
    value.coverage !== COVERAGE ||
    typeof value.status !== 'string' ||
    !['legacy', 'enrolled', 'needs-review'].includes(value.status) ||
    typeof value.barrier !== 'string' ||
    !['open', 'pending', 'blocked'].includes(value.barrier) ||
    !exclusions(value.captureExclusions) ||
    !effective(value.effective) ||
    !errorCode(value)
  )
    return false
  return (
    (revision(value.revision) || (value.status === 'needs-review' && value.revision === null)) &&
    (typeof value.paused === 'boolean' ||
      (value.status === 'needs-review' && value.paused === null))
  )
}
function receipt(value: unknown): value is Data {
  if (
    !object(
      value,
      [
        'coverage',
        'operationId',
        'fromRevision',
        'toRevision',
        'state',
        'durable',
        'changed',
        'effective',
        'pendingWork',
        'derived',
        'alreadyDelivered',
      ],
      ['errorCode'],
    )
  )
    return false
  if (
    value.coverage !== COVERAGE ||
    !operationId(value.operationId) ||
    !effective(value.effective) ||
    !errorCode(value) ||
    value.pendingWork !== 'held-not-replayed' ||
    value.derived !== 'omitted-or-revalidate' ||
    value.alreadyDelivered !== 'not-retractable'
  )
    return false
  if (value.state === 'complete')
    return (
      value.durable === true &&
      typeof value.changed === 'boolean' &&
      revision(value.fromRevision) &&
      revision(value.toRevision) &&
      (value.changed
        ? value.fromRevision !== value.toRevision
        : value.fromRevision === value.toRevision)
    )
  return (
    (value.state === 'pending' || value.state === 'unconfirmed') &&
    value.durable === false &&
    (value.changed === null || typeof value.changed === 'boolean') &&
    (value.fromRevision === null || revision(value.fromRevision)) &&
    (value.toRevision === null || revision(value.toRevision))
  )
}
interface Rules {
  projects: string[]
  sessions: Array<{ projectId: string; tool: string; sessionId: string }>
}
function rulesKey(rules: Rules): string {
  return JSON.stringify({
    projects: [...rules.projects].sort(),
    sessions: rules.sessions
      .map((row) => JSON.stringify([row.projectId, row.tool, row.sessionId]))
      .sort(),
  })
}
function consistentPreview(body: Data): boolean {
  const before = body.before as Data,
    after = body.after as Data,
    input = body.change as Data
  if (typeof before.paused !== 'boolean') return false
  const original = before.captureExclusions as unknown as Rules
  const rules: Rules = { projects: [...original.projects], sessions: [...original.sessions] }
  let paused = before.paused
  const projectId = input.projectId as string
  if (input.kind === 'set-paused') paused = input.enabled as boolean
  else if (input.kind === 'exclude-project') {
    if (!rules.projects.includes(projectId)) rules.projects.push(projectId)
  } else if (input.kind === 'remove-project-exclusion') {
    rules.projects = rules.projects.filter((value) => value !== projectId)
  } else {
    const selector = { projectId, tool: input.tool as string, sessionId: input.sessionId as string }
    const matches = (row: Rules['sessions'][number]) =>
      row.projectId === selector.projectId &&
      row.tool === selector.tool &&
      row.sessionId === selector.sessionId
    if (input.kind === 'exclude-session') {
      if (!rules.sessions.some(matches)) rules.sessions.push(selector)
    } else rules.sessions = rules.sessions.filter((row) => !matches(row))
  }
  const changed = paused !== before.paused || rulesKey(rules) !== rulesKey(original)
  return (
    after.paused === paused &&
    rulesKey(after.captureExclusions as unknown as Rules) === rulesKey(rules) &&
    body.changed === changed
  )
}
function matchesPreview(request: PrivacyOwnerRequest, body: unknown): boolean {
  if (
    !previewInput(request.body) ||
    !object(body, [
      'operationId',
      'previewDigest',
      'expectedRevision',
      'expiresAt',
      'change',
      'changed',
      'before',
      'after',
      'warnings',
      'enrollment',
    ])
  )
    return false
  return (
    operationId(body.operationId) &&
    digest(body.previewDigest) &&
    body.expectedRevision === request.body.expectedRevision &&
    typeof body.expiresAt === 'string' &&
    Number.isFinite(Date.parse(body.expiresAt)) &&
    sameChange(body.change, request.body.change) &&
    typeof body.changed === 'boolean' &&
    snapshot(body.before) &&
    body.before.revision === request.body.expectedRevision &&
    object(body.after, ['paused', 'captureExclusions']) &&
    typeof body.after.paused === 'boolean' &&
    exclusions(body.after.captureExclusions) &&
    Array.isArray(body.warnings) &&
    body.warnings.length === WARNING_CODES.length &&
    body.warnings.every((v, i) => v === WARNING_CODES[i]) &&
    (body.enrollment === 'first-change-holds-old-work' || body.enrollment === 'already-enrolled') &&
    consistentPreview(body)
  )
}
/** The eventual CLI prints only validated responses. Unconfirmed is nonzero,
 * never an automatic retry; a historical complete receipt is not current policy. */
export function classifyPrivacyOwnerResponse(
  request: PrivacyOwnerRequest,
  body: unknown,
): PrivacyOwnerResponse {
  try {
    if (request.method === 'POST' && request.path === '/api/policy/preview')
      return matchesPreview(request, body) ? 'ok' : 'invalid'
    if (request.method === 'POST' && request.path === '/api/policy/commit') {
      if (
        !object(request.body, [
          'operationId',
          'previewDigest',
          'expectedRevision',
          'confirmation',
        ]) ||
        !receipt(body) ||
        body.operationId !== request.body.operationId ||
        body.fromRevision !== request.body.expectedRevision
      )
        return 'invalid'
      return body.state === 'complete' ? 'ok' : 'unconfirmed'
    }
    const prefix = '/api/policy/operations/'
    if (request.method === 'GET' && request.path.startsWith(prefix)) {
      const id = request.path.slice(prefix.length)
      if (
        !operationId(id) ||
        !object(body, ['receipt', 'current', 'historical']) ||
        !receipt(body.receipt) ||
        body.receipt.operationId !== id ||
        !snapshot(body.current) ||
        typeof body.historical !== 'boolean'
      )
        return 'invalid'
      if (
        body.receipt.state === 'complete' &&
        body.current.revision !== null &&
        body.historical !== (body.receipt.toRevision !== body.current.revision)
      )
        return 'invalid'
      return body.receipt.state === 'complete' ? 'ok' : 'unconfirmed'
    }
    return 'not-privacy'
  } catch {
    return 'invalid'
  }
}
