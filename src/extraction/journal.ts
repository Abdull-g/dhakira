// The runner's canonical journal schema. Pure inspection only; no I/O/replay/models.

import {
  type AutomaticLineage,
  boundLineageJournal,
  matchesAutomaticFactLineage,
  type ProcessingStamp,
  parseAutomaticLineage,
  validProcessingStamp,
} from '../store/canonical-processing-codecs.js'
import { assertFactId, factVersion, parseCanonicalFact } from '../store/canonical-record-codecs.js'
import {
  type ProjectDocumentReceipt,
  projectDocumentKey,
  projectDocumentSettled,
  validProjectDocumentReceipt,
} from '../synthesis/project-receipt.js'
import type { ScoredFact, UpdateAction } from './types.js'

export interface PlannedAction {
  decision: UpdateAction
  operationId: string
  replacement?: { id: string; content: string }
  applied: boolean
}

export interface DerivedFollowUp {
  version: 1
  /** Existing base APIs acknowledged; profile ok is NOT verified-profile proof.
   * Document-only retry must not repeat model work already acknowledged here. */
  baseRefreshedAt?: string
  projectDocumentAttemptedAt?: string
  /** Persisted fairness counter; wall-clock rollback must not starve later projects. */
  projectDocumentAttempts?: number
  projectDocument?: ProjectDocumentReceipt
}

export interface SessionJournal {
  processingPrivacy?: ProcessingStamp
  /** Absent only on old journals: unknown, never silently backfilled. */
  automaticLineage?: AutomaticLineage
  version: 1
  id: string
  sourceDigest: string
  memberIds: string[]
  projectId: string
  timestamp: string
  facts: ScoredFact[]
  summaryUpdate: string
  actions: PlannedAction[]
  completedAt: string | null
  /** Legacy: index/profile refreshed and project regeneration ATTEMPTED, not verified. */
  followUpAt?: string
  /** Additive proof, never synthesized for historical followUpAt-only journals. */
  derivedFollowUp?: DerivedFollowUp
}

function validJournalFact(value: unknown): value is ScoredFact {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const fact = value as ScoredFact
  return (
    typeof fact.text === 'string' &&
    fact.text.trim().length > 0 &&
    ['IDENTITY', 'PREFERENCE', 'CONTEXT', 'RELATIONSHIP', 'SKILL', 'EVENT'].includes(
      fact.category,
    ) &&
    ['HIGH', 'MEDIUM', 'LOW'].includes(fact.confidence) &&
    !!fact.salience &&
    Number.isFinite(fact.salience.score) &&
    ['core', 'standard', 'trivia'].includes(fact.salience.tier)
  )
}

function validJournalTarget(value: unknown, projectId: string): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const target = value as import('./types.js').FactAuthorization
  if (
    typeof target.id !== 'string' ||
    target.projectId !== projectId ||
    typeof target.version !== 'string' ||
    !/^[a-f0-9]{64}$/.test(target.version)
  )
    return false
  assertFactId(target.id)
  return true
}

function validReplacement(plan: PlannedAction, journal: SessionJournal, index: number): boolean {
  const replacement = plan.replacement
  const fact = journal.facts[index]
  if (
    !replacement ||
    replacement.id !== `mem_${plan.operationId.slice(0, 32)}` ||
    typeof replacement.content !== 'string'
  )
    return false
  const record = parseCanonicalFact(replacement.id, replacement.content)
  const fm = record.metadata
  if (
    record.projectId !== journal.projectId ||
    record.text !== fact.text.trim() ||
    fm.source !== journal.id ||
    fm.operationId !== plan.operationId ||
    !matchesAutomaticFactLineage(fm.automaticLineage, journal)
  )
    return false
  if (
    fm.category !== fact.category ||
    fm.confidence !== fact.confidence ||
    fm.salienceScore !== fact.salience.score ||
    fm.salienceTier !== fact.salience.tier
  )
    return false
  if (
    fm.invalidatedAt !== null ||
    fm.forgottenAt !== undefined ||
    fm.authority === 'owner-confirmed'
  )
    return false
  const action = plan.decision
  return action.action === 'ADD'
    ? fm.supersedes === undefined
    : action.action !== 'NOOP' && fm.supersedes === action.targetId
}

export function validJournalAction(
  value: unknown,
  journal: SessionJournal,
  index: number,
): boolean {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const plan = value as PlannedAction
    if (typeof plan.applied !== 'boolean' || plan.operationId !== operationIdentity(journal, index))
      return false
    const action = plan.decision
    if (!action || !['ADD', 'UPDATE', 'INVALIDATE', 'NOOP'].includes(action.action)) return false
    if (action.action === 'NOOP')
      return (
        typeof action.reason === 'string' &&
        validJournalTarget(action.target, journal.projectId) &&
        plan.replacement === undefined
      )
    const fact = journal.facts[index]
    if (
      !action.fact ||
      action.fact.text !== fact.text ||
      action.fact.category !== fact.category ||
      action.fact.confidence !== fact.confidence
    )
      return false
    if (
      action.action !== 'ADD' &&
      (!validJournalTarget(action.target, journal.projectId) ||
        action.targetId !== action.target.id)
    )
      return false
    return validReplacement(plan, journal, index)
  } catch {
    return false
  }
}

