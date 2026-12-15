// Deterministic owner correction/retirement. Historical source files are never rewritten.
import { randomBytes } from 'node:crypto'
import { opendir, stat } from 'node:fs/promises'
import { dirname, relative, sep } from 'node:path'
import { stringify } from 'yaml'
import { redactSecrets } from '../capture/secrets.js'
import { buildTurnFilePath, type TurnPair } from '../capture/turns.js'
import {
  assertRecallPrivacy,
  type RecallPrivacyContext,
  recallPrivacyState,
  refreshRecallPrivacy,
} from '../injection/privacy.js'
import { parseTurnPairFromBody } from '../retrieval/loader.js'
import { ownerTopic } from '../retrieval/query.js'
import type { TurnSearchResult } from '../retrieval/types.js'
import { atomicWriteContained, containedPath, readContainedText } from '../utils/atomic-file.js'
import { AutomaticSourceReader, readAutomaticFactSources } from './automatic-lineage-reader.js'
import {
  asObject,
  confirmedSuppressions,
  controlOperationIds,
  digest,
  factLifecycle,
  fail,
  isRef,
  MAX_CONTROLS,
  MAX_OPERATION_BYTES,
  MAX_OWNER_CLAIMS,
  MAX_SOURCES,
  MAX_STATE_BYTES,
  missingPlanState,
  operationId,
  type Plan,
  parseLifecycleOperation,
  parseLifecycleSnapshot,
  parseStoredRefs,
  publicRef,
  receipt,
  replacementContent,
  type Snapshot,
  type State,
  type StoredRef,
  safeId,
  validateOperationState,
  validateStateRecords,
} from './canonical-record-codecs.js'
import { type CanonicalFact, FactRepository, factVersion } from './fact-repository.js'
import {
  type CurrentOwnerClaim,
  type LifecycleDetail,
  LifecycleError,
  type LifecycleListOptions,
  type LifecycleMutationInput,
  type LifecyclePage,
  type LifecyclePreview,
  type LifecycleReceipt,
  type LifecycleRef,
  type RecallProjection,
} from './lifecycle-types.js'
import { isVerifiedProject, readVerifiedPolicy } from './policy.js'
import { withWalletWriteLock } from './wallet-lock.js'

export {
  parseLifecycleOperation,
  parseLifecycleSnapshot,
  validateOperationState,
} from './canonical-record-codecs.js'

