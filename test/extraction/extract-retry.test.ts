import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const local = vi.hoisted(() => ({ generate: vi.fn() }))
vi.mock('../../src/extraction/local-extractor.js', () => ({
  LocalLLMExtractor: class {
    generate = local.generate
  },
}))
vi.mock('../../src/extraction/profile-gen.js', () => ({ regenerateProfile: vi.fn() }))
vi.mock('../../src/store/forget.js', () => ({
  runForget: vi.fn().mockResolvedValue({ ok: true, value: {} }),
}))
vi.mock('../../src/extraction/session-reconstructor.js', async (original) => ({
  ...(await original<typeof import('../../src/extraction/session-reconstructor.js')>()),
  reconstructSessions: vi.fn(),
}))

import { extractFacts } from '../../src/extraction/extract.js'
import { runExtraction } from '../../src/extraction/runner.js'
import { reconstructSessions } from '../../src/extraction/session-reconstructor.js'
import { ModelHarness } from '../../src/harness/harness.js'

const config = {
  model: 'synthetic-local',
  apiKey: '',
  local: true,
  baseUrl: 'https://invalid.example',
}
let wallet: string
beforeEach(async () => {
  vi.clearAllMocks()
  local.generate.mockReset()
  wallet = await mkdtemp(join(tmpdir(), 'extract-retry-'))
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(wallet, { recursive: true, force: true })
})
const extract = () => extractFacts('synthetic conversation', '', '', config, 'conv_a', '2026-10-01')

describe('extraction failure is not successful no-facts', () => {
  it.each([
    '{"facts":[{"text":"fact","category":["SKILL"],"confidence":"HIGH"}]}',
    '{"facts":[{"text":"fact","category":"SKILL","confidence":["HIGH"]}]}',
    'broken JSON',
    '{}',
    'null',
    '{"facts":[null]}',
    '{"facts":[{"text":"fact","category":"INVALID","confidence":"HIGH"}]}',
    '{"facts":[{"text":42,"category":"SKILL","confidence":"HIGH"}]}',
    '{"facts":[],"summary_update":{}}',
  ])('retries constrained malformed response %s and fails without a floor', async (text) => {
    local.generate.mockResolvedValue({ text, constrained: true })
    expect((await extract()).ok).toBe(false)
    expect(local.generate).toHaveBeenCalledTimes(2)
  })
  it('accepts genuine explicit empty facts without confusing it with a fallback', async () => {
    local.generate.mockResolvedValue({
      text: '{"facts":[],"summary_update":"Nothing new"}',
      constrained: true,
    })
    const result = await extract()
    expect(result.ok && result.value.facts).toEqual([])
    expect(local.generate).toHaveBeenCalledTimes(1)
  })
  it('defensively refuses a successful harness response marked usedFloor', async () => {
    vi.spyOn(ModelHarness.prototype, 'run').mockResolvedValue({
      ok: true,
      value: {
        value: { facts: [], summary_update: '' },
        meta: { task: 'extract', constrained: true, attempts: 2, usedFloor: true, latencyMs: 0 },
      },
    })
    const result = await extract()
    expect(result.ok).toBe(false)
  })
  it('actual runner does not acknowledge malformed local extraction or any member', async () => {
    const content = [
      '---',
      'id: conv_a',
      'timestamp: 2026-10-01T10:00:00.000Z',
      'projectId: tag:a',
      '---',
      '',
      '## User',
      'I changed my architectural decision for this project today.',
      '## Assistant',
      'Please explain the new decision.',
      '## User',
      'I now prefer PostgreSQL for its consistency and operational tooling.',
      '## Assistant',
      'Acknowledged.',
    ].join('\n')
    vi.mocked(reconstructSessions).mockResolvedValue([
      {
        id: 'conv_a',
        filePath: '',
        content,
        timestamp: '2026-10-01T10:00:00.000Z',
        tool: 'synthetic',
        model: 'synthetic',
        messageCount: 3,
        memberIds: ['member_a'],
      },
    ])
    local.generate.mockResolvedValue({ text: 'broken JSON', constrained: true })
    const store = { update: vi.fn(), embed: vi.fn() } as unknown as QMDStore
    expect((await runExtraction(wallet, store, config)).ok).toBe(false)
    const state = JSON.parse(await readFile(join(wallet, '.extraction-state.json'), 'utf8'))
    expect(state.processedConversationIds).toEqual([])
    expect(state.lastRunAt).toBeNull()
    expect(store.embed).not.toHaveBeenCalled()
    expect(local.generate).toHaveBeenCalledTimes(2)
  })
})
