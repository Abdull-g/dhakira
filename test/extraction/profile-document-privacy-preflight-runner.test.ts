import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { expect, it, vi } from 'vitest'

// Only synthetic source/model/QMD seams. Profile, documents, owner, journal and facts stay real.
vi.mock('../../src/extraction/extract.js', () => ({
  extractFacts: vi.fn(),
  buildExtractionHarness: vi.fn(() => ({})),
}))
vi.mock('../../src/salience/salience.js', () => ({ scoreSalience: vi.fn() }))
vi.mock('../../src/extraction/update.js', () => ({ processUpdates: vi.fn() }))
vi.mock('../../src/extraction/session-reconstructor.js', async (original) => ({
  ...(await original<typeof import('../../src/extraction/session-reconstructor.js')>()),
  reconstructSessions: vi.fn(),
}))

import { buildExtractionHarness, extractFacts } from '../../src/extraction/extract.js'
import { parseExtractionJournal } from '../../src/extraction/journal.js'
import { readExtractionState, runExtraction } from '../../src/extraction/runner.js'
import {
  reconstructSessions,
  type SessionFile,
} from '../../src/extraction/session-reconstructor.js'
import { processUpdates } from '../../src/extraction/update.js'
import { scoreSalience } from '../../src/salience/salience.js'
import { withProcessingActivity } from '../../src/store/automatic-privacy.js'
import { FactRepository, factVersion } from '../../src/store/fact-repository.js'
import { readOwnerPrivacy } from '../../src/store/owner-privacy.js'
import { initializeVerifiedPolicy } from '../../src/store/policy.js'
import { openWalletRuntime } from '../../src/store/wallet-runtime.js'
import { loadVerifiedDocument } from '../../src/synthesis/manifest.js'
import { projectDocPath } from '../../src/synthesis/project-doc.js'

