// ENGINE metadata inventory prerequisite, not an export/erase preflight approval.
// No regular-file descriptor/content I/O, stores, models, mutation, parsing or logs.
// Existing runtime assertions may read their own separate nonce guard; the scanner
// never reads it or opens the private SQLite lease inode. Reserved roots are opaque.
import type { Dir, Stats } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { classifyWalletInventoryPath, type WalletArtifact } from './wallet-inventory-paths.js'
import {
  assertWalletRuntimeActivity,
  currentWalletRuntime,
  openWalletDirectory,
  type WalletRuntime,
} from './wallet-runtime.js'

export interface WalletInventoryLimits {
  maxEntries: number
  maxResults: number
  maxDepth: number
  maxPathBytes: number
  maxTotalPathBytes: number
}
export const WALLET_INVENTORY_LIMITS: Readonly<WalletInventoryLimits> = Object.freeze({
  maxEntries: 4096,
  maxResults: 4096,
  maxDepth: 12,
  maxPathBytes: 1024,
  maxTotalPathBytes: 256 * 1024,
})
const ceilings: Readonly<WalletInventoryLimits> = Object.freeze({
  maxEntries: 32768,
  maxResults: 32768,
  maxDepth: 32,
  maxPathBytes: 4096,
  maxTotalPathBytes: 1024 * 1024,
})
export type WalletInventoryIssue =
  | 'activity-unavailable'
  | 'invalid-limits'
  | 'unsupported-root'
  | 'unsupported-path'
  | 'unknown-artifact'
  | 'symlink'
  | 'special-file'
  | 'multiple-links'
  | 'unexpected-kind'
  | 'entry-limit'
  | 'result-limit'
  | 'depth-limit'
  | 'path-limit'
  | 'total-path-limit'
  | 'metadata-changed'
  | 'metadata-unavailable'
  | 'permission-denied'
  | 'directory-close-unconfirmed'

export interface WalletInventoryEntry {
  /** Relative POSIX spelling, not a reusable authorization/path capability. */
  path: string
  artifact: WalletArtifact
  kind: 'file' | 'directory' | 'symlink' | 'special' | 'uninspected'
  disposition: 'metadata-only' | 'excluded-control' | 'unsupported' | 'unavailable'
  sizeBytes?: number
  links?: number
}
export const WALLET_INVENTORY_MISSING_VALIDATORS = Object.freeze([
  'capture-plan-marker-output-integrity-and-pending-replay',
  'fact-and-source-schema-identity-and-lineage',
  'lifecycle-policy-operation-and-extraction-journal-consistency',
  'staging-provenance-and-sensitive-unknown-artifacts',
  'derived-document-and-sqlite-cache-dependencies',
  'suppression-erasure-and-historical-restore-policy',
  'legacy-writer-enrollment-and-registered-resource-closure',
  'quiescent-coherent-content-snapshot',
] as const)
export interface WalletInventory {
  kind: 'wallet-metadata-inventory'
  maintenanceReady: false
  contentValidation: 'not-performed'
  coherence: 'not-established'
  quiescence: 'not-established'
  /** Complete means bounded metadata traversal only, excluding reserved controls.
   * Unknown/unsupported paths, any fault or reached bound prevent complete. */
  status: 'complete' | 'partial' | 'limited' | 'unsupported' | 'unavailable'
  enumeration: 'complete' | 'partial' | 'not-started'
  issues: WalletInventoryIssue[]
  entries: WalletInventoryEntry[]
  counts: {
    /** Directory-entry sightings, including duplicates/unsupported/excluded names;
     * not a unique-path count or current-wallet total. */
    observedEntries: number
    reportedEntries: number
    scannedDirectories: number
    /** Recognized single-link regular files observed, not verified contents or a total wallet count. */
    regularFiles: number
    excludedControls: number
    unsupportedEntries: number
    unknownArtifacts: number
    reportedPathBytes: number
  }
  limits: Readonly<WalletInventoryLimits>
  missingValidators: typeof WALLET_INVENTORY_MISSING_VALIDATORS
}
// Ordinary observation still grants no closure authority. Keep failed native
// cursors reachable as well; strict offline cursors are additionally retained by
// the private attempt and their close promise is never retried.
const uncertainDirectories = new Set<Dir>()

interface Observation {
  path: string
  info: Stats
  entry?: WalletInventoryEntry
  parents?: Observation[]
}
const unsupportedIssues = new Set<WalletInventoryIssue>([
  'invalid-limits',
  'unsupported-root',
  'unsupported-path',
  'unknown-artifact',
  'symlink',
  'special-file',
  'multiple-links',
  'unexpected-kind',
])
const limitIssues = new Set<WalletInventoryIssue>([
  'entry-limit',
  'result-limit',
  'depth-limit',
  'path-limit',
  'total-path-limit',
])
function limitsFor(options: Partial<WalletInventoryLimits>): WalletInventoryLimits | null {
  const limits = { ...WALLET_INVENTORY_LIMITS }
  for (const key of Object.keys(options)) {
    if (!Object.hasOwn(limits, key)) return null
    const name = key as keyof WalletInventoryLimits
    const value = options[name]
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < 1 ||
      value > ceilings[name]
    )
      return null
    limits[name] = value
  }
  return limits
}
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
function metadataIssue(error: unknown): WalletInventoryIssue {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return 'metadata-changed'
  if (code === 'EACCES' || code === 'EPERM') return 'permission-denied'
  return 'metadata-unavailable'
}

