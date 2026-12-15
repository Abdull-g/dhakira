import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Only model/derived-view boundaries are mocked. Decisions, repository,
// journal/state writes and canonical runner effects below are REAL.
vi.mock('../../src/extraction/extract.js', async (original) => ({
  ...(await original<typeof import('../../src/extraction/extract.js')>()),
  extractFacts: vi.fn(),
  resolveExtractor: vi.fn(),
  buildExtractionHarness: vi.fn(() => ({})),
}))
vi.mock('../../src/salience/salience.js', () => ({ scoreSalience: vi.fn() }))
vi.mock('../../src/extraction/profile-gen.js', () => ({
  regenerateProfile: vi.fn().mockResolvedValue({ ok: true, value: '' }),
}))
vi.mock('../../src/synthesis/regenerate.js', async () => {
  const { syntheticProjectDocumentBatch } = await import('../helpers/project-document-receipts.js')
  return { regenerateProjectDocs: vi.fn(syntheticProjectDocumentBatch) }
})
vi.mock('../../src/store/consolidate.js', () => ({ runConsolidation: vi.fn() }))
vi.mock('../../src/store/forget.js', () => ({
  runForget: vi.fn().mockResolvedValue({ ok: true, value: {} }),
}))
vi.mock('../../src/extraction/session-reconstructor.js', async (original) => ({
  ...(await original<typeof import('../../src/extraction/session-reconstructor.js')>()),
  reconstructSessions: vi.fn(),
}))
vi.mock('../../src/utils/atomic-file.js', async (original) => {
  const actual = await original<typeof import('../../src/utils/atomic-file.js')>()
  return { ...actual, atomicWriteContained: vi.fn(actual.atomicWriteContained) }
})

import { extractFacts, resolveExtractor } from '../../src/extraction/extract.js'
import { buildMemoryContent, runExtraction, writeMemoryFile } from '../../src/extraction/runner.js'
import {
  reconstructSessions,
  type SessionFile,
} from '../../src/extraction/session-reconstructor.js'
import type { ExtractedFact, MemoryRecord } from '../../src/extraction/types.js'
import { scoreSalience } from '../../src/salience/salience.js'
import { runConsolidation } from '../../src/store/consolidate.js'
import { FactRepository, factVersion } from '../../src/store/fact-repository.js'
import { type ForgetStats, runForget } from '../../src/store/forget.js'
import { regenerateProjectDocs } from '../../src/synthesis/regenerate.js'
import { atomicWriteContained } from '../../src/utils/atomic-file.js'
import { syntheticProjectDocumentBatch } from '../helpers/project-document-receipts.js'

const actualIO = await vi.importActual<typeof import('../../src/utils/atomic-file.js')>(
  '../../src/utils/atomic-file.js',
)
const CONFIG = { model: 'synthetic', local: true, apiKey: '', baseUrl: 'https://invalid.example' }
const FACT: ExtractedFact = { text: 'Lives in Jeddah', category: 'IDENTITY', confidence: 'HIGH' }
const old: MemoryRecord = {
  id: 'mem_old',
  text: 'Lives in Riyadh',
  category: 'IDENTITY',
  confidence: 'HIGH',
  salienceScore: 0.9,
  salienceTier: 'core',
  source: 'old_conv',
  projectId: 'tag:a',
  createdAt: new Date('2026-01-01'),
  validFrom: new Date('2026-01-01'),
  invalidatedAt: null,
  expiresAt: null,
}
const model = vi.fn()
let wallet: string
let repository: FactRepository
let sessions: SessionFile[]
let store: QMDStore
const nativeTimeout = globalThis.setTimeout
function session(id = 'conv_a', projectId = 'tag:a'): SessionFile {
  const content = [
    '---',
    'id: ' + id,
    'timestamp: 2026-10-01T10:00:00.000Z',
    'projectId: ' + projectId,
    'incognito: false',
    '---',
    '',
    '## User',
    'I have moved to a different city for my new engineering role.',
    '## Assistant',
    'Understood, this is an important change.',
    '## User',
    'Please remember that my current city is Jeddah rather than Riyadh.',
    '## Assistant',
    'Acknowledged.',
  ].join('\n')
  return {
    id,
    filePath: '',
    provenanceStatus: 'legacy',
    content,
    messageCount: 3,
    tool: 'synthetic',
    model: 'synthetic',
    timestamp: '2026-10-01T10:00:00.000Z',
    memberIds: [id + '_member'],
  }
}
function reply(action = 'INVALIDATE', targetId = 'candidate_1') {
  model.mockResolvedValue({
    ok: true,
    value: { choices: [{ message: { content: JSON.stringify({ action, targetId }) } }] },
  })
}
async function processed(): Promise<string[]> {
  try {
    return (
      JSON.parse(await readFile(join(wallet, '.extraction-state.json'), 'utf8'))
        .processedConversationIds ?? []
    )
  } catch {
    return []
  }
}
async function journals(): Promise<
  Array<{ completedAt: string | null; actions: Array<{ applied: boolean }> }>
> {
  const dir = join(wallet, '.extraction-journal')
  return Promise.all(
    (await readdir(dir))
      .filter((p) => p.endsWith('.json'))
      .map(async (p) => JSON.parse(await readFile(join(dir, p), 'utf8'))),
  )
}
async function run() {
  return runExtraction(wallet, store, CONFIG)
}
beforeEach(async () => {
  vi.clearAllMocks()
  model.mockReset()
  vi.mocked(runConsolidation).mockReset()
  vi.mocked(runForget).mockResolvedValue({ ok: true, value: cleanForget })
  vi.mocked(regenerateProjectDocs).mockReset().mockImplementation(syntheticProjectDocumentBatch)
  vi.mocked(atomicWriteContained).mockImplementation(actualIO.atomicWriteContained)
  // Advance only deliberate inter-model pacing; no timing/performance assertion.
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    callback: (...args: unknown[]) => void,
    _ms?: number,
    ...args: unknown[]
  ) => nativeTimeout(callback, 0, ...args)) as typeof setTimeout)
  wallet = await mkdtemp(join(tmpdir(), 'runner-mutation-'))
  repository = new FactRepository(wallet)
  sessions = [session()]
  vi.mocked(reconstructSessions).mockImplementation(async (_wallet, options) =>
    sessions.filter((s) => !options?.processedIds?.has(s.id)),
  )
  vi.mocked(extractFacts).mockImplementation(async (_content, _profile, _summary, _config, id) => ({
    ok: true,
    value: { facts: [FACT], summaryUpdate: 'summary ' + id, conversationId: id },
  }))
  vi.mocked(scoreSalience).mockResolvedValue({ score: 0.9, tier: 'core', reason: 'synthetic' })
  vi.mocked(resolveExtractor).mockReturnValue({ extract: model } as never)
  reply()
  store = {
    update: vi.fn().mockResolvedValue(undefined),
    embed: vi.fn().mockResolvedValue(undefined),
    searchLex: vi.fn().mockResolvedValue([]),
  } as unknown as QMDStore
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(wallet, { recursive: true, force: true })
})

