// Canonical capture/turn data codecs only. No filesystem, runtime or publication authority.
// YAML diagnostics still depend on the host environment; callers own bounded private bytes.
import { createHash } from 'node:crypto'
import { isMap, parseDocument } from 'yaml'
import { canonicalProjectId } from '../store/project.js'
import type { TurnPair } from './turns.js'

export const MAX_CAPTURE_OUTPUT_BYTES = 4 * 1024 * 1024

export const MAX_CAPTURE_OUTPUTS = 256

// JSON may expand one retained byte to six bytes (e.g. escaped control chars).
export const MAX_PLAN_BYTES = 6 * MAX_CAPTURE_OUTPUT_BYTES + 256 * 1024

export const MAX_MARKER_BYTES = 128 * 1024

const MAX_FRONTMATTER_BYTES = 64 * 1024

const SHA256 = /^[a-f0-9]{64}(?![\s\S])/

export const EVENT_ID = /^event_(?:[a-f0-9]{32}|[a-f0-9]{64})(?![\s\S])/

export interface CaptureOutput {
  kind: 'archive' | 'turn'
  id: string
  /** Strict wallet-relative event path, never a vendor identifier. */
  path: string
  content: string
  sha256: string
  bytes: number
}

export interface CapturePlan {
  schemaVersion: 1
  eventId: string
  requestDigest: string
  tool: string
  projectId: string
  timestamp: string
  policyRevision: string | null
  sourceSessionId?: string
  sourceTurnId?: string
  sourceEventId?: string
  intent: { index: boolean; extract: boolean }
  outputs: CaptureOutput[]
}

export type CapturePlanInput = Omit<CapturePlan, 'schemaVersion' | 'outputs'> & {
  schemaVersion?: 1
  outputs: Array<Omit<CaptureOutput, 'sha256' | 'bytes'>>
}

export interface CaptureReceipt {
  eventId: string
  /** SHA-256 of the exact authoritative plan file, including its final newline. */
  planHash: string
  plan: CapturePlan
  /** True for reads and when the completion marker already existed. */
  duplicate: boolean
  durable: true
}

export type CaptureLedgerErrorCode =
  | 'capture_invalid_plan'
  | 'capture_identity_conflict'
  | 'capture_authorization_denied'
  | 'capture_plan_missing'
  | 'capture_plan_corrupt'
  | 'capture_marker_corrupt'
  | 'capture_output_missing'
  | 'capture_output_mismatch'
  | 'capture_unsafe_path'
  | 'capture_file_too_large'
  | 'capture_io_failed'
  | 'capture_interrupted'
  | 'capture_scan_invalid_limit'
  | 'capture_scan_closed'
  | 'capture_scan_busy'
  | 'capture_unexpected_plan_entry'
  | 'capture_unexpected_marker_entry'
  | 'capture_orphan_marker'

type OutputReference = Omit<CaptureOutput, 'content'>

interface CaptureMarker {
  schemaVersion: 1
  eventId: string
  planHash: string
  outputs: OutputReference[]
}

export interface PlanRecord {
  plan: CapturePlan
  hash: string
}

type LedgerError = Error & { code: CaptureLedgerErrorCode }

function failure(code: CaptureLedgerErrorCode): LedgerError {
  // Do not attach paths, output content, parser diagnostics, or caught errors.
  return Object.assign(new Error(code), { code })
}

// Only errors created here may cross the boundary verbatim. An author's callback
// or fs/YAML exception must not smuggle content into diagnostics via an error code.
const ledgerErrors = new WeakSet<Error>()

function fail(code: CaptureLedgerErrorCode): never {
  const error = failure(code)
  ledgerErrors.add(error)
  throw error
}

/** Recognize only errors thrown by this codec's private fail; never registers or mints errors. */
export function isCaptureCodecError(error: unknown): error is LedgerError {
  return error instanceof Error && ledgerErrors.has(error)
}

/** Vendor identifiers are opaque metadata, never filesystem paths. */
export function normalizeSourceId(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return /^[A-Za-z0-9._:-]{1,128}$/.test(trimmed) ? trimmed : undefined
}