it('real failed profile leaves canonical/source/project receipts durable and retries only unfinished follow-up', async () => {
  vi.clearAllMocks()
  const wallet = await mkdtemp(join(tmpdir(), 'profile-runner-'))
  const project = 'tag:profile-retry',
    id = 'profile_conv',
    member = 'profile_conv_member'
  const config = {
    model: 'forbidden',
    local: true,
    apiKey: '',
    baseUrl: 'https://invalid.example',
    consolidate: false,
  }
  const fact = {
    text: 'SYNTHETIC_PROJECT_FACT_NOT_GLOBAL',
    category: 'CONTEXT',
    confidence: 'HIGH',
  } as const
  const sourceText = [
    '---',
    'id: ' + id,
    'projectId: ' + project,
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
  const sourcePath = join(wallet, id + '.md')
  await writeFile(join(wallet, 'config.yaml'), 'incognito: false\n')
  await writeFile(sourcePath, sourceText)
  const session: SessionFile = {
    id,
    filePath: sourcePath,
    provenanceStatus: 'legacy',
    messageCount: 4,
    tool: 'synthetic',
    model: 'synthetic',
    timestamp: '2026-10-01T10:00:00.000Z',
    memberIds: [member],
  }
  vi.mocked(reconstructSessions).mockImplementation(async (_wallet, options) =>
    options?.processedIds?.has(id) ? [] : [session],
  )
  vi.mocked(extractFacts).mockImplementation(async (_c, _p, _s, _cfg, conversationId) => ({
    ok: true,
    value: { facts: [fact], summaryUpdate: 'summary', conversationId },
  }))
  vi.mocked(scoreSalience).mockResolvedValue({ score: 0.7, tier: 'standard', reason: 'synthetic' })
  vi.mocked(processUpdates).mockImplementation(async (facts) => ({
    ok: true,
    value: facts.map((f) => ({ action: 'ADD', fact: f })),
  }))
  const update = vi.fn().mockResolvedValue(undefined),
    embed = vi.fn().mockResolvedValue(undefined)
  const store = { update, embed } as unknown as QMDStore
  const owner = await openWalletRuntime(wallet)
  let passed = false
  const modelCounts = () =>
    [extractFacts, buildExtractionHarness, scoreSalience, processUpdates].map(
      (fn) => vi.mocked(fn).mock.calls.length,
    )
  const journal = async () => {
    const value = parseExtractionJournal(
      await readFile(join(wallet, '.extraction-journal', factVersion(id) + '.json'), 'utf8'),
      factVersion(id) + '.json',
    )
    expect(value).not.toBeNull()
    if (!value) throw Error('missing real journal')
    return value
  }
  const canonical = () =>
    owner.run('profile-test:canonical', async () =>
      Promise.all(
        (await new FactRepository(wallet).list()).map(async (f) => {
          const path = join(wallet, 'memories', f.id + '.md'),
            info = await stat(path)
          return {
            id: f.id,
            raw: await readFile(path, 'utf8'),
            ino: info.ino,
            mtimeMs: info.mtimeMs,
          }
        }),
      ),
    )
  const run = () =>
    withProcessingActivity(wallet, () => runExtraction(wallet, store, config), owner)
  try {
    await owner.run('profile-test:policy', () =>
      initializeVerifiedPolicy(wallet, { mode: 'same-project', acknowledgeLegacyOmission: true }),
    )
    await mkdir(join(wallet, 'profile.md'))
    const first = await run()
    expect(first).toMatchObject({
      ok: true,
      value: {
        conversationsProcessed: 1,
        memoriesCreated: 1,
        derivedRefreshPending: true,
        projectDocs: {
          status: 'complete',
          requested: 1,
          verified: 1,
          verifiedEmpty: 1,
          pending: 0,
        },
      },
    })
    const firstJournal = await journal()
    expect(firstJournal.completedAt).toEqual(expect.any(String))
    expect(firstJournal.actions).toHaveLength(1)
    expect(firstJournal.actions.every((a) => a.applied)).toBe(true)
    expect(firstJournal.followUpAt).toBeUndefined()
    expect(firstJournal.derivedFollowUp?.baseRefreshedAt).toBeUndefined()
    expect(firstJournal.derivedFollowUp?.projectDocument).toMatchObject({
      status: 'verified-empty',
    })
    expect(firstJournal.derivedFollowUp?.projectDocumentAttempts).toBe(1)
    const firstState = await owner.run('profile-test:state', () => readExtractionState(wallet))
    expect(firstState.processedConversationIds).toEqual(expect.arrayContaining([id, member]))
    expect(firstState.extractionRequested).toBe(true)
    expect(await owner.run('profile-test:permission', () => readOwnerPrivacy(owner))).toMatchObject(
      { effective: { processing: 'allowed' } },
    )
    expect(
      await owner.run('profile-test:project', () =>
        loadVerifiedDocument(wallet, 'project-brief', project),
      ),
    ).toMatchObject({ status: 'verified' })
    const before = await canonical(),
      counts = modelCounts()
    expect(before).toHaveLength(1)
    expect(before[0].raw).toContain(fact.text)
    expect(counts).toEqual([1, 1, 1, 1])
    expect(update).toHaveBeenCalledTimes(1)
    expect(embed).toHaveBeenCalledTimes(1)
    expect((await stat(join(wallet, 'profile.md'))).isDirectory()).toBe(true)
    const firstProjectBytes = await readFile(projectDocPath(wallet, project), 'utf8')
    expect(firstProjectBytes).toContain('dhakiraDerived:')

    // Only repair the synthetic destination. No runner/journal edits or canonical replay.
    await rm(join(wallet, 'profile.md'), { recursive: true })
    const second = await run()
    expect(second).toMatchObject({
      ok: true,
      value: {
        conversationsProcessed: 0,
        memoriesCreated: 0,
        projectDocs: { status: 'complete', requested: 1, verified: 1, pending: 0 },
      },
    })
    expect(second.ok && second.value.derivedRefreshPending).not.toBe(true)
    expect(modelCounts()).toEqual(counts)
    expect(await canonical()).toEqual(before)
    expect(await readFile(sourcePath, 'utf8')).toBe(sourceText)
    const secondJournal = await journal()
    expect(secondJournal.actions).toEqual(firstJournal.actions)
    expect(secondJournal.completedAt).toBe(firstJournal.completedAt)
    expect(secondJournal.derivedFollowUp?.baseRefreshedAt).toEqual(expect.any(String))
    expect(secondJournal.followUpAt).toEqual(expect.any(String))
    expect(secondJournal.derivedFollowUp?.projectDocumentAttempts).toBe(2)
    expect(secondJournal.derivedFollowUp?.projectDocument).toMatchObject({
      status: 'verified-empty',
    })
    const secondState = await owner.run('profile-test:state', () => readExtractionState(wallet))
    expect(secondState.extractionRequested).toBe(false)
    expect(secondState.processedConversationIds).toEqual(firstState.processedConversationIds)
    // Actual failed profile had NO base checkpoint: base/project work legitimately repeats.
    expect(update).toHaveBeenCalledTimes(2)
    expect(embed).toHaveBeenCalledTimes(2)
    const profile = await owner.run('profile-test:profile', () =>
      loadVerifiedDocument(wallet, 'profile', 'global'),
    )
    expect(profile).toMatchObject({ status: 'verified', text: null, sourceRefs: [] })
    expect(await readFile(join(wallet, 'profile.md'), 'utf8')).not.toContain(fact.text)
    expect(
      await owner.run('profile-test:project', () =>
        loadVerifiedDocument(wallet, 'project-brief', project),
      ),
    ).toMatchObject({ status: 'verified' })
    const secondProjectBytes = await readFile(projectDocPath(wallet, project), 'utf8')
    if (process.env.DHAKIRA_PROFILE_RESULTS)
      await appendFile(
        process.env.DHAKIRA_PROFILE_RESULTS,
        JSON.stringify({
          integration: true,
          wallet,
          first,
          second,
          firstJournal,
          secondJournal,
          firstState,
          secondState,
          modelCounts: counts,
          canonicalUnchanged: true,
          baseUpdateCalls: update.mock.calls.length,
          embedCalls: embed.mock.calls.length,
          projectBytesChanged: firstProjectBytes !== secondProjectBytes,
        }) + '\n',
      )
    passed = true
  } finally {
    await owner.close()
    expect(owner.status().phase).toBe('closed')
    expect(owner.ownershipCapability().mode).toBe('file-nonce-only')
    if (process.env.DHAKIRA_PROFILE_RESULTS)
      await appendFile(
        process.env.DHAKIRA_PROFILE_RESULTS,
        JSON.stringify({
          integrationOwner: true,
          wallet,
          phase: owner.status().phase,
          mode: owner.ownershipCapability().mode,
          passed,
        }) + '\n',
      )
    vi.restoreAllMocks()
    if (passed && process.env.DHAKIRA_PROFILE_KEEP_ROOTS !== '1')
      await rm(wallet, { recursive: true })
  }
}, 60_000)
