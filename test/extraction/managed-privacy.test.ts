import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  commitCapturePlan,
  createCapturePlan,
  prepareCapturePlan,
} from '../../src/capture/commit.js'
import {
  admitCapturePrivacy,
  captureScope,
  observeCapturePrivacy,
} from '../../src/capture/privacy.js'
import { getDefaults } from '../../src/config/defaults.js'
import { extractFacts, resolveExtractor } from '../../src/extraction/extract.js'
import {
  buildMemoryContent,
  readExtractionState,
  runExtraction,
} from '../../src/extraction/runner.js'
import { reconstructSessions } from '../../src/extraction/session-reconstructor.js'
import { ModelHarness } from '../../src/harness/harness.js'
import { scoreSalience } from '../../src/salience/salience.js'
import {
  assertProcessingPrivacy,
  processingStamp,
  validProcessingStamp,
  withProcessingActivity,
  withProcessingSources,
} from '../../src/store/automatic-privacy.js'
import { runConsolidation } from '../../src/store/consolidate.js'
import { FactRepository } from '../../src/store/fact-repository.js'
import {
  commitOwnerPrivacy,
  previewOwnerPrivacy,
  readOwnerPrivacy,
} from '../../src/store/owner-privacy.js'
import type { PrivacyChange } from '../../src/store/owner-privacy-types.js'
import { initializeVerifiedPolicy } from '../../src/store/policy.js'
import { withWalletWriteLock } from '../../src/store/wallet-lock.js'
import {
  inspectWalletRuntime,
  openWalletRuntime,
  type WalletRuntime,
} from '../../src/store/wallet-runtime.js'

