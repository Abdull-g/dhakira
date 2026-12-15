// Read-only inspection I/O. Metadata paths are NOT capabilities. Every open is
// independently authorized and bounded. No content readFile, stores, models or
// repair. Existing delegated owner-assertion I/O is NOT covered by these budgets.
import { constants, type Stats } from 'node:fs'
import { type FileHandle, lstat, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { classifyWalletInventoryPath, type WalletArtifact } from './wallet-inventory-paths.js'
import {
  openWalletInspectionFile,
  usesTrackedOfflineIO,
  type WalletRuntime,
} from './wallet-runtime.js'

export interface PreflightReadLimits {
  maxRecords: number
  maxFileBytes: number
  maxTotalBytes: number
  maxWork: number
}
export type PreflightReadCode =
  | 'activity-unavailable'
  | 'content-path-denied'
  | 'content-changed'
  | 'content-unavailable'
  | 'content-missing'
  | 'content-encoding-invalid'
  | 'record-limit'
  | 'file-byte-limit'
  | 'total-byte-limit'
  | 'work-limit'
  | 'file-close-unconfirmed'
export class PreflightReadError extends Error {
  constructor(readonly code: PreflightReadCode) {
    super(code)
  }
}
const allowed = new Set<WalletArtifact>([
  'capture-plan',
  'capture-marker',
  'turn',
  'archive',
  'fact',
  'lifecycle-state',
  'lifecycle-operation',
  'extraction-journal',
  'lineage-fence',
])
function same(a: Stats, b: Stats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.size === b.size &&
    a.nlink === b.nlink &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  )
}
function absent(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
}
interface Observation {
  path: string
  info: Stats
}
interface InspectionResources {
  handles: Set<FileHandle>
  uncertain: boolean
}
const retainedHandles = new WeakMap<WalletRuntime, InspectionResources>()

/** Negative historical observation only: no I/O, registration, recovery or
 * closure/maintenance authority. Used even when an inspection returns early. */
export function hasPreflightContentCloseUncertainty(runtime: WalletRuntime): boolean {
  return retainedHandles.get(runtime)?.uncertain === true
}

/** Finite records, bytes (including EOF probes), and filesystem/relationship work.
 * Counters exclude delegated owner assertion I/O and unconditional handle close.
 * Close is always attempted, at most once per opened descriptor in each read.
 * No wall-clock guarantee for a kernel I/O call. Portable Node has no openat:
 * detected changes fail closed, but hostile ABA/ancestor swaps are not a snapshot.
 * A failed close retains the actual handle under the owner's resource closer. */