function validateJournalLineage(journal: SessionJournal): void {
  if (journal?.automaticLineage === undefined) return
  parseAutomaticLineage(journal.automaticLineage)
  boundLineageJournal(journal)
}

/** The no-change exception belongs to completed canonical actions, not a
 * generator's label, caller boolean, or relative ordering of timestamps. */
export function completedWithoutProjectChange(journal: SessionJournal): boolean {
  return (
    typeof journal.completedAt === 'string' &&
    Array.isArray(journal.facts) &&
    Array.isArray(journal.actions) &&
    journal.actions.length === journal.facts.length &&
    journal.actions.every((action) => action.applied === true && action.decision.action === 'NOOP')
  )
}

function validJournalDocumentReceipt(
  value: unknown,
  journal: SessionJournal,
): value is ProjectDocumentReceipt {
  if (validProjectDocumentReceipt(value, journal.projectId)) return true
  if (
    !completedWithoutProjectChange(journal) ||
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value)
  )
    return false
  const receipt = value as ProjectDocumentReceipt
  return (
    Object.keys(receipt).every((key) => ['projectKey', 'status', 'diagnosticCode'].includes(key)) &&
    receipt.projectKey === projectDocumentKey(journal.projectId) &&
    receipt.status === 'not-applicable' &&
    receipt.diagnosticCode === 'PROJECT_DOC_NO_CHANGE'
  )
}

function validDerivedFollowUp(journal: SessionJournal): boolean {
  const value = journal.derivedFollowUp
  if (value === undefined) return true // old attempt-only evidence stays old
  // No additive follow-up is authoritative before the canonical journal commit.
  // Reject contradictory metadata; replay must not inherit a pre-commit base skip.
  if (journal.completedAt === null) return false
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1)
    return false
  if (
    Object.keys(value).some(
      (key) =>
        ![
          'version',
          'baseRefreshedAt',
          'projectDocumentAttemptedAt',
          'projectDocumentAttempts',
          'projectDocument',
        ].includes(key),
    )
  )
    return false
  for (const date of [value.baseRefreshedAt, value.projectDocumentAttemptedAt])
    if (date !== undefined && (typeof date !== 'string' || !Number.isFinite(Date.parse(date))))
      return false
  if (
    value.projectDocumentAttempts !== undefined &&
    (!Number.isSafeInteger(value.projectDocumentAttempts) || value.projectDocumentAttempts < 1)
  )
    return false
  if ((value.projectDocument === undefined) !== (value.projectDocumentAttemptedAt === undefined))
    return false
  if (
    value.projectDocument !== undefined &&
    !validJournalDocumentReceipt(value.projectDocument, journal)
  )
    return false
  return (
    !journal.followUpAt ||
    (!!value.baseRefreshedAt &&
      !!value.projectDocument &&
      projectDocumentSettled(value.projectDocument))
  )
}

export function parseExtractionJournal(text: string, name: string): SessionJournal {
  if (!/^[a-f0-9]{64}\.json$/.test(name)) throw new Error('Invalid extraction journal filename')
  const j = JSON.parse(text) as SessionJournal
  validateJournalLineage(j)
  if (j.processingPrivacy !== undefined && validProcessingStamp(j.processingPrivacy)) {
    const sources = j.processingPrivacy.sources
    if (
      sources.some((source) => source.projectId !== j.projectId) ||
      (sources.length > 0 &&
        (!j.automaticLineage ||
          sources.length !== j.automaticLineage.captureSources.length ||
          sources.some(
            (source) =>
              !j.automaticLineage?.captureSources.some(
                (ref) =>
                  ref.eventId === source.eventId &&
                  ref.planHash === source.planHash &&
                  ref.archiveId === source.archiveId,
              ),
          )))
    )
      throw new Error('Invalid extraction privacy source binding')
  }
  if (
    !j ||
    j.version !== 1 ||
    (j.processingPrivacy !== undefined && !validProcessingStamp(j.processingPrivacy)) ||
    typeof j.id !== 'string' ||
    name !== `${factVersion(j.id)}.json` ||
    typeof j.projectId !== 'string' ||
    !j.projectId.trim() ||
    typeof j.summaryUpdate !== 'string' ||
    typeof j.sourceDigest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(j.sourceDigest) ||
    (j.followUpAt !== undefined &&
      (typeof j.followUpAt !== 'string' || !Number.isFinite(new Date(j.followUpAt).getTime()))) ||
    !Array.isArray(j.memberIds) ||
    j.memberIds.some((id) => typeof id !== 'string') ||
    !Array.isArray(j.facts) ||
    !Array.isArray(j.actions) ||
    !j.facts.every(validJournalFact) ||
    !j.actions.every((action, index) => validJournalAction(action, j, index)) ||
    j.actions.length > j.facts.length ||
    !Number.isFinite(new Date(j.timestamp).getTime()) ||
    (j.completedAt !== null &&
      (typeof j.completedAt !== 'string' ||
        !Number.isFinite(new Date(j.completedAt).getTime()) ||
        j.actions.length !== j.facts.length ||
        j.actions.some((a) => !a.applied))) ||
    // Receipt applicability is evaluated only after canonical action validation.
    !validDerivedFollowUp(j)
  ) {
    throw new Error('Invalid extraction journal')
  }
  return j
}

export function operationIdentity(journal: SessionJournal, index: number): string {
  return factVersion(`${journal.id}:${journal.sourceDigest}:${index}`)
}
