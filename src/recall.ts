// Dhakira — recall core
//
// The owner-authorized retrieval+composition step behind every "inject" adapter
// (proxy, Claude Code hook, MCP, file). It performs NO I/O on stdout and holds
// NO personality/verbose/first-injection state: it returns a structured result
// and the caller decides what (if anything) to print or how to deliver the text.
//
// Standing Order #7: this module imports only retrieval/injection/synthesis
// (engine layers). It must NOT import proxy or dashboard. The projectId resolver
// is INJECTED (deps.resolveProjectId) precisely so recall.ts never has to reach
// into the proxy to sniff a request. The request context it is typed against is
// a LOCAL shape (v0.3.1, audit D10) — not the proxy's NormalizedRequest — so the
// only delivery-layer import left is the allowed `NormalizedMessage` utility type.

import type { QMDStore } from '@tobilu/qmd'
import { redactSecrets } from './capture/secrets.js'
import type { WalletConfig } from './config/schema.js'
import { buildInjectionBlock } from './injection/builder.js'
import {
  admitRecallPrivacy,
  assertRecallPrivacy,
  type RecallPrivacyContext,
  recallPrivacyState,
  refreshRecallPrivacy,
  withRecallPrivacySubmission,
} from './injection/privacy.js'
import type { InjectionBlock } from './injection/types.js'
import type { NormalizedMessage } from './proxy/types.js'
import { normalizeRecallQuery } from './retrieval/query.js'
import { searchTurns } from './retrieval/search.js'
import { getStoreRuntime } from './retrieval/store.js'
import type { TurnSearchResult } from './retrieval/types.js'
import { factVersion } from './store/fact-repository.js'
import { projectRecallLifecycle, readLifecycleEpoch } from './store/lifecycle.js'
import type { RecallProjection } from './store/lifecycle-types.js'
import type { PrivacyScope } from './store/owner-privacy.js'
import { isVerifiedProject, readVerifiedPolicy } from './store/policy.js'
import { withYieldingWalletLock } from './store/capture-recall.js'
import { isWalletWriteLockError } from './store/wallet-lock.js'
import { currentWalletRuntime, type WalletRuntime } from './store/wallet-runtime.js'
import {
  loadVerifiedDocument,
  sameVerifiedDocument,
  type VerifiedDocument,
} from './synthesis/manifest.js'
import { projectDisplayName } from './synthesis/project-doc.js'

/**
 * The minimal request context an adapter may hand to recall for projectId
 * sniffing. Structurally satisfied by the proxy's NormalizedRequest (and by any
 * future adapter's shape) without the engine depending on the proxy's type.
 */
export interface RecallRequestContext {
  systemPrompt?: string | null
  messages: NormalizedMessage[]
}

export interface RecallDeps {
  store: QMDStore
  config: WalletConfig
  /** Explicit real owner for wrapped stores. Never acquires a second owner. */
  runtime?: WalletRuntime
  /** Resolver retains actual project provenance; invoked exactly once. */
  resolveScope?: (context: RecallRequestContext) => Promise<PrivacyScope>
  /**
   * Resolve a projectId from the request context (cwd sniff → git → fingerprint).
   * Injected so recall.ts stays free of proxy imports. Optional: adapters that
   * already know their project pass `input.projectId` and omit this entirely.
   */
  resolveProjectId?: (context: RecallRequestContext) => Promise<string>
}

export interface RecallInput {
  /** Retrieval query. Proxy: the last user message. Adapters: the prompt text. */
  query: string
  /** Explicit, client-resolved projectId. Takes precedence over any sniff. */
  projectId?: string
  projectSource?: PrivacyScope['projectSource']
  tool?: string | null
  nativeSessionId?: string | null
  /** Request context — used ONLY to sniff projectId when none is passed explicitly. */
  normalized?: RecallRequestContext
}

