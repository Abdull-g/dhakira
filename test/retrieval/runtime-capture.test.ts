import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type CapturePlan,
  commitCapturePlan,
  prepareCapturePlan,
} from '../../src/capture/commit.ts'
import { planConversationCapture } from '../../src/capture/publication.ts'
import { getDefaults } from '../../src/config/defaults.ts'
import { createDashboardServer } from '../../src/dashboard/server.ts'
import {
  type CommittedCaptureDiscovery,
  createCommittedCaptureDiscovery,
} from '../../src/extraction/trigger.ts'
import { indexTurnPair, reconcileTurnFiles } from '../../src/retrieval/indexer.ts'
import { loadCandidates } from '../../src/retrieval/loader.ts'
import { searchTurns } from '../../src/retrieval/search.ts'
import { createWalletStore, getStoreRuntime } from '../../src/retrieval/store.ts'
import { withWalletWriteLock } from '../../src/store/wallet-lock.ts'
import {
  assertWalletRuntimeActivity,
  inspectWalletRuntime,
  openWalletRuntime,
  type WalletRuntime,
} from '../../src/store/wallet-runtime.ts'

let wallet: string, store: QMDStore, runtime: WalletRuntime
let discovery: CommittedCaptureDiscovery | undefined
beforeEach(async () => {
  wallet = await mkdtemp(join(tmpdir(), 'runtime-capture-'))
  const result = await createWalletStore(wallet)
  if (!result.ok) throw result.error
  store = result.value
  const owner = getStoreRuntime(store)
  if (!owner) throw new Error('Expected owned native store')
  runtime = owner
})
afterEach(async () => {
  discovery?.stopScheduling()
  await discovery?.settled()
  discovery = undefined
  await store.close()
  await rm(wallet, { recursive: true, force: true })
})
const authorization = () => ({ authorize: async () => assertWalletRuntimeActivity(wallet) })
function plan(index = 1): CapturePlan {
  const hex = index.toString(16).padStart(32, '0'),
    eventId = `event_${hex}`
  const timestamp = new Date('2026-10-07T00:00:00.000Z')
  const user =
    'For this service choose PostgreSQL because JSONB and partial indexes preserve our query needs.'
  const assistant = 'We chose PostgreSQL for JSONB and partial indexes.'
  return planConversationCapture(
    wallet,
    {
      id: `conv_${hex}`,
      eventId,
      timestamp,
      tool: 'claude-code',
      provider: 'hook',
      model: 'model-off',
      projectId: 'explicit:probe',
      incognito: false,
      tokenEstimate: 70,
      messages: [
        { role: 'user', content: user },
        { role: 'assistant', content: assistant },
      ],
    },
    [
      {
        id: `turn_${hex}`,
        eventId,
        timestamp: timestamp.toISOString(),
        tool: 'claude-code',
        sessionId: 'synthetic-session',
        turnIndex: 0,
        contextFingerprint: 'default',
        projectId: 'explicit:probe',
        userContent: user,
        assistantContent: assistant,
      },
    ],
    {
      requestDigest: createHash('sha256').update(String(index)).digest('hex'),
      policyRevision: 'capture-hygiene-v1',
    },
  )
}
async function commit(value: CapturePlan) {
  return runtime.run('capture', async () => {
    const prepared = await prepareCapturePlan(wallet, value, authorization())
    if (!prepared.ok) throw prepared.error
    const result = await commitCapturePlan(wallet, prepared.value.plan, authorization())
    if (!result.ok) throw result.error
    return result.value
  })
}
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('real model-off QMD with capture-aware reconciliation', () => {
  it('never indexes an output-visible event until its exact completion marker is valid', async () => {
    const capture = plan()
    await runtime.run('capture', async () => {
      const prepared = await prepareCapturePlan(wallet, capture, authorization())
      expect(prepared.ok).toBe(true)
      const partial = await commitCapturePlan(wallet, capture, {
        ...authorization(),
        afterOutput: async (index) => {
          if (index === 1) throw new Error('synthetic crash cut')
        },
      })
      expect(partial.ok).toBe(false)
    })
    expect(await readFile(join(wallet, capture.outputs[1].path), 'utf8')).toBe(
      capture.outputs[1].content,
    )
    await store.update({ collections: ['turns'] })
    expect(store.internal.getActiveDocumentPaths('turns')).toEqual([])
    expect(await store.searchLex('PostgreSQL', { collection: 'turns' })).toEqual([])
    await commit(capture)
    const refreshed = await store.update({ collections: ['turns'] })
    expect(refreshed.indexed).toBe(1)
    expect(store.internal.getActiveDocumentPaths('turns')).toHaveLength(1)
    expect(await store.searchLex('PostgreSQL', { collection: 'turns' })).toHaveLength(1)
  })
  it('deactivates corrupted committed events and gates stale indexed bodies before the next scan', async () => {
    const capture = plan()
    await commit(capture)
    await store.update()
    const body = capture.outputs[1].content
    await writeFile(join(wallet, capture.outputs[0].path), 'synthetic corruption')
    const backend = {
      search: vi
        .fn()
        .mockResolvedValue([{ score: 1, body, file: 'indexed-hint', source: 'hybrid' }]),
      searchLex: vi.fn().mockResolvedValue([]),
      getDocumentBody: vi.fn(),
      close: vi.fn(),
    }
    expect(await runtime.run('read', () => loadCandidates(backend, 'PostgreSQL', 8))).toEqual([])
    await store.update()
    expect(store.internal.getActiveDocumentPaths('turns')).toEqual([])
  })
  it('rejects ledger-marked copies outside exact declared output paths', async () => {
    const capture = plan()
    await commit(capture)
    await mkdir(join(wallet, 'turns', 'legacy'))
    const copied = join(wallet, 'turns', 'legacy', 'copied.md')
    await writeFile(copied, capture.outputs[1].content)
    await expect(indexTurnPair(store, copied, capture.outputs[1].content, wallet)).rejects.toThrow(
      'capture_not_committed',
    )
    await store.update()
    expect(store.internal.getActiveDocumentPaths('turns')).toHaveLength(1)
    expect(store.internal.getActiveDocumentPaths('turns')[0]).toContain('events/')
  })
  it('does not treat a planned event as legacy after its captureLedger field is removed', async () => {
    const capture = plan()
    await commit(capture)
    const stripped = capture.outputs[1].content.replace(/^captureLedger: 1\n/m, '')
    expect(stripped).not.toBe(capture.outputs[1].content)
    await writeFile(join(wallet, capture.outputs[1].path), stripped)
    await store.update()
    expect(store.internal.getActiveDocumentPaths('turns')).toEqual([])
    await expect(
      indexTurnPair(store, join(wallet, capture.outputs[1].path), stripped, wallet),
    ).rejects.toThrow('capture_not_committed')
  })

  it.each([
    'removed',
    'substituted',
  ] as const)('never indexes or retrieves a declared output with %s capture identity', async (identity) => {
    const capture = plan()
    await commit(capture)
    await store.update()
    const output = capture.outputs[1]
    const stripped = output.content
      .replace(/^captureLedger: 1\n/m, '')
      .replace(
        /^eventId:.*\n/m,
        identity === 'removed' ? '' : 'eventId: event_' + 'f'.repeat(32) + '\n',
      )
    await writeFile(join(wallet, output.path), stripped)
    await expect(indexTurnPair(store, join(wallet, output.path), stripped, wallet)).rejects.toThrow(
      'capture_not_committed',
    )
    // Neither an old committed index snapshot nor freshly poisoned index bytes
    // may cross the actual loader. Hybrid and lexical use the same check.
    for (const body of [output.content, stripped]) {
      const hit = { score: 1, body, file: 'qmd://turns/untrusted' }
      const backend = {
        search: vi.fn().mockResolvedValue([hit]),
        searchLex: vi.fn().mockResolvedValue([hit]),
        getDocumentBody: vi.fn(),
        close: vi.fn(),
      }
      expect(await runtime.run('read', () => loadCandidates(backend, 'PostgreSQL', 8))).toEqual([])
    }
    await store.update()
    expect(store.internal.getActiveDocumentPaths('turns')).toEqual([])
    expect(await readFile(join(wallet, output.path), 'utf8')).toBe(stripped)
  })

  it('fails closed for new-format retrieval without a canonical runtime wallet', async () => {
    const capture = plan()
    await commit(capture)
    const backend = {
      search: vi
        .fn()
        .mockResolvedValue([{ score: 1, body: capture.outputs[1].content, file: 'hint' }]),
      searchLex: vi.fn().mockResolvedValue([]),
      getDocumentBody: vi.fn(),
      close: vi.fn(),
    }
    expect(await loadCandidates(backend, 'PostgreSQL', 8)).toEqual([])
  })
  it('defers capture during busy fact ownership and admits explicit fresh discovery after release', async () => {
    const config = { ...getDefaults(), walletDir: wallet }
    discovery = createCommittedCaptureDiscovery(wallet, store, config, {
      runJob: runtime.createJobRunner('capture:discovery'),
      indexCapture: async (receipt) => {
        for (const output of receipt.plan.outputs)
          if (output.kind === 'turn')
            await indexTurnPair(store, join(wallet, output.path), output.content, wallet)
      },
    })
    const entered = gate(),
      finish = gate()
    const held = runtime.run('extract:mock', () =>
      withWalletWriteLock(wallet, async () => {
        entered.resolve()
        await finish.promise
      }),
    )
    await entered.promise
    try {
      await expect(commit(plan())).rejects.toThrow('capture_io_failed')
      expect(store.internal.getActiveDocumentPaths('turns')).toEqual([])
      expect(runtime.status().pending).toContain('extract:mock')
    } finally {
      finish.resolve()
      await held
    }
    const receipt = await commit(plan())
    expect(receipt.durable).toBe(true)
    await runtime.run('capture:notify', async () => {
      discovery?.notify(receipt)
    })
    await discovery.settled()
    expect(store.internal.getActiveDocumentPaths('turns')).toHaveLength(1)
    discovery.stopScheduling()
    await discovery.settled()
    await store.close()
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
  })
  it.each([
    'pending',
    'corrupt-plan',
    'orphan-marker',
  ])('rejects %s events even after captureLedger is stripped', async (state) => {
    const capture = plan()
    if (state === 'pending') {
      await runtime.run('capture', async () => {
        const prepared = await prepareCapturePlan(wallet, capture, authorization())
        if (!prepared.ok) throw prepared.error
        await commitCapturePlan(wallet, capture, {
          ...authorization(),
          afterOutput: async (index) => {
            if (index === 1) throw new Error('synthetic cut')
          },
        })
      })
    } else await commit(capture)
    if (state === 'corrupt-plan')
      await writeFile(join(wallet, 'sources', 'capture-plans', `${capture.eventId}.json`), '{}')
    if (state === 'orphan-marker')
      await rm(join(wallet, 'sources', 'capture-plans', `${capture.eventId}.json`))
    const stripped = capture.outputs[1].content.replace(/^captureLedger: 1\n/m, '')
    await writeFile(join(wallet, capture.outputs[1].path), stripped)
    if (state === 'pending') await store.update()
    else {
      const update = store.update()
      await expect(update).rejects.toHaveProperty('code', 'TURN_RECONCILIATION_INCOMPLETE')
      await expect(update).rejects.toHaveProperty('stats', {
        indexed: 0,
        updated: 0,
        unchanged: 0,
        removed: 0,
        failed: 1,
      })
    }
    expect(store.internal.getActiveDocumentPaths('turns')).toEqual([])
    expect(await readFile(join(wallet, capture.outputs[1].path), 'utf8')).toBe(stripped)
  })
  it('preserves proven pre-ledger event files when neither plan nor completion exists', async () => {
    const capture = plan()
    await mkdir(join(wallet, 'turns', 'events'))
    const legacy = capture.outputs[1].content.replace(/^captureLedger: 1\n/m, '')
    await writeFile(join(wallet, capture.outputs[1].path), legacy)
    await store.update()
    expect(store.internal.getActiveDocumentPaths('turns')).toHaveLength(1)
  })
  it('retains unknown legacy rows on an incomplete inventory, excludes them from recall, and indexes proved captures', async () => {
    const legacyPlan = plan()
    const legacy = legacyPlan.outputs[1].content
      .replace(/^captureLedger: 1\n/m, '')
      .replace(/^eventId:.*\n/m, '')
    await mkdir(join(wallet, 'turns', 'events'), { recursive: true })
    await writeFile(join(wallet, legacyPlan.outputs[1].path), legacy)
    await store.update()
    expect(store.internal.getActiveDocumentPaths('turns')).toHaveLength(1)
    const [priorPath] = store.internal.getActiveDocumentPaths('turns')
    expect(priorPath).toBe(`events/${legacyPlan.outputs[1].id.replace('_', '-')}.md`)
    const priorRow = store.internal.findActiveDocument('turns', priorPath)
    expect(priorRow).toMatchObject({
      hash: createHash('sha256').update(legacy).digest('hex'),
    })
    const valid = plan(2)
    await commit(valid)
    await writeFile(
      join(wallet, 'sources', 'capture-plans', 'event_' + 'f'.repeat(32) + '.json'),
      '{}',
    )
    const update = store.update()
    await expect(update).rejects.toHaveProperty('code', 'TURN_RECONCILIATION_INCOMPLETE')
    await expect(update).rejects.toHaveProperty('stats', {
      indexed: 1,
      updated: 0,
      unchanged: 0,
      removed: 0,
      failed: 1,
    })
    const validPath = `events/${valid.outputs[1].id.replace('_', '-')}.md`
    const validHash = createHash('sha256').update(valid.outputs[1].content).digest('hex')
    expect(store.internal.getActiveDocumentPaths('turns').sort()).toEqual(
      [priorPath, validPath].sort(),
    )
    expect(store.internal.findActiveDocument('turns', priorPath)).toEqual(priorRow)
    expect(store.internal.findActiveDocument('turns', validPath)).toMatchObject({
      hash: validHash,
    })
    // Retained cache rows are not recall authority: the real public lexical
    // entry must return only the valid committed turn, not the UNKNOWN legacy.
    const hits = await store.searchLex('PostgreSQL', { collection: 'turns' })
    expect(
      hits.map(({ filepath, hash, body, source, collectionName }) => ({
        filepath,
        hash,
        body,
        source,
        collectionName,
      })),
    ).toEqual([
      {
        filepath: `qmd://turns/${validPath}`,
        hash: validHash,
        body: valid.outputs[1].content,
        source: 'fts',
        collectionName: 'turns',
      },
    ])
    await expect(
      indexTurnPair(store, join(wallet, legacyPlan.outputs[1].path), legacy, wallet),
    ).rejects.toThrow('capture_not_committed')
    expect(await readFile(join(wallet, legacyPlan.outputs[1].path), 'utf8')).toBe(legacy)
    expect(await readFile(join(wallet, valid.outputs[1].path), 'utf8')).toBe(
      valid.outputs[1].content,
    )
  })

  it('rejects stripped copies by ID and identity-changed originals by declared path', async () => {
    const value = plan()
    await commit(value)
    const turn = value.outputs[1]
    const stripped = turn.content.replace(/^captureLedger: 1\n/m, '').replace(/^eventId:.*\n/m, '')
    await mkdir(join(wallet, 'turns', 'copies'))
    const copy = join(wallet, 'turns', 'copies', 'duplicate.md')
    await writeFile(copy, stripped)
    await expect(indexTurnPair(store, copy, stripped, wallet)).rejects.toThrow(
      'capture_not_committed',
    )
    const renamed = stripped.replace('id: ' + turn.id, 'id: synthetic_changed_id')
    await writeFile(join(wallet, turn.path), renamed)
    await expect(indexTurnPair(store, join(wallet, turn.path), renamed, wallet)).rejects.toThrow(
      'capture_not_committed',
    )
    await store.update()
    expect(store.internal.getActiveDocumentPaths('turns')).toEqual([])
  })

  it('validates the requested wallet before indexing or scanning under another owner', async () => {
    await commit(plan())
    await store.update()
    const other = await mkdtemp(join(tmpdir(), 'runtime-other-'))
    try {
      await expect(reconcileTurnFiles(store, other)).rejects.toMatchObject({
        code: 'WALLET_RUNTIME_CONTEXT_EXPIRED',
      })
      await expect(
        indexTurnPair(store, join(other, 'turns', 'fake.md'), 'body', other),
      ).rejects.toMatchObject({ code: 'WALLET_RUNTIME_CONTEXT_EXPIRED' })
      expect(store.internal.getActiveDocumentPaths('turns')).toHaveLength(1)
    } finally {
      await rm(other, { recursive: true, force: true })
    }
  })
  it('indexes healthy entries despite an oversized file, while reporting partial refresh and allowing retry', async () => {
    await commit(plan())
    const oversized = join(wallet, 'turns', 'oversized.md')
    await writeFile(oversized, Buffer.alloc(4 * 1024 * 1024 + 1))
    await expect(store.update()).rejects.toMatchObject({
      code: 'TURN_RECONCILIATION_INCOMPLETE',
      stats: { indexed: 1, failed: 1 },
    })
    expect(store.internal.getActiveDocumentPaths('turns')).toHaveLength(1)
    await rm(oversized)
    const result = await store.update()
    expect(result.unchanged).toBe(1)
  })
  it('finds committed turns via the public search entry without caller-managed ambient context', async () => {
    await commit(plan())
    await store.update()
    const hybrid = vi
      .spyOn(store, 'search')
      .mockRejectedValue(new Error('model-off lexical fallback'))
    try {
      const result = await searchTurns(store, { query: 'PostgreSQL', minScore: 0 })
      expect(result.ok).toBe(true)
      if (result.ok) expect(result.value).toHaveLength(1)
    } finally {
      hybrid.mockRestore()
    }
  })

  it('rejects server wallet mismatch before reading another wallet and rejects conflicting owners', async () => {
    const other = await mkdtemp(join(tmpdir(), 'server-other-'))
    const otherRuntime = await openWalletRuntime(other)
    const config = { ...getDefaults(), walletDir: other }
    config.dashboard.port = 0
    await writeFile(join(other, 'profile.md'), 'synthetic-other-wallet-private-marker')
    expect(() => createDashboardServer(config, store, { runtime: otherRuntime })).toThrow(
      'server-runtime-mismatch',
    )
    const server = createDashboardServer(config, store)
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const address = server.address() as AddressInfo
      config.dashboard.port = address.port
      const response = await fetch(`http://127.0.0.1:${address.port}/api/profile`)
      expect(response.status).toBe(503)
      const body = await response.text()
      expect(body).toContain('WALLET_RUNTIME_CONTEXT_EXPIRED')
      expect(body).not.toContain('synthetic-other-wallet-private-marker')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await otherRuntime.close()
      await rm(other, { recursive: true, force: true })
    }
  })

  it('preserves default update of explicitly added native collections', async () => {
    const notes = join(wallet, 'notes')
    await mkdir(notes)
    await writeFile(
      join(notes, 'extra.md'),
      '# Auxiliary\n\nSynthetic auxiliary collection content.\n',
    )
    await store.addCollection('notes', { path: notes, pattern: '**/*.md' })
    const result = await store.update()
    expect(result.collections).toBe(3)
    expect(store.internal.getActiveDocumentPaths('notes')).toHaveLength(1)
    expect(await store.searchLex('auxiliary', { collection: 'notes' })).toHaveLength(1)
  })

  it('rejects a bound owner scheduler after cutoff and after release', async () => {
    const schedule = runtime.createJobRunner('bound-job')
    runtime.beginDrain()
    await expect(schedule(async () => {})).rejects.toMatchObject({
      code: 'WALLET_ADMISSION_CLOSED',
    })
    await runtime.close()
    await expect(schedule(async () => {})).rejects.toMatchObject({
      code: 'WALLET_ADMISSION_CLOSED',
    })
  })
})
