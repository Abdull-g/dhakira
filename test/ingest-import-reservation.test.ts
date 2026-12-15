import type { QMDStore } from '@tobilu/qmd'
import { createStore as qmdCreateStore } from '@tobilu/qmd'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { readCommittedCapture } from '../src/capture/commit.js'
import { getDefaults } from '../src/config/defaults.js'
import { ingestTrace } from '../src/ingest.js'
import { indexTurnPair } from '../src/retrieval/indexer.js'
import {
  commitOwnerPrivacy,
  previewOwnerPrivacy,
  readOwnerPrivacy,
} from '../src/store/owner-privacy.js'
import {
  inspectWalletRuntime,
  openWalletRuntime,
  type WalletRuntime,
} from '../src/store/wallet-runtime.js'

vi.mock('@tobilu/qmd', () => ({
  createStore: vi.fn(() => {
    throw Error('QMD forbidden in file-owner fixture')
  }),
}))
vi.mock('../src/retrieval/indexer.js', () => ({
  indexTurnPair: vi.fn(async () => {
    throw Error('inert backend denies indexing')
  }),
}))
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})

import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { stringify } from 'yaml'
import { createCapturePlan, markerFor } from '../src/capture/canonical-capture-codecs.js'
import { operationIdentity, type SessionJournal } from '../src/extraction/journal.js'
import { factVersion } from '../src/store/canonical-record-codecs.js'
import { encodeCanonicalSnapshotV2 } from '../src/store/wallet-snapshot.js'
import { projectCanonicalSnapshotV2 } from '../src/store/wallet-snapshot-projection.js'
import { planFreshSnapshotRestoreV2 } from '../src/store/wallet-snapshot-restore-plan.js'
import { type CanonicalSourceSetV2, SOURCE_ROLES } from '../src/store/wallet-snapshot-types.js'

const AT = '2026-10-30T06:45:00.000Z',
  P = 'explicit:orders',
  E = 'event_' + 'a'.repeat(32),
  T = 'turn_' + 'b'.repeat(32),
  A = 'conv_' + 'c'.repeat(32)
const b = (s: string) => new Uint8Array(Buffer.from(s)),
  h = factVersion
const md = (fm: object, body: string) =>
  '---\n' + stringify(fm, { lineWidth: 0 }) + '---\n\n' + body + '\n'