const STATE_PATH = '.lifecycle/state.json'
const OPERATIONS_PATH = '.lifecycle/operations'
const MAX_OPERATION_ENTRIES = 1024
const MAX_OPERATION_INVENTORY_BYTES = 4 * 1024 * 1024
const MAX_FILE_BYTES = 1024 * 1024
const MAX_CATALOG = 20_000
const MAX_PROJECT_CLAIMS = 32
const PREVIEW_TTL_MS = 10 * 60_000
async function boundedRead(
  walletDir: string,
  path: string,
  maxBytes = MAX_FILE_BYTES,
): Promise<string | null> {
  try {
    const full = await containedPath(walletDir, path)
    if ((await stat(full)).size > maxBytes) fail('record_too_large')
    const text = await readContainedText(walletDir, path)
    if (text !== null && Buffer.byteLength(text) > maxBytes) fail('record_too_large')
    return text
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function snapshot(walletDir: string): Promise<Snapshot> {
  return parseLifecycleSnapshot(await boundedRead(walletDir, STATE_PATH, MAX_STATE_BYTES))
}
function serializeState(state: State): string {
  if (
    !Number.isSafeInteger(state.generation) ||
    state.generation < 0 ||
    state.pending.length > MAX_CONTROLS
  )
    fail('lifecycle_capacity')
  validateStateRecords(state as unknown as Record<string, unknown>)
  const raw = JSON.stringify(state, null, 2)
  if (Buffer.byteLength(raw) > MAX_STATE_BYTES) fail('lifecycle_capacity')
  return raw
}
async function saveState(walletDir: string, state: State): Promise<void> {
  const generation = state.generation + 1
  const raw = serializeState({ ...state, generation })
  await atomicWriteContained(walletDir, STATE_PATH, raw)
  state.generation = generation
}

/** Owner-control + policy revision only; use a snapshot lease for cooperative fact/source consistency. */
export async function readLifecycleEpoch(walletDir: string): Promise<string> {
  const [s, p] = await Promise.all([snapshot(walletDir), readVerifiedPolicy(walletDir)])
  return factVersion(`${s.revision}:${p.revision ?? 'needs-review'}`)
}
function turnDetail(pair: TurnPair, raw: string, state: State): LifecycleDetail {
  const suppressed = Object.hasOwn(state.suppressedTurns, pair.id)
  return {
    ref: { kind: 'turn', id: pair.id, revision: factVersion(raw) },
    projectId: pair.projectId,
    text: `${pair.userContent}\n${pair.assistantContent}`,
    state: suppressed ? 'historical' : 'current',
    lifecycle: suppressed ? 'source-suppressed' : 'active',
    authority: 'dialogue',
    sourceRefs: [],
    lineage: 'unknown',
    timestamp: pair.timestamp,
    turnPair: pair,
  }
}
async function batchMembers(walletDir: string, fact: CanonicalFact): Promise<string[] | undefined> {
  if (typeof fact.metadata.source !== 'string') return undefined
  const raw = await boundedRead(
    walletDir,
    `.extraction-journal/${factVersion(fact.metadata.source)}.json`,
  )
  if (raw === null) return undefined
  try {
    const j = asObject(JSON.parse(raw))
    if (
      j.id !== fact.metadata.source ||
      j.projectId !== fact.projectId ||
      typeof j.sourceDigest !== 'string' ||
      !/^[a-f0-9]{64}$/.test(j.sourceDigest) ||
      !Array.isArray(j.memberIds) ||
      j.memberIds.length === 0 ||
      j.memberIds.length > 1000 ||
      !j.memberIds.every((id) => typeof id === 'string' && id.length <= 256)
    )
      return undefined
    return j.memberIds as string[]
  } catch {
    return undefined
  }
}

async function claimDetail(
  walletDir: string,
  fact: CanonicalFact,
  state: State,
): Promise<LifecycleDetail> {
  const m = fact.metadata
  const owner = m.authority === 'owner-confirmed' && m.ownerConfirmed === true
  const refs = parseStoredRefs(m.selectedSourceTurns)
  const automatic = owner ? undefined : await readAutomaticFactSources(walletDir, fact)
  const batchSourceIds = owner ? undefined : await batchMembers(walletDir, fact)
  let lineage: LifecycleDetail['lineage'] = 'unknown'
  if (refs.length > 0 && owner) lineage = 'owner-selected'
  if (batchSourceIds || automatic?.sources.length) lineage = 'batch-input'
  const lifecycle = factLifecycle(fact, state)
  return {
    ref: { kind: 'claim', id: fact.id, revision: fact.version },
    projectId: fact.projectId,
    text: fact.text,
    state: lifecycle === 'active' ? 'current' : 'historical',
    lifecycle,
    authority: owner ? 'owner-confirmed' : 'inferred',
    sourceRefs: owner
      ? refs.map(publicRef)
      : (automatic?.sources ?? []).map((source) => ({
          kind: 'turn' as const,
          id: source.id,
          revision: source.sha256,
        })),
    lineage,
    ...(automatic ? { lineageCoverage: automatic.coverage } : {}),
    timestamp: typeof m.createdAt === 'string' ? m.createdAt : '',
    ...(typeof m.supersededBy === 'string' ? { supersededBy: m.supersededBy } : {}),
    ...(batchSourceIds ? { batchSourceIds } : {}),
  }
}

/** Owner inspection only. Recall resolves candidate paths directly, never scans the wallet. */
async function openFolder(
  walletDir: string,
  folder: string,
): Promise<Awaited<ReturnType<typeof opendir>> | null> {
  try {
    return await opendir(dirname(await containedPath(walletDir, `${folder}/.scan`)))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}
interface CatalogFolder {
  path: string
  depth: number
}
function queueCatalogEntry(
  entry: { name: string; isFile(): boolean; isDirectory(): boolean },
  folder: CatalogFolder,
  collection: 'turns' | 'memories',
  paths: string[],
  folders: CatalogFolder[],
): boolean {
  const path = `${folder.path}/${entry.name}`
  if (entry.isFile() && entry.name.endsWith('.md')) paths.push(path)
  if (collection !== 'turns' || !entry.isDirectory()) return true
  if (folder.depth >= 8) return false
  folders.push({ path, depth: folder.depth + 1 })
  return true
}
async function catalogPaths(
  walletDir: string,
  collection: 'turns' | 'memories',
): Promise<{ paths: string[]; truncated: boolean }> {
  const paths: string[] = []
  let visited = 0
  let truncated = false
  const folders: CatalogFolder[] = [{ path: collection, depth: 0 }]
  while (folders.length > 0 && !truncated) {
    const folder = folders.shift()
    if (!folder) break
    const directory = await openFolder(walletDir, folder.path)
    if (!directory) continue
    for await (const entry of directory) {
      if (
        ++visited > MAX_CATALOG ||
        !queueCatalogEntry(entry, folder, collection, paths, folders)
      ) {
        truncated = true
        break
      }
    }
  }
  return { paths: paths.sort(), truncated }
}

async function readTurnAt(
  walletDir: string,
  path: string,
  expectedId?: string,
): Promise<{ pair: TurnPair; raw: string } | null> {
  if (!path.startsWith('turns/')) fail('invalid_source_path')
  const raw = await boundedRead(walletDir, path)
  if (raw === null) return null
  const pair = parseTurnPairFromBody(raw)
  if (!pair || (expectedId !== undefined && pair.id !== expectedId)) return null
  safeId(pair.id)
  return { pair, raw }
}
async function resolveRecord(
  walletDir: string,
  input: { kind: 'claim' | 'turn'; id: string },
  state: State,
): Promise<{ detail: LifecycleDetail; path: string } | null> {
  safeId(input.id)
  if (input.kind === 'claim') {
    const fact = await new FactRepository(walletDir).read(input.id)
    return fact
      ? { detail: await claimDetail(walletDir, fact, state), path: `memories/${input.id}.md` }
      : null
  }
  if (input.kind !== 'turn') fail('invalid_kind')
  const directPath = `turns/events/${input.id}.md`
  const direct = await readTurnAt(walletDir, directPath, input.id)
  if (direct) return { detail: turnDetail(direct.pair, direct.raw, state), path: directPath }
  const scan = await catalogPaths(walletDir, 'turns')
  let found: { detail: LifecycleDetail; path: string } | null = null
  for (const path of scan.paths) {
    const turn = await readTurnAt(walletDir, path, input.id)
    if (!turn) continue
    if (found) fail('ambiguous_source_id')
    found = { detail: turnDetail(turn.pair, turn.raw, state), path }
  }
  if (scan.truncated) fail('catalog_limit')
  return found
}

export async function inspectLifecycleRecord(
  walletDir: string,
  input: { kind: 'claim' | 'turn'; id: string },
): Promise<LifecycleDetail | null> {
  const { state } = await snapshot(walletDir)
  return (await resolveRecord(walletDir, input, state))?.detail ?? null
}

async function catalogDetail(
  walletDir: string,
  kind: 'claim' | 'turn',
  path: string,
  state: State,
): Promise<LifecycleDetail | null> {
  if (kind === 'claim') {
    const fact = await new FactRepository(walletDir).read(path.slice('memories/'.length, -3))
    return fact ? claimDetail(walletDir, fact, state) : null
  }
  const turn = await readTurnAt(walletDir, path)
  return turn ? turnDetail(turn.pair, turn.raw, state) : null
}
function matchesDetail(
  detail: LifecycleDetail | null,
  options: LifecycleListOptions,
): detail is LifecycleDetail {
  return (
    detail !== null &&
    (options.projectId === undefined || detail.projectId === options.projectId) &&
    (options.state === undefined || detail.state === options.state)
  )
}
export async function listLifecycleRecords(
  walletDir: string,
  options: LifecycleListOptions,
): Promise<LifecyclePage> {
  if (options.kind !== 'claim' && options.kind !== 'turn') fail('invalid_kind')
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 50)))
  const offset = Math.max(0, Math.floor(options.offset ?? 0))
  if (!Number.isFinite(limit) || !Number.isFinite(offset)) fail('invalid_pagination')
  const { state } = await snapshot(walletDir)
  const scan = await catalogPaths(walletDir, options.kind === 'claim' ? 'memories' : 'turns')
  const details: LifecycleDetail[] = []
  for (const path of scan.paths) {
    const detail = await catalogDetail(walletDir, options.kind, path, state)
    if (matchesDetail(detail, options)) details.push(detail)
  }
  details.sort((a, b) => b.timestamp.localeCompare(a.timestamp) || a.ref.id.localeCompare(b.ref.id))
  return {
    items: details.slice(offset, offset + limit),
    total: details.length,
    nextOffset: offset + limit < details.length ? offset + limit : null,
    truncated: scan.truncated,
  }
}

