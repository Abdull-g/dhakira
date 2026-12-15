// Owner inspection only. Capture proof is not lifecycle/recall/index/delivery proof.
import { createHash } from 'node:crypto'
import { constants, type Dirent } from 'node:fs'
import { lstat, open, opendir } from 'node:fs/promises'
import { join } from 'node:path'
import {
  type CapturePlan,
  MAX_CAPTURE_OUTPUT_BYTES,
  readCapturePlan,
  readCommittedCapture,
} from '../capture/commit.js'
import { captureWalletRoot } from '../capture/path-safety.js'
import type { TurnPair } from '../capture/turns.js'
import { parseTurnPairFromBody } from '../retrieval/loader.js'
import { exactProject, sourceId, tool } from '../store/owner-privacy-validation.js'
import { containedPath } from '../utils/atomic-file.js'
import {
  type CaptureWitnessInventory,
  inspectCaptureWitnesses,
} from './capture-readback-inventory.js'

export const CAPTURE_READBACK_LIMITS = Object.freeze({
  entries: 4096,
  depth: 8,
  fileBytes: MAX_CAPTURE_OUTPUT_BYTES,
  sourceBytes: 16 * 1024 * 1024,
  events: 512,
})

export type CaptureInspectionState =
  | 'verified_complete'
  | 'pending'
  | 'corrupt'
  | 'legacy_unknown'
  | 'unverified'
export interface CaptureInspection {
  state: CaptureInspectionState
  // Fixed tokens, never an fs/YAML error, source path or caught error object.
  code:
    | 'capture_verified'
    | 'capture_pending'
    | 'capture_invalid_evidence'
    | 'capture_output_mismatch'
    | 'capture_evidence_missing'
    | 'capture_legacy_unknown'
    | 'capture_evidence_unavailable'
}
export interface CaptureTarget {
  projectId: string
  session: { tool: string; sessionId: string } | null
  evidence: 'committed' | 'historical-project-only'
}
export interface InspectedTurn extends TurnPair {
  captureTarget?: CaptureTarget
  capture: CaptureInspection
}
export interface CaptureReadbackCoverage {
  /** Coverage of this bounded turns inspection, NOT whole-wallet completeness. */
  complete: boolean
  scannedEntries: number
  ledgerScannedEntries: number
  /** Observed omitted entries/subtrees, not a count of all unseen files. */
  skippedEntries: number
  limited: boolean
}
export interface CaptureReadback {
  turns: InspectedTurn[]
  captureInspection: CaptureReadbackCoverage
}
type OutputProof = Pick<CapturePlan['outputs'][number], 'kind' | 'id' | 'path' | 'sha256' | 'bytes'>
interface EventProof {
  capture: CaptureInspection
  outputs?: OutputProof[]
  identity?: Pick<CapturePlan, 'projectId' | 'tool' | 'sourceSessionId'>
}
interface InspectionContext {
  walletDir: string
  coverage: CaptureReadbackCoverage
  sourceBytes: number
  proofs: Map<string, EventProof>
  witnesses?: CaptureWitnessInventory
}

