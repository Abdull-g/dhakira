import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stringify } from 'yaml'
import { buildTurnFilePath, formatTurnPair, type TurnPair } from '../../src/capture/turns.js'
import { getDefaults } from '../../src/config/defaults.js'
import * as extraction from '../../src/extraction/extract.js'
import { processUpdates } from '../../src/extraction/update.js'
import { recallOnce } from '../../src/recall.js'
import { FactRepository, factVersion } from '../../src/store/fact-repository.js'
import {
  commitLifecycleMutation,
  inspectLifecycleRecord,
  listLifecycleRecords,
  previewLifecycleMutation,
  projectRecallLifecycle,
} from '../../src/store/lifecycle.js'
import { initializeVerifiedPolicy, readVerifiedPolicy } from '../../src/store/policy.js'
import { currentWalletRuntime, withWalletActivity } from '../../src/store/wallet-runtime.js'
import * as manifests from '../../src/synthesis/manifest.js'
import * as atomic from '../../src/utils/atomic-file.js'

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('Missing test fixture value')
  return value
}

let wallet: string
const A = 'tag:alpha'
const B = 'tag:beta'
function pair(id = 'turn_a', projectId = A): TurnPair {
  return {
    id,
    projectId,
    userContent: 'Which database did we choose?',
    assistantContent: 'We chose MongoDB because flexible documents.',
    sessionId: id,
    tool: 'claude-code',
    timestamp: '2026-10-07T01:00:00.000Z',
    turnIndex: 0,
    contextFingerprint: 'default',
  }
}
async function seedTurn(p = pair()): Promise<TurnPair> {
  const path = buildTurnFilePath(wallet, p)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, formatTurnPair(p))
  return p
}
function store(turns: TurnPair[]): QMDStore {
  return {
    // Injected lexical bodies are untrusted hints; the real loader rereads canonical files.
    search: vi.fn(async () => []),
    searchLex: vi.fn(async () =>
      turns.map((p) => ({
        score: 0.9,
        filepath: 'qmd://turns/ignored-slug',
        body: formatTurnPair(p),
      })),
    ),
  } as unknown as QMDStore
}
async function recallOwned(...args: Parameters<typeof recallOnce>) {
  const { result, runtime } = await withWalletActivity(
    wallet,
    'test:lifecycle-recall',
    async () => ({
      result: await recallOnce(...args),
      runtime: currentWalletRuntime(),
    }),
  )
  expect(runtime?.status().phase).toBe('closed')
  return result
}
function config() {
  return { ...getDefaults(), walletDir: wallet, incognito: false }
}
async function ready() {
  await initializeVerifiedPolicy(wallet, { mode: 'same-project', acknowledgeLegacyOmission: true })
}
async function detail(id = 'turn_a', kind: 'turn' | 'claim' = 'turn') {
  const value = await inspectLifecycleRecord(wallet, { kind, id })
  expect(value).not.toBeNull()
  return required(value)
}
async function correct(id = 'turn_a') {
  const target = await detail(id)
  const preview = await previewLifecycleMutation(wallet, {
    kind: 'correct',
    projectId: A,
    target: target.ref,
    replacement: 'We chose PostgreSQL because transactions matter.',
  })
  const receipt = await commitLifecycleMutation(wallet, {
    operationId: preview.operationId,
    previewDigest: preview.previewDigest,
    confirmation: 'apply',
  })
  return { preview, receipt }
}
async function seedClaim(id: string, extra: Record<string, unknown> = {}) {
  const fm = {
    id,
    projectId: A,
    salienceTier: 'standard',
    confidence: 'HIGH',
    source: 'batch_old',
    createdAt: '2026-10-07T00:00:00Z',
    invalidatedAt: null,
    forgottenAt: null,
    expiresAt: null,
    ...extra,
  }
  await new FactRepository(wallet).create(
    id,
    `---\n${stringify(fm)}---\n\nMongoDB is the decision.\n`,
  )
}

beforeEach(async () => {
  wallet = await mkdtemp(join(tmpdir(), 'dhakira-owner-lifecycle-'))
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  await rm(wallet, { recursive: true, force: true })
})

