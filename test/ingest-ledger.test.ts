import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as classifier from '../src/capture/classifier.ts'
import { readCapturePlan, readCommittedCapture } from '../src/capture/commit.ts'
import { recordTurn } from '../src/capture/record.ts'
import * as sanitizer from '../src/capture/sanitizer.ts'
import type { WalletConfig } from '../src/config/schema.ts'
import { reconstructSessions } from '../src/extraction/session-reconstructor.ts'
import { type IngestInput, ingestTrace } from '../src/ingest.ts'
import { indexTurnPair } from '../src/retrieval/indexer.ts'
import { withWalletWriteLock } from '../src/store/wallet-lock.ts'
import { openWalletRuntime } from '../src/store/wallet-runtime.ts'

vi.mock('../src/extraction/trigger.js', () => ({
  maybeTriggerExtraction: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../src/retrieval/indexer.js', () => ({
  indexTurnPair: vi.fn().mockResolvedValue(undefined),
}))
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('missing synthetic fixture value')
  return value
}
let wallet: string
const store = {} as QMDStore
const input: IngestInput = {
  tool: 'claude-code',
  sessionId: 'native-session',
  turnId: 'native-turn',
  projectId: 'explicit:alpha',
  timestamp: new Date('2026-01-01'),
  messages: [
    { role: 'user', content: 'We chose ordered retries so requests remain reproducible.' },
    {
      role: 'assistant',
      content: 'Ordered retries keep the behavior deterministic during outages.',
    },
    { role: 'user', content: 'Remember that bounded work must never delay the capture hook.' },
    {
      role: 'assistant',
      content: 'The immutable source is acknowledged separately from its derived index.',
    },
  ],
}
function config(): WalletConfig {
  return {
    walletDir: wallet,
    incognito: false,
    capture: { pipelineVersion: 'v2', debug: false },
    extraction: { model: 'synthetic', apiKey: '', baseUrl: 'https://invalid.example' },
  } as WalletConfig
}
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}
beforeEach(async () => {
  wallet = await mkdtemp(join(tmpdir(), 'capture-ledger-ingest-'))
  vi.mocked(indexTurnPair).mockReset().mockResolvedValue(undefined)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(wallet, { recursive: true, force: true })
})

it('publishes exact actual turn references only after the complete frozen batch', async () => {
  const result = await ingestTrace({ store, config: config() }, input)
  expect(result).toMatchObject({
    ok: true,
    durable: true,
    captureState: 'committed',
    turnPairs: 2,
    followUp: { index: 'complete', extraction: 'pending' },
  })
  const committed = await readCommittedCapture(wallet, required(result.eventId))
  if (!committed.ok || !committed.value) throw new Error('missing synthetic receipt')
  for (const ref of required(result.turnRefs)) {
    const bytes = await readFile(join(wallet, ref.path))
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(ref.sha256)
    expect(bytes.toString()).toContain('id: ' + ref.id)
    expect(bytes.toString()).toContain('captureLedger: 1')
  }
  expect(result.turnRefs).toEqual(
    committed.value.plan.outputs
      .filter((output) => output.kind === 'turn')
      .map(({ id, path, sha256 }) => ({ id, path, sha256 })),
  )
})

it('interrupted archive-to-turn publication remains pending and replay never reruns changed transforms', async () => {
  const first = await ingestTrace(
    {
      store,
      config: config(),
      capture: {
        policyRevision: 'policy-original',
        afterOutput: async (index) => {
          if (index === 0) throw new Error('synthetic interruption')
        },
      },
    },
    input,
  )
  expect(first).toMatchObject({ ok: false, durable: false, captureState: 'pending' })
  expect(first.turnRefs).toBeUndefined()
  expect(indexTurnPair).not.toHaveBeenCalled()
  const frozen = await readCapturePlan(wallet, required(first.eventId))
  if (!frozen.ok || !frozen.value) throw new Error('missing synthetic plan')
  expect(await reconstructSessions(wallet)).toEqual([])
  const classify = vi.spyOn(classifier, 'classifyConversation').mockImplementation(() => {
    throw new Error('changed classifier must not run on replay')
  })
  const sanitize = vi.spyOn(sanitizer, 'sanitizeTrace').mockImplementation(() => {
    throw new Error('changed sanitizer must not run on replay')
  })
  const authorize = vi.fn().mockResolvedValue(undefined)
  const replay = await ingestTrace(
    { store, config: config(), capture: { policyRevision: 'policy-new', authorize } },
    { ...input, timestamp: new Date('2026-10-07') },
  )
  expect(replay).toMatchObject({
    ok: true,
    durable: true,
    turnPairs: 2,
    firstTimestamp: '2026-01-01T00:00:00.000Z',
  })
  expect(classify).not.toHaveBeenCalled()
  expect(sanitize).not.toHaveBeenCalled()
  expect(authorize).toHaveBeenCalledWith(
    expect.objectContaining({
      policyRevision: frozen.ok ? frozen.value?.policyRevision : undefined,
    }),
  )
  const final = await readCommittedCapture(wallet, required(first.eventId))
  if (!final.ok || !final.value) throw new Error('missing synthetic commit')
  expect(final.value.plan).toEqual(frozen.value)
  expect(await reconstructSessions(wallet)).toHaveLength(1)
})