/** Internal event filenames are complete canonical IDs, not lossy slugs. */
export function canonicalCaptureId(id: string, prefix: 'event' | 'turn' | 'conv'): string {
  if (typeof id !== 'string' || !new RegExp(`^${prefix}_(?:[a-f0-9]{32}|[a-f0-9]{64})$`).test(id)) {
    throw new Error('Invalid canonical capture identifier')
  }
  return id
}

export function digest(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function keys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key))
}

function cleanScalar(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    Array.from(value).every((char) => {
      const code = char.charCodeAt(0)
      return code >= 32 && !(code >= 127 && code <= 159) && code !== 0x2028 && code !== 0x2029
    })
  )
}

function validTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 40) return false
  const parts = value.match(
    /^([1-9]\d{3})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)(?![\s\S])/,
  )
  if (!parts || !Number.isFinite(Date.parse(value))) return false
  // Date.parse accepts February 31 by rolling into March; do not retain that
  // ambiguous calendar timestamp or silently normalize the supplied provenance.
  const day = new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3])))
  return (
    day.getUTCFullYear() === Number(parts[1]) &&
    day.getUTCMonth() + 1 === Number(parts[2]) &&
    day.getUTCDate() === Number(parts[3])
  )
}

export function checkIdentity(
  value: unknown,
): asserts value is { eventId: string; requestDigest: string } {
  if (
    !record(value) ||
    typeof value.eventId !== 'string' ||
    !EVENT_ID.test(value.eventId) ||
    typeof value.requestDigest !== 'string' ||
    !SHA256.test(value.requestDigest)
  ) {
    fail('capture_invalid_plan')
  }
}

export function checkEventId(value: string): void {
  if (typeof value !== 'string' || !EVENT_ID.test(value)) fail('capture_invalid_plan')
}

function checkOutputMetadata(
  frontmatter: Record<string, unknown>,
  metadata: Record<string, unknown>,
): void {
  const projectId = frontmatter.projectId === undefined ? 'global' : frontmatter.projectId
  if (
    projectId !== metadata.projectId ||
    frontmatter.tool !== metadata.tool ||
    frontmatter.timestamp !== metadata.timestamp
  )
    fail('capture_invalid_plan')
  for (const key of ['sourceSessionId', 'sourceTurnId', 'sourceEventId'] as const) {
    if (frontmatter[key] !== metadata[key]) fail('capture_invalid_plan')
  }
  if (frontmatter.incognito !== undefined && frontmatter.incognito !== false)
    fail('capture_invalid_plan')
}

function checkFrontmatter(
  content: string,
  id: string,
  eventId: string,
  metadata: Record<string, unknown>,
): void {
  if (!content.startsWith('---\n')) fail('capture_invalid_plan')
  const end = content.indexOf('\n---\n', 3)
  if (end < 0 || Buffer.byteLength(content.slice(0, end), 'utf8') > MAX_FRONTMATTER_BYTES) {
    fail('capture_invalid_plan')
  }
  try {
    const document = parseDocument(content.slice(4, end), { uniqueKeys: true, prettyErrors: false })
    if (document.errors.length || document.warnings.length) fail('capture_invalid_plan')
    const frontmatter: unknown = document.toJS({ maxAliasCount: 0 })
    if (
      !record(frontmatter) ||
      frontmatter.captureLedger !== 1 ||
      frontmatter.eventId !== eventId ||
      frontmatter.id !== id
    )
      fail('capture_invalid_plan')
    checkOutputMetadata(frontmatter, metadata)
  } catch {
    fail('capture_invalid_plan')
  }
}