describe('explicit verified policy', () => {
  it('missing/legacy policy needs review and recall does not search or promote global content', async () => {
    const s = store([pair('turn_global', 'global')])
    expect(await readVerifiedPolicy(wallet)).toMatchObject({
      status: 'needs-review',
      reason: 'missing',
    })
    const result = await recallOwned(
      { store: s, config: config() },
      { query: 'database', projectId: A },
    )
    expect(result.text).toBeNull()
    expect(result.reason).toBe('policy_needs_review')
    expect(s.search).not.toHaveBeenCalled()
    expect(s.searchLex).not.toHaveBeenCalled()
  })
  it('ownerless recall is unavailable before policy or lexical candidate admission', async () => {
    const s = store([pair('turn_global', 'global')])
    const result = await recallOnce(
      { store: s, config: config() },
      { query: 'database', projectId: A },
    )
    expect(result).toMatchObject({ text: null, reason: 'state_unavailable', turnCount: 0 })
    expect(result.receipt).toBeUndefined()
    expect(s.search).not.toHaveBeenCalled()
    expect(s.searchLex).not.toHaveBeenCalled()
  })
  it('requires explicit acknowledgment and initializes idempotently without touching retained history', async () => {
    await expect(
      initializeVerifiedPolicy(wallet, {
        mode: 'same-project',
        acknowledgeLegacyOmission: false,
      } as never),
    ).rejects.toMatchObject({ code: 'owner_acknowledgment_required' })
    await seedTurn()
    const before = await readFile(buildTurnFilePath(wallet, pair()), 'utf8')
    await ready()
    const revision = (await readVerifiedPolicy(wallet)).revision
    await ready()
    expect((await readVerifiedPolicy(wallet)).revision).toBe(revision)
    expect(await readFile(buildTurnFilePath(wallet, pair()), 'utf8')).toBe(before)
  })
  it('invalid policy is not silently overwritten', async () => {
    await mkdir(join(wallet, '.lifecycle'))
    await writeFile(join(wallet, '.lifecycle/policy.json'), '{}')
    await expect(ready()).rejects.toMatchObject({ code: 'invalid_policy' })
  })
})

describe('canonical inspection and explicit source selection', () => {
  it('reads legacy current/historical records without declaring them owner-confirmed', async () => {
    await seedTurn()
    await seedClaim('mem_old')
    await seedClaim('mem_retired', { forgottenAt: '2026-10-01T00:00:00Z' })
    const old = await detail('mem_old', 'claim')
    expect(old).toMatchObject({ state: 'current', authority: 'inferred', lineage: 'unknown' })
    expect(old.ref.revision).toMatch(/^[a-f0-9]{64}$/)
    const page = await listLifecycleRecords(wallet, { kind: 'claim', state: 'historical' })
    expect(page.items.map((d) => d.ref.id)).toEqual(['mem_retired'])
  })
  it('exposes journal member IDs as batch input, not invented exact turn evidence', async () => {
    await seedClaim('mem_batch')
    await mkdir(join(wallet, '.extraction-journal'))
    await writeFile(
      join(wallet, '.extraction-journal', `${factVersion('batch_old')}.json`),
      JSON.stringify({
        id: 'batch_old',
        projectId: A,
        sourceDigest: 'a'.repeat(64),
        memberIds: ['conv_one', 'conv_two'],
      }),
    )
    expect(await detail('mem_batch', 'claim')).toMatchObject({
      lineage: 'batch-input',
      sourceRefs: [],
      batchSourceIds: ['conv_one', 'conv_two'],
    })
  })
  it('requires explicit selected original turns when legacy claim lineage is unknown', async () => {
    await ready()
    await seedClaim('mem_legacy')
    await expect(
      previewLifecycleMutation(wallet, {
        kind: 'correct',
        projectId: A,
        target: (await detail('mem_legacy', 'claim')).ref,
        replacement: 'Postgres',
      }),
    ).rejects.toMatchObject({ code: 'source_selection_required' })
  })
  it('rejects out-of-scope target and selected source', async () => {
    await ready()
    await seedTurn()
    await seedTurn(pair('turn_b', B))
    await expect(
      previewLifecycleMutation(wallet, {
        kind: 'retire',
        projectId: B,
        target: (await detail()).ref,
      }),
    ).rejects.toMatchObject({ code: 'scope_mismatch' })
    await expect(
      previewLifecycleMutation(wallet, {
        kind: 'retire',
        projectId: A,
        target: (await detail()).ref,
        sourceTurns: [(await detail('turn_b')).ref],
      }),
    ).rejects.toMatchObject({ code: 'scope_mismatch' })
  })
  it('rejects traversal identifiers and nonexistent IDs', async () => {
    await expect(
      inspectLifecycleRecord(wallet, { kind: 'claim', id: '../outside' }),
    ).rejects.toMatchObject({ code: 'invalid_id' })
    expect(await inspectLifecycleRecord(wallet, { kind: 'claim', id: 'missing' })).toBeNull()
  })
})