function planPath(id: string): string {
  operationId(id)
  return `${OPERATIONS_PATH}/${id}.json`
}
async function savePlan(walletDir: string, plan: Plan, exclusive = false): Promise<void> {
  await atomicWriteContained(
    walletDir,
    planPath(plan.preview.operationId),
    JSON.stringify(plan, null, 2),
    { exclusive },
  )
}
async function readPlanText(walletDir: string, id: string): Promise<string | null> {
  operationId(id)
  try {
    return await boundedRead(walletDir, planPath(id), MAX_OPERATION_BYTES)
  } catch (error) {
    if (error instanceof LifecycleError) throw error
    return fail('operation_unreadable')
  }
}
async function loadPlan(walletDir: string, id: string): Promise<Plan> {
  return parseLifecycleOperation(await readPlanText(walletDir, id), id)
}

interface OperationInventory {
  pendingIds: string[]
  entries: number
  bytes: number
}

/** Flat canonical filenames only; temporary publications have no committed operation identity. */
async function operationFiles(walletDir: string): Promise<{ ids: string[]; entries: number }> {
  let directory: Awaited<ReturnType<typeof openFolder>>
  try {
    directory = await openFolder(walletDir, OPERATIONS_PATH)
  } catch {
    return fail('invalid_operation_inventory')
  }
  if (!directory) return { ids: [], entries: 0 }
  const ids: string[] = []
  let visited = 0
  for await (const entry of directory) {
    if (++visited > MAX_OPERATION_ENTRIES) fail('operation_inventory_capacity')
    if (/^\.atomic-[a-f0-9]{24}$/.test(entry.name)) continue
    if (!/^op_[a-f0-9]{32}\.json$/.test(entry.name)) fail('invalid_operation_inventory')
    ids.push(entry.name.slice(0, -5))
  }
  return { ids: ids.sort(), entries: visited }
}

