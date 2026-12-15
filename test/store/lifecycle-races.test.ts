// Controlled interleavings use real canonical files and cooperating public writers.
// They are not hostile filesystem-race or downstream-delivery tests.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parse, stringify } from 'yaml'
import {
  writeTurnPairWithContent as engineWriteTurnPairWithContent,
  formatTurnPair,
  type TurnPair,
} from '../../src/capture/turns.js'
import { getDefaults } from '../../src/config/defaults.js'
import { softForgetMemoryFile as engineSoftForgetMemoryFile } from '../../src/extraction/runner.js'
import { recallOnce as engineRecallOnce, type RecallResult } from '../../src/recall.js'
import { FactRepository, factVersion } from '../../src/store/fact-repository.js'
import { runForget as engineRunForget } from '../../src/store/forget.js'
import * as lifecycle from '../../src/store/lifecycle.js'
import { initializeVerifiedPolicy, readVerifiedPolicy } from '../../src/store/policy.js'
import * as walletLock from '../../src/store/wallet-lock.js'
import { inspectWalletWriteLock, withWalletWriteLock } from '../../src/store/wallet-lock.js'
import { openWalletRuntime, type WalletRuntime } from '../../src/store/wallet-runtime.js'
import {
  loadVerifiedDocument as engineLoadVerifiedDocument,
  writeVerifiedDocument as engineWriteVerifiedDocument,
} from '../../src/synthesis/manifest.js'
import { projectDocFileName } from '../../src/synthesis/project-doc.js'
import { atomicWriteContained } from '../../src/utils/atomic-file.js'

let runtime: WalletRuntime
const writeTurnPairWithContent: typeof engineWriteTurnPairWithContent = (...args) =>
  runtime.run('test:capture', () => engineWriteTurnPairWithContent(...args))
const recallOnce: typeof engineRecallOnce = (deps, input) =>
  engineRecallOnce({ ...deps, runtime }, input)
const loadVerifiedDocument: typeof engineLoadVerifiedDocument = (...args) =>
  runtime.run('test:manifest', () => engineLoadVerifiedDocument(...args))
const writeVerifiedDocument: typeof engineWriteVerifiedDocument = (...args) =>
  runtime.run('test:manifest', () => engineWriteVerifiedDocument(...args))
const softForgetMemoryFile: typeof engineSoftForgetMemoryFile = (...args) =>
  runtime.run('test:forget', () => engineSoftForgetMemoryFile(...args))
const runForget: typeof engineRunForget = (...args) =>
  runtime.run('test:forget', () => engineRunForget(...args))

function required<T>(value: T | null | undefined): T {
  if (value === undefined || value === null) throw new Error('Missing fixture')
  return value
}
function signal() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}
const projectId = 'tag:race-fixture'
let wallet: string
const turn: TurnPair = {
  id: 'turn_race',
  sessionId: 'conv_race',
  tool: 'codex',
  projectId,
  userContent: 'Which database?',
  assistantContent: 'MongoDB was the old decision.',
  timestamp: '2026-10-07T01:00:00.000Z',
  turnIndex: 0,
  contextFingerprint: 'default',
}
function deps() {
  const store = {
    searchLex: vi.fn(async () => [
      { score: 0.9, file: 'qmd://turns/untrusted', body: formatTurnPair(turn) },
    ]),
    search: vi.fn(async () => []),
    update: vi.fn(async () => undefined),
  } as unknown as QMDStore
  return { store, config: { ...getDefaults(), walletDir: wallet, incognito: false } }
}
const input = { query: 'database', projectId }
async function ownerClaim(): Promise<string> {
  const source = required(
    await lifecycle.inspectLifecycleRecord(wallet, { kind: 'turn', id: turn.id }),
  )
  const preview = await lifecycle.previewLifecycleMutation(wallet, {
    kind: 'correct',
    projectId,
    target: source.ref,
    replacement: 'PostgreSQL is the current owner decision.',
  })
  const receipt = await lifecycle.commitLifecycleMutation(wallet, {
    operationId: preview.operationId,
    previewDigest: preview.previewDigest,
    confirmation: 'apply',
  })
  return required(receipt.replacementId)
}
async function inferredFact(extra: Record<string, unknown> = {}) {
  const id = 'mem_inferred_race'
  await new FactRepository(wallet).create(
    id,
    '---\n' +
      stringify({
        id,
        projectId,
        source: 'batch_race',
        salienceTier: 'standard',
        createdAt: turn.timestamp,
        invalidatedAt: null,
        forgottenAt: null,
        expiresAt: null,
        ...extra,
      }) +
      '---\n\nMongoDB is the decision.\n',
  )
  return id
}
// Pause after a particular canonical read has returned bytes, before its caller
// can use them. The contender runs from the test's independent async context.
function pauseClaimRead(id: string, ordinal: number) {
  const reached = signal()
  const resume = signal()
  const original = FactRepository.prototype.read
  let seen = 0
  vi.spyOn(FactRepository.prototype, 'read').mockImplementation(async function (
    this: FactRepository,
    candidate,
  ) {
    const fact = await original.call(this, candidate)
    if (candidate === id && ++seen === ordinal) {
      reached.resolve()
      await resume.promise
    }
    return fact
  })
  return { reached: reached.promise, resume: resume.resolve }
}
async function attempted(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work()
    return null
  } catch (error) {
    return error
  }
}
beforeEach(async () => {
  wallet = await mkdtemp(join(tmpdir(), 'dhakira-read-race-'))
  await writeFile(join(wallet, 'config.yaml'), 'incognito: false\n')
  runtime = await openWalletRuntime(wallet)
  await initializeVerifiedPolicy(wallet, { mode: 'same-project', acknowledgeLegacyOmission: true })
  expect((await writeTurnPairWithContent(turn, wallet)).ok).toBe(true)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await runtime.close()
  vi.useRealTimers()
  await rm(wallet, { recursive: true, force: true })
})

