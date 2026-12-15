import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RawCandidate } from '../../src/retrieval/backend.ts'
import { rankCandidates } from '../../src/retrieval/ranker.ts'

const marker = 'SYNTHETIC_PRIVATE_RANKER'
let stderr = ''

beforeEach(() => {
  stderr = ''
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    return true
  })
})
afterEach(() => vi.restoreAllMocks())

function candidate(body: string, file: string): RawCandidate {
  return { score: 0.8, source: 'hybrid', body, file }
}

const validBody = [
  '---',
  'id: turn_valid',
  'sessionId: session_valid',
  'tool: synthetic',
  'timestamp: 2026-10-01T00:00:00.000Z',
  'turnIndex: 0',
  '---',
  '',
  '## User',
  `${marker}_USER`,
  '',
  '## Assistant',
  `${marker}_ASSISTANT`,
].join('\n')

describe('ranker diagnostic boundary', () => {
  it('reports an invalid candidate without its file, body or query', () => {
    const hits = rankCandidates([candidate(`${marker}_BODY`, `/${marker}_SOURCE.md`)], {
      query: `${marker}_QUERY`,
    })
    expect(hits).toEqual([])
    expect(stderr.includes(marker)).toBe(false)
    expect(stderr).toContain('"failureCode":"INVALID_TURN_CANDIDATE"')
  })

  it('does not read an invalid candidate source for diagnostics', () => {
    const readSource = vi.fn(() => {
      throw new Error('Source must not be inspected')
    })
    const raw = candidate(`${marker}_BODY`, '')
    Object.defineProperty(raw, 'file', { get: readSource })
    expect(() => rankCandidates([raw], { query: `${marker}_QUERY` })).not.toThrow()
    expect(readSource).not.toHaveBeenCalled()
    expect(stderr).toContain('INVALID_TURN_CANDIDATE')
  })

  it('preserves valid source/content results while rejecting malformed neighbors', () => {
    const source = `/${marker}_VALID_SOURCE.md`
    const hits = rankCandidates(
      [candidate(`${marker}_INVALID`, `/${marker}_BAD_SOURCE.md`), candidate(validBody, source)],
      { query: `${marker}_QUERY`, recencyBoost: 0 },
    )
    expect(hits).toHaveLength(1)
    expect(hits[0].score).toBe(0.8)
    expect(hits[0].source).toBe(source)
    expect(hits[0].turnPair.userContent).toBe(`${marker}_USER`)
    expect(hits[0].turnPair.assistantContent).toBe(`${marker}_ASSISTANT`)
    expect(stderr.includes(marker)).toBe(false)
  })
})