export interface RecallResult {
  /** Composed injection text, or null when there is nothing worth injecting. */
  text: string | null
  /** Included historical turns only; nonempty owner-claim-only recall has zero turns. */
  turnCount: number
  /** The projectId used for scoping (explicit → sniffed → 'global'). */
  projectId: string
  /** Wall-clock retrieval time in ms — for the caller's own telemetry/personality. */
  elapsedMs: number
  /**
   * The actually included canonical turns (not every retrieved candidate). The proxy can
   * render its verbose per-turn snippets WITHOUT re-searching and WITHOUT recall
   * doing any stdout. Adapters that only need `text` can ignore this.
   */
  turns: TurnSearchResult[]
  /** Verified mode never interprets legacy global/missing policy as consent. */
  reason?: string
  policyStatus?: 'ready' | 'needs-review'
  receipt?: {
    outcome: 'prepared' | 'empty'
    includedTurnIds: string[]
    includedClaimIds: string[]
    retrievedTurnCount: number
    outputHash: string | null
    delivery: 'unverified'
    /** Owner-control + policy digest, not a universal fact/index generation. */
    lifecycleEpoch: string
    policyRevision: string
    privacyRevision?: string | null
    derived: { profile: string; project: string }
    automaticLineage?: RecallProjection['automaticLineage']
    fallback?: 'source-expired-owner-only'
  }
}

function sameOwnerProjection(verified: RecallProjection, original: RecallProjection): boolean {
  return (
    verified.status === 'ready' &&
    verified.epoch === original.epoch &&
    verified.policyRevision === original.policyRevision &&
    verified.privacyRevision === original.privacyRevision &&
    verified.claims.length === original.claims.length &&
    verified.claims.every(
      (claim, i) =>
        claim.ref.id === original.claims[i].ref.id &&
        claim.ref.kind === original.claims[i].ref.kind &&
        claim.ref.revision === original.claims[i].ref.revision &&
        JSON.stringify(claim.sourceRefs) === JSON.stringify(original.claims[i].sourceRefs),
    )
  )
}
function sameProjection(verified: RecallProjection, original: RecallProjection): boolean {
  return (
    sameOwnerProjection(verified, original) &&
    verified.turns.length === original.turns.length &&
    verified.turns.every(
      (turn, i) =>
        turn.canonicalRef?.id === original.turns[i].canonicalRef?.id &&
        turn.canonicalRef?.revision === original.turns[i].canonicalRef?.revision,
    )
  )
}

/**
 * Resolve memory for one query and compose the injection block. No emit, flags,
 * or canonical writes. Existing retrieval/model work stays outside a short,
 * fail-fast post-search wallet lease (ephemeral lock-file I/O). Cooperating
 * writers cannot race the bounded canonical read/composition phase.
 *
 * projectId precedence: explicit `input.projectId` → sniffed from `input.normalized`
 * via `deps.resolveProjectId` → 'global'. This is what lets an adapter's
 * client-side project signal win over a server-side sniff (the cross-tool moat).
 */
export async function recallOnce(deps: RecallDeps, input: RecallInput): Promise<RecallResult> {
  const started = Date.now()
  if (deps.config.incognito)
    return { text: null, turnCount: 0, projectId: 'global', elapsedMs: 0, turns: [] }
  if (normalizeRecallQuery(input?.query) === null)
    return {
      text: null,
      turnCount: 0,
      projectId: 'global',
      elapsedMs: 0,
      turns: [],
      reason: 'invalid_query',
    }
  try {
    const storeOwner = getStoreRuntime(deps.store)
    const owner = storeOwner ?? deps.runtime ?? currentWalletRuntime()
    if (!owner || (deps.runtime && storeOwner && deps.runtime !== storeOwner))
      throw new Error('Recall owner unavailable')
    return await owner.run('read:recall', async () => {
      await owner.assertWallet(deps.config.walletDir)
      if (owner.status().phase !== 'open') throw new Error('Recall owner unavailable')
      return recallOnceOwned(deps, input, owner)
    })
  } catch {
    return {
      text: null,
      turnCount: 0,
      projectId: input.projectId ?? 'global',
      elapsedMs: Date.now() - started,
      turns: [],
      reason: 'state_unavailable',
    }
  }
}