it('checks current capture permission before any plan/output bytes and cannot repair during incognito', async () => {
  const cfg = config()
  const deny = vi.fn().mockRejectedValue(new Error('synthetic owner denied'))
  const denied = await ingestTrace({ store, config: cfg, capture: { authorize: deny } }, input)
  expect(denied.ok).toBe(false)
  // Ownership control metadata is allowed; no source/plan bytes may be retained.
  expect(
    (await readdir(wallet)).filter((name) => ['sources', 'turns', 'conversations'].includes(name)),
  ).toEqual([])
  const pending = await ingestTrace(
    {
      store,
      config: cfg,
      capture: {
        afterOutput: async () => {
          cfg.incognito = true
        },
      },
    },
    input,
  )
  expect(pending).toMatchObject({ ok: false, durable: false, captureState: 'pending' })
  const paused = await ingestTrace({ store, config: cfg }, input)
  expect(paused).toMatchObject({ captured: false, durable: false, reason: 'incognito' })
  const commit = await readCommittedCapture(wallet, required(pending.eventId))
  expect(commit.ok && commit.value).toBeNull()
})

it('classification and sanitizer/redaction precede every retained plan/output copy', async () => {
  const token = 'sk-' + 'z'.repeat(40)
  const result = await ingestTrace(
    { store, config: config() },
    {
      ...input,
      model: token,
      messages: [
        {
          role: 'user',
          content:
            '<system-reminder>DO_NOT_RETAIN_CANARY</system-reminder>We chose local capture; token ' +
            token,
        },
        {
          role: 'assistant',
          content: 'Use bounded publication without carrying the credential into storage.',
        },
      ],
    },
  )
  expect(result.ok).toBe(true)
  const files = (await readdir(wallet, { recursive: true })).filter(
    (path) => path.endsWith('.md') || path.endsWith('.json'),
  )
  const all = (await Promise.all(files.map((path) => readFile(join(wallet, path), 'utf8')))).join(
    '\n',
  )
  expect(all).not.toContain(token)
  expect(all).not.toContain('DO_NOT_RETAIN_CANARY')
  expect(all).toContain('[REDACTED]')
  const skip = await ingestTrace(
    { store, config: config() },
    {
      ...input,
      turnId: 'skipped',
      messages: [
        { role: 'user', content: '[SUGGESTION MODE: internal autocomplete]' },
        { role: 'assistant', content: 'completion' },
      ],
    },
  )
  expect(skip.captured).toBe(false)
  expect(await readdir(join(wallet, 'sources', 'capture-plans'))).toHaveLength(1)
})

it('same identity with changed input conflicts without changing frozen evidence', async () => {
  const deps = { store, config: config() }
  const first = await ingestTrace(deps, input)
  const before = await readCapturePlan(wallet, required(first.eventId))
  const replay = await ingestTrace(deps, {
    ...input,
    messages: [
      ...input.messages,
      { role: 'user', content: 'A new input is not an identical replay.' },
    ],
  })
  expect(replay).toMatchObject({ ok: false, durable: false, reason: 'capture_identity_conflict' })
  expect(await readCapturePlan(wallet, required(first.eventId))).toEqual(before)
})

it('a busy fact/extraction owner leaves capture uncommitted without waiting or indexing', async () => {
  const entered = gate()
  const finish = gate()
  const owner = withWalletWriteLock(wallet, async () => {
    entered.resolve()
    await finish.promise
  })
  await entered.promise
  try {
    const result = await ingestTrace(
      { store, config: config(), capture: { deferIndex: true } },
      input,
    )
    expect(result).toMatchObject({
      ok: false,
      captured: false,
      durable: false,
      indexed: false,
    })
    expect(indexTurnPair).not.toHaveBeenCalled()
    const receipt = await readCommittedCapture(wallet, required(result.eventId))
    expect(receipt).toEqual({ ok: true, value: null })
  } finally {
    finish.resolve()
    await owner
  }
})