describe('runner durable authorized mutations', () => {
  it.each([
    'NOOP',
    'UPDATE',
    'INVALIDATE',
    'ADD',
  ])('rejects array-valued %s without mutation or journal poisoning, then accepts a valid retry', async (action) => {
    await writeMemoryFile(wallet, old)
    model.mockResolvedValue({
      ok: true,
      value: {
        choices: [
          { message: { content: JSON.stringify({ action: [action], targetId: 'candidate_1' }) } },
        ],
      },
    })
    expect((await run()).ok).toBe(false)
    expect((await repository.read('mem_old'))?.active).toBe(true)
    expect((await journals())[0]).toMatchObject({ actions: [], completedAt: null })
    expect(await processed()).not.toContain('conv_a')
    reply('UPDATE')
    expect((await run()).ok).toBe(true)
    expect((await repository.read('mem_old'))?.active).toBe(false)
    expect((await repository.listActive('tag:a')).map((f) => f.text)).toEqual([FACT.text])
    expect(extractFacts).toHaveBeenCalledTimes(1)
    expect(model).toHaveBeenCalledTimes(2)
  })
  it('revalidates a planned operation immediately before effects, even after a valid plan was saved', async () => {
    await writeMemoryFile(wallet, old)
    const current = await repository.read('mem_old')
    const action = {
      action: 'UPDATE',
      fact: FACT,
      targetId: 'mem_old',
      target: { id: 'mem_old', projectId: 'tag:a', version: current?.version },
    }
    const updates = await import('../../src/extraction/update.js')
    vi.spyOn(updates, 'processUpdates').mockResolvedValueOnce({
      ok: true,
      value: [action],
    } as never)
    let changed = false
    vi.mocked(atomicWriteContained).mockImplementation(async (root, path, text, options) => {
      await actualIO.atomicWriteContained(root, path, text, options)
      const journal = path.startsWith('.extraction-journal/') ? JSON.parse(text) : null
      if (!changed && journal?.actions.length === 1) {
        changed = true
        Object.assign(action, { action: ['NOOP'] })
      }
    })
    expect((await run()).ok).toBe(false)
    expect((await repository.read('mem_old'))?.active).toBe(true)
    expect((await journals())[0].completedAt).toBeNull()
    expect(await processed()).not.toContain('conv_a')
    vi.mocked(atomicWriteContained).mockImplementation(actualIO.atomicWriteContained)
    expect((await run()).ok).toBe(true) // persisted plan was valid; replay ignores the corrupted in-memory object
    expect((await repository.read('mem_old'))?.active).toBe(false)
  })

  it('does not let optional automatic consolidation bypass owner-confirmed protection', async () => {
    await writeMemoryFile(wallet, old)
    await writeMemoryFile(wallet, { ...old, id: 'mem_duplicate' })
    await writeFile(
      join(wallet, 'memories/mem_old.md'),
      buildMemoryContent(old).replace('id: mem_old', 'id: mem_old\nauthority: owner-confirmed'),
    )
    vi.mocked(extractFacts).mockResolvedValue({
      ok: true,
      value: { facts: [], summaryUpdate: 'none', conversationId: 'conv_a' },
    })
    expect((await runExtraction(wallet, store, { ...CONFIG, consolidate: true })).ok).toBe(true)
    expect(runConsolidation).not.toHaveBeenCalled()
    expect((await repository.read('mem_old'))?.active).toBe(true)
    expect((await repository.read('mem_duplicate'))?.active).toBe(true)
  })

  it.each([
    'UPDATE',
    'INVALIDATE',
  ])('actual runner never applies automatic %s to an owner-confirmed fact', async (action) => {
    await writeMemoryFile(wallet, old)
    await writeFile(
      join(wallet, 'memories/mem_old.md'),
      buildMemoryContent(old).replace('id: mem_old', 'id: mem_old\nauthority: owner-confirmed'),
    )
    reply(action)
    expect((await run()).ok).toBe(false)
    expect((await repository.read('mem_old'))?.active).toBe(true)
    expect((await readdir(join(wallet, 'memories'))).filter((p) => p.endsWith('.md'))).toHaveLength(
      1,
    )
    expect(await processed()).not.toContain('conv_a')
    expect(
      JSON.parse(await readFile(join(wallet, '.extraction-state.json'), 'utf8'))
        .extractionRequested,
    ).toBe(true)
  })
  it('rechecks owner confirmation before committing a frozen automatic plan on restart', async () => {
    await writeMemoryFile(wallet, old)
    let failed = false
    vi.mocked(atomicWriteContained).mockImplementation(async (root, path, text, options) => {
      await actualIO.atomicWriteContained(root, path, text, options)
      const journal = path.startsWith('.extraction-journal/') ? JSON.parse(text) : null
      if (!failed && journal?.actions.length === 1 && !journal.actions[0].applied) {
        failed = true
        throw new Error('saved plan interruption')
      }
    })
    expect((await run()).ok).toBe(false)
    await writeFile(
      join(wallet, 'memories/mem_old.md'),
      buildMemoryContent(old).replace('id: mem_old', 'id: mem_old\nauthority: owner-confirmed'),
    )
    vi.mocked(atomicWriteContained).mockImplementation(actualIO.atomicWriteContained)
    const supersede = vi.spyOn(FactRepository.prototype, 'supersede')
    expect((await run()).ok).toBe(false)
    expect(supersede).not.toHaveBeenCalled()
    expect(model).toHaveBeenCalledTimes(1)
    expect((await repository.read('mem_old'))?.active).toBe(true)
  })

  it('does not promote legacy unscoped profile or rolling-summary prose into global extraction', async () => {
    sessions = [session('conv_global', 'global')]
    await writeFile(join(wallet, 'profile.md'), 'Project A private conventions')
    await writeFile(
      join(wallet, '.extraction-state.json'),
      JSON.stringify({
        processedConversationIds: [],
        rollingSummary: 'Project B private decisions',
        lastRunAt: null,
      }),
    )
    expect((await run()).ok).toBe(true)
    expect(vi.mocked(extractFacts).mock.calls[0][1]).toBe('')
    expect(vi.mocked(extractFacts).mock.calls[0][2]).toBe('')
  })

  it.each([
    'UPDATE',
    'INVALIDATE',
  ])('%s persists the incoming assertion before retirement and acknowledges all source members', async (action) => {
    await writeMemoryFile(wallet, old)
    reply(action)
    const result = await run()
    expect(result.ok).toBe(true)
    expect((await repository.read('mem_old'))?.active).toBe(false)
    const active = await repository.listActive('tag:a')
    expect(active).toHaveLength(1)
    expect(active[0].text).toBe(FACT.text)
    expect(active[0].metadata.supersedes).toBe('mem_old')
    expect(await processed()).toEqual(expect.arrayContaining(['conv_a', 'conv_a_member']))
    expect((await journals())[0].completedAt).toBeTruthy()
  })
  it.each([
    '../escape',
    'mem_unrelated',
    'mem-old',
    'candidate_99',
  ])('rejects unauthorized model target %s without acknowledging the input', async (target) => {
    await writeMemoryFile(wallet, old)
    await writeMemoryFile(wallet, { ...old, id: 'mem_unrelated', text: 'Enjoys astronomy' })
    reply('INVALIDATE', target)
    expect((await run()).ok).toBe(false)
    expect((await repository.listActive('tag:a')).map((r) => r.id)).toEqual([
      'mem_old',
      'mem_unrelated',
    ])
    expect(await processed()).not.toContain('conv_a')
    expect((await journals())[0].completedAt).toBeNull()
  })
  it('does not mutate or NOOP facts in a different project or silently promote a project preference globally', async () => {
    await writeMemoryFile(wallet, { ...old, projectId: 'tag:b', text: FACT.text })
    expect((await run()).ok).toBe(true)
    expect((await repository.listActive('tag:a')).map((r) => r.text)).toEqual([FACT.text])
    expect((await repository.listActive('tag:b')).map((r) => r.id)).toEqual(['mem_old'])
    expect(await repository.listActive('global')).toEqual([])
    expect(model).not.toHaveBeenCalled()
  })
  it('sees duplicate facts written earlier in the same session without refreshing the index', async () => {
    vi.mocked(extractFacts).mockResolvedValue({
      ok: true,
      value: { facts: [FACT, FACT], summaryUpdate: 'summary', conversationId: 'conv_a' },
    })
    const result = await run()
    expect(result.ok && result.value.memoriesCreated).toBe(1)
    expect(result.ok && result.value.memoriesNoop).toBe(1)
    expect(await repository.listActive('tag:a')).toHaveLength(1)
    expect(store.searchLex).not.toHaveBeenCalled()
  })
  it('successive sessions compare against the preceding canonical write, not a stale index', async () => {
    sessions = [session('conv_a'), session('conv_b')]
    vi.mocked(extractFacts).mockImplementation(async (_c, _p, _s, _config, id) => ({
      ok: true,
      value: {
        facts: [{ ...FACT, text: id === 'conv_a' ? 'Lives in Riyadh' : FACT.text }],
        summaryUpdate: id,
        conversationId: id,
      },
    }))
    const result = await run()
    expect(result.ok && result.value.conversationsProcessed).toBe(2)
    expect((await repository.listActive('tag:a')).map((r) => r.text)).toEqual([FACT.text])
    expect(model).toHaveBeenCalledTimes(1)
  })
  it('concurrent runner entry points fail fast with busy rather than queuing model work', async () => {
    let enter!: () => void
    let release!: () => void
    const entered = new Promise<void>((r) => {
      enter = r
    })
    const finished = new Promise<void>((r) => {
      release = r
    })
    vi.mocked(extractFacts).mockImplementationOnce(async (_c, _p, _s, _config, id) => {
      enter()
      await finished
      return { ok: true, value: { facts: [FACT], summaryUpdate: 'summary', conversationId: id } }
    })
    const first = run()
    await entered
    try {
      const second = await run()
      expect(second.ok).toBe(false)
      expect(!second.ok && second.error).toMatchObject({ code: 'WALLET_WRITE_BUSY' })
    } finally {
      release()
    }
    expect((await first).ok).toBe(true)
    expect(extractFacts).toHaveBeenCalledTimes(1)
    expect(await repository.listActive('tag:a')).toHaveLength(1)
  })

  it('keeps rolling summaries scoped across sessions and restarts', async () => {
    sessions = [session('conv_a', 'tag:a'), session('conv_b', 'tag:b')]
    expect((await run()).ok).toBe(true)
    expect(vi.mocked(extractFacts).mock.calls.map((c) => c[2])).toEqual(['', ''])
    sessions.push(session('conv_c', 'tag:a'))
    expect((await run()).ok).toBe(true)
    expect(vi.mocked(extractFacts).mock.calls[2][2]).toBe('summary conv_a')
  })
  it('rejects a symlink target at the actual runner boundary and leaves its referent unchanged', async () => {
    const external = join(wallet, 'external.md')
    const content = buildMemoryContent(old)
    await writeFile(external, content)
    await mkdir(join(wallet, 'memories'))
    await symlink(external, join(wallet, 'memories/mem_old.md'))
    expect((await run()).ok).toBe(false)
    expect(await readFile(external, 'utf8')).toBe(content)
    expect(await processed()).not.toContain('conv_a')
  })
})