async function resolveRecallScope(deps: RecallDeps, input: RecallInput): Promise<PrivacyScope> {
  const { projectId, projectSource, tool, nativeSessionId, normalized } = input
  const { resolveScope, resolveProjectId } = deps
  const origin = { tool: tool ?? null, nativeSessionId: nativeSessionId ?? null }
  let scope: PrivacyScope
  if (projectId !== undefined) {
    scope = { projectId, projectSource: projectSource ?? 'explicit', ...origin }
  } else if (normalized && resolveScope) {
    scope = await resolveScope(normalized)
  } else {
    const resolvedId =
      normalized && resolveProjectId ? await resolveProjectId(normalized) : 'global'
    scope = { projectId: resolvedId, projectSource: 'unknown', ...origin }
  }
  // Observe the resolver's DTO once, BEFORE validation. Neither repeated getters
  // nor mutation during the caller's await can change the admitted provenance.
  const resolved = Object.freeze({
    projectId: scope.projectId,
    projectSource: scope.projectSource,
    tool: scope.tool,
    nativeSessionId: scope.nativeSessionId,
  })
  // A proxy request has no native session identity. Never substitute generated IDs.
  if (normalized && resolved.nativeSessionId !== null) throw new Error('Invalid recall scope')
  if (resolved.nativeSessionId !== null && resolved.tool === null)
    throw new Error('Invalid recall scope')
  return resolved
}

async function recallOnceOwned(
  deps: RecallDeps,
  input: RecallInput,
  owner: WalletRuntime,
): Promise<RecallResult> {
  const t0 = Date.now()

  // Privacy belongs to the core too: SDK callers must not bypass the HTTP guard.
  if (deps.config.incognito) {
    return { text: null, turnCount: 0, projectId: 'global', elapsedMs: 0, turns: [] }
  }

  const query = normalizeRecallQuery(input?.query)
  if (query === null)
    return {
      text: null,
      turnCount: 0,
      projectId: 'global',
      elapsedMs: Date.now() - t0,
      turns: [],
      reason: 'invalid_query',
    }

  const scope = await resolveRecallScope(deps, input)
  const privacy = await admitRecallPrivacy(owner, scope)
  const projectId = recallPrivacyState(privacy).scope.projectId ?? 'global'

  const empty = (
    reason: string,
    policyStatus: 'ready' | 'needs-review' = 'ready',
  ): RecallResult => ({
    text: null,
    turnCount: 0,
    projectId,
    elapsedMs: Date.now() - t0,
    turns: [],
    reason,
    policyStatus,
  })
  const policy = await readVerifiedPolicy(deps.config.walletDir)
  assertRecallPrivacy(privacy)
  if (policy.status !== 'ready') return empty('policy_needs_review', 'needs-review')
  if (!isVerifiedProject(projectId)) return empty('scope_unknown')

  const searchResult = await searchTurns(deps.store, {
    query,
    limit: Math.min(64, Math.max(0, deps.config.injection.maxTurns) * 4),
    minScore: deps.config.injection.minRelevanceScore,
    recencyBoost: deps.config.injection.recencyBoost,
    projectId,
    scopeMode: 'only',
    forRecall: true,
  })
  await refreshRecallPrivacy(privacy, deps.config.walletDir)
  // 'only' still admits legacy global hits; the canonical projection below is stricter.
  const retrieved = searchResult.ok ? searchResult.value : []
  try {
    let prepared = await withYieldingWalletLock(owner, deps.config.walletDir, () =>
      prepareRecallSnapshot(deps, retrieved, projectId, t0, empty, privacy, query),
    )
    // Time and live incognito can change without a file writer, including during
    // asynchronous lease release. This is deliberately after the final await.
    await refreshRecallPrivacy(privacy, deps.config.walletDir)
    if (deps.config.incognito) return empty('state_changed')
    const fallback = prepared.ownerFallback
    if (Date.now() >= prepared.validUntil && fallback && Date.now() >= fallback.inferredUntil) {
      // One fresh owner-only snapshot, not another search or an unbounded retry.
      prepared = await withYieldingWalletLock(owner, deps.config.walletDir, () =>
        prepareOwnerOnlySnapshot(
          deps,
          fallback.baseline,
          retrieved.length,
          projectId,
          t0,
          empty,
          privacy,
        ),
      )
    }
    await refreshRecallPrivacy(privacy, deps.config.walletDir)
    if (deps.config.incognito || Date.now() >= prepared.validUntil) return empty('state_changed')
    prepared.result.elapsedMs = Date.now() - t0
    return retainRecallSnapshot(prepared, deps, owner, privacy)
  } catch (error) {
    return empty(snapshotFailureReason(error))
  }
}

