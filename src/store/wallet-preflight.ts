// ENGINE ONLY. Observed bounded validation, NOT a maintenance capability.
import { basename } from 'node:path'
import {
  type CapturePlan,
  parseCapturePlanRecord,
  validateCaptureMarkerBytes,
  validateCaptureOutputBytes,
} from '../capture/commit.js'
import { parseExtractionJournal, type SessionJournal } from '../extraction/journal.js'
import {
  automaticSources,
  completedLineage,
  matchesAutomaticFactLineage,
  parseAutomaticFactLineage,
  parseAutomaticFence,
  pendingAutomaticFence,
  sameAutomaticFenceIdentity,
} from './automatic-lineage.js'
import { factVersion, parseCanonicalFact } from './fact-repository.js'
import {
  parseLifecycleOperation,
  parseLifecycleSnapshot,
  validateOperationState,
} from './lifecycle.js'
import {
  inventoryWalletMetadata,
  WALLET_INVENTORY_LIMITS,
  type WalletInventory,
  type WalletInventoryLimits,
} from './wallet-inventory.js'
import type { WalletArtifact } from './wallet-inventory-paths.js'
import {
  hasPreflightContentCloseUncertainty,
  type PreflightReadCode,
  PreflightReadError,
  PreflightReader,
  type PreflightReadLimits,
} from './wallet-preflight-reader.js'
import {
  assertWalletRuntimeActivity,
  currentWalletRuntime,
  type WalletRuntime,
} from './wallet-runtime.js'

// A reported metadata cursor fault cannot be forgotten by a subsequent scan.
// The inventory API does not expose that cursor for retained close recovery.
const uncertainMetadataCursors = new WeakSet<WalletRuntime>()

export interface WalletPreflightLimits extends WalletInventoryLimits, PreflightReadLimits {}
export const WALLET_PREFLIGHT_LIMITS: Readonly<WalletPreflightLimits> = Object.freeze({
  ...WALLET_INVENTORY_LIMITS,
  maxRecords: 512,
  maxFileBytes: 1024 * 1024,
  maxTotalBytes: 16 * 1024 * 1024,
  maxWork: 32768,
})
export const WALLET_PREFLIGHT_MISSING_VALIDATORS = Object.freeze([
  'policy-and-extraction-source-acknowledgements',
  'registry-enrollment-and-canonical-effects',
  'legacy-and-unassociated-source-provenance',
  'derived-document-freshness-and-sqlite-dependencies',
  'unknown-staging-and-credential-export-policy',
  'suppression-erasure-and-historical-restore-policy',
  'legacy-writer-enrollment-and-resource-quiescence',
  'atomic-coherent-snapshot',
  'runtime-owner-assertion-growth-and-close-bounds',
  'metadata-cursor-close-recovery',
] as const)
type Category =
  | 'capture'
  | 'lifecycle'
  | 'journals'
  | 'facts'
  | 'lineage'
  | 'sources'
  | 'derived'
  | 'config'
  | 'other'
export interface PreflightCategory {
  /** Checked is a bounded subset, not complete category semantic coverage. */
  coverage: 'partial' | 'unvalidated' | 'limited'
  /** Observations, not unique/current wallet totals. Checked may still be pending or legacy. */
  observed: number
  checked: number
  invalid: number
  pending: number
  legacy: number
  unvalidated: number
}
export type WalletPreflightCode =
  | PreflightReadCode
  | 'invalid-limits'
  | 'metadata-incomplete'
  | 'metadata-limit'
  | 'directory-close-unconfirmed'
  | 'staging-unvalidated'
  | 'unvalidated-category'
  | 'capture-pending'
  | 'capture-invalid'
  | 'capture-orphan'
  | 'capture-conflicting-association'
  | 'lifecycle-invalid'
  | 'lifecycle-pending'
  | 'journal-invalid'
  | 'journal-pending'
  | 'legacy-unverified'
  | 'fact-invalid'
  | 'lineage-invalid'
  | 'lineage-pending'
  | 'content-missing'