async function operationSize(walletDir: string, id: string): Promise<number | null> {
  try {
    return (await stat(await containedPath(walletDir, planPath(id)))).size
  } catch {
    return null
  }
}
async function operationNeedsInspection(
  walletDir: string,
  id: string,
  referenced: Set<string>,
  stateSnapshot: Snapshot,
): Promise<boolean> {
  try {
    const plan = await loadPlan(walletDir, id)
    return (
      missingPlanState(plan, stateSnapshot) ||
      plan.status === 'applying' ||
      (plan.status === 'prepared' && referenced.has(id))
    )
  } catch {
    return true
  }
}

async function operationInventory(
  walletDir: string,
  stateSnapshot: Snapshot,
): Promise<OperationInventory> {
  const { state } = stateSnapshot
  const { ids, entries } = await operationFiles(walletDir)
  const pending = new Set(state.pending)
  const referenced = controlOperationIds(state)
  const named = new Set(ids)
  for (const id of referenced) if (!named.has(id)) pending.add(id)
  let bytes = 0
  for (const id of ids) {
    const size = await operationSize(walletDir, id)
    if (size === null || size > MAX_OPERATION_BYTES) {
      pending.add(id)
      continue
    }
    bytes += size
    if (bytes > MAX_OPERATION_INVENTORY_BYTES) fail('operation_inventory_capacity')
    if (await operationNeedsInspection(walletDir, id, referenced, stateSnapshot)) pending.add(id)
  }
  if (pending.size > MAX_OPERATION_ENTRIES) fail('operation_inventory_capacity')
  return { pendingIds: [...pending].sort(), entries, bytes }
}

async function partialReceipt(
  walletDir: string,
  plan: Plan,
  errorCode: string,
): Promise<LifecycleReceipt> {
  // The first state publication can fail, so never infer applied suppression from a plan alone.
  const durableState = await snapshot(walletDir).catch(() => null)
  return receipt(
    plan,
    false,
    errorCode,
    durableState ? confirmedSuppressions(plan, durableState.state) : [],
  )
}

async function checkedTarget(
  walletDir: string,
  ref: LifecycleRef,
  projectId: string,
  state: State,
): Promise<{ detail: LifecycleDetail; path: string }> {
  if (!isRef(ref)) fail('invalid_ref')
  const record = await resolveRecord(walletDir, ref, state)
  if (!record) fail('not_found')
  if (record.detail.projectId !== projectId) fail('scope_mismatch')
  if (record.detail.ref.revision !== ref.revision) fail('stale_preview')
  return record
}