function normalizeOutput(
  raw: unknown,
  eventId: string,
  withHashes: boolean,
  metadata: Record<string, unknown>,
): CaptureOutput {
  if (
    !record(raw) ||
    !keys(
      raw,
      withHashes
        ? ['kind', 'id', 'path', 'content', 'sha256', 'bytes']
        : ['kind', 'id', 'path', 'content'],
    ) ||
    (raw.kind !== 'archive' && raw.kind !== 'turn') ||
    typeof raw.id !== 'string' ||
    typeof raw.path !== 'string' ||
    typeof raw.content !== 'string'
  )
    fail('capture_invalid_plan')
  try {
    canonicalCaptureId(raw.id, raw.kind === 'archive' ? 'conv' : 'turn')
    if (raw.id.trim() !== raw.id) fail('capture_invalid_plan')
  } catch {
    fail('capture_invalid_plan')
  }
  const expected = `${raw.kind === 'archive' ? 'conversations' : 'turns'}/events/${raw.id}.md`
  if (raw.path !== expected) fail('capture_invalid_plan')
  const bytes = Buffer.byteLength(raw.content, 'utf8')
  if (
    bytes > MAX_CAPTURE_OUTPUT_BYTES ||
    Buffer.from(raw.content, 'utf8').toString('utf8') !== raw.content
  ) {
    fail('capture_invalid_plan')
  }
  checkFrontmatter(raw.content, raw.id, eventId, metadata)
  const sha256 = digest(raw.content)
  if (withHashes && (raw.sha256 !== sha256 || raw.bytes !== bytes)) fail('capture_invalid_plan')
  return Object.freeze({
    kind: raw.kind,
    id: raw.id,
    path: raw.path,
    content: raw.content,
    sha256,
    bytes,
  })
}

export function normalizePlan(value: unknown, withHashes: boolean): CapturePlan {
  checkIdentity(value)
  const input = value as Record<string, unknown>
  if (
    !keys(input, [
      'schemaVersion',
      'eventId',
      'requestDigest',
      'tool',
      'projectId',
      'timestamp',
      'policyRevision',
      'sourceSessionId',
      'sourceTurnId',
      'sourceEventId',
      'intent',
      'outputs',
    ]) ||
    (input.schemaVersion !== 1 && (withHashes || input.schemaVersion !== undefined)) ||
    typeof input.tool !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?![\s\S])/.test(input.tool) ||
    typeof input.projectId !== 'string' ||
    canonicalProjectId(input.projectId) !== input.projectId ||
    !validTimestamp(input.timestamp) ||
    !(input.policyRevision === null || cleanScalar(input.policyRevision, 256)) ||
    !record(input.intent) ||
    !keys(input.intent, ['index', 'extract']) ||
    typeof input.intent.index !== 'boolean' ||
    typeof input.intent.extract !== 'boolean' ||
    !Array.isArray(input.outputs) ||
    input.outputs.length > MAX_CAPTURE_OUTPUTS
  ) {
    fail('capture_invalid_plan')
  }
  for (const key of ['sourceSessionId', 'sourceTurnId', 'sourceEventId'] as const) {
    if (
      input[key] !== undefined &&
      (typeof input[key] !== 'string' || normalizeSourceId(input[key]) !== input[key])
    )
      fail('capture_invalid_plan')
  }
  let total = 0
  const ids = new Set<string>()
  const outputs = input.outputs.map((raw: unknown) => {
    const output = normalizeOutput(raw, value.eventId, withHashes, input)
    total += output.bytes
    // A canonical output ID determines exactly one kind/path, so ID uniqueness
    // also establishes path uniqueness.
    if (total > MAX_CAPTURE_OUTPUT_BYTES || ids.has(output.id)) fail('capture_invalid_plan')
    ids.add(output.id)
    return output
  })
  const plan: CapturePlan = {
    schemaVersion: 1,
    eventId: value.eventId,
    requestDigest: value.requestDigest,
    tool: input.tool,
    projectId: input.projectId,
    timestamp: input.timestamp,
    policyRevision: input.policyRevision,
    ...(input.sourceSessionId !== undefined
      ? { sourceSessionId: input.sourceSessionId as string }
      : {}),
    ...(input.sourceTurnId !== undefined ? { sourceTurnId: input.sourceTurnId as string } : {}),
    ...(input.sourceEventId !== undefined ? { sourceEventId: input.sourceEventId as string } : {}),
    intent: Object.freeze({ index: input.intent.index, extract: input.intent.extract }),
    outputs,
  }
  Object.freeze(outputs)
  return Object.freeze(plan)
}

/** Pure validation/hashing; throws a static error for invalid input. No invented defaults. */
export function createCapturePlan(input: CapturePlanInput): CapturePlan {
  try {
    return normalizePlan(input, false)
  } catch {
    throw failure('capture_invalid_plan')
  }
}

function decodeJson(bytes: Buffer, code: CaptureLedgerErrorCode): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown
  } catch {
    fail(code)
  }
}

