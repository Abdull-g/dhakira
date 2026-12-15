// Final preparation deadline, independent from persistence tests owned by lineage worker.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fakes = vi.hoisted(() => ({ search: vi.fn(), projection: vi.fn(), epoch: vi.fn() }))
vi.mock('../src/retrieval/search.js', () => ({ searchTurns: fakes.search }))
vi.mock('../src/store/lifecycle.js', () => ({
  projectRecallLifecycle: fakes.projection,
  readLifecycleEpoch: fakes.epoch,
}))
vi.mock('../src/store/policy.js', () => ({
  readVerifiedPolicy: async () => ({ status: 'ready', revision: 'a'.repeat(64) }),
  isVerifiedProject: () => true,
}))
vi.mock('../src/synthesis/manifest.js', () => ({
  loadVerifiedDocument: async () => ({ status: 'missing', text: null, validUntil: null }),
}))

import { getDefaults } from '../src/config/defaults.ts'
import { recallOnce } from '../src/recall.ts'
import { openWalletRuntime, type WalletRuntime } from '../src/store/wallet-runtime.ts'

let runtime: WalletRuntime

let walletDir: string
const epoch = 'snapshot'
const start = Date.parse('2026-10-07T00:00:00Z')
const candidate = {
  turnPair: {
    id: 'turn_deadline',
    sessionId: 'session',
    turnIndex: 0,
    timestamp: new Date(start).toISOString(),
    tool: 'codex',
    projectId: 'explicit:shop',
    userContent: 'Our order store is PostgreSQL.',
    assistantContent: 'Use relational transactions.',
  },
  canonicalRef: { kind: 'turn', id: 'turn_deadline', revision: 'b'.repeat(64) },
  source: 'synthetic',
  score: 1,
}
const projection = (validUntil: string | null) => ({
  status: 'ready',
  epoch,
  policyRevision: 'a'.repeat(64),
  turns: [candidate],
  claims: [],
  omitted: 0,
  validUntil,
  automaticLineage: { managed: 1, unmanaged: 0, omitted: 0, legacyCoverage: 'unknown' },
})
beforeEach(async () => {
  walletDir = await mkdtemp(join(tmpdir(), 'dhakira-lineage-deadline-'))
  await writeFile(join(walletDir, 'config.yaml'), 'incognito: false\n')
  runtime = await openWalletRuntime(walletDir)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(start)
  fakes.search.mockResolvedValue({ ok: true, value: [candidate] })
  fakes.epoch.mockResolvedValue(epoch)
})
afterEach(async () => {
  vi.useRealTimers()
  await runtime.close()
  vi.resetAllMocks()
  await rm(walletDir, { recursive: true, force: true })
})
async function recall() {
  const config = getDefaults()
  config.walletDir = walletDir
  return recallOnce(
    { config, store: {} as QMDStore, runtime },
    { query: 'order store', projectId: 'explicit:shop' },
  )
}
describe('inferred source deadlines at final preparation', () => {
  it('preserves valid immediate historical recall and reports lineage coverage separately', async () => {
    fakes.projection.mockResolvedValue(projection(new Date(start + 60_000).toISOString()))
    const result = await recall()
    expect(result.text).toContain('PostgreSQL')
    expect(result.receipt?.automaticLineage).toMatchObject({
      managed: 1,
      legacyCoverage: 'unknown',
    })
  })
  it('omits a source expiring after dependency reads but before final preparation', async () => {
    fakes.projection.mockResolvedValue(projection(new Date(start + 1000).toISOString()))
    fakes.epoch.mockImplementation(async () => {
      vi.setSystemTime(start + 2000)
      return epoch
    })
    const result = await recall()
    expect(result.text).toBeNull()
    expect(result.reason).toBe('state_changed')
  })
  it('also honors an earlier deadline from final projection validation', async () => {
    fakes.projection
      .mockResolvedValueOnce(projection(new Date(start + 60_000).toISOString()))
      .mockResolvedValueOnce(projection(new Date(start - 1).toISOString()))
    expect((await recall()).text).toBeNull()
  })
  it('does not treat a malformed inferred deadline as infinite validity', async () => {
    fakes.projection.mockResolvedValue(projection('not-a-date'))
    const result = await recall()
    expect(result.text).toBeNull()
    expect(result.reason).toBe('state_unavailable')
  })
})
