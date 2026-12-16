import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WalletConfig } from '../../src/config/schema.js'

// Real ledger reader, reconstruction, runner, journals, processed member IDs and
// fact lock. Only the model/native-derived boundaries are mocked.
vi.mock('../../src/extraction/extract.js', async (original) => ({
  ...(await original<typeof import('../../src/extraction/extract.js')>()),
  extractFacts: vi.fn(),
}))
vi.mock('../../src/extraction/profile-gen.js', () => ({
  regenerateProfile: vi.fn().mockResolvedValue({ ok: true, value: '' }),
}))
vi.mock('../../src/synthesis/regenerate.js', async () => {
  const { syntheticProjectDocumentBatch } = await import('../helpers/project-document-receipts.js')
  return { regenerateProjectDocs: vi.fn(syntheticProjectDocumentBatch) }
})
vi.mock('../../src/store/forget.js', () => ({
  runForget: vi.fn().mockResolvedValue({ ok: true, value: {} }),
}))
vi.mock('../../src/utils/logger.js', () => ({
  createLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}))
vi.mock('../../src/extraction/runner.js', async (original) => {
  const actual = await original<typeof import('../../src/extraction/runner.js')>()
  return {
    ...actual,
    runExtraction: vi.fn(actual.runExtraction),
    updateExtractionState: vi.fn(actual.updateExtractionState),
  }
})
const pages = vi.hoisted(() => [] as Array<{ limit: number; scanned: number; job: number }>)
const jobs = vi.hoisted(() => ({ current: 0 }))
const pageHook = vi.hoisted(() => ({ run: undefined as (() => Promise<void>) | undefined }))
vi.mock('../../src/capture/commit.js', async (original) => {
  const actual = await original<typeof import('../../src/capture/commit.js')>()
  return {
    ...actual,
    readCommittedCapture: vi.fn(actual.readCommittedCapture),
    openCaptureLedgerScan: vi.fn(async (wallet: string) => {
      const scan = await actual.openCaptureLedgerScan(wallet)
      return {
        close: () => scan.close(),
        nextPage: async (limit: number) => {
          const page = await scan.nextPage(limit)
          pages.push({ limit, scanned: page.scanned, job: jobs.current })
          await pageHook.run?.()
          return page
        },
      }
    }),
  }
})