function snapshotFailureReason(error: unknown): string {
  if (!isWalletWriteLockError(error)) return 'state_unavailable'
  if (error.code === 'WALLET_WRITE_BUSY') return 'writer_busy'
  if (error.code === 'WALLET_WRITE_CONTEXT_EXPIRED') return 'state_unavailable'
  return 'wallet_recovery_required'
}

interface RecallSnapshot {
  result: RecallResult
  validUntil: number
  ownerFallback?: { baseline: RecallProjection; inferredUntil: number }
  projection?: RecallProjection
  documents?: { profile?: VerifiedDocument; project?: VerifiedDocument }
}

type EmptyRecall = (reason: string, policyStatus?: 'ready' | 'needs-review') => RecallResult

function deadline(values: Array<string | null | undefined>): number {
  let earliest = Number.POSITIVE_INFINITY
  for (const value of values) {
    if (value === null || value === undefined) continue
    const parsed = typeof value === 'string' ? Date.parse(value) : Number.NaN
    if (!Number.isFinite(parsed)) return Number.NaN
    earliest = Math.min(earliest, parsed)
  }
  return earliest
}
function unavailableSnapshot(
  empty: EmptyRecall,
  reason: string,
  status?: 'ready' | 'needs-review',
): RecallSnapshot {
  return { result: empty(reason, status), validUntil: Number.POSITIVE_INFINITY }
}
// Reuse the original query selection on every expiry path. Never expand a
// response to all owner statements while dropping expired dialogue.
function selectedClaims(projection: RecallProjection, baseline = projection) {
  return projection.claims.filter((claim) => baseline.matchingClaimIds?.includes(claim.ref.id))
}

async function prepareOwnerOnlySnapshot(
  deps: RecallDeps,
  baseline: RecallProjection,
  retrievedCount: number,
  projectId: string,
  t0: number,
  empty: EmptyRecall,
  privacy: RecallPrivacyContext,
): Promise<RecallSnapshot> {
  assertRecallPrivacy(privacy)
  if (deps.config.incognito || baseline.claims.length === 0)
    return unavailableSnapshot(empty, 'state_changed')
  const fresh = await projectRecallLifecycle(deps.config.walletDir, projectId, [], privacy)
  assertRecallPrivacy(privacy)
  if (fresh.status === 'needs-review')
    return unavailableSnapshot(empty, 'policy_needs_review', 'needs-review')
  if (!sameOwnerProjection(fresh, baseline) || fresh.policyRevision === null)
    return unavailableSnapshot(empty, 'state_changed')
  // Never reuse the mixed block or either derived view. The owner claims have
  // their own current source checks; an expired inference is not their authority.
  const block = buildInjectionBlock(
    '',
    null,
    [],
    deps.config.injection,
    projectDisplayName(projectId),
    selectedClaims(fresh, baseline),
  )
  const verified = await projectRecallLifecycle(deps.config.walletDir, projectId, [], privacy)
  const epoch = await readLifecycleEpoch(deps.config.walletDir)
  assertRecallPrivacy(privacy)
  const validUntil = deadline(
    [...fresh.claims, ...verified.claims].map((claim) => claim.validUntil),
  )
  if (Number.isNaN(validUntil)) return unavailableSnapshot(empty, 'state_unavailable')
  if (
    !sameOwnerProjection(verified, fresh) ||
    epoch !== baseline.epoch ||
    deps.config.incognito ||
    Date.now() >= validUntil
  )
    return unavailableSnapshot(empty, 'state_changed')
  const result = resultFromBlock(
    block,
    fresh,
    retrievedCount,
    projectId,
    t0,
    fresh.policyRevision,
    { profile: 'omitted-for-owner-only-expiry', project: 'omitted-for-owner-only-expiry' },
  )
  if (result.receipt) result.receipt.fallback = 'source-expired-owner-only'
  if (result.text === null) result.reason = 'state_changed'
  return { result, validUntil, projection: fresh, documents: {} }
}