function validateMutationInput(input: LifecycleMutationInput): void {
  if (!input || !['correct', 'retire'].includes(input.kind) || !isVerifiedProject(input.projectId))
    fail('invalid_operation')
  if (
    input.kind === 'correct' &&
    (typeof input.replacement !== 'string' ||
      !input.replacement.trim() ||
      input.replacement.length > 4000)
  )
    fail('invalid_replacement')
  if (
    input.sourceTurns &&
    (!Array.isArray(input.sourceTurns) ||
      input.sourceTurns.length > MAX_SOURCES ||
      input.sourceTurns.some((ref) => !isRef(ref) || ref.kind !== 'turn'))
  )
    fail('invalid_sources')
}
async function selectedSources(
  walletDir: string,
  input: LifecycleMutationInput,
  detail: LifecycleDetail,
  state: State,
): Promise<StoredRef[]> {
  const selected =
    input.target.kind === 'turn'
      ? [input.target, ...(input.sourceTurns ?? [])]
      : [...detail.sourceRefs, ...(input.sourceTurns ?? [])]
  const refs = [...new Map(selected.map((r) => [r.id, r])).values()]
  if (refs.length === 0) fail('source_selection_required')
  if (refs.length > MAX_SOURCES) fail('invalid_sources')
  const sources: StoredRef[] = []
  for (const ref of refs) {
    if (ref.kind !== 'turn') fail('invalid_sources')
    const source = await checkedTarget(walletDir, ref, input.projectId, state)
    sources.push({ ...publicRef(ref), path: source.path })
  }
  return sources
}
function checkCapacity(state: State, input: LifecycleMutationInput, sources: StoredRef[]): void {
  const addedTurns = sources.filter((r) => !Object.hasOwn(state.suppressedTurns, r.id)).length
  if (Object.keys(state.suppressedTurns).length + addedTurns > MAX_CONTROLS)
    fail('lifecycle_capacity')
  if (
    input.target.kind === 'claim' &&
    !Object.hasOwn(state.suppressedClaims, input.target.id) &&
    Object.keys(state.suppressedClaims).length >= MAX_CONTROLS
  )
    fail('lifecycle_capacity')
  if (input.kind !== 'correct') return
  const replacesOwner =
    input.target.kind === 'claim' && Object.hasOwn(state.ownerClaims, input.target.id) ? 1 : 0
  if (
    Object.keys(state.ownerClaims).length - replacesOwner >= MAX_OWNER_CLAIMS ||
    Object.values(state.ownerClaims).filter((v) => v.projectId === input.projectId).length -
      replacesOwner >=
      MAX_PROJECT_CLAIMS
  )
    fail('lifecycle_capacity')
}
function createPlan(
  input: LifecycleMutationInput,
  sources: StoredRef[],
  targetPath: string,
  policyRevision: string,
  stateRevision: string,
): Plan {
  const now = new Date()
  const preview: LifecyclePreview = {
    operationId: `op_${randomBytes(16).toString('hex')}`,
    previewDigest: '',
    expiresAt: new Date(now.getTime() + PREVIEW_TTL_MS).toISOString(),
    kind: input.kind,
    projectId: input.projectId,
    target: publicRef(input.target),
    sourceTurns: sources.map(publicRef),
    ...(input.kind === 'correct'
      ? { replacement: redactSecrets(input.replacement?.trim() ?? '').cleaned }
      : {}),
    warnings: [
      'Selected source turns remain on disk but are omitted from automatic recall.',
      'Owner-selected sources are provenance, not a claim of exact semantic evidence.',
      'Other unselected sources are not semantically searched or erased.',
    ],
  }
  const plan: Plan = {
    schemaVersion: 1,
    preview,
    sources,
    targetPath,
    policyRevision,
    stateRevision,
    createdAt: now.toISOString(),
    status: 'prepared',
  }
  preview.previewDigest = digest(plan)
  return plan
}
export async function previewLifecycleMutation(
  walletDir: string,
  input: LifecycleMutationInput,
): Promise<LifecyclePreview> {
  validateMutationInput(input)
  return withWalletWriteLock(walletDir, async () => {
    const policy = await readVerifiedPolicy(walletDir)
    if (policy.status !== 'ready') fail('policy_needs_review')
    const s = await snapshot(walletDir)
    const inventory = await operationInventory(walletDir, s)
    if (inventory.pendingIds.length > 0) fail('operation_pending')
    if (inventory.entries >= MAX_OPERATION_ENTRIES) fail('operation_inventory_capacity')
    const target = await checkedTarget(walletDir, input.target, input.projectId, s.state)
    if (target.detail.state !== 'current') fail('target_not_current')
    const sources = await selectedSources(walletDir, input, target.detail, s.state)
    checkCapacity(s.state, input, sources)
    const plan = createPlan(input, sources, target.path, policy.revision, s.revision)
    if (
      inventory.bytes + Buffer.byteLength(JSON.stringify(plan, null, 2)) >
      MAX_OPERATION_INVENTORY_BYTES
    )
      fail('operation_inventory_capacity')
    await savePlan(walletDir, plan, true)
    return plan.preview
  })
}
async function retireClaim(
  walletDir: string,
  repository: FactRepository,
  plan: Plan,
): Promise<void> {
  const target = plan.preview.target
  const current = await repository.read(target.id)
  if (!current) fail('not_found')
  if (
    current.metadata.ownerRetiredBy === plan.preview.operationId &&
    current.metadata.ownerRetiredFromRevision === target.revision &&
    current.metadata.forgottenAt
  )
    return
  if (
    current.projectId !== plan.preview.projectId ||
    current.version !== target.revision ||
    !current.active
  )
    fail('stale_preview')
  const fm = {
    ...current.metadata,
    forgottenAt: plan.createdAt,
    ownerRetiredBy: plan.preview.operationId,
    ownerRetiredFromRevision: target.revision,
  }
  const frontmatter = current.content.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/)
  if (!frontmatter) fail('invalid_record')
  const originalBody = current.content.slice(frontmatter[0].length)
  await atomicWriteContained(
    walletDir,
    `memories/${target.id}.md`,
    `---\n${stringify(fm, { lineWidth: 0 })}---\n${originalBody}`,
  )
}

async function prepareCommit(walletDir: string, plan: Plan, s: Snapshot): Promise<void> {
  if (plan.status !== 'prepared') {
    preflightState(s.state, plan)
    return
  }
  if (Date.now() >= Date.parse(plan.preview.expiresAt)) fail('preview_expired')
  if (s.revision !== plan.stateRevision) fail('stale_preview')
  const target = await checkedTarget(
    walletDir,
    plan.preview.target,
    plan.preview.projectId,
    s.state,
  )
  if (target.detail.state !== 'current') fail('target_not_current')
  for (const ref of plan.sources)
    await checkedTarget(walletDir, ref, plan.preview.projectId, s.state)
  preflightState(s.state, plan)
  plan.status = 'applying'
  await savePlan(walletDir, plan)
}
function markPending(state: State, plan: Plan): void {
  if (!state.pending.includes(plan.preview.operationId))
    state.pending.push(plan.preview.operationId)
  const control = { projectId: plan.preview.projectId, operationId: plan.preview.operationId }
  for (const ref of plan.sources) state.suppressedTurns[ref.id] = control
  if (plan.preview.target.kind === 'claim') state.suppressedClaims[plan.preview.target.id] = control
}
function completeState(state: State, plan: Plan): void {
  if (plan.preview.kind === 'correct')
    state.ownerClaims[`mem_owner_${plan.preview.operationId.slice(3)}`] = {
      projectId: plan.preview.projectId,
    }
  if (plan.preview.target.kind === 'claim') delete state.ownerClaims[plan.preview.target.id]
  state.pending = state.pending.filter((id) => id !== plan.preview.operationId)
}
/** Neither stage may be published larger than the canonical reader accepts. */
function preflightState(state: State, plan: Plan): void {
  const candidate: State = {
    ...state,
    pending: [...state.pending],
    suppressedTurns: { ...state.suppressedTurns },
    suppressedClaims: { ...state.suppressedClaims },
    ownerClaims: { ...state.ownerClaims },
  }
  markPending(candidate, plan)
  candidate.generation++
  serializeState(candidate)
  completeState(candidate, plan)
  candidate.generation++
  serializeState(candidate)
}

