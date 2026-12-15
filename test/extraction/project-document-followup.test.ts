import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/extraction/extract.js', () => ({
  extractFacts: vi.fn(),
  buildExtractionHarness: vi.fn(() => ({})),
}))
vi.mock('../../src/salience/salience.js', () => ({ scoreSalience: vi.fn() }))
vi.mock('../../src/extraction/update.js', () => ({ processUpdates: vi.fn() }))
vi.mock('../../src/extraction/profile-gen.js', () => ({ regenerateProfile: vi.fn() }))
vi.mock('../../src/store/consolidate.js', () => ({ runConsolidation: vi.fn() }))
vi.mock('../../src/store/forget.js', () => ({ runForget: vi.fn() }))
vi.mock('../../src/extraction/session-reconstructor.js', async (original) => ({
  ...(await original<typeof import('../../src/extraction/session-reconstructor.js')>()),
  reconstructSessions: vi.fn(),
}))

import { buildExtractionHarness, extractFacts } from '../../src/extraction/extract.js'
import { regenerateProfile } from '../../src/extraction/profile-gen.js'
import { runExtraction } from '../../src/extraction/runner.js'
import {
  reconstructSessions,
  type SessionFile,
} from '../../src/extraction/session-reconstructor.js'
import { processUpdates } from '../../src/extraction/update.js'
import { scoreSalience } from '../../src/salience/salience.js'
import { runConsolidation } from '../../src/store/consolidate.js'
import { FactRepository, factVersion } from '../../src/store/fact-repository.js'
import { runForget } from '../../src/store/forget.js'
import { initializeVerifiedPolicy } from '../../src/store/policy.js'
import { withWalletActivity } from '../../src/store/wallet-runtime.js'
import { loadVerifiedDocument } from '../../src/synthesis/manifest.js'
import { projectDocPath } from '../../src/synthesis/project-doc.js'