describe('cooperative snapshot boundary', () => {
  it('does not prepare recall while an independent writer owns an incomplete operation', async () => {
    await ownerClaim()
    const entered = signal()
    const release = signal()
    const writer = withWalletWriteLock(wallet, async () => {
      entered.resolve()
      await release.promise
    })
    await entered.promise
    let result: RecallResult
    try {
      result = await recallOnce(deps(), input)
    } finally {
      release.resolve()
      await writer
    }
    expect(result).toMatchObject({ text: null, reason: 'writer_busy', turnCount: 0 })
    expect((await inspectWalletWriteLock(wallet)).status).toBe('unlocked')
  })

  it('excludes a real fact stamp between the final source read and preparation, then permits a retry', async () => {
    const id = await ownerClaim()
    const gate = pauseClaimRead(id, 2)
    const recall = recallOnce(deps(), input)
    await gate.reached
    let error: unknown
    try {
      error = await attempted(() => softForgetMemoryFile(wallet, id))
    } finally {
      gate.resume()
    }
    const result = await recall
    expect(error).toMatchObject({ code: 'WALLET_WRITE_BUSY' })
    expect(result.text).toContain('PostgreSQL')
    expect(result.turnCount).toBe(0)
    expect(result.receipt).toMatchObject({
      outcome: 'prepared',
      includedTurnIds: [],
      includedClaimIds: [id],
      delivery: 'unverified',
    })
    expect(result.receipt?.outputHash).toMatch(/^[a-f0-9]{64}$/)
    expect(result.reason).toBeUndefined()
    await softForgetMemoryFile(wallet, id)
    expect((await recallOnce(deps(), input)).text).toBeNull()
  })

  it('protects standalone verified document loading across its last canonical dependency read', async () => {
    const id = await ownerClaim()
    await writeVerifiedDocument(wallet, 'project-brief', projectId)
    const gate = pauseClaimRead(id, 1)
    const loading = loadVerifiedDocument(wallet, 'project-brief', projectId)
    await gate.reached
    let error: unknown
    try {
      error = await attempted(() => softForgetMemoryFile(wallet, id))
    } finally {
      gate.resume()
    }
    expect((await loading).status).toBe('verified')
    expect(error).toMatchObject({ code: 'WALLET_WRITE_BUSY' })
    await softForgetMemoryFile(wallet, id)
    expect((await loadVerifiedDocument(wallet, 'project-brief', projectId)).status).toBe('stale')
  })

  it('does not report a pre-search policy revision as the policy authorizing a later snapshot', async () => {
    const d = deps()
    const initial = await readVerifiedPolicy(wallet)
    vi.mocked(d.store.searchLex).mockImplementationOnce(async () => {
      const raw = await readFile(join(wallet, '.lifecycle/policy.json'), 'utf8')
      await atomicWriteContained(
        wallet,
        '.lifecycle/policy.json',
        JSON.stringify({ ...JSON.parse(raw), initializedAt: '2026-10-08T00:00:00.000Z' }),
      )
      return [{ score: 0.9, file: 'qmd://turns/ignored', body: formatTurnPair(turn) }] as never
    })
    const result = await recallOnce(d, input)
    const current = await readVerifiedPolicy(wallet)
    expect(current.revision).not.toBe(initial.revision)
    expect(result.text === null || result.receipt?.policyRevision === current.revision).toBe(true)
  })

  it('checks expiry synchronously after the final await even without any writer', async () => {
    const id = await ownerClaim()
    const repo = new FactRepository(wallet)
    const fact = required(await repo.read(id))
    const frontmatter = required(fact.content.match(/^---\n([\s\S]*?)\n---\n/))
    const metadata = parse(frontmatter[1]) as Record<string, unknown>
    const expiry = Date.now() + 60_000
    await atomicWriteContained(
      wallet,
      `memories/${id}.md`,
      '---\n' +
        stringify({
          ...metadata,
          salienceTier: 'trivia',
          expiresAt: new Date(expiry).toISOString(),
        }) +
        '---\n' +
        fact.content.slice(frontmatter[0].length),
    )
    const original = lifecycle.readLifecycleEpoch
    vi.spyOn(lifecycle, 'readLifecycleEpoch').mockImplementation(async (...args) => {
      const epoch = await original(...args)
      // recall's final external epoch check: no filesystem write, no epoch change.
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(expiry + 1)
      return epoch
    })
    const result = await recallOnce(deps(), input)
    expect(result.text).toBeNull()
    expect(result.reason).toBe('state_changed')
  })

  it('keeps ordinary capture replay immutable rather than changing a selected source revision', async () => {
    await ownerClaim()
    const before = await writeTurnPairWithContent(turn, wallet)
    const conflict = await writeTurnPairWithContent(
      { ...turn, assistantContent: 'Changed source bytes' },
      wallet,
    )
    expect(before.ok).toBe(true)
    expect(conflict.ok).toBe(false)
    // The retained real generation truthfully latches an uncertain capture effect.
    // Former standalone calls each closed their owner; preserve immutable-source
    // recall on an explicitly new owner, never fresh admission in the blocked one.
    expect((await recallOnce(deps(), input)).text).toBeNull()
    await runtime.close()
    runtime = await openWalletRuntime(wallet)
    expect((await recallOnce(deps(), input)).text).toContain('PostgreSQL')
  })
})

