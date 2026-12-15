import { createHash } from 'node:crypto'
import type {
  OwnerPrivacyV1,
  PrivacyAdmissionRequest,
  PrivacyChange,
  PrivacyCode,
  PrivacyExclusions,
  PrivacyScope,
} from './owner-privacy-types.js'
import { canonicalProjectId, resolveProjectId } from './project.js'

export class OwnerPrivacyError extends Error {
  constructor(readonly code: PrivacyCode) {
    super(code)
    this.name = 'OwnerPrivacyError'
  }
}
export function fail(code: PrivacyCode = 'invalid_input'): never {
  throw new OwnerPrivacyError(code)
}
/** Never invoke getters/toJSON. Plain local data, not a hostile-JS sandbox. */
export function data(value: unknown, maxBytes = 65536): unknown {
  let nodes = 0
  let bytes = 0
  function copy(v: unknown, depth: number): unknown {
    if (++nodes > 8192 || depth > 16) fail()
    if (v === null || typeof v === 'boolean') return v
    if (typeof v === 'string') {
      bytes += Buffer.byteLength(v)
      if (bytes > maxBytes) fail()
      return v
    }
    if (typeof v === 'number' && Number.isFinite(v)) return v
    if (typeof v !== 'object' || !v) fail()
    const array = Array.isArray(v)
    if (
      Object.getPrototypeOf(v) !== (array ? Array.prototype : Object.prototype) &&
      !(Object.getPrototypeOf(v) === null && !array)
    )
      fail()
    const keys = Reflect.ownKeys(v)
    if (
      keys.length > 4096 ||
      keys.some(
        (k) => typeof k !== 'string' || ['__proto__', 'prototype', 'constructor'].includes(k),
      )
    )
      fail()
    const descriptors = Object.getOwnPropertyDescriptors(v)
    if (Object.values(descriptors).some((d) => !('value' in d))) fail()
    if (array) {
      const length = descriptors.length.value as number
      if (length > 4096 || keys.length !== length + 1) fail()
      const out: unknown[] = []
      for (let i = 0; i < length; i++) {
        if (!descriptors[String(i)]) fail()
        out.push(copy(descriptors[String(i)].value, depth + 1))
      }
      return out
    }
    const out: Record<string, unknown> = {}
    for (const key of keys as string[]) {
      bytes += Buffer.byteLength(key)
      if (bytes > maxBytes || !descriptors[key].enumerable) fail()
      out[key] = copy(descriptors[key].value, depth + 1)
    }
    return out
  }
  const out = copy(value, 0)
  if (Buffer.byteLength(JSON.stringify(out)) > maxBytes) fail()
  return out
}
export function object(
  v: unknown,
  fields: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail()
  const o = v as Record<string, unknown>
  if (
    Object.keys(o).some((k) => !fields.includes(k) && !optional.includes(k)) ||
    fields.some((k) => !Object.hasOwn(o, k))
  )
    fail()
  return o
}
export function exactProject(v: unknown): string {
  if (
    typeof v !== 'string' ||
    !v ||
    v !== v.trim() ||
    Buffer.byteLength(v) > 512 ||
    v === 'global' ||
    /[\p{Cc}\p{Cf}*?[\]{}\\]/u.test(v)
  )
    fail()
  // Historical IDs are opaque metadata, never filesystem paths. Preserve
  // inspected Unicode/space/punctuation IDs exactly; normalize new input below.
  return v
}
/** New human input is normalized explicitly before an exact preview request. */
export function resolveOwnerPrivacyProject(input: string): string {
  if (
    typeof input !== 'string' ||
    input !== input.trim() ||
    Buffer.byteLength(input) > 512 ||
    /[\p{Cc}\p{Cf}*?[\]{}\\]/u.test(input)
  )
    fail()
  return exactProject(canonicalProjectId(input) ?? resolveProjectId({ explicitTag: input }))
}
export function tool(v: unknown): string {
  if (typeof v !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(v)) fail()
  return v
}
export function sourceId(v: unknown): string {
  if (typeof v !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(v)) fail()
  return v
}
export function digest(v: unknown): string {
  if (typeof v !== 'string' || !/^[a-f0-9]{64}$/.test(v)) fail()
  return v
}
export function revision(v: unknown): string {
  if (typeof v !== 'string' || !/^prv_[a-f0-9]{64}$/.test(v)) fail()
  return v
}
export function operationId(v: unknown): string {
  if (typeof v !== 'string' || !/^pop_[a-f0-9]{32}$/.test(v)) fail()
  return v
}
export function validatePrivacyChange(value: unknown): PrivacyChange {
  const v = data(value) as Record<string, unknown>
  if (!v || typeof v !== 'object') fail()
  if (v.kind === 'set-paused') {
    object(v, ['kind', 'enabled'])
    if (typeof v.enabled !== 'boolean') fail()
    return v as unknown as PrivacyChange
  }
  if (v.kind === 'exclude-project' || v.kind === 'remove-project-exclusion') {
    object(v, ['kind', 'projectId'])
    exactProject(v.projectId)
    return v as unknown as PrivacyChange
  }
  if (v.kind === 'exclude-session' || v.kind === 'remove-session-exclusion') {
    object(v, ['kind', 'projectId', 'tool', 'sessionId'])
    exactProject(v.projectId)
    tool(v.tool)
    sourceId(v.sessionId)
    return v as unknown as PrivacyChange
  }
  return fail()
}
export function exclusions(value: unknown): PrivacyExclusions {
  const o = object(value, ['projects', 'sessions'])
  if (
    !Array.isArray(o.projects) ||
    !Array.isArray(o.sessions) ||
    o.projects.length + o.sessions.length > 128
  )
    fail()
  const projects = o.projects.map(exactProject).sort()
  const sessions = o.sessions
    .map((raw) => {
      const s = object(raw, ['projectId', 'tool', 'sessionId'])
      return {
        projectId: exactProject(s.projectId),
        tool: tool(s.tool),
        sessionId: sourceId(s.sessionId),
      }
    })
    .sort((a, b) =>
      JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0,
    )
  if (
    new Set(projects).size !== projects.length ||
    new Set(sessions.map((s) => JSON.stringify(s))).size !== sessions.length
  )
    fail()
  return { projects, sessions }
}
export function validateOwnerPrivacy(value: unknown): OwnerPrivacyV1 {
  const v = object(data(value), ['schemaVersion', 'generation', 'captureExclusions', 'receipts'])
  if (
    v.schemaVersion !== 1 ||
    typeof v.generation !== 'string' ||
    !/^[a-f0-9]{32}$/.test(v.generation) ||
    !Array.isArray(v.receipts) ||
    v.receipts.length > 32
  )
    fail()
  const receipts = v.receipts.map((raw) => {
    const r = object(raw, [
      'operationId',
      'previewDigest',
      'fromRevision',
      'toRevision',
      'committedAt',
    ])
    if (
      typeof r.committedAt !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(r.committedAt) ||
      !Number.isFinite(Date.parse(r.committedAt)) ||
      new Date(r.committedAt).toISOString() !== r.committedAt
    )
      fail()
    return {
      operationId: operationId(r.operationId),
      previewDigest: digest(r.previewDigest),
      fromRevision: revision(r.fromRevision),
      toRevision: revision(r.toRevision),
      committedAt: r.committedAt,
    }
  })
  if (new Set(receipts.map((r) => r.operationId)).size !== receipts.length) fail()
  return {
    schemaVersion: 1,
    generation: v.generation,
    captureExclusions: exclusions(v.captureExclusions),
    receipts,
  }
}
export function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}
export function privacyRevision(paused: boolean, extension: OwnerPrivacyV1 | null): string {
  return (
    'prv_' +
    hash([
      extension ? 'enrolled' : 'legacy',
      paused,
      extension?.generation ?? null,
      extension ? exclusions(extension.captureExclusions) : { projects: [], sessions: [] },
    ])
  )
}
export function validateAdmission(value: unknown): PrivacyAdmissionRequest {
  const v = object(
    data(value),
    ['purpose', 'scope'],
    ['expectedRevision', 'record', 'acknowledgment'],
  )
  if (
    typeof v.purpose !== 'string' ||
    !['capture', 'recall', 'processing', 'record', 'record-index'].includes(v.purpose)
  )
    fail()
  const s = object(v.scope, ['projectId', 'projectSource', 'tool', 'nativeSessionId'])
  if (
    typeof s.projectSource !== 'string' ||
    !['explicit', 'git', 'folder', 'historical', 'fingerprint', 'unknown'].includes(s.projectSource)
  )
    fail()
  if (s.projectId !== null && s.projectId !== 'global') exactProject(s.projectId)
  if (s.tool !== null) tool(s.tool)
  if (s.nativeSessionId !== null) sourceId(s.nativeSessionId)
  if (v.expectedRevision !== undefined) revision(v.expectedRevision)
  if (v.record !== undefined) {
    const r = object(v.record, ['eventId', 'normalizedContentDigest'])
    sourceId(r.eventId)
    digest(r.normalizedContentDigest)
  }
  if (v.acknowledgment !== undefined) {
    const a = object(v.acknowledgment, [
      'kind',
      'privacyRevision',
      'eventId',
      'normalizedContentDigest',
    ])
    if (a.kind !== 'record-while-paused') fail()
    revision(a.privacyRevision)
    sourceId(a.eventId)
    digest(a.normalizedContentDigest)
  }
  if (v.purpose === 'record' || v.purpose === 'record-index') {
    if (!v.record) fail()
  } else if (v.record !== undefined || v.acknowledgment !== undefined) fail()
  return {
    purpose: v.purpose,
    scope: {
      projectId: s.projectId,
      projectSource: s.projectSource,
      tool: s.tool,
      nativeSessionId: s.nativeSessionId,
    },
    ...(v.expectedRevision === undefined ? {} : { expectedRevision: v.expectedRevision }),
    ...(v.record === undefined
      ? {}
      : {
          record: {
            eventId: (v.record as Record<string, unknown>).eventId,
            normalizedContentDigest: (v.record as Record<string, unknown>).normalizedContentDigest,
          },
        }),
    ...(v.acknowledgment === undefined
      ? {}
      : {
          acknowledgment: {
            kind: 'record-while-paused',
            privacyRevision: (v.acknowledgment as Record<string, unknown>).privacyRevision,
            eventId: (v.acknowledgment as Record<string, unknown>).eventId,
            normalizedContentDigest: (v.acknowledgment as Record<string, unknown>)
              .normalizedContentDigest,
          },
        }),
  } as PrivacyAdmissionRequest
}
export function exclusionDecision(
  rules: PrivacyExclusions,
  scope: PrivacyScope,
): PrivacyCode | null {
  if (!rules.projects.length && !rules.sessions.length) return null
  if (
    !scope.projectId ||
    scope.projectId === 'global' ||
    scope.projectId.startsWith('fp:') ||
    scope.projectSource === 'fingerprint' ||
    scope.projectSource === 'unknown'
  )
    return 'scope_unavailable'
  if (rules.projects.includes(scope.projectId)) return 'excluded'
  const possible = rules.sessions.filter((s) => s.projectId === scope.projectId)
  if (!possible.length) return null
  if (!scope.tool) return 'scope_unavailable'
  const tools = possible.filter((s) => s.tool === scope.tool)
  if (!tools.length) return null
  if (!scope.nativeSessionId) return 'scope_unavailable'
  return tools.some((s) => s.sessionId === scope.nativeSessionId) ? 'excluded' : null
}
export function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) freeze(v)
    Object.freeze(value)
  }
  return value
}