describe('actual runner partial-write and replay fault injection', () => {
  it.each([
    'missing-target',
    'missing-replacement',
    'completed-wrong-operation',
  ])('rejects a malformed applied journal action (%s) before acknowledging input', async (damage) => {
    await writeMemoryFile(wallet, old)
    let interrupted = false
    vi.mocked(atomicWriteContained).mockImplementation(async (root, path, text, options) => {
      await actualIO.atomicWriteContained(root, path, text, options)
      const journal = path.startsWith('.extraction-journal/') ? JSON.parse(text) : null
      if (!interrupted && journal?.actions.length === 1) {
        interrupted = true
        throw new Error('prepared plan interruption')
      }
    })
    expect((await run()).ok).toBe(false)
    const path = join(wallet, '.extraction-journal', factVersion('conv_a') + '.json')
    const journal = JSON.parse(await readFile(path, 'utf8'))
    journal.actions[0].applied = true
    if (damage === 'missing-target') delete journal.actions[0].decision.target
    if (damage === 'missing-replacement') delete journal.actions[0].replacement
    if (damage === 'completed-wrong-operation') {
      journal.completedAt = new Date().toISOString()
      journal.actions[0].operationId = '0'.repeat(64)
    }
    await writeFile(path, JSON.stringify(journal))
    vi.mocked(atomicWriteContained).mockImplementation(actualIO.atomicWriteContained)
    expect((await run()).ok).toBe(false)
    expect(await processed()).not.toContain('conv_a')
    expect((await repository.read('mem_old'))?.active).toBe(true)
    expect(model).toHaveBeenCalledTimes(1)
  })

  it.each([
    '{broken',
    '{}',
    '[]',
  ])('corrupt persisted journal %s fails closed without mutation or source acknowledgement', async (content) => {
    await writeMemoryFile(wallet, old)
    await mkdir(join(wallet, '.extraction-journal'))
    const path = join(wallet, '.extraction-journal', factVersion('conv_a') + '.json')
    await writeFile(path, content)
    expect((await run()).ok).toBe(false)
    expect(await readFile(path, 'utf8')).toBe(content)
    expect((await repository.read('mem_old'))?.active).toBe(true)
    expect(extractFacts).not.toHaveBeenCalled()
    expect(await processed()).not.toContain('conv_a')
  })

  it('retries derived follow-up after canonical completion without re-extracting a session', async () => {
    vi.mocked(store.update).mockRejectedValueOnce(new Error('index unavailable'))
    const first = await run()
    expect(first.ok && first.value.derivedRefreshPending).toBe(true)
    expect(await processed()).toContain('conv_a_member')
    expect((await run()).ok).toBe(true)
    expect(store.update).toHaveBeenCalledTimes(2)
    expect(extractFacts).toHaveBeenCalledTimes(1)
  })
  it('acknowledges an already-completed supersession even if its trivia replacement expires before replay', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      await writeMemoryFile(wallet, old)
      vi.mocked(scoreSalience).mockResolvedValue({
        score: 0.1,
        tier: 'trivia',
        reason: 'synthetic',
      })
      let failed = false
      vi.mocked(atomicWriteContained).mockImplementation(async (root, path, text, options) => {
        const journal = path.startsWith('.extraction-journal/') ? JSON.parse(text) : null
        if (!failed && journal?.actions[0]?.applied && !journal.completedAt) {
          failed = true
          throw new Error('action acknowledgement fault')
        }
        await actualIO.atomicWriteContained(root, path, text, options)
      })
      expect((await run()).ok).toBe(false)
      expect((await repository.read('mem_old'))?.active).toBe(false)
      vi.setSystemTime(Date.now() + 31 * 24 * 60 * 60 * 1000)
      expect((await run()).ok).toBe(true)
      expect(extractFacts).toHaveBeenCalledTimes(1)
      expect(await repository.listActive('tag:a')).toHaveLength(0)
      expect(await processed()).toContain('conv_a_member')
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not retire an owner edit made while the replacement is being published', async () => {
    await writeMemoryFile(wallet, old)
    let changed = false
    vi.mocked(atomicWriteContained).mockImplementation(async (root, path, text, options) => {
      await actualIO.atomicWriteContained(root, path, text, options)
      if (!changed && path.startsWith('memories/') && path !== 'memories/mem_old.md') {
        changed = true
        await writeFile(
          join(wallet, 'memories/mem_old.md'),
          buildMemoryContent({ ...old, text: 'Owner edited the city assertion' }),
        )
      }
    })
    expect((await run()).ok).toBe(false)
    expect((await repository.read('mem_old'))?.text).toBe('Owner edited the city assertion')
    expect((await repository.read('mem_old'))?.active).toBe(true)
    expect(await processed()).not.toContain('conv_a')
  })
  it('a failed preparation write causes no canonical mutation and leaves extraction retryable', async () => {
    await writeMemoryFile(wallet, old)
    vi.mocked(atomicWriteContained).mockImplementation(async (root, path, text, options) => {
      if (path.startsWith('.extraction-journal/')) throw new Error('preparation unavailable')
      await actualIO.atomicWriteContained(root, path, text, options)
    })
    expect((await run()).ok).toBe(false)
    expect((await repository.listActive('tag:a')).map((r) => r.id)).toEqual(['mem_old'])
    expect(await processed()).not.toContain('conv_a')
    vi.mocked(atomicWriteContained).mockImplementation(actualIO.atomicWriteContained)
    expect((await run()).ok).toBe(true)
    expect(extractFacts).toHaveBeenCalledTimes(2)
  })
  it('replays completed effects after a failed legacy-state checkpoint without another model call', async () => {
    let failed = false
    vi.mocked(atomicWriteContained).mockImplementation(async (root, path, text, options) => {
      if (
        path === '.extraction-state.json' &&
        JSON.parse(text).processedConversationIds?.includes('conv_a') &&
        !failed
      ) {
        failed = true
        throw new Error('state checkpoint unavailable')
      }
      await actualIO.atomicWriteContained(root, path, text, options)
    })
    expect((await run()).ok).toBe(false)
    expect((await journals())[0].completedAt).toBeTruthy()
    expect(store.update).not.toHaveBeenCalled()
    expect((await run()).ok).toBe(true)
    expect(store.update).toHaveBeenCalledTimes(1)
    expect(extractFacts).toHaveBeenCalledTimes(1)
    expect(await repository.listActive('tag:a')).toHaveLength(1)
  })

  it.each([
    'before-replacement',
    'after-replacement',
    'before-retirement',
    'after-retirement',
    'action-checkpoint',
    'session-checkpoint',
  ])('recovers %s without duplicate assertions or false processed acknowledgement', async (fault) => {
    await writeMemoryFile(wallet, old)
    let fired = false
    vi.mocked(atomicWriteContained).mockImplementation(async (root, path, text, options) => {
      const replacement = path.startsWith('memories/') && path !== 'memories/mem_old.md'
      const retirement = path === 'memories/mem_old.md'
      const journal = path.startsWith('.extraction-journal/') ? JSON.parse(text) : null
      const match =
        fault === 'before-replacement' || fault === 'after-replacement'
          ? replacement
          : fault === 'before-retirement' || fault === 'after-retirement'
            ? retirement
            : fault === 'action-checkpoint'
              ? journal?.actions[0]?.applied && !journal?.completedAt
              : !!journal?.completedAt
      if (!fired && match) {
        fired = true
        if (fault.startsWith('after-'))
          await actualIO.atomicWriteContained(root, path, text, options)
        throw new Error('Injected persistence fault')
      }
      await actualIO.atomicWriteContained(root, path, text, options)
    })
    expect((await run()).ok).toBe(false)
    expect(fired).toBe(true)
    expect(await processed()).not.toContain('conv_a')
    expect((await journals())[0].completedAt).toBeNull()
    const activeBefore = await repository.listActive('tag:a')
    expect(activeBefore.length).toBeGreaterThan(0)
    if (fault === 'before-replacement') expect(activeBefore.map((r) => r.id)).toEqual(['mem_old'])
    if (['after-replacement', 'before-retirement'].includes(fault))
      expect(activeBefore).toHaveLength(2)
    vi.mocked(atomicWriteContained).mockImplementation(actualIO.atomicWriteContained)
    expect((await run()).ok).toBe(true)
    expect(extractFacts).toHaveBeenCalledTimes(1)
    expect(model).toHaveBeenCalledTimes(1)
    const active = await repository.listActive('tag:a')
    expect(active.map((r) => r.text)).toEqual([FACT.text])
    expect((await readdir(join(wallet, 'memories'))).filter((p) => p.endsWith('.md'))).toHaveLength(
      2,
    )
    expect(await processed()).toContain('conv_a_member')
    const replay = await run()
    expect(replay.ok && replay.value.conversationsProcessed).toBe(0)
    expect(await repository.listActive('tag:a')).toHaveLength(1)
  })
  it('checkpoints a successful session before the next fails, then retries only the failure', async () => {
    sessions = [session('conv_a'), session('conv_b')]
    vi.mocked(extractFacts).mockImplementation(async (_c, _p, _s, _config, id) => {
      if (id === 'conv_b') {
        expect(await processed()).toContain('conv_a_member')
        return { ok: false, error: new Error('Extraction malformed') }
      }
      return { ok: true, value: { facts: [FACT], summaryUpdate: 'summary', conversationId: id } }
    })
    expect((await run()).ok).toBe(false)
    expect(await processed()).toContain('conv_a')
    expect(await processed()).not.toContain('conv_b')
    vi.mocked(extractFacts).mockResolvedValue({
      ok: true,
      value: { facts: [FACT], summaryUpdate: 'summary b', conversationId: 'conv_b' },
    })
    expect((await run()).ok).toBe(true)
    expect(vi.mocked(extractFacts).mock.calls.map((c) => c[4])).toEqual([
      'conv_a',
      'conv_b',
      'conv_b',
    ])
    expect(await repository.listActive('tag:a')).toHaveLength(1)
  })
  it('recovers durable completion after the legacy shared state was lost or overwritten by a counter writer', async () => {
    expect((await run()).ok).toBe(true)
    await writeFile(
      join(wallet, '.extraction-state.json'),
      JSON.stringify({ capturedSinceLastTrigger: 7 }),
    )
    expect((await run()).ok).toBe(true)
    expect(extractFacts).toHaveBeenCalledTimes(1)
    expect(await processed()).toContain('conv_a_member')
    expect(
      JSON.parse(await readFile(join(wallet, '.extraction-state.json'), 'utf8'))
        .capturedSinceLastTrigger,
    ).toBe(0)
  })
  it('resumes a pending synthetic session before reconstructing new members', async () => {
    await writeMemoryFile(wallet, old)
    let fail = true
    vi.mocked(atomicWriteContained).mockImplementation(async (root, path, text, options) => {
      if (path === 'memories/mem_old.md' && fail) {
        fail = false
        throw new Error('retire fail')
      }
      await actualIO.atomicWriteContained(root, path, text, options)
    })
    expect((await run()).ok).toBe(false)
    sessions = [session('conv_new_group')]
    vi.mocked(reconstructSessions).mockImplementation(async (_w, options) => {
      expect(options?.processedIds?.has('conv_a_member')).toBe(true)
      return sessions
    })
    expect((await run()).ok).toBe(true)
    expect(await processed()).toEqual(expect.arrayContaining(['conv_a', 'conv_new_group']))
    expect(await repository.listActive('tag:a')).toHaveLength(1)
  })
})