vi.mock('../../src/extraction/extract.js', async (original) => ({
  ...(await original<typeof import('../../src/extraction/extract.js')>()),
  extractFacts: vi.fn(),
  resolveExtractor: vi.fn(),
  buildExtractionHarness: vi.fn(),
}))
vi.mock('../../src/salience/salience.js', () => ({ scoreSalience: vi.fn() }))
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})
const native = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
let wallet: string, owner: WalletRuntime, store: QMDStore
const handles: Awaited<ReturnType<typeof fs.open>>[] = []
const releases: Array<() => void> = []
const jobs: Promise<unknown>[] = []
// These tests exercise the model boundary with a mocked, explicitly authorized extractor.
const config = { ...getDefaults().extraction, local: true }
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  releases.push(resolve)
  return { promise, resolve }
}
async function change(change: PrivacyChange) {
  return owner.run('test:privacy', async () => {
    const s = await readOwnerPrivacy(owner)
    const p = await previewOwnerPrivacy(owner, { expectedRevision: s.revision!, change })
    return commitOwnerPrivacy(owner, {
      operationId: p.operationId,
      previewDigest: p.previewDigest,
      expectedRevision: p.expectedRevision,
      confirmation: 'apply',
    })
  })
}
async function enroll() {
  expect(await change({ kind: 'exclude-project', projectId: 'explicit:other' })).toMatchObject({
    state: 'complete',
  })
}
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
async function capture(seed: string, pairs = 2) {
  return owner.run('test:capture', async () => {
    const eventId = 'event_' + hash(seed),
      id = 'conv_' + hash(seed)
    const content = [
      '---',
      'id: ' + id,
      'tool: claude-code',
      'provider: hook',
      'model: synthetic',
      'timestamp: 2026-10-09T00:00:00.000Z',
      'projectId: explicit:alpha',
      'sessionId: native-a',
      'sourceSessionId: native-a',
      'incognito: false',
      'captureLedger: 1',
      'eventId: ' + eventId,
      '---',
      ...Array.from(
        { length: pairs },
        () =>
          '## User\nRemember the synthetic PostgreSQL decision for this project.\n\n## Assistant\nThe immutable project decision is recorded.\n',
      ),
    ].join('\n')
    const snapshot = await observeCapturePrivacy(wallet)
    const plan = createCapturePlan({
      schemaVersion: 1,
      eventId,
      requestDigest: hash('request' + seed),
      tool: 'claude-code',
      projectId: 'explicit:alpha',
      timestamp: '2026-10-09T00:00:00.000Z',
      sourceSessionId: 'native-a',
      policyRevision: snapshot.revision,
      intent: { index: false, extract: true },
      outputs: [{ kind: 'archive', id, path: 'conversations/events/' + id + '.md', content }],
    })
    const privacy = await admitCapturePrivacy(wallet, captureScope(plan), { snapshot })
    const prepared = await prepareCapturePlan(wallet, plan, { authorize: async () => {}, privacy })
    if (!prepared.ok) throw prepared.error
    const committed = await commitCapturePlan(wallet, prepared.value.plan, {
      authorize: async () => {},
      privacy,
    })
    if (!committed.ok) throw committed.error
    return id
  })
}
beforeEach(async () => {
  vi.clearAllMocks()
  vi.mocked(scoreSalience).mockResolvedValue({ score: 0.7, tier: 'standard', reason: 'synthetic' })
  handles.length = 0
  vi.mocked(fs.open).mockImplementation(async (...args) => {
    const h = await native.open(...args)
    handles.push(h)
    return h
  })
  wallet = await fs.mkdtemp(join(tmpdir(), 'processing-privacy-'))
  owner = await openWalletRuntime(wallet)
  store = {
    update: vi.fn(),
    embed: vi.fn(),
    search: vi.fn(),
    searchLex: vi.fn(),
  } as unknown as QMDStore
  vi.mocked(extractFacts).mockImplementation(async (_text, _profile, _summary, _config, id) => ({
    ok: true,
    value: { facts: [], summaryUpdate: 'synthetic current summary', conversationId: id },
  }))
})
afterEach(async () => {
  for (const r of releases.splice(0)) r()
  await Promise.allSettled(jobs.splice(0))
  await owner.close({ timeoutMs: 2000 })
  expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
  expect(handles.every((h) => h.fd === -1)).toBe(true)
  vi.restoreAllMocks()
  await fs.rm(wallet, { recursive: true, force: true })
})
it('initial durable pause blocks direct extraction before intent or model and consolidation before setup', async () => {
  await change({ kind: 'set-paused', enabled: true })
  expect(await owner.run('test', () => runExtraction(wallet, store, config))).toMatchObject({
    ok: false,
  })
  expect(await owner.run('test', () => runConsolidation(wallet, store, config))).toMatchObject({
    ok: false,
  })
  expect(extractFacts).not.toHaveBeenCalled()
  await expect(fs.stat(join(wallet, '.extraction-state.json'))).rejects.toMatchObject({
    code: 'ENOENT',
  })
  expect(store.update).not.toHaveBeenCalled()
})
it('fresh current captures process while legacy counters and archives remain held, opaque derived work never starts', async () => {
  const old = await capture('old')
  await fs.writeFile(
    join(wallet, '.extraction-state.json'),
    JSON.stringify({
      processedConversationIds: [],
      rollingSummary: 'OLD SECRET',
      rollingSummaries: { global: 'OLD SECRET' },
      lastRunAt: null,
      capturedSinceLastTrigger: 100,
      extractionRequested: true,
    }),
  )
  await enroll()
  const fresh = await capture('fresh')
  const sessions = await owner.run('test', () => reconstructSessions(wallet))
  expect(sessions).toHaveLength(1)
  expect(sessions[0].memberIds).toEqual([fresh])
  expect(sessions[0].processingPrivacy?.sources).toHaveLength(1)
  await owner.run('test', () =>
    initializeVerifiedPolicy(wallet, { mode: 'same-project', acknowledgeLegacyOmission: true }),
  )
  const result = await owner.run('test', () => runExtraction(wallet, store, config))
  expect(result).toMatchObject({
    ok: true,
    value: { conversationsProcessed: 1, derivedRefreshPending: true },
  })
  expect(extractFacts).toHaveBeenCalledTimes(1)
  expect(vi.mocked(extractFacts).mock.calls[0][2]).toBe('')
  const state = await readExtractionState(wallet)
  expect(state.capturedSinceLastTrigger).toBe(100)
  expect(state.extractionRequested).toBe(true)
  expect(state.rollingSummary).toBe('OLD SECRET')
  expect(state.processingCurrent?.processedConversationIds).toContain(fresh)
  expect(state.processingCurrent?.processedConversationIds).not.toContain(old)
  expect(store.update).not.toHaveBeenCalled()
  expect(store.embed).not.toHaveBeenCalled()
})
it('pause commits while extraction model holds fact lock; late model output gets no journal/checkpoint', async () => {
  await capture('late')
  const entered = gate(),
    release = gate()
  vi.mocked(extractFacts).mockImplementation(async (_a, _b, _c, _d, id) => {
    entered.resolve()
    await release.promise
    return { ok: true, value: { facts: [], summaryUpdate: 'late', conversationId: id } }
  })
  const job = owner.run('test:extract', () => runExtraction(wallet, store, config))
  jobs.push(job)
  await entered.promise
  const receipt = await change({ kind: 'set-paused', enabled: true })
  expect(receipt).toMatchObject({ state: 'complete', durable: true })
  release.resolve()
  expect(await job).toMatchObject({ ok: false })
  await expect(fs.stat(join(wallet, '.extraction-journal'))).rejects.toMatchObject({
    code: 'ENOENT',
  })
  expect((await readExtractionState(wallet)).processedConversationIds).toEqual([])
})
it('harness result cutoff prevents retry and floor under real runtime with prompt pause', async () => {
  const entered = gate(),
    release = gate(),
    floor = vi.fn(() => 1)
  const generate = vi.fn(async () => {
    entered.resolve()
    await release.promise
    return { text: 'invalid', constrained: true }
  })
  const harness = new ModelHarness({ generate, supportsConstraint: () => true })
  const job = withProcessingActivity(
    wallet,
    () =>
      withWalletWriteLock(wallet, () =>
        harness.run(
          { name: 'test', schema: { jsonSchema: {}, validate: () => null }, floor },
          'synthetic',
        ),
      ),
    owner,
  )
  jobs.push(job)
  await entered.promise
  expect(await change({ kind: 'set-paused', enabled: true })).toMatchObject({ state: 'complete' })
  release.resolve()
  await expect(job).rejects.toThrow()
  expect(generate).toHaveBeenCalledTimes(1)
  expect(floor).not.toHaveBeenCalled()
})
it('unpaused native legacy harness positive and source stamp validation', async () => {
  const generate = vi.fn(async () => ({ text: '1', constrained: true }))
  const value = await withProcessingActivity(
    wallet,
    () =>
      new ModelHarness({ generate, supportsConstraint: () => true }).run(
        { name: 'test', schema: { jsonSchema: {}, validate: (x) => (x === 1 ? 1 : null) } },
        'synthetic',
      ),
    owner,
  )
  expect(value).toMatchObject({ ok: true, value: { value: 1 } })
  await withProcessingActivity(
    wallet,
    async () => {
      expect(validProcessingStamp(processingStamp())).toBe(true)
      expect(validProcessingStamp({ ...processingStamp(), version: 2 })).toBe(false)
    },
    owner,
  )
})
it('pause resume and owner restart never revive old captures or fake source context', async () => {
  await enroll()
  await capture('aba')
  await change({ kind: 'set-paused', enabled: true })
  await change({ kind: 'set-paused', enabled: false })
  await owner.close()
  owner = await openWalletRuntime(wallet)
  expect(await owner.run('test', () => reconstructSessions(wallet))).toEqual([])
  await withProcessingActivity(
    wallet,
    async () => {
      await expect(
        withProcessingSources(wallet, processingStamp(), async () => assertProcessingPrivacy(true)),
      ).rejects.toThrow()
    },
    owner,
  )
  await capture('after-restart')
  expect(await owner.run('test', () => reconstructSessions(wallet))).toHaveLength(1)
})