export interface WalletPreflight {
  kind: 'wallet-semantic-preflight'
  maintenanceReady: false
  semanticComplete: false
  coherence: 'not-established'
  quiescence: 'not-established'
  /** There is intentionally NO complete status in this prerequisite. */
  status: 'partial' | 'limited' | 'unavailable'
  resources: 'not-opened' | 'closed' | 'unconfirmed'
  resourceScope: 'inspection-handles-only'
  /** Owner records have a descriptor byte cap; aggregate/close proof is separate. */
  runtimeAssertionBounds: 'not-established'
  metadata: Pick<WalletInventory, 'status' | 'enumeration'> & {
    observedEntries: number
    excludedControls: number
  }
  categories: Record<Category, PreflightCategory>
  diagnostics: WalletPreflightCode[]
  counts: { contentReads: number; reservedBytes: number; readBytes: number; work: number }
  limits: Readonly<WalletPreflightLimits>
  missingValidators: typeof WALLET_PREFLIGHT_MISSING_VALIDATORS
}
export function resolveWalletPreflightLimits(
  input: Partial<WalletPreflightLimits>,
): WalletPreflightLimits | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const limits = { ...WALLET_PREFLIGHT_LIMITS }
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== 'string' || !Object.hasOwn(limits, key)) return null
    const name = key as keyof WalletPreflightLimits
    const value = input[name]
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < 1 ||
      value > limits[name]
    )
      return null
    limits[name] = value
  }
  return limits
}
function categoryFor(artifact: WalletArtifact): Category | null {
  switch (artifact) {
    case 'capture-plan':
      return 'capture'
    case 'capture-marker':
    case 'container':
    case 'control':
      return null
    case 'lifecycle-operation':
    case 'lifecycle-state':
      return 'lifecycle'
    case 'extraction-journal':
      return 'journals'
    case 'fact':
      return 'facts'
    case 'lineage-fence':
      return 'lineage'
    case 'turn':
    case 'archive':
      return 'sources'
    case 'project-document':
    case 'profile':
    case 'derived-sqlite':
      return 'derived'
    case 'sensitive-config':
      return 'config'
    default:
      return 'other'
  }
}
function required<T>(value: T | null): T {
  if (value === null) throw new PreflightReadError('content-missing')
  return value
}

/** Must run inside a real current WalletRuntime activity for this canonical root.
 * Fixed output <16KiB; metadata paths and content never escape. Finite traversal,
 * per-file, aggregate bytes/records and relationship work, not I/O time bounds.
 * Content is read with an independent safe reader, NOT by reusing inventory paths
 * as capabilities. Canonical readers' exact pure validators are shared because
 * their existing I/O is not suitable for this contract (growing readFile, absent
 * aggregate/nlink checks, fact-writer acquisition or uncertain cursor closure).
 * Runtime assertions use a separate 4097-byte-capped owner-record reader; their
 * aggregate control budget and failed-close retention are NOT covered by these
 * content counters. Whole-operation I/O/closure proof remains unestablished.
 * Metadata cursor-close faults are reported, but that API cannot retain/recover
 * its cursor for us. No snapshot, ongoing validity, replay, repair, exportability
 * or erasure proof. */
