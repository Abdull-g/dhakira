import { mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { CaptureReceipt } from '../src/capture/commit.js'
import * as privacy from '../src/capture/privacy.js'
import { getDefaults } from '../src/config/defaults.js'
import { createCommittedCaptureDiscovery } from '../src/extraction/trigger.js'
import { ingestTrace } from '../src/ingest.js'
import { recallOnce } from '../src/recall.js'
import { indexTurnPair } from '../src/retrieval/indexer.js'
import { initializeVerifiedPolicy } from '../src/store/policy.js'
import { WalletImportReader } from '../src/store/wallet-import-reader.js'
import * as lock from '../src/store/wallet-lock.js'
import { openWalletRuntime, type WalletRuntime } from '../src/store/wallet-runtime.js'

const projectId = 'explicit:reading'
const store = { search: async () => [], searchLex: async () => [] } as unknown as QMDStore
let owner: WalletRuntime
let config: ReturnType<typeof getDefaults>
function gate() {
  let open!: () => void
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}
function save(turnId = 'decision', onCommitted?: (receipt: CaptureReceipt) => void) {
  return owner.run('test:save', () =>
    ingestTrace(
      { config, store, capture: { deferIndex: true, onCommitted } },
      {
        tool: 'claude-code',
        projectId,
        sessionId: 'reading',
        turnId,
        messages: [
          {
            role: 'user',
            content: 'Keep the reading list in SQLite so it works offline during travel.',
          },
          {
            role: 'assistant',
            content: 'I will use SQLite for the reading list so it works without a network.',
          },
        ],
      },
    ),
  )
}
function lookup() {
  return owner.run('test:lookup', () =>
    recallOnce({ config, store }, { projectId, query: 'SQLite reading list' }),
  )
}
beforeEach(async () => {
  const walletDir = await mkdtemp(join(tmpdir(), 'capture-recall-'))
  config = { ...getDefaults(), walletDir, incognito: false }
  await initializeVerifiedPolicy(walletDir, {
    mode: 'same-project',
    acknowledgeLegacyOmission: true,
  })
  owner = await openWalletRuntime(walletDir)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await owner.close()
  await rm(config.walletDir, { recursive: true, force: true })
})

it('a new recall snapshot must not change the wallet root inside a capture inspection', async () => {
  const entered = gate(),
    release = gate()
  const inspect = WalletImportReader.prototype.inspect
  vi.spyOn(WalletImportReader.prototype, 'inspect').mockImplementationOnce(async function (
    this: WalletImportReader,
  ) {
    entered.open()
    await release.promise
    return inspect.call(this)
  })
  const pending = save()
  try {
    await Promise.race([
      entered.promise,
      pending.then(() => {
        throw Error('inspection not entered')
      }),
    ])
    expect((await lookup()).text).toBeNull()
  } finally {
    release.open()
  }
  expect(await pending).toMatchObject({ captured: true, durable: true })
  expect((await save()).duplicate).toBe(true)
})

it.each([
  'ready',
  'release-during-inspection',
  'paused',
  'imported',
  'removed-import',
] as const)('a save during a recall lease rechecks %s state before writing', async (mode) => {
  const entered = gate(),
    release = gate(),
    observed = gate()
  const acquire = lock.withWalletWriteLock
  vi.spyOn(lock, 'withWalletWriteLock').mockImplementationOnce((root, work) =>
    acquire(root, async () => {
      entered.open()
      await release.promise
      return work()
    }),
  )
  const looking = lookup()
  await Promise.race([
    entered.promise,
    looking.then(() => {
      throw Error('snapshot not entered')
    }),
  ])
  if (mode === 'removed-import') await mkdir(join(config.walletDir, '.PORTABILITY'))
  if (mode === 'release-during-inspection') {
    const inspect = WalletImportReader.prototype.inspect
    vi.spyOn(WalletImportReader.prototype, 'inspect').mockImplementationOnce(async function (
      this: WalletImportReader,
    ) {
      release.open()
      await looking
      return inspect.call(this)
    })
  }
  const observe = privacy.observeCapturePrivacy
  vi.spyOn(privacy, 'observeCapturePrivacy').mockImplementationOnce(async (dir) => {
    const snapshot = await observe(dir)
    observed.open()
    return snapshot
  })
  const pending = save()
  try {
    await Promise.race([observed.promise, pending.then(() => {})])
    if (mode === 'paused') config.incognito = true
    if (mode === 'imported') {
      await mkdir(join(config.walletDir, '.portability'))
    }
    if (mode === 'removed-import')
      await rename(join(config.walletDir, '.PORTABILITY'), join(config.walletDir, 'held'))
  } finally {
    release.open()
  }
  await looking
  const result = await pending
  const allowed = mode === 'ready' || mode === 'release-during-inspection'
  expect(result.captured).toBe(allowed)
  if (!allowed) expect(await readdir(config.walletDir)).not.toContain('turns')
})

it('preserves two distinct saves that were waiting on the same recall lease', async () => {
  const entered = gate(),
    release = gate(),
    observed = gate()
  const acquire = lock.withWalletWriteLock
  vi.spyOn(lock, 'withWalletWriteLock').mockImplementationOnce((root, work) =>
    acquire(root, async () => {
      entered.open()
      await release.promise
      return work()
    }),
  )
  const looking = lookup()
  await entered.promise
  const observe = privacy.observeCapturePrivacy
  let count = 0
  vi.spyOn(privacy, 'observeCapturePrivacy').mockImplementation(async (dir) => {
    const snapshot = await observe(dir)
    if (++count === 2) observed.open()
    return snapshot
  })
  const both = Promise.all([save('alpha'), save('beta')])
  try {
    await observed.promise
  } finally {
    release.open()
  }
  await looking
  const results = await both
  expect(results.map((r) => r.durable)).toEqual([true, true])
  expect(new Set(results.map((r) => r.eventId)).size).toBe(2)
  expect((await save('beta')).duplicate).toBe(true)
})

it('distinguishes a failed lookup from a failed lease release', async () => {
  const { withYieldingWalletLock } = await import('../src/store/capture-recall.js')
  const entered = gate(),
    release = gate(),
    observed = gate()
  const looking = owner.run('test:read-error', () =>
    withYieldingWalletLock(owner, config.walletDir, async () => {
      entered.open()
      await release.promise
      throw Error('synthetic read error')
    }),
  )
  const failed = expect(looking).rejects.toThrow('synthetic read error')
  await entered.promise
  const observe = privacy.observeCapturePrivacy
  vi.spyOn(privacy, 'observeCapturePrivacy').mockImplementationOnce(async (dir) => {
    const snapshot = await observe(dir)
    observed.open()
    return snapshot
  })
  const pending = save()
  try {
    await observed.promise
  } finally {
    release.open()
  }
  await failed
  expect(await pending).toMatchObject({ captured: true, durable: true })
})

it('defers the first save’s index lock until a queued save finishes inspection', async () => {
  const queued = gate(),
    checking = gate(),
    release = gate()
  const rows = new Map<string, string>()
  const index = {
    internal: {
      findActiveDocument: (_: string, path: string) =>
        rows.has(path) ? { hash: rows.get(path) } : null,
      insertContent: () => {},
      insertDocument: (_: string, path: string, _title: string, hash: string) => rows.set(path, hash),
    },
  } as unknown as QMDStore
  const discovery = createCommittedCaptureDiscovery(config.walletDir, index, config, {
    runJob: owner.createJobRunner('capture:discovery'),
    indexCapture: async ({ plan }) => {
      for (const output of plan.outputs) {
        if (output.kind === 'turn')
          await indexTurnPair(
            index,
            join(config.walletDir, output.path),
            output.content,
            config.walletDir,
            { processing: true },
          )
      }
    },
  })
  const inspect = WalletImportReader.prototype.inspect
  const note = WalletImportReader.prototype.noteQueuedImport
  let second: WalletImportReader | undefined
  vi.spyOn(WalletImportReader.prototype, 'noteQueuedImport').mockImplementationOnce(async function (
    this: WalletImportReader,
  ) {
    second = this
    queued.open()
    return note.call(this)
  })
  let first = true
  vi.spyOn(WalletImportReader.prototype, 'inspect').mockImplementation(async function (
    this: WalletImportReader,
  ) {
    if (first) {
      first = false
      await queued.promise
    }
    if (this === second) {
      checking.open()
      await release.promise
    }
    return inspect.call(this)
  })
  const notify = (receipt: CaptureReceipt) => discovery.notify(receipt)
  const both = Promise.all([save('first', notify), save('next', notify)])
  try {
    await Promise.race([
      checking.promise,
      both.then(() => {
        throw Error('inspection not entered')
      }),
    ])
    await discovery.settled()
    const before = rows.size
    release.open()
    const results = await both
    discovery.jobCompleted()
    await discovery.settled()
    expect(before).toBe(0)
    expect(results.map((r) => r.durable)).toEqual([true, true])
    expect(rows.size).toBe(2)
  } finally {
    release.open()
    await both
    discovery.stopScheduling()
    await discovery.settled()
  }
})
