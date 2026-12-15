import type { QMDStore } from '@tobilu/qmd'
import { describe, expect, it, vi } from 'vitest'
import { getDefaults } from '../../src/config/defaults.ts'
import { recallOnce } from '../../src/recall.ts'
import {
  MAX_RECALL_QUERY_CHARS,
  MAX_SEARCH_RESULTS,
  normalizeRecallQuery,
} from '../../src/retrieval/query.ts'
import { searchTurns } from '../../src/retrieval/search.ts'

function store() {
  return { search: vi.fn(), searchLex: vi.fn() } as unknown as QMDStore
}
describe('bounded query admission, not silent truncation', () => {
  it('preserves a bounded multilingual query and rejects overlong input without truncating it', () => {
    expect(normalizeRecallQuery('  ذاكرة 🐪  ')).toBe('ذاكرة 🐪')
    expect(normalizeRecallQuery('a'.repeat(MAX_RECALL_QUERY_CHARS))).toHaveLength(
      MAX_RECALL_QUERY_CHARS,
    )
    expect(normalizeRecallQuery('a'.repeat(MAX_RECALL_QUERY_CHARS + 1))).toBeNull()
    expect(normalizeRecallQuery(`${' '.repeat(MAX_RECALL_QUERY_CHARS)}a`)).toBeNull()
  })
  it.each([
    null,
    undefined,
    '',
    '   ',
    [],
    {},
    123,
  ])('rejects a malformed query before search: %j', async (query) => {
    const s = store()
    const result = await searchTurns(s, { query: query as string })
    expect(result.ok).toBe(false)
    expect(s.search).not.toHaveBeenCalled()
    expect(s.searchLex).not.toHaveBeenCalled()
  })
  it.each([
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    MAX_SEARCH_RESULTS + 1,
  ])('rejects unbounded or invalid candidate count %s', async (limit) => {
    const s = store()
    expect((await searchTurns(s, { query: 'bounded query', limit })).ok).toBe(false)
    expect(s.search).not.toHaveBeenCalled()
    expect(s.searchLex).not.toHaveBeenCalled()
  })
  it('returns an empty zero-limit result without starting a backend job', async () => {
    const s = store()
    expect(await searchTurns(s, { query: 'bounded query', limit: 0 })).toEqual({
      ok: true,
      value: [],
    })
    expect(s.search).not.toHaveBeenCalled()
  })
  it('validates core recall before project resolution, wallet reads or a backend job', async () => {
    const s = store()
    const config = getDefaults()
    config.walletDir = '/synthetic-not-a-wallet-query-must-not-open'
    const resolveProjectId = vi.fn(async () => {
      throw new Error('must not resolve')
    })
    const result = await recallOnce(
      { store: s, config, resolveProjectId },
      {
        query: 'x'.repeat(MAX_RECALL_QUERY_CHARS + 1),
        normalized: { messages: [] },
      },
    )
    expect(result.reason).toBe('invalid_query')
    expect(result.text).toBeNull()
    expect(resolveProjectId).not.toHaveBeenCalled()
    expect(s.search).not.toHaveBeenCalled()
    expect(s.searchLex).not.toHaveBeenCalled()
  })
})