async function sourcesCurrent(
  walletDir: string,
  refs: StoredRef[],
  projectId: string,
  observe?: (source: TurnPair) => void,
): Promise<boolean> {
  for (const ref of refs) {
    const source = await readTurnAt(walletDir, ref.path, ref.id)
    if (!source || source.pair.projectId !== projectId || factVersion(source.raw) !== ref.revision)
      return false
    observe?.(source.pair)
  }
  return true
}
async function applyOwnerEffect(walletDir: string, plan: Plan): Promise<void> {
  if (!(await sourcesCurrent(walletDir, plan.sources, plan.preview.projectId))) fail('stale_source')
  const repository = new FactRepository(walletDir)
  if (plan.preview.kind === 'retire') {
    if (plan.preview.target.kind === 'claim') await retireClaim(walletDir, repository, plan)
    return
  }
  const id = `mem_owner_${plan.preview.operationId.slice(3)}`
  const body = replacementContent(plan, id)
  if (plan.preview.target.kind === 'claim') {
    await repository.supersede(
      {
        id: plan.preview.target.id,
        projectId: plan.preview.projectId,
        version: plan.preview.target.revision,
      },
      plan.preview.projectId,
      id,
      body,
      plan.preview.operationId,
    )
  } else await repository.create(id, body)
}
async function applyPlan(walletDir: string, plan: Plan, state: State): Promise<LifecycleReceipt> {
  try {
    markPending(state, plan)
    await saveState(walletDir, state)
    await applyOwnerEffect(walletDir, plan)
    completeState(state, plan)
    await saveState(walletDir, state)
    plan.status = 'complete'
    plan.receipt = receipt(plan, true)
    await savePlan(walletDir, plan)
    return plan.receipt
  } catch (error) {
    return partialReceipt(
      walletDir,
      plan,
      error instanceof LifecycleError ? error.code : 'mutation_failed',
    )
  }
}

export async function commitLifecycleMutation(
  walletDir: string,
  input: { operationId: string; previewDigest: string; confirmation: 'apply' },
): Promise<LifecycleReceipt> {
  if (input?.confirmation !== 'apply') fail('owner_confirmation_required')
  return withWalletWriteLock(walletDir, async () => {
    const plan = await loadPlan(walletDir, input.operationId)
    if (input.previewDigest !== plan.preview.previewDigest) fail('preview_mismatch')
    const s = await snapshot(walletDir)
    validateOperationState(plan, s)
    if (plan.status === 'complete') return receipt(plan, true)
    const policy = await readVerifiedPolicy(walletDir)
    if (policy.status !== 'ready' || policy.revision !== plan.policyRevision) fail('stale_policy')
    if (
      plan.status === 'prepared' &&
      (await operationInventory(walletDir, s)).pendingIds.length > 0
    )
      fail('operation_pending')
    await prepareCommit(walletDir, plan, s)
    return applyPlan(walletDir, plan, s.state)
  })
}

interface TopicSelection {
  matches: ReturnType<typeof ownerTopic>
  ids: string[]
}