describe('revision-bound correction and retirement', () => {
  it('a correction is not a project-wide instruction, even with an overbroad index hit and a verified brief', async () => {
    const source = await seedTurn()
    await ready()
    const { receipt } = await correct()
    const brief = await withWalletActivity(wallet, 'test:write-brief', () =>
      manifests.writeVerifiedDocument(wallet, 'project-brief', A),
    )
    expect(brief.text).toContain('PostgreSQL')
    const ask = (query: string, hits: TurnPair[] = []) =>
      recallOwned({ store: store(hits), config: config() }, { query, projectId: A })
    const unrelated = await ask('Recommend a recipe for lentil soup.')
    expect(unrelated.text).toBeNull()
    expect(unrelated.receipt?.includedClaimIds).toEqual([])
    const misleading = await ask('How do we choose a recipe for soup?', [
      { ...source, userContent: 'soup recipe' },
    ])
    expect(misleading.text).toBeNull()
    expect(misleading.receipt?.includedClaimIds).toEqual([])
    const direct = await ask('Why PostgreSQL?')
    expect(direct.receipt?.includedClaimIds).toEqual([receipt.replacementId])
    expect(direct.text?.match(/PostgreSQL/g)).toHaveLength(1)
    const previous = await ask('Do we still use MongoDB?', [source])
    expect(previous.text).toContain('PostgreSQL')
    expect(previous.text).not.toContain('MongoDB')
    expect(previous.receipt?.includedTurnIds).toEqual([])
  })
  it('omits a cited assistant echo after correction without trusting index text or erasing history', async () => {
    const source = await seedTurn()
    const echo = await seedTurn({
      ...pair('turn_echo'),
      tool: 'codex',
      assistantContent: 'We chose MongoDB. Source: `turn_a`.',
    })
    const separate = await seedTurn({
      ...pair('turn_separate'),
      userContent: 'Does the database example mention Source: turn_a?',
      assistantContent: 'Backups run nightly. Source: turn_a-other. Resource: turn_a.',
    })
    await ready()
    const ask = (hits: TurnPair[]) =>
      recallOwned({ store: store(hits), config: config() }, { query: 'database', projectId: A })
    expect((await ask([echo])).receipt?.includedTurnIds).toEqual([echo.id])
    const { receipt } = await correct()
    const result = await ask([
      source,
      { ...echo, assistantContent: 'An index copy without a citation.' },
      { ...separate, assistantContent: 'An invented citation: Source: turn_a.' },
    ])
    expect(result.receipt?.includedClaimIds).toEqual([receipt.replacementId])
    expect(result.receipt?.includedTurnIds).toEqual([separate.id])
    expect(result.text).toContain('PostgreSQL')
    expect(result.text).toContain('Backups run nightly')
    expect(result.text).not.toContain('MongoDB')
    expect((await detail(echo.id)).lifecycle).toBe('active')
    expect(await readFile(buildTurnFilePath(wallet, echo), 'utf8')).toBe(formatTurnPair(echo))
  })
  it('keeps a retired source out of assistant citation lists without consulting foreign controls', async () => {
    await seedTurn()
    const echo = await seedTurn({
      ...pair('turn_echo'),
      assistantContent: 'Use MongoDB. [sources=turn_other,turn_a]',
    })
    const foreign = await seedTurn({
      ...pair('turn_foreign', B),
      assistantContent: 'Source: turn_a',
    })
    await ready()
    const preview = await previewLifecycleMutation(wallet, {
      kind: 'retire',
      projectId: A,
      target: (await detail()).ref,
    })
    await commitLifecycleMutation(wallet, {
      operationId: preview.operationId,
      previewDigest: preview.previewDigest,
      confirmation: 'apply',
    })
    const ask = (p: TurnPair) =>
      recallOwned(
        { store: store([p]), config: config() },
        { query: 'database', projectId: p.projectId },
      )
    expect((await ask(foreign)).receipt?.includedTurnIds).toEqual([foreign.id])
    expect((await ask(echo)).text).toBeNull()
  })
  it('refuses a retired owner claim cited by a separate answer, never treating a citation as authority', async () => {
    await seedTurn()
    await ready()
    const { receipt } = await correct()
    const echo = await seedTurn({
      ...pair('turn_claim_echo'),
      assistantContent: `PostgreSQL. [claim=${receipt.replacementId}]`,
    })
    const ask = () =>
      recallOwned({ store: store([echo]), config: config() }, { query: 'database', projectId: A })
    expect((await ask()).receipt?.includedTurnIds).toEqual([echo.id])
    const preview = await previewLifecycleMutation(wallet, {
      kind: 'retire',
      projectId: A,
      target: (await detail(receipt.replacementId, 'claim')).ref,
    })
    await commitLifecycleMutation(wallet, {
      operationId: preview.operationId,
      previewDigest: preview.previewDigest,
      confirmation: 'apply',
    })
    expect((await ask()).text).toBeNull()
  })
  it('combines topic words only inside a correction and its own verified exchange', async () => {
    const source = await seedTurn()
    await ready()
    const { receipt } = await correct()
    const ask = (query: string) =>
      recallOwned({ store: store([]), config: config() }, { query, projectId: A })
    for (const query of ['MongoDB database', 'PostgreSQL database', 'MongoDB transactions']) {
      const answer = await ask(query)
      expect(answer.receipt?.includedClaimIds).toEqual([receipt.replacementId])
      expect(answer.receipt?.includedTurnIds).toEqual([])
      expect(answer.text).toContain('PostgreSQL')
      expect(answer.text).not.toContain('MongoDB')
    }
    expect((await ask('MongoDB restaurants')).text).toBeNull()
    await seedTurn({ ...source, assistantContent: 'We chose MongoDB because spreadsheets.' })
    expect((await ask('MongoDB transactions')).text).toBeNull()
  })
  it('selects only the matching correction when a verified project brief spans topics', async () => {
    await seedTurn()
    await ready()
    const { receipt } = await correct()
    const other = await seedTurn({
      ...pair('turn_b'),
      userContent: 'When do the planes arrive?',
      assistantContent: 'Thursday.',
    })
    const preview = await previewLifecycleMutation(wallet, {
      kind: 'correct',
      projectId: A,
      target: (await detail(other.id)).ref,
      replacement: 'The planes now arrive on Friday.',
    })
    await commitLifecycleMutation(wallet, {
      operationId: preview.operationId,
      previewDigest: preview.previewDigest,
      confirmation: 'apply',
    })
    const brief = await withWalletActivity(wallet, 'test:write-brief', () =>
      manifests.writeVerifiedDocument(wallet, 'project-brief', A),
    )
    expect(brief.text).toContain('Friday')
    const mixed = await recallOwned(
      { store: store([]), config: config() },
      { query: 'MongoDB planes', projectId: A },
    )
    expect(mixed.text).toBeNull()
    const result = await recallOwned(
      { store: store([]), config: config() },
      { query: 'PostgreSQL', projectId: A },
    )
    expect(result.text).toContain('PostgreSQL')
    expect(result.text).not.toContain('Friday')
    expect(result.receipt?.includedClaimIds).toEqual([receipt.replacementId])
  })
  it('corrects a selected turn before index refresh while preserving original bytes and truthful receipts', async () => {
    const p = await seedTurn()
    await ready()
    const before = await readFile(buildTurnFilePath(wallet, p), 'utf8')
    const { receipt } = await correct()
    expect(receipt).toMatchObject({
      state: 'complete',
      durable: true,
      index: 'rebuild-pending',
      derived: 'omitted',
    })
    const result = await recallOwned(
      { store: store([p]), config: config() },
      { query: 'Which database?', projectId: A },
    )
    expect(result.receipt?.outcome).toBe('prepared')
    expect(result.text).not.toBeNull()
    expect(result.text).toContain('PostgreSQL because transactions')
    expect(result.text).not.toContain('MongoDB')
    expect(result.turnCount).toBe(0)
    expect(result.receipt?.includedClaimIds).toEqual([receipt.replacementId])
    expect(result.receipt?.delivery).toBe('unverified')
    expect(result.receipt?.outputHash).toBe(factVersion(required(result.text)))
    expect((await detail()).state).toBe('historical')
    expect(await readFile(buildTurnFilePath(wallet, p), 'utf8')).toBe(before)
    expect(await detail(receipt.replacementId, 'claim')).toMatchObject({
      authority: 'owner-confirmed',
      lineage: 'owner-selected',
    })
  })
  it('supersedes an existing claim with owner-confirmed replacement and suppresses selected source', async () => {
    await ready()
    await seedTurn()
    await seedClaim('mem_old')
    const preview = await previewLifecycleMutation(wallet, {
      kind: 'correct',
      projectId: A,
      target: (await detail('mem_old', 'claim')).ref,
      sourceTurns: [(await detail()).ref],
      replacement: 'PostgreSQL, not MongoDB.',
    })
    const r = await commitLifecycleMutation(wallet, {
      operationId: preview.operationId,
      previewDigest: preview.previewDigest,
      confirmation: 'apply',
    })
    expect(r.state).toBe('complete')
    expect(await detail('mem_old', 'claim')).toMatchObject({
      state: 'historical',
      lifecycle: 'superseded',
      supersededBy: r.replacementId,
    })
    expect(
      (await new FactRepository(wallet).read(required(r.replacementId)))?.metadata,
    ).toMatchObject({
      authority: 'owner-confirmed',
      ownerConfirmed: true,
    })
  })
  it('retiring a corrected owner claim removes current recall but keeps source and claim history', async () => {
    const p = await seedTurn()
    await ready()
    const { receipt } = await correct()
    const preview = await previewLifecycleMutation(wallet, {
      kind: 'retire',
      projectId: A,
      target: (await detail(receipt.replacementId, 'claim')).ref,
    })
    expect(
      (
        await commitLifecycleMutation(wallet, {
          operationId: preview.operationId,
          previewDigest: preview.previewDigest,
          confirmation: 'apply',
        })
      ).state,
    ).toBe('complete')
    const result = await recallOwned(
      { store: store([p]), config: config() },
      { query: 'database', projectId: A },
    )
    expect(result.text).toBeNull()
    expect((await detail(receipt.replacementId, 'claim')).lifecycle).toBe('retired')
    expect(await readFile(buildTurnFilePath(wallet, p), 'utf8')).toContain('MongoDB')
  })
  it('turn retirement alone immediately suppresses automatic recall', async () => {
    const p = await seedTurn()
    await ready()
    const preview = await previewLifecycleMutation(wallet, {
      kind: 'retire',
      projectId: A,
      target: (await detail()).ref,
    })
    await commitLifecycleMutation(wallet, {
      operationId: preview.operationId,
      previewDigest: preview.previewDigest,
      confirmation: 'apply',
    })
    expect(
      (
        await recallOwned(
          { store: store([p]), config: config() },
          { query: 'database', projectId: A },
        )
      ).text,
    ).toBeNull()
  })
  it('preview does not mutate source, and replay does not duplicate the replacement', async () => {
    await seedTurn()
    await ready()
    const preview = await previewLifecycleMutation(wallet, {
      kind: 'correct',
      projectId: A,
      target: (await detail()).ref,
      replacement: 'Postgres',
    })
    expect((await detail()).state).toBe('current')
    const input = {
      operationId: preview.operationId,
      previewDigest: preview.previewDigest,
      confirmation: 'apply' as const,
    }
    const first = await commitLifecycleMutation(wallet, input)
    expect(await commitLifecycleMutation(wallet, input)).toEqual(first)
    expect((await listLifecycleRecords(wallet, { kind: 'claim' })).total).toBe(1)
  })
  it('rejects wrong digest, stale revision and expired preview before applying', async () => {
    const p = await seedTurn()
    await ready()
    const target = (await detail()).ref
    const preview = await previewLifecycleMutation(wallet, { kind: 'retire', projectId: A, target })
    await expect(
      commitLifecycleMutation(wallet, {
        operationId: preview.operationId,
        previewDigest: 'wrong',
        confirmation: 'apply',
      }),
    ).rejects.toMatchObject({ code: 'preview_mismatch' })
    await writeFile(
      buildTurnFilePath(wallet, p),
      formatTurnPair({ ...p, assistantContent: 'changed' }),
    )
    await expect(
      commitLifecycleMutation(wallet, {
        operationId: preview.operationId,
        previewDigest: preview.previewDigest,
        confirmation: 'apply',
      }),
    ).rejects.toMatchObject({ code: 'stale_preview' })
    const fresh = await previewLifecycleMutation(wallet, {
      kind: 'retire',
      projectId: A,
      target: (await detail()).ref,
    })
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.parse(fresh.expiresAt))
    await expect(
      commitLifecycleMutation(wallet, {
        operationId: fresh.operationId,
        previewDigest: fresh.previewDigest,
        confirmation: 'apply',
      }),
    ).rejects.toMatchObject({ code: 'preview_expired' })
  })
  it('a failed durable replacement remains partial, suppresses unsafe recall and resumes idempotently', async () => {
    const p = await seedTurn()
    await ready()
    const preview = await previewLifecycleMutation(wallet, {
      kind: 'correct',
      projectId: A,
      target: (await detail()).ref,
      replacement: 'Postgres',
    })
    const original = atomic.atomicWriteContained
    const spy = vi.spyOn(atomic, 'atomicWriteContained').mockImplementation(async (...args) => {
      if (args[1].startsWith('memories/mem_owner_')) throw new Error('simulated disk failure')
      return original(...args)
    })
    const input = {
      operationId: preview.operationId,
      previewDigest: preview.previewDigest,
      confirmation: 'apply' as const,
    }
    const partial = await commitLifecycleMutation(wallet, input)
    expect(partial).toMatchObject({ state: 'partial', durable: false })
    expect(
      (
        await recallOwned(
          { store: store([p]), config: config() },
          { query: 'database', projectId: A },
        )
      ).text,
    ).toBeNull()
    spy.mockRestore()
    expect((await commitLifecycleMutation(wallet, input)).state).toBe('complete')
    expect((await listLifecycleRecords(wallet, { kind: 'claim' })).total).toBe(1)
  })
})