import {
  type CaptureReceipt,
  commitCapturePlan,
  createCapturePlan,
  openCaptureLedgerScan,
  readCommittedCapture,
} from '../../src/capture/commit.js'
import { extractFacts } from '../../src/extraction/extract.js'
import {
  readExtractionState,
  runExtraction,
  updateExtractionState,
} from '../../src/extraction/runner.js'
import {
  type CommittedCaptureDiscovery,
  createCommittedCaptureDiscovery,
  flushTriggeredExtraction,
  flushTriggerState,
  maybeTriggerExtraction,
  resumePendingExtraction,
} from '../../src/extraction/trigger.js'
import { inspectWalletWriteLock, withWalletWriteLock } from '../../src/store/wallet-lock.js'
import { openWalletRuntime } from '../../src/store/wallet-runtime.js'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const archiveId = (seed: string) => `conv_${hash(`archive:${seed}`)}`
let wallet: string
let config: WalletConfig
let store: QMDStore
const controllers: CommittedCaptureDiscovery[] = []
const releases: Array<() => void> = []
const externalJobs: Promise<unknown>[] = []

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  releases.push(() => resolve())
  return { promise, resolve }
}
const turn = () => new Promise<void>((done) => setImmediate(done))
function make(
  seed: string,
  options: { index?: boolean; extract?: boolean; session?: string } = {},
) {
  const eventId = `event_${hash(seed)}`
  const id = archiveId(seed)
  const timestamp = '2026-10-07T01:00:00.000Z'
  const content = [
    '---',
    `id: ${id}`,
    'captureLedger: 1',
    `eventId: ${eventId}`,
    'tool: claude-code',
    'provider: hook',
    'model: synthetic',
    'incognito: false',
    `timestamp: ${timestamp}`,
    'projectId: explicit:synthetic',
    `sessionId: ${options.session ?? 'session-main'}`,
    '---',
    '',
    '## User',
    `Why should accepted source records remain immutable for this project? ${seed}`,
    '## Assistant',
    'Because a replay must preserve the exact decisions and their original reasoning.',
    '',
  ].join('\n')
  return createCapturePlan({
    eventId,
    requestDigest: hash(`request:${seed}`),
    timestamp,
    tool: 'claude-code',
    projectId: 'explicit:synthetic',
    policyRevision: null,
    intent: { index: options.index ?? false, extract: options.extract ?? true },
    outputs: [{ kind: 'archive', id, path: `conversations/events/${id}.md`, content }],
  })
}
async function fixture(
  seed: string,
  options: Parameters<typeof make>[1] & { pending?: boolean; corrupt?: boolean } = {},
): Promise<CaptureReceipt> {
  const plan = make(seed, options)
  const bytes = `${JSON.stringify(plan)}\n`
  const planHash = hash(bytes)
  await writeFile(join(wallet, 'sources/capture-plans', `${plan.eventId}.json`), bytes)
  for (const output of plan.outputs) await writeFile(join(wallet, output.path), output.content)
  if (!options.pending) {
    await writeFile(
      join(wallet, 'sources/captures', `${plan.eventId}.json`),
      `${JSON.stringify({
        schemaVersion: 1,
        eventId: plan.eventId,
        planHash: options.corrupt ? '0'.repeat(64) : planHash,
        outputs: plan.outputs.map(({ kind, id, path, sha256, bytes }) => ({
          kind,
          id,
          path,
          sha256,
          bytes,
        })),
      })}\n`,
    )
  }
  return { eventId: plan.eventId, planHash, plan, durable: true, duplicate: false }
}
async function batch(count: number, prefix: string, options: Parameters<typeof fixture>[1] = {}) {
  const receipts: CaptureReceipt[] = []
  for (let i = 0; i < count; i++) receipts.push(await fixture(prefix + i, options))
  return receipts
}
function controller(options: Parameters<typeof createCommittedCaptureDiscovery>[3] = {}) {
  const discovery = createCommittedCaptureDiscovery(wallet, store, config, options)
  controllers.push(discovery)
  return discovery
}
async function seed(value: unknown) {
  await writeFile(join(wallet, '.extraction-state.json'), JSON.stringify(value))
}
function modelSuccess(id: string) {
  return {
    ok: true as const,
    value: { facts: [], summaryUpdate: 'synthetic summary', conversationId: id },
  }
}

beforeEach(async () => {
  vi.clearAllMocks()
  pages.length = 0
  jobs.current = 0
  pageHook.run = undefined
  wallet = await mkdtemp(join(tmpdir(), 'committed-discovery-'))
  for (const path of ['sources/capture-plans', 'sources/captures', 'conversations/events']) {
    await mkdir(join(wallet, path), { recursive: true })
  }
  config = {
    walletDir: wallet,
    incognito: false,
    extraction: {
      apiKey: '',
      local: true,
      model: 'synthetic',
      baseUrl: 'https://invalid.example',
    },
  } as WalletConfig
  store = {
    update: vi.fn().mockResolvedValue(undefined),
    embed: vi.fn().mockResolvedValue(undefined),
  } as unknown as QMDStore
  vi.mocked(extractFacts)
    .mockReset()
    .mockImplementation(async (_a, _b, _c, _d, id) => modelSuccess(id))
})
afterEach(async () => {
  for (const release of releases.splice(0)) release()
  for (const discovery of controllers.splice(0)) discovery.stopScheduling()
  await Promise.all(externalJobs.splice(0))
  await flushTriggeredExtraction()
  await rm(wallet, { recursive: true, force: true })
})

