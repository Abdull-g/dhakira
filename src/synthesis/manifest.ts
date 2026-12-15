// Source-backed extractive views. No model call and no mtime-only trust.
import { stat } from 'node:fs/promises'
import { parse, stringify } from 'yaml'
import { redactSecrets } from '../capture/secrets.js'
import {
  admitRecallPrivacy,
  assertRecallPrivacy,
  type RecallPrivacyContext,
  recallPrivacyState,
  refreshRecallPrivacy,
} from '../injection/privacy.js'
import {
  assertLegacyProcessing,
  assertProcessingPrivacy,
  processingRevision,
  withProcessingActivity,
  withProcessingEffect,
} from '../store/automatic-privacy.js'
import { factVersion } from '../store/fact-repository.js'
import { readCurrentOwnerClaims, readLifecycleEpoch } from '../store/lifecycle.js'
import type { CurrentOwnerClaim, LifecycleRef } from '../store/lifecycle-types.js'
import { isVerifiedProject, readVerifiedPolicy } from '../store/policy.js'
import { isWalletWriteLockError, withWalletWriteLock } from '../store/wallet-lock.js'
import { currentWalletRuntime } from '../store/wallet-runtime.js'
import { atomicWriteContained, containedPath, readContainedText } from '../utils/atomic-file.js'
import { projectDocFileName } from './project-doc.js'

export interface DerivedManifest {
  schemaVersion: 1
  kind: 'project-brief' | 'profile'
  projectId: string
  mode: 'extractive-owner-statements'
  generatedAt: string
  policyRevision: string
  /** Missing only on explicitly compatible pre-enrollment documents. */
  privacyRevision?: string
  lifecycleEpoch: string
  sources: LifecycleRef[]
  validUntil: string | null
  bodyHash: string
}
export interface VerifiedDocument {
  text: string | null
  status: 'verified' | 'missing' | 'unmanifested' | 'stale' | 'policy-needs-review' | 'unavailable'
  sourceRefs: LifecycleRef[]
  privacyRevision?: string | null
  /** Earliest canonical or manifest expiry, rechecked immediately before preparation. */
  validUntil?: string | null
}
interface DocumentProof {
  walletDir: string
  kind: DerivedManifest['kind']
  projectId: string
  rawHash: string
  privacyRevision: string
}
const proofs = new WeakMap<VerifiedDocument, DocumentProof>()
/** Only source-loaded identities can match; copied DTOs are not provenance. */
export function sameVerifiedDocument(a: VerifiedDocument, b: VerifiedDocument): boolean {
  const left = proofs.get(a),
    right = proofs.get(b)
  return !!left && !!right && JSON.stringify(left) === JSON.stringify(right)
}
function render(claims: CurrentOwnerClaim[]): string {
  return claims
    .map(
      (c) =>
        '- [Owner statement; claim=' +
        c.ref.id +
        '; sources=' +
        c.sourceRefs.map((r) => r.id).join(',') +
        '] ' +
        redactSecrets(c.text).cleaned.replace(/[\r\n]+/g, ' '),
    )
    .join('\n')
}
function documentPath(kind: DerivedManifest['kind'], projectId: string): string {
  return kind === 'profile' ? 'profile.md' : `projects/${projectDocFileName(projectId)}`
}

/** Publication and all source validation share one cooperating writer lease. */
export async function writeVerifiedDocument(
  walletDir: string,
  kind: DerivedManifest['kind'],
  projectId: string,
): Promise<VerifiedDocument> {
  const result = await withProcessingActivity(walletDir, async () => {
    // Direct exports cannot bypass the aggregate hold or provide a revision DTO.
    assertLegacyProcessing()
    return withWalletWriteLock(walletDir, () =>
      writeVerifiedDocumentOwned(walletDir, kind, projectId),
    )
  })
  return expired(result) ? omitted('stale') : result
}

function earliestDeadline(dates: Array<string | null | undefined>): string | null {
  const time = Math.min(
    ...dates.filter((date): date is string => typeof date === 'string').map(Date.parse),
  )
  return Number.isFinite(time) ? new Date(time).toISOString() : null
}
function expired(document: VerifiedDocument, now?: Date): boolean {
  return !!document.validUntil && (now?.getTime() ?? Date.now()) >= Date.parse(document.validUntil)
}

