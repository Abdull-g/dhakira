import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/extraction/extract.js', async (original) => ({
  ...(await original<typeof import('../../src/extraction/extract.js')>()),
  resolveExtractor: vi.fn(),
}))

import { resolveExtractor } from '../../src/extraction/extract.js'
import { buildMemoryContent, writeMemoryFile } from '../../src/extraction/runner.js'
import type { ExtractedFact, MemoryRecord } from '../../src/extraction/types.js'
import { processUpdates } from '../../src/extraction/update.js'
import { FactRepository } from '../../src/store/fact-repository.js'

const CONFIG = { model: 'synthetic', apiKey: '', baseUrl: 'https://invalid.example' }
const FACT: ExtractedFact = { text: 'Lives in Jeddah', category: 'IDENTITY', confidence: 'HIGH' }
let wallet: string
let repository: FactRepository
const model = vi.fn()
const store = { searchLex: vi.fn() } as unknown as QMDStore
function old(id = 'mem_old', changes: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id,
    text: 'Lives in Riyadh',
    category: 'IDENTITY',
    confidence: 'HIGH',
    salienceScore: 0.9,
    salienceTier: 'core',
    source: 'conv_old',
    projectId: 'tag:a',
    createdAt: new Date('2026-01-01'),
    validFrom: new Date('2026-01-01'),
    invalidatedAt: null,
    expiresAt: null,
    ...changes,
  }
}
function reply(value: unknown): void {
  model.mockResolvedValue({
    ok: true,
    value: {
      choices: [
        { message: { content: typeof value === 'string' ? value : JSON.stringify(value) } },
      ],
    },
  })
}
function run(fact = FACT, projectId = 'tag:a') {
  return processUpdates([fact], store, CONFIG, { repository, projectId })
}
beforeEach(async () => {
  vi.clearAllMocks()
  wallet = await mkdtemp(join(tmpdir(), 'scoped-update-'))
  repository = new FactRepository(wallet)
  vi.mocked(resolveExtractor).mockReturnValue({ extract: model } as never)
})
afterEach(async () => {
  await rm(wallet, { recursive: true, force: true })
})