it('corrupt plans/outputs cannot become a complete capture on replay', async () => {
  const deps = { store, config: config() }
  const first = await ingestTrace(deps, input)
  await writeFile(
    join(wallet, required(required(first.turnRefs)[0]).path),
    'corrupt synthetic published bytes',
  )
  vi.mocked(indexTurnPair).mockClear()
  const replay = await ingestTrace(deps, input)
  expect(replay.ok).toBe(false)
  expect(replay.durable).toBe(false)
  expect(replay.turnRefs).toBeUndefined()
  expect(indexTurnPair).not.toHaveBeenCalled()
  expect(await reconstructSessions(wallet)).toEqual([])
})

describe('explicit record ledger', () => {
  it('never opens a bare store and accurately returns pending indexing', async () => {
    const result = await recordTurn(wallet, 'Remember bounded capture before derived indexing.')
    if (!result.ok) throw result.error
    expect(result.value).toMatchObject({
      durable: true,
      indexed: false,
      followUp: { index: 'pending', extraction: 'not-required' },
    })
    expect(await readdir(wallet)).not.toContain('wallet.sqlite')
    expect(indexTurnPair).not.toHaveBeenCalled()
    const committed = await readCommittedCapture(wallet, required(result.value.eventId))
    expect(committed.ok && committed.value?.plan.outputs).toHaveLength(1)
  })
  it('uses frozen record bytes for stable retries and rejects conflicting text', async () => {
    const opts = { eventId: 'event_' + 'a'.repeat(32) }
    const first = await recordTurn(wallet, 'An exact explicit user record.', opts)
    if (!first.ok) throw first.error
    const replay = await recordTurn(wallet, 'An exact explicit user record.', opts)
    if (!replay.ok) throw replay.error
    expect(replay.value).toEqual({ ...first.value, duplicate: true })
    const conflict = await recordTurn(
      wallet,
      'Different content under the same explicit event.',
      opts,
    )
    expect(conflict.ok).toBe(false)
    expect(await readdir(join(wallet, 'turns', 'events'))).toHaveLength(1)
  })
})

it('snapshots accepted SDK input before asynchronous publication begins', async () => {
  const mutable = { ...input, messages: input.messages.map((message) => ({ ...message })) }
  const capture = ingestTrace({ store, config: config() }, mutable)
  const original = mutable.messages[0]
  if (!original) throw new Error('missing synthetic message')
  original.content = 'UNACCEPTED_MUTATION_CANARY'
  mutable.model = 'changed-model'
  const result = await capture
  expect(result.ok).toBe(true)
  const plan = await readCapturePlan(wallet, required(result.eventId))
  if (!plan.ok || !plan.value) throw new Error('missing synthetic plan')
  expect(plan.value.outputs.map((output) => output.content).join('\n')).not.toContain(
    'UNACCEPTED_MUTATION_CANARY',
  )
  const replay = await ingestTrace({ store, config: config() }, input)
  expect(replay).toMatchObject({ ok: true, duplicate: true })
})

it('bare SDK entry points cannot bypass another active wallet runtime', async () => {
  const owner = await openWalletRuntime(wallet, { mode: 'daemon' })
  try {
    const ingest = await ingestTrace({ store, config: config() }, input)
    expect(ingest).toMatchObject({ ok: false, durable: false, reason: 'capture_not_admitted' })
    const record = await recordTurn(wallet, 'This must not bypass the active wallet owner.')
    expect(record.ok).toBe(false)
    expect(
      (await readdir(wallet)).filter((name) =>
        ['sources', 'turns', 'conversations'].includes(name),
      ),
    ).toEqual([])
  } finally {
    await owner.close()
  }
})

it.each([
  'ingest',
  'record',
] as const)('registers the complete SDK %s publication until underlying work settles', async (kind) => {
  const owner = await openWalletRuntime(wallet, { mode: 'daemon' })
  const entered = gate()
  const finish = gate()
  const capture = {
    deferIndex: true,
    afterOutput: async (index: number) => {
      if (index === 0) {
        entered.resolve()
        await finish.promise
      }
    },
  }
  const work = owner.run('test:sdk-capture', async () =>
    kind === 'ingest'
      ? (await ingestTrace({ store, config: config(), capture }, input)).durable
      : (
          await recordTurn(wallet, 'An explicit record held before its completion marker.', {
            capture,
          })
        ).ok,
  )
  let drain: Promise<void> | undefined
  try {
    await entered.promise
    expect(owner.status().pending).toContain('capture:' + kind)
    owner.beginDrain()
    let drained = false
    drain = owner.close().then(() => {
      drained = true
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(drained).toBe(false)
    finish.resolve()
    expect(await work).toBe(true)
    await drain
    expect(owner.status().phase).toBe('closed')
  } finally {
    finish.resolve()
    await work
    await (drain ?? owner.close())
  }
})