async function writeVerifiedDocumentOwned(
  walletDir: string,
  kind: DerivedManifest['kind'],
  projectId: string,
): Promise<VerifiedDocument> {
  const policy = await readVerifiedPolicy(walletDir)
  if (policy.status !== 'ready')
    return { text: null, status: 'policy-needs-review', sourceRefs: [] }
  if (kind === 'project-brief' && !isVerifiedProject(projectId))
    return { text: null, status: 'stale', sourceRefs: [] }
  const epoch = await readLifecycleEpoch(walletDir)
  // No global approval/sharing exists in this tranche. Never turn project claims into identity.
  const claims = kind === 'profile' ? [] : await readCurrentOwnerClaims(walletDir, projectId)
  const body = render(claims)
  const validUntil = earliestDeadline(claims.map((claim) => claim.validUntil))
  const manifest: DerivedManifest = {
    schemaVersion: 1,
    kind,
    projectId,
    mode: 'extractive-owner-statements',
    generatedAt: new Date().toISOString(),
    policyRevision: policy.revision,
    privacyRevision: processingRevision(),
    lifecycleEpoch: epoch,
    sources: claims.map((c) => c.ref),
    validUntil,
    bodyHash: factVersion(body),
  }
  if ((await readLifecycleEpoch(walletDir)) !== epoch)
    return { text: null, status: 'stale', sourceRefs: [] }
  // Reject known unsafe destinations before entering a publication effect. This
  // read-only check is advisory: parent creation and final containment stay in
  // the permitted atomic write, including any failure after this preflight.
  try {
    await containedPath(walletDir, documentPath(kind, projectId), false)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error
  }
  assertLegacyProcessing()
  await withProcessingEffect(walletDir, async () => {
    assertProcessingPrivacy()
    await atomicWriteContained(
      walletDir,
      documentPath(kind, projectId),
      `---\n${stringify({ dhakiraDerived: manifest }, { lineWidth: 0 })}---\n\n${body}`,
    )
  })
  assertProcessingPrivacy()
  // Validate the published representation within the same lease; later mutations
  // are checked by subsequent loaders, not claimed impossible after release.
  return loadVerifiedDocument(walletDir, kind, projectId)
}