const consolidationReceipt = () => ({
  clustersFound: 1,
  merged: 1,
  leftAsIs: 0,
  sourcesSuperseded: 2,
  replacementsPersisted: 1,
  partial: 0,
  failed: 0,
  reindexAttempted: true,
  reindexed: true,
})
const noConsolidationEffects = () => ({
  clustersFound: 0,
  merged: 0,
  leftAsIs: 0,
  sourcesSuperseded: 0,
  replacementsPersisted: 0,
  partial: 0,
  failed: 0,
  reindexAttempted: false,
  reindexed: false,
})
describe('runner consumes consolidation effect/index receipts', () => {
  it.each([
    'partial',
    'failed',
    'post-index-failed',
    'unindexed-effects',
  ])('does not acknowledge %s follow-up using an earlier index success', async (mode) => {
    const receipt = consolidationReceipt()
    if (mode === 'partial') {
      receipt.partial = 1
      receipt.merged = 0
    }
    if (mode === 'failed') {
      Object.assign(receipt, noConsolidationEffects(), { failed: 1 })
    }
    if (mode === 'post-index-failed') receipt.reindexed = false
    if (mode === 'unindexed-effects') {
      receipt.reindexAttempted = false
      receipt.reindexed = false
    }
    vi.mocked(runConsolidation).mockResolvedValue({ ok: true, value: receipt })
    const cfg = { ...CONFIG, consolidate: true }
    const first = await runExtraction(wallet, store, cfg)
    expect(first.ok && first.value.derivedRefreshPending).toBe(true)
    expect(first.ok && first.value.consolidation).toEqual(receipt)
    expect((await journals())[0]).not.toHaveProperty('followUpAt')
    expect(
      JSON.parse(await readFile(join(wallet, '.extraction-state.json'), 'utf8'))
        .extractionRequested,
    ).toBe(true)
    vi.mocked(runConsolidation).mockResolvedValue({ ok: true, value: noConsolidationEffects() })
    const second = await runExtraction(wallet, store, cfg)
    expect(second.ok).toBe(true)
    expect(second.ok && second.value.derivedRefreshPending).not.toBe(true)
    expect((await journals())[0]).toHaveProperty('followUpAt')
    expect(extractFacts).toHaveBeenCalledTimes(1)
  })
  it('does not acknowledge a consolidation error without a trustworthy effects receipt', async () => {
    vi.mocked(runConsolidation).mockResolvedValue({
      ok: false,
      error: new Error('synthetic failure'),
    })
    const result = await runExtraction(wallet, store, { ...CONFIG, consolidate: true })
    expect(result.ok && result.value).toMatchObject({
      derivedRefreshPending: true,
      consolidationFailed: true,
    })
    expect((await journals())[0]).not.toHaveProperty('followUpAt')
  })
  it('a successful post-consolidation reindex can repair a failed pre-consolidation index', async () => {
    vi.mocked(store.update).mockRejectedValueOnce(new Error('earlier index failed'))
    vi.mocked(runConsolidation).mockResolvedValue({ ok: true, value: consolidationReceipt() })
    const result = await runExtraction(wallet, store, { ...CONFIG, consolidate: true })
    expect(result.ok).toBe(true)
    expect(result.ok && result.value.derivedRefreshPending).not.toBe(true)
    expect((await journals())[0]).toHaveProperty('followUpAt')
  })
})