it('holds old completed journals unchanged after owner restart without starving fresh work', async () => {
  await capture('journal-old')
  await owner.run('test', () =>
    initializeVerifiedPolicy(wallet, { mode: 'same-project', acknowledgeLegacyOmission: true }),
  )
  // Avoid opaque legacy follow-ups in this setup: enroll then create a source/journal.
  await enroll()
  await capture('journal-enrolled')
  expect(await owner.run('test', () => runExtraction(wallet, store, config))).toMatchObject({
    ok: true,
  })
  const names = await fs.readdir(join(wallet, '.extraction-journal'))
  expect(names).toHaveLength(1)
  const path = join(wallet, '.extraction-journal', names[0]),
    before = await fs.readFile(path, 'utf8')
  await change({ kind: 'set-paused', enabled: true })
  await change({ kind: 'set-paused', enabled: false })
  await owner.close()
  owner = await openWalletRuntime(wallet)
  vi.mocked(extractFacts).mockClear()
  await capture('journal-fresh')
  expect(await owner.run('test', () => runExtraction(wallet, store, config))).toMatchObject({
    ok: true,
    value: { conversationsProcessed: 1 },
  })
  expect(await fs.readFile(path, 'utf8')).toBe(before)
  expect(extractFacts).toHaveBeenCalledTimes(1)
})
it('every entered short journal effect settles before pause; no later completion acknowledgement', async () => {
  await enroll()
  await capture('checkpoint-cut')
  const actual = await import('../../src/utils/atomic-file.js')
  const entered = gate(),
    release = gate()
  const original = actual.atomicWriteContained
  const spy = vi.spyOn(actual, 'atomicWriteContained')
  spy.mockImplementation(async (...args) => {
    await original(...args)
    if (args[1].startsWith('.extraction-journal/')) {
      entered.resolve()
      await release.promise
    }
  })
  const job = owner.run('test', () => runExtraction(wallet, store, config))
  jobs.push(job)
  await entered.promise
  const pause = change({ kind: 'set-paused', enabled: true })
  jobs.push(pause)
  // Observe the actual cutoff before permitting the already-entered publication to finish.
  for (let i = 0; i < 100; i++) {
    const s = await owner.run('test:observe', () => readOwnerPrivacy(owner))
    if (s.barrier !== 'open') break
    await new Promise((r) => setTimeout(r, 1))
  }
  release.resolve()
  expect(await pause).toMatchObject({ state: 'complete' })
  expect(await job).toMatchObject({ ok: false })
  const names = await fs.readdir(join(wallet, '.extraction-journal'))
  const j = JSON.parse(await fs.readFile(join(wallet, '.extraction-journal', names[0]), 'utf8'))
  expect(j.completedAt).toBeNull()
  expect((await readExtractionState(wallet)).processingCurrent).toBeUndefined()
})