function skip(context: InspectionContext, limited = false): void {
  context.coverage.complete = false
  context.coverage.skippedEntries++
  if (limited) context.coverage.limited = true
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

async function safeDirectory(root: string, path: string): Promise<string> {
  let directory = root
  const parts = path.split('/')
  if (
    parts.some(
      (part) =>
        !part || part === '.' || part === '..' || part.includes('\\') || part.includes('\0'),
    )
  )
    throw new Error('capture_read_unavailable')
  // opendir has no portable NOFOLLOW option; reject static root/ancestor links.
  // As with canonical I/O, this is not a hostile same-user ancestor-swap sandbox.
  for (const part of ['', ...parts]) {
    directory = join(directory, part)
    const info = await lstat(directory)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('capture_read_unavailable')
  }
  return directory
}

async function* turnPaths(
  context: InspectionContext,
  path = 'turns',
  depth = 0,
): AsyncGenerator<string> {
  if (depth > CAPTURE_READBACK_LIMITS.depth) {
    skip(context, true)
    return
  }
  try {
    const directory = await safeDirectory(context.walletDir, path)
    const entries = await opendir(directory)
    for await (const entry of entries) {
      if (context.coverage.scannedEntries >= CAPTURE_READBACK_LIMITS.entries) {
        skip(context, true)
        return
      }
      context.coverage.scannedEntries++
      yield* entryPaths(context, entry, path, depth)
    }
  } catch (error) {
    // A not-yet-created turns root is empty; a vanished child is an incomplete scan.
    if (path !== 'turns' || !missing(error)) skip(context)
  }
}

async function* entryPaths(
  context: InspectionContext,
  entry: Dirent,
  path: string,
  depth: number,
): AsyncGenerator<string> {
  const child = `${path}/${entry.name}`
  if (entry.isSymbolicLink()) skip(context)
  else if (entry.isDirectory()) yield* turnPaths(context, child, depth + 1)
  else if (entry.name.endsWith('.md')) {
    if (entry.isFile()) yield child
    else skip(context)
  }
}

async function readTurn(context: InspectionContext, path: string): Promise<Buffer | null> {
  const full = await containedPath(context.walletDir, path)
  const entry = await lstat(full)
  if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('capture_read_unavailable')
  if (
    entry.size > CAPTURE_READBACK_LIMITS.fileBytes ||
    context.sourceBytes + entry.size > CAPTURE_READBACK_LIMITS.sourceBytes
  ) {
    skip(context, true)
    return null
  }
  const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await handle.stat()
    if (
      !before.isFile() ||
      before.ino !== entry.ino ||
      before.dev !== entry.dev ||
      before.size !== entry.size
    )
      throw new Error('capture_read_unavailable')
    const bytes = Buffer.alloc(before.size + 1)
    let size = 0
    while (size < bytes.length) {
      const read = await handle.read(bytes, size, bytes.length - size, size)
      if (read.bytesRead === 0) break
      size += read.bytesRead
    }
    const after = await handle.stat()
    if (
      size !== before.size ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs
    )
      throw new Error('capture_read_unavailable')
    context.sourceBytes += size
    return bytes.subarray(0, size)
  } finally {
    await handle.close()
  }
}

function proof(capture: CaptureInspection, plan?: CapturePlan): EventProof {
  return {
    capture,
    // Do not retain content-bearing plans in the cache.
    ...(plan
      ? {
          identity: { projectId: plan.projectId, tool: plan.tool, sourceSessionId: plan.sourceSessionId },
          outputs: plan.outputs.map(({ kind, id, path, sha256, bytes }) => ({
            kind,
            id,
            path,
            sha256,
            bytes,
          })),
        }
      : {}),
  }
}

async function eventProof(context: InspectionContext, eventId: string): Promise<EventProof | null> {
  const cached = context.proofs.get(eventId)
  if (cached) return cached
  if (context.proofs.size >= CAPTURE_READBACK_LIMITS.events) {
    skip(context, true)
    return null
  }
  const plan = await readCapturePlan(context.walletDir, eventId)
  // Always probe committed evidence too: an orphan marker must not become legacy.
  const committed = plan.ok ? await readCommittedCapture(context.walletDir, eventId) : null
  let result: EventProof
  if (!plan.ok || !committed?.ok) {
    const error = !plan.ok ? plan.error : committed && !committed.ok ? committed.error : undefined
    const unavailable = error && 'code' in error && error.code === 'capture_io_failed'
    if (unavailable) context.coverage.complete = false
    result = proof(
      unavailable
        ? { state: 'unverified', code: 'capture_evidence_unavailable' }
        : { state: 'corrupt', code: 'capture_invalid_evidence' },
    )
  } else if (committed.value) {
    result = proof({ state: 'verified_complete', code: 'capture_verified' }, committed.value.plan)
  } else if (plan.value) {
    result = proof({ state: 'pending', code: 'capture_pending' }, plan.value)
  } else {
    result = proof({ state: 'legacy_unknown', code: 'capture_legacy_unknown' })
  }
  context.proofs.set(eventId, result)
  return result
}