describe('documented automatic lineage gap, not current-claim approval', () => {
  it('ordinary supersession changes the fact but still returns unlinked original dialogue as historical evidence', async () => {
    const id = await inferredFact()
    const repo = new FactRepository(wallet)
    const old = required(await repo.read(id))
    const beforeEpoch = await lifecycle.readLifecycleEpoch(wallet)
    await repo.supersede(
      { id, projectId, version: old.version },
      projectId,
      'mem_new_race',
      '---\nid: mem_new_race\nprojectId: ' +
        projectId +
        '\noperationId: automatic-race\nsalienceTier: standard\n---\n\nPostgreSQL is the inferred new decision.',
      'automatic-race',
    )
    expect(required(await repo.read(id)).active).toBe(false)
    expect(await lifecycle.readLifecycleEpoch(wallet)).toBe(beforeEpoch)
    const result = await recallOnce(deps(), input)
    expect(result.text).toContain('MongoDB was the old decision')
    expect(result.turns[0].presentation).toBe('historical-evidence')
    expect(result.receipt?.includedClaimIds).toEqual([])
    expect(result.text).not.toContain('PostgreSQL is the inferred new decision')
  })

  it('real model-off forget stamps an expired inferred fact but is not yet a source-turn suppression', async () => {
    const id = await inferredFact({ salienceTier: 'trivia', expiresAt: '2020-01-01T00:00:00.000Z' })
    const d = deps()
    const forgotten = await runForget(wallet, d.store)
    expect(forgotten).toMatchObject({ ok: true, value: { forgotten: 1 } })
    expect(required(await new FactRepository(wallet).read(id)).metadata.forgottenAt).toBeTruthy()
    const result = await recallOnce(d, input)
    expect(result.text).toContain('MongoDB was the old decision')
    expect(result.turns[0].presentation).toBe('historical-evidence')
    expect(result.receipt?.includedClaimIds).toEqual([])
  })
})

