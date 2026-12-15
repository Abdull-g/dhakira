/**
 * Content-bearing, immutable capture ledger. The caller supplies ONLY already
 * hygiened, policy-permitted output bytes. This module never reparses a vendor
 * transcript, invents provenance, or opens an index. Each actual publication
 * takes the fact lease BEFORE reserving a short runtime privacy effect.
 *
 * Publication order: current authorization -> frozen plan -> immutable outputs
 * -> exact byte verification -> completion marker. Reads NEVER resume a plan.
 * Actual runtime/privacy admission is mandatory; caller restrictions (including
 * tombstones) are additional denials, never replacement permission.
 */
import { constants, type Dir, type Stats } from 'node:fs'
import { type FileHandle, lstat, open, opendir } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import type { Result } from '../proxy/types.js'
import {
  type CaptureLedgerErrorCode,
  type CaptureOutput,
  type CapturePlan,
  type CaptureReceipt,
  checkEventId,
  checkIdentity,
  digest,
  EVENT_ID,
  isCaptureCodecError,
  MAX_CAPTURE_OUTPUT_BYTES,
  MAX_MARKER_BYTES,
  MAX_PLAN_BYTES,
  markerFor,
  normalizePlan,
  type PlanRecord,
  parseCapturePlanRecord,
  validateCaptureMarkerBytes,
  validateCaptureOutputBytes,
} from './canonical-capture-codecs.js'

export {
  type CaptureLedgerErrorCode,
  type CaptureOutput,
  type CapturePlan,
  type CapturePlanInput,
  type CaptureReceipt,
  createCapturePlan,
  MAX_CAPTURE_OUTPUT_BYTES,
  MAX_CAPTURE_OUTPUTS,
  parseCapturePlanRecord,
  validateCaptureMarkerBytes,
  validateCaptureOutputBytes,
} from './canonical-capture-codecs.js'

import {
  bindCapturePublication,
  captureImportDenial,
  checkCaptureImportReservation,
  withCaptureImportRead,
  withCaptureImportReservation,
} from './import-reservation.js'
import { type CaptureWrite, publishCapture, resolveContainedCapturePath } from './path-safety.js'
import {
  type CapturePrivacyContext,
  capturePlanPrivacy,
  withCaptureActivity,
  withCapturePrivacyEffect,
} from './privacy.js'
export const MAX_CAPTURE_SCAN_PAGE = 128

export interface CaptureAuthorization {
  /** Omission still requires actual core admission. */
  privacy?: CapturePrivacyContext
  /** Mandatory, CURRENT policy/runtime/tombstone check; throw to deny. */
  authorize: (plan: CapturePlan) => Promise<void>
}

export interface CaptureCommitOptions extends CaptureAuthorization {
  /** Test-only crash cut, after each verified output (zero-based). */
  afterOutput?: (index: number) => Promise<void>
}

export type CaptureLedgerEntry =
  | { status: 'pending'; eventId: string; plan: CapturePlan; reason: 'capture_pending' }
  | { status: 'committed'; eventId: string; plan: CapturePlan; receipt: CaptureReceipt }
  | { status: 'corrupt'; eventId: string; reason: CaptureLedgerErrorCode }

export interface CaptureLedgerPage {
  entries: CaptureLedgerEntry[]
  done: boolean
  /** Directory entries examined THIS page, including skipped matching markers. */
  scanned: number
}

export interface CaptureLedgerScanner {
  /** 1..128 raw directory entries, not 1..128 returned records. May return an empty page. */
  nextPage: (limit: number) => Promise<CaptureLedgerPage>
  close: () => Promise<void>
}

type LedgerError = Error & { code: CaptureLedgerErrorCode }

function failure(code: CaptureLedgerErrorCode): LedgerError {
  // Do not attach paths, output content, parser diagnostics, or caught errors.
  return Object.assign(new Error(code), { code })
}

function knownError(error: unknown, fallback: CaptureLedgerErrorCode): LedgerError {
  const denied = captureImportDenial(error)
  if (denied) return failure(denied)
  return error instanceof Error && (ledgerErrors.has(error) || isCaptureCodecError(error))
    ? (error as LedgerError)
    : failure(fallback)
}