async function wallet(): Promise<string> {
  return fs.mkdtemp(
    join(process.env.CAPTURE_IMPORT_TEST_ROOT ?? (await fs.realpath(tmpdir())), 'reader-'),
  )
}
async function put(root: string, path: string, bytes: string | Uint8Array): Promise<void> {
  await fs.mkdir(dirname(join(root, path)), { recursive: true })
  await fs.writeFile(join(root, path), bytes)
}
function recipe(privateBackup = false) {
  const id = 's_' + '1'.repeat(32),
    common = { tool: 'codex', timestamp: AT, projectId: P, captureLedger: 1, eventId: E }
  const turn = md(
      { id: T, sessionId: 'sess_fixture', turnIndex: 0, ...common },
      '## User\nKeep SQLite?\n\n## Assistant\nYes, this is the decision.',
    ),
    archive = md({ id: A, ...common }, 'Retained original archive.')
  const plan = createCapturePlan({
    eventId: E,
    requestDigest: h('request'),
    tool: 'codex',
    projectId: P,
    timestamp: AT,
    policyRevision: null,
    intent: { index: true, extract: true },
    outputs: [
      { kind: 'turn', id: T, path: 'turns/events/' + T + '.md', content: turn },
      { kind: 'archive', id: A, path: 'conversations/events/' + A + '.md', content: archive },
    ],
  })
  const planText = JSON.stringify(plan) + '\n',
    marker = JSON.stringify(markerFor({ plan, hash: h(planText) })) + '\n'
  const input: CanonicalSourceSetV2 = {
    snapshot: { id, at: AT, sourceWalletId: null, originKey: 'snapshot:' + id },
    mode: privateBackup
      ? {
          kind: 'private-backup',
          rawArchive: 'include',
          acknowledgment: 'sensitive-unencrypted',
          rawAcknowledgment: 'include-retained-raw',
        }
      : { kind: 'portable', rawArchive: 'omit' },
    config: { incognito: false },
    artifacts: Object.fromEntries(
      SOURCE_ROLES.map((r) => [r, []]),
    ) as unknown as CanonicalSourceSetV2['artifacts'],
    omittedArtifacts: [],
    suppression: null,
  }
  input.artifacts['capture-plan'].push({
    originalPath: 'sources/capture-plans/' + E + '.json',
    bytes: b(planText),
  })
  input.artifacts['capture-marker'].push({
    originalPath: 'sources/captures/' + E + '.json',
    bytes: b(marker),
  })
  for (const o of plan.outputs)
    input.artifacts[o.kind].push({ originalPath: o.path, bytes: b(o.content) })
  const proposal = {
    text: 'Retain the decision.',
    category: 'CONTEXT' as const,
    confidence: 'HIGH' as const,
    salience: { score: 0.5, tier: 'standard' as const, reason: 'fixture' },
  }
  const j: SessionJournal = {
    version: 1,
    id: 'unchanged_batch',
    sourceDigest: h('source'),
    memberIds: [A],
    projectId: P,
    timestamp: AT,
    facts: [proposal],
    summaryUpdate: '',
    actions: [],
    completedAt: AT,
  }
  const op = operationIdentity(j, 0),
    factId = 'mem_' + op.slice(0, 32),
    content = md(
      {
        id: factId,
        projectId: P,
        category: 'CONTEXT',
        confidence: 'HIGH',
        salienceScore: 0.5,
        salienceTier: 'standard',
        source: j.id,
        operationId: op,
        createdAt: AT,
        validFrom: AT,
        invalidatedAt: null,
        expiresAt: null,
      },
      proposal.text,
    )
  j.actions = [
    {
      operationId: op,
      decision: {
        action: 'ADD',
        fact: { text: proposal.text, category: 'CONTEXT', confidence: 'HIGH' },
      },
      replacement: { id: factId, content },
      applied: true,
    },
  ]
  input.artifacts.fact.push({ originalPath: 'memories/' + factId + '.md', bytes: b(content) })
  input.artifacts['extraction-journal'].push({
    originalPath: '.extraction-journal/' + h(j.id) + '.json',
    bytes: b(JSON.stringify(j)),
  })
  const projected = projectCanonicalSnapshotV2(input)
  if (projected.status !== 'ready') throw Error('fixture ' + projected.code)
  const restored = planFreshSnapshotRestoreV2(
    encodeCanonicalSnapshotV2(projected.snapshot),
    projected.payloads,
    {
      targetDataWalletId: 'w_' + '4'.repeat(32),
      targetPrivacyGeneration: '5'.repeat(32),
      restoredAt: AT,
      currentSuppression: null,
      acceptHistoricalSnapshot: false,
    },
  )
  if (restored.status !== 'planned-paused') throw Error('restore ' + restored.code)
  return {
    input,
    restored,
    turn,
    archive,
    planText,
    marker,
    factId,
    turnPath: 'turns/events/' + T + '.md',
    archivePath: 'conversations/events/' + A + '.md',
  }
}

