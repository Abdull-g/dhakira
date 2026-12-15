/** Exact canonical record rules over caller-owned data; no storage or mutation authority. */
import { createHash } from 'node:crypto'
import { parse, stringify } from 'yaml'
import type { SalienceTier } from '../salience/types.js'
import {
  type LifecycleDetail,
  LifecycleError,
  type LifecyclePreview,
  type LifecycleReceipt,
  type LifecycleRef,
  type PolicyState,
  type VerifiedPolicy,
} from './lifecycle-types.js'
import { isAgeExpired } from './tier-policy.js'

export interface CanonicalFact {
  id: string
  projectId: string
  text: string
  content: string
  version: string
  active: boolean
  metadata: Record<string, unknown>
}

export function factVersion(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

export function assertFactId(id: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) throw new Error('Invalid canonical fact ID')
}

export function optionalDate(value: unknown): Date | null {
  if (value === undefined || value === null || value === '' || value === 'null') return null
  if (typeof value !== 'string') throw new Error('Invalid fact lifecycle timestamp')
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) throw new Error('Invalid fact lifecycle timestamp')
  return date
}

export function parseCanonicalFact(id: string, content: string, now = new Date()): CanonicalFact {
  assertFactId(id)
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) throw new Error('Invalid fact frontmatter')
  const metadata: unknown = parse(match[1])
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))
    throw new Error('Invalid fact metadata')
  const fm = metadata as Record<string, unknown>
  if (fm.id !== id) throw new Error('Canonical fact ID does not match filename')
  const projectId = fm.projectId === undefined ? 'global' : fm.projectId
  if (typeof projectId !== 'string' || !projectId.trim() || /[\r\n]/.test(projectId))
    throw new Error('Invalid fact project scope')
  const tier = fm.salienceTier === undefined ? 'standard' : fm.salienceTier
  if (!['core', 'standard', 'trivia'].includes(String(tier)))
    throw new Error('Invalid fact salience tier')
  const retired = optionalDate(fm.invalidatedAt)
  const forgotten = optionalDate(fm.forgottenAt)
  const expires = optionalDate(fm.expiresAt)
  return {
    id,
    projectId,
    content,
    metadata: fm,
    text: content.slice(match[0].length).trim(),
    version: factVersion(content),
    active: !retired && !forgotten && !isAgeExpired(tier as SalienceTier, expires, now),
  }
}

export const MAX_STATE_BYTES = 256 * 1024

export const EMPTY_STATE_REVISION = factVersion('empty-lifecycle-v1')

export const MAX_OPERATION_BYTES = 128 * 1024

export const MAX_CONTROLS = 512

export const MAX_OWNER_CLAIMS = 128

export const MAX_SOURCES = 8

export interface StoredRef extends LifecycleRef {
  path: string
}

export interface Control {
  projectId: string
  operationId: string
}

export interface State {
  schemaVersion: 1
  generation: number
  suppressedTurns: Record<string, Control>
  suppressedClaims: Record<string, Control>
  ownerClaims: Record<string, { projectId: string }>
  pending: string[]
}

export interface Snapshot {
  exists: boolean
  state: State
  revision: string
}

export interface Plan {
  schemaVersion: 1
  preview: LifecyclePreview
  targetPath: string
  sources: StoredRef[]
  policyRevision: string
  stateRevision: string
  createdAt: string
  status: 'prepared' | 'applying' | 'complete'
  receipt?: LifecycleReceipt
}

export function fail(code: string): never {
  throw new LifecycleError(code)
}

export function safeId(id: unknown): asserts id is string {
  if (typeof id !== 'string') fail('invalid_id')
  try {
    assertFactId(id)
  } catch {
    fail('invalid_id')
  }
}

export function operationId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !/^op_[a-f0-9]{32}$/.test(id)) fail('invalid_operation')
}

export function isRef(value: unknown): value is LifecycleRef {
  if (!value || typeof value !== 'object') return false
  const r = value as Partial<LifecycleRef>
  return (
    (r.kind === 'turn' || r.kind === 'claim') &&
    typeof r.id === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(r.id) &&
    typeof r.revision === 'string' &&
    /^[a-f0-9]{64}$/.test(r.revision)
  )
}

export function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('invalid_lifecycle_state')
  return value as Record<string, unknown>
}

export function emptyState(): State {
  return {
    schemaVersion: 1,
    generation: 0,
    suppressedTurns: {},
    suppressedClaims: {},
    ownerClaims: {},
    pending: [],
  }
}

export function validateStateRecords(value: Record<string, unknown>): void {
  for (const key of ['suppressedTurns', 'suppressedClaims', 'ownerClaims']) {
    const records = asObject(value[key])
    if (Object.keys(records).length > (key === 'ownerClaims' ? MAX_OWNER_CLAIMS : MAX_CONTROLS))
      fail('lifecycle_capacity')
    for (const [id, item] of Object.entries(records)) {
      safeId(id)
      const entry = asObject(item)
      if (!isVerifiedProject(entry.projectId)) fail('invalid_lifecycle_state')
      if (key !== 'ownerClaims') operationId(entry.operationId)
    }
  }
}