// Only errors created here may cross the boundary verbatim. An author's callback
// or fs/YAML exception must not smuggle content into diagnostics via an error code.
const ledgerErrors = new WeakSet<Error>()
function fail(code: CaptureLedgerErrorCode): never {
  const error = failure(code)
  ledgerErrors.add(error)
  throw error
}

function planPath(walletDir: string, eventId: string): string {
  return resolveContainedCapturePath(walletDir, 'sources', 'capture-plans', `${eventId}.json`)
}

function markerPath(walletDir: string, eventId: string): string {
  return resolveContainedCapturePath(walletDir, 'sources', 'captures', `${eventId}.json`)
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

/**
 * Reject existing root/descendant symlinks and special files. Like publishCapture,
 * this is a cooperating local-wallet protocol, not a hostile ancestor-swap sandbox.
 */
async function safeDirectories(walletDir: string, directory: string): Promise<boolean> {
  const root = dirname(resolveContainedCapturePath(walletDir, 'sources'))
  resolveContainedCapturePath(walletDir, join(directory, '.ledger-check'))
  let current = root
  const parts = relative(root, directory).split(sep).filter(Boolean)
  for (let index = -1; index < parts.length; index++) {
    if (index >= 0) current = join(current, parts[index])
    try {
      const stat = await lstat(current)
      if (!stat.isDirectory() || stat.isSymbolicLink()) fail('capture_unsafe_path')
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return false
      throw error
    }
  }
  return true
}

async function readBoundedHandle(
  handle: FileHandle,
  entry: Stats,
  maxBytes: number,
): Promise<Buffer> {
  const before = await handle.stat()
  if (!before.isFile() || before.ino !== entry.ino || before.dev !== entry.dev)
    fail('capture_unsafe_path')
  if (before.size > maxBytes) fail('capture_file_too_large')
  // A growing file cannot turn this into an unbounded readFile allocation.
  const buffer = Buffer.alloc(before.size + 1)
  let count = 0
  while (count < buffer.length) {
    const read = await handle.read(buffer, count, buffer.length - count, count)
    if (read.bytesRead === 0) break
    count += read.bytesRead
  }
  const after = await handle.stat()
  if (count !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs)
    fail('capture_io_failed')
  return buffer.subarray(0, count)
}

async function safeRead(walletDir: string, path: string, maxBytes: number): Promise<Buffer | null> {
  if (!(await safeDirectories(walletDir, dirname(path)))) return null
  try {
    const entry = await lstat(path)
    if (!entry.isFile() || entry.isSymbolicLink()) fail('capture_unsafe_path')
    if (entry.size > maxBytes) fail('capture_file_too_large')
    // NONBLOCK prevents opening a raced FIFO from hanging the capture path.
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    try {
      return await readBoundedHandle(handle, entry, maxBytes)
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return null
    if (hasCode(error, 'ELOOP') || hasCode(error, 'ENOTDIR')) fail('capture_unsafe_path')
    throw error
  }
}

async function readPlanRecord(
  walletDir: string,
  eventId: string,
  maxBytes = MAX_PLAN_BYTES,
): Promise<PlanRecord | null> {
  checkEventId(eventId)
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) fail('capture_invalid_plan')
  const bytes = await safeRead(
    walletDir,
    planPath(walletDir, eventId),
    Math.min(maxBytes, MAX_PLAN_BYTES),
  )
  if (bytes === null) return null
  return parseCapturePlanRecord(bytes, eventId)
}

export async function readCapturePlan(
  walletDir: string,
  eventId: string,
  /** Optional stricter allocation bound for aggregate read-side inventories. */
  maxBytes = MAX_PLAN_BYTES,
): Promise<Result<CapturePlan | null>> {
  try {
    return { ok: true, value: (await readPlanRecord(walletDir, eventId, maxBytes))?.plan ?? null }
  } catch (error) {
    return { ok: false, error: knownError(error, 'capture_io_failed') }
  }
}

async function authorize(plan: CapturePlan, options: CaptureAuthorization): Promise<void> {
  try {
    if (!options || typeof options.authorize !== 'function') fail('capture_authorization_denied')
    await withCaptureImportRead(() => options.authorize(plan))
  } catch (error) {
    const denied = captureImportDenial(error)
    if (denied) fail(denied)
    fail('capture_authorization_denied')
  }
}

async function acceptExisting(
  walletDir: string,
  existing: PlanRecord,
  requestDigest: string,
  options: CaptureAuthorization,
): Promise<CapturePlan> {
  if (existing.plan.requestDigest !== requestDigest) fail('capture_identity_conflict')
  await authorize(existing.plan, options)
  if (await withCaptureImportRead(() => readMarker(walletDir, existing)))
    await withCaptureImportRead(() => verifyOutputs(walletDir, existing))
  else await capturePlanPrivacy(walletDir, existing.plan, options.privacy)
  return existing.plan
}

/**
 * First accepted plan wins. A same-request retry cannot change its parser output,
 * policy revision, intent, or first timestamp. Existing plans are authorized too.
 */
export async function prepareCapturePlan(
  walletDir: string,
  candidate: CapturePlan,
  options: CaptureAuthorization,
): Promise<Result<{ plan: CapturePlan; created: boolean }>> {
  try {
    if (!options || typeof options.authorize !== 'function') fail('capture_authorization_denied')
    return await withCaptureImportReservation(walletDir, candidate, async () => {
      await withCaptureImportRead(() =>
        safeDirectories(walletDir, resolveContainedCapturePath(walletDir, 'sources')),
      )
      return withCaptureActivity(walletDir, 'capture:prepare', () =>
        prepareWithinActivity(walletDir, candidate, options),
      )
    })
  } catch (error) {
    return { ok: false, error: knownError(error, 'capture_authorization_denied') }
  }
}
async function prepareWithinActivity(
  walletDir: string,
  candidate: CapturePlan,
  options: CaptureAuthorization,
): Promise<Result<{ plan: CapturePlan; created: boolean }>> {
  try {
    checkIdentity(candidate)
    let existing = await withCaptureImportRead(() => readPlanRecord(walletDir, candidate.eventId))
    if (existing)
      return {
        ok: true,
        value: {
          plan: await acceptExisting(walletDir, existing, candidate.requestDigest, options),
          created: false,
        },
      }
    const frozen = normalizePlan(candidate, true)
    const privacy = await capturePlanPrivacy(walletDir, frozen, options.privacy)
    await authorize(frozen, options)
    // Authorization may await; another publisher may already have won.
    existing = await withCaptureImportRead(() => readPlanRecord(walletDir, frozen.eventId))
    if (existing)
      return {
        ok: true,
        value: {
          plan: await acceptExisting(walletDir, existing, frozen.requestDigest, options),
          created: false,
        },
      }
    let created: boolean
    try {
      created = (await publishPlanFile(walletDir, frozen, privacy)).created
    } catch (error) {
      // The publisher compares complete bytes. Different parser/timestamp bytes
      // are still a valid replay when the winner's request digest is identical.
      if (!(error instanceof Error && error.message === 'capture_identity_conflict')) throw error
      existing = await withCaptureImportRead(() => readPlanRecord(walletDir, frozen.eventId))
      if (!existing) fail('capture_io_failed')
      return {
        ok: true,
        value: {
          plan: await acceptExisting(walletDir, existing, frozen.requestDigest, options),
          created: false,
        },
      }
    }
    existing = await withCaptureImportRead(() => readPlanRecord(walletDir, frozen.eventId))
    if (!existing) fail('capture_io_failed')
    return {
      ok: true,
      value: {
        plan: await acceptExisting(walletDir, existing, frozen.requestDigest, {
          ...options,
          privacy,
        }),
        created,
      },
    }
  } catch (error) {
    return { ok: false, error: knownError(error, 'capture_io_failed') }
  }
}

/** Only an authenticated denial BEFORE entering the publisher is known to
 * have had zero publication effects. All later failures stay inside the real
 * privacy permit: leave retained bytes in place and latch uncertainty. */
async function withLedgerPublication<T>(
  walletDir: string,
  privacy: CapturePrivacyContext,
  publish: (write: CaptureWrite) => Promise<T>,
): Promise<T> {
  let fence: Awaited<ReturnType<typeof bindCapturePublication>> | undefined
  const result = await withCapturePrivacyEffect(
    walletDir,
    privacy,
    async (reassert) => {
      const bound = fence
      if (!bound) fail('capture_authorization_denied')
      const check = async (created?: string) => {
        await bound.refresh(created)
        await reassert()
        await bound.confirm()
      }
      try {
        await check()
      } catch (error) {
        if (!captureImportDenial(error)) throw error
        return { entered: false as const, error }
      }
      const write: CaptureWrite = async (start, created) => {
        await check(created)
        return start()
      }
      return { entered: true as const, value: await publish(write) }
    },
    async () => {
      fence = await bindCapturePublication()
    },
  )
  if (!result.entered) throw result.error
  return result.value
}

async function publishPlanFile(
  walletDir: string,
  plan: CapturePlan,
  privacy: CapturePrivacyContext,
): Promise<{ created: boolean }> {
  let conflict = false
  await checkCaptureImportReservation()
  const result = await withLedgerPublication(walletDir, privacy, async (write) => {
    try {
      return await publishCapture(
        walletDir,
        planPath(walletDir, plan.eventId),
        JSON.stringify(plan) + '\n',
        false,
        write,
      )
    } catch (error) {
      // A verified EEXIST mismatch is a losing proposal, not uncertain publication.
      if (error instanceof Error && error.message === 'capture_identity_conflict') {
        conflict = true
        return { created: false }
      }
      throw error
    }
  })
  if (conflict) throw new Error('capture_identity_conflict')
  return result
}

async function readMarker(walletDir: string, saved: PlanRecord): Promise<boolean> {
  const bytes = await safeRead(
    walletDir,
    markerPath(walletDir, saved.plan.eventId),
    MAX_MARKER_BYTES,
  )
  if (bytes === null) return false
  return validateCaptureMarkerBytes(bytes, saved)
}

async function verifyOutput(
  walletDir: string,
  output: CaptureOutput,
  allowMissing: boolean,
): Promise<boolean> {
  const bytes = await safeRead(
    walletDir,
    resolveContainedCapturePath(walletDir, output.path),
    MAX_CAPTURE_OUTPUT_BYTES,
  )
  return validateCaptureOutputBytes(bytes, output, allowMissing)
}

async function verifyOutputs(
  walletDir: string,
  saved: PlanRecord,
  allowMissing = false,
): Promise<void> {
  for (const output of saved.plan.outputs) await verifyOutput(walletDir, output, allowMissing)
}

function receipt(saved: PlanRecord, duplicate: boolean): CaptureReceipt {
  return Object.freeze({
    eventId: saved.plan.eventId,
    planHash: saved.hash,
    plan: saved.plan,
    duplicate,
    durable: true,
  })
}

/** No marker means pending, never durable. Corruption is never downgraded to null. */
export async function readCommittedCapture(
  walletDir: string,
  eventId: string,
): Promise<Result<CaptureReceipt | null>> {
  try {
    const saved = await readPlanRecord(walletDir, eventId)
    if (!saved) {
      if ((await safeRead(walletDir, markerPath(walletDir, eventId), MAX_MARKER_BYTES)) !== null)
        fail('capture_orphan_marker')
      return { ok: true, value: null }
    }
    if (!(await readMarker(walletDir, saved))) {
      // Missing outputs are expected at a crash cut; conflicting present bytes are not.
      await verifyOutputs(walletDir, saved, true)
      return { ok: true, value: null }
    }
    await verifyOutputs(walletDir, saved)
    return { ok: true, value: receipt(saved, true) }
  } catch (error) {
    return { ok: false, error: knownError(error, 'capture_io_failed') }
  }
}

async function commitOutput(
  walletDir: string,
  output: CaptureOutput,
  write: CaptureWrite,
): Promise<void> {
  // Bound/check an existing target before entering the shared publisher. Replay
  // still runs its directory fsync: a prior process may have died just after link.
  await verifyOutput(walletDir, output, true)
  try {
    await publishCapture(
      walletDir,
      resolveContainedCapturePath(walletDir, output.path),
      output.content,
      false,
      write,
    )
  } catch (error) {
    if (error instanceof Error && error.message === 'capture_identity_conflict')
      fail('capture_output_mismatch')
    throw error
  }
  await verifyOutput(walletDir, output, false)
}

async function publishMarker(
  walletDir: string,
  saved: PlanRecord,
  write: CaptureWrite,
): Promise<boolean> {
  if (await readMarker(walletDir, saved)) return false
  try {
    return (
      await publishCapture(
        walletDir,
        markerPath(walletDir, saved.plan.eventId),
        `${JSON.stringify(markerFor(saved))}\n`,
        false,
        write,
      )
    ).created
  } catch (error) {
    if (error instanceof Error && error.message === 'capture_identity_conflict')
      fail('capture_marker_corrupt')
    throw error
  }
}

async function afterOutput(options: CaptureCommitOptions, index: number): Promise<void> {
  try {
    await options.afterOutput?.(index)
  } catch {
    fail('capture_interrupted')
  }
}

/** Resume only a saved plan, under mandatory current authorization. */
export async function commitCapturePlan(
  walletDir: string,
  plan: CapturePlan,
  options: CaptureCommitOptions,
): Promise<Result<CaptureReceipt>> {
  try {
    return await withCaptureImportReservation(walletDir, plan, () =>
      withCaptureActivity(walletDir, 'capture:commit', () =>
        commitWithinActivity(walletDir, plan, options),
      ),
    )
  } catch (error) {
    return { ok: false, error: knownError(error, 'capture_authorization_denied') }
  }
}
async function commitWithinActivity(
  walletDir: string,
  plan: CapturePlan,
  options: CaptureCommitOptions,
): Promise<Result<CaptureReceipt>> {
  try {
    checkIdentity(plan)
    const saved = await withCaptureImportRead(() => readPlanRecord(walletDir, plan.eventId))
    if (!saved) fail('capture_plan_missing')
    if (saved.plan.requestDigest !== plan.requestDigest) fail('capture_identity_conflict')
    await authorize(saved.plan, options)
    if (await withCaptureImportRead(() => readMarker(walletDir, saved))) {
      await withCaptureImportRead(() => verifyOutputs(walletDir, saved))
      return { ok: true, value: receipt(saved, true) }
    }
    const privacy = await capturePlanPrivacy(walletDir, saved.plan, options.privacy)
    for (let index = 0; index < saved.plan.outputs.length; index++) {
      await authorize(saved.plan, options)
      await withCaptureImportRead(() => verifyOutput(walletDir, saved.plan.outputs[index], true))
      await checkCaptureImportReservation()
      await withLedgerPublication(walletDir, privacy, (write) =>
        commitOutput(walletDir, saved.plan.outputs[index], write),
      )
      await afterOutput(options, index)
    }
    await authorize(saved.plan, options)
    const current = await withCaptureImportRead(() => readPlanRecord(walletDir, saved.plan.eventId))
    if (!current || current.hash !== saved.hash) fail('capture_plan_corrupt')
    await withCaptureImportRead(() => verifyOutputs(walletDir, saved))
    await checkCaptureImportReservation()
    const created = await withLedgerPublication(walletDir, privacy, (write) =>
      publishMarker(walletDir, saved, write),
    )
    if (!(await withCaptureImportRead(() => readMarker(walletDir, saved))))
      fail('capture_marker_corrupt')
    await withCaptureImportRead(() => verifyOutputs(walletDir, saved))
    return { ok: true, value: receipt(saved, !created) }
  } catch (error) {
    return { ok: false, error: knownError(error, 'capture_io_failed') }
  }
}

async function openLedgerDirectory(walletDir: string, name: string): Promise<Dir | null> {
  const path = resolveContainedCapturePath(walletDir, 'sources', name)
  if (!(await safeDirectories(walletDir, path))) return null
  return opendir(path, { bufferSize: 1 })
}

async function planEntry(walletDir: string, eventId: string): Promise<CaptureLedgerEntry> {
  try {
    const saved = await readPlanRecord(walletDir, eventId)
    if (!saved) fail('capture_plan_missing')
    const committed = await readMarker(walletDir, saved)
    await verifyOutputs(walletDir, saved, !committed)
    return committed
      ? { status: 'committed', eventId, plan: saved.plan, receipt: receipt(saved, true) }
      : { status: 'pending', eventId, plan: saved.plan, reason: 'capture_pending' }
  } catch (error) {
    return { status: 'corrupt', eventId, reason: knownError(error, 'capture_io_failed').code }
  }
}

async function markerEntry(walletDir: string, eventId: string): Promise<CaptureLedgerEntry | null> {
  // Plans were already examined in phase 0; do not keep a growing seen-ID set
  // or read/retain every plan twice. An orphan always blocks a complete snapshot.
  const orphan: CaptureLedgerEntry = { status: 'corrupt', eventId, reason: 'capture_orphan_marker' }
  const path = planPath(walletDir, eventId)
  if (!(await safeDirectories(walletDir, dirname(path)))) return orphan
  try {
    await lstat(path)
    return null
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return orphan
    throw error
  }
}

async function scanEntry(
  walletDir: string,
  phase: number,
  name: string,
): Promise<CaptureLedgerEntry | null> {
  const eventId = name.endsWith('.json') ? name.slice(0, -5) : ''
  if (!EVENT_ID.test(eventId)) {
    return {
      status: 'corrupt',
      eventId: `invalid_${digest(`${phase}/${name}`)}`,
      reason: phase === 0 ? 'capture_unexpected_plan_entry' : 'capture_unexpected_marker_entry',
    }
  }
  return phase === 0 ? planEntry(walletDir, eventId) : markerEntry(walletDir, eventId)
}

async function closeDirectories(directories: Array<Dir | null>): Promise<void> {
  let failed = false
  for (let index = 0; index < directories.length; index++) {
    const directory = directories[index]
    directories[index] = null
    try {
      await directory?.close()
    } catch (error) {
      if (!hasCode(error, 'ERR_DIR_CLOSED')) failed = true
    }
  }
  if (failed) fail('capture_io_failed')
}

/**
 * Live opendir cursor; no full-directory readdir/sort or growing seen-ID set.
 * A snapshot is complete ONLY after done, no pending/corrupt entries across ALL
 * pages, and caller-enforced runtime quiescence. Closing early is not completion.
 * Unexpected names (including publisher crash temps) get an opaque invalid_<hash>
 * eventId, so filenames cannot inject retained content into a diagnostic.
 */
export async function openCaptureLedgerScan(walletDir: string): Promise<CaptureLedgerScanner> {
  const directories: Array<Dir | null> = []
  try {
    directories.push(await openLedgerDirectory(walletDir, 'capture-plans'))
    directories.push(await openLedgerDirectory(walletDir, 'captures'))
  } catch (error) {
    await closeDirectories(directories).catch(() => undefined)
    throw knownError(error, 'capture_io_failed')
  }
  let phase = 0
  let closed = false
  let complete = false
  let inFlight: Promise<CaptureLedgerPage> | undefined

  async function nextEntry(): Promise<{ name: string; phase: number } | null> {
    while (phase < directories.length) {
      const directory = directories[phase]
      if (!directory) {
        phase++
        continue
      }
      const entry = await directory.read()
      if (entry) return { name: entry.name, phase }
      await directory.close()
      directories[phase] = null
      phase++
    }
    return null
  }

  async function page(limit: number): Promise<CaptureLedgerPage> {
    const entries: CaptureLedgerEntry[] = []
    let scanned = 0
    let retainedBytes = 0
    try {
      // Besides entry-count bounds, stop at 8 MiB of retained output content.
      // One event is <=4 MiB, so even a 128-entry page retains <12 MiB of content.
      while (scanned < limit && retainedBytes < 2 * MAX_CAPTURE_OUTPUT_BYTES) {
        const next = await nextEntry()
        if (!next) {
          complete = true
          break
        }
        scanned++
        const entry = await scanEntry(walletDir, next.phase, next.name)
        if (!entry) continue
        entries.push(entry)
        if (entry.status !== 'corrupt') {
          retainedBytes += entry.plan.outputs.reduce((sum, output) => sum + output.bytes, 0)
        }
      }
      return { entries, scanned, done: complete }
    } catch (error) {
      // Failed iteration is not a complete inventory. Release every live cursor.
      closed = true
      await closeDirectories(directories).catch(() => undefined)
      throw knownError(error, 'capture_io_failed')
    }
  }

  return {
    async nextPage(limit: number): Promise<CaptureLedgerPage> {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_CAPTURE_SCAN_PAGE)
        throw failure('capture_scan_invalid_limit')
      if (closed) throw failure('capture_scan_closed')
      if (inFlight) throw failure('capture_scan_busy')
      if (complete) return { entries: [], done: true, scanned: 0 }
      inFlight = page(limit)
      try {
        return await inFlight
      } finally {
        inFlight = undefined
      }
    },
    async close(): Promise<void> {
      if (closed) return
      closed = true
      if (inFlight) await inFlight.catch(() => undefined)
      await closeDirectories(directories)
    },
  }
}
