// Candidate-local automatic checks. Owner-selected projections intentionally bypass these.
import type { CapturePlan } from '../capture/commit.js'
import { CaptureEligibilityReader } from '../capture/eligibility.js'
import type { TurnPair } from '../capture/turns.js'
import {
  AUTOMATIC_LINEAGE_LIMITS,
  type AutomaticFence,
  AutomaticReadBudget,
  type AutomaticSource,
  automaticFencePath,
  automaticJournalPath,
  automaticSources,
  completedLineage,
  type LineageJournal,
  lineageFail,
  lineageHash,
  lineageId,
  lineageObject,
  matchesAutomaticFactLineage,
  parseAutomaticFactLineage,
  parseAutomaticFence,
  parseAutomaticLineage,
  sameAutomaticFenceIdentity,
} from './automatic-lineage.js'
import { readBoundedLineageCapture } from './automatic-lineage-capture.js'
import {
  AUTOMATIC_REGISTRY_PATH,
  type AutomaticRegistry,
  type Enrollment,
  readAutomaticRegistry,
} from './automatic-lineage-registry.js'
import { type CanonicalFact, factVersion, parseCanonicalFact } from './fact-repository.js'
import { WalletImportReader } from './wallet-import-reader.js'

export interface AutomaticSourceResolution {
  allowed: boolean
  coverage: 'committed' | 'mixed' | 'legacy' | 'unenrolled' | 'unavailable'
  validUntil: string | null
}
const unavailable: AutomaticSourceResolution = {
  allowed: false,
  coverage: 'unavailable',
  validUntil: null,
}
export class AutomaticSourceReader {
  readonly budget = new AutomaticReadBudget()
  private registry?: Promise<AutomaticRegistry>
  private readonly captures = new Map<string, Promise<CapturePlan>>()
  private readonly eligibility: CaptureEligibilityReader
  private readonly imports: WalletImportReader
  constructor(
    private readonly walletDir: string,
    private readonly required: boolean,
  ) {
    this.eligibility = new CaptureEligibilityReader(walletDir)
    this.imports = new WalletImportReader(walletDir)
  }