async function prepareRecallSnapshot(
  deps: RecallDeps,
  retrieved: TurnSearchResult[],
  projectId: string,
  t0: number,
  empty: EmptyRecall,
  privacy: RecallPrivacyContext,
  query: string,
): Promise<RecallSnapshot> {
  const unavailable = (reason: string, status?: 'ready' | 'needs-review'): RecallSnapshot =>
    unavailableSnapshot(empty, reason, status)
  const projection = await projectRecallLifecycle(
    deps.config.walletDir,
    projectId,
    retrieved,
    privacy,
    query,
  )
  if (projection.status === 'needs-review')
    return unavailable('policy_needs_review', 'needs-review')
  if (projection.status !== 'ready' || projection.policyRevision === null)
    return unavailable(projection.status)
  const [profile, project] = await Promise.all([
    loadVerifiedDocument(deps.config.walletDir, 'profile', 'global', undefined, privacy),
    loadVerifiedDocument(deps.config.walletDir, 'project-brief', projectId, undefined, privacy),
  ])
  assertRecallPrivacy(privacy)
  const injectionBlock = buildInjectionBlock(
    profile.text ?? '',
    // The verified project brief is an extractive copy of owner statements.
    // Inserting it here would bypass topic selection and repeat matched claims.
    null,
    projection.turns,
    deps.config.injection,
    projectDisplayName(projectId),
    selectedClaims(projection),
  )
  // All dependencies are read under the same outer lease; the repeated bounded
  // checks additionally reject a changed owner plan/source/policy in this frame.
  const verified = await projectRecallLifecycle(
    deps.config.walletDir,
    projectId,
    projection.turns,
    privacy,
  )
  const epoch = await readLifecycleEpoch(deps.config.walletDir)
  assertRecallPrivacy(privacy)
  const inferredUntil = deadline([projection.validUntil, verified.validUntil])
  const validUntil = Math.min(
    inferredUntil,
    deadline([
      ...projection.claims.map((claim) => claim.validUntil),
      ...verified.claims.map((claim) => claim.validUntil),
      profile.validUntil,
      project.validUntil,
    ]),
  )
  if (Number.isNaN(validUntil)) return unavailable('state_unavailable')
  if (
    !sameOwnerProjection(verified, projection) ||
    epoch !== projection.epoch ||
    deps.config.incognito
  )
    return unavailable('state_changed')
  if (Date.now() >= inferredUntil)
    return prepareOwnerOnlySnapshot(
      deps,
      projection,
      retrieved.length,
      projectId,
      t0,
      empty,
      privacy,
    )
  if (!sameProjection(verified, projection) || Date.now() >= validUntil)
    return unavailable('state_changed')
  return {
    result: resultFromBlock(
      injectionBlock,
      projection,
      retrieved.length,
      projectId,
      t0,
      projection.policyRevision,
      {
        profile: profile.status,
        project: project.text ? 'omitted-owner-projection' : project.status,
      },
    ),
    validUntil,
    projection,
    documents: {
      ...(injectionBlock.hasProfile ? { profile } : {}),
      // The verified brief still defines the observed project revision even
      // though its duplicate owner text is deliberately omitted from the block.
      ...(project.status === 'verified' ? { project } : {}),
    },
    ...(projection.matchingClaimIds?.length && Number.isFinite(inferredUntil)
      ? { ownerFallback: { baseline: projection, inferredUntil } }
      : {}),
  }
}