async function inspectTurn(
  context: InspectionContext,
  path: string,
  bytes: Buffer,
): Promise<InspectedTurn | null> {
  // Reject invalid UTF-8 instead of verifying a lossy decoded replacement.
  const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const turn = parseTurnPairFromBody(content)
  if (!turn) {
    skip(context)
    return null
  }
  let capture: CaptureInspection
  let identity: EventProof['identity']
  if (!turn.eventId) {
    capture =
      turn.captureLedger === 1
        ? { state: 'corrupt', code: 'capture_evidence_missing' }
        : { state: 'legacy_unknown', code: 'capture_legacy_unknown' }
  } else {
    const evidence = await eventProof(context, turn.eventId)
    if (!evidence) return null
    capture = evidence.capture
    identity = evidence.identity
    if (evidence.outputs) {
      const hash = createHash('sha256').update(bytes).digest('hex')
      if (
        !evidence.outputs.some(
          (output) =>
            output.kind === 'turn' &&
            output.id === turn.id &&
            output.path === path &&
            output.sha256 === hash &&
            output.bytes === bytes.length,
        )
      )
        capture = { state: 'corrupt', code: 'capture_output_mismatch' }
    } else if (capture.state === 'legacy_unknown' && turn.captureLedger === 1) {
      capture = { state: 'corrupt', code: 'capture_evidence_missing' }
    }
  }
  if (capture.state === 'legacy_unknown')
    capture = await inspectLegacyCandidate(context, turn, path)
  const captureTarget = targetFor(turn, capture, identity)
  return { ...turn, capture, ...(captureTarget ? { captureTarget } : {}) }
}

function targetFor(turn: TurnPair, capture: CaptureInspection, identity?: EventProof['identity']): CaptureTarget | undefined {
  try {
    if (turn.userRecorded || turn.tool === 'user-recorded' || turn.projectId.startsWith('fp:')) return undefined
    const projectId = exactProject(turn.projectId)
    if (capture.state === 'legacy_unknown') return { projectId, session: null, evidence: 'historical-project-only' }
    if (capture.state !== 'verified_complete' || !identity || identity.projectId !== projectId ||
      identity.tool !== turn.tool || identity.sourceSessionId !== turn.sourceSessionId) return undefined
    const nativeTool = tool(identity.tool)
    const session = identity.sourceSessionId === undefined ? null :
      { tool: nativeTool, sessionId: sourceId(identity.sourceSessionId) }
    return { projectId, session, evidence: 'committed' }
  } catch { return undefined }
}

async function inspectLegacyCandidate(
  context: InspectionContext,
  turn: TurnPair,
  path: string,
): Promise<CaptureInspection> {
  if (!context.witnesses) {
    context.witnesses = await inspectCaptureWitnesses(context.walletDir)
    context.coverage.ledgerScannedEntries = context.witnesses.scannedEntries
    context.coverage.skippedEntries += context.witnesses.omittedEntries
    if (!context.witnesses.complete) context.coverage.complete = false
    if (context.witnesses.limited) context.coverage.limited = true
  }
  if (context.witnesses.ids.has(turn.id) || context.witnesses.paths.has(path))
    return { state: 'corrupt', code: 'capture_output_mismatch' }
  return context.witnesses.complete
    ? { state: 'legacy_unknown', code: 'capture_legacy_unknown' }
    : { state: 'unverified', code: 'capture_evidence_unavailable' }
}

/** Independent bounded snapshots; no repair, cache across requests or index dependency. */
export async function inspectDashboardTurns(walletDir: string): Promise<CaptureReadback> {
  const context: InspectionContext = {
    walletDir: captureWalletRoot(walletDir),
    coverage: {
      complete: true,
      scannedEntries: 0,
      ledgerScannedEntries: 0,
      skippedEntries: 0,
      limited: false,
    },
    sourceBytes: 0,
    proofs: new Map(),
  }
  const turns: InspectedTurn[] = []
  try {
    const root = await lstat(context.walletDir)
    if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('capture_read_unavailable')
  } catch {
    skip(context)
    return { turns, captureInspection: context.coverage }
  }
  for await (const path of turnPaths(context)) {
    try {
      const bytes = await readTurn(context, path)
      if (bytes === null) continue
      const turn = await inspectTurn(context, path, bytes)
      if (turn) turns.push(turn)
    } catch {
      skip(context)
    }
  }
  // Use only this bounded list; conflicting duplicate IDs have no selectable scope.
  const identities = new Map<string, Set<string>>()
  for (const turn of turns) {
    const values = identities.get(turn.id) ?? new Set<string>()
    values.add(JSON.stringify([turn.projectId, turn.tool, turn.sourceSessionId ?? null, turn.captureTarget ?? null]))
    identities.set(turn.id, values)
  }
  for (const turn of turns) if ((identities.get(turn.id)?.size ?? 0) > 1) delete turn.captureTarget
  turns.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
  return { turns, captureInspection: context.coverage }
}