const io = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
const handles: Awaited<ReturnType<typeof fs.open>>[] = []
const owners: Array<{ owner: WalletRuntime; root: string }> = []
async function install(root: string) {
  for (const f of recipe().restored.files)
    if (f.path.startsWith('.portability/')) await put(root, f.path, f.bytes)
}
const input = (key?: string) => ({
  tool: 'codex',
  projectId: 'orders',
  sessionId: 'native-session',
  ...(key ? { eventId: key } : {}),
  messages: [
    {
      role: 'user' as const,
      content:
        'We chose PostgreSQL for order storage because transaction constraints must be preserved during concurrent updates. Keep the reasoning for this architecture decision.',
    },
    {
      role: 'assistant' as const,
      content:
        'PostgreSQL guarantees transactional consistency and supports the required constraints. This choice preserves correctness while orders are updated concurrently.',
    },
    {
      role: 'user' as const,
      content:
        'Use a single database transaction for each order update, so partial failure cannot leave an inconsistent state. This is an important permanent implementation convention.',
    },
    {
      role: 'assistant' as const,
      content:
        'Each update will use one transaction, and failed operations will roll back without changing the externally visible order state. Preserve this convention across all clients.',
    },
  ],
})
beforeEach(() => {
  handles.length = 0
  vi.mocked(fs.open).mockImplementation(async (...args) => {
    const handle = await io.open(...args)
    handles.push(handle)
    return handle
  })
  vi.mocked(indexTurnPair).mockImplementation(async () => {
    throw Error('inert backend denies indexing')
  })
  vi.mocked(indexTurnPair).mockClear()
})
afterEach(async () => {
  for (const { owner, root } of owners.splice(0)) {
    await owner.close()
    expect((await inspectWalletRuntime(root)).status).toBe('unlocked')
  }
  expect(handles.every((h) => h.fd === -1)).toBe(true)
  expect(qmdCreateStore).not.toHaveBeenCalled()
  vi.restoreAllMocks()
})
it('06 actual ingest denies held duplicate acknowledgment and late index continuation without fabricated permission', async () => {
  for (const schedule of ['preexisting', 'late-read', 'late-index', 'healthy-unkeyed']) {
    const root = await wallet(),
      owner = await openWalletRuntime(root)
    owners.push({ owner, root })
    const notify = vi.fn(),
      store = {} as QMDStore,
      config = { ...getDefaults(), walletDir: root, incognito: false }
    const deps = { store, config, capture: { deferIndex: true, onCommitted: notify } }
    await owner.run('test:ingest', async () => {
      if (schedule === 'healthy-unkeyed') {
        const r = await ingestTrace(deps, input())
        expect(r).toMatchObject({ ok: true, durable: true, duplicate: false })
        expect(r.eventId).toMatch(/^event_[a-f0-9]{64}$/)
        expect(r.turnPairs).toBe(2)
        expect(notify).toHaveBeenCalledTimes(1)
        const empty = await ingestTrace(deps, { ...input(), messages: [] })
        expect(empty).toMatchObject({ ok: true, captured: false, reason: 'empty_messages' })
        expect(
          await ingestTrace({ ...deps, config: { ...config, incognito: true } }, input()),
        ).toMatchObject({ ok: true, captured: false, reason: 'incognito' })
        return
      }
      if (schedule === 'late-index') {
        let fired = 0
        vi.mocked(indexTurnPair).mockImplementation(async () => {
          fired++
          await install(root)
          throw Error('inert backend denies indexing')
        })
        const r = await ingestTrace(
          { ...deps, capture: { deferIndex: false, onCommitted: notify } },
          input('late-index'),
        )
        expect(r).toMatchObject({ ok: false, captured: false, durable: false })
        expect(fired).toBe(1)
        expect(notify).not.toHaveBeenCalled()
        return
      }
      const request = input('stable-duplicate'),
        first = await ingestTrace(deps, request)
      expect(first).toMatchObject({ ok: true, durable: true, duplicate: false })
      if (!first.eventId) throw Error('missing native fixture')
      const receipt = await readCommittedCapture(root, first.eventId)
      if (!receipt.ok || !receipt.value) throw Error('missing native receipt')
      const snap = await readOwnerPrivacy(owner)
      if (!snap.revision) throw Error('missing privacy revision')
      const preview = await previewOwnerPrivacy(owner, {
        expectedRevision: snap.revision,
        change: { kind: 'exclude-project', projectId: 'explicit:other' },
      })
      await commitOwnerPrivacy(owner, {
        operationId: preview.operationId,
        previewDigest: preview.previewDigest,
        expectedRevision: preview.expectedRevision,
        confirmation: 'apply',
      })
      const healthy = await ingestTrace(deps, request)
      expect(healthy).toMatchObject({
        ok: true,
        durable: true,
        duplicate: true,
        reason: 'privacy_followup_held',
      })
      notify.mockClear()
      vi.mocked(indexTurnPair).mockClear()
      let fired = 0
      if (schedule === 'preexisting') await install(root)
      else {
        const last = receipt.value.plan.outputs[receipt.value.plan.outputs.length - 1].path
        vi.mocked(fs.open).mockImplementation(async (...args) => {
          const handle = await io.open(...args)
          handles.push(handle)
          if (String(args[0]) === join(root, last) && fired === 0) {
            const close = handle.close.bind(handle)
            handle.close = async () => {
              await close()
              if (fired === 0) {
                fired++
                await install(root)
              }
            }
          }
          return handle
        })
      }
      const r = await ingestTrace(deps, request)
      expect(r).toMatchObject({ ok: false, captured: false, durable: false })
      if (schedule === 'late-read') expect(fired).toBe(1)
      expect(indexTurnPair).not.toHaveBeenCalled()
      expect(notify).not.toHaveBeenCalled()
    })
  }
})