const CONFIG = {
  model: 'forbidden',
  local: true,
  apiKey: '',
  baseUrl: 'https://invalid.example',
  consolidate: true,
}
const FACT = { text: 'SYNTHETIC_PRIVATE_FACT', category: 'CONTEXT', confidence: 'HIGH' } as const
let wallet: string, sessions: SessionFile[], store: QMDStore
const nativeTimeout = globalThis.setTimeout
beforeEach(async () => {
  vi.clearAllMocks()
  wallet = await mkdtemp(join(tmpdir(), 'project-followup-'))
  sessions = []
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    callback: (...args: unknown[]) => void,
    _ms?: number,
    ...args: unknown[]
  ) => nativeTimeout(callback, 0, ...args)) as typeof setTimeout)
  vi.mocked(reconstructSessions).mockImplementation(async (_wallet, options) =>
    sessions.filter((s) => !options?.processedIds?.has(s.id)),
  )
  vi.mocked(extractFacts).mockImplementation(async (_c, _p, _s, _cfg, id) => ({
    ok: true,
    value: { facts: [FACT], summaryUpdate: 'summary', conversationId: id },
  }))
  vi.mocked(scoreSalience).mockResolvedValue({ score: 0.7, tier: 'standard', reason: 'synthetic' })
  vi.mocked(processUpdates).mockImplementation(async (facts) => ({
    ok: true,
    value: facts.map((fact) => ({ action: 'ADD', fact })),
  }))
  vi.mocked(regenerateProfile).mockResolvedValue({ ok: true, value: '' })
  vi.mocked(runConsolidation).mockResolvedValue({
    ok: true,
    value: {
      clustersFound: 0,
      merged: 0,
      leftAsIs: 0,
      sourcesSuperseded: 0,
      replacementsPersisted: 0,
      partial: 0,
      failed: 0,
      reindexAttempted: false,
      reindexed: false,
    },
  })
  vi.mocked(runForget).mockResolvedValue({
    ok: true,
    value: {
      scanned: 0,
      forgotten: 0,
      byReason: { expired: 0, supersededAged: 0 },
      skippedCore: 0,
      failed: 0,
      status: 'complete',
      mutationAttempted: false,
      reindexAttempted: false,
      reindexed: false,
    },
  })
  store = {
    update: vi.fn().mockResolvedValue(undefined),
    embed: vi.fn().mockResolvedValue(undefined),
  } as unknown as QMDStore
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(wallet, { recursive: true, force: true })
})
async function source(id: string, projectId: string) {
  const content = [
    '---',
    'id: ' + id,
    'projectId: ' + projectId,
    'timestamp: 2026-10-01T10:00:00.000Z',
    'incognito: false',
    '---',
    '',
    '## User',
    'We chose a new database for our production system.',
    '## Assistant',
    'I understand the important decision.',
    '## User',
    'Please remember this choice for the future.',
    '## Assistant',
    'Acknowledged.',
  ].join('\n')
  const filePath = join(wallet, id + '.md')
  await writeFile(filePath, content)
  sessions.push({
    id,
    filePath,
    provenanceStatus: 'legacy',
    messageCount: 4,
    tool: 'synthetic',
    model: 'synthetic',
    timestamp: '2026-10-01T10:00:00.000Z',
    memberIds: [id + '_member'],
  })
}
async function ready() {
  await initializeVerifiedPolicy(wallet, { mode: 'same-project', acknowledgeLegacyOmission: true })
}
async function journal(id: string) {
  return JSON.parse(
    await readFile(join(wallet, '.extraction-journal', factVersion(id) + '.json'), 'utf8'),
  )
}
async function state() {
  return JSON.parse(await readFile(join(wallet, '.extraction-state.json'), 'utf8'))
}
async function canonicalSnapshot() {
  const facts = await new FactRepository(wallet).list()
  return Promise.all(
    facts.map(async (f) => {
      const path = join(wallet, 'memories', f.id + '.md')
      const info = await stat(path)
      return { id: f.id, raw: await readFile(path, 'utf8'), ino: info.ino, mtimeMs: info.mtimeMs }
    }),
  )
}
function modelCounts() {
  return [
    extractFacts,
    buildExtractionHarness,
    scoreSalience,
    processUpdates,
    store.embed,
    regenerateProfile,
    runConsolidation,
  ].map((fn) => vi.mocked(fn).mock.calls.length)
}
const run = () => runExtraction(wallet, store, CONFIG)