export async function preflightWallet(
  walletDir: string,
  options: Partial<WalletPreflightLimits> = {},
): Promise<WalletPreflight> {
  // Observe only the actual current activity; this does not authorize a path or
  // open/register a reader. A later parameter/admission failure cannot erase
  // this runtime's already-retained inspection fault.
  let runtime: ReturnType<typeof currentWalletRuntime>
  try {
    runtime = currentWalletRuntime()
  } catch {
    // Expired/missing authority is reported below without inventing a runtime.
  }
  const diagnostics = new Set<WalletPreflightCode>()
  let limits: WalletPreflightLimits | null
  try {
    limits = resolveWalletPreflightLimits(options)
  } catch {
    limits = null
  }
  const empty = (): PreflightCategory => ({
    coverage: 'unvalidated',
    observed: 0,
    checked: 0,
    invalid: 0,
    pending: 0,
    legacy: 0,
    unvalidated: 0,
  })
  const result: WalletPreflight = {
    kind: 'wallet-semantic-preflight',
    maintenanceReady: false,
    semanticComplete: false,
    coherence: 'not-established',
    quiescence: 'not-established',
    status: 'partial',
    resources: 'not-opened',
    resourceScope: 'inspection-handles-only',
    runtimeAssertionBounds: 'not-established',
    metadata: {
      status: 'unavailable',
      enumeration: 'not-started',
      observedEntries: 0,
      excludedControls: 0,
    },
    categories: {
      capture: empty(),
      lifecycle: empty(),
      journals: empty(),
      facts: empty(),
      lineage: empty(),
      sources: empty(),
      derived: empty(),
      config: empty(),
      other: empty(),
    },
    diagnostics: [],
    counts: { contentReads: 0, reservedBytes: 0, readBytes: 0, work: 0 },
    limits: Object.freeze(limits ?? { ...WALLET_PREFLIGHT_LIMITS }),
    missingValidators: WALLET_PREFLIGHT_MISSING_VALIDATORS,
  }
  let reader: PreflightReader | undefined
  const finish = (): WalletPreflight => {
    if (reader?.closeUnconfirmed || (runtime && hasPreflightContentCloseUncertainty(runtime)))
      diagnostics.add('file-close-unconfirmed')
    if (runtime && uncertainMetadataCursors.has(runtime))
      diagnostics.add('directory-close-unconfirmed')
    result.diagnostics = [...diagnostics].sort()
    if (diagnostics.has('activity-unavailable') || diagnostics.has('invalid-limits'))
      result.status = 'unavailable'
    else if ([...diagnostics].some((code) => code.endsWith('-limit'))) result.status = 'limited'
    if (reader) result.counts = { ...reader.counts }
    if (diagnostics.has('file-close-unconfirmed') || diagnostics.has('directory-close-unconfirmed'))
      result.resources = 'unconfirmed'
    for (const category of Object.values(result.categories)) {
      category.unvalidated = Math.max(0, category.observed - category.checked - category.invalid)
      category.coverage =
        result.status === 'limited' && category.unvalidated > 0
          ? 'limited'
          : category.checked || category.invalid
            ? 'partial'
            : 'unvalidated'
    }
    return result
  }
  if (!limits) {
    diagnostics.add('invalid-limits')
    return finish()
  }
  try {
    if (
      !runtime ||
      typeof walletDir !== 'string' ||
      !walletDir ||
      Buffer.byteLength(walletDir) > 4096 ||
      walletDir.includes('\0')
    )
      throw new Error()
    await assertWalletRuntimeActivity(walletDir)
  } catch {
    diagnostics.add('activity-unavailable')
    return finish()
  }
  if (uncertainMetadataCursors.has(runtime)) {
    diagnostics.add('directory-close-unconfirmed')
    return finish()
  }
  const inventoryOptions: WalletInventoryLimits = {
    maxEntries: limits.maxEntries,
    maxResults: limits.maxResults,
    maxDepth: limits.maxDepth,
    maxPathBytes: limits.maxPathBytes,
    maxTotalPathBytes: limits.maxTotalPathBytes,
  }
  const inventory = await inventoryWalletMetadata(walletDir, inventoryOptions)
  result.resources = 'closed'
  result.metadata = {
    status: inventory.status,
    enumeration: inventory.enumeration,
    observedEntries: inventory.counts.observedEntries,
    excludedControls: inventory.counts.excludedControls,
  }
  for (const entry of inventory.entries) {
    const category = categoryFor(entry.artifact)
    if (category) result.categories[category].observed++
  }
  if (inventory.issues.includes('directory-close-unconfirmed')) {
    uncertainMetadataCursors.add(runtime)
    diagnostics.add('directory-close-unconfirmed')
  }
  if (inventory.status !== 'complete') {
    diagnostics.add(
      inventory.issues.some((issue) => issue.endsWith('-limit'))
        ? 'metadata-limit'
        : 'metadata-incomplete',
    )
    if (inventory.issues.includes('activity-unavailable')) diagnostics.add('activity-unavailable')
    return finish()
  }
  if (inventory.entries.some((entry) => entry.artifact === 'staging')) {
    diagnostics.add('staging-unvalidated')
    return finish()
  }
  const files = inventory.entries.filter((entry) => entry.kind === 'file')
  const paths = new Set(files.map((entry) => entry.path))
  if (
    files.some((entry) =>
      ['derived', 'config', 'other'].includes(categoryFor(entry.artifact) ?? ''),
    )
  )
    diagnostics.add('unvalidated-category')
  let stopped = false
  try {
    reader = new PreflightReader(runtime, limits)
  } catch {
    diagnostics.add('activity-unavailable')
    return finish()
  }
  const io = reader
  if (io.closeUnconfirmed) {
    diagnostics.add('file-close-unconfirmed')
    return finish()
  }
  const run = async (
    category: Category,
    invalid: WalletPreflightCode,
    work: () => Promise<void>,
  ): Promise<void> => {
    if (stopped) return
    try {
      io.step()
      await work()
      result.categories[category].checked++
    } catch (error) {
      if (error instanceof PreflightReadError) {
        diagnostics.add(error.code)
        stopped = true // no continuation after I/O/authority/closure/budget uncertainty
      } else {
        result.categories[category].invalid++
        diagnostics.add(invalid)
      }
    }
  }
  const captures = new Map<string, { plan: CapturePlan; hash: string }>()
  const outputs = new Map<string, string>()
  const checkedSources = new Set<string>()
  for (const entry of files.filter((file) => file.artifact === 'capture-plan')) {
    await run('capture', 'capture-invalid', async () => {
      const eventId = basename(entry.path, '.json')
      const saved = parseCapturePlanRecord(required(await io.read(entry.path)), eventId)
      const marker = await io.read('sources/captures/' + eventId + '.json', 128 * 1024)
      if (marker) validateCaptureMarkerBytes(marker, saved)
      const local: string[] = []
      for (const output of saved.plan.outputs) {
        io.step()
        if (outputs.has(output.path)) {
          diagnostics.add('capture-conflicting-association')
          throw new Error()
        }
        outputs.set(output.path, eventId)
        if (validateCaptureOutputBytes(await io.read(output.path), output, marker === null))
          local.push(output.path)
      }
      if (!marker) {
        result.categories.capture.pending++
        diagnostics.add('capture-pending')
      } else {
        captures.set(eventId, saved)
        for (const path of local) checkedSources.add(path)
      }
    })
  }
  for (const entry of files.filter((file) => file.artifact === 'capture-marker')) {
    if (!paths.has('sources/capture-plans/' + basename(entry.path))) {
      result.categories.capture.observed++
      result.categories.capture.invalid++
      diagnostics.add('capture-orphan')
    }
  }
  result.categories.sources.checked = files.filter((file) => checkedSources.has(file.path)).length
  if (result.categories.sources.checked < result.categories.sources.observed)
    diagnostics.add('legacy-unverified')

  const journals = new Map<string, SessionJournal>()
  for (const entry of files.filter((file) => file.artifact === 'extraction-journal')) {
    await run('journals', 'journal-invalid', async () => {
      const journal = parseExtractionJournal(
        required(await io.text(entry.path)),
        basename(entry.path),
      )
      if (journals.has(journal.id)) throw new Error()
      if (journal.completedAt === null) {
        result.categories.journals.pending++
        diagnostics.add('journal-pending')
      }
      if (!journal.automaticLineage || journal.automaticLineage.provenanceStatus !== 'committed') {
        result.categories.journals.legacy++
        diagnostics.add('legacy-unverified')
      }
      if (journal.automaticLineage) {
        if (journal.completedAt !== null) completedLineage(journal)
        for (const source of journal.automaticLineage.captureSources) {
          io.step()
          const saved = captures.get(source.eventId)
          if (
            !saved ||
            saved.hash !== source.planHash ||
            saved.plan.projectId !== journal.projectId ||
            !saved.plan.outputs.some(
              (output) => output.kind === 'archive' && output.id === source.archiveId,
            )
          )
            throw new Error()
          for (const turn of source.turns) {
            io.step()
            if (
              !saved.plan.outputs.some(
                (output) =>
                  output.kind === 'turn' &&
                  output.id === turn.id &&
                  output.path === turn.path &&
                  output.sha256 === turn.sha256,
              )
            )
              throw new Error()
          }
        }
      }
      journals.set(journal.id, journal)
    })
  }

  let state: ReturnType<typeof parseLifecycleSnapshot> | undefined
  if (!paths.has('.lifecycle/state.json')) state = parseLifecycleSnapshot(null)
  else
    await run('lifecycle', 'lifecycle-invalid', async () => {
      state = parseLifecycleSnapshot(required(await io.text('.lifecycle/state.json', 256 * 1024)))
    })
  const operationIds = new Set<string>()
  for (const entry of files.filter((file) => file.artifact === 'lifecycle-operation')) {
    await run('lifecycle', 'lifecycle-invalid', async () => {
      const id = basename(entry.path, '.json')
      const plan = parseLifecycleOperation(required(await io.text(entry.path, 128 * 1024)), id)
      if (!state) throw new Error()
      validateOperationState(plan, state)
      operationIds.add(id)
      if (plan.status !== 'complete') {
        result.categories.lifecycle.pending++
        diagnostics.add('lifecycle-pending')
      }
    })
  }
  if (!stopped && state) {
    const refs = new Set([
      ...state.state.pending,
      ...Object.values(state.state.suppressedTurns).map((control) => control.operationId),
      ...Object.values(state.state.suppressedClaims).map((control) => control.operationId),
    ])
    for (const id of refs)
      if (!operationIds.has(id)) {
        result.categories.lifecycle.pending++
        diagnostics.add('lifecycle-pending')
      }
  }
  for (const entry of files.filter((file) => file.artifact === 'fact')) {
    await run('facts', 'fact-invalid', async () => {
      if (entry.path !== 'memories/' + basename(entry.path)) throw new Error()
      const fact = parseCanonicalFact(
        basename(entry.path, '.md'),
        required(await io.text(entry.path)),
      )
      if (fact.metadata.automaticLineage === undefined) {
        result.categories.facts.legacy++
        diagnostics.add('legacy-unverified')
        return
      }
      const lineage = parseAutomaticFactLineage(fact.metadata.automaticLineage)
      const journal = journals.get(lineage.batchId)
      if (
        !journal ||
        !matchesAutomaticFactLineage(fact.metadata.automaticLineage, journal) ||
        journal.projectId !== fact.projectId ||
        fact.metadata.source !== journal.id
      )
        throw new Error()
      let matched = false
      for (const action of journal.actions) {
        io.step()
        if (action.replacement?.id !== fact.id) continue
        const replacement = parseCanonicalFact(fact.id, action.replacement.content)
        if (
          !action.applied ||
          action.operationId !== fact.metadata.operationId ||
          replacement.text !== fact.text ||
          fact.metadata.authority === 'owner-confirmed'
        )
          throw new Error()
        // Retirement/forgetting changes bytes legitimately. Compare immutable fields,
        // never require the historical replacement hash to equal current retired bytes.
        for (const key of ['category', 'confidence', 'salienceScore', 'salienceTier', 'supersedes'])
          if (fact.metadata[key] !== replacement.metadata[key]) throw new Error()
        matched = true
      }
      if (!matched) throw new Error()
      if (lineage.provenanceStatus !== 'committed') {
        result.categories.facts.legacy++
        diagnostics.add('legacy-unverified')
      }
    })
  }
  for (const entry of files.filter((file) => file.artifact === 'lineage-fence')) {
    await run('lineage', 'lineage-invalid', async () => {
      const fence = parseAutomaticFence(required(await io.text(entry.path)))
      if (basename(entry.path) !== factVersion(fence.source.id) + '.json') throw new Error()
      const journal = journals.get(fence.batchId)
      if (!journal?.automaticLineage) throw new Error()
      let matched = false
      for (const source of automaticSources(journal.automaticLineage)) {
        io.step()
        if (sameAutomaticFenceIdentity(fence, pendingAutomaticFence(journal, source)))
          matched = true
      }
      if (!matched) throw new Error()
      if (fence.status === 'pending') {
        result.categories.lineage.pending++
        diagnostics.add('lineage-pending')
        return
      }
      const completion = completedLineage(journal)
      if (
        completion.seal !== fence.seal ||
        completion.noop !== fence.noop ||
        JSON.stringify(completion.dependencies) !== JSON.stringify(fence.dependencies)
      )
        throw new Error()
    })
  }
  try {
    await assertWalletRuntimeActivity(walletDir)
  } catch {
    diagnostics.add('activity-unavailable')
  }
  return finish()
}
