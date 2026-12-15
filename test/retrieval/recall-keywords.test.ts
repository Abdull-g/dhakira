import type { QMDStore } from '@tobilu/qmd'
import { describe, expect, it, vi } from 'vitest'
import { ownerTopic } from '../../src/retrieval/query.js'
import { searchTurns } from '../../src/retrieval/search.js'

const prompt = 'Which ferry did we choose for Juniper-47, why, and what’s the source?'
const text = 'The amber ferry for Juniper-47 stops at Dock 8.'
const projectId = 'explicit:harbor'
function result(id: string, content: string) {
  return {
    filepath: `qmd://turns/${id}.md`,
    score: 1,
    body: `---\nid: turn_${id}\nsessionId: ${id}\nturnIndex: 0\ntool: codex\ntimestamp: 2026-10-01T12:00:00Z\nprojectId: ${projectId}\n---\n\n## User\n${content}\n\n## Assistant\nNoted.\n`,
  }
}
function prepare() {
  const search = vi.fn(async (_options: unknown) => [])
  const searchLex = vi.fn(async (query: string) =>
    query === 'ferry juniper 47'
      ? [
          result('right', text),
          result('prefix', 'The ferry for Juniper-470.'),
          result('ferry-Juniper-47', 'A recipe for soup.'),
          result('split', 'Ferry to Juniper. Capacity: 47.'),
        ]
      : [],
  )
  const store = { search, searchLex } as unknown as QMDStore
  return { store, search, searchLex }
}

describe('natural-language lexical recall only', () => {
  it('keeps the full hybrid question; one lexical query must match the actual exchange, not metadata or a near ID', async () => {
    const { store, search, searchLex } = prepare()
    const result = await searchTurns(store, { query: prompt, projectId, forRecall: true })
    expect(search.mock.calls[0]?.[0]).toMatchObject({ query: prompt })
    expect(searchLex).toHaveBeenCalledExactlyOnceWith('ferry juniper 47', expect.any(Object))
    expect(result.ok && result.value.map((r) => r.turnPair.id)).toEqual(['turn_right'])
  })
  it('does not let a numeric prefix select a different numbered subject', async () => {
    const searchLex = vi.fn(async () => [result('wrong', 'Dock 80'), result('right', 'Dock 8')])
    const store = { search: async () => [], searchLex } as unknown as QMDStore
    const hits = await searchTurns(store, { query: 'Dock 8', forRecall: true })
    expect(hits.ok && hits.value.map((r) => r.turnPair.id)).toEqual(['turn_right'])
  })
  it('a rejected metadata hit cannot set the relevance floor for the real source', async () => {
    const store = {
      search: async () => [],
      searchLex: async () => [
        result('ferry-Juniper-47', 'Unrelated pizza menu.'),
        { ...result('right', text), score: 0.01 },
      ],
    } as unknown as QMDStore
    const hits = await searchTurns(store, { query: prompt, forRecall: true })
    expect(hits.ok && hits.value.map((r) => r.turnPair.id)).toEqual(['turn_right'])
  })
  it('does not splice identifiers between fields or words between separate source calls', () => {
    expect(
      ownerTopic('Dock 8')('Dock 80', { userContent: '8 passengers', assistantContent: 'Yes' }),
    ).toBe(false)
    const matches = ownerTopic('database transactions')
    expect(matches('PostgreSQL', { userContent: 'database', assistantContent: 'Yes' })).toBe(false)
    expect(matches('PostgreSQL', { userContent: 'transactions', assistantContent: 'Yes' })).toBe(
      false,
    )
  })
  it('leaves literal dashboard searches alone', async () => {
    const { store, searchLex } = prepare()
    await searchTurns(store, { query: prompt })
    expect(searchLex).toHaveBeenCalledExactlyOnceWith(prompt, expect.any(Object))
  })
  it.each([
    'Find "blue boat" for Case-3',
    'Why Case-3 -boat?',
    'not Case-3 on the ferry',
    'Why should we do this?',
    'Why should we choose a boat?',
    'What about boats and ships?\nSecond line',
    `What about Case-3 ${'x'.repeat(512)}`,
  ])('does not broaden operators, weak or complex queries: %s', async (query) => {
    const { store, searchLex } = prepare()
    await searchTurns(store, { query, forRecall: true })
    expect(searchLex).toHaveBeenCalledExactlyOnceWith(query, expect.any(Object))
  })
  it.each([
    ['Why Juniper-48?', text],
    ['Which amber ferry for Juniper-470?', text],
    ['How do I get to Dock 9?', text],
    ['I need help ordering pizza', 'Keep ordering on retries in the database.'],
    ['How about websocket retries?', 'Keep ordering on retries in the database.'],
  ])('does not promote a single shared word or a different identifier: %s', (query, source) => {
    expect(ownerTopic(query)(source)).toBe(false)
  })
  it.each([
    [prompt, text],
    ['Why Juniper-47?', text],
    ['How should we handle offline thumbnails?', 'Keep offline thumbnails on this device.'],
    ['ما هو المسار الأزرق؟', 'نستخدم المسار الأزرق.'],
  ])('keeps relevant topic evidence: %s', (query, source) => {
    expect(ownerTopic(query)(source)).toBe(true)
  })
})