  /** Only under caller's canonical snapshot. Failure omits dialogue, never owner truth. */
  async resolve(pair: TurnPair, path: string, raw: string): Promise<AutomaticSourceResolution> {
    try {
      // Native receipts and enrollment never grant authority to imported history.
      // Keep this reader operation-local so observed evidence remains sticky even
      // when the native registry/capture promises below have already settled.
      const before = await this.imports.inspect()
      if (before.status !== 'absent') return unavailable
      const result = await this.resolveOwned(pair, path, raw)
      // Native resolution awaits files, journals and dependencies. Require a fresh
      // unchanged negative inventory after those awaits, not a cached classification.
      const after = await this.imports.inspect()
      if (after.status !== 'absent' || after.revision !== before.revision) return unavailable
      // The additional read must not extend an already elapsed dependency deadline.
      if (result.validUntil !== null && Date.now() >= Date.parse(result.validUntil))
        return unavailable
      return result
    } catch {
      return unavailable
    }
  }
  private async verifyCapture(
    pair: TurnPair,
    path: string,
    raw: string,
    expectedPlanHash?: string,
  ): Promise<boolean> {
    if (!pair.eventId) return false
    let pending = this.captures.get(pair.eventId)
    if (!pending) {
      pending = readBoundedLineageCapture(this.walletDir, pair.eventId, this.budget)
      this.captures.set(pair.eventId, pending)
    }
    const plan = await pending
    return (
      plan.projectId === pair.projectId &&
      (expectedPlanHash === undefined ||
        factVersion(`${JSON.stringify(plan)}\n`) === expectedPlanHash) &&
      plan.outputs.some(
        (output) =>
          output.kind === 'turn' &&
          output.id === pair.id &&
          output.path === path &&
          output.sha256 === factVersion(raw),
      )
    )
  }
  private async legacy(
    pair: TurnPair,
    path: string,
    raw: string,
    fenceRaw: string | null,
  ): Promise<AutomaticSourceResolution> {
    if (fenceRaw !== null) return unavailable
    if (
      pair.eventId &&
      ((await this.budget.read(this.walletDir, `sources/capture-plans/${pair.eventId}.json`)) !==
        null ||
        (await this.budget.read(this.walletDir, `sources/captures/${pair.eventId}.json`)) !== null)
    )
      return unavailable
    // A previously retrieved source must not become legacy by stripping or
    // substituting its capture identity before this canonical reread. Reuse only
    // a projection-local bounded reverse inventory; uncertain absence denies.
    if ((await this.eligibility.inspect(raw, 'turn', path)).status !== 'legacy') return unavailable
    return { allowed: true, coverage: 'legacy', validUntil: null }
  }
  private async unregistered(
    pair: TurnPair,
    path: string,
    raw: string,
    fenceRaw: string | null,
  ): Promise<AutomaticSourceResolution> {
    if (pair.captureLedger !== 1) return this.legacy(pair, path, raw, fenceRaw)
    if (fenceRaw !== null || !(await this.verifyCapture(pair, path, raw))) return unavailable
    return { allowed: true, coverage: 'unenrolled', validUntil: null }
  }
  private async resolveOwned(
    pair: TurnPair,
    path: string,
    raw: string,
  ): Promise<AutomaticSourceResolution> {
    const fenceRaw = await this.budget.read(this.walletDir, automaticFencePath(pair.id))
    // Enrollment by ID precedes compatibility markers. A missing managed root
    // cannot prove that even a legacy-looking source was never enrolled.
    const root = await this.budget.read(this.walletDir, AUTOMATIC_REGISTRY_PATH)
    if (!this.required && root === null) return this.unregistered(pair, path, raw, fenceRaw)
    this.registry ??= readAutomaticRegistry(this.walletDir, this.budget)
    const registry = await this.registry
    const entry = Object.hasOwn(registry.entries, pair.id) ? registry.entries[pair.id] : undefined
    if (!entry) return this.unregistered(pair, path, raw, fenceRaw)
    return this.enrolled(pair, path, raw, fenceRaw, entry)
  }
  private async enrolled(
    pair: TurnPair,
    path: string,
    raw: string,
    fenceRaw: string | null,
    entry: Enrollment,
  ): Promise<AutomaticSourceResolution> {
    if (pair.captureLedger !== 1) return unavailable
    if (!entry.fenceHash || fenceRaw === null || factVersion(fenceRaw) !== entry.fenceHash)
      return unavailable
    const fence = parseAutomaticFence(fenceRaw)
    if (
      !sameAutomaticFenceIdentity(entry.fence, fence) ||
      fence.status !== 'complete' ||
      fence.source.id !== pair.id ||
      fence.source.path !== path ||
      fence.source.sha256 !== factVersion(raw) ||
      fence.source.eventId !== pair.eventId ||
      fence.projectId !== pair.projectId
    )
      return unavailable
    if (!(await this.verifyCapture(pair, path, raw, fence.source.planHash))) return unavailable
    return this.resolveDependencies(fence)
  }
  private async dependencyDeadline(
    dependency: import('./automatic-lineage.js').AutomaticDependency,
    fence: AutomaticFence,
    journal: LineageJournal,
  ): Promise<number> {
    const content = await this.budget.read(this.walletDir, `memories/${dependency.id}.md`)
    if (content === null) lineageFail('automatic_dependency_unavailable')
    const fact = parseCanonicalFact(dependency.id, content)
    if (
      !fact.active ||
      fact.projectId !== fence.projectId ||
      fact.version !== dependency.revision ||
      fact.metadata.operationId !== dependency.operationId ||
      fact.metadata.supersededBy ||
      !matchesAutomaticFactLineage(fact.metadata.automaticLineage, journal)
    )
      lineageFail('automatic_dependency_unavailable')
    return fact.metadata.salienceTier === 'trivia' && typeof fact.metadata.expiresAt === 'string'
      ? Date.parse(fact.metadata.expiresAt)
      : Number.POSITIVE_INFINITY
  }
  private async resolveDependencies(fence: AutomaticFence): Promise<AutomaticSourceResolution> {
    const raw = await this.budget.read(this.walletDir, automaticJournalPath(fence.batchId))
    if (raw === null) return unavailable
    const journal = JSON.parse(raw) as LineageJournal
    if (
      journal.id !== fence.batchId ||
      journal.sourceDigest !== fence.batchDigest ||
      journal.projectId !== fence.projectId
    )
      return unavailable
    const lineage = parseAutomaticLineage(journal.automaticLineage)
    if (
      !automaticSources(lineage).some(
        (source) => JSON.stringify(source) === JSON.stringify(fence.source),
      )
    )
      return unavailable
    const complete = completedLineage(journal)
    if (
      complete.seal !== fence.seal ||
      complete.noop !== fence.noop ||
      JSON.stringify(complete.dependencies) !== JSON.stringify(fence.dependencies) ||
      complete.noop
    )
      return unavailable
    let deadline = Number.POSITIVE_INFINITY
    for (const dependency of complete.dependencies) {
      deadline = Math.min(deadline, await this.dependencyDeadline(dependency, fence, journal))
    }
    if (Date.now() >= deadline) return unavailable
    return {
      allowed: true,
      coverage: lineage.provenanceStatus,
      validUntil: Number.isFinite(deadline) ? new Date(deadline).toISOString() : null,
    }
  }
}

