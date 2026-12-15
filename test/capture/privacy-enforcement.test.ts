import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type CapturePlan,
  commitCapturePlan,
  prepareCapturePlan,
  readCapturePlan,
  readCommittedCapture,
} from '../../src/capture/commit.js'
import {
  admitCapturePrivacy,
  captureScope,
  observeCapturePrivacy,
} from '../../src/capture/privacy.js'
import { recordContentDigest, recordTurn } from '../../src/capture/record.js'
import { formatTurnPair, type TurnPair, writeTurnPairWithContent } from '../../src/capture/turns.js'
import { writeConversationWithContent } from '../../src/capture/writer.js'
import { getDefaults } from '../../src/config/defaults.js'
import { loadConfig } from '../../src/config/loader.js'
import { type IngestInput, ingestTrace } from '../../src/ingest.js'
import { indexTurnPair, reconcileTurnFiles } from '../../src/retrieval/indexer.js'
import { createWalletStore, getStoreRuntime } from '../../src/retrieval/store.js'
import * as git from '../../src/store/git-identity.js'
import {
  commitOwnerPrivacy,
  previewOwnerPrivacy,
  readOwnerPrivacy,
} from '../../src/store/owner-privacy.js'
import type {
  PrivacyChange,
  RecordWhilePausedAcknowledgment,
} from '../../src/store/owner-privacy-types.js'
import { withWalletWriteLock } from '../../src/store/wallet-lock.js'
import { inspectWalletRuntime, type WalletRuntime } from '../../src/store/wallet-runtime.js'

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})
const nativeFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
const handles: Awaited<ReturnType<typeof fs.open>>[] = []
let wallet: string, store: QMDStore, owner: WalletRuntime
const finished: Array<() => void> = []
let sequence = 0
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  finished.push(resolve)
  return { promise, resolve }
}
function input(extra: Partial<IngestInput> = {}): IngestInput {
  return {
    tool: 'claude-code',
    projectId: 'alpha',
    sessionId: 'native-session',
    eventId: 'source-' + ++sequence,
    messages: [
      {
        role: 'user',
        content:
          'We chose PostgreSQL for this service because JSONB and partial indexes fit our query requirements.',
      },
      {
        role: 'assistant',
        content:
          'The PostgreSQL decision is recorded; use JSONB for flexible attributes and partial indexes for active rows.',
      },
    ],
    ...extra,
  }
}
function capture(data = input(), options = {}) {
  return ingestTrace(
    { store, config: { ...getDefaults(), walletDir: wallet }, capture: options },
    data,
  )
}
async function change(change: PrivacyChange) {
  return owner.run('test:privacy', async () => {
    const snapshot = await readOwnerPrivacy(owner)
    const preview = await previewOwnerPrivacy(owner, {
      expectedRevision: snapshot.revision!,
      change,
    })
    return commitOwnerPrivacy(owner, {
      operationId: preview.operationId,
      previewDigest: preview.previewDigest,
      expectedRevision: preview.expectedRevision,
      confirmation: 'apply',
    })
  })
}
async function enroll() {
  await change({ kind: 'exclude-project', projectId: 'explicit:other' })
}
async function paused() {
  return change({ kind: 'set-paused', enabled: true })
}
async function resumed() {
  await change({ kind: 'set-paused', enabled: false })
}
async function revision() {
  return owner.run('test:read', async () => (await readOwnerPrivacy(owner)).revision!)
}
async function files(root = wallet): Promise<string[]> {
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => [])
  const result: string[] = []
  for (const entry of entries) {
    if (entry.isDirectory()) result.push(...(await files(join(root, entry.name))))
    else result.push(relative(wallet, join(root, entry.name)))
  }
  return result
}
async function noContent() {
  expect(
    (await files()).filter((p) =>
      ['sources/', 'conversations/', 'turns/'].some((prefix) => p.startsWith(prefix)),
    ),
  ).toEqual([])
  await owner.run('test:index', async () =>
    expect(store.internal.getActiveDocumentPaths('turns')).toEqual([]),
  )
}
async function plan(eventId: string): Promise<CapturePlan> {
  const saved = await readCapturePlan(wallet, eventId)
  if (!saved.ok || !saved.value) throw new Error('missing fixture plan')
  return saved.value
}
beforeEach(async () => {
  handles.length = 0
  vi.mocked(fs.open).mockImplementation(async (...args) => {
    const handle = await nativeFs.open(...args)
    handles.push(handle)
    return handle
  })
  wallet = await fs.mkdtemp(join(tmpdir(), 'capture-privacy-b1-'))
  const created = await createWalletStore(wallet, { modelsResident: false })
  if (!created.ok) throw created.error
  store = created.value
  owner = getStoreRuntime(store)!
})
afterEach(async () => {
  for (const resolve of finished.splice(0)) resolve()
  vi.restoreAllMocks()
  // Real store/native closure AND owner-release observation precede owned cleanup.
  await store.close()
  expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
  expect(handles.every((handle) => handle.fd === -1)).toBe(true)
  await fs.rm(wallet, { recursive: true, force: true })
})
describe('B1 actual capture and record privacy', () => {
  it('fresh legacy ingest stamps actual revision and immediately registers lexical content without enrollment', async () => {
    const current = await revision()
    const result = await capture()
    expect(result).toMatchObject({ ok: true, durable: true, indexed: true, turnPairs: 1 })
    expect((await plan(result.eventId!)).policyRevision).toBe(current)
    await expect(fs.readFile(join(wallet, 'config.yaml'))).rejects.toMatchObject({ code: 'ENOENT' })
    await owner.run('test:lexical', async () => {
      expect(store.internal.getActiveDocumentPaths('turns')).toHaveLength(1)
      expect(await store.searchLex('PostgreSQL', { collection: 'turns' })).toHaveLength(1)
    })
  })
  it('raw durable pause denies before cwd/git despite false config and permissive callback', async () => {
    await paused()
    const spy = vi.spyOn(git, 'readGitIdentity')
    const authorize = vi.fn(async () => {})
    const result = await capture(input({ projectId: undefined, cwd: '/synthetic/never-read' }), {
      authorize,
    })
    expect(result.captured).toBe(false)
    expect(spy).not.toHaveBeenCalled()
    expect(authorize).not.toHaveBeenCalled()
    await noContent()
  })
  it.each([
    ['exact project', { kind: 'exclude-project', projectId: 'explicit:alpha' }, {}, false],
    ['other project', { kind: 'exclude-project', projectId: 'explicit:other' }, {}, true],
    [
      'unknown project',
      { kind: 'exclude-project', projectId: 'explicit:other' },
      { projectId: undefined },
      false,
    ],
    [
      'fingerprint scope',
      { kind: 'exclude-project', projectId: 'explicit:other' },
      { projectId: 'fp:abcdef123456' },
      false,
    ],
    [
      'exact session',
      {
        kind: 'exclude-session',
        projectId: 'explicit:alpha',
        tool: 'claude-code',
        sessionId: 'native-session',
      },
      {},
      false,
    ],
    [
      'unknown native session',
      {
        kind: 'exclude-session',
        projectId: 'explicit:alpha',
        tool: 'claude-code',
        sessionId: 'native-session',
      },
      { sessionId: undefined },
      false,
    ],
    [
      'other native session',
      {
        kind: 'exclude-session',
        projectId: 'explicit:alpha',
        tool: 'claude-code',
        sessionId: 'native-session',
      },
      { sessionId: 'native-other' },
      true,
    ],
    [
      'other tool',
      {
        kind: 'exclude-session',
        projectId: 'explicit:alpha',
        tool: 'codex',
        sessionId: 'native-session',
      },
      { sessionId: undefined },
      true,
    ],
    [
      'other tuple project',
      {
        kind: 'exclude-session',
        projectId: 'explicit:other',
        tool: 'claude-code',
        sessionId: 'native-session',
      },
      { sessionId: undefined },
      true,
    ],
  ] as Array<
    [string, PrivacyChange, Partial<IngestInput>, boolean]
  >)('%s', async (_name, rule, extra, allowed) => {
    await change(rule)
    const result = await capture(input(extra))
    expect(result.captured).toBe(allowed)
    if (!allowed) await noContent()
    else expect(result.indexed).toBe(true)
  })
  it('fabricated context flags cannot bypass actual core capability admission', async () => {
    await enroll()
    const result = await capture(input(), {
      privacy: { revision: await revision(), enrolled: false },
    })
    expect(result.captured).toBe(false)
    await noContent()
  })
  it('holding old follow-up never removes an already registered historical source', async () => {
    const old = await capture()
    expect(old.indexed).toBe(true)
    await enroll()
    await expect(reconcileTurnFiles(store, wallet)).rejects.toMatchObject({
      stats: { indexed: 0, failed: 1, removed: 0 },
    })
    await owner.run('test:retained-index', async () =>
      expect(store.internal.getActiveDocumentPaths('turns')).toHaveLength(1),
    )
    expect(await readCommittedCapture(wallet, old.eventId!)).toMatchObject({
      ok: true,
      value: { durable: true },
    })
  })
  it('enrolled reconciliation holds missing historical index rows rather than using an unknown-scope cleanup grant', async () => {
    const old = await capture()
    const oldPlan = await plan(old.eventId!)
    const oldTurn = oldPlan.outputs.find((output) => output.kind === 'turn')!
    await enroll()
    await fs.unlink(join(wallet, oldTurn.path))
    const fresh = await capture()
    expect(fresh.indexed).toBe(true)
    await expect(reconcileTurnFiles(store, wallet)).rejects.toMatchObject({
      stats: { removed: 0, failed: 1 },
    })
    await owner.run('test:held-index-metadata', async () =>
      expect(store.internal.getActiveDocumentPaths('turns')).toHaveLength(2),
    )
    expect((await readCommittedCapture(wallet, old.eventId!)).ok).toBe(false)
    expect(await readCommittedCapture(wallet, fresh.eventId!)).toMatchObject({
      ok: true,
      value: { durable: true },
    })
  })
  it('current caller policyRevision cannot override the actual core stamp', async () => {
    await enroll()
    const result = await capture(input(), { policyRevision: 'forged-policy' })
    expect(result.captured).toBe(true)
    expect((await plan(result.eventId!)).policyRevision).toBe(await revision())
  })
  it('observes before cwd/git and rejects ABA instead of stamping the later revision', async () => {
    await enroll()
    const entered = gate(),
      release = gate()
    vi.spyOn(git, 'readGitIdentity').mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      return {}
    })
    const pending = capture(input({ projectId: undefined, cwd: wallet }))
    await entered.promise
    await paused()
    await resumed()
    release.resolve()
    expect((await pending).captured).toBe(false)
    await noContent()
  })
  it('pause/resume while first authorization waits leaves zero content', async () => {
    await enroll()
    let calls = 0
    const result = await capture(input(), {
      authorize: async () => {
        if (++calls === 1) {
          await paused()
          await resumed()
        }
      },
    })
    expect(result.captured).toBe(false)
    await noContent()
  })
  it('afterOutput fault leaves pending plan; enrollment holds exact bytes without restamp/replay', async () => {
    const request = input()
    const first = await capture(request, {
      afterOutput: async () => {
        throw new Error('owned cut')
      },
    })
    expect(first).toMatchObject({ captured: false, captureState: 'pending' })
    const before = await fs.readFile(
      join(wallet, 'sources/capture-plans', first.eventId! + '.json'),
      'utf8',
    )
    const retained = await files()
    await enroll()
    const retried = await capture(request)
    expect(retried.captured).toBe(false)
    const oldPlan = await plan(first.eventId!)
    await owner.run('test:direct-old-plan', async () => {
      expect((await commitCapturePlan(wallet, oldPlan, { authorize: async () => {} })).ok).toBe(
        false,
      )
      expect(
        (
          await prepareCapturePlan(
            wallet,
            { ...oldPlan, policyRevision: await revision() },
            { authorize: async () => {} },
          )
        ).ok,
      ).toBe(false)
    })
    expect(
      await fs.readFile(join(wallet, 'sources/capture-plans', first.eventId! + '.json'), 'utf8'),
    ).toBe(before)
    expect((await files()).filter((p) => p !== 'config.yaml')).toEqual(retained)
  })
  it.each([
    0, 1,
  ])('pause at afterOutput %i retains admitted partial bytes without completion/index/hint', async (cut) => {
    await enroll()
    const notify = vi.fn()
    const result = await capture(input(), {
      onCommitted: notify,
      afterOutput: async (index: number) => {
        if (index === cut) expect((await paused()).state).toBe('complete')
      },
    })
    expect(result.captured).toBe(false)
    expect(notify).not.toHaveBeenCalled()
    expect(await readCommittedCapture(wallet, result.eventId!)).toMatchObject({
      ok: true,
      value: null,
    })
    await owner.run('test:index', async () =>
      expect(store.internal.getActiveDocumentPaths('turns')).toEqual([]),
    )
  })
  it('completed duplicate is inspectable after enrollment but never scheduled or indexed', async () => {
    const request = input()
    const first = await capture(request, { deferIndex: true })
    await enroll()
    const onCommitted = vi.fn()
    const duplicate = await capture(request, { onCommitted })
    expect(duplicate).toMatchObject({
      durable: true,
      duplicate: true,
      indexed: false,
      reason: 'privacy_followup_held',
    })
    expect(duplicate.eventId).toBe(first.eventId)
    expect(onCommitted).not.toHaveBeenCalled()
    await owner.run('test:index', async () =>
      expect(store.internal.getActiveDocumentPaths('turns')).toEqual([]),
    )
  })
  it('direct ledger resume and direct indexing cannot re-admit an old stamp after ABA', async () => {
    await enroll()
    const result = await capture(input(), { deferIndex: true })
    const saved = await plan(result.eventId!)
    await paused()
    await resumed()
    const turn = saved.outputs.find((output) => output.kind === 'turn')!
    await expect(
      indexTurnPair(store, join(wallet, turn.path), turn.content, wallet),
    ).rejects.toThrow('privacy_revision_held')
    // Completed duplicate inspection is allowed, but does not invoke a publication.
    const duplicate = await owner.run('test:duplicate', () =>
      commitCapturePlan(wallet, saved, { authorize: async () => {} }),
    )
    expect(duplicate).toMatchObject({ ok: true, value: { duplicate: true } })
    await expect(reconcileTurnFiles(store, wallet)).rejects.toMatchObject({
      code: 'TURN_RECONCILIATION_INCOMPLETE',
    })
    await owner.run('test:index', async () =>
      expect(store.internal.getActiveDocumentPaths('turns')).toEqual([]),
    )
  })
  it('fresh current generation lexical recovery succeeds while old work stays held and retained', async () => {
    const old = await capture(input(), { deferIndex: true })
    await enroll()
    const fresh = await capture(input(), { deferIndex: true })
    await expect(reconcileTurnFiles(store, wallet)).rejects.toMatchObject({
      stats: { indexed: 1, failed: 1, removed: 0 },
    })
    expect(await readCommittedCapture(wallet, old.eventId!)).toMatchObject({
      ok: true,
      value: { durable: true },
    })
    expect(await readCommittedCapture(wallet, fresh.eventId!)).toMatchObject({
      ok: true,
      value: { durable: true },
    })
  })
  it('paused explicit record defaults deny and exact acknowledgment grants only record plus lexical registration', async () => {
    await paused()
    const eventId = 'event_' + 'a'.repeat(32),
      content = 'Remember this one local source, not automatic enrichment.'
    expect((await recordTurn(wallet, content, { store, eventId })).ok).toBe(false)
    await noContent()
    const acknowledgment: RecordWhilePausedAcknowledgment = {
      kind: 'record-while-paused',
      eventId,
      privacyRevision: await revision(),
      normalizedContentDigest: recordContentDigest(content),
    }
    const onCommitted = vi.fn()
    const result = await recordTurn(wallet, content, {
      store,
      eventId,
      incognito: true,
      privacyAcknowledgment: acknowledgment,
      capture: { onCommitted },
    })
    expect(result).toMatchObject({
      ok: true,
      value: { durable: true, indexed: true, followUp: { extraction: 'not-required' } },
    })
    expect(onCommitted).not.toHaveBeenCalled()
    const retry = await recordTurn(wallet, content, {
      store,
      eventId,
      privacyAcknowledgment: acknowledgment,
    })
    expect(retry).toMatchObject({ ok: true, value: { duplicate: true, indexed: false } })
    await expect(reconcileTurnFiles(store, wallet)).rejects.toThrow('paused')
  })
  it.each([
    'digest',
    'event',
    'revision',
  ])('record acknowledgment rejects changed %s with zero content', async (field) => {
    await paused()
    const eventId = 'event_' + 'b'.repeat(32),
      content = 'This source is deliberately bound to one exact request.'
    const acknowledgment: RecordWhilePausedAcknowledgment = {
      kind: 'record-while-paused',
      eventId,
      privacyRevision: await revision(),
      normalizedContentDigest: recordContentDigest(content),
    }
    if (field === 'digest')
      acknowledgment.normalizedContentDigest = createHash('sha256').update('other').digest('hex')
    if (field === 'event') acknowledgment.eventId = 'event_' + 'c'.repeat(32)
    if (field === 'revision') {
      await resumed()
      await paused()
    }
    expect(
      (await recordTurn(wallet, content, { store, eventId, privacyAcknowledgment: acknowledgment }))
        .ok,
    ).toBe(false)
    await noContent()
  })
  it('an exact record-index capability permits only lexical registration, never pending record publication', async () => {
    await paused()
    const content = 'This acknowledged record stays local while automatic memory is paused.'
    const eventId = 'event_' + 'f'.repeat(32)
    const record = { eventId, normalizedContentDigest: recordContentDigest(content) }
    const acknowledgment: RecordWhilePausedAcknowledgment = {
      ...record,
      kind: 'record-while-paused',
      privacyRevision: await revision(),
    }
    const saved = await recordTurn(wallet, content, {
      store,
      eventId,
      privacyAcknowledgment: acknowledgment,
      capture: { deferIndex: true },
    })
    expect(saved).toMatchObject({ ok: true, value: { indexed: false } })
    const frozen = await plan(eventId)
    await owner.run('test:record-index-only', async () => {
      const privacy = await admitCapturePrivacy(wallet, captureScope(frozen), {
        purpose: 'record-index',
        record,
        acknowledgment,
      })
      const output = frozen.outputs[0]
      await indexTurnPair(store, join(wallet, output.path), output.content, wallet, { privacy })
      expect(store.internal.getActiveDocumentPaths('turns')).toHaveLength(1)
    })
    const pendingEvent = 'event_' + 'e'.repeat(32)
    const pendingRecord = { ...record, eventId: pendingEvent }
    const pendingAck = { ...acknowledgment, eventId: pendingEvent }
    expect(
      (
        await recordTurn(wallet, content, {
          store,
          eventId: pendingEvent,
          privacyAcknowledgment: pendingAck,
          capture: {
            afterOutput: async () => {
              throw new Error('owned output cut')
            },
          },
        })
      ).ok,
    ).toBe(false)
    const pendingPlan = await plan(pendingEvent)
    await owner.run('test:not-a-record-write-permit', async () => {
      const privacy = await admitCapturePrivacy(wallet, captureScope(pendingPlan), {
        purpose: 'record-index',
        record: pendingRecord,
        acknowledgment: pendingAck,
      })
      expect(
        (await commitCapturePlan(wallet, pendingPlan, { privacy, authorize: async () => {} })).ok,
      ).toBe(false)
    })
    expect(await readCommittedCapture(wallet, pendingEvent)).toEqual({ ok: true, value: null })
  })
  it('unmanaged conversation and turn exports work only before enrollment', async () => {
    const pair: TurnPair = {
      id: 'turn_' + 'd'.repeat(32),
      userContent: 'Owner chooses the local-first design.',
      assistantContent: 'Understood.',
      timestamp: new Date().toISOString(),
      tool: 'claude-code',
      sessionId: 'synthetic-not-native',
      turnIndex: 0,
      contextFingerprint: 'default',
      projectId: 'explicit:alpha',
    }
    expect((await owner.run('test:legacy', () => writeTurnPairWithContent(pair, wallet))).ok).toBe(
      true,
    )
    await enroll()
    const paths = await files()
    expect(
      (
        await owner.run('test:enrolled', () =>
          writeTurnPairWithContent({ ...pair, turnIndex: 1 }, wallet),
        )
      ).ok,
    ).toBe(false)
    const conversation = {
      id: 'conv_' + 'e'.repeat(32),
      tool: 'claude-code',
      provider: 'hook' as const,
      model: 'models-off',
      projectId: 'explicit:alpha',
      timestamp: new Date(),
      tokenEstimate: 20,
      incognito: false,
      messages: [{ role: 'user' as const, content: 'Denied unmanaged archive.' }],
    }
    expect(
      (await owner.run('test:enrolled', () => writeConversationWithContent(conversation, wallet)))
        .ok,
    ).toBe(false)
    expect(await files()).toEqual(paths)
    await expect(
      indexTurnPair(store, join(wallet, 'turns/manual.md'), formatTurnPair(pair), wallet),
    ).rejects.toThrow()
  })
  it('corrupt privacy remains visible to loader/owner inspection and never grants automatic capture', async () => {
    await fs.writeFile(
      join(wallet, 'config.yaml'),
      'incognito: false\nownerPrivacy: {schemaVersion: 999}\n',
    )
    const loaded = await loadConfig(wallet)
    expect(loaded).toMatchObject({
      ok: true,
      value: { ownerPrivacyStatus: 'needs-review', ownerPrivacy: { schemaVersion: 999 } },
    })
    expect((await capture()).captured).toBe(false)
    await owner.run('test:inspect', async () =>
      expect(await readOwnerPrivacy(owner)).toMatchObject({ status: 'needs-review' }),
    )
    await noContent()
  })
  it('fact lock is acquired before permit; pause does not wait for a held model/fact lane', async () => {
    const entered = gate(),
      release = gate()
    const fact = owner.run('test:model-stub', () =>
      withWalletWriteLock(wallet, async () => {
        entered.resolve()
        await release.promise
      }),
    )
    await entered.promise
    const result = await capture()
    expect(result.captured).toBe(false)
    expect((await paused()).state).toBe('complete')
    release.resolve()
    await fact
    await noContent()
  })
  it('actual plan write reserves before await and durable pause waits for the entered effect only', async () => {
    await enroll()
    const entered = gate(),
      release = gate()
    const original = vi.mocked(fs.open).getMockImplementation()!
    let target: Awaited<ReturnType<typeof fs.open>> | undefined
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      const handle = await original(...args)
      if (String(args[0]).includes('/capture-plans/.') && String(args[0]).endsWith('.tmp')) {
        target = handle
        const write = handle.writeFile.bind(handle)
        vi.spyOn(handle, 'writeFile').mockImplementation(async (data, options) => {
          entered.resolve()
          await release.promise
          return write(data, options)
        })
      }
      return handle
    })
    const pending = capture()
    await entered.promise
    const operation = await owner.run('test:pause-pending', async () => {
      const snapshot = await readOwnerPrivacy(owner)
      const preview = await previewOwnerPrivacy(owner, {
        expectedRevision: snapshot.revision!,
        change: { kind: 'set-paused', enabled: true },
      })
      const request = {
        operationId: preview.operationId,
        previewDigest: preview.previewDigest,
        expectedRevision: preview.expectedRevision,
        confirmation: 'apply' as const,
      }
      const receipt = await commitOwnerPrivacy(owner, request, { timeoutMs: 5 })
      expect(receipt.state).toBe('pending')
      return request
    })
    expect(target!.fd).toBeGreaterThanOrEqual(0)
    release.resolve()
    const result = await pending
    expect(result.captured).toBe(false)
    expect(target!.fd).toBe(-1)
    const receipt = await owner.run('test:pause-join', () => commitOwnerPrivacy(owner, operation))
    expect(receipt).toMatchObject({ state: 'complete', durable: true })
    expect(
      (await files()).filter((path) => path.startsWith('sources/capture-plans/')),
    ).toHaveLength(1)
    expect(
      (await files()).filter(
        (path) => path.startsWith('turns/') || path.startsWith('conversations/'),
      ),
    ).toEqual([])
  })
  it('config failure during an entered final marker never reports successful capture or schedules follow-up', async () => {
    await enroll()
    const entered = gate(),
      release = gate()
    const original = vi.mocked(fs.open).getMockImplementation()!
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      const handle = await original(...args)
      if (String(args[0]).includes('/sources/captures/.') && String(args[0]).endsWith('.tmp')) {
        const write = handle.writeFile.bind(handle)
        vi.spyOn(handle, 'writeFile').mockImplementation(async (data, options) => {
          entered.resolve()
          await release.promise
          return write(data, options)
        })
      }
      return handle
    })
    const onCommitted = vi.fn()
    const pending = capture(input(), { onCommitted })
    await entered.promise
    await fs.writeFile(join(wallet, 'config.yaml'), 'incognito: not-a-boolean')
    await owner.run('test:read-failure', async () => {
      expect(await readOwnerPrivacy(owner)).toMatchObject({ status: 'needs-review' })
    })
    release.resolve()
    const result = await pending
    expect(result).toMatchObject({ captured: false, durable: false })
    expect(onCommitted).not.toHaveBeenCalled()
    await owner.run('test:index', async () =>
      expect(store.internal.getActiveDocumentPaths('turns')).toEqual([]),
    )
    // Already-entered native bytes are retained, not fabricated away or replayed.
    expect((await files()).filter((path) => path.endsWith('.md'))).toHaveLength(2)
  })
  it('revocation during actual index fact-lock acquisition suppresses both native insert effects', async () => {
    await enroll()
    const captured = await capture(input(), { deferIndex: true })
    const saved = await plan(captured.eventId!)
    const output = saved.outputs.find((output) => output.kind === 'turn')!
    const entered = gate(),
      release = gate()
    const original = vi.mocked(fs.open).getMockImplementation()!
    let intercepted = false
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      const handle = await original(...args)
      if (!intercepted && String(args[0]).endsWith('/.wallet-write.lock')) {
        intercepted = true
        const write = handle.writeFile.bind(handle)
        vi.spyOn(handle, 'writeFile').mockImplementation(async (data, options) => {
          entered.resolve()
          await release.promise
          return write(data, options)
        })
      }
      return handle
    })
    const pending = indexTurnPair(store, join(wallet, output.path), output.content, wallet)
    const denied = expect(pending).rejects.toThrow()
    await entered.promise
    expect((await paused()).state).toBe('complete')
    release.resolve()
    await denied
    await owner.run('test:index', async () =>
      expect(store.internal.getActiveDocumentPaths('turns')).toEqual([]),
    )
  })
  it('observed revision cannot be replaced with a forged snapshot to admit old bytes', async () => {
    await enroll()
    await owner.run('test:observed', async () => {
      const snapshot = await observeCapturePrivacy(wallet)
      await expect(
        admitCapturePrivacy(
          wallet,
          captureScope({ projectId: 'explicit:alpha', tool: 'claude-code' }),
          { snapshot: { ...snapshot, status: 'legacy' } },
        ),
      ).rejects.toThrow('privacy_observation_invalid')
      await paused()
      await resumed()
      await expect(
        admitCapturePrivacy(
          wallet,
          captureScope({ projectId: 'explicit:alpha', tool: 'claude-code' }),
          { snapshot },
        ),
      ).rejects.toThrow('stale_revision')
    })
    await noContent()
  })
})
