// Owner lifecycle contracts. Source selection is provenance, not semantic entailment.
import type { TurnPair } from '../capture/turns.js'
import type { TurnSearchResult } from '../retrieval/types.js'

export class LifecycleError extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'LifecycleError'
  }
}

export interface LifecycleRef {
  kind: 'claim' | 'turn'
  id: string
  revision: string
}

export interface LifecycleDetail {
  ref: LifecycleRef
  projectId: string
  text: string
  state: 'current' | 'historical'
  lifecycle: 'active' | 'superseded' | 'retired' | 'expired' | 'source-suppressed'
  authority: 'owner-confirmed' | 'inferred' | 'dialogue'
  sourceRefs: LifecycleRef[]
  lineage: 'owner-selected' | 'batch-input' | 'unknown'
  timestamp: string
  /** Coverage is input membership, not a wallet-wide or entailment guarantee. */
  lineageCoverage?: 'committed' | 'mixed' | 'legacy' | 'unknown'
  supersededBy?: string
  turnPair?: TurnPair
  /** Extraction input membership only, not invented exact supporting evidence. */
  batchSourceIds?: string[]
}

export interface LifecycleListOptions {
  kind: 'claim' | 'turn'
  projectId?: string
  state?: 'current' | 'historical'
  offset?: number
  limit?: number
}

export interface LifecyclePage {
  items: LifecycleDetail[]
  total: number
  nextOffset: number | null
  truncated: boolean
}

export interface LifecycleMutationInput {
  kind: 'correct' | 'retire'
  projectId: string
  target: LifecycleRef
  sourceTurns?: LifecycleRef[]
  replacement?: string
}

export interface LifecyclePreview {
  operationId: string
  previewDigest: string
  expiresAt: string
  kind: 'correct' | 'retire'
  projectId: string
  target: LifecycleRef
  sourceTurns: LifecycleRef[]
  replacement?: string
  warnings: string[]
}

export interface LifecycleReceipt {
  operationId: string
  state: 'complete' | 'partial'
  durable: boolean
  index: 'rebuild-pending'
  derived: 'omitted'
  replacementId?: string
  suppressedTurnIds: string[]
  errorCode?: string
}

export interface CurrentOwnerClaim {
  ref: LifecycleRef
  text: string
  sourceRefs: LifecycleRef[]
  authority: 'owner-confirmed'
  lineage: 'owner-selected'
  timestamp: string
  /** Read-time deadline; null/absent means no automatic age expiry. */
  validUntil?: string | null
}

export interface RecallProjection {
  status: 'ready' | 'needs-review' | 'scope-unknown' | 'unavailable'
  epoch: string
  policyRevision: string | null
  /** Separate owner privacy domain; null on local inspection without recall authority. */
  privacyRevision?: string | null
  turns: TurnSearchResult[]
  claims: CurrentOwnerClaim[]
  /** Advisory selection from this query only; all claims remain subject to validation. */
  matchingClaimIds?: string[]
  omitted: number
  /** Earliest inferred source dependency deadline; final recall must recheck it. */
  validUntil?: string | null
  automaticLineage?: {
    managed: number
    unmanaged: number
    omitted: number
    legacyCoverage: 'unknown'
  }
}

export type PolicyState =
  | { status: 'needs-review'; revision: null; reason: 'missing' | 'invalid' }
  | { status: 'ready'; revision: string; policy: VerifiedPolicy }

export interface VerifiedPolicy {
  schemaVersion: 1
  mode: 'same-project'
  legacyGlobal: 'inspect-only'
  /** Missing on old policies: explicit unmanaged compatibility, not implicit rollout. */
  automaticLineage?: 'registry-v1'
  initializedAt: string
}