function freshManifest(
  m: DerivedManifest,
  kind: DerivedManifest['kind'],
  projectId: string,
  policyRevision: string,
  epoch: string,
  now: Date,
): boolean {
  if (
    m.schemaVersion !== 1 ||
    m.kind !== kind ||
    m.projectId !== projectId ||
    m.mode !== 'extractive-owner-statements' ||
    m.policyRevision !== policyRevision ||
    m.lifecycleEpoch !== epoch ||
    !Array.isArray(m.sources) ||
    m.sources.length > 32
  )
    return false
  if (m.validUntil === null) return true
  return (
    typeof m.validUntil === 'string' &&
    Number.isFinite(Date.parse(m.validUntil)) &&
    now.getTime() < Date.parse(m.validUntil)
  )
}
function selectManifestClaims(
  sources: LifecycleRef[],
  current: CurrentOwnerClaim[],
): CurrentOwnerClaim[] | null {
  const byId = new Map(current.map((c) => [c.ref.id, c]))
  const selected: CurrentOwnerClaim[] = []
  const seen = new Set<string>()
  for (const ref of sources) {
    if (!ref || ref.kind !== 'claim' || typeof ref.id !== 'string' || seen.has(ref.id)) return null
    const claim = byId.get(ref.id)
    if (!claim || claim.ref.revision !== ref.revision) return null
    selected.push(claim)
    seen.add(ref.id)
  }
  return selected
}
const omitted = (status: VerifiedDocument['status']): VerifiedDocument => ({
  text: null,
  status,
  sourceRefs: [],
})
async function validateDocumentBody(
  walletDir: string,
  raw: string,
  kind: DerivedManifest['kind'],
  projectId: string,
  policyRevision: string,
  now: Date | undefined,
  privacy: RecallPrivacyContext,
): Promise<VerifiedDocument> {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n\r?\n/)
  if (!match) return omitted('unmanifested')
  const yaml = parse(match[1]) as { dhakiraDerived?: DerivedManifest } | null
  const m = yaml?.dhakiraDerived
  if (!m) return omitted('unmanifested')
  const privacyState = recallPrivacyState(privacy)
  // No enrolled aggregate generation has a proved publication lane yet. Even a
  // manually supplied current stamp cannot manufacture fresh derived authority.
  if (
    privacyState.enrolled ||
    (m.privacyRevision !== undefined && m.privacyRevision !== privacyState.revision)
  )
    return omitted('stale')
  if (
    !freshManifest(
      m,
      kind,
      projectId,
      policyRevision,
      await readLifecycleEpoch(walletDir),
      now ?? new Date(),
    )
  )
    return omitted('stale')
  const body = raw.slice(match[0].length)
  if (m.bodyHash !== factVersion(body)) return omitted('stale')
  const current = kind === 'profile' ? [] : await readCurrentOwnerClaims(walletDir, projectId)
  const selected = selectManifestClaims(m.sources, current)
  // A checksum cannot certify arbitrary prose; verify the deterministic projection itself.
  if (
    selected === null ||
    render(selected) !== body ||
    (await readLifecycleEpoch(walletDir)) !== m.lifecycleEpoch
  )
    return omitted('stale')
  const result: VerifiedDocument = {
    text: body || null,
    status: 'verified',
    sourceRefs: selected.map((c) => c.ref),
    privacyRevision: m.privacyRevision ?? null,
    validUntil: earliestDeadline([m.validUntil, ...selected.map((claim) => claim.validUntil)]),
  }
  assertRecallPrivacy(privacy)
  if (expired(result, now)) return omitted('stale')
  proofs.set(result, {
    walletDir,
    kind,
    projectId,
    rawHash: factVersion(raw),
    privacyRevision: privacyState.revision,
  })
  return result
}
/** Snapshot lease is short, fail-fast and reentrant under recall/runner. */
export async function loadVerifiedDocument(
  walletDir: string,
  kind: DerivedManifest['kind'],
  projectId: string,
  now?: Date,
  privacy?: RecallPrivacyContext,
): Promise<VerifiedDocument> {
  try {
    const owner = currentWalletRuntime()
    if (!owner) return omitted('unavailable')
    await owner.assertWallet(walletDir)
    const context =
      privacy ??
      (await admitRecallPrivacy(owner, {
        projectId,
        projectSource: 'historical',
        tool: null,
        nativeSessionId: null,
      }))
    await refreshRecallPrivacy(context, walletDir)
    if (kind !== 'profile' && recallPrivacyState(context).scope.projectId !== projectId)
      return omitted('stale')
    const result = await withWalletWriteLock(walletDir, () =>
      loadVerifiedDocumentOwned(walletDir, kind, projectId, context, now),
    )
    await refreshRecallPrivacy(context, walletDir)
    return expired(result, now) ? omitted('stale') : result
  } catch (error) {
    if (isWalletWriteLockError(error)) return omitted('unavailable')
    return omitted((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'stale')
  }
}

async function loadVerifiedDocumentOwned(
  walletDir: string,
  kind: DerivedManifest['kind'],
  projectId: string,
  privacy: RecallPrivacyContext,
  now?: Date,
): Promise<VerifiedDocument> {
  try {
    assertRecallPrivacy(privacy)
    const policy = await readVerifiedPolicy(walletDir)
    if (policy.status !== 'ready') return omitted('policy-needs-review')
    if (kind === 'project-brief' && !isVerifiedProject(projectId)) return omitted('stale')
    const path = documentPath(kind, projectId)
    if ((await stat(await containedPath(walletDir, path))).size > 256 * 1024)
      return omitted('stale')
    const raw = await readContainedText(walletDir, path)
    if (raw === null) return omitted('missing')
    return await validateDocumentBody(
      walletDir,
      raw,
      kind,
      projectId,
      policy.revision,
      now,
      privacy,
    )
  } catch (error) {
    return omitted((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'stale')
  }
}