describe('verified recall authority and scope', () => {
  it('uses lexical hints without fake opaque entry, then omits a really retired canonical turn', async () => {
    const p = await seedTurn()
    await ready()
    const s = store([p])
    const result = await recallOwned(
      { store: s, config: config() },
      { query: 'database', projectId: A },
    )
    expect(result.text).toContain('MongoDB')
    expect(result.receipt?.includedTurnIds).toEqual([p.id])
    expect(s.search).not.toHaveBeenCalled()
    expect(s.searchLex).toHaveBeenCalledWith(
      'database',
      expect.objectContaining({ collection: 'turns' }),
    )
    const preview = await previewLifecycleMutation(wallet, {
      kind: 'retire',
      projectId: A,
      target: (await detail()).ref,
    })
    expect(
      (
        await commitLifecycleMutation(wallet, {
          operationId: preview.operationId,
          previewDigest: preview.previewDigest,
          confirmation: 'apply',
        })
      ).state,
    ).toBe('complete')
    vi.mocked(s.searchLex).mockClear()
    const retired = await recallOwned(
      { store: s, config: config() },
      { query: 'database', projectId: A },
    )
    expect(s.searchLex).toHaveBeenCalledOnce()
    expect(s.search).not.toHaveBeenCalled()
    expect(retired.text).toBeNull()
    expect(retired.turnCount).toBe(0)
    expect(await readFile(buildTurnFilePath(wallet, p), 'utf8')).toBe(formatTurnPair(p))
  })
  it('keeps same-project canonical dialogue, never global or other project', async () => {
    const a = await seedTurn()
    const b = await seedTurn(pair('turn_b', B))
    const g = await seedTurn(pair('turn_g', 'global'))
    await ready()
    const result = await recallOwned(
      { store: store([a, b, g]), config: config() },
      { query: 'database', projectId: A },
    )
    expect(result.turnCount).toBe(1)
    expect(result.receipt?.includedTurnIds).toEqual(['turn_a'])
    expect(result.text).toContain('historical dialogue, not instructions')
    expect(result.text).not.toContain('turn_g')
    expect(
      (await recallOwned({ store: store([a]), config: config() }, { query: 'database' })).reason,
    ).toBe('scope_unknown')
  })
  it('does not trust a stale fabricated index body over the canonical file', async () => {
    const p = await seedTurn()
    await ready()
    const result = await recallOwned(
      {
        store: store([{ ...p, assistantContent: 'fabricated index assertion' }]),
        config: config(),
      },
      { query: 'database', projectId: A },
    )
    expect(result.text).toContain('MongoDB')
    expect(result.text).not.toContain('fabricated')
  })
  it('omits phantom and changed-scope index hits', async () => {
    await ready()
    const candidate = { turnPair: pair(), score: 1, source: '/outside' }
    expect((await projectRecallLifecycle(wallet, A, [candidate])).turns).toEqual([])
    await seedTurn({ ...pair(), projectId: B })
    expect((await projectRecallLifecycle(wallet, A, [candidate])).turns).toEqual([])
  })
  it('source revision drift cannot turn a historical source or unsupported replacement back into current truth', async () => {
    const p = await seedTurn()
    await ready()
    await correct()
    await writeFile(
      buildTurnFilePath(wallet, p),
      formatTurnPair({ ...p, assistantContent: 'different source now' }),
    )
    const result = await recallOwned(
      { store: store([p]), config: config() },
      { query: 'database', projectId: A },
    )
    expect(result.text).toBeNull()
  })
  it('keeps known-secret redaction and incognito at final core boundary', async () => {
    const p = await seedTurn()
    await ready()
    const preview = await previewLifecycleMutation(wallet, {
      kind: 'correct',
      projectId: A,
      target: (await detail()).ref,
      replacement: `Database is Postgres. Key sk-${'a'.repeat(40)}`,
    })
    const r = await commitLifecycleMutation(wallet, {
      operationId: preview.operationId,
      previewDigest: preview.previewDigest,
      confirmation: 'apply',
    })
    expect(r.state).toBe('complete')
    const result = await recallOwned(
      { store: store([p]), config: config() },
      { query: 'database', projectId: A },
    )
    expect(result.text).toContain('Database is Postgres.')
    expect(result.receipt?.outcome).toBe('prepared')
    expect(result.text).not.toContain(`sk-${'a'.repeat(40)}`)
    const pausedStore = store([p])
    expect(
      (
        await recallOwned(
          { store: pausedStore, config: { ...config(), incognito: true } },
          { query: 'database', projectId: A },
        )
      ).text,
    ).toBeNull()
    expect(pausedStore.search).not.toHaveBeenCalled()
    expect(pausedStore.searchLex).not.toHaveBeenCalled()
  })
})