/** Exact committed-reader validation over already safely bounded bytes. No I/O. */
export function parseCapturePlanRecord(bytes: Buffer, eventId: string): PlanRecord {
  checkEventId(eventId)
  if (bytes.length > MAX_PLAN_BYTES) fail('capture_file_too_large')
  let plan: CapturePlan
  try {
    plan = normalizePlan(decodeJson(bytes, 'capture_plan_corrupt'), true)
    if (plan.eventId !== eventId || bytes.toString('utf8') !== `${JSON.stringify(plan)}\n`) {
      fail('capture_plan_corrupt')
    }
  } catch {
    fail('capture_plan_corrupt')
  }
  return { plan, hash: digest(bytes) }
}

export function markerFor(saved: PlanRecord): CaptureMarker {
  return {
    schemaVersion: 1,
    eventId: saved.plan.eventId,
    planHash: saved.hash,
    outputs: saved.plan.outputs.map(({ kind, id, path, sha256, bytes }) => ({
      kind,
      id,
      path,
      sha256,
      bytes,
    })),
  }
}

/** Exact marker validator shared with readCommittedCapture; no I/O. */
export function validateCaptureMarkerBytes(bytes: Buffer, saved: PlanRecord): boolean {
  if (bytes.length > MAX_MARKER_BYTES) fail('capture_file_too_large')
  const value = decodeJson(bytes, 'capture_marker_corrupt')
  const expected = markerFor(saved)
  if (
    !record(value) ||
    !keys(value, ['schemaVersion', 'eventId', 'planHash', 'outputs']) ||
    value.schemaVersion !== 1 ||
    value.eventId !== expected.eventId ||
    value.planHash !== expected.planHash ||
    !Array.isArray(value.outputs) ||
    value.outputs.length !== expected.outputs.length
  )
    fail('capture_marker_corrupt')
  for (let index = 0; index < expected.outputs.length; index++) {
    const ref = value.outputs[index]
    const wanted = expected.outputs[index]
    if (
      !record(ref) ||
      !keys(ref, ['kind', 'id', 'path', 'sha256', 'bytes']) ||
      ref.kind !== wanted.kind ||
      ref.id !== wanted.id ||
      ref.path !== wanted.path ||
      ref.sha256 !== wanted.sha256 ||
      ref.bytes !== wanted.bytes
    )
      fail('capture_marker_corrupt')
  }
  if (bytes.toString('utf8') !== `${JSON.stringify(expected)}\n`) fail('capture_marker_corrupt')
  return true
}

/** Exact output publication check. The caller owns safe bounded reads. */
export function validateCaptureOutputBytes(
  bytes: Buffer | null,
  output: CaptureOutput,
  allowMissing: boolean,
): boolean {
  if (bytes === null) {
    if (!allowMissing) fail('capture_output_missing')
    return false
  }
  if (bytes.length !== output.bytes || digest(bytes) !== output.sha256)
    fail('capture_output_mismatch')
  return true
}

export interface RoleSection {
  role: 'User' | 'Assistant' | 'System'
  content: string
}

/**
 * Read literal archive/turn Markdown, not arbitrary Markdown heading prefixes.
 * Exact role lines inside backtick/tilde fences belong to the enclosing content.
 * An unclosed fence is ambiguous and is conservatively omitted, never repaired
 * by inventing a role boundary. This pure parser is shared by archive readback.
 */
export function readRoleSections(body: string): RoleSection[] | null {
  const headings: Array<{ role: RoleSection['role']; start: number; end: number }> = []
  let offset = 0
  let fence = ''
  let fenceLength = 0
  for (const original of body.split('\n')) {
    const line = original.replace(/\r$/, '')
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (marker?.[1]?.[0] === fence && marker[1].length >= fenceLength && !marker[2]?.trim())
        fence = ''
    } else if (isOpeningFence(marker)) {
      fence = marker[1][0]
      fenceLength = marker[1].length
    } else {
      const role = /^## (User|Assistant|System)[\t ]*$/.exec(line)?.[1] as
        | RoleSection['role']
        | undefined
      if (role) headings.push({ role, start: offset, end: offset + original.length + 1 })
    }
    offset += original.length + 1
  }
  if (fence) return null
  return headings.map((heading, index) => ({
    role: heading.role,
    content: body.slice(heading.end, headings[index + 1]?.start ?? body.length).trim(),
  }))
}