const cleanForget: ForgetStats = {
  scanned: 0,
  forgotten: 0,
  byReason: { expired: 0, supersededAged: 0 },
  skippedCore: 0,
  failed: 0,
  status: 'complete',
  mutationAttempted: false,
  reindexAttempted: false,
  reindexed: false,
}
describe('follow-up diagnostics and independent scheduled forget accounting', () => {
  it('retains actual committed extraction and acknowledgement after scheduled forget index failure, without resubmitting its journal', async () => {
    vi.mocked(runForget).mockResolvedValueOnce({
      ok: false,
      error: new Error('PRIVATE_SCHEDULED_FORGET'),
      stats: {
        ...cleanForget,
        forgotten: 1,
        status: 'partial',
        mutationAttempted: true,
        reindexAttempted: true,
      },
    })
    const first = await run()
    expect(first).toMatchObject({
      ok: true,
      value: {
        conversationsProcessed: 1,
        memoriesCreated: 1,
        forget: { forgotten: 1, incomplete: true, indexRefreshPending: true },
      },
    })
    expect(first.ok && first.value.derivedRefreshPending).not.toBe(true)
    expect((await journals())[0]).toHaveProperty('followUpAt')
    expect(await processed()).toContain('conv_a_member')
    expect(
      JSON.parse(await readFile(join(wallet, '.extraction-state.json'), 'utf8'))
        .extractionRequested,
    ).toBe(false)
    expect(await repository.listActive('tag:a')).toHaveLength(1)
    const second = await run()
    expect(second).toMatchObject({
      ok: true,
      value: { conversationsProcessed: 0, forget: { indexRefresh: 'not-checked' } },
    })
    expect(store.update).toHaveBeenCalledTimes(1)
    expect(extractFacts).toHaveBeenCalledTimes(1)
  })
  it.each([
    'index',
    'embed',
    'project-doc',
  ] as const)('contains private %s follow-up rejections without stringification', async (boundary) => {
    const marker = 'PRIVATE_DERIVED_DIAGNOSTIC_PAYLOAD'
    const stringify = vi.fn(() => marker)
    const payload = { message: marker, code: marker, toString: stringify }
    let stderr = ''
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr += chunk
      return true
    })
    if (boundary === 'index') vi.mocked(store.update).mockRejectedValueOnce(payload)
    if (boundary === 'embed') vi.mocked(store.embed).mockRejectedValueOnce(payload)
    if (boundary === 'project-doc') vi.mocked(regenerateProjectDocs).mockRejectedValueOnce(payload)
    const result = await run()
    expect(result.ok).toBe(true)
    expect(stderr).not.toContain(marker)
    expect(stringify).not.toHaveBeenCalled()
    expect(stderr).toContain(
      {
        index: 'LEXICAL_REFRESH_FAILED',
        embed: 'EMBEDDING_FAILED',
        'project-doc': 'PROJECT_DOC_REFRESH_FAILED',
      }[boundary],
    )
    expect(await processed()).toContain('conv_a_member')
    if (boundary !== 'embed') {
      expect(result.ok && result.value.derivedRefreshPending).toBe(true)
      expect((await journals())[0]).not.toHaveProperty('followUpAt')
    }
  })
})

