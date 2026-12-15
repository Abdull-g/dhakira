import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { stringify } from 'yaml'
import { createCapturePlan, markerFor } from '../../src/capture/canonical-capture-codecs.js'
import { operationIdentity, type SessionJournal } from '../../src/extraction/journal.js'
import { factVersion } from '../../src/store/canonical-record-codecs.js'
import { encodeCanonicalSnapshotV2 } from '../../src/store/wallet-snapshot.js'
import { projectCanonicalSnapshotV2 } from '../../src/store/wallet-snapshot-projection.js'
import { planFreshSnapshotRestoreV2 } from '../../src/store/wallet-snapshot-restore-plan.js'
import { type CanonicalSourceSetV2, SOURCE_ROLES } from '../../src/store/wallet-snapshot-types.js'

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
  return fs.mkdtemp(join(process.env.IMPORT_TEST_ROOT ?? (await fs.realpath(tmpdir())), 'reader-'))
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
async function imported(privateBackup = false) {
  const root = await wallet(),
    x = recipe(privateBackup)
  for (const f of x.restored.files) if (f.path !== 'config.yaml') await put(root, f.path, f.bytes)
  return { root, ...x }
}

import type { QMDStore } from '@tobilu/qmd'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type CaptureEligibility, CaptureEligibilityReader } from '../../src/capture/eligibility.js'
import { reconcileTurnFiles } from '../../src/retrieval/indexer.js'
import { committedTurnBody } from '../../src/retrieval/loader.js'

// Scope is the actual read boundary with real files, not runtime/privacy permission.
vi.mock('../../src/retrieval/store.js', () => ({
  getStoreRuntime: () => undefined,
  withStoreActivity: (_s: unknown, _k: unknown, f: () => unknown) => f(),
}))
vi.mock('../../src/store/wallet-runtime.js', () => ({
  currentWalletRuntime: () => undefined,
  withWalletActivity: (_w: unknown, _k: unknown, f: () => unknown) => f(),
}))
vi.mock('../../src/store/automatic-privacy.js', () => ({
  assertProcessingPrivacy: () => {},
  isProcessingHeld: () => false,
  ProcessingHeldError: class extends Error {},
  processingRevision: () => '',
}))
vi.mock('../../src/capture/privacy.js', () => ({
  observeCapturePrivacy: async () => ({ status: 'legacy' }),
  admitCapturePrivacy: async () => ({}),
  assertCapturePrivacy: () => {},
  captureScope: () => ({}),
  captureIndexPrivacy: async () => ({}),
  withCapturePrivacyEffect: (_w: unknown, _p: unknown, f: () => unknown) => f(),
}))
afterEach(() => vi.restoreAllMocks())
const legacyBody = () =>
  md(
    { id: 'legacy_turn', sessionId: 'legacy_session', timestamp: AT, tool: 'codex', turnIndex: 0 },
    '## User\nA choice\n\n## Assistant\nA reason.',
  )
describe('import-aware capture eligibility', () => {
  it('05 negative native inventory preserves legacy and genuine committed reads', async () => {
    const root = await wallet()
    expect(
      await new CaptureEligibilityReader(root).inspect(legacyBody(), 'turn', 'turns/legacy.md'),
    ).toMatchObject({ status: 'legacy', policy: 'bounded-negative-inventory' })
    expect(
      await new CaptureEligibilityReader(undefined).inspect(legacyBody(), 'turn'),
    ).toMatchObject({ status: 'legacy', policy: 'unowned-compatibility' })
    const x = recipe()
    for (const role of ['capture-plan', 'capture-marker', 'turn', 'archive'] as const)
      for (const f of x.input.artifacts[role]) await put(root, f.originalPath, f.bytes)
    expect(
      await new CaptureEligibilityReader(root).inspect(x.turn, 'turn', x.turnPath),
    ).toMatchObject({ status: 'committed' })
  })
  it('06 imported sources stay held with stripped or substituted IDs and path metadata', async () => {
    const x = await imported(),
      reader = new CaptureEligibilityReader(x.root)
    const held = await reader.inspect(x.turn, 'turn', x.turnPath)
    expect(held).toMatchObject({
      status: 'imported-held',
      authority: 'none',
      review: 'required',
      processing: 'held-import-history',
    })
    expect(held).not.toHaveProperty('receipt')
    for (const body of [
      x.turn.replace(/^captureLedger:.*\n/gm, '').replace(/^eventId:.*\n/gm, ''),
      x.turn.replace(T, 'legacy_spoof'),
      legacyBody(),
    ]) {
      const r = await reader.inspect(body, 'turn', x.turnPath)
      expect(['committed', 'legacy']).not.toContain(r.status)
    }
    expect(await committedTurnBody(x.root, x.turn, x.turnPath)).toBe(false)
  })
  it('07 native/import collisions and evidence disappearance never become legacy', async () => {
    const x = await imported(),
      reader = new CaptureEligibilityReader(x.root)
    expect((await reader.inspect(x.turn, 'turn', x.turnPath)).status).toBe('imported-held')
    for (const role of ['capture-plan', 'capture-marker'] as const)
      for (const f of x.input.artifacts[role]) await put(x.root, f.originalPath, f.bytes)
    expect(await reader.inspect(x.turn, 'turn', x.turnPath)).toMatchObject({
      status: 'unknown',
      reason: 'import_native_collision',
    })
    await fs.rename(join(x.root, '.portability'), join(x.root, 'retained-portability'))
    expect((await reader.inspect(legacyBody(), 'turn', 'turns/legacy.md')).status).toBe('unknown')
  })
  it('08 index boundary explicitly denies imported-held and unrecognized outcomes', async () => {
    const root = await wallet()
    await put(root, 'turns/legacy.md', legacyBody())
    const internal = {
      getActiveDocumentPaths: () => [],
      findActiveDocument: () => null,
      insertContent: vi.fn(),
      insertDocument: vi.fn(),
      deactivateDocument: vi.fn(),
      updateDocument: vi.fn(),
    }
    const store = { internal } as unknown as QMDStore
    const spy = vi.spyOn(CaptureEligibilityReader.prototype, 'inspect')
    for (const status of ['imported-held', 'future-variant']) {
      spy.mockResolvedValue({
        status,
        reason: 'import_review_required',
        authority: 'none',
        review: 'required',
        processing: 'held-import-history',
      } as unknown as CaptureEligibility)
      await reconcileTurnFiles(store, root).catch(() => undefined)
      expect(spy).toHaveBeenCalled()
      expect(internal.insertContent).not.toHaveBeenCalled()
      expect(internal.insertDocument).not.toHaveBeenCalled()
    }
    spy.mockRestore()
    const healthy = await reconcileTurnFiles(store, root)
    expect(healthy.indexed).toBe(1)
    expect(internal.insertContent).toHaveBeenCalledTimes(1)
  })
})