describe('committed capture discovery (real files and ownership, model off)', () => {
  it('returns new capture notifications while an unrelated real fact owner is blocked, then retries on owner completion only', async () => {
    const entered = gate()
    const finish = gate()
    const owner = withWalletWriteLock(wallet, async () => {
      entered.resolve()
      await finish.promise
    })
    externalJobs.push(owner)
    await entered.promise
    const heldToken = (await inspectWalletWriteLock(wallet)).owner?.token
    const receipts = await batch(10, 'blocked-')
    const discovery = controller({
      pageSize: 3,
      runJob: async (thunk) => {
        try {
          await thunk()
        } finally {
          discovery.jobCompleted()
        }
      },
    })
    // These awaited calls must complete BEFORE the owner's unresolved gate.
    for (const receipt of receipts) await maybeTriggerExtraction(wallet, store, config, receipt)
    await flushTriggerState()
    await discovery.settled()
    expect((await inspectWalletWriteLock(wallet)).owner?.token).toBe(heldToken)
    expect(runExtraction).not.toHaveBeenCalled()
    expect(updateExtractionState).not.toHaveBeenCalled()
    await expect(readFile(join(wallet, '.extraction-state.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    const lookups = vi.mocked(readCommittedCapture).mock.calls.length
    await turn()
    await turn()
    expect(vi.mocked(readCommittedCapture).mock.calls.length).toBe(lookups) // no polling
    finish.resolve()
    await owner
    discovery.jobCompleted()
    await discovery.settled()
    expect(runExtraction).toHaveBeenCalledTimes(1)
    expect(extractFacts).toHaveBeenCalledTimes(1)
    expect((await readExtractionState(wallet)).processedConversationIds).toEqual(
      expect.arrayContaining(receipts.map((r) => r.plan.outputs[0].id)),
    )
  }, 20000)

  it('uses bounded direct verified lookups, not a full-wallet scan on every ingestion, and coalesces duplicate hints', async () => {
    const discovery = controller({ pageSize: 2 })
    const receipts = await batch(9, 'direct-')
    for (const receipt of receipts) {
      discovery.notify(receipt)
      discovery.notify(receipt)
      discovery.notify(receipt)
      await discovery.settled()
    }
    expect(openCaptureLedgerScan).not.toHaveBeenCalled()
    expect(readCommittedCapture).toHaveBeenCalledTimes(9)
    expect(runExtraction).not.toHaveBeenCalled()
    expect(updateExtractionState).not.toHaveBeenCalled()
    discovery.notify(await fixture('direct-9'))
    await flushTriggeredExtraction()
    expect(runExtraction).toHaveBeenCalledTimes(1)
    expect(openCaptureLedgerScan).toHaveBeenCalledTimes(1) // post-job recovery scan
  }, 20000)

  it('rediscovers a committed batch on startup without a notification and excludes actual processed archive IDs', async () => {
    const receipts = await batch(19, 'restart-')
    const done = receipts.slice(0, 9).map((r) => r.plan.outputs[0].id)
    // A first-run state can already contain recovered journal member IDs.
    await seed({ processedConversationIds: done, lastRunAt: null })
    const first = controller({ pageSize: 4 })
    first.stopScheduling()
    await first.settled()
    const restarted = controller({ pageSize: 4 })
    restarted.resume()
    await restarted.settled()
    expect(runExtraction).toHaveBeenCalledTimes(1)
    expect(extractFacts).toHaveBeenCalledTimes(1)
    expect((await readExtractionState(wallet)).processedConversationIds).toEqual(
      expect.arrayContaining(receipts.map((r) => r.plan.outputs[0].id)),
    )
    restarted.resume()
    await restarted.settled()
    expect(runExtraction).toHaveBeenCalledTimes(1)
  }, 20000)

  it('preserves the fifty-new-archive subsequent threshold rather than counting prior receipt or synthetic session IDs', async () => {
    const receipts = await batch(59, 'subsequent-')
    await seed({
      lastRunAt: '2026-10-01T00:00:00.000Z',
      processedConversationIds: receipts.slice(0, 10).map((r) => r.plan.outputs[0].id),
    })
    const discovery = controller({ pageSize: 7 })
    discovery.resume()
    await discovery.settled()
    expect(runExtraction).not.toHaveBeenCalled()
    discovery.notify(await fixture('subsequent-last'))
    await discovery.settled()
    expect(runExtraction).toHaveBeenCalledTimes(1)
  }, 30000)

  it('rescans captures arriving during the real gated runner, without a later capture or completion hint', async () => {
    const entered = gate()
    const finish = gate()
    vi.mocked(extractFacts).mockImplementationOnce(async (_a, _b, _c, _d, id) => {
      entered.resolve()
      await finish.promise
      return modelSuccess(id)
    })
    const initial = await batch(10, 'initial-')
    const discovery = controller({ pageSize: 8 })
    discovery.resume()
    await entered.promise
    const later = await batch(50, 'during-model-')
    // Simulate commit->notify interruption: deliberately no notification at all.
    expect((await readExtractionState(wallet)).processedConversationIds).not.toContain(
      later[0].plan.outputs[0].id,
    )
    let drained = false
    const draining = flushTriggeredExtraction().then(() => {
      drained = true
    })
    await turn()
    expect(drained).toBe(false)
    finish.resolve()
    await draining
    expect(runExtraction).toHaveBeenCalledTimes(2)
    // The 50 later captures become truthful bounded source batches (32 + 18),
    // not a >32-capture lineage that can never be consumed.
    expect(extractFacts).toHaveBeenCalledTimes(3)
    const ids = (await readExtractionState(wallet)).processedConversationIds
    expect(ids).toEqual(
      expect.arrayContaining([...initial, ...later].map((r) => r.plan.outputs[0].id)),
    )
  }, 30000)

  it('bounds every scan page and admits each page separately, without self-completion feedback loops', async () => {
    await batch(18, 'pages-', { extract: false })
    let discovery!: CommittedCaptureDiscovery
    discovery = controller({
      pageSize: 3,
      runJob: async (thunk) => {
        jobs.current++
        try {
          await thunk()
        } finally {
          discovery.jobCompleted()
        }
      },
    })
    discovery.resume()
    await discovery.settled()
    expect(pages.length).toBeGreaterThan(6)
    expect(pages.every((page) => page.limit === 3 && page.scanned <= 3)).toBe(true)
    expect(new Set(pages.map((page) => page.job)).size).toBe(pages.length)
    expect(runExtraction).not.toHaveBeenCalled()
    const total = jobs.current
    await turn()
    await turn()
    expect(jobs.current).toBe(total)
  }, 15000)

  it('does not consume pending/corrupt/forged/intentionally excluded captures or automatically count legacy archives', async () => {
    await batch(9, 'valid-')
    const pending = await fixture('pending', { pending: true })
    const corrupt = await fixture('corrupt', { corrupt: true })
    const excluded = await fixture('excluded', { extract: false })
    const tampered = await fixture('tampered')
    await writeFile(join(wallet, tampered.plan.outputs[0].path), 'different bytes')
    const legacy = make('legacy').outputs[0]
    await writeFile(
      join(wallet, legacy.path),
      legacy.content.replace('captureLedger: 1\n', '').replace(/eventId: .*\n/, ''),
    )
    const indexCapture = vi.fn().mockResolvedValue(undefined)
    const discovery = controller({ pageSize: 2, indexCapture })
    discovery.notify({
      ...pending,
      plan: { ...pending.plan, intent: { extract: true, index: true } },
    })
    discovery.notify(corrupt)
    discovery.notify(excluded)
    discovery.notify(tampered)
    discovery.resume()
    await discovery.settled()
    expect(runExtraction).not.toHaveBeenCalled()
    expect(indexCapture).not.toHaveBeenCalled()
    expect(updateExtractionState).not.toHaveBeenCalled()
    expect((await readExtractionState(wallet)).processedConversationIds).toEqual([])
    // Completing the existing frozen plan is a genuine new eligible event.
    const committed = await commitCapturePlan(wallet, pending.plan, { authorize: async () => {} })
    expect(committed.ok).toBe(true)
    if (!committed.ok) throw committed.error
    discovery.notify(committed.value)
    await discovery.settled()
    expect(runExtraction).toHaveBeenCalledTimes(1)
    const processed = (await readExtractionState(wallet)).processedConversationIds
    expect(processed).not.toContain(corrupt.plan.outputs[0].id)
    expect(processed).not.toContain(tampered.plan.outputs[0].id)
    expect(processed).not.toContain(excluded.plan.outputs[0].id)
  }, 20000)

  it.each([
    'model-failure',
    'ineligible',
  ])('settles unchanged %s batches and resumes only on an explicit retry or changed work', async (kind) => {
    const n = kind === 'ineligible' ? 50 : 10
    if (kind === 'ineligible') await seed({ lastRunAt: '2026-10-01T00:00:00.000Z' })
    const receipts: CaptureReceipt[] = []
    for (let i = 0; i < n; i++)
      receipts.push(
        await fixture(`retry-${i}`, kind === 'ineligible' ? { session: `separate-${i}` } : {}),
      )
    if (kind === 'model-failure')
      vi.mocked(extractFacts).mockResolvedValue({
        ok: false,
        error: new Error('synthetic model error'),
      })
    const discovery = controller({ pageSize: 5 })
    discovery.resume()
    await discovery.settled()
    expect(runExtraction).toHaveBeenCalledTimes(1)
    expect((await readExtractionState(wallet)).processedConversationIds).toEqual([])
    discovery.jobCompleted()
    discovery.notify(receipts[0])
    await discovery.settled()
    expect(runExtraction).toHaveBeenCalledTimes(1)
    discovery.resume()
    await discovery.settled()
    expect(runExtraction).toHaveBeenCalledTimes(2)
  }, 30000)

  it('detects unnotified arrivals beyond its fifty retained witnesses without retrying the unchanged failed set forever', async () => {
    const initial = await batch(50, 'witness-')
    const largest = initial
      .map((receipt) => receipt.plan.outputs[0].id)
      .sort()
      .at(-1)
    if (!largest) throw new Error('Missing synthetic witness')
    let index = 0
    while (archiveId(`beyond-${index}`) <= largest) index++
    const entered = gate()
    const finish = gate()
    const failed = { ok: false as const, error: new Error('synthetic model error') }
    vi.mocked(extractFacts)
      .mockResolvedValue(failed)
      .mockImplementationOnce(async () => {
        entered.resolve()
        await finish.promise
        return failed
      })
    const discovery = controller({ pageSize: 8 })
    discovery.resume()
    await entered.promise
    await fixture(`beyond-${index}`) // no notification; lexically outside the retained fifty
    finish.resolve()
    await discovery.settled()
    expect(runExtraction).toHaveBeenCalledTimes(2)
    expect((await readExtractionState(wallet)).processedConversationIds).toEqual([])
  }, 30000)

  it('combines startup legacy intent and a committed batch in one real runner invocation', async () => {
    await batch(10, 'both-')
    await seed({ capturedSinceLastTrigger: 10, extractionRequested: true })
    controller({ pageSize: 3 })
    await resumePendingExtraction(wallet, store, config)
    await flushTriggeredExtraction()
    expect(runExtraction).toHaveBeenCalledTimes(1)
    expect(await readExtractionState(wallet)).toMatchObject({
      capturedSinceLastTrigger: 0,
      extractionRequested: false,
    })
  }, 15000)

  it('tracks the underlying index promise during drain and stops queued page continuations', async () => {
    await batch(8, 'index-', { extract: false, index: true })
    const entered = gate()
    const finish = gate()
    const indexCapture = vi.fn(async () => {
      entered.resolve()
      await finish.promise
    })
    const discovery = controller({ pageSize: 1, indexCapture })
    discovery.resume()
    await entered.promise
    discovery.stopScheduling()
    let settled = false
    const drain = discovery.settled().then(() => {
      settled = true
    })
    await turn()
    expect(settled).toBe(false)
    finish.resolve()
    await drain
    expect(indexCapture).toHaveBeenCalledTimes(1)
    expect(pages).toHaveLength(1)
    discovery.resume()
    discovery.jobCompleted()
    await discovery.settled()
    expect(pages).toHaveLength(1)
  }, 15000)

  it('cancels a queued-after-owner continuation without a phantom shutdown job or borrowed token', async () => {
    const receipt = await fixture('cancel', { extract: false, index: true })
    const indexCapture = vi.fn().mockResolvedValue(undefined)
    const discovery = controller({ indexCapture })
    await withWalletWriteLock(wallet, async () => {
      discovery.notify(receipt)
      discovery.stopScheduling()
      await discovery.settled() // no need to wait for the deferred owner's release
      expect(indexCapture).not.toHaveBeenCalled()
    })
    await turn()
    await flushTriggeredExtraction()
    expect(indexCapture).not.toHaveBeenCalled()
  }, 15000)

  it('retries a busy index owner on jobCompleted, without needing another capture', async () => {
    const receipt = await fixture('index-busy', { extract: false, index: true })
    const entered = gate()
    const finish = gate()
    const owner = withWalletWriteLock(wallet, async () => {
      entered.resolve()
      await finish.promise
    })
    externalJobs.push(owner)
    await entered.promise
    let indexed = 0
    const discovery = controller({
      indexCapture: async () => {
        await withWalletWriteLock(wallet, async () => {
          indexed++
        })
      },
    })
    discovery.notify(receipt)
    await discovery.settled()
    expect(indexed).toBe(0)
    finish.resolve()
    await owner
    discovery.jobCompleted()
    await discovery.settled()
    expect(indexed).toBe(1)
  }, 15000)

  it('remembers an owner release while closing the busy index scan', async () => {
    await fixture('busy-close', { extract: false, index: true })
    const held = gate(),
      release = gate(),
      closing = gate(),
      finish = gate()
    const owner = withWalletWriteLock(wallet, async () => {
      held.resolve()
      await release.promise
    })
    externalJobs.push(owner)
    await held.promise
    const ledger = await vi.importActual<typeof import('../../src/capture/commit.js')>(
      '../../src/capture/commit.js',
    )
    vi.mocked(openCaptureLedgerScan).mockImplementationOnce(async (root) => {
      const scan = await ledger.openCaptureLedgerScan(root)
      return {
        nextPage: (limit) => scan.nextPage(limit),
        close: async () => {
          closing.resolve()
          await finish.promise
          await scan.close()
        },
      }
    })
    let indexed = 0
    const discovery = controller({
      indexCapture: () =>
        withWalletWriteLock(wallet, async () => {
          indexed++
        }),
    })
    discovery.resume()
    await closing.promise
    release.resolve()
    await owner
    discovery.jobCompleted()
    finish.resolve()
    await discovery.settled()
    expect(indexed).toBe(1)
  })

  it('never runs the model before admission and settles refused admission without a hot retry', async () => {
    await batch(10, 'admission-')
    const entered = gate()
    const finish = gate()
    let admit = true
    const discovery = controller({
      runJob: async (thunk) => {
        entered.resolve()
        await finish.promise
        if (!admit) throw new Error('WALLET_ADMISSION_CLOSED')
        await thunk()
      },
    })
    discovery.resume()
    await entered.promise
    expect(runExtraction).not.toHaveBeenCalled()
    expect(openCaptureLedgerScan).not.toHaveBeenCalled()
    admit = false
    finish.resolve()
    await discovery.settled()
    expect(runExtraction).not.toHaveBeenCalled()
    expect(openCaptureLedgerScan).not.toHaveBeenCalled()
  }, 15000)

  it('admits discovery under a real runtime without inheriting an expired capture activity', async () => {
    const runtime = await openWalletRuntime(wallet)
    const discovery = controller({ runJob: (thunk) => runtime.detach('discovery', thunk) })
    try {
      const receipts = await batch(10, 'runtime-capture-')
      await runtime.run('capture', async () => {
        for (const receipt of receipts) await maybeTriggerExtraction(wallet, store, config, receipt)
      })
      await discovery.settled()
      expect(runExtraction).toHaveBeenCalledTimes(1)
      discovery.stopScheduling()
      runtime.beginDrain()
      const scansAtCutoff = vi.mocked(openCaptureLedgerScan).mock.calls.length
      // A pre-cutoff capture finishing now can keep its durable ledger, but a
      // convenience helper must not construct a replacement scheduler after stop.
      await maybeTriggerExtraction(wallet, store, config, await fixture('after-cutoff'))
      await resumePendingExtraction(wallet, store, config)
      await flushTriggeredExtraction()
      expect(runExtraction).toHaveBeenCalledTimes(1)
      expect(runtime.status().pending).toEqual([])
      expect(vi.mocked(openCaptureLedgerScan).mock.calls.length).toBe(scansAtCutoff)
    } finally {
      discovery.stopScheduling()
      await discovery.settled()
      await runtime.close()
    }
  }, 20000)

  it('gives ledger-triggered extraction a new fact token after the notifying capture owner releases', async () => {
    const receipts = await batch(10, 'token-')
    const discovery = controller()
    let captureToken: string | undefined
    let extractionToken: string | undefined
    vi.mocked(extractFacts).mockImplementationOnce(async (_a, _b, _c, _d, id) => {
      extractionToken = (await inspectWalletWriteLock(wallet)).owner?.token
      return modelSuccess(id)
    })
    await withWalletWriteLock(wallet, async () => {
      captureToken = (await inspectWalletWriteLock(wallet)).owner?.token
      for (const receipt of receipts) await maybeTriggerExtraction(wallet, store, config, receipt)
      await flushTriggerState()
      expect(runExtraction).not.toHaveBeenCalled()
    })
    await discovery.settled()
    expect(extractionToken).toBeTruthy()
    expect(extractionToken).not.toBe(captureToken)
  }, 20000)

  it('does not rescan an idle wallet when the dashboard observes it', async () => {
    const discovery = controller({ pageSize: 2 })
    discovery.resume()
    await discovery.settled()
    const scans = vi.mocked(openCaptureLedgerScan).mock.calls.length
    expect(scans).toBeGreaterThan(0)
    discovery.jobCompleted('observation')
    await discovery.settled()
    expect(openCaptureLedgerScan).toHaveBeenCalledTimes(scans)
    discovery.jobCompleted()
    await discovery.settled()
    expect(openCaptureLedgerScan).toHaveBeenCalledTimes(scans + 1)
  })

  it('discovers commit-before-notify interruptions after an unrelated owner completes, even without an earlier busy attempt', async () => {
    const discovery = controller({ pageSize: 3 })
    discovery.resume()
    await discovery.settled()
    await withWalletWriteLock(wallet, async () => {
      await batch(10, 'missing-notify-')
    })
    discovery.jobCompleted()
    await discovery.settled()
    expect(runExtraction).toHaveBeenCalledTimes(1)
  }, 20000)

  it('does not lose an external owner completion arriving inside the final page of an older scan', async () => {
    const discovery = controller({ pageSize: 2 })
    pageHook.run = async () => {
      pageHook.run = undefined
      await withWalletWriteLock(wallet, async () => {
        await batch(10, 'during-page-')
      })
      discovery.jobCompleted()
    }
    discovery.resume()
    await discovery.settled()
    expect(runExtraction).toHaveBeenCalledTimes(1)
  }, 20000)

  it('flush includes the unawaited startup scheduling continuation', async () => {
    await batch(10, 'startup-continuation-')
    const resume = resumePendingExtraction(wallet, store, config)
    await flushTriggeredExtraction()
    await resume
    expect(runExtraction).toHaveBeenCalledTimes(1)
  }, 15000)

  it('bounds a burst of hints, recovering overflow from the ledger instead of retaining an unlimited receipt queue', async () => {
    const receipts = await batch(140, 'overflow-', { extract: false, index: true })
    const indexed = new Set<string>()
    const discovery = controller({
      pageSize: 16,
      indexCapture: async (receipt) => {
        indexed.add(receipt.eventId)
        discovery.jobCompleted() // own lane completion must not restart this scan
      },
    })
    for (const receipt of receipts) discovery.notify(receipt)
    await discovery.settled()
    expect(indexed.size).toBe(140)
    expect(vi.mocked(readCommittedCapture).mock.calls.length).toBeLessThanOrEqual(128)
    expect(pages.every((page) => page.scanned <= 16)).toBe(true)
    expect(runExtraction).not.toHaveBeenCalled()
  }, 30000)

  it.each([0, 129, 1.5, NaN, Infinity])('rejects invalid page limit %s', (pageSize) => {
    expect(() => controller({ pageSize })).toThrow(RangeError)
  })

  it('does not let repeated owner-completion scans starve a threshold-ready batch', async () => {
    await batch(10, 'completion-stream-')
    let completionSignals = 0
    let signalsAtModel = -1
    const discovery = controller({ pageSize: 4 })
    pageHook.run = async () => {
      completionSignals++
      if (completionSignals <= 20) discovery.jobCompleted()
    }
    vi.mocked(extractFacts).mockImplementationOnce(async (_a, _b, _c, _d, id) => {
      signalsAtModel = completionSignals
      return modelSuccess(id)
    })
    discovery.resume()
    await discovery.settled()
    expect(extractFacts).toHaveBeenCalledTimes(1)
    // Ten plans + ten markers require at most six four-entry pages. A stream
    // of unrelated owner releases must not force repeated full scans first.
    expect(signalsAtModel).toBeGreaterThan(0)
    expect(signalsAtModel).toBeLessThanOrEqual(8)
  }, 15000)

  it('rejects oversized or malformed hint IDs before retaining or reading them', async () => {
    const plan = make('invalid-hint')
    const discovery = controller()
    for (const eventId of [
      'x'.repeat(1_000_000),
      'event_' + 'g'.repeat(64),
      '../outside',
      'event_' + 'a'.repeat(64) + '\n',
    ]) {
      discovery.notify({
        eventId,
        planHash: hash('synthetic'),
        plan,
        durable: true,
        duplicate: false,
      })
    }
    await discovery.settled()
    expect(readCommittedCapture).not.toHaveBeenCalled()
    expect(openCaptureLedgerScan).not.toHaveBeenCalled()
    expect(runExtraction).not.toHaveBeenCalled()
  })
})

it('still indexes ten eligible archives without starting fact extraction when it is off', async () => {
  config.extraction.local = false
  const indexCapture = vi.fn(async () => {})
  const discovery = controller({ indexCapture })
  const receipts = []
  for (let i = 0; i < 10; i++) receipts.push(await fixture(`no-model-${i}`, { index: true }))
  for (const receipt of receipts) discovery.notify(receipt)
  await discovery.settled()
  expect(indexCapture).toHaveBeenCalledTimes(10)
  expect(runExtraction).not.toHaveBeenCalled()
  expect(extractFacts).not.toHaveBeenCalled()
}, 20000)
