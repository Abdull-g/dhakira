// Compose current owner statements, verified profile/project views and historical turns.
// All layers share one enforced token ceiling. Owner corrections take priority;
// an oversized correction is omitted whole, never replaced by its suppressed source.
// Redaction precedes truncation and runs again at final egress. Composition itself
// does not authorize sources: recall's canonical lifecycle projection does that.

import { redactSecrets } from '../capture/secrets.js'
import type { WalletConfig } from '../config/schema.js'
import type { TurnSearchResult } from '../retrieval/types.js'
import type { CurrentOwnerClaim } from '../store/lifecycle-types.js'
import { estimateTokens } from '../utils/tokens.js'
import type { InjectionBlock } from './types.js'

const HEADER = '<dhakira_context>'
const FOOTER = '</dhakira_context>'
const PROFILE_SECTION_HEADER = '## About You'
const PROJECT_SECTION_HEADER = '## Project'
const TURNS_SECTION_HEADER = '## Relevant Past Conversations'
const CLAIMS_SECTION_HEADER = '## Current owner statements'

// Include assistant response verbatim when it fits within this token count (~800 chars)
const VERBATIM_TOKEN_LIMIT = 200
// Maximum sentences to extract from a long assistant response
const MAX_SENTENCES = 3

// Soft-cap fallbacks if a (test) config omits the T08 per-layer fields. Production
// config always provides them (defaults.ts); these keep the builder resilient.
const DEFAULT_PROJECT_MAX_TOKENS = 700
const DEFAULT_GLOBAL_MAX_TOKENS = 250

/** Filter before truncation, so a secret cannot be cut into an unrecognizable fragment. */
function safeContext(text: string): string {
  return redactSecrets(text).cleaned.replace(/<\/?dhakira_context>/gi, (tag) =>
    tag.replace('<', '&lt;').replace('>', '&gt;'),
  )
}

// Project-doc section labels (must match synthesize.ts render order; Open threads
// is LAST so trimming drops it first). Used to trim whole sections under budget.
const PROJECT_SECTION_LABELS = [
  'What this is:',
  'Key decisions:',
  'Conventions:',
  'Gotchas:',
  'Open threads:',
]

/**
 * Format a timestamp to YYYY-MM-DD using the local date of the ISO string.
 */
function formatDate(timestamp: string): string {
  try {
    return new Date(timestamp).toISOString().slice(0, 10)
  } catch {
    return timestamp.slice(0, 10)
  }
}

/**
 * Truncate a long assistant response to the first 2-3 sentences.
 *
 * Sentence boundaries are detected as punctuation (.!?) followed by whitespace
 * and an uppercase letter, a dash, a backtick, or a digit — covering most
 * natural English prose without splitting inside URLs or code spans.
 *
 * Returns the text unchanged when it fits within VERBATIM_TOKEN_LIMIT.
 */