async function currentOwnerClaim(
  walletDir: string,
  projectId: string,
  id: string,
  topic?: TopicSelection,
): Promise<CurrentOwnerClaim | null> {
  if ((await boundedRead(walletDir, `memories/${id}.md`)) === null) return null
  const fact = await new FactRepository(walletDir).read(id)
  if (
    !fact?.active ||
    fact.projectId !== projectId ||
    fact.metadata.authority !== 'owner-confirmed' ||
    fact.metadata.ownerConfirmed !== true
  )
    return null
  const refs = parseStoredRefs(fact.metadata.selectedSourceTurns)
  // An old name can locate a correction, but only through its revision-checked
  // canonical sources, never a stale index body. Do not re-emit those sources.
  let matches = topic?.matches(fact.text) ?? false
  const observe =
    topic && !matches
      ? (source: TurnPair): void => {
          matches ||= topic.matches(fact.text, source)
        }
      : undefined
  if (refs.length === 0 || !(await sourcesCurrent(walletDir, refs, projectId, observe))) return null
  if (matches) topic?.ids.push(id)
  return {
    ref: { kind: 'claim', id, revision: fact.version },
    text: fact.text,
    sourceRefs: refs.map(publicRef),
    authority: 'owner-confirmed',
    lineage: 'owner-selected',
    timestamp: String(fact.metadata.createdAt ?? ''),
    validUntil:
      fact.metadata.salienceTier === 'trivia' &&
      typeof fact.metadata.expiresAt === 'string' &&
      Number.isFinite(Date.parse(fact.metadata.expiresAt))
        ? new Date(fact.metadata.expiresAt).toISOString()
        : null,
  }
}
async function currentOwnerClaims(
  walletDir: string,
  projectId: string,
  state: State,
  topic?: TopicSelection,
): Promise<CurrentOwnerClaim[]> {
  const claims: CurrentOwnerClaim[] = []
  const entries = Object.entries(state.ownerClaims).filter(([, v]) => v.projectId === projectId)
  if (entries.length > MAX_PROJECT_CLAIMS) fail('lifecycle_capacity')
  for (const [id] of entries) {
    if (Object.hasOwn(state.suppressedClaims, id)) continue
    const claim = await currentOwnerClaim(walletDir, projectId, id, topic)
    if (claim) claims.push(claim)
  }
  return claims.sort(
    (a, b) => b.timestamp.localeCompare(a.timestamp) || a.ref.id.localeCompare(b.ref.id),
  )
}

/** Bounded canonical snapshot, reentrant under recall/synthesis's outer lease. */
export async function readCurrentOwnerClaims(
  walletDir: string,
  projectId: string,
): Promise<CurrentOwnerClaim[]> {
  const claims = await withWalletWriteLock(walletDir, () =>
    readCurrentOwnerClaimsOwned(walletDir, projectId),
  )
  const now = Date.now()
  return claims.filter((claim) => !claim.validUntil || now < Date.parse(claim.validUntil))
}

async function readCurrentOwnerClaimsOwned(
  walletDir: string,
  projectId: string,
): Promise<CurrentOwnerClaim[]> {
  const policy = await readVerifiedPolicy(walletDir)
  if (policy.status !== 'ready' || !isVerifiedProject(projectId)) return []
  const { state } = await snapshot(walletDir)
  if (state.pending.length > 0) return []
  return currentOwnerClaims(walletDir, projectId, state)
}

export async function projectRecallLifecycle(
  walletDir: string,
  projectId: string,
  candidates: TurnSearchResult[],
  privacy?: RecallPrivacyContext,
  query?: string,
): Promise<RecallProjection> {
  const base: RecallProjection = {
    status: 'needs-review',
    epoch: '',
    policyRevision: null,
    privacyRevision: null,
    turns: [],
    claims: [],
    omitted: candidates.length,
  }
  try {
    if (privacy) {
      await refreshRecallPrivacy(privacy, walletDir)
      const state = recallPrivacyState(privacy)
      if (state.scope.projectId !== projectId) return { ...base, status: 'scope-unknown' }
      base.privacyRevision = state.revision
    }
    const projection = await withWalletWriteLock(walletDir, async () => {
      if (privacy) assertRecallPrivacy(privacy)
      const result = await projectRecallLifecycleOwned(
        walletDir,
        projectId,
        candidates,
        base,
        query,
      )
      if (privacy) assertRecallPrivacy(privacy)
      return result
    })
    if (privacy) assertRecallPrivacy(privacy)
    const now = Date.now()
    if (projection.claims.some((claim) => claim.validUntil && now >= Date.parse(claim.validUntil)))
      return { ...base, status: 'unavailable' }
    if (projection.validUntil && now >= Date.parse(projection.validUntil)) {
      // Time needs no writer. Conservatively drop dialogue at this boundary,
      // but a retired inferred interpretation cannot cancel independent owner truth.
      return {
        ...projection,
        turns: [],
        omitted: candidates.length,
        validUntil: null,
        automaticLineage: {
          managed: 0,
          unmanaged: 0,
          omitted: (projection.automaticLineage?.omitted ?? 0) + projection.turns.length,
          legacyCoverage: 'unknown',
        },
      }
    }
    return projection
  } catch {
    return { ...base, status: 'unavailable' }
  }
}

async function sourceForCandidate(
  walletDir: string,
  projectId: string,
  indexed: TurnPair,
): Promise<{ pair: TurnPair; raw: string; path: string } | null> {
  const path = relative(walletDir, buildTurnFilePath(walletDir, indexed)).split(sep).join('/')
  const source = await readTurnAt(walletDir, path, indexed.id)
  return source?.pair.projectId === projectId ? { ...source, path } : null
}

/** A receiving assistant can quote a decision back into a new turn. An explicit
 * citation to suppressed evidence can only withhold that answer from recall.
 * It is not proof of lineage or permission, and never changes stored history.
 * Read only the canonical assistant body, never user prose or an index hint. */
