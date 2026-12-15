import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type CapturePlan,
  commitCapturePlan,
  createCapturePlan,
  prepareCapturePlan,
  readCapturePlan,
  readCommittedCapture,
} from '../../src/capture/commit.js'
import {
  admitCapturePrivacy,
  captureIndexPrivacy,
  capturePlanPrivacy,
  captureScope,
} from '../../src/capture/privacy.js'
import { recordContentDigest, recordTurn } from '../../src/capture/record.js'
import { canonicalRecordContent } from '../../src/capture/record-content.js'
import { redactSecrets } from '../../src/capture/secrets.js'
import { formatTurnPair, type TurnPair } from '../../src/capture/turns.js'
import { indexTurnPair } from '../../src/retrieval/indexer.js'
import { createWalletStore, getStoreRuntime } from '../../src/retrieval/store.js'
import {
  commitOwnerPrivacy,
  previewOwnerPrivacy,
  readOwnerPrivacy,
} from '../../src/store/owner-privacy.js'
import type { RecordWhilePausedAcknowledgment } from '../../src/store/owner-privacy-types.js'
import { inspectWalletRuntime, type WalletRuntime } from '../../src/store/wallet-runtime.js'

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})
const nativeFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
const handles: Awaited<ReturnType<typeof fs.open>>[] = []
const cleanup: Array<{ handles: number; allClosed: boolean; owner: string }> = []
let wallet: string, store: QMDStore, owner: WalletRuntime
let sequence = 0
const event = () => 'event_' + (++sequence).toString(16).padStart(32, '0')
const timestamp = '2026-10-08T12:34:56.789Z'
const acknowledged = 'Acknowledged Orchard owner note.'
const allow = { authorize: async () => {} }
function pair(id: string, content: string, extra: Partial<TurnPair> = {}): TurnPair {
  return {
    id: 'turn_' + id.slice(6),
    eventId: id,
    captureLedger: 1,
    tool: 'user-recorded',
    projectId: 'global',
    timestamp,
    sessionId: 'user-records',
    turnIndex: 0,
    contextFingerprint: 'default',
    userRecorded: true,
    userContent: content,
    assistantContent: '',
    ...extra,
  }
}
function plan(
  id: string,
  revision: string,
  content = acknowledged,
  extra: Partial<TurnPair> = {},
): CapturePlan {
  const turn = pair(id, content, extra)
  return createCapturePlan({
    eventId: id,
    requestDigest: recordContentDigest(acknowledged),
    tool: turn.tool,
    projectId: turn.projectId,
    timestamp,
    policyRevision: revision,
    sourceSessionId: turn.sourceSessionId,
    intent: { index: true, extract: false },
    outputs: [
      {
        kind: 'turn',
        id: turn.id,
        path: 'turns/events/' + turn.id + '.md',
        content: formatTurnPair(turn),
      },
    ],
  })
}
function reshape(p: CapturePlan, outputs = p.outputs): CapturePlan {
  return createCapturePlan({
    ...p,
    outputs: outputs.map(({ sha256: _hash, bytes: _bytes, ...out }) => out),
  })
}
async function pause(): Promise<string> {
  return owner.run('test:pause', async () => {
    const snapshot = await readOwnerPrivacy(owner)
    if (!snapshot.revision) throw new Error('missing fixture revision')
    const preview = await previewOwnerPrivacy(owner, {
      expectedRevision: snapshot.revision,
      change: { kind: 'set-paused', enabled: true },
    })
    await commitOwnerPrivacy(owner, {
      operationId: preview.operationId,
      previewDigest: preview.previewDigest,
      expectedRevision: preview.expectedRevision,
      confirmation: 'apply',
    })
    const current = await readOwnerPrivacy(owner)
    if (!current.revision) throw new Error('missing paused revision')
    return current.revision
  })
}
function ack(id: string, revision: string, input = acknowledged): RecordWhilePausedAcknowledgment {
  return {
    kind: 'record-while-paused',
    eventId: id,
    privacyRevision: revision,
    normalizedContentDigest: recordContentDigest(input),
  }
}
async function context(p: CapturePlan, purpose: 'record' | 'record-index' = 'record') {
  if (!p.policyRevision) throw new Error('missing plan revision')
  return admitCapturePrivacy(wallet, captureScope(p), {
    purpose,
    record: { eventId: p.eventId, normalizedContentDigest: p.requestDigest },
    acknowledgment: ack(p.eventId, p.policyRevision),
  })
}
async function noFiles(relative: string): Promise<void> {
  const entries = await fs
    .readdir(join(wallet, relative), { withFileTypes: true })
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return []
    })
  for (const entry of entries) {
    expect(entry.isDirectory()).toBe(true)
    if (entry.isDirectory()) await noFiles(relative + '/' + entry.name)
  }
}
async function noPublication() {
  for (const directory of ['sources', 'turns', 'conversations']) await noFiles(directory)
  await owner.run('test:index', async () =>
    expect(store.internal.getActiveDocumentPaths('turns')).toEqual([]),
  )
}
beforeEach(async () => {
  handles.length = 0
  vi.mocked(fs.open).mockImplementation(async (...args) => {
    const handle = await nativeFs.open(...args)
    handles.push(handle)
    return handle
  })
  wallet = await fs.mkdtemp(join(tmpdir(), 'record-binding-'))
  const result = await createWalletStore(wallet, { modelsResident: false })
  if (!result.ok) throw result.error
  store = result.value
  const runtime = getStoreRuntime(store)
  if (!runtime) throw new Error('missing fixture runtime')
  owner = runtime
})
afterEach(async () => {
  await store.close()
  const status = (await inspectWalletRuntime(wallet)).status
  const allClosed = handles.every((handle) => handle.fd === -1)
  expect(status).toBe('unlocked')
  expect(allClosed).toBe(true)
  cleanup.push({ handles: handles.length, allClosed, owner: status })
  vi.restoreAllMocks()
  await fs.rm(wallet, { recursive: true, force: true })
})
afterAll(async () => {
  if (process.env.DHAKIRA_RECORD_BINDING_CLEANUP_REPORT)
    await fs.writeFile(
      process.env.DHAKIRA_RECORD_BINDING_CLEANUP_REPORT,
      JSON.stringify(cleanup, null, 2) + '\n',
    )
})