function resultFromBlock(
  injectionBlock: InjectionBlock,
  projection: RecallProjection,
  retrievedCount: number,
  projectId: string,
  t0: number,
  policyRevision: string,
  derived: { profile: string; project: string },
): RecallResult {
  const includedTurnIds = injectionBlock.includedTurnIds ?? []
  const includedClaimIds = injectionBlock.includedClaimIds ?? []
  return {
    text: injectionBlock.text || null,
    turnCount: injectionBlock.memoryCount,
    projectId,
    elapsedMs: Date.now() - t0,
    turns: projection.turns
      .filter((r) => includedTurnIds.includes(r.turnPair.id))
      .map((r) => ({
        ...r,
        turnPair: {
          ...r.turnPair,
          userContent: redactSecrets(r.turnPair.userContent).cleaned,
          assistantContent: redactSecrets(r.turnPair.assistantContent).cleaned,
        },
      })),
    policyStatus: 'ready',
    ...(injectionBlock.text ? {} : { reason: retrievedCount ? 'filtered_or_budget' : 'no_match' }),
    receipt: {
      outcome: injectionBlock.text ? 'prepared' : 'empty',
      includedTurnIds,
      includedClaimIds,
      retrievedTurnCount: retrievedCount,
      outputHash: injectionBlock.text ? factVersion(injectionBlock.text) : null,
      delivery: 'unverified',
      lifecycleEpoch: projection.epoch,
      policyRevision: policyRevision,
      privacyRevision: projection.privacyRevision ?? null,
      derived: { profile: derived.profile, project: derived.project },
      ...(projection.automaticLineage ? { automaticLineage: projection.automaticLineage } : {}),
    },
  }
}

declare const preparedRecallBrand: unique symbol
/** Opaque in-process handle. Public results and serialized receipts are not authority. */
export interface PreparedRecall {
  readonly [preparedRecallBrand]: true
}
export interface RecallSubmission<T> {
  /** Box the response promise: neither the owner activity nor canonical lease awaits it. */
  readonly response: Promise<T>
}
interface RecallProof {
  owner: WalletRuntime
  privacy: RecallPrivacyContext
  deps: RecallDeps
  mirror: WalletConfig
  snapshot: RecallSnapshot
}
const preparedResults = new WeakMap<RecallResult, PreparedRecall>()
const preparedRecalls = new WeakMap<PreparedRecall, RecallProof>()
function freezeRecall<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) freezeRecall(item)
    Object.freeze(value)
  }
  return value
}
function retainRecallSnapshot(
  snapshot: RecallSnapshot,
  deps: RecallDeps,
  owner: WalletRuntime,
  privacy: RecallPrivacyContext,
): RecallResult {
  assertRecallPrivacy(privacy)
  const result = freezeRecall(structuredClone(snapshot.result))
  if (!result.text || !snapshot.projection || !result.receipt?.outputHash) return result
  const handle = Object.freeze({}) as PreparedRecall
  // Private, independent source identities; result/receipt copies cannot alter them.
  freezeRecall(snapshot)
  preparedRecalls.set(handle, {
    owner,
    privacy,
    snapshot,
    mirror: deps.config,
    deps: {
      store: deps.store,
      runtime: owner,
      config: { ...deps.config, injection: { ...deps.config.injection } },
    },
  })
  preparedResults.set(result, handle)
  return result
}
/** Exact result identity, one extraction; no JSON/structural/caller boolean admission. */
export function takePreparedRecall(result: RecallResult): PreparedRecall | undefined {
  const handle = preparedResults.get(result)
  preparedResults.delete(result)
  return handle
}
function selectedProjection(projection: RecallProjection, result: RecallResult): RecallProjection {
  return {
    ...projection,
    turns: projection.turns.filter((t) => result.receipt?.includedTurnIds.includes(t.turnPair.id)),
    claims: projection.claims.filter((c) => result.receipt?.includedClaimIds.includes(c.ref.id)),
  }
}
async function snapshotForDelivery(proof: RecallProof): Promise<RecallSnapshot | undefined> {
  const snapshot = proof.snapshot
  if (Date.now() < snapshot.validUntil) return snapshot
  const fallback = snapshot.ownerFallback
  if (!fallback || Date.now() < fallback.inferredUntil) return undefined
  const result = snapshot.result
  const empty: EmptyRecall = (reason) => ({
    text: null,
    turnCount: 0,
    projectId: result.projectId,
    elapsedMs: 0,
    turns: [],
    reason,
  })
  return prepareOwnerOnlySnapshot(
    proof.deps,
    fallback.baseline,
    result.receipt?.retrievedTurnCount ?? 0,
    result.projectId,
    Date.now(),
    empty,
    proof.privacy,
  )
}
async function validateFinalDocuments(
  proof: RecallProof,
  snapshot: RecallSnapshot,
  deadlineAt: number,
): Promise<number | null> {
  let validUntil = deadlineAt
  for (const key of ['profile', 'project'] as const) {
    const document = snapshot.documents?.[key]
    if (!document) continue
    const current = await loadVerifiedDocument(
      proof.deps.config.walletDir,
      key === 'profile' ? 'profile' : 'project-brief',
      key === 'profile' ? 'global' : snapshot.result.projectId,
      undefined,
      proof.privacy,
    )
    assertRecallPrivacy(proof.privacy)
    if (!sameVerifiedDocument(document, current)) return null
    validUntil = Math.min(validUntil, deadline([current.validUntil]))
  }
  return validUntil
}
async function validateFinalSnapshot(
  proof: RecallProof,
  snapshot: RecallSnapshot,
): Promise<number | null> {
  if (!snapshot.result.text || !snapshot.projection || !(Date.now() < snapshot.validUntil))
    return null
  const selected = selectedProjection(snapshot.projection, snapshot.result)
  const fresh = await projectRecallLifecycle(
    proof.deps.config.walletDir,
    snapshot.result.projectId,
    selected.turns,
    proof.privacy,
  )
  assertRecallPrivacy(proof.privacy)
  const current = selectedProjection(fresh, snapshot.result)
  if (!sameProjection(current, selected)) return null
  const sourceUntil = Math.min(
    snapshot.validUntil,
    deadline([current.validUntil, ...current.claims.map((c) => c.validUntil)]),
  )
  const validUntil = await validateFinalDocuments(proof, snapshot, sourceUntil)
  await refreshRecallPrivacy(proof.privacy, proof.deps.config.walletDir)
  return validUntil !== null && !proof.mirror.incognito && Date.now() < validUntil
    ? validUntil
    : null
}
/** One attempt under the ORIGINAL owner, ticket, scope and short canonical lease.
 * No new search. Revocation never triggers fresh admission or source-expiry rescue.
 * submit MUST perform source-owned native submission synchronously and return a box.
 * Errors after submit begins propagate: silently retrying raw bytes could send twice. */