it('filters unknown and excluded receipt identities before source grouping while fresh exact sources survive', async () => {
  await enroll()
  await capture('exact-source')
  await withProcessingActivity(
    wallet,
    async () => {
      const { processingSourceAllowed } = await import('../../src/store/automatic-privacy.js')
      const { readCommittedCapture } = await import('../../src/capture/commit.js')
      const found = await readCommittedCapture(wallet, 'event_' + hash('exact-source'))
      if (!found.ok || !found.value) throw new Error('missing fixture')
      expect(await processingSourceAllowed(wallet, found.value)).toBe(true)
      expect(
        await processingSourceAllowed(wallet, {
          ...found.value,
          plan: { ...found.value.plan, projectId: 'global' },
        }),
      ).toBe(false)
      expect(
        await processingSourceAllowed(wallet, {
          ...found.value,
          plan: { ...found.value.plan, projectId: 'explicit:other' },
        }),
      ).toBe(false)
    },
    owner,
  )
  await change({
    kind: 'exclude-session',
    projectId: 'explicit:alpha',
    tool: 'claude-code',
    sessionId: 'blocked-native',
  })
  await capture('exact-session')
  await withProcessingActivity(
    wallet,
    async () => {
      const { processingSourceAllowed } = await import('../../src/store/automatic-privacy.js')
      const { readCommittedCapture } = await import('../../src/capture/commit.js')
      const found = await readCommittedCapture(wallet, 'event_' + hash('exact-session'))
      if (!found.ok || !found.value) throw new Error('missing fixture')
      expect(await processingSourceAllowed(wallet, found.value)).toBe(true)
      expect(
        await processingSourceAllowed(wallet, {
          ...found.value,
          plan: { ...found.value.plan, sourceSessionId: undefined },
        }),
      ).toBe(false)
      expect(
        await processingSourceAllowed(wallet, {
          ...found.value,
          plan: { ...found.value.plan, sourceSessionId: 'blocked-native' },
        }),
      ).toBe(false)
    },
    owner,
  )
  expect(await owner.run('test', () => reconstructSessions(wallet))).toHaveLength(1)
})