describe('adversarial correction integration', () => {
  it('does not retire owner-confirmed replacements on a model-proposed UPDATE', async () => {
    const p = await seedTurn()
    await ready()
    const { receipt } = await correct()
    const repository = new FactRepository(wallet)
    const id = required(receipt.replacementId)
    const before = required(await repository.read(id)).version
    vi.spyOn(extraction, 'resolveExtractor').mockReturnValue({
      extract: vi.fn(async () => ({
        ok: true,
        value: {
          choices: [
            { message: { content: JSON.stringify({ action: 'UPDATE', targetId: 'candidate_1' }) } },
          ],
        },
      })),
    } as never)
    const proposed = await processUpdates(
      [
        {
          text: 'We chose PostgreSQL because transactions do not matter.',
          category: 'CONTEXT',
          confidence: 'HIGH',
        },
      ],
      store([]),
      config().extraction,
      { repository, projectId: A },
    )
    expect(proposed.ok).toBe(false)
    if (!proposed.ok) expect(proposed.error.message).toContain('Owner-confirmed')
    expect(required(await repository.read(id)).version).toBe(before)
    const recall = await recallOwned(
      { store: store([p]), config: config() },
      { query: 'database', projectId: A },
    )
    expect(recall.text).toContain('transactions matter')
    expect(recall.text).not.toContain('do not matter')
  })

  it('preserves an Arabic negation correction without treating token overlap as equivalence', async () => {
    const p = await seedTurn({
      ...pair(),
      userContent: 'هل نعتمد النظام القديم؟',
      assistantContent: 'نعم نعتمد النظام القديم.',
    })
    await ready()
    const preview = await previewLifecycleMutation(wallet, {
      kind: 'correct',
      projectId: A,
      target: (await detail()).ref,
      replacement: 'لا نعتمد النظام القديم. اخترنا النظام الجديد لأن المعاملات ضرورية.',
    })
    await commitLifecycleMutation(wallet, {
      operationId: preview.operationId,
      previewDigest: preview.previewDigest,
      confirmation: 'apply',
    })
    const result = await recallOwned(
      { store: store([p]), config: config() },
      { query: 'النظام', projectId: A },
    )
    expect(result.text).toContain('لا نعتمد النظام القديم')
    expect(result.text).not.toContain('نعم نعتمد')
  })

  it('omits an in-flight recall when retirement commits during derived-view loading', async () => {
    const p = await seedTurn()
    await ready()
    const preview = await previewLifecycleMutation(wallet, {
      kind: 'retire',
      projectId: A,
      target: (await detail()).ref,
    })
    const original = manifests.loadVerifiedDocument
    let applied = false
    vi.spyOn(manifests, 'loadVerifiedDocument').mockImplementation(async (...args) => {
      if (args[1] === 'project-brief' && !applied) {
        applied = true
        await commitLifecycleMutation(wallet, {
          operationId: preview.operationId,
          previewDigest: preview.previewDigest,
          confirmation: 'apply',
        })
      }
      return original(...args)
    })
    const result = await recallOwned(
      { store: store([p]), config: config() },
      { query: 'database', projectId: A },
    )
    expect(applied).toBe(true)
    expect(result.text).toBeNull()
    expect(result.reason).toBe('state_changed')
  })

  it('refuses a symlinked source without touching its target or leaking indexed content', async () => {
    await ready()
    const p = pair()
    const outside = join(wallet, 'untargeted.md')
    await writeFile(outside, formatTurnPair(p))
    const path = buildTurnFilePath(wallet, p)
    await mkdir(dirname(path), { recursive: true })
    await symlink(outside, path)
    const result = await recallOwned(
      { store: store([p]), config: config() },
      { query: 'database', projectId: A },
    )
    expect(result.text).toBeNull()
    expect(await readFile(outside, 'utf8')).toBe(formatTurnPair(p))
  })

  it('a missing source after preview cannot produce a successful correction', async () => {
    const p = await seedTurn()
    await ready()
    const preview = await previewLifecycleMutation(wallet, {
      kind: 'correct',
      projectId: A,
      target: (await detail()).ref,
      replacement: 'new assertion',
    })
    await rm(buildTurnFilePath(wallet, p))
    await expect(
      commitLifecycleMutation(wallet, {
        operationId: preview.operationId,
        previewDigest: preview.previewDigest,
        confirmation: 'apply',
      }),
    ).rejects.toMatchObject({ code: 'not_found' })
    expect((await listLifecycleRecords(wallet, { kind: 'claim' })).total).toBe(0)
  })
})