describe('derived-only document retries after durable canonical commits', () => {
  it('checkpoints each successful project, preserves source acknowledgements, and retries actual failure without model calls or canonical rewrites', async () => {
    await ready()
    await source('conv_a', 'tag:a')
    await source('conv_b', 'tag:b')
    await mkdir(projectDocPath(wallet, 'tag:a'), { recursive: true })
    const first = await run()
    expect(first).toMatchObject({
      ok: true,
      value: {
        conversationsProcessed: 2,
        memoriesCreated: 2,
        derivedRefreshPending: true,
        projectDocs: {
          status: 'partial',
          requested: 2,
          verified: 1,
          verifiedEmpty: 1,
          pending: 1,
          deferred: 0,
        },
      },
    })
    const a = await journal('conv_a'),
      b = await journal('conv_b')
    expect(a.completedAt).toEqual(expect.any(String))
    expect(a.followUpAt).toBeUndefined()
    expect(a.derivedFollowUp).toMatchObject({
      version: 1,
      baseRefreshedAt: expect.any(String),
      projectDocument: { status: 'failed' },
    })
    expect(b.derivedFollowUp).toMatchObject({
      version: 1,
      projectDocument: { status: 'verified-empty' },
    })
    expect(b.followUpAt).toEqual(expect.any(String))
    expect((await state()).processedConversationIds).toEqual(
      expect.arrayContaining(['conv_a', 'conv_b', 'conv_a_member', 'conv_b_member']),
    )
    expect((await state()).extractionRequested).toBe(true)
    const before = await canonicalSnapshot(),
      counts = modelCounts(),
      docB = await readFile(projectDocPath(wallet, 'tag:b'), 'utf8')
    const journalB = await readFile(
      join(wallet, '.extraction-journal', factVersion('conv_b') + '.json'),
      'utf8',
    )
    await rm(projectDocPath(wallet, 'tag:a'), { recursive: true })
    const second = await run()
    expect(second).toMatchObject({
      ok: true,
      value: {
        conversationsProcessed: 0,
        memoriesCreated: 0,
        projectDocs: {
          status: 'complete',
          requested: 1,
          verified: 1,
          verifiedEmpty: 1,
          pending: 0,
        },
      },
    })
    expect(second.ok && second.value.derivedRefreshPending).not.toBe(true)
    expect(modelCounts()).toEqual(counts)
    expect(store.update).toHaveBeenCalledTimes(1)
    expect(await canonicalSnapshot()).toEqual(before)
    expect(await readFile(projectDocPath(wallet, 'tag:b'), 'utf8')).toBe(docB)
    expect(
      await readFile(join(wallet, '.extraction-journal', factVersion('conv_b') + '.json'), 'utf8'),
    ).toBe(journalB)
    expect((await journal('conv_a')).derivedFollowUp.projectDocument.status).toBe('verified-empty')
    expect((await state()).extractionRequested).toBe(false)
    expect(
      (
        await withWalletActivity(wallet, 'test:project-document-readback', () =>
          loadVerifiedDocument(wallet, 'project-brief', 'tag:a'),
        )
      ).status,
    ).toBe('verified')
  })
  it('missing policy is retryable document failure, not verified empty; adding policy repairs only documents', async () => {
    await source('conv_a', 'tag:a')
    expect(await run()).toMatchObject({
      ok: true,
      value: { derivedRefreshPending: true, projectDocs: { pending: 1, verified: 0 } },
    })
    expect((await journal('conv_a')).derivedFollowUp.projectDocument.status).toBe(
      'policy-needs-review',
    )
    const before = await canonicalSnapshot(),
      counts = modelCounts()
    await ready()
    expect(await run()).toMatchObject({
      ok: true,
      value: { conversationsProcessed: 0, projectDocs: { verifiedEmpty: 1, pending: 0 } },
    })
    expect(modelCounts()).toEqual(counts)
    expect(await canonicalSnapshot()).toEqual(before)
  })
  it('non-applicable scope is settled without claiming any verified document', async () => {
    await source('conv_a', 'global')
    const result = await run()
    expect(result).toMatchObject({
      ok: true,
      value: { projectDocs: { verified: 0, notApplicable: 1, pending: 0 } },
    })
    expect(result.ok && result.value.derivedRefreshPending).not.toBe(true)
    expect((await journal('conv_a')).derivedFollowUp.projectDocument).toMatchObject({
      status: 'not-applicable',
    })
  })
  it('leaves historical followUpAt journals byte-identical and labels their attempt as unverified', async () => {
    const id = 'legacy_completed'
    await mkdir(join(wallet, '.extraction-journal'))
    const raw = JSON.stringify({
      version: 1,
      id,
      sourceDigest: factVersion('legacy'),
      memberIds: [],
      projectId: 'tag:legacy',
      timestamp: '2026-10-01T00:00:00.000Z',
      facts: [],
      summaryUpdate: '',
      actions: [],
      completedAt: '2026-10-01T00:00:01.000Z',
      followUpAt: '2026-10-01T00:00:02.000Z',
    })
    const path = join(wallet, '.extraction-journal', factVersion(id) + '.json')
    await writeFile(path, raw)
    expect(await run()).toMatchObject({
      ok: true,
      value: { projectDocs: { legacyUnverifiedJournals: 1, verified: 0 } },
    })
    expect(await readFile(path, 'utf8')).toBe(raw)
    expect(store.embed).not.toHaveBeenCalled()
    expect(extractFacts).not.toHaveBeenCalled()
    expect((await state()).extractionRequested).toBe(false)
  })
  it('bounds project work and advances past a full failed page instead of starving later projects', async () => {
    await ready()
    for (let i = 0; i < 18; i++) {
      await source('conv_' + i, 'tag:p' + i)
      if (i < 16) await mkdir(projectDocPath(wallet, 'tag:p' + i), { recursive: true })
    }
    expect(await run()).toMatchObject({
      ok: true,
      value: {
        projectDocs: { status: 'limited', requested: 18, pending: 18, deferred: 2, verified: 0 },
      },
    })
    const before = await canonicalSnapshot(),
      counts = modelCounts()
    const second = await run()
    expect(second).toMatchObject({
      ok: true,
      value: { conversationsProcessed: 0, projectDocs: { verified: 2, pending: 16, deferred: 2 } },
    })
    expect((await journal('conv_16')).followUpAt).toEqual(expect.any(String))
    expect((await journal('conv_17')).followUpAt).toEqual(expect.any(String))
    for (let i = 0; i < 16; i++) await rm(projectDocPath(wallet, 'tag:p' + i), { recursive: true })
    const third = await run()
    expect(third).toMatchObject({
      ok: true,
      value: { projectDocs: { status: 'complete', verified: 16, pending: 0, deferred: 0 } },
    })
    expect(third.ok && third.value.derivedRefreshPending).not.toBe(true)
    expect(modelCounts()).toEqual(counts)
    expect(await canonicalSnapshot()).toEqual(before)
    expect(await readdir(join(wallet, 'memories'))).toHaveLength(18)
  }, 30_000)
})