it('source admission stamp cannot borrow a different wallet or runtime lifetime', async () => {
  await enroll()
  await capture('borrow')
  const sessions = await owner.run('test', () => reconstructSessions(wallet))
  const other = await fs.mkdtemp(join(tmpdir(), 'processing-other-'))
  try {
    await withProcessingActivity(
      wallet,
      async () => {
        await expect(
          withProcessingSources(other, sessions[0].processingPrivacy, async () => {}),
        ).rejects.toThrow()
      },
      owner,
    )
  } finally {
    await fs.rm(other, { recursive: true, force: true })
  }
})
it('initial standalone extraction acquires a real owner and denies durable pause without caller context', async () => {
  await change({ kind: 'set-paused', enabled: true })
  await owner.close()
  expect(await runExtraction(wallet, store, config)).toMatchObject({ ok: false })
  expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
  await expect(fs.stat(join(wallet, '.extraction-state.json'))).rejects.toMatchObject({
    code: 'ENOENT',
  })
  owner = await openWalletRuntime(wallet)
})

it('enrolled discovery ignores old threshold intent but ten fresh members still run', async () => {
  const { createCommittedCaptureDiscovery } = await import('../../src/extraction/trigger.js')
  await capture('threshold-old')
  await fs.writeFile(
    join(wallet, '.extraction-state.json'),
    JSON.stringify({
      processedConversationIds: [],
      rollingSummary: 'old',
      lastRunAt: null,
      capturedSinceLastTrigger: 100,
      extractionRequested: true,
    }),
  )
  await enroll()
  const discovery = createCommittedCaptureDiscovery(
    wallet,
    store,
    { ...getDefaults(), walletDir: wallet, extraction: config },
    { runJob: (work) => owner.run('discovery', work), pageSize: 4 },
  )
  try {
    discovery.resume()
    await discovery.settled()
    expect(extractFacts).not.toHaveBeenCalled()
    for (let i = 0; i < 10; i++) await capture('threshold-fresh-' + i, 1)
    discovery.resume()
    await discovery.settled()
    expect(extractFacts).toHaveBeenCalledTimes(1)
    expect((await readExtractionState(wallet)).capturedSinceLastTrigger).toBe(100)
  } finally {
    discovery.stopScheduling()
    await discovery.settled()
  }
}, 30000)