export async function withValidatedRecallDelivery<T>(
  prepared: PreparedRecall | undefined,
  submit: (result: RecallResult, privacy: RecallPrivacyContext) => RecallSubmission<T>,
): Promise<RecallSubmission<T> | undefined> {
  const proof = prepared && preparedRecalls.get(prepared)
  if (prepared) preparedRecalls.delete(prepared)
  if (!proof) return undefined
  let submitted = false
  try {
    return await proof.owner.run('recall:delivery', async () => {
      await refreshRecallPrivacy(proof.privacy, proof.deps.config.walletDir)
      if (proof.mirror.incognito) return undefined
      return withYieldingWalletLock(proof.owner, proof.deps.config.walletDir, async () => {
        assertRecallPrivacy(proof.privacy)
        const snapshot = await snapshotForDelivery(proof)
        assertRecallPrivacy(proof.privacy)
        if (!snapshot) return undefined
        const validUntil = await validateFinalSnapshot(proof, snapshot)
        if (validUntil === null) return undefined
        const freshResult = freezeRecall(structuredClone(snapshot.result))
        if (!freshResult.text || factVersion(freshResult.text) !== freshResult.receipt?.outputHash)
          return undefined
        return withRecallPrivacySubmission(proof.privacy, validUntil, () => {
          submitted = true
          const box = submit(freshResult, proof.privacy)
          // Do not return/assimilate a caller thenable from the lease callback.
          // Reading only own data descriptors cannot invoke a then/response getter.
          const response = box && Object.getOwnPropertyDescriptor(box, 'response')
          if (!response || !('value' in response) || !(response.value instanceof Promise))
            throw new Error('Recall submission must return a response-promise box')
          // Own early rejection while the canonical lease is still releasing.
          // Bypass caller then/catch accessors, never await or replace the response,
          // and make the observation reaction settle without copying its payload.
          void Promise.prototype.then.call(
            response.value,
            () => undefined,
            () => undefined,
          )
          const safe = Object.create(null) as RecallSubmission<T>
          Object.defineProperty(safe, 'response', { value: response.value, enumerable: true })
          return Object.freeze(safe)
        })
      })
    })
  } catch (error) {
    if (submitted) throw error
    return undefined
  }
}