export interface AutomaticFactSources {
  sources: AutomaticSource[]
  coverage: 'committed' | 'mixed' | 'legacy' | 'unknown'
}
interface AncestryContext {
  walletDir: string
  budget: AutomaticReadBudget
  visiting: Set<string>
  sources: Map<string, AutomaticSource>
  coverage: AutomaticFactSources['coverage'] | null
  nodes: number
}
function combineCoverage(
  a: AutomaticFactSources['coverage'],
  b: AutomaticFactSources['coverage'],
): AutomaticFactSources['coverage'] {
  return a === b ? a : a === 'unknown' || b === 'unknown' ? 'unknown' : 'mixed'
}
function addSources(
  ctx: AncestryContext,
  lineage: ReturnType<typeof parseAutomaticFactLineage>,
): void {
  ctx.coverage =
    ctx.coverage === null
      ? lineage.provenanceStatus
      : combineCoverage(ctx.coverage, lineage.provenanceStatus)
  for (const source of automaticSources(lineage)) {
    const prior = ctx.sources.get(source.id)
    if (prior && JSON.stringify(prior) !== JSON.stringify(source))
      lineageFail('automatic_ancestry_conflict')
    ctx.sources.set(source.id, source)
    if (ctx.sources.size > AUTOMATIC_LINEAGE_LIMITS.sources)
      lineageFail('automatic_lineage_capacity')
  }
}
async function inspectAncestor(
  ctx: AncestryContext,
  child: CanonicalFact,
  edge: unknown,
  depth: number,
): Promise<void> {
  const ref = lineageObject(edge)
  if (!lineageId(ref.id) || !lineageHash(ref.version) || ref.projectId !== child.projectId)
    lineageFail('automatic_ancestry_invalid')
  const raw = await ctx.budget.read(ctx.walletDir, `memories/${ref.id}.md`)
  if (raw === null) lineageFail('automatic_ancestry_missing')
  const parent = parseCanonicalFact(ref.id, raw)
  const retiredExactly =
    parent.metadata.retiredFromVersion === ref.version &&
    parent.metadata.retiredByOperation === child.metadata.operationId &&
    parent.metadata.supersededBy === child.id &&
    !!parent.metadata.invalidatedAt
  if (
    parent.projectId !== child.projectId ||
    parent.text !== child.text ||
    (parent.version !== ref.version && !retiredExactly)
  )
    lineageFail('automatic_ancestry_stale')
  await collectAncestry(ctx, parent, depth + 1)
}
async function collectAncestry(
  ctx: AncestryContext,
  fact: CanonicalFact,
  depth: number,
): Promise<void> {
  if (
    ++ctx.nodes > AUTOMATIC_LINEAGE_LIMITS.facts ||
    depth > AUTOMATIC_LINEAGE_LIMITS.ancestryDepth ||
    ctx.visiting.has(fact.id)
  )
    lineageFail('automatic_lineage_capacity')
  ctx.visiting.add(fact.id)
  if (fact.metadata.automaticLineage !== undefined)
    addSources(ctx, parseAutomaticFactLineage(fact.metadata.automaticLineage))
  else if (fact.metadata.consolidationPolicy === 'exact-body-v1') {
    const edges = fact.metadata.consolidationSources
    if (!Array.isArray(edges) || edges.length < 2 || edges.length > AUTOMATIC_LINEAGE_LIMITS.facts)
      lineageFail('automatic_ancestry_invalid')
    for (const edge of edges) await inspectAncestor(ctx, fact, edge, depth)
  } else ctx.coverage = 'unknown'
  ctx.visiting.delete(fact.id)
}
/** Inspect typed exact-duplicate ancestry. This NEVER revives retired source recall. */
export async function readAutomaticFactSources(
  walletDir: string,
  fact: CanonicalFact,
): Promise<AutomaticFactSources> {
  const ctx: AncestryContext = {
    walletDir,
    budget: new AutomaticReadBudget(),
    visiting: new Set(),
    sources: new Map(),
    coverage: null,
    nodes: 0,
  }
  try {
    await collectAncestry(ctx, fact, 0)
    return { sources: [...ctx.sources.values()], coverage: ctx.coverage ?? 'unknown' }
  } catch {
    return { sources: [], coverage: 'unknown' }
  }
}