it.each([
  'ADD',
  'UPDATE',
  'INVALIDATE',
] as const)('cutoff during native %s preserves its entered effect but denies later journal acknowledgement', async (action) => {
  const repository = new FactRepository(wallet)
  await owner.run('test:setup', async () => {
    await initializeVerifiedPolicy(wallet, {
      mode: 'same-project',
      acknowledgeLegacyOmission: true,
    })
    if (action !== 'ADD')
      await repository.create(
        'mem_processing_old',
        buildMemoryContent({
          id: 'mem_processing_old',
          text: 'Uses PostgreSQL 13',
          category: 'CONTEXT',
          confidence: 'HIGH',
          salienceScore: 0.7,
          salienceTier: 'standard',
          source: 'synthetic_old',
          projectId: 'explicit:alpha',
          createdAt: new Date('2026-01-01'),
          validFrom: new Date('2026-01-01'),
          invalidatedAt: null,
          expiresAt: null,
        }),
      )
  })
  await enroll()
  const member = await capture('action-cut-' + action)
  vi.mocked(extractFacts).mockImplementation(async (_a, _b, _c, _d, id) => ({
    ok: true,
    value: {
      facts: [{ text: 'Uses PostgreSQL 16', category: 'CONTEXT', confidence: 'HIGH' }],
      summaryUpdate: 'new version',
      conversationId: id,
    },
  }))
  vi.mocked(resolveExtractor).mockReturnValue({
    extract: vi.fn(async () => ({
      ok: true,
      value: {
        choices: [{ message: { content: JSON.stringify({ action, targetId: 'candidate_1' }) } }],
      },
    })),
  } as never)
  const io = await import('../../src/utils/atomic-file.js'),
    original = io.atomicWriteContained
  const entered = gate(),
    release = gate(),
    cutoff = gate()
  let sawWrite = false
  vi.spyOn(io, 'atomicWriteContained').mockImplementation(async (...args) => {
    await original(...args)
    if (!sawWrite && args[1].startsWith('memories/')) {
      sawWrite = true
      entered.resolve()
      await release.promise
    }
  })
  const preview = await owner.run('test:preview', async () => {
    const s = await readOwnerPrivacy(owner)
    return previewOwnerPrivacy(owner, {
      expectedRevision: s.revision!,
      change: { kind: 'set-paused', enabled: true },
    })
  })
  const job = owner.run('test:extract', () => runExtraction(wallet, store, config))
  jobs.push(job)
  await Promise.race([
    entered.promise,
    job.then((result) => {
      throw new Error('native action cut not reached: ' + JSON.stringify(result))
    }),
  ])
  const pause = owner.run('test:pause', async () => {
    const result = commitOwnerPrivacy(owner, {
      operationId: preview.operationId,
      previewDigest: preview.previewDigest,
      expectedRevision: preview.expectedRevision,
      confirmation: 'apply',
    })
    expect((await readOwnerPrivacy(owner)).barrier).toBe('pending')
    cutoff.resolve()
    return result
  })
  jobs.push(pause)
  await Promise.race([
    cutoff.promise,
    pause.then(() => {
      throw new Error('pause completed before entered action settled')
    }),
  ])
  release.resolve()
  expect(await pause).toMatchObject({ state: 'complete', durable: true })
  expect(await job).toMatchObject({ ok: false })
  expect(sawWrite).toBe(true)
  const names = await fs.readdir(join(wallet, '.extraction-journal'))
  expect(names).toHaveLength(1)
  const journal = JSON.parse(
    await fs.readFile(join(wallet, '.extraction-journal', names[0]), 'utf8'),
  )
  expect(journal.actions[0].decision.action).toBe(action)
  expect(journal.actions[0].applied).toBe(false)
  expect(journal.completedAt).toBeNull()
  expect(
    (await readExtractionState(wallet)).processingCurrent?.processedConversationIds ?? [],
  ).not.toContain(member)
  const files = await fs.readdir(join(wallet, 'memories'))
  expect(files.some((name) => name.startsWith('mem_') && name !== 'mem_processing_old.md')).toBe(
    true,
  )
  expect(store.update).not.toHaveBeenCalled()
  expect(store.embed).not.toHaveBeenCalled()
})

