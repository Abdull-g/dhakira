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

import { spawnSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WalletImportReader } from '../../src/store/wallet-import-reader.js'

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open), opendir: vi.fn(actual.opendir) }
})
const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
let opened = 0,
  closed = 0,
  dirs = 0,
  dirClosed = 0
beforeEach(() => {
  opened = closed = dirs = dirClosed = 0
  vi.mocked(fs.open).mockImplementation(async (...args) => {
    const h = await real.open(...args)
    opened++
    const close = h.close.bind(h)
    h.close = async () => {
      await close()
      closed++
    }
    return h
  })
  vi.mocked(fs.opendir).mockImplementation(async (...args) => {
    const d = await real.opendir(...args)
    dirs++
    const close = d.close.bind(d)
    d.close = (async () => {
      await close()
      dirClosed++
    }) as typeof d.close
    return d
  })
})
afterEach(() => {
  expect(closed).toBe(opened)
  expect(dirClosed).toBe(dirs)
  vi.clearAllMocks()
})
describe('bounded native imported-history reader', () => {
  it('01 proves stable negative inventory and recognizes portable/private same-version history', async () => {
    const root = await wallet(),
      reader = new WalletImportReader(root),
      a = await reader.inspect()
    expect(a.status).toBe('absent')
    expect(await reader.inspect()).toEqual(a)
    await put(root, 'unrelated.txt', 'not opened')
    expect(await reader.inspect()).not.toEqual(a)
    for (const backup of [false, true]) {
      const x = await imported(backup),
        r = await new WalletImportReader(x.root).inspect()
      expect(r.status).toBe('imported-held')
      if (r.status !== 'imported-held') throw Error('held')
      expect(r).toMatchObject({
        authority: 'none',
        review: 'required',
        processing: 'held-import-history',
      })
      const refs = r.catalog.recordBindings.filter((b) => b.id === x.factId)
      expect(refs).toHaveLength(2)
      expect(refs[0].revision).toBe(refs[1].revision)
      expect(new Set(refs.map((r) => r.path)).size).toBe(2)
      expect(r.members.find((m) => m.id === A)?.retained).toBe(backup)
    }
  })
  it('02 never mistakes partial corrupt unknown or multiple-root import evidence for absence', async () => {
    const empty = await wallet()
    await fs.mkdir(join(empty, '.portability'))
    expect((await new WalletImportReader(empty).inspect()).status).toBe('unknown')
    for (const action of ['missing', 'corrupt', 'extra', 'multi']) {
      const x = await imported()
      if (action === 'missing')
        await fs.rename(
          join(x.root, '.portability/identity.json'),
          join(x.root, 'retained-identity'),
        )
      if (action === 'corrupt') await put(x.root, '.portability/identity.json', '{}')
      if (action === 'extra') await put(x.root, '.portability/unknown', 'never read')
      if (action === 'multi')
        await fs.mkdir(join(x.root, '.portability/imports/s_' + '8'.repeat(32)))
      expect((await new WalletImportReader(x.root).inspect()).status).toBe('unknown')
    }
  })
  it('03 refuses links special files size and count overflow before unsafe payload opens', async () => {
    for (const kind of ['symlink', 'hardlink', 'fifo', 'oversize']) {
      const x = await imported(),
        p = join(x.root, '.portability/identity.json'),
        saved = join(x.root, 'retained-identity')
      await fs.rename(p, saved)
      if (kind === 'symlink') await fs.symlink(saved, p)
      if (kind === 'hardlink') await fs.link(saved, p)
      if (kind === 'fifo') {
        const child = spawnSync('/usr/bin/mkfifo', [p])
        expect(child.status).toBe(0)
      }
      if (kind === 'oversize') await fs.writeFile(p, new Uint8Array(4097))
      const before = vi.mocked(fs.open).mock.calls.length
      expect((await new WalletImportReader(x.root).inspect()).status).toBe('unknown')
      expect(
        vi
          .mocked(fs.open)
          .mock.calls.slice(before)
          .some((args) => String(args[0]) === p),
      ).toBe(false)
    }
    const root = await wallet()
    for (let start = 0; start < 4161; start += 32)
      await Promise.all(
        Array.from({ length: Math.min(32, 4161 - start) }, (_, i) =>
          fs.writeFile(join(root, 'entry-' + (start + i)), ''),
        ),
      )
    expect((await new WalletImportReader(root).inspect()).status).toBe('unknown')
    const linked = await wallet(),
      outside = await wallet()
    await fs.symlink(outside, join(linked, 'alias'))
    expect((await new WalletImportReader(join(linked, 'alias')).inspect()).status).toBe('unknown')
  })
  it('04 observes mid-read disappearance and changes, closes real handles, and refreshes per call', async () => {
    for (const remove of [false, true]) {
      const x = await imported(),
        reader = new WalletImportReader(x.root),
        target = join(x.root, '.portability/identity.json')
      let fired = false
      const tracked = vi.mocked(fs.open).getMockImplementation()!
      vi.mocked(fs.open).mockImplementation(async (...args) => {
        const h = await tracked(...args)
        if (String(args[0]) === target) {
          const read = h.read.bind(h)
          h.read = (async (...params: Parameters<typeof read>) => {
            const out = await read(...params)
            if (!fired) {
              fired = true
              if (remove)
                await real.rename(
                  join(x.root, '.portability'),
                  join(x.root, 'retained-portability'),
                )
              else await real.appendFile(target, ' ')
            }
            return out
          }) as typeof h.read
        }
        return h
      })
      expect((await reader.inspect()).status).toBe('unknown')
      expect(fired).toBe(true)
      expect(closed).toBe(opened)
      expect(dirClosed).toBe(dirs)
      vi.mocked(fs.open).mockImplementation(tracked)
      if (remove) expect((await reader.inspect()).status).toBe('unknown')
    }
    const x = await imported(),
      reader = new WalletImportReader(x.root)
    expect((await reader.inspect()).status).toBe('imported-held')
    await put(x.root, '.portability/identity.json', '{}')
    expect((await reader.inspect()).status).toBe('unknown')
  })
})