function isOpeningFence(marker: RegExpExecArray | null): marker is RegExpExecArray {
  return !!marker?.[1] && (marker[1][0] !== '\x60' || !marker[2]?.includes('\x60'))
}

const SCALAR_FIELDS = [
  'id',
  'sessionId',
  'tool',
  'timestamp',
  'turnIndex',
  'contextFingerprint',
  'projectId',
  'userRecorded',
  'captureLedger',
  'eventId',
  'sourceSessionId',
  'sourceTurnId',
  'sourceEventId',
] as const

const SOURCE_FIELDS = ['sourceSessionId', 'sourceTurnId', 'sourceEventId'] as const

function readTurnFrontmatter(source: string): Record<string, string> | null {
  if (source.length > 65_536) return null
  try {
    // Failsafe keeps legacy unquoted numeric/boolean-looking IDs as strings.
    // JSON-quoted and YAML-quoted strings are decoded exactly once.
    const doc = parseDocument(source, { schema: 'failsafe', uniqueKeys: true })
    if (doc.errors.length > 0 || doc.warnings.length > 0 || !isMap(doc.contents)) return null
    const data = doc.toJS({ maxAliasCount: 0 }) as Record<string, unknown>
    const fm: Record<string, string> = {}
    for (const key of SCALAR_FIELDS) {
      const value = Object.hasOwn(data, key) ? data[key] : undefined
      if (value === undefined) continue
      if (typeof value !== 'string' || value.length > 4096) return null
      fm[key] = value
    }
    return fm
  } catch {
    return null
  }
}

function validProvenance(fm: Record<string, string>): boolean {
  const eventId = fm.eventId
  if (
    eventId !== undefined &&
    (eventId !== eventId.trim() || !/^event_(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(eventId))
  )
    return false
  return SOURCE_FIELDS.every(
    (key) =>
      fm[key] === undefined ||
      (fm[key] === fm[key].trim() && /^[A-Za-z0-9._:-]{1,128}$/.test(fm[key])),
  )
}

function readTurnExtras(
  fm: Record<string, string>,
): Pick<
  TurnPair,
  'eventId' | 'sourceSessionId' | 'sourceTurnId' | 'sourceEventId' | 'userRecorded'
> {
  const extra: ReturnType<typeof readTurnExtras> = {}
  for (const key of ['eventId', ...SOURCE_FIELDS] as const) {
    if (fm[key] !== undefined) extra[key] = fm[key]
  }
  if (fm.userRecorded === 'true') extra.userRecorded = true
  return extra
}

/** Decode canonical additive metadata without synthesizing provenance for legacy files. */
export function parseTurnPairFromBody(body: string): TurnPair | null {
  const match = body.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match?.[1]) return null
  const fm = readTurnFrontmatter(match[1])
  if (fm === null || !validProvenance(fm)) return null
  if (fm.captureLedger !== undefined && fm.captureLedger !== '1') return null
  const { id, sessionId, timestamp } = fm
  if (!id?.trim() || !sessionId?.trim() || !timestamp || !Number.isFinite(Date.parse(timestamp)))
    return null
  const rawIndex = fm.turnIndex ?? '0'
  const turnIndex = Number(rawIndex)
  if (!/^\d+$/.test(rawIndex) || !Number.isSafeInteger(turnIndex)) return null

  const afterFm = body.slice(match[0].length).trim()
  const sections = readRoleSections(afterFm)
  if (
    !/^## User[\t ]*(?:\r?\n|$)/.test(afterFm) ||
    sections === null ||
    sections[0]?.role !== 'User' ||
    sections.length > 2 ||
    (sections.length === 2 && sections[1]?.role !== 'Assistant')
  )
    return null

  return {
    id,
    sessionId,
    timestamp,
    turnIndex,
    tool: fm.tool ?? '',
    userContent: sections[0].content,
    assistantContent: sections[1]?.content ?? '',
    contextFingerprint: fm.contextFingerprint || 'default',
    projectId: fm.projectId || 'global',
    ...readTurnExtras(fm),
    ...(fm.captureLedger === '1' ? { captureLedger: 1 as const } : {}),
  }
}