describe('versioned project follow-up proof boundary', () => {
  it('does not accept a legacy void mock as a verified result, and retries without re-extraction or embedding', async () => {
    vi.mocked(regenerateProjectDocs).mockResolvedValueOnce(undefined as never)
    const first = await run()
    expect(first).toMatchObject({
      ok: true,
      value: {
        conversationsProcessed: 1,
        derivedRefreshPending: true,
        projectDocs: { verified: 0, pending: 1 },
      },
    })
    expect((await journals())[0]).not.toHaveProperty('followUpAt')
    expect(await processed()).toContain('conv_a_member')
    const before = await repository.list()
    expect(await run()).toMatchObject({
      ok: true,
      value: { conversationsProcessed: 0, projectDocs: { verified: 1, pending: 0 } },
    })
    expect(await repository.list()).toEqual(before)
    expect(extractFacts).toHaveBeenCalledTimes(1)
    expect(store.embed).toHaveBeenCalledTimes(1)
    expect(store.update).toHaveBeenCalledTimes(1)
  })
  it('retains publication accounting when the new document receipt checkpoint fails, then retries without model or fact writes', async () => {
    let failed = false
    vi.mocked(atomicWriteContained).mockImplementation(async (root, path, text, options) => {
      if (
        !failed &&
        path.startsWith('.extraction-journal/') &&
        JSON.parse(text).derivedFollowUp?.projectDocument
      ) {
        failed = true
        throw new Error('PRIVATE_CHECKPOINT_ERROR')
      }
      return actualIO.atomicWriteContained(root, path, text, options)
    })
    const first = await run()
    expect(first).toMatchObject({
      ok: true,
      value: {
        conversationsProcessed: 1,
        memoriesCreated: 1,
        derivedRefreshPending: true,
        projectDocs: { verified: 1, pending: 0, checkpointPending: true },
      },
    })
    expect(await processed()).toContain('conv_a_member')
    const before = await repository.list()
    expect((await journals())[0]).not.toHaveProperty('followUpAt')
    const second = await run()
    expect(second).toMatchObject({
      ok: true,
      value: { conversationsProcessed: 0, projectDocs: { verified: 1, pending: 0 } },
    })
    expect(second.ok && second.value.derivedRefreshPending).not.toBe(true)
    expect(await repository.list()).toEqual(before)
    expect(extractFacts).toHaveBeenCalledTimes(1)
    expect(store.embed).toHaveBeenCalledTimes(1)
  })
  it('no canonical project change is non-applicable, not a fabricated empty publication', async () => {
    vi.mocked(extractFacts).mockResolvedValueOnce({
      ok: true,
      value: { facts: [], summaryUpdate: 'none', conversationId: 'conv_a' },
    })
    expect(await run()).toMatchObject({
      ok: true,
      value: { projectDocs: { verified: 0, verifiedEmpty: 0, notApplicable: 1, pending: 0 } },
    })
    expect(regenerateProjectDocs).not.toHaveBeenCalled()
    expect((await journals())[0]).toHaveProperty('followUpAt')
  })
})