/** Must be awaited inside an existing, real WalletRuntime.run activity for this
 * canonical wallet. This function cannot acquire ownership or mint authority.
 * Directory streaming has finite entries/results/depth/path storage, not an I/O
 * wall-clock guarantee. At most maxEntries observations + one root are retained.
 * Returned JSON is bounded by 6*maxTotalPathBytes + 512*maxResults + 8192 bytes.
 * No filesystem snapshot/openat primitive exists here: detected changes fail the
 * scan, but hostile ABA/ancestor swaps and edits after recheck remain unproved. */
export async function inventoryWalletMetadata(
  walletDir: string,
  options: Partial<WalletInventoryLimits> = {},
): Promise<WalletInventory> {
  const issues = new Set<WalletInventoryIssue>()
  let limits: WalletInventoryLimits | null
  try {
    limits = limitsFor(options)
  } catch {
    limits = null
  }
  const result: WalletInventory = {
    kind: 'wallet-metadata-inventory',
    maintenanceReady: false,
    contentValidation: 'not-performed',
    coherence: 'not-established',
    quiescence: 'not-established',
    status: 'unavailable',
    enumeration: 'not-started',
    issues: [],
    entries: [],
    counts: {
      observedEntries: 0,
      reportedEntries: 0,
      scannedDirectories: 0,
      regularFiles: 0,
      excludedControls: 0,
      unsupportedEntries: 0,
      unknownArtifacts: 0,
      reportedPathBytes: 0,
    },
    limits: Object.freeze(limits ?? { ...WALLET_INVENTORY_LIMITS }),
    missingValidators: WALLET_INVENTORY_MISSING_VALIDATORS,
  }
  let started = false
  let stopped = false
  const finish = (): WalletInventory => {
    result.issues = [...issues].sort()
    result.counts.reportedEntries = result.entries.length
    result.status = issues.has('activity-unavailable')
      ? 'unavailable'
      : [...issues].some((issue) => unsupportedIssues.has(issue))
        ? 'unsupported'
        : [...issues].some((issue) => limitIssues.has(issue))
          ? 'limited'
          : issues.size
            ? 'partial'
            : 'complete'
    result.enumeration = !started ? 'not-started' : issues.size ? 'partial' : 'complete'
    return result
  }
  if (!limits) {
    issues.add('invalid-limits')
    return finish()
  }
  let runtime: WalletRuntime
  try {
    // No caller-supplied runtime, fake booleans, implicit factory or store opener.
    const current = currentWalletRuntime()
    if (!current) throw new Error('unavailable')
    runtime = current
    if (
      typeof walletDir !== 'string' ||
      !walletDir ||
      Buffer.byteLength(walletDir) > 4096 ||
      walletDir.includes('\0')
    ) {
      issues.add('unsupported-root')
      return finish()
    }
    await assertWalletRuntimeActivity(walletDir)
  } catch {
    issues.add('activity-unavailable')
    return finish()
  }
  const root = runtime.walletDir
  const observations: Observation[] = []
  const seen = new Set<string>()
  const ancestors: Observation[] = []
  const live = (): boolean => {
    try {
      runtime.assertCurrentActivity()
      return true
    } catch {
      issues.add('activity-unavailable')
      stopped = true
      return false
    }
  }
  const inspect = async (path: string): Promise<Stats | null> => {
    if (!live()) return null
    try {
      return await lstat(join(root, path))
    } catch (error) {
      issues.add(metadataIssue(error))
      return null
    }
  }
  const unchanged = async (observation: Observation): Promise<boolean> => {
    const now = await inspect(observation.path)
    if (!now || !same(observation.info, now)) {
      if (now) issues.add('metadata-changed')
      if (observation.entry) observation.entry.disposition = 'unavailable'
      return false
    }
    return true
  }
  const ancestorsUnchanged = async (): Promise<boolean> => {
    for (const ancestor of ancestors) if (!(await unchanged(ancestor))) return false
    return true
  }
  const room = (): boolean => {
    if (result.counts.observedEntries >= result.limits.maxEntries) {
      issues.add('entry-limit')
      stopped = true
    }
    if (result.entries.length >= result.limits.maxResults) {
      issues.add('result-limit')
      stopped = true
    }
    return !stopped && live()
  }
  const walk = async (directory: Observation, depth: number): Promise<void> => {
    if (!live() || !(await ancestorsUnchanged()) || !(await unchanged(directory))) return
    let handle: Dir | undefined
    ancestors.push(directory)
    try {
      if ((await realpath(join(root, directory.path))) !== join(root, directory.path)) {
        issues.add('metadata-changed')
        return
      }
      // Classifier already accepted this directory, and lstat rejected links.
      // opendir is directory enumeration, never fs.open on a candidate file.
      handle = await openWalletDirectory(join(root, directory.path))
      if (!(await ancestorsUnchanged())) return
      result.counts.scannedDirectories++
      while (room()) {
        const dirent = await handle.read()
        if (!dirent) break
        result.counts.observedEntries++
        const path = directory.path ? directory.path + '/' + dirent.name : dirent.name
        const bytes = Buffer.byteLength(path)
        if (bytes > result.limits.maxPathBytes) {
          issues.add('path-limit')
          continue
        }
        if (result.counts.reportedPathBytes + bytes > result.limits.maxTotalPathBytes) {
          issues.add('total-path-limit')
          stopped = true
          break
        }
        if (seen.has(path)) {
          issues.add('metadata-changed')
          stopped = true
          break
        }
        seen.add(path)
        const role = classifyWalletInventoryPath(path) // BEFORE lstat or any descent.
        const entry: WalletInventoryEntry = {
          path,
          artifact: role.artifact,
          kind: 'uninspected',
          disposition: 'metadata-only',
        }
        result.entries.push(entry)
        result.counts.reportedPathBytes += bytes
        if (role.expected === 'excluded') {
          entry.disposition = 'excluded-control'
          result.counts.excludedControls++
          continue
        }
        if (role.artifact === 'unsupported-path') {
          entry.disposition = 'unsupported'
          result.counts.unsupportedEntries++
          issues.add('unsupported-path')
          continue
        }
        if (!(await ancestorsUnchanged())) {
          entry.disposition = 'unavailable'
          return
        }
        const info = await inspect(path)
        if (!info) {
          entry.disposition = 'unavailable'
          continue
        }
        entry.kind = info.isSymbolicLink()
          ? 'symlink'
          : info.isDirectory()
            ? 'directory'
            : info.isFile()
              ? 'file'
              : 'special'
        const observation: Observation = { path, info, entry, parents: [...ancestors] }
        observations.push(observation)
        let rejected: WalletInventoryIssue | undefined
        if (info.isSymbolicLink()) rejected = 'symlink'
        else if (!info.isDirectory() && !info.isFile()) rejected = 'special-file'
        else if (info.isFile() && info.nlink !== 1) rejected = 'multiple-links'
        else if (role.expected !== 'unsupported' && role.expected !== entry.kind)
          rejected = 'unexpected-kind'
        if (role.expected === 'unsupported') {
          issues.add('unknown-artifact')
          result.counts.unknownArtifacts++
          rejected ??= 'unknown-artifact'
        }
        if (rejected) {
          entry.disposition = 'unsupported'
          result.counts.unsupportedEntries++
          issues.add(rejected)
          continue // unknown directories are opaque, not scanned.
        }
        if (info.isFile()) {
          if (
            !Number.isSafeInteger(info.size) ||
            info.size < 0 ||
            !Number.isSafeInteger(info.nlink)
          ) {
            entry.disposition = 'unavailable'
            issues.add('metadata-unavailable')
            continue
          }
          entry.sizeBytes = info.size
          entry.links = info.nlink
          result.counts.regularFiles++
        } else if (depth + 1 >= result.limits.maxDepth) {
          issues.add('depth-limit')
        } else {
          await walk(observation, depth + 1)
        }
      }
    } catch (error) {
      issues.add(metadataIssue(error))
    } finally {
      if (handle) {
        try {
          await handle.close()
        } catch {
          uncertainDirectories.add(handle)
          issues.add('directory-close-unconfirmed')
        }
      }
      ancestors.pop()
      await unchanged(directory)
    }
  }
  try {
    const info = await inspect('')
    if (!info || !info.isDirectory() || info.isSymbolicLink()) {
      issues.add('unsupported-root')
      return finish()
    }
    const rootObservation = { path: '', info }
    started = true
    await walk(rootObservation, 0)
    // Recheck observed metadata, including files whose contents can change without
    // a directory mtime change. This detects some races, never proves coherence.
    for (const observation of observations) {
      if (!live()) break
      // Recheck containing observed directories before touching descendant metadata.
      const parents = observation.parents ?? []
      if (!(await unchanged(rootObservation))) break
      let valid = true
      for (const parent of parents)
        if (!(await unchanged(parent))) {
          valid = false
          break
        }
      if (valid) await unchanged(observation)
    }
    await unchanged(rootObservation)
    await assertWalletRuntimeActivity(walletDir)
  } catch {
    issues.add('activity-unavailable')
  }
  return finish()
}