export class PreflightReader {
  readonly counts = { contentReads: 0, reservedBytes: 0, readBytes: 0, work: 0 }
  private readonly shared: InspectionResources
  private readonly handles: Set<FileHandle>
  get closeUnconfirmed(): boolean {
    return this.shared.uncertain
  }
  constructor(
    private readonly runtime: WalletRuntime,
    readonly limits: PreflightReadLimits,
  ) {
    runtime.assertCurrentActivity()
    const existing = retainedHandles.get(runtime)
    if (existing) {
      this.shared = existing
      this.handles = existing.handles
      return
    }
    const shared: InspectionResources = { handles: new Set(), uncertain: false }
    this.shared = shared
    this.handles = shared.handles
    if (!usesTrackedOfflineIO(runtime))
      runtime.registerResource('wallet-preflight-files', async () => {
        for (const handle of shared.handles) {
          try {
            await handle.close()
            shared.handles.delete(handle)
          } catch {
            /* retain the handle and the ownership blocker */
          }
        }
        return shared.handles.size === 0 ? 'closed' : 'process-exit-required'
      })
    retainedHandles.set(runtime, shared)
  }
  step(): void {
    if (this.closeUnconfirmed) throw new PreflightReadError('file-close-unconfirmed')
    if (this.counts.work >= this.limits.maxWork) throw new PreflightReadError('work-limit')
    this.counts.work++
    try {
      this.runtime.assertCurrentActivity()
    } catch {
      throw new PreflightReadError('activity-unavailable')
    }
  }
  private async live(): Promise<void> {
    this.step()
    try {
      await this.runtime.assertOwned()
      this.runtime.assertCurrentActivity()
    } catch {
      throw new PreflightReadError('activity-unavailable')
    }
  }
  private async metadata(path: string): Promise<Stats> {
    this.step()
    return lstat(path)
  }
  private async unchanged(observations: Observation[]): Promise<void> {
    for (const observation of observations) {
      const now = await this.metadata(observation.path)
      if (!same(observation.info, now)) throw new PreflightReadError('content-changed')
    }
  }
  async read(path: string, cap = this.limits.maxFileBytes): Promise<Buffer | null> {
    // Includes control/invalid/credential exclusions BEFORE even candidate lstat.
    const role = classifyWalletInventoryPath(path)
    if (role.expected !== 'file' || !allowed.has(role.artifact) || Buffer.byteLength(path) > 1024)
      throw new PreflightReadError('content-path-denied')
    const parts = path.split('/')
    if (parts.length > 12) throw new PreflightReadError('content-path-denied')
    if (this.counts.contentReads >= this.limits.maxRecords)
      throw new PreflightReadError('record-limit')
    this.counts.contentReads++ // failed/missing attempts consume a record too
    let handle: FileHandle | undefined
    let observedTarget = false
    let value: Buffer | null = null
    let failure: PreflightReadError | undefined
    try {
      await this.live()
      const observations: Observation[] = []
      let current = this.runtime.walletDir
      for (let i = -1; i < parts.length; i++) {
        if (i >= 0) current = join(current, parts[i])
        const info = await this.metadata(current)
        const last = i === parts.length - 1
        if (
          info.isSymbolicLink() ||
          (last ? !info.isFile() || info.nlink !== 1 : !info.isDirectory())
        )
          throw new PreflightReadError('content-path-denied')
        this.step()
        if ((await realpath(current)) !== current)
          throw new PreflightReadError('content-path-denied')
        observations.push({ path: current, info })
      }
      observedTarget = true
      const info = observations[observations.length - 1].info
      if (!Number.isSafeInteger(info.size) || info.size < 0)
        throw new PreflightReadError('content-unavailable')
      if (info.size > Math.min(cap, this.limits.maxFileBytes))
        throw new PreflightReadError('file-byte-limit')
      const allocation = info.size + 1 // detect growth without unbounded readFile
      if (this.counts.reservedBytes + allocation > this.limits.maxTotalBytes)
        throw new PreflightReadError('total-byte-limit')
      this.counts.reservedBytes += allocation
      await this.live()
      await this.unchanged(observations)
      this.step()
      handle = await openWalletInspectionFile(
        current,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      )
      this.handles.add(handle)
      this.step()
      if (!same(info, await handle.stat())) throw new PreflightReadError('content-changed')
      await this.unchanged(observations)
      const bytes = Buffer.alloc(allocation)
      let count = 0
      while (count < bytes.length) {
        this.step()
        const result = await handle.read(bytes, count, bytes.length - count, count)
        this.counts.readBytes += result.bytesRead
        if (!result.bytesRead) break
        count += result.bytesRead
      }
      this.step()
      if (count !== info.size || !same(info, await handle.stat()))
        throw new PreflightReadError('content-changed')
      await this.unchanged(observations)
      await this.live()
      value = bytes.subarray(0, count)
    } catch (error) {
      if (error instanceof PreflightReadError) failure = error
      else if (!absent(error) || handle || observedTarget)
        failure = new PreflightReadError('content-unavailable')
    } finally {
      if (handle) {
        try {
          await handle.close()
          this.handles.delete(handle)
        } catch {
          this.shared.uncertain = true
          // Deliberately retained in handles; runtime.close must confirm closure.
          failure = new PreflightReadError('file-close-unconfirmed')
        }
      }
    }
    if (failure) throw failure
    return value
  }
  async text(path: string, cap?: number): Promise<string | null> {
    const bytes = await this.read(path, cap)
    if (bytes === null) return null
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    } catch {
      throw new PreflightReadError('content-encoding-invalid')
    }
  }
}
