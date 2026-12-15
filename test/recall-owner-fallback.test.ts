// Root recall composition tests; canonical persistence is covered separately.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TurnSearchResult } from '../src/retrieval/types.ts'
import type { CurrentOwnerClaim, RecallProjection } from '../src/store/lifecycle-types.ts'

const fakes = vi.hoisted(() => ({
  search: vi.fn(),
  projection: vi.fn(),
  epoch: vi.fn(),
  view: vi.fn(),
  lock: vi.fn(),
}))
vi.mock('../src/retrieval/search.js', () => ({ searchTurns: fakes.search }))
vi.mock('../src/store/lifecycle.js', () => ({
  projectRecallLifecycle: fakes.projection,
  readLifecycleEpoch: fakes.epoch,
}))
vi.mock('../src/store/policy.js', () => ({
  readVerifiedPolicy: async () => ({ status: 'ready', revision: 'a'.repeat(64) }),
  isVerifiedProject: () => true,
}))
vi.mock('../src/synthesis/manifest.js', () => ({ loadVerifiedDocument: fakes.view }))
vi.mock('../src/store/wallet-lock.js', async (actual) => ({
  ...(await actual<typeof import('../src/store/wallet-lock.js')>()),
  withWalletWriteLock: fakes.lock,
  isWalletWriteLockError: () => false,
}))

import { getDefaults } from '../src/config/defaults.ts'
import { recallOnce } from '../src/recall.ts'
import { openWalletRuntime, type WalletRuntime } from '../src/store/wallet-runtime.ts'

let runtime: WalletRuntime

import { factVersion } from '../src/store/fact-repository.ts'