it('cutoff after completed journal but before checkpoint admission preserves the journal and denies new checkpoint bytes', async () => {
  await enroll()
  const member = await capture('late-state-checkpoint')
  const io = await import('../../src/utils/atomic-file.js')
  const write = io.atomicWriteContained,
    read = io.readContainedText
  const entered = gate(),
    release = gate()
  let completedJournal = false,
    held = false
  vi.spyOn(io, 'atomicWriteContained').mockImplementation(async (...args) => {
    await write(...args)
    if (args[1].startsWith('.extraction-journal/') && JSON.parse(String(args[2])).completedAt)
      completedJournal = true
  })
  vi.spyOn(io, 'readContainedText').mockImplementation(async (...args) => {
    const value = await read(...args)
    if (completedJournal && !held && args[1] === '.extraction-state.json') {
      held = true
      entered.resolve()
      await release.promise
    }
    return value
  })
  const job = owner.run('test:checkpoint', () => runExtraction(wallet, store, config))
  jobs.push(job)
  await Promise.race([
    entered.promise,
    job.then((result) => {
      throw new Error('checkpoint cut not reached: ' + JSON.stringify(result))
    }),
  ])
  // This is BEFORE the next short permit; pause must not wait for the fact lock.
  expect(await change({ kind: 'set-paused', enabled: true })).toMatchObject({
    state: 'complete',
    durable: true,
  })
  release.resolve()
  expect(await job).toMatchObject({ ok: false })
  const names = await fs.readdir(join(wallet, '.extraction-journal'))
  const journal = JSON.parse(
    await fs.readFile(join(wallet, '.extraction-journal', names[0]), 'utf8'),
  )
  expect(journal.completedAt).not.toBeNull()
  expect(
    (await readExtractionState(wallet)).processingCurrent?.processedConversationIds ?? [],
  ).not.toContain(member)
  expect(store.update).not.toHaveBeenCalled()
  expect(store.embed).not.toHaveBeenCalled()
})

it('holds an actual pending journal across pause-resume and new owner while admitting a fresh source', async () => {
  await owner.run('test:pending-setup', async () => {
    await initializeVerifiedPolicy(wallet, {
      mode: 'same-project',
      acknowledgeLegacyOmission: true,
    })
    await new FactRepository(wallet).create(
      'mem_pending_old',
      buildMemoryContent({
        id: 'mem_pending_old',
        text: 'Uses PostgreSQL 13',
        category: 'CONTEXT',
        confidence: 'HIGH',
        salienceScore: 0.7,
        salienceTier: 'standard',
        source: 'synthetic_old',
        projectId: 'explicit:alpha',
        createdAt: new Date('2026-01-01'),
        validFrom: new Date('2026-01-01'),
        invalidatedAt: null,
        expiresAt: null,
      }),
    )
  })
  await enroll()
  await capture('pending-journal-old')
  vi.mocked(extractFacts).mockImplementation(async (_a, _b, _c, _d, id) => ({
    ok: true,
    value: {
      facts: [{ text: 'Uses PostgreSQL 16', category: 'CONTEXT', confidence: 'HIGH' }],
      summaryUpdate: 'old pending summary',
      conversationId: id,
    },
  }))
  vi.mocked(resolveExtractor).mockReturnValue({
    extract: vi.fn(async () => ({
      ok: true,
      value: { choices: [{ message: { content: 'not valid JSON' } }] },
    })),
  } as never)
  expect(await owner.run('test:pending', () => runExtraction(wallet, store, config))).toMatchObject(
    { ok: false },
  )
  const names = await fs.readdir(join(wallet, '.extraction-journal'))
  expect(names).toHaveLength(1)
  const path = join(wallet, '.extraction-journal', names[0]),
    before = await fs.readFile(path, 'utf8')
  expect(JSON.parse(before)).toMatchObject({ completedAt: null, actions: [] })
  await change({ kind: 'set-paused', enabled: true })
  await change({ kind: 'set-paused', enabled: false })
  await owner.close()
  owner = await openWalletRuntime(wallet)
  vi.mocked(extractFacts)
    .mockReset()
    .mockImplementation(async (_a, _b, _c, _d, id) => ({
      ok: true,
      value: { facts: [], summaryUpdate: 'fresh summary', conversationId: id },
    }))
  const fresh = await capture('pending-journal-fresh')
  expect(await owner.run('test:fresh', () => runExtraction(wallet, store, config))).toMatchObject({
    ok: true,
    value: { conversationsProcessed: 1 },
  })
  expect(await fs.readFile(path, 'utf8')).toBe(before)
  expect(extractFacts).toHaveBeenCalledTimes(1)
  expect(vi.mocked(extractFacts).mock.calls[0][2]).toBe('')
  expect((await readExtractionState(wallet)).processingCurrent?.processedConversationIds).toContain(
    fresh,
  )
  expect(store.update).not.toHaveBeenCalled()
  expect(store.embed).not.toHaveBeenCalled()
})