describe('record acknowledgment binds actual retained content', () => {
  it('denies B under A digest before even creating the plan, outputs, marker or index', async () => {
    const revision = await pause()
    const p = plan(event(), revision, 'UNACKNOWLEDGED replacement payload')
    await owner.run('test:binding', async () => {
      const privacy = await context(p)
      expect((await prepareCapturePlan(wallet, p, { ...allow, privacy })).ok).toBe(false)
      expect((await commitCapturePlan(wallet, p, { ...allow, privacy })).ok).toBe(false)
    })
    await noPublication()
  })

  it('accepts exact A through the same low-level record capability and lexical-only ticket', async () => {
    const revision = await pause()
    const p = plan(event(), revision)
    await owner.run('test:binding', async () => {
      const privacy = await context(p)
      expect((await prepareCapturePlan(wallet, p, { ...allow, privacy })).ok).toBe(true)
      expect((await commitCapturePlan(wallet, p, { ...allow, privacy })).ok).toBe(true)
      const lexical = await captureIndexPrivacy(wallet, p, privacy)
      await expect(capturePlanPrivacy(wallet, p, lexical)).rejects.toThrow(
        'privacy_purpose_invalid',
      )
      await indexTurnPair(store, join(wallet, p.outputs[0].path), p.outputs[0].content, wallet, {
        privacy: lexical,
      })
      expect(await store.searchLex('Orchard', { collection: 'turns' })).toHaveLength(1)
    })
    expect(await fs.readFile(join(wallet, p.outputs[0].path), 'utf8')).toBe(p.outputs[0].content)
  })

  it.each([
    ['assistant text', { assistantContent: 'unacknowledged assistant text' }],
    ['unrecorded flag', { userRecorded: false }],
    ['session metadata', { sessionId: 'unacknowledged session' }],
    ['context metadata', { contextFingerprint: 'unacknowledged context' }],
    ['ordinal metadata', { turnIndex: 8 }],
  ] satisfies Array<
    [string, Partial<TurnPair>]
  >)('denies %s without a retained effect', async (_label, extra) => {
    const revision = await pause()
    const p = plan(event(), revision, acknowledged, extra)
    await owner.run('test:metadata', async () =>
      expect(
        (await prepareCapturePlan(wallet, p, { ...allow, privacy: await context(p) })).ok,
      ).toBe(false),
    )
    await noPublication()
  })

  it.each([
    'extra metadata',
    'metadata comment',
    'extra turn',
    'archive',
    'zero outputs',
  ])('denies %s carried by the record capability', async (mutation) => {
    const revision = await pause()
    let p = plan(event(), revision)
    if (mutation === 'extra metadata' || mutation === 'metadata comment') {
      const addition =
        mutation === 'extra metadata' ? 'unacknowledged: payload' : '# unacknowledged payload'
      p = reshape(p, [
        {
          ...p.outputs[0],
          content: p.outputs[0].content.replace('\n---\n', '\n' + addition + '\n---\n'),
        },
      ])
    } else if (mutation === 'extra turn') {
      const turn = pair(p.eventId, 'unacknowledged second output', { id: 'turn_' + 'f'.repeat(32) })
      p = reshape(p, [
        ...p.outputs,
        {
          ...p.outputs[0],
          id: turn.id,
          path: 'turns/events/' + turn.id + '.md',
          content: formatTurnPair(turn),
        },
      ])
    } else if (mutation === 'archive') {
      const id = 'conv_' + p.eventId.slice(6)
      p = reshape(p, [
        {
          ...p.outputs[0],
          kind: 'archive',
          id,
          path: 'conversations/events/' + id + '.md',
          content: p.outputs[0].content.replace(p.outputs[0].id, id),
        },
      ])
    } else p = reshape(p, [])
    await owner.run('test:shape', async () =>
      expect(
        (await prepareCapturePlan(wallet, p, { ...allow, privacy: await context(p) })).ok,
      ).toBe(false),
    )
    await noPublication()
  })

  it.each([
    'prepare',
    'commit',
  ])('revalidates an already-frozen mismatched plan at %s before any output or marker', async (operation) => {
    const revision = await pause()
    const p = plan(event(), revision, 'frozen unacknowledged replacement')
    // A known synthetic frozen input simulates a saved plan from the defective writer.
    const path = join(wallet, 'sources/capture-plans', p.eventId + '.json')
    await fs.mkdir(join(wallet, 'sources/capture-plans'), { recursive: true })
    const bytes = JSON.stringify(p) + '\n'
    await fs.writeFile(path, bytes)
    await owner.run('test:existing', async () => {
      const privacy = await context(p)
      const result =
        operation === 'prepare'
          ? await prepareCapturePlan(wallet, p, { ...allow, privacy })
          : await commitCapturePlan(wallet, p, { ...allow, privacy })
      expect(result.ok).toBe(false)
    })
    expect(await fs.readFile(path, 'utf8')).toBe(bytes)
    await noFiles('turns')
    await noFiles('sources/captures')
    await owner.run('test:index', async () =>
      expect(store.internal.getActiveDocumentPaths('turns')).toEqual([]),
    )
  })

  it('record-index does not publish even a matching pending record', async () => {
    const revision = await pause()
    const p = plan(event(), revision)
    await owner.run('test:record-index', async () => {
      expect(
        (await prepareCapturePlan(wallet, p, { ...allow, privacy: await context(p) })).ok,
      ).toBe(true)
      expect(
        (
          await commitCapturePlan(wallet, p, {
            ...allow,
            privacy: await context(p, 'record-index'),
          })
        ).ok,
      ).toBe(false)
    })
    await noFiles('turns')
    await noFiles('sources/captures')
  })

  it.each([
    ['outer whitespace', ' \t\nAcknowledged Orchard owner note.\n '],
    ['Unicode', '﻿مرحبا 🌳 é é '],
    ['multiline and delimiters', '\nFirst line\n---\n## User\nsecond\n\n## Assistant\n\nend\n'],
    ['CRLF and tabs', '\tfirst\r\n\tsecond\r\n'],
    ['multiline plain text', 'first\n\nsecond\tline'],
    ['Unicode line separators', 'First\u0085second\u2028third\u2029fourth'],
    ['known secret redaction', 'Orchard email synthetic@example.com and note.'],
  ])('preserves actual formatter bytes, digest and lexical acknowledgment for %s', async (_label, input) => {
    const revision = await pause()
    const id = event()
    const hint = vi.fn()
    const digest = createHash('sha256')
      .update(JSON.stringify(['owner-record-v1', input.trim()]))
      .digest('hex')
    expect(recordContentDigest(input)).toBe(digest)
    const result = await recordTurn(wallet, input, {
      store,
      eventId: id,
      privacyAcknowledgment: ack(id, revision, input),
      capture: { onCommitted: hint },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw result.error
    // Existing role-section parsing holds lexical registration for embedded headings.
    // This case asserts byte preservation, not a change to the out-of-scope reader.
    expect(result.value.indexed).toBe(_label !== 'multiline and delimiters')
    expect(result.value.userContent).toBe(redactSecrets(input.trim()).cleaned)
    expect(hint).not.toHaveBeenCalled()
    const saved = await readCapturePlan(wallet, id)
    if (!saved.ok || !saved.value) throw new Error('missing record plan')
    expect(saved.value.requestDigest).toBe(digest)
    expect(saved.value.outputs[0].content).toBe(formatTurnPair(result.value))
    expect(await fs.readFile(join(wallet, saved.value.outputs[0].path), 'utf8')).toBe(
      saved.value.outputs[0].content,
    )
    expect((await readCommittedCapture(wallet, id)).ok).toBe(true)
    expect((await recordTurn(wallet, input.trim(), { store, eventId: id })).ok).toBe(true)
  })

  it('preserves a legacy static-revision redacted frozen plan byte-for-byte', async () => {
    const input = 'Legacy Orchard mail synthetic@example.com'
    const id = event()
    const p = reshape({
      ...plan(id, 'capture-hygiene-v1', redactSecrets(input).cleaned),
      requestDigest: recordContentDigest(input),
    })
    await owner.run('test:legacy-prepare', async () =>
      expect((await prepareCapturePlan(wallet, p, allow)).ok).toBe(true),
    )
    const path = join(wallet, 'sources/capture-plans', id + '.json')
    const before = await fs.readFile(path, 'utf8')
    const result = await recordTurn(wallet, input, { store, eventId: id })
    expect(result.ok).toBe(true)
    if (!result.ok) throw result.error
    expect(result.value.indexed).toBe(true)
    expect(await fs.readFile(path, 'utf8')).toBe(before)
    expect(await fs.readFile(join(wallet, p.outputs[0].path), 'utf8')).toBe(p.outputs[0].content)
  })

  it.each([
    'record',
    'record-index',
  ] as const)('rejects a false input preimage for %s even if its sanitized text is identical', async (purpose) => {
    const revision = await pause()
    const input = 'Orchard email first@example.com'
    const other = 'Orchard email second@example.com'
    expect(redactSecrets(input).cleaned).toBe(redactSecrets(other).cleaned)
    const p = reshape({
      ...plan(event(), revision, redactSecrets(input).cleaned),
      requestDigest: recordContentDigest(input),
    })
    await owner.run('test:preimage', async () => {
      await expect(
        admitCapturePrivacy(wallet, captureScope(p), {
          purpose,
          record: { eventId: p.eventId, normalizedContentDigest: p.requestDigest },
          acknowledgment: ack(p.eventId, revision, input),
          recordInput: other,
        }),
      ).rejects.toThrow('privacy_record_mismatch')
    })
    await noPublication()
  })

  it('a correct input preimage still cannot authorize different retained content', async () => {
    const revision = await pause()
    const p = plan(event(), revision, 'different retained content')
    await owner.run('test:preimage', async () => {
      const privacy = await admitCapturePrivacy(wallet, captureScope(p), {
        purpose: 'record',
        record: { eventId: p.eventId, normalizedContentDigest: p.requestDigest },
        acknowledgment: ack(p.eventId, revision),
        recordInput: acknowledged,
      })
      expect((await prepareCapturePlan(wallet, p, { ...allow, privacy })).ok).toBe(false)
      await expect(captureIndexPrivacy(wallet, p, privacy)).rejects.toThrow(
        'privacy_record_mismatch',
      )
    })
    await noPublication()
  })

  it('redacted content requires a proven preimage and transfers that proof only to lexical registration', async () => {
    const revision = await pause()
    const input = 'Orchard email first@example.com'
    const p = reshape({
      ...plan(event(), revision, redactSecrets(input).cleaned),
      requestDigest: recordContentDigest(input),
    })
    await owner.run('test:redacted', async () => {
      const request = {
        purpose: 'record' as const,
        record: { eventId: p.eventId, normalizedContentDigest: p.requestDigest },
        acknowledgment: ack(p.eventId, revision, input),
      }
      const digestOnly = await admitCapturePrivacy(wallet, captureScope(p), request)
      expect((await prepareCapturePlan(wallet, p, { ...allow, privacy: digestOnly })).ok).toBe(
        false,
      )
      const privacy = await admitCapturePrivacy(wallet, captureScope(p), {
        ...request,
        recordInput: input,
      })
      expect(Object.keys(privacy).sort()).toEqual(['enrolled', 'revision'])
      expect((await prepareCapturePlan(wallet, p, { ...allow, privacy })).ok).toBe(true)
      expect((await commitCapturePlan(wallet, p, { ...allow, privacy })).ok).toBe(true)
      const lexical = await captureIndexPrivacy(wallet, p, privacy)
      await expect(capturePlanPrivacy(wallet, p, lexical)).rejects.toThrow(
        'privacy_purpose_invalid',
      )
      await indexTurnPair(store, join(wallet, p.outputs[0].path), p.outputs[0].content, wallet, {
        privacy: lexical,
      })
      const directLexical = await admitCapturePrivacy(wallet, captureScope(p), {
        ...request,
        purpose: 'record-index',
        recordInput: input,
      })
      await indexTurnPair(store, join(wallet, p.outputs[0].path), p.outputs[0].content, wallet, {
        privacy: directLexical,
      })
      expect(await store.searchLex('Orchard', { collection: 'turns' })).toHaveLength(1)
    })
    expect(
      await fs.readFile(join(wallet, 'sources/capture-plans', p.eventId + '.json'), 'utf8'),
    ).not.toContain('first@example.com')
    expect(await fs.readFile(join(wallet, p.outputs[0].path), 'utf8')).not.toContain(
      'first@example.com',
    )
  })

  it.each([
    'event',
    'revision',
    'scope',
  ])('retains exact %s binding alongside the content proof', async (mismatch) => {
    const revision = await pause()
    const p = plan(event(), revision)
    await owner.run('test:binding-fields', async () => {
      const privacy = await context(p)
      const other =
        mismatch === 'event'
          ? plan(event(), revision)
          : mismatch === 'revision'
            ? reshape({ ...p, policyRevision: 'prv_' + 'a'.repeat(64) })
            : plan(p.eventId, revision, acknowledged, { projectId: 'explicit:other' })
      expect((await prepareCapturePlan(wallet, other, { ...allow, privacy })).ok).toBe(false)
    })
    await noPublication()
  })

  it('matches exact canonical formatter bytes without normalizing Unicode or splitting delimiters', async () => {
    const revision = await pause()
    for (const input of [
      ' \tA\n ',
      'e\u0301',
      'é',
      'مرحبا 🌳',
      'A\r\nB',
      'A\n---\nB',
      'A\n\n## Assistant\n\nB',
      'A\u2028B',
    ]) {
      const p = reshape({
        ...plan(event(), revision, input.trim()),
        requestDigest: recordContentDigest(input),
      })
      expect(canonicalRecordContent(p)).toBe(input.trim())
      await owner.run('test:canonical', async () => {
        const privacy = await admitCapturePrivacy(wallet, captureScope(p), {
          purpose: 'record',
          record: { eventId: p.eventId, normalizedContentDigest: p.requestDigest },
          acknowledgment: ack(p.eventId, revision, input),
        })
        await expect(capturePlanPrivacy(wallet, p, privacy)).resolves.toBe(privacy)
      })
    }
    expect(recordContentDigest('e\u0301')).not.toBe(recordContentDigest('é'))
    await noPublication()
  })
  it('does not acknowledge a completed counterfeit record merely because its claimed digest matches', async () => {
    const p = plan(event(), 'capture-hygiene-v1', 'UNACKNOWLEDGED completed replacement')
    await owner.run('test:old-completed', async () => {
      expect((await prepareCapturePlan(wallet, p, allow)).ok).toBe(true)
      expect((await commitCapturePlan(wallet, p, allow)).ok).toBe(true)
    })
    const path = join(wallet, 'sources/capture-plans', p.eventId + '.json')
    const before = await fs.readFile(path, 'utf8')
    const revision = await pause()
    const result = await recordTurn(wallet, acknowledged, {
      store,
      eventId: p.eventId,
      privacyAcknowledgment: ack(p.eventId, revision),
    })
    expect(result.ok).toBe(false)
    expect(await fs.readFile(path, 'utf8')).toBe(before)
    // Historical bytes remain truthful; this repair does not roll them back or index them.
    expect(await fs.readFile(join(wallet, p.outputs[0].path), 'utf8')).toBe(p.outputs[0].content)
    await owner.run('test:index', async () =>
      expect(store.internal.getActiveDocumentPaths('turns')).toEqual([]),
    )
  })
})