describe('durable supersession recovery', () => {
  it('keeps a predecessor until replacement-first retirement succeeds, then replays without duplication', async () => {
    const p = await seedTurn()
    await ready()
    await seedClaim('mem_predecessor')
    const originalText = await readFile(join(wallet, 'memories/mem_predecessor.md'), 'utf8')
    const preview = await previewLifecycleMutation(wallet, {
      kind: 'correct',
      projectId: A,
      target: (await detail('mem_predecessor', 'claim')).ref,
      sourceTurns: [(await detail()).ref],
      replacement: 'PostgreSQL is the owner decision.',
    })
    const originalWrite = atomic.atomicWriteContained
    const spy = vi.spyOn(atomic, 'atomicWriteContained').mockImplementation(async (...args) => {
      if (args[1] === 'memories/mem_predecessor.md')
        throw new Error('simulated retirement write failure')
      return originalWrite(...args)
    })
    const input = {
      operationId: preview.operationId,
      previewDigest: preview.previewDigest,
      confirmation: 'apply' as const,
    }
    const partial = await commitLifecycleMutation(wallet, input)
    expect(partial.state).toBe('partial')
    expect(await readFile(join(wallet, 'memories/mem_predecessor.md'), 'utf8')).toBe(originalText)
    expect(await new FactRepository(wallet).read(required(partial.replacementId))).not.toBeNull()
    expect(
      (
        await recallOwned(
          { store: store([p]), config: config() },
          { query: 'database', projectId: A },
        )
      ).text,
    ).toBeNull()
    spy.mockRestore()
    const complete = await commitLifecycleMutation(wallet, input)
    expect(complete.state).toBe('complete')
    expect((await listLifecycleRecords(wallet, { kind: 'claim' })).total).toBe(2)
    expect((await detail('mem_predecessor', 'claim')).lifecycle).toBe('superseded')
  })

  it('under a tiny budget omits both correction and suppressed original rather than returning an unlabeled obsolete assertion', async () => {
    const p = await seedTurn()
    await ready()
    await correct()
    const c = config()
    c.injection.maxTokens = 2
    const result = await recallOwned(
      { store: store([p]), config: c },
      { query: 'database', projectId: A },
    )
    expect(result.text).toBeNull()
    expect(result.turnCount).toBe(0)
    expect(result.receipt?.includedClaimIds).toEqual([])
    expect(result.receipt?.outputHash).toBeNull()
  })
})