it('resumes deferred projects even when earlier failure timestamps move backwards', async () => {
  await ready()
  const repository = new FactRepository(wallet)
  await mkdir(join(wallet, '.extraction-journal'), { recursive: true })
  for (let i = 0; i < 17; i++) {
    const id = 'clock_' + String(i).padStart(2, '0'),
      projectId = 'tag:clock-' + i
    const sourceDigest = factVersion(id),
      operationId = factVersion(id + ':' + sourceDigest + ':0')
    const memoryId = 'mem_' + operationId.slice(0, 32)
    const text = [
      '---',
      'id: ' + memoryId,
      'source: ' + id,
      'projectId: ' + projectId,
      'operationId: ' + operationId,
      'category: CONTEXT',
      'confidence: HIGH',
      'salienceScore: 0.7',
      'salienceTier: standard',
      'invalidatedAt: null',
      '---',
      '',
      FACT.text,
    ].join('\n')
    await repository.create(memoryId, text)
    const fact = { ...FACT, salience: { score: 0.7, tier: 'standard', reason: 'synthetic' } }
    await writeFile(
      join(wallet, '.extraction-journal', factVersion(id) + '.json'),
      JSON.stringify({
        version: 1,
        id,
        sourceDigest,
        projectId,
        memberIds: [],
        timestamp: '2026-01-01T00:00:00.000Z',
        summaryUpdate: '',
        facts: [fact],
        actions: [
          {
            operationId,
            applied: true,
            decision: { action: 'ADD', fact },
            replacement: { id: memoryId, content: text },
          },
        ],
        completedAt: '2026-01-01T00:00:00.000Z',
        derivedFollowUp: {
          version: 1,
          baseRefreshedAt: '2026-01-01T00:00:00.000Z',
          projectDocumentAttemptedAt: '2099-01-01T00:00:00.000Z',
          projectDocument: {
            projectKey: factVersion(projectId),
            status: 'failed',
            diagnosticCode: 'PROJECT_DOC_REFRESH_FAILED',
          },
        },
      }),
    )
    if (i < 16) await mkdir(projectDocPath(wallet, projectId), { recursive: true })
  }
  const before = await canonicalSnapshot()
  expect(await run()).toMatchObject({
    ok: true,
    value: { projectDocs: { verified: 0, deferred: 1 } },
  })
  expect(await run()).toMatchObject({ ok: true, value: { projectDocs: { verified: 1 } } })
  expect((await journal('clock_16')).followUpAt).toEqual(expect.any(String))
  expect(modelCounts()).toEqual([0, 0, 0, 0, 0, 0, 0])
  expect(await canonicalSnapshot()).toEqual(before)
}, 30_000)