export function parseLifecycleSnapshot(raw: string | null): Snapshot {
  if (raw !== null && Buffer.byteLength(raw) > MAX_STATE_BYTES) fail('record_too_large')
  if (raw === null) return { exists: false, state: emptyState(), revision: EMPTY_STATE_REVISION }
  let value: Record<string, unknown>
  try {
    value = asObject(JSON.parse(raw))
  } catch {
    return fail('invalid_lifecycle_state')
  }
  if (
    value.schemaVersion !== 1 ||
    !Number.isSafeInteger(value.generation) ||
    Number(value.generation) < 0 ||
    !Array.isArray(value.pending) ||
    value.pending.length > MAX_CONTROLS
  )
    fail('invalid_lifecycle_state')
  for (const id of value.pending) operationId(id)
  validateStateRecords(value)
  return { exists: true, state: value as unknown as State, revision: factVersion(raw) }
}

export function parseStoredRefs(value: unknown): StoredRef[] {
  if (!Array.isArray(value) || value.length > MAX_SOURCES) return []
  const refs: StoredRef[] = []
  for (const item of value) {
    if (!isRef(item) || item.kind !== 'turn') return []
    const path = (item as Partial<StoredRef>).path
    if (
      typeof path !== 'string' ||
      !path.startsWith('turns/') ||
      path.includes('..') ||
      path.includes('\\')
    )
      return []
    refs.push({ kind: 'turn', id: item.id, revision: item.revision, path })
  }
  return refs
}

export function publicRef(ref: LifecycleRef): LifecycleRef {
  return { kind: ref.kind, id: ref.id, revision: ref.revision }
}

export function factLifecycle(fact: CanonicalFact, state: State): LifecycleDetail['lifecycle'] {
  if (fact.metadata.invalidatedAt) return 'superseded'
  if (fact.metadata.forgottenAt) return 'retired'
  if (!fact.active) return 'expired'
  return Object.hasOwn(state.suppressedClaims, fact.id) ? 'source-suppressed' : 'active'
}

export function digest(plan: Plan): string {
  const { previewDigest: _ignored, ...preview } = plan.preview
  return factVersion(
    JSON.stringify({
      preview,
      targetPath: plan.targetPath,
      sources: plan.sources,
      policyRevision: plan.policyRevision,
      stateRevision: plan.stateRevision,
      createdAt: plan.createdAt,
    }),
  )
}

export function receipt(
  plan: Plan,
  complete: boolean,
  errorCode?: string,
  suppressedTurnIds?: string[],
): LifecycleReceipt {
  return {
    operationId: plan.preview.operationId,
    state: complete ? 'complete' : 'partial',
    durable: complete,
    index: 'rebuild-pending',
    derived: 'omitted',
    ...(plan.preview.kind === 'correct'
      ? { replacementId: `mem_owner_${plan.preview.operationId.slice(3)}` }
      : {}),
    suppressedTurnIds: suppressedTurnIds ?? plan.sources.map((r) => r.id),
    ...(errorCode ? { errorCode } : {}),
  }
}