describe('scoped canonical update authorization', () => {
  it.each([
    ['NOOP'],
    ['UPDATE'],
    ['INVALIDATE'],
    ['ADD'],
    42,
    null,
    true,
  ])('requires an actual string action, not a coercible value %j', async (action) => {
    await writeMemoryFile(wallet, old())
    reply({ action, targetId: 'candidate_1' })
    expect((await run()).ok).toBe(false)
    expect((await repository.read('mem_old'))?.active).toBe(true)
  })

  it.each([
    'UPDATE',
    'INVALIDATE',
  ])('automatic %s cannot supersede an owner-confirmed candidate', async (action) => {
    await mkdir(join(wallet, 'memories'))
    await writeFile(
      join(wallet, 'memories/mem_old.md'),
      buildMemoryContent(old()).replace('id: mem_old', 'id: mem_old\nauthority: owner-confirmed'),
    )
    reply({ action, targetId: 'candidate_1' })
    expect((await run()).ok).toBe(false)
    expect((await repository.read('mem_old'))?.active).toBe(true)
    expect(model.mock.calls[0][0][0].content).toContain('"protected":true')
  })
  it('an exact duplicate can NOOP against an owner-confirmed assertion without retiring it', async () => {
    await mkdir(join(wallet, 'memories'))
    await writeFile(
      join(wallet, 'memories/mem_old.md'),
      buildMemoryContent(old('mem_old', { text: FACT.text })).replace(
        'id: mem_old',
        'id: mem_old\nauthority: owner-confirmed',
      ),
    )
    expect((await run()).ok).toBe(true)
    expect(model).not.toHaveBeenCalled()
    expect((await repository.read('mem_old'))?.active).toBe(true)
  })

  it('fails closed without explicit repository/scope context', async () => {
    expect((await processUpdates([FACT], store, CONFIG)).ok).toBe(false)
    expect(model).not.toHaveBeenCalled()
  })
  it('ADDs without a model when no active same-scope candidate exists', async () => {
    await writeMemoryFile(wallet, old('mem_elsewhere', { projectId: 'tag:b', text: FACT.text }))
    const result = await run()
    expect(result).toEqual({ ok: true, value: [{ action: 'ADD', fact: FACT }] })
    expect(model).not.toHaveBeenCalled()
    expect(store.searchLex).not.toHaveBeenCalled()
  })
  it('NOOPs an exact same-scope duplicate with a server-issued version', async () => {
    await writeMemoryFile(wallet, old('mem_old', { text: FACT.text }))
    const result = await run()
    expect(result.ok && result.value[0]).toMatchObject({
      action: 'NOOP',
      target: { id: 'mem_old', projectId: 'tag:a' },
    })
    expect(model).not.toHaveBeenCalled()
  })
  it.each([
    'UPDATE',
    'INVALIDATE',
    'NOOP',
  ])('authorizes %s against only its candidate snapshot', async (action) => {
    await writeMemoryFile(wallet, old())
    reply({ action, targetId: 'candidate_1' })
    const result = await run()
    expect(result.ok && result.value[0]).toMatchObject({
      action,
      target: {
        id: 'mem_old',
        projectId: 'tag:a',
        version: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    })
    expect(model.mock.calls[0][0][0].content).toContain('candidate_1')
  })
  it.each([
    '../other',
    'mem_other',
    'mem-old',
    '/tmp/foo',
    'candidate_9',
    undefined,
  ])('rejects unauthorized target %s, not fallback ADD', async (targetId) => {
    await writeMemoryFile(wallet, old())
    await writeMemoryFile(wallet, old('mem_other', { text: 'Unrelated astronomy hobby' }))
    reply({ action: 'INVALIDATE', targetId })
    expect((await run()).ok).toBe(false)
    expect((await repository.read('mem_old'))?.active).toBe(true)
  })
  it.each([
    'invalidated',
    'forgotten',
    'expired',
  ])('excludes %s records before nomination', async (mode) => {
    await writeMemoryFile(
      wallet,
      old(
        'mem_old',
        mode === 'invalidated'
          ? { invalidatedAt: new Date('2020-01-01') }
          : mode === 'forgotten'
            ? { forgottenAt: new Date('2020-01-01') }
            : { salienceTier: 'trivia', expiresAt: new Date('2020-01-01') },
      ),
    )
    expect(await run()).toEqual({ ok: true, value: [{ action: 'ADD', fact: FACT }] })
    expect(model).not.toHaveBeenCalled()
  })
  it('does not let high-ranked stale indexed bodies determine candidates or canonical IDs', async () => {
    await writeMemoryFile(wallet, old())
    vi.mocked(store.searchLex).mockResolvedValue([
      { filepath: 'qmd://memories/mem-hallucinated.md', body: 'stale content' },
    ] as never)
    reply({ action: 'UPDATE', targetId: 'candidate_1' })
    const result = await run()
    expect(result.ok && result.value[0]).toMatchObject({ targetId: 'mem_old' })
    expect(store.searchLex).not.toHaveBeenCalled()
  })
  it('revalidates candidate version after model latency', async () => {
    await writeMemoryFile(wallet, old())
    model.mockImplementationOnce(async () => {
      await writeFile(
        join(wallet, 'memories/mem_old.md'),
        buildMemoryContent(old('mem_old', { text: 'Owner changed this' })),
      )
      return {
        ok: true,
        value: {
          choices: [
            { message: { content: JSON.stringify({ action: 'UPDATE', targetId: 'candidate_1' }) } },
          ],
        },
      }
    })
    expect((await run()).ok).toBe(false)
  })
  it.each([
    'garbage',
    'null',
    '[]',
    '{}',
    '{"action":"NOOP"}',
    '{"action":"DELETE"}',
  ])('malformed decision %s remains retryable', async (content) => {
    await writeMemoryFile(wallet, old())
    reply(content)
    expect((await run()).ok).toBe(false)
  })
  it('model infrastructure failure remains retryable rather than silently adding', async () => {
    await writeMemoryFile(wallet, old())
    model.mockResolvedValue({ ok: false, error: new Error('synthetic model failure') })
    expect((await run()).ok).toBe(false)
  })
  it('canonical record read failure does not turn into an empty candidate set', async () => {
    await mkdir(join(wallet, 'memories'))
    await writeFile(join(wallet, 'memories/mem_old.md'), 'broken frontmatter')
    expect((await run()).ok).toBe(false)
    expect(model).not.toHaveBeenCalled()
  })
  it('nominates Arabic lexical candidates without claiming lexical equivalence', async () => {
    await writeMemoryFile(wallet, old('mem_old', { text: 'يعيش في الرياض' }))
    reply({ action: 'INVALIDATE', targetId: 'candidate_1' })
    const result = await run({ ...FACT, text: 'يعيش في جدة' })
    expect(result.ok && result.value[0]).toMatchObject({
      action: 'INVALIDATE',
      targetId: 'mem_old',
    })
  })
})
