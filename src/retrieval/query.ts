// Admission bounds, not a relevance truncation policy or a hardware benchmark.
// Overlong queries fail explicitly rather than silently changing their meaning.
export const MAX_RECALL_QUERY_CHARS = 16_384
export const MAX_SEARCH_RESULTS = 128
export function normalizeRecallQuery(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_RECALL_QUERY_CHARS) return null
  const query = value.trim()
  return query.length === 0 ? null : query
}
export function validSearchLimit(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_SEARCH_RESULTS
  )
}

// Topic evidence, not semantic equivalence. A question word, generic action or
// a redaction marker alone should not select an owner correction.
const generic = new Set(
  `an as at be by do go he if in is it me my no of on or so to up us we am
   the and are was were have has had here that this with there their then when where
   what how why which who whose would could should from about your our you they its
   does did can for into now not still any because also just after before please help
   use used using want need make give show tell recommend choose chose chosen decide
   decided decision project current owner statement redacted source sources again explain remember
   هذا هذه ذلك التي الذي كيف لماذا متى أين هل كان عند على عن في إلى من ما هو هي مع`.split(/\s+/),
)

// Preserve compounds for the content check. The vendor's prefix grammar
// removes the separator from the query but splits it in the indexed text.
function terms(text: string): string[] {
  return (
    text
      .normalize('NFC')
      .toLowerCase()
      .match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:[-_][\p{L}\p{N}][\p{L}\p{M}\p{N}]*)*/gu) ?? []
  )
}

function topicTerms(query: string): string[] {
  const words = terms(query).filter(
    (word) => !generic.has(word) && (word.length > 1 || /\p{N}/u.test(word)),
  )
  return [...new Set(words)]
}

/** A number alone isn't a subject. Require two independent terms for a longer
 * question. A different ticket, batch number or compound ID is not a match. */
export function ownerTopic(
  query: string,
): (text: string, exchange?: { userContent: string; assistantContent: string }) => boolean {
  const wanted = topicTerms(query)
  if (!wanted.some((term) => /\p{L}/u.test(term))) return () => false
  const exact = wanted.filter((term) => /[\p{N}_-]/u.test(term))
  const minimum = Math.min(wanted.length, 2)
  // Apply the same strict, single-field engine-name rule to owner corrections.
  const database = wanted.includes('database') ? recallKeywords(query) : undefined
  return (text, exchange) => {
    // Pair ordinary topic words across one source and its replacement. Start
    // over on each call, never combining independent sources or corrections.
    const parts = exchange ? [text, exchange.userContent, exchange.assistantContent] : [text]
    const present = new Set<string>()
    for (const part of parts) {
      // A loose number from a different field must not turn Dock 80 into Dock 8.
      if (exact.length) present.clear()
      const bounded = part.slice(0, MAX_RECALL_QUERY_CHARS)
      if (database?.matches(bounded)) return true
      for (const term of terms(bounded)) present.add(term)
      if (!exact.every((term) => present.has(term))) continue
      let matched = 0
      for (const term of wanted) if (present.has(term) && ++matched === minimum) return true
    }
    return false
  }
}

// Category names are often absent from decisions (e.g. “we chose SQLite”).
// Expand only with an exact compound identifier, and still require evidence
// of the category in the dialogue. An ID alone cannot substitute for a topic.
const databaseNames = ['sqlite', 'postgres', 'postgresql', 'mysql', 'mariadb', 'mongodb', 'duckdb']

/** One bounded lexical plan, never model input. Keep quoted and exclusion
 * syntax intact. Reject prefix/metadata coincidences using both dialogue roles. */
export function recallKeywords(
  query: string,
): { query: string; matches: (text: string) => boolean } | undefined {
  if (
    query.length > 512 ||
    /["\n\r]|(?:^|\s)-|\b(?:not|never|except|without|no)\b|n['’]t\b/iu.test(query)
  )
    return
  const wanted = topicTerms(query)
  if (
    !wanted.some((term) => /\p{L}/u.test(term)) ||
    wanted.length > 8 ||
    (wanted.length < 2 && !wanted.some((term) => /[-_]/u.test(term)))
  )
    return
  const namedDatabase =
    wanted.includes('database') &&
    wanted.some((word) => /[-_]/u.test(word) && /\p{N}/u.test(word) && /\p{L}/u.test(word))
  const required = namedDatabase ? wanted.filter((word) => word !== 'database') : wanted
  const lexical = required.join(' ').replace(/[_-]/g, ' ')
  if (lexical === query.toLowerCase() && !/\p{N}/u.test(lexical)) return
  return {
    query: lexical,
    matches(text) {
      const present = new Set(terms(text))
      if (
        namedDatabase &&
        !present.has('database') &&
        !databaseNames.some((name) => present.has(name))
      )
        return false
      return required.every((term) => present.has(term))
    },
  }
}
