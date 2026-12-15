// Engine-owned reverse association, NOT a completion receipt. A known declared
// output cannot become legacy by removing/replacing its in-file ledger identity.
import { lstat, opendir } from 'node:fs/promises'
import { join } from 'node:path'
import { readCapturePlan } from './commit.js'

export const CAPTURE_ASSOCIATION_LIMITS = Object.freeze({
  entries: 1024,
  members: 4096,
  planBytes: 32 * 1024 * 1024,
})
type Limits = { -readonly [Key in keyof typeof CAPTURE_ASSOCIATION_LIMITS]: number }
const EVENT_FILE = /^event_(?:[a-f0-9]{32}|[a-f0-9]{64})[.]json$/
export interface CaptureAssociations {
  readonly ids: ReadonlySet<string>
  readonly paths: ReadonlySet<string>
  complete: boolean
  limited: boolean
  scannedEntries: number
  members: number
  /** Directory identity/change token, not a cryptographic or whole-wallet revision. */
  revision: string | null
  /** Reserved BEFORE reading, including invalid plans. Never exceeds the cap. */
  planBytes: number
}
interface Context {
  walletDir: string
  limits: Limits
  result: CaptureAssociations
  ids: Set<string>
  paths: Set<string>
  plans: Set<string>
}
function omit(context: Context, limited = false): void {
  context.result.complete = false
  context.result.limited ||= limited
}
function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}
async function directory(root: string, name: string): Promise<string> {
  let path = root
  for (const part of ['', 'sources', name]) {
    path = join(path, part)
    const info = await lstat(path)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('unsafe_capture_inventory')
  }
  return path
}
async function planWitness(context: Context, eventId: string): Promise<void> {
  try {
    const path = join(context.walletDir, 'sources', 'capture-plans', eventId + '.json')
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink()) return omit(context)
    if (info.size > context.limits.planBytes - context.result.planBytes) return omit(context, true)
    // Charge even malformed evidence. The low-level reader's stricter bound
    // prevents a concurrent growing/replaced file from overrunning this reserve.
    context.result.planBytes += info.size
    const saved = await readCapturePlan(context.walletDir, eventId, info.size)
    if (!saved.ok || !saved.value) return omit(context)
    context.plans.add(eventId)
    for (const output of saved.value.outputs) {
      // Count declared members, not unique IDs (duplicates do not evade the cap).
      if (context.result.members >= context.limits.members) return omit(context, true)
      context.result.members++
      context.ids.add(output.id)
      context.paths.add(output.path)
    }
  } catch {
    omit(context)
  }
}
async function scan(context: Context, name: 'capture-plans' | 'captures'): Promise<void> {
  let path: string
  try {
    path = await directory(context.walletDir, name)
  } catch (error) {
    if (!missing(error)) omit(context)
    return
  }
  try {
    const entries = await opendir(path, { bufferSize: 1 })
    for await (const entry of entries) {
      if (context.result.scannedEntries >= context.limits.entries) return omit(context, true)
      context.result.scannedEntries++
      if (!entry.isFile() || !EVENT_FILE.test(entry.name)) {
        omit(context)
        continue
      }
      const eventId = entry.name.slice(0, -5)
      if (name === 'capture-plans') await planWitness(context, eventId)
      // An orphan/unvalidated plan leaves association unknown. Do not decode a
      // marker or corrupt plan into invented output provenance.
      else if (!context.plans.has(eventId)) omit(context)
    }
  } catch {
    // Once observed, a directory disappearing/read failure is not pre-ledger absence.
    omit(context)
  }
}

/** Detect cooperative publication/removal while a request-local negative scan is reused. */
export async function captureAssociationRevision(walletDir: string): Promise<string | null> {
  const stamps: Array<string | number> = []
  for (const path of ['', 'sources', 'sources/capture-plans', 'sources/captures']) {
    try {
      const info = await lstat(join(walletDir, path))
      if (!info.isDirectory() || info.isSymbolicLink()) return null
      // The wallet root changes for unrelated short writer locks. Keep its
      // identity/safety check; only association directories track membership churn.
      if (path === '') stamps.push(info.dev, info.ino)
      else stamps.push(info.dev, info.ino, info.mtimeMs, info.ctimeMs)
    } catch (error) {
      if (path === '' || !missing(error)) return null
      stamps.push('absent')
    }
  }
  return JSON.stringify(stamps)
}

/**
 * Complete negative inventory permits explicit legacy compatibility, not proof
 * that a source was ever committed. Missing directories are pre-ledger-compatible;
 * unreadable/unsafe/invalid/limited inventories are unknown. Files stay untouched.
 * One cooperating-filesystem snapshot, not a hostile ancestor-swap sandbox.
 * Optional smaller limits support bounded consumers/tests; never raise defaults.
 */
export async function inspectCaptureAssociations(
  walletDir: string,
  limits: Partial<Limits> = {},
): Promise<CaptureAssociations> {
  const bounded: Limits = { ...CAPTURE_ASSOCIATION_LIMITS }
  for (const key of ['entries', 'members', 'planBytes'] as const) {
    const value = limits[key] ?? bounded[key]
    if (!Number.isSafeInteger(value) || value < 0 || value > bounded[key])
      throw new Error('invalid_capture_association_limit')
    bounded[key] = value
  }
  const ids = new Set<string>(),
    paths = new Set<string>()
  const result: CaptureAssociations = {
    ids,
    paths,
    complete: true,
    limited: false,
    scannedEntries: 0,
    members: 0,
    planBytes: 0,
    revision: await captureAssociationRevision(walletDir),
  }
  const context: Context = { walletDir, limits: bounded, result, ids, paths, plans: new Set() }
  await scan(context, 'capture-plans')
  await scan(context, 'captures')
  if (result.revision === null || result.revision !== (await captureAssociationRevision(walletDir)))
    omit(context)
  return result
}