it.each([
  'wrong-key',
  'unknown-status',
  'private-code',
  'extra-content',
  'wrong-version',
  'incomplete-page',
] as const)('rejects malformed %s publication receipts without leaking payloads or repeating committed extraction', async (kind) => {
  const marker = 'PRIVATE_MALFORMED_RECEIPT'
  let stderr = ''
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += chunk
    return true
  })
  vi.mocked(regenerateProjectDocs).mockImplementationOnce(async (root, config, ids) => {
    const batch = await syntheticProjectDocumentBatch(root, config, ids)
    if (kind === 'wrong-key') batch.results[0].projectKey = factVersion('another-project')
    if (kind === 'unknown-status') Object.assign(batch.results[0], { status: marker })
    if (kind === 'private-code')
      Object.assign(batch.results[0], { status: 'failed', diagnosticCode: marker })
    if (kind === 'extra-content')
      Object.assign(batch.results[0], { text: marker, path: marker, error: marker })
    if (kind === 'wrong-version') Object.assign(batch, { version: 2 })
    if (kind === 'incomplete-page') batch.nextInputOffset = 1
    return batch
  })
  const first = await run()
  expect(first).toMatchObject({
    ok: true,
    value: {
      conversationsProcessed: 1,
      derivedRefreshPending: true,
      projectDocs: { verified: 0, pending: 1, diagnosticCodes: ['PROJECT_DOC_REFRESH_FAILED'] },
    },
  })
  expect((await journals())[0]).not.toHaveProperty('followUpAt')
  expect(JSON.stringify(first)).not.toContain(marker)
  expect(JSON.stringify(await journals())).not.toContain(marker)
  expect(stderr).not.toContain(marker)
  const before = await repository.list()
  expect(await run()).toMatchObject({
    ok: true,
    value: { conversationsProcessed: 0, projectDocs: { verified: 1, pending: 0 } },
  })
  expect(await repository.list()).toEqual(before)
  expect(extractFacts).toHaveBeenCalledTimes(1)
  expect(store.embed).toHaveBeenCalledTimes(1)
})

