import { describe, expect, it } from 'vitest'
import { formatTurnPair, type TurnPair } from '../../src/capture/turns.js'
import { rankCandidates } from '../../src/retrieval/ranker.js'

const original: TurnPair = {
  id: 'turn_first',
  userContent: 'ما موعد إطلاق المتجر؟',
  assistantContent: 'الثلاثاء بعد انتهاء المراجعة.',
  sessionId: 'native_session',
  tool: 'claude-code',
  projectId: 'tag:alpha',
  contextFingerprint: 'default',
  timestamp: '2026-12-01T00:00:00Z',
  turnIndex: 0,
}

function hits(a: Partial<TurnPair>, b: Partial<TurnPair>) {
  const turns = [
    { ...original, ...a },
    { ...original, ...b, id: 'turn_second', turnIndex: 1 },
  ]
  return rankCandidates(
    turns.map((pair, index) => ({
      body: formatTurnPair(pair),
      file: `turn${index}.md`,
      score: index === 0 ? 0.7 : 0.9,
    })),
    { query: 'example', recencyBoost: 0 },
  ).map((r) => r.turnPair.id)
}

describe('retrieval display deduplication', () => {
  it.each([
    ['Arabic', 'متى نطلق المتجر؟', 'الثلاثاء.', 'أين نخزن الفواتير؟', 'داخل الجهاز.'],
    ['Arabic and shared ASCII', 'متى نطلق Atlas؟', 'الثلاثاء.', 'لماذا توقف Atlas؟', 'عطل.'],
    ['diacritics', 'Atlas', 'عَلَم', 'Atlas', 'عِلْم'],
    ['role boundaries', 'Use PostgreSQL', 'not SQLite', 'Use', 'PostgreSQL not SQLite'],
    [
      'relation reversal',
      'Which process?',
      'Atlas calls Iris',
      'Which process?',
      'Iris calls Atlas',
    ],
    [
      'negation',
      'For this private workspace after every session has closed and the local cache has been saved',
      'Upload the reports automatically.',
      'For this private workspace after every session has closed and the local cache has been saved',
      'Do not upload the reports automatically.',
    ],
    ['punctuation', '؟؟', '…', '؟', '!'],
  ])('does not discard distinct exchanges: %s', (_label, user, assistant, otherUser, otherAssistant) => {
    expect(
      hits(
        { userContent: user, assistantContent: assistant },
        { userContent: otherUser, assistantContent: otherAssistant },
      ),
    ).toEqual(['turn_second', 'turn_first'])
  })
  it('only collapses canonical repeats, keeping the best-scoring record', () => {
    expect(hits({}, {})).toEqual(['turn_second'])
    expect(hits({ userContent: 'Café' }, { userContent: 'Cafe\u0301' })).toEqual(['turn_second'])
  })
  it.each([
    { tool: 'codex' },
    { projectId: 'tag:beta' },
    { sessionId: 'elsewhere' },
  ])('keeps identical text under distinct provenance: %o', (other) => {
    expect(hits({}, other)).toEqual(['turn_second', 'turn_first'])
  })
})