export function isRevision(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

export function validPlanPreview(p: LifecyclePreview, id: string): boolean {
  return (
    !!p &&
    !Array.isArray(p) &&
    p.operationId === id &&
    isRef(p.target) &&
    isVerifiedProject(p.projectId) &&
    (p.kind === 'correct' || p.kind === 'retire') &&
    isRevision(p.previewDigest) &&
    typeof p.expiresAt === 'string' &&
    Number.isFinite(Date.parse(p.expiresAt)) &&
    Array.isArray(p.sourceTurns) &&
    p.sourceTurns.length > 0 &&
    p.sourceTurns.length <= MAX_SOURCES &&
    p.sourceTurns.every((ref) => isRef(ref) && ref.kind === 'turn') &&
    Array.isArray(p.warnings) &&
    p.warnings.length <= 16 &&
    p.warnings.every((warning) => typeof warning === 'string' && warning.length <= 1024) &&
    (p.kind !== 'correct' ||
      (typeof p.replacement === 'string' && !!p.replacement.trim() && p.replacement.length <= 4000))
  )
}

export function validPlanSources(plan: Plan): boolean {
  const refs = parseStoredRefs(plan.sources)
  if (
    !Array.isArray(plan.sources) ||
    refs.length === 0 ||
    refs.length !== plan.sources.length ||
    new Set(refs.map((ref) => ref.id)).size !== refs.length
  )
    return false
  if (
    JSON.stringify(refs.map(publicRef)) !== JSON.stringify(plan.preview.sourceTurns.map(publicRef))
  )
    return false
  if (plan.preview.target.kind === 'claim')
    return plan.targetPath === `memories/${plan.preview.target.id}.md`
  return refs.some(
    (ref) =>
      ref.id === plan.preview.target.id &&
      ref.revision === plan.preview.target.revision &&
      ref.path === plan.targetPath,
  )
}

export function validPlanReceipt(plan: Plan): boolean {
  if (plan.status !== 'complete') return plan.receipt === undefined
  const r = plan.receipt
  const expected = receipt(plan, true)
  return (
    !!r &&
    r.operationId === expected.operationId &&
    r.state === 'complete' &&
    r.durable === true &&
    r.index === expected.index &&
    r.derived === expected.derived &&
    r.replacementId === expected.replacementId &&
    r.errorCode === undefined &&
    Array.isArray(r.suppressedTurnIds) &&
    r.suppressedTurnIds.length === expected.suppressedTurnIds.length &&
    r.suppressedTurnIds.every((id, i) => id === expected.suppressedTurnIds[i])
  )
}

export function validPlan(plan: Plan, id: string): boolean {
  return (
    !!plan &&
    !Array.isArray(plan) &&
    plan.schemaVersion === 1 &&
    ['prepared', 'applying', 'complete'].includes(plan.status) &&
    validPlanPreview(plan.preview, id) &&
    isRevision(plan.policyRevision) &&
    isRevision(plan.stateRevision) &&
    typeof plan.createdAt === 'string' &&
    Number.isFinite(Date.parse(plan.createdAt)) &&
    Date.parse(plan.preview.expiresAt) > Date.parse(plan.createdAt) &&
    validPlanSources(plan) &&
    validPlanReceipt(plan) &&
    digest(plan) === plan.preview.previewDigest
  )
}

export function parseLifecycleOperation(raw: string | null, id: string): Plan {
  operationId(id)
  if (raw !== null && Buffer.byteLength(raw) > MAX_OPERATION_BYTES) fail('record_too_large')
  if (raw === null) return fail('operation_not_found')
  try {
    const plan = JSON.parse(raw) as Plan
    if (!validPlan(plan, id)) return fail('invalid_operation')
    return plan
  } catch {
    return fail('invalid_operation')
  }
}

export function controlOperationIds(state: State): Set<string> {
  return new Set(
    [...Object.values(state.suppressedTurns), ...Object.values(state.suppressedClaims)].map(
      (control) => control.operationId,
    ),
  )
}

export function confirmedSuppressions(plan: Plan, state: State): string[] {
  return plan.sources
    .filter((ref) => {
      const control = state.suppressedTurns[ref.id]
      return (
        control?.operationId === plan.preview.operationId &&
        control.projectId === plan.preview.projectId
      )
    })
    .map((ref) => ref.id)
}

export function replacementContent(plan: Plan, id: string): string {
  return (
    '---\n' +
    stringify(
      {
        id,
        projectId: plan.preview.projectId,
        category: 'CONTEXT',
        confidence: 'HIGH',
        salienceScore: 1,
        salienceTier: 'standard',
        source: `owner:${plan.preview.operationId}`,
        authority: 'owner-confirmed',
        ownerConfirmed: true,
        operationId: plan.preview.operationId,
        selectedSourceTurns: plan.sources,
        lineage: 'owner-selected',
        supersedes: plan.preview.target.kind === 'claim' ? [plan.preview.target.id] : [],
        createdAt: plan.createdAt,
        validFrom: plan.createdAt,
        invalidatedAt: null,
        forgottenAt: null,
        expiresAt: null,
      },
      { lineWidth: 0 },
    ) +
    '---\n\n' +
    plan.preview.replacement +
    '\n'
  )
}

export function missingPlanState(plan: Plan, s: Snapshot): boolean {
  return !s.exists && (plan.status === 'complete' || plan.stateRevision !== EMPTY_STATE_REVISION)
}

export function validateOperationState(plan: Plan, s: Snapshot): void {
  if (missingPlanState(plan, s)) fail('operation_state_missing')
  if (
    (plan.status !== 'applying' && s.state.pending.includes(plan.preview.operationId)) ||
    (plan.status === 'prepared' && controlOperationIds(s.state).has(plan.preview.operationId))
  )
    fail('operation_state_conflict')
  if (
    plan.status === 'applying' &&
    s.revision !== plan.stateRevision &&
    confirmedSuppressions(plan, s.state).length !== plan.sources.length
  )
    fail('operation_state_conflict')
}

export function isVerifiedProject(projectId: unknown): projectId is string {
  return (
    typeof projectId === 'string' &&
    projectId.length > 0 &&
    projectId.length <= 512 &&
    projectId !== 'global' &&
    projectId.trim() === projectId &&
    !Array.from(projectId).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  )
}

export function parseVerifiedPolicyText(raw: string): PolicyState {
  const value: unknown = JSON.parse(raw)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid')
  const p = value as Record<string, unknown>
  if (
    p.schemaVersion !== 1 ||
    p.mode !== 'same-project' ||
    p.legacyGlobal !== 'inspect-only' ||
    (p.automaticLineage !== undefined && p.automaticLineage !== 'registry-v1') ||
    typeof p.initializedAt !== 'string' ||
    !Number.isFinite(Date.parse(p.initializedAt))
  )
    throw new Error('invalid')
  return { status: 'ready', revision: factVersion(raw), policy: p as unknown as VerifiedPolicy }
}