const start = Date.parse('2026-10-07T00:00:00Z')
const sourceDeadline = new Date(start + 1000).toISOString()
const owner: CurrentOwnerClaim = {
  ref: { kind: 'claim', id: 'mem_owner', revision: 'c'.repeat(64) },
  text: 'The owner chooses SQLite for the offline application.',
  sourceRefs: [],
  authority: 'owner-confirmed',
  lineage: 'owner-selected',
  timestamp: new Date(start).toISOString(),
  validUntil: new Date(start + 60_000).toISOString(),
}
const turn: TurnSearchResult = {
  turnPair: {
    id: 'turn_inferred',
    sessionId: 'session',
    contextFingerprint: 'synthetic-context',
    turnIndex: 0,
    timestamp: new Date(start).toISOString(),
    tool: 'codex',
    projectId: 'explicit:shop',
    userContent: 'PostgreSQL was inferred earlier.',
    assistantContent: 'Previous dialogue.',
  },
  source: 'synthetic',
  score: 1,
  canonicalRef: { kind: 'turn', id: 'turn_inferred', revision: 'b'.repeat(64) },
}
let phase: 'compose' | 'release' | 'never'
let mutation: ((projection: RecallProjection) => RecallProjection) | null
let config: ReturnType<typeof getDefaults>
let released: boolean
function projection(turns: TurnSearchResult[]): RecallProjection {
  const expired = Date.now() >= Date.parse(sourceDeadline)
  const value: RecallProjection = {
    status: 'ready',
    epoch: 'same-owner-epoch',
    policyRevision: 'a'.repeat(64),
    turns: expired ? [] : turns,
    claims: [owner],
    matchingClaimIds: [owner.ref.id],
    omitted: expired ? turns.length : 0,
    validUntil: turns.length && !expired ? sourceDeadline : null,
    automaticLineage: {
      managed: turns.length,
      unmanaged: 0,
      omitted: expired ? turns.length : 0,
      legacyCoverage: 'unknown',
    },
  }
  return mutation && released ? mutation(value) : value
}
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(start)
  phase = 'compose'
  mutation = null
  released = false
  config = getDefaults()
  config.walletDir = await mkdtemp(join(tmpdir(), 'recall-owner-fallback-'))
  await writeFile(join(config.walletDir, 'config.yaml'), 'incognito: false\n')
  runtime = await openWalletRuntime(config.walletDir)
  fakes.search.mockResolvedValue({ ok: true, value: [turn] })
  fakes.projection.mockImplementation(async (_wallet, _project, turns) => projection(turns))
  fakes.epoch.mockResolvedValue('same-owner-epoch')
  fakes.view.mockImplementation(async () => {
    if (phase === 'compose') vi.setSystemTime(start + 2000)
    return { status: 'ready', text: 'DERIVED_MIXED_CONTEXT_CANARY', validUntil: null }
  })
  fakes.lock.mockImplementation(async (_wallet, work) => {
    const value = await work()
    if (phase === 'release' && !released) {
      released = true
      vi.setSystemTime(start + 2000)
    }
    return value
  })
})
afterEach(async () => {
  await runtime.close()
  await rm(config.walletDir, { recursive: true, force: true })
  vi.useRealTimers()
  vi.resetAllMocks()
})
async function recall() {
  return recallOnce(
    { config, store: {} as QMDStore, runtime },
    { query: 'database', projectId: 'explicit:shop' },
  )
}
function checkOwnerOnly(result: Awaited<ReturnType<typeof recall>>) {
  expect(result.text).toContain('SQLite')
  expect(result.text).not.toContain('PostgreSQL')
  expect(result.text).not.toContain('DERIVED_MIXED_CONTEXT_CANARY')
  expect(result.turnCount).toBe(0)
  expect(result.receipt).toMatchObject({
    outcome: 'prepared',
    includedTurnIds: [],
    includedClaimIds: ['mem_owner'],
    delivery: 'unverified',
    fallback: 'source-expired-owner-only',
  })
  if (result.text === null) throw new Error('Expected prepared owner context')
  expect(result.receipt?.outputHash).toBe(factVersion(result.text))
  expect(fakes.search).toHaveBeenCalledTimes(1)
}
describe('owner-only recomposition after inferred source expiry', () => {
  it.each([
    'compose',
    'release',
  ] as const)('never adds an unrelated owner statement at %s expiry', async (boundary) => {
    phase = boundary
    fakes.projection.mockImplementation(async (_wallet, _project, turns) => ({
      ...projection(turns),
      claims: [
        owner,
        { ...owner, ref: { ...owner.ref, id: 'mem_unrelated' }, text: 'Private travel itinerary' },
      ],
    }))
    const result = await recall()
    checkOwnerOnly(result)
    expect(result.text).not.toContain('itinerary')
  })
  it('retains independently current owner statements when dialogue expires during composition', async () => {
    checkOwnerOnly(await recall())
  })
  it('reacquires one snapshot after lease-release expiry and rebuilds from fresh owner claims', async () => {
    phase = 'release'
    checkOwnerOnly(await recall())
    expect(fakes.lock).toHaveBeenCalledTimes(2)
  })
  it.each([
    'epoch',
    'policy',
    'owner-version',
    'owner-id',
    'owner-removed',
    'unavailable',
  ] as const)('does not rescue a changed %s snapshot', async (kind) => {
    phase = 'release'
    const changes: Record<string, Partial<RecallProjection>> = {
      epoch: { epoch: 'changed' },
      policy: { policyRevision: 'd'.repeat(64) },
      'owner-version': { claims: [{ ...owner, ref: { ...owner.ref, revision: 'd'.repeat(64) } }] },
      'owner-id': { claims: [{ ...owner, ref: { ...owner.ref, id: 'mem_other' } }] },
      'owner-removed': { claims: [] },
      unavailable: { status: 'unavailable' },
    }
    mutation = (value) => ({ ...value, ...changes[kind] })
    expect((await recall()).text).toBeNull()
  })
  it('does not rescue incognito enabled during first lease release', async () => {
    phase = 'release'
    const original = fakes.lock.getMockImplementation()
    if (!original) throw new Error('Missing lock fixture')
    fakes.lock.mockImplementation(async (...args) => {
      const value = await original(...args)
      config.incognito = true
      return value
    })
    expect((await recall()).text).toBeNull()
    expect(fakes.lock).toHaveBeenCalledTimes(1)
  })
  it('does not retry indefinitely if the owner itself expires after fallback release', async () => {
    phase = 'release'
    const original = fakes.lock.getMockImplementation()
    if (!original) throw new Error('Missing lock fixture')
    let count = 0
    fakes.lock.mockImplementation(async (...args) => {
      const value = await original(...args)
      if (++count === 2) vi.setSystemTime(start + 61_000)
      return value
    })
    expect((await recall()).text).toBeNull()
    expect(fakes.lock.mock.calls.length).toBeLessThanOrEqual(2)
  })
  it('does not use expiry rescue for changed dialogue without a crossed inferred deadline', async () => {
    phase = 'never'
    fakes.projection.mockResolvedValueOnce(projection([turn])).mockResolvedValueOnce(projection([]))
    expect((await recall()).text).toBeNull()
    expect(fakes.lock).toHaveBeenCalledTimes(1)
  })
})