describe('snapshot lease failures and policy boundary', () => {
  it('prevents policy revocation from committing between final source validation and preparation', async () => {
    const id = await ownerClaim()
    const initial = await readVerifiedPolicy(wallet)
    const gate = pauseClaimRead(id, 2)
    const recall = recallOnce(deps(), input)
    await gate.reached
    let error: unknown
    try {
      error = await attempted(() => atomicWriteContained(wallet, '.lifecycle/policy.json', '{}'))
    } finally {
      gate.resume()
    }
    const result = await recall
    expect(error).toMatchObject({ code: 'WALLET_WRITE_BUSY' })
    expect(result.receipt?.policyRevision).toBe(initial.revision)
    await atomicWriteContained(wallet, '.lifecycle/policy.json', '{}')
    expect(await recallOnce(deps(), input)).toMatchObject({
      text: null,
      reason: 'policy_needs_review',
      policyStatus: 'needs-review',
    })
  })

  it('treats uncertain/crashed ownership as repair-required, never no-match', async () => {
    await writeFile(join(wallet, '.wallet-write.lock'), '{}')
    expect(await recallOnce(deps(), input)).toMatchObject({
      text: null,
      turnCount: 0,
      reason: 'wallet_recovery_required',
    })
    expect(await loadVerifiedDocument(wallet, 'project-brief', projectId)).toMatchObject({
      text: null,
      status: 'unavailable',
    })
  })

  it('releases the snapshot lease after an unexpected projection failure', async () => {
    vi.spyOn(lifecycle, 'projectRecallLifecycle').mockRejectedValueOnce(
      new Error('injected read failure'),
    )
    expect(await recallOnce(deps(), input)).toMatchObject({
      text: null,
      reason: 'state_unavailable',
    })
    expect((await inspectWalletWriteLock(wallet)).status).toBe('unlocked')
    await inferredFact()
  })

  it('does not hold the snapshot lease during retrieval or any retrieval-side model deadline', async () => {
    const d = deps()
    vi.mocked(d.store.search).mockImplementationOnce(async () => {
      expect((await inspectWalletWriteLock(wallet)).status).toBe('unlocked')
      // Real canonical writer succeeds while the fake retrieval is still pending.
      await inferredFact()
      return [{ score: 0.9, file: 'qmd://turns/ignored', body: formatTurnPair(turn) }] as never
    })
    expect((await recallOnce(d, input)).text).toContain('MongoDB was the old decision')
  })
})

it('rechecks live incognito after asynchronous snapshot lease release', async () => {
  await ownerClaim()
  const d = deps()
  const original = walletLock.withWalletWriteLock
  vi.spyOn(walletLock, 'withWalletWriteLock').mockImplementation(
    async <T>(root: string, work: () => Promise<T>): Promise<T> => {
      const result = await original(root, work)
      if (result && typeof result === 'object' && 'result' in result && 'validUntil' in result)
        d.config.incognito = true
      return result
    },
  )
  expect(await recallOnce(d, input)).toMatchObject({
    text: null,
    turnCount: 0,
    reason: 'state_changed',
  })
  expect((await inspectWalletWriteLock(wallet)).status).toBe('unlocked')
})

async function expiringDocument(): Promise<number> {
  await ownerClaim()
  await writeVerifiedDocument(wallet, 'project-brief', projectId)
  const path = `projects/${projectDocFileName(projectId)}`
  const raw = await readFile(join(wallet, path), 'utf8')
  const frontmatter = required(raw.match(/^---\n([\s\S]*?)\n---\n/))
  const metadata = parse(frontmatter[1]) as { dhakiraDerived: Record<string, unknown> }
  const expiry = Date.now() + 60_000
  metadata.dhakiraDerived.validUntil = new Date(expiry).toISOString()
  await atomicWriteContained(
    wallet,
    path,
    `---\n${stringify(metadata)}---\n${raw.slice(frontmatter[0].length)}`,
  )
  return expiry
}

it('rejects a derived view whose deadline passes at its final awaited validation', async () => {
  const expiry = await expiringDocument()
  const original = lifecycle.readLifecycleEpoch
  let reads = 0
  vi.spyOn(lifecycle, 'readLifecycleEpoch').mockImplementation(async (...args) => {
    const epoch = await original(...args)
    if (++reads === 2) {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(expiry + 1)
    }
    return epoch
  })
  expect(await loadVerifiedDocument(wallet, 'project-brief', projectId)).toMatchObject({
    text: null,
    status: 'stale',
  })
})

it('rechecks an included derived view deadline at final recall preparation even if owner claims are nonexpiring', async () => {
  const expiry = await expiringDocument()
  const original = lifecycle.readLifecycleEpoch
  let reads = 0
  vi.spyOn(lifecycle, 'readLifecycleEpoch').mockImplementation(async (...args) => {
    const epoch = await original(...args)
    // Two calls validate the loaded document; the third is recall's final check.
    if (++reads === 3) {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(expiry + 1)
    }
    return epoch
  })
  expect(await recallOnce(deps(), input)).toMatchObject({ text: null, reason: 'state_changed' })
})

it('keeps an empty legacy/proxy batch member list explicitly unknown rather than claiming input mapping', async () => {
  const id = await inferredFact()
  await atomicWriteContained(
    wallet,
    `.extraction-journal/${factVersion('batch_race')}.json`,
    JSON.stringify({
      id: 'batch_race',
      projectId,
      sourceDigest: 'a'.repeat(64),
      memberIds: [],
    }),
  )
  const detail = required(await lifecycle.inspectLifecycleRecord(wallet, { kind: 'claim', id }))
  expect(detail.lineage).toBe('unknown')
  expect(detail.batchSourceIds).toBeUndefined()
  expect(detail.sourceRefs).toEqual([])
})
