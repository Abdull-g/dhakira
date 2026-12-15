// Finite canonical enrollment, not a rebuildable search index. Never evict entries.
import { opendir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { atomicWriteContained, containedPath } from '../utils/atomic-file.js'
import {
  type AutomaticFence,
  AutomaticReadBudget,
  automaticFencePath,
  automaticSources,
  boundLineageJournal,
  completedLineage,
  type LineageJournal,
  lineageFail,
  lineageObject,
  parseAutomaticFence,
  parseAutomaticLineage,
  pendingAutomaticFence,
  sameAutomaticFenceIdentity,
} from './automatic-lineage.js'
import {
  type AutomaticRegistry,
  parseAutomaticRegistryText,
  registryText,
} from './canonical-processing-codecs.js'
import { factVersion } from './fact-repository.js'
import { assertWalletWriteLock, withWalletWriteLock } from './wallet-lock.js'

export type { AutomaticRegistry, Enrollment } from './canonical-processing-codecs.js'

export const AUTOMATIC_REGISTRY_PATH = '.automatic-lineage/registry.json'
export async function readAutomaticRegistry(
  walletDir: string,
  budget = new AutomaticReadBudget(),
): Promise<AutomaticRegistry> {
  const raw = await budget.read(walletDir, AUTOMATIC_REGISTRY_PATH)
  if (raw === null) lineageFail('automatic_lineage_bootstrap_required')
  return parseAutomaticRegistryText(raw)
}
async function folder(walletDir: string, path: string) {
  try {
    return await opendir(dirname(await containedPath(walletDir, `${path}/.scan`)))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}
/** Refuse reset if surviving enrollment evidence exists. Not a coherent rollback detector. */
async function assertUnmanagedBootstrap(walletDir: string): Promise<void> {
  const sources = await folder(walletDir, '.automatic-lineage/sources')
  if (sources)
    for await (const _entry of sources) lineageFail('automatic_lineage_recovery_required')
  const journals = await folder(walletDir, '.extraction-journal')
  if (!journals) return
  const budget = new AutomaticReadBudget()
  for await (const entry of journals) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name))
      lineageFail('automatic_lineage_recovery_required')
    const raw = await budget.read(walletDir, `.extraction-journal/${entry.name}`)
    if (raw === null) lineageFail('automatic_lineage_recovery_required')
    const journal = lineageObject(JSON.parse(raw))
    if (
      journal.automaticLineage !== undefined &&
      parseAutomaticLineage(journal.automaticLineage).captureSources.length > 0
    )
      lineageFail('automatic_lineage_recovery_required')
  }
}
/** Explicit rollout/setup seam. Never called from recall or silently from extraction. */
export async function initializeAutomaticLineage(
  walletDir: string,
  options: { acknowledgeUnmanagedHistory: true },
): Promise<void> {
  if (options?.acknowledgeUnmanagedHistory !== true)
    lineageFail('automatic_lineage_confirmation_required')
  await withWalletWriteLock(walletDir, async () => {
    if ((await new AutomaticReadBudget().read(walletDir, AUTOMATIC_REGISTRY_PATH)) !== null) {
      await readAutomaticRegistry(walletDir)
      return
    }
    await assertUnmanagedBootstrap(walletDir)
    await atomicWriteContained(
      walletDir,
      AUTOMATIC_REGISTRY_PATH,
      registryText({ schemaVersion: 1, legacyCoverage: 'unknown', entries: {} }),
      { exclusive: true },
    )
  })
}
function assertFenceIdentity(actual: AutomaticFence, expected: AutomaticFence): void {
  if (!sameAutomaticFenceIdentity(actual, expected)) lineageFail('automatic_lineage_conflict')
}

async function preflightSource(
  walletDir: string,
  journal: LineageJournal,
  source: import('./automatic-lineage.js').AutomaticSource,
  registry: AutomaticRegistry,
  budget: AutomaticReadBudget,
): Promise<AutomaticFence | null> {
  let missing: AutomaticFence | null = null
  const expected = pendingAutomaticFence(journal, source)
  const enrolled = Object.hasOwn(registry.entries, source.id)
    ? registry.entries[source.id]
    : undefined
  if (enrolled && !sameAutomaticFenceIdentity(enrolled.fence, expected))
    lineageFail('automatic_lineage_conflict')
  const raw = await budget.read(walletDir, automaticFencePath(source.id))
  if (raw !== null) {
    if (!enrolled) lineageFail('automatic_lineage_conflict')
    assertFenceIdentity(parseAutomaticFence(raw), expected)
    if (enrolled.fenceHash !== null && enrolled.fenceHash !== factVersion(raw))
      lineageFail('automatic_lineage_conflict')
  } else {
    if (enrolled?.fenceHash) lineageFail('automatic_lineage_missing')
    missing = expected
  }
  const content = await budget.read(walletDir, source.path)
  if (!content || factVersion(content) !== source.sha256) lineageFail('automatic_source_changed')
  if (!enrolled) registry.entries[source.id] = { fence: expected, fenceHash: null }
  return missing
}

/** Called only under existing whole extraction ownership, before ANY action effect. */
export async function beginAutomaticLineage(
  walletDir: string,
  journal: LineageJournal,
): Promise<void> {
  if (!journal.automaticLineage) return
  await assertWalletWriteLock(walletDir)
  boundLineageJournal(journal)
  const sources = automaticSources(parseAutomaticLineage(journal.automaticLineage))
  if (sources.length === 0) return
  const registry = await readAutomaticRegistry(walletDir)
  const budget = new AutomaticReadBudget()
  const missing: AutomaticFence[] = []
  for (const source of sources) {
    const fence = await preflightSource(walletDir, journal, source, registry, budget)
    if (fence) missing.push(fence)
  }
  // One canonical pending registration precedes every per-source publication/fact effect.
  await atomicWriteContained(walletDir, AUTOMATIC_REGISTRY_PATH, registryText(registry))
  for (const fence of missing)
    await atomicWriteContained(
      walletDir,
      automaticFencePath(fence.source.id),
      JSON.stringify(fence),
      { exclusive: true },
    )
}
/** Journal commit precedes fence closure; restart completes exactly that saved batch. */
export async function completeAutomaticLineage(
  walletDir: string,
  journal: LineageJournal,
): Promise<void> {
  if (!journal.automaticLineage) return
  const sources = automaticSources(parseAutomaticLineage(journal.automaticLineage))
  if (sources.length === 0) return
  await beginAutomaticLineage(walletDir, journal)
  const complete = completedLineage(journal)
  const registry = await readAutomaticRegistry(walletDir)
  const budget = new AutomaticReadBudget()
  for (const source of sources) {
    const fence: AutomaticFence = {
      ...pendingAutomaticFence(journal, source),
      status: 'complete',
      ...complete,
    }
    const path = automaticFencePath(source.id)
    const raw = await budget.read(walletDir, path)
    if (raw === null) lineageFail('automatic_lineage_missing')
    const existing = parseAutomaticFence(raw)
    if (
      existing.status === 'complete' &&
      (existing.seal !== fence.seal ||
        existing.noop !== fence.noop ||
        JSON.stringify(existing.dependencies) !== JSON.stringify(fence.dependencies))
    )
      lineageFail('automatic_lineage_conflict')
    const completeRaw = existing.status === 'complete' ? raw : JSON.stringify(fence)
    if (existing.status !== 'complete') await atomicWriteContained(walletDir, path, completeRaw)
    registry.entries[source.id].fenceHash = factVersion(completeRaw)
  }
  await atomicWriteContained(walletDir, AUTOMATIC_REGISTRY_PATH, registryText(registry))
}