describe('post-freeze receipt applicability repair', () => {
  it.each([
    ['tag:a', 'PROJECT_DOC_SCOPE_NOT_APPLICABLE'],
    ['tag:a', 'PROJECT_DOC_NO_CHANGE'],
    ['global', 'PROJECT_DOC_NO_CHANGE'],
    ['tag:a', 'sparse-result'],
  ] as const)('rejects generator completion without applicability proof (%s, %s)', async (projectId, diagnosticCode) => {
    sessions = [session('conv_a', projectId)]
    vi.mocked(regenerateProjectDocs).mockImplementationOnce(async (root, config, ids) => {
      const batch = await syntheticProjectDocumentBatch(root, config, ids)
      if (diagnosticCode === 'sparse-result') delete batch.results[0]
      else Object.assign(batch.results[0], { status: 'not-applicable', diagnosticCode })
      return batch
    })
    const first = await run()
    expect(first).toMatchObject({
      ok: true,
      value: {
        conversationsProcessed: 1,
        memoriesCreated: 1,
        derivedRefreshPending: true,
        projectDocs: { verified: 0, notApplicable: 0, pending: 1 },
      },
    })
    expect((await journals())[0]).not.toHaveProperty('followUpAt')
    expect(await processed()).toContain('conv_a_member')
    const before = await repository.list()
    const second = await run()
    expect(second.ok && second.value.derivedRefreshPending).not.toBe(true)
    expect(await repository.list()).toEqual(before)
    expect(extractFacts).toHaveBeenCalledTimes(1)
    expect(store.update).toHaveBeenCalledTimes(1)
    expect(store.embed).toHaveBeenCalledTimes(1)
  })

  it.each([
    'PROJECT_DOC_SCOPE_NOT_APPLICABLE',
    'PROJECT_DOC_NO_CHANGE',
  ] as const)('rejects a completed changed journal with contradictory %s proof before treating it as done', async (diagnosticCode) => {
    expect((await run()).ok).toBe(true)
    const path = join(wallet, '.extraction-journal', factVersion('conv_a') + '.json')
    const original = await readFile(path, 'utf8')
    const changed = JSON.parse(original)
    expect(changed.actions[0].decision.action).toBe('ADD')
    changed.derivedFollowUp.projectDocument = {
      projectKey: factVersion('tag:a'),
      status: 'not-applicable',
      diagnosticCode,
    }
    await writeFile(path, JSON.stringify(changed))
    const before = await repository.list()
    expect((await run()).ok).toBe(false)
    expect(await repository.list()).toEqual(before)
    expect(extractFacts).toHaveBeenCalledTimes(1)
    expect(store.update).toHaveBeenCalledTimes(1)
    await writeFile(path, original)
    expect((await run()).ok).toBe(true)
    expect(await repository.list()).toEqual(before)
  })

  it.each([
    'base',
    'document',
    'both',
    'completed-follow-up',
  ] as const)('rejects %s additive proof on an incomplete journal, then performs base work after valid replay', async (mode) => {
    let interrupted = false
    vi.mocked(atomicWriteContained).mockImplementation(async (root, path, text, options) => {
      if (!interrupted && path.startsWith('.extraction-journal/') && JSON.parse(text).completedAt) {
        interrupted = true
        throw new Error('SYNTHETIC_FINAL_JOURNAL_INTERRUPTION')
      }
      return actualIO.atomicWriteContained(root, path, text, options)
    })
    expect((await run()).ok).toBe(false)
    expect(interrupted).toBe(true)
    vi.mocked(atomicWriteContained).mockImplementation(actualIO.atomicWriteContained)
    const path = join(wallet, '.extraction-journal', factVersion('conv_a') + '.json')
    const original = await readFile(path, 'utf8')
    const incomplete = JSON.parse(original)
    expect(incomplete.completedAt).toBeNull()
    expect(incomplete.actions[0].applied).toBe(true)
    const fabricated: Record<string, unknown> = { version: 1 }
    if (mode !== 'document') fabricated.baseRefreshedAt = '1900-01-01T00:00:00.000Z'
    if (mode !== 'base') {
      fabricated.projectDocumentAttemptedAt = '2099-01-01T00:00:00.000Z'
      fabricated.projectDocument = { projectKey: factVersion('tag:a'), status: 'verified-empty' }
    }
    incomplete.derivedFollowUp = fabricated
    if (mode === 'completed-follow-up') incomplete.followUpAt = '2099-01-01T00:00:00.000Z'
    await writeFile(path, JSON.stringify(incomplete))
    const before = await repository.list()
    expect((await run()).ok).toBe(false)
    expect(store.update).not.toHaveBeenCalled()
    expect(store.embed).not.toHaveBeenCalled()
    expect(await processed()).not.toContain('conv_a')
    expect(await repository.list()).toEqual(before)
    // Restore only the forged follow-up metadata in this owned fixture. The
    // real frozen canonical plan/effects are replayed by the unchanged engine.
    await writeFile(path, original)
    const retry = await run()
    expect(retry).toMatchObject({
      ok: true,
      value: { conversationsProcessed: 1, projectDocs: { verified: 1, pending: 0 } },
    })
    expect(extractFacts).toHaveBeenCalledTimes(1)
    expect(store.update).toHaveBeenCalledTimes(1)
    expect(store.embed).toHaveBeenCalledTimes(1)
    expect(await repository.list()).toEqual(before)
    expect(await processed()).toContain('conv_a_member')
  })

  it('preserves real all-NOOP journal completion without invoking the generator', async () => {
    await writeMemoryFile(wallet, old)
    reply('NOOP')
    const first = await run()
    expect(first).toMatchObject({
      ok: true,
      value: { memoriesNoop: 1, projectDocs: { verified: 0, notApplicable: 1, pending: 0 } },
    })
    expect(regenerateProjectDocs).not.toHaveBeenCalled()
    const path = join(wallet, '.extraction-journal', factVersion('conv_a') + '.json')
    const receipt = JSON.parse(await readFile(path, 'utf8')).derivedFollowUp.projectDocument
    expect(receipt).toMatchObject({
      status: 'not-applicable',
      diagnosticCode: 'PROJECT_DOC_NO_CHANGE',
    })
    expect((await run()).ok).toBe(true)
    expect(extractFacts).toHaveBeenCalledTimes(1)
    expect(store.update).toHaveBeenCalledTimes(1)
  })

  it('preserves changed global scope non-applicability and does not use timestamp ordering as proof', async () => {
    sessions = [session('conv_a', 'global')]
    expect(await run()).toMatchObject({
      ok: true,
      value: { memoriesCreated: 1, projectDocs: { verified: 0, notApplicable: 1, pending: 0 } },
    })
    const path = join(wallet, '.extraction-journal', factVersion('conv_a') + '.json')
    const completed = JSON.parse(await readFile(path, 'utf8'))
    expect(completed.derivedFollowUp.projectDocument.diagnosticCode).toBe(
      'PROJECT_DOC_SCOPE_NOT_APPLICABLE',
    )
    completed.derivedFollowUp.baseRefreshedAt = '2099-01-01T00:00:00.000Z'
    completed.derivedFollowUp.projectDocumentAttemptedAt = '1900-01-01T00:00:00.000Z'
    await writeFile(path, JSON.stringify(completed))
    expect((await run()).ok).toBe(true)
    expect(store.update).toHaveBeenCalledTimes(1)
  })
})
