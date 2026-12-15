// Read-only synthetic files; canonical receipts/seals built with real pure codecs.
// No owner/runtime/SQLite/model admission or live import activation is exercised.
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { stringify } from 'yaml'
import { createCapturePlan, markerFor } from '../../src/capture/canonical-capture-codecs.js'
import type { TurnPair } from '../../src/capture/turns.js'
import { operationIdentity, type SessionJournal } from '../../src/extraction/journal.js'
import { AutomaticSourceReader } from '../../src/store/automatic-lineage-reader.js'
import {
  automaticFactLineage,
  automaticFencePath,
  automaticJournalPath,
  automaticSources,
  completedLineage,
  type LineageJournal,
  pendingAutomaticFence,
  registryText,
} from '../../src/store/canonical-processing-codecs.js'
import { factVersion } from '../../src/store/canonical-record-codecs.js'
import { WalletImportReader } from '../../src/store/wallet-import-reader.js'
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
  return fs.mkdtemp(
    join(process.env.AUTOMATIC_IMPORT_TEST_ROOT ?? (await fs.realpath(tmpdir())), 'automatic-'),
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

type Mode = 'legacy' | 'unenrolled' | 'enrolled'
const unavailable = { allowed: false, coverage: 'unavailable', validUntil: null }
const future = '2100-01-01T00:00:00.000Z'
async function native(mode: Mode, required = mode === 'enrolled', fault?: string) {
  const root = await wallet(),
    x = recipe()
  const pair: TurnPair = {
    id: T,
    eventId: E,
    captureLedger: 1,
    projectId: P,
    timestamp: AT,
    tool: 'codex',
    sessionId: 'sess_fixture',
    turnIndex: 0,
    contextFingerprint: 'default',
    userContent: 'Keep SQLite?',
    assistantContent: 'Yes, this is the decision.',
  }
  let raw = x.turn,
    finalRead = x.archivePath,
    factPath = ''
  if (mode === 'legacy') {
    delete pair.eventId
    delete pair.captureLedger
    raw = raw.replace(/^captureLedger: 1\n/m, '').replace(/^eventId:.*\n/m, '')
    await put(root, x.turnPath, raw)
  } else {
    for (const role of ['turn', 'archive', 'capture-plan', 'capture-marker'] as const)
      for (const a of x.input.artifacts[role]) await put(root, a.originalPath, a.bytes)
  }
  if (required || mode === 'enrolled')
    await put(
      root,
      '.automatic-lineage/registry.json',
      registryText({ schemaVersion: 1, legacyCoverage: 'unknown', entries: {} }),
    )
  if (mode === 'enrolled') {
    const journal: LineageJournal = {
      version: 1,
      id: 'native_batch',
      sourceDigest: h('native-batch-input'),
      projectId: P,
      facts: [{}],
      actions: [],
      completedAt: AT,
      automaticLineage: {
        schemaVersion: 1,
        precision: 'batch-input',
        provenanceStatus: 'committed',
        captureSources: [
          {
            eventId: E,
            planHash: h(x.planText),
            archiveId: A,
            turns: [{ id: T, path: x.turnPath, sha256: h(x.turn) }],
          },
        ],
      },
    }
    const operationId = h(journal.id + ':' + journal.sourceDigest + ':0'),
      id = 'mem_' + operationId.slice(0, 32)
    const fact = md(
      {
        id,
        projectId: P,
        operationId,
        automaticLineage: automaticFactLineage(journal),
        salienceTier: 'trivia',
        expiresAt: fault === 'expired' ? '2000-01-01T00:00:00.000Z' : future,
        invalidatedAt: fault === 'retired' ? AT : null,
      },
      'Native dependency remains current.',
    )
    journal.actions = [
      {
        operationId,
        applied: true,
        decision: { action: 'ADD' },
        replacement: { id, content: fact },
      },
    ]
    const lineage = journal.automaticLineage
    if (!lineage) throw Error('missing fixture lineage')
    const source = automaticSources(lineage)[0],
      pending = pendingAutomaticFence(journal, source)
    const fence = { ...pending, status: 'complete', ...completedLineage(journal) }
    if (fault === 'seal') fence.seal = h('wrong-seal')
    const fenceText = JSON.stringify(fence)
    factPath = 'memories/' + id + '.md'
    finalRead = factPath
    await put(root, automaticJournalPath(journal.id), JSON.stringify(journal))
    if (fault !== 'missing')
      await put(root, factPath, fault === 'stale' ? fact + 'changed\n' : fact)
    await put(root, automaticFencePath(T), fenceText)
    await put(
      root,
      '.automatic-lineage/registry.json',
      registryText({
        schemaVersion: 1,
        legacyCoverage: 'unknown',
        entries: { [T]: { fence: pending, fenceHash: h(fenceText) } },
      }),
    )
  }
  return {
    ...x,
    root,
    pair,
    raw,
    finalRead,
    factPath,
    reader: new AutomaticSourceReader(root, required),
  }
}
type Fixture = Awaited<ReturnType<typeof native>>
async function installImport(x: Fixture): Promise<void> {
  for (const f of x.restored.files)
    if (f.path.startsWith('.portability/')) await put(x.root, f.path, f.bytes)
}
async function resolve(x: Fixture) {
  return x.reader.resolve(x.pair, x.turnPath, x.raw)
}
async function retireImport(x: Fixture): Promise<void> {
  await fs.rename(join(x.root, '.portability'), x.root + '-preserved-import')
}
function expected(mode: Mode) {
  return {
    allowed: true,
    coverage: mode === 'enrolled' ? 'committed' : mode,
    validUntil: mode === 'enrolled' ? future : null,
  }
}
afterEach(() => {
  vi.restoreAllMocks()
})

it('01 preserves genuine legacy unenrolled and sealed enrolled native dependencies', async () => {
  for (const mode of ['legacy', 'unenrolled', 'enrolled'] as const) {
    const x = await native(mode)
    expect(await new WalletImportReader(x.root).inspect()).toMatchObject({ status: 'absent' })
    expect(await resolve(x)).toEqual(expected(mode))
    expect(await resolve(x)).toEqual(expected(mode)) // cached native evidence does not suppress fresh import reads
  }
  const requiredUnenrolled = await native('unenrolled', true)
  expect(await resolve(requiredUnenrolled)).toEqual(expected('unenrolled'))
})

it('02 refuses validated held history coexisting with real unenrolled or enrolled native evidence', async () => {
  for (const mode of ['unenrolled', 'enrolled'] as const) {
    const x = await native(mode)
    expect(await resolve(x)).toEqual(expected(mode))
    await installImport(x)
    expect(await new WalletImportReader(x.root).inspect()).toMatchObject({
      status: 'imported-held',
      nativeEvidence: true,
      authority: 'none',
    })
    expect.soft(await resolve(x)).toEqual(unavailable)
    expect
      .soft(
        await new AutomaticSourceReader(x.root, mode === 'enrolled').resolve(
          x.pair,
          x.turnPath,
          x.raw,
        ),
      )
      .toEqual(unavailable)
  }
})

it('03 denies partial corrupt aliased and ambiguous import evidence without native fallback', async () => {
  for (const mode of ['unenrolled', 'enrolled'] as const) {
    for (const fault of ['partial', 'corrupt', 'alias', 'ambiguous']) {
      const x = await native(mode)
      expect(await resolve(x)).toEqual(expected(mode))
      if (fault === 'partial') await fs.mkdir(join(x.root, '.portability'))
      else if (fault === 'alias') {
        const donor = await native('unenrolled')
        await installImport(donor)
        await fs.symlink(join(donor.root, '.portability'), join(x.root, '.portability'))
      } else {
        await installImport(x)
        if (fault === 'corrupt') await put(x.root, '.portability/identity.json', '{corrupt')
        else await fs.mkdir(join(x.root, '.portability/imports/s_' + '8'.repeat(32)))
      }
      expect(await new WalletImportReader(x.root).inspect()).toMatchObject({ status: 'unknown' })
      expect(await resolve(x)).toEqual(unavailable)
    }
  }
})

it('04 rechecks import absence after actual awaited native work on both allowed branches', async () => {
  for (const mode of ['unenrolled', 'enrolled'] as const) {
    for (const mutation of ['none', 'held', 'transient']) {
      const x = await native(mode),
        events: string[] = [],
        nativeResults: boolean[] = []
      const inspect = WalletImportReader.prototype.inspect
      const importSpy = vi
        .spyOn(WalletImportReader.prototype, 'inspect')
        .mockImplementation(async function (this: WalletImportReader) {
          const result = await inspect.call(this)
          events.push('import:' + result.status)
          return result
        })
      // Observe the real private native result without replacing its logic or verdict.
      const boundary = x.reader as unknown as { resolveOwned: AutomaticSourceReader['resolve'] }
      const owned = boundary.resolveOwned.bind(x.reader)
      const ownedSpy = vi.spyOn(boundary, 'resolveOwned').mockImplementation(async (...args) => {
        const result = await owned(...args)
        nativeResults.push(result.allowed)
        events.push('native:result')
        return result
      })
      const read = x.reader.budget.read.bind(x.reader.budget)
      let fired = 0
      const readSpy = vi.spyOn(x.reader.budget, 'read').mockImplementation(async (root, path) => {
        const text = await read(root, path)
        if (path === x.finalRead && fired === 0) {
          expect(text).not.toBeNull()
          expect(events).toEqual(['import:absent'])
          fired++
          events.push('native:final-read')
          if (mutation !== 'none') await installImport(x)
          if (mutation === 'transient') await retireImport(x)
          events.push('mutation:' + mutation)
        }
        return text
      })
      const result = await resolve(x)
      expect(fired).toBe(1)
      expect(nativeResults).toEqual([true]) // deny must be outer post-await gate, not a corrupt native fixture
      expect(events.slice(0, 4)).toEqual([
        'import:absent',
        'native:final-read',
        'mutation:' + mutation,
        'native:result',
      ])
      expect(events).toHaveLength(5)
      expect(events[4]).toBe(mutation === 'held' ? 'import:imported-held' : 'import:absent')
      expect(result).toEqual(mutation === 'none' ? expected(mode) : unavailable)
      readSpy.mockRestore()
      ownedSpy.mockRestore()
      importSpy.mockRestore()
    }
  }
})

it('05 seen imports cannot disappear into cached native or legacy permission', async () => {
  for (const mode of ['legacy', 'unenrolled', 'enrolled'] as const) {
    const x = await native(mode)
    expect(await resolve(x)).toEqual(expected(mode))
    await installImport(x)
    expect(await resolve(x)).toEqual(unavailable)
    await retireImport(x)
    expect(await resolve(x)).toEqual(unavailable)
    expect(await new WalletImportReader(x.root).inspect()).toMatchObject({ status: 'absent' })
    // Total provenance removal BEFORE a new reader remains a future durable-startup boundary.
  }
})

it('06 preserves native expiry retirement stale dependency missing dependency and seal denial', async () => {
  for (const fault of ['expired', 'retired', 'stale', 'missing', 'seal']) {
    const x = await native('enrolled', true, fault)
    expect(await new WalletImportReader(x.root).inspect()).toMatchObject({ status: 'absent' })
    expect(await resolve(x)).toEqual(unavailable)
  }
  const x = await native('unenrolled')
  await put(x.root, 'sources/captures/' + E + '.json', '{}\n')
  expect(await resolve(x)).toEqual(unavailable)
})