function citesSuppressedEvidence(pair: TurnPair, state: State): boolean {
  const text = pair.assistantContent
  if (!text.includes(':') && !text.includes('=')) return false
  const labels = /(?:^|[^\p{L}\p{M}\p{N}_-])(sources?|claim)[ \t]*[:=]/giu
  // Match entire canonical IDs (including hyphens), optionally in backticks.
  const member = /[ \t]*`?([A-Za-z0-9][A-Za-z0-9_-]{0,127})(?![\p{L}\p{M}\p{N}_-])`?[ \t]*/uy
  for (const label of text.matchAll(labels)) {
    const claim = label[1].toLowerCase() === 'claim'
    const controls = claim ? state.suppressedClaims : state.suppressedTurns
    member.lastIndex = label.index + label[0].length
    for (let i = 0; i < MAX_SOURCES; i++) {
      const id = member.exec(text)?.[1]
      if (!id) break
      if (Object.hasOwn(controls, id) && controls[id].projectId === pair.projectId) return true
      if (claim || text[member.lastIndex] !== ',') break
      member.lastIndex++
    }
  }
  return false
}

async function projectHistoricalTurns(
  walletDir: string,
  projectId: string,
  candidates: TurnSearchResult[],
  state: State,
  required: boolean,
) {
  const turns: TurnSearchResult[] = []
  const automatic = new AutomaticSourceReader(walletDir, required)
  const coverage = { managed: 0, unmanaged: 0, omitted: 0, legacyCoverage: 'unknown' as const }
  let deadline = Number.POSITIVE_INFINITY
  for (const candidate of candidates.slice(0, 64)) {
    const indexed = candidate.turnPair
    if (indexed.projectId !== projectId || Object.hasOwn(state.suppressedTurns, indexed.id))
      continue
    try {
      const source = await sourceForCandidate(walletDir, projectId, indexed)
      if (!source) continue
      const path = source.path
      const dependency = await automatic.resolve(source.pair, path, source.raw)
      if (!dependency.allowed) {
        coverage.omitted++
        continue
      }
      if (citesSuppressedEvidence(source.pair, state)) continue
      if (dependency.coverage === 'committed' || dependency.coverage === 'mixed') coverage.managed++
      else coverage.unmanaged++
      if (dependency.validUntil) deadline = Math.min(deadline, Date.parse(dependency.validUntil))
      turns.push({
        ...candidate,
        turnPair: source.pair,
        canonicalRef: { kind: 'turn', id: source.pair.id, revision: factVersion(source.raw) },
        presentation: 'historical-evidence',
      })
    } catch {
      /* An unverifiable index hit is omitted, never treated as authority. */
    }
  }
  return { turns, coverage, deadline }
}

async function projectRecallLifecycleOwned(
  walletDir: string,
  projectId: string,
  candidates: TurnSearchResult[],
  base: RecallProjection,
  query?: string,
): Promise<RecallProjection> {
  const policy = await readVerifiedPolicy(walletDir)
  if (policy.status !== 'ready') return base
  base.policyRevision = policy.revision
  if (!isVerifiedProject(projectId)) return { ...base, status: 'scope-unknown' }
  const s = await snapshot(walletDir)
  base.epoch = factVersion(`${s.revision}:${policy.revision}`)
  if (s.state.pending.length > 0) return { ...base, status: 'unavailable' }
  const { turns, coverage, deadline } = await projectHistoricalTurns(
    walletDir,
    projectId,
    candidates,
    s.state,
    policy.policy.automaticLineage === 'registry-v1',
  )
  const topic: TopicSelection | undefined =
    query === undefined ? undefined : { matches: ownerTopic(query), ids: [] }
  const claims = await currentOwnerClaims(walletDir, projectId, s.state, topic)
  if ((await readLifecycleEpoch(walletDir)) !== base.epoch)
    return { ...base, status: 'unavailable' }
  return {
    ...base,
    status: 'ready',
    turns,
    claims,
    ...(topic ? { matchingClaimIds: topic.ids } : {}),
    omitted: candidates.length - turns.length,
    automaticLineage: coverage,
    validUntil: Number.isFinite(deadline) ? new Date(deadline).toISOString() : null,
  }
}

/** Local owner recovery/status surface; never returns server paths or internal plans. */
export async function readLifecycleOperation(
  walletDir: string,
  id: string,
): Promise<{
  preview: LifecyclePreview
  status: 'prepared' | 'applying' | 'complete'
  receipt: LifecycleReceipt | null
}> {
  return withWalletWriteLock(walletDir, async () => {
    const plan = await loadPlan(walletDir, id)
    const s = await snapshot(walletDir)
    validateOperationState(plan, s)
    const { state } = s
    return {
      preview: plan.preview,
      status: plan.status,
      receipt:
        plan.status === 'prepared'
          ? null
          : plan.status === 'complete'
            ? receipt(plan, true)
            : receipt(plan, false, 'operation_incomplete', confirmedSuppressions(plan, state)),
    }
  })
}

/** Recovery inventory, not draft history. Never applies, repairs or clears an operation. */
export async function listPendingLifecycleOperations(walletDir: string): Promise<string[]> {
  return withWalletWriteLock(walletDir, async () => {
    const stateSnapshot = await snapshot(walletDir)
    return (await operationInventory(walletDir, stateSnapshot)).pendingIds
  })
}