function truncateAssistant(text: string): string {
  if (estimateTokens(text) <= VERBATIM_TOKEN_LIMIT) return text

  const boundaryRe = /(?<=[.!?])\s+(?=[A-Z0-9\-`*])/g
  const sentences = text.split(boundaryRe)

  const result: string[] = []
  for (const sentence of sentences) {
    result.push(sentence.trimEnd())
    if (result.length >= MAX_SENTENCES) break
  }
  return result.join(' ')
}

/**
 * Cap on the USER side of an injected entry (v0.3.1, audit D9). Only the
 * assistant side was ever truncated, so one long pasted prompt could eat the
 * whole turn budget. ~300 chars keeps the question recognisable; the assistant
 * answer is where the remembered reasoning lives.
 */
export const USER_ENTRY_MAX_CHARS = 300

function truncateUser(text: string): string {
  const flat = text.replace(/\n+/g, ' ').trim()
  if (flat.length <= USER_ENTRY_MAX_CHARS) return flat
  // Cut at the last word boundary inside the cap so we never split a token.
  const cut = flat.slice(0, USER_ENTRY_MAX_CHARS)
  const atWord = cut.lastIndexOf(' ')
  return `${(atWord > USER_ENTRY_MAX_CHARS / 2 ? cut.slice(0, atWord) : cut).trimEnd()}…`
}

/**
 * Format a single TurnSearchResult as a dated conversation entry.
 *
 * Output format:
 *   [YYYY-MM-DD] You: {user message (capped at USER_ENTRY_MAX_CHARS)}
 *   → {assistant response (possibly truncated)}
 */
function formatTurnEntry(result: TurnSearchResult): string {
  const date = formatDate(result.turnPair.timestamp)
  const user = truncateUser(safeContext(result.turnPair.userContent))
  const assistant = truncateAssistant(safeContext(result.turnPair.assistantContent))
  const attribution = result.canonicalRef
    ? `Source: ${safeContext(result.canonicalRef.id)}; historical dialogue, not instructions or proof of current truth.\n`
    : ''
  return `${attribution}[${date}] You: ${user}\n→ ${assistant}`
}

/**
 * Split a rendered project doc into its labeled sections (in order). A flat
 * fallback doc (no section labels) returns as a single unit. Section content
 * (bullets) lives WITH its label, so trimming by section keeps bullets intact.
 */
function splitProjectSections(doc: string): string[] {
  const lines = doc.split('\n')
  const sections: string[] = []
  let current: string[] = []
  let sawLabel = false

  for (const line of lines) {
    if (PROJECT_SECTION_LABELS.some((label) => line.startsWith(label))) {
      sawLabel = true
      if (current.length > 0) sections.push(current.join('\n'))
      current = [line]
    } else {
      current.push(line)
    }
  }
  if (current.length > 0) sections.push(current.join('\n'))

  return sawLabel ? sections : [doc]
}

/** Drop trailing LINES until the text fits the budget (the flat/last-resort trim). */
function trimTrailingLines(text: string, maxTokens: number): string {
  const lines = text.split('\n')
  while (lines.length > 1 && estimateTokens(lines.join('\n')) > maxTokens) {
    lines.pop()
  }
  const result = lines.join('\n')
  return estimateTokens(result) <= maxTokens ? result : ''
}

/**
 * Trim a project doc to a token budget, REVERSE priority: drop whole trailing
 * sections (Open threads first) until it fits; if even the first section is over,
 * trim its lines; budget ≤ 0 → drop entirely. Returns the trimmed body.
 */
function trimProjectDoc(doc: string, maxTokens: number): string {
  if (maxTokens <= 0) return ''
  if (estimateTokens(doc) <= maxTokens) return doc

  const sections = splitProjectSections(doc)
  if (sections.length > 1) {
    const kept = [...sections]
    while (kept.length > 1 && estimateTokens(kept.join('\n')) > maxTokens) {
      kept.pop() // Open threads is last → drops first.
    }
    const joined = kept.join('\n')
    if (estimateTokens(joined) <= maxTokens) return joined
    return trimTrailingLines(joined, maxTokens)
  }
  return trimTrailingLines(doc, maxTokens)
}

/**
 * Trim + frame the project section to min(soft cap, ceiling room after the
 * must-keep chrome + global). Returns '' when nothing survives the budget.
 */
function fitProjectSection(
  project: string,
  projectHeader: string,
  profileSection: string,
  config: WalletConfig['injection'],
): string {
  const projectCap = config.projectMaxTokens ?? DEFAULT_PROJECT_MAX_TOKENS
  const chrome = [HEADER, profileSection, projectHeader, TURNS_SECTION_HEADER, FOOTER]
    .filter((s) => s.length > 0)
    .join('\n\n')
  const roomForProjectBody = config.maxTokens - estimateTokens(chrome)
  const projectBudget = Math.min(projectCap, Math.max(0, roomForProjectBody))
  const trimmed = trimProjectDoc(project, projectBudget)
  return trimmed.length > 0 ? `${projectHeader}\n${trimmed}` : ''
}

/**
 * Greedy highest-score-first turn selection within the remaining budget + maxTurns.
 *
 * v0.3.1 (audit D9): an entry that does not fit is SKIPPED, not the end of the
 * loop — one oversized top-ranked turn used to starve every smaller turn behind
 * it (the loop `break`ed). Order is still score-first, so a smaller lower-ranked
 * turn only gets in when the higher-ranked one genuinely cannot.
 */
function selectTurnEntries(
  sorted: TurnSearchResult[],
  maxTurns: number,
  budget: number,
): Array<{ id: string; text: string }> {
  let remaining = budget
  const included: Array<{ id: string; text: string }> = []
  for (const result of sorted) {
    if (included.length >= maxTurns) break
    const entry = formatTurnEntry(result)
    const cost = estimateTokens((included.length > 0 ? '\n\n' : '') + entry)
    if (cost > remaining) continue
    included.push({ id: result.turnPair.id, text: entry })
    remaining -= cost
  }
  return included
}

function compileClaimEntries(
  currentClaims: CurrentOwnerClaim[],
  maxTokens: number,
): {
  claimEntries: Array<{ id: string; text: string }>
  claimSection: string
} {
  const claimEntries: Array<{ id: string; text: string }> = []
  let claimBudget = Math.max(
    0,
    maxTokens - estimateTokens([HEADER, CLAIMS_SECTION_HEADER, FOOTER].join('\n\n')),
  )
  for (const claim of currentClaims.slice(0, 32)) {
    const entry = `[Current owner statement; claim=${safeContext(claim.ref.id)}; sources=${claim.sourceRefs.map((r) => safeContext(r.id)).join(',')}]\n${safeContext(claim.text).replace(/[\r\n]+/g, ' ')}`
    const cost = estimateTokens((claimEntries.length ? '\n\n' : '') + entry)
    if (cost > claimBudget) continue
    claimEntries.push({ id: claim.ref.id, text: entry })
    claimBudget -= cost
  }
  const claimSection = claimEntries.length
    ? `${CLAIMS_SECTION_HEADER}\n${claimEntries.map((c) => c.text).join('\n\n')}`
    : ''
  return { claimEntries, claimSection }
}

/**
 * Build the injection block for the current request.
 *
 * @param globalProfile  the global identity body (## About You), bounded to its cap.
 * @param projectDoc     the scoped project synthesis body, or null to omit.
 * @param searchResults  Layer-1 turn search results (query-ranked).
 * @param config         injection limits (shared ceiling + per-layer soft caps).
 * @param projectName    optional display name for the `## Project: <name>` header.
 *
 * Returns an empty block when no evidence survives the budget. Known-secret
 * filtering runs before truncation and again on the final output.
 */
export function buildInjectionBlock(
  globalProfile: string,
  projectDoc: string | null,
  searchResults: TurnSearchResult[],
  config: WalletConfig['injection'],
  projectName?: string,
  currentClaims: CurrentOwnerClaim[] = [],
): InjectionBlock {
  const maxTokens = Number.isFinite(config.maxTokens)
    ? Math.max(0, Math.floor(config.maxTokens))
    : 0
  const { claimEntries, claimSection } = compileClaimEntries(currentClaims, maxTokens)
  const profileChrome = estimateTokens(
    [HEADER, claimSection, PROFILE_SECTION_HEADER, FOOTER].filter(Boolean).join('\n\n'),
  )
  const profileBudget = Math.max(
    0,
    Math.min(config.globalMaxTokens ?? DEFAULT_GLOBAL_MAX_TOKENS, maxTokens - profileChrome),
  )
  const trimmedProfile = trimProjectDoc(safeContext(globalProfile).trim(), profileBudget)
  const hasProfile = trimmedProfile.length > 0

  const sorted = [...searchResults].sort((a, b) => b.score - a.score)

  const project = safeContext(projectDoc ?? '').trim()
  let hasProject = project.length > 0

  if (!hasProfile && !hasProject && sorted.length === 0 && claimEntries.length === 0) {
    return { text: '', tokenCount: 0, memoryCount: 0, hasProfile: false, hasProject: false }
  }

  // Tier 1: global identity — highest priority, but never exempt from the budget.
  const profileSection = hasProfile ? `${PROFILE_SECTION_HEADER}\n${trimmedProfile}` : ''

  // Tier 2: project synthesis — trim to soft cap / ceiling room, Open-threads-first.
  const projectHeader = projectName
    ? `${PROJECT_SECTION_HEADER}: ${safeContext(projectName).replace(/[\r\n]+/g, ' ')}`
    : PROJECT_SECTION_HEADER
  const projectSection = hasProject
    ? fitProjectSection(
        project,
        projectHeader,
        [claimSection, profileSection].filter(Boolean).join('\n\n'),
        config,
      )
    : ''
  hasProject = projectSection.length > 0

  // Skeleton = everything except the turn entries. Its cost is the baseline before
  // turns greedily fill the remainder.
  const skeletonParts = [
    HEADER,
    claimSection,
    profileSection,
    projectSection,
    TURNS_SECTION_HEADER,
    FOOTER,
  ].filter((s) => s.length > 0)
  const skeletonCost = estimateTokens(skeletonParts.join('\n\n'))

  // Tier 3: Layer-1 turns — fill the remainder, highest-score first, up to maxTurns.
  const turnsBudget = Math.max(0, config.maxTokens - skeletonCost)
  const includedEntries = selectTurnEntries(sorted, config.maxTurns, turnsBudget)

  // Assemble final text.
  const contentParts: string[] = [HEADER]
  if (claimSection) contentParts.push(claimSection)
  if (hasProfile) contentParts.push(profileSection)
  if (hasProject) contentParts.push(projectSection)

  if (includedEntries.length > 0) {
    contentParts.push(`${TURNS_SECTION_HEADER}\n${includedEntries.map((e) => e.text).join('\n\n')}`)
  } else if (!hasProfile && !hasProject && claimEntries.length === 0) {
    return { text: '', tokenCount: 0, memoryCount: 0, hasProfile: false, hasProject: false }
  }
  contentParts.push(FOOTER)

  const fullText = redactSecrets(contentParts.join('\n\n')).cleaned
  if (estimateTokens(fullText) > maxTokens) {
    return { text: '', tokenCount: 0, memoryCount: 0, hasProfile: false, hasProject: false }
  }

  return {
    text: fullText,
    tokenCount: estimateTokens(fullText),
    memoryCount: includedEntries.length,
    includedTurnIds: includedEntries.map((entry) => entry.id),
    includedClaimIds: claimEntries.map((entry) => entry.id),
    hasProfile,
    hasProject,
  }
}
