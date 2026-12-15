import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  type CapturePlan,
  commitCapturePlan,
  prepareCapturePlan,
  readCapturePlan,
} from '../../src/capture/commit.js'
import {
  captureImportDenial,
  checkCaptureImportReservation,
} from '../../src/capture/import-reservation.js'
import * as capturePrivacy from '../../src/capture/privacy.js'
import { publishCaptureEvent } from '../../src/capture/publication.js'
import { readOwnerPrivacy } from '../../src/store/owner-privacy.js'
import { WalletImportReader } from '../../src/store/wallet-import-reader.js'
import {
  currentWalletRuntime,
  inspectWalletRuntime,
  openWalletRuntime,
  type WalletRuntime,
} from '../../src/store/wallet-runtime.js'

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return {
    ...actual,
    open: vi.fn(actual.open),
    mkdir: vi.fn(actual.mkdir),
    link: vi.fn(actual.link),
    lstat: vi.fn(actual.lstat),
  }
})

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
const allow = { authorize: async (_p: CapturePlan): Promise<void> => {} }
function plan(): CapturePlan {
  return JSON.parse(recipe().planText) as CapturePlan
}
function id(p: CapturePlan) {
  return { eventId: p.eventId, requestDigest: p.requestDigest }
}
async function install(root: string): Promise<void> {
  for (const f of recipe().restored.files)
    if (f.path.startsWith('.portability/')) await put(root, f.path, f.bytes)
}
async function owned(root: string): Promise<WalletRuntime> {
  const owner = await openWalletRuntime(root)
  owners.push({ owner, root })
  return owner
}
async function inventory(root: string): Promise<unknown[]> {
  const result: unknown[] = []
  async function walk(path: string) {
    for (const n of (await fs.readdir(path)).sort()) {
      const p = join(path, n),
        s = await fs.lstat(p)
      result.push([p.slice(root.length), s.ino, s.mode, s.size, s.mtimeMs, s.ctimeMs])
      if (s.isDirectory()) await walk(p)
      else if (s.isFile()) result.push(h(await fs.readFile(p, 'utf8')))
    }
  }
  const s = await fs.lstat(root)
  result.push([s.ino, s.mode, s.mtimeMs, s.ctimeMs])
  await walk(root)
  return result
}
function denied(
  r: Awaited<ReturnType<typeof publishCaptureEvent>>,
  code = 'capture_authorization_denied',
) {
  expect(r.ok).toBe(false)
  if (!r.ok) {
    expect(r.error.message).toBe(code)
    expect(r.error.cause).toBeUndefined()
  }
}
beforeEach(() => {
  handles.length = 0
  vi.mocked(fs.lstat).mockImplementation(io.lstat)
  vi.mocked(fs.open).mockImplementation(async (...args) => {
    const handle = await io.open(...args)
    handles.push(handle)
    return handle
  })
  vi.mocked(fs.mkdir).mockImplementation(io.mkdir)
  vi.mocked(fs.link).mockImplementation(io.link)
})
afterEach(async () => {
  vi.mocked(fs.mkdir).mockImplementation(io.mkdir)
  vi.mocked(fs.link).mockImplementation(io.link)
  for (const { owner, root } of owners.splice(0)) {
    await owner.close()
    expect((await inspectWalletRuntime(root)).status).toBe('unlocked')
  }
  expect(handles.every((handle) => handle.fd === -1)).toBe(true)
  vi.restoreAllMocks()
})
it('01 real ordinary owners preserve missing-root native capture direct commit and duplicate', async () => {
  for (const missing of [true, false]) {
    const parent = await wallet(),
      root = missing ? join(parent, 'wallet') : parent,
      p = plan(),
      build = vi.fn(async () => p)
    const first = await publishCaptureEvent(root, id(p), build, allow)
    expect(first).toMatchObject({ ok: true, value: { durable: true, duplicate: false } })
    expect(await publishCaptureEvent(root, id(p), build, allow)).toMatchObject({
      ok: true,
      value: { duplicate: true },
    })
    expect(build).toHaveBeenCalledTimes(1)
    expect((await inspectWalletRuntime(root)).status).toBe('unlocked')
    const owner = await owned(root)
    await owner.run('test:direct', async () => {
      expect(await prepareCapturePlan(root, p, allow)).toMatchObject({
        ok: true,
        value: { created: false },
      })
      expect(await commitCapturePlan(root, p, allow)).toMatchObject({
        ok: true,
        value: { duplicate: true },
      })
    })
    for (const output of p.outputs)
      expect(await fs.readFile(join(root, output.path), 'utf8')).toBe(output.content)
  }
})
it('02 held same conflicting and unreserved events cannot build own or publish native data', async () => {
  for (const variant of ['same', 'conflict', 'unreserved', 'coexist']) {
    const root = await wallet(),
      p = plan()
    if (variant === 'coexist')
      expect((await publishCaptureEvent(root, id(p), async () => p, allow)).ok).toBe(true)
    await install(root)
    const before = await inventory(root),
      identity =
        variant === 'conflict'
          ? { ...id(p), requestDigest: h('conflict') }
          : variant === 'unreserved'
            ? { ...id(p), eventId: 'event_' + 'e'.repeat(32) }
            : id(p)
    const build = vi.fn(async () => p),
      authorize = vi.fn(allow.authorize)
    const result = await publishCaptureEvent(root, identity, build, { authorize })
    expect.soft(result.ok).toBe(false)
    if (!result.ok)
      expect
        .soft(result.error.message)
        .toBe(variant === 'conflict' ? 'capture_identity_conflict' : 'capture_authorization_denied')
    expect.soft(build).not.toHaveBeenCalled()
    expect.soft(authorize).not.toHaveBeenCalled()
    expect.soft(await inventory(root)).toEqual(before)
  }
})
it('03 direct prepare commit and malformed or aliased evidence have no callback fallback', async () => {
  for (const variant of ['valid', 'partial', 'corrupt', 'alias']) {
    const root = await wallet(),
      p = plan()
    expect((await prepareCapturePlan(root, p, allow)).ok).toBe(true)
    if (variant === 'partial') await fs.mkdir(join(root, '.portability'))
    else if (variant === 'alias') {
      const donor = await wallet()
      await install(donor)
      await fs.symlink(join(donor, '.portability'), join(root, '.portability'))
    } else {
      await install(root)
      if (variant === 'corrupt') await put(root, '.portability/identity.json', '{corrupt')
    }
    const before = await inventory(root),
      authorize = vi.fn(allow.authorize)
    const prepared = await prepareCapturePlan(root, p, { authorize })
    expect(prepared.ok).toBe(false)
    denied(await commitCapturePlan(root, p, { authorize }))
    expect(authorize).not.toHaveBeenCalled()
    expect(await inventory(root)).toEqual(before)
  }
})
it('04 raced initialization and disappeared existing root cannot reset sticky classification', async () => {
  const root = join(await wallet(), 'new-wallet'),
    p = plan(),
    build = vi.fn(async () => p)
  let fired = 0
  vi.mocked(fs.mkdir).mockImplementation(async (...args) => {
    if (String(args[0]) === root && fired === 0) {
      fired++
      await io.mkdir(root)
      await install(root)
    }
    return io.mkdir(...args)
  })
  denied(await publishCaptureEvent(root, id(p), build, allow))
  expect(fired).toBe(1)
  expect(build).not.toHaveBeenCalled()
  vi.mocked(fs.mkdir).mockImplementation(io.mkdir)
  expect((await inspectWalletRuntime(root)).status).toBe('unlocked')
  const existing = await wallet(),
    owner = await owned(existing),
    moved = existing + '-preserved'
  await owner.run('test:disappear', async () => {
    const result = await publishCaptureEvent(
      existing,
      id(p),
      async () => {
        await fs.rename(existing, moved)
        try {
          expect((await prepareCapturePlan(existing, p, allow)).ok).toBe(false)
        } finally {
          await fs.rename(moved, existing)
        }
        expect((await prepareCapturePlan(existing, p, allow)).ok).toBe(false)
        return p
      },
      allow,
    )
    denied(result)
  })
})
it('05 real late build and authorizer mutations deny before effect without poisoning privacy', async () => {
  for (const at of ['build', 'authorize']) {
    const root = await wallet(),
      owner = await owned(root),
      p = plan()
    let fired = 0
    await owner.run('test:late', async () => {
      const result = await publishCaptureEvent(
        root,
        id(p),
        async () => {
          if (at === 'build') {
            fired++
            await install(root)
          }
          return p
        },
        {
          authorize: async () => {
            if (at === 'authorize') {
              fired++
              await install(root)
            }
          },
        },
      )
      denied(result)
      expect(fired).toBe(1)
      expect(await readCapturePlan(root, p.eventId)).toEqual({ ok: true, value: null })
      expect(await readOwnerPrivacy(owner)).toMatchObject({ barrier: 'open', status: 'legacy' })
    })
  }
})
it('07 retains actual partial outputs and preserves a real post-write privacy failure latch', async () => {
  const root = await wallet(),
    owner = await owned(root),
    p = plan()
  let fired = 0
  await owner.run('test:partial', async () => {
    const result = await publishCaptureEvent(root, id(p), async () => p, {
      ...allow,
      afterOutput: async (i) => {
        expect(i).toBe(0)
        fired++
        await install(root)
      },
    })
    denied(result)
    expect(fired).toBe(1)
    expect(await fs.readFile(join(root, p.outputs[0].path), 'utf8')).toBe(p.outputs[0].content)
    await expect(
      fs.lstat(join(root, 'sources/captures/' + p.eventId + '.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readOwnerPrivacy(owner)).toMatchObject({ barrier: 'open' })
  })
  const broken = await wallet(),
    brokenOwner = await owned(broken)
  let linked = 0
  vi.mocked(fs.link).mockImplementation(async (...args) => {
    const result = await io.link(...args)
    if (String(args[1]).includes('/sources/capture-plans/')) {
      linked++
      throw Object.assign(new Error('synthetic native failure'), {
        code: 'capture_authorization_denied',
      })
    }
    return result
  })
  await brokenOwner.run('test:real-failure', async () => {
    const result = await publishCaptureEvent(broken, id(p), async () => p, allow)
    expect(result.ok).toBe(false)
    expect(linked).toBe(1)
    expect(
      await fs.readFile(join(broken, 'sources/capture-plans/' + p.eventId + '.json'), 'utf8'),
    ).toBe(JSON.stringify(p) + '\n')
    expect(await readOwnerPrivacy(brokenOwner)).toMatchObject({ barrier: 'blocked' })
  })
})
it('08 nested identity substitution and expired work cannot mint a clean reservation', async () => {
  const root = await wallet(),
    other = await wallet(),
    p = plan()
  let late: Promise<void> | undefined, release!: () => void
  const trigger = new Promise<void>((r) => {
    release = r
  })
  const result = await publishCaptureEvent(
    root,
    id(p),
    async () => {
      const substituted = { ...p, requestDigest: h('substitution') }
      expect((await prepareCapturePlan(root, substituted, allow)).ok).toBe(false)
      expect((await prepareCapturePlan(other, p, allow)).ok).toBe(false)
      late = trigger.then(async () => {
        expect((await prepareCapturePlan(root, p, allow)).ok).toBe(false)
      })
      return p
    },
    allow,
  )
  denied(result)
  release()
  await late
  expect((await inspectWalletRuntime(root)).status).toBe('unlocked')
})

it('09 CEA1 caught root-kind refusal stays latched across restoration and nested prepare', async () => {
  for (const observation of [1, 2]) {
    const root = await wallet(),
      saved = root + '-saved',
      alias = root + '-retained-alias',
      owner = await owned(root),
      p = plan()
    let armed = false,
      assertions = 0,
      fired = 0,
      firstCode: string | undefined,
      secondCode: string | undefined,
      followupReached = 0,
      prepared = false
    const realAssert = owner.assertWallet.bind(owner)
    const observer = vi.spyOn(owner, 'assertWallet').mockImplementation(async (path) => {
      await realAssert(path)
      if (armed && ++assertions === observation) {
        armed = false
        fired++
        await io.rename(root, saved)
        await io.symlink(saved, root)
      }
    })
    try {
      await owner.run('test:cea1-root-kind', async () => {
        const result = await publishCaptureEvent(
          root,
          id(p),
          async () => {
            armed = true
            try {
              await checkCaptureImportReservation()
            } catch (error) {
              firstCode = captureImportDenial(error)
            } finally {
              if (fired) {
                await io.rename(root, alias)
                await io.rename(saved, root)
              }
            }
            try {
              await checkCaptureImportReservation()
              followupReached++
            } catch (error) {
              secondCode = captureImportDenial(error)
            }
            prepared = (await prepareCapturePlan(root, p, allow)).ok
            return p
          },
          allow,
        )
        console.log(
          JSON.stringify({
            case: 'CEA1',
            observation,
            root,
            fired,
            assertions,
            firstCode,
            secondCode,
            followupReached,
            prepared,
            outerOk: result.ok,
          }),
        )
        expect(fired).toBe(1)
        expect(assertions).toBe(observation)
        expect(firstCode).toBe('capture_authorization_denied')
        expect.soft(secondCode).toBe('capture_authorization_denied')
        expect.soft(followupReached).toBe(0)
        expect.soft(prepared).toBe(false)
        denied(result)
        for (const path of [
          'sources/capture-plans/' + p.eventId + '.json',
          'sources/captures/' + p.eventId + '.json',
          ...p.outputs.map((o) => o.path),
        ])
          await expect.soft(io.lstat(join(root, path))).rejects.toMatchObject({ code: 'ENOENT' })
        expect(await readOwnerPrivacy(owner)).toMatchObject({ barrier: 'open' })
      })
    } finally {
      observer.mockRestore()
    }
  }
})
it('10 CEA1 first denial survives restoration and forged error codes never gain provenance', async () => {
  for (const variant of ['conflict', 'forged']) {
    const root = await wallet(),
      owner = await owned(root),
      p = plan()
    if (variant === 'conflict') p.requestDigest = h('different-native-request')
    const code =
      variant === 'conflict' ? 'capture_identity_conflict' : 'capture_authorization_denied'
    const forged = Object.assign(new Error('untrusted failure'), {
      code: 'capture_identity_conflict',
    })
    expect(captureImportDenial(forged)).toBeUndefined()
    await owner.run('test:cea1-first-code', async () => {
      const result = await publishCaptureEvent(
        root,
        id(p),
        async () => {
          const realAssert = owner.assertWallet.bind(owner)
          const observer =
            variant === 'forged'
              ? vi.spyOn(owner, 'assertWallet').mockImplementation(async (path) => {
                  await realAssert(path)
                  throw forged
                })
              : undefined
          try {
            if (variant === 'conflict') await install(root)
            await expect(checkCaptureImportReservation()).rejects.toSatisfy(
              (error: unknown) => captureImportDenial(error) === code,
            )
          } finally {
            observer?.mockRestore()
            if (variant === 'conflict')
              await io.rename(join(root, '.portability'), root + '-retained-import')
          }
          await expect(checkCaptureImportReservation()).rejects.toSatisfy(
            (error: unknown) => captureImportDenial(error) === code,
          )
          const nested = await prepareCapturePlan(root, p, allow)
          expect(nested.ok).toBe(false)
          if (!nested.ok) expect(nested.error.message).toBe(code)
          return p
        },
        allow,
      )
      denied(result, code)
      await expect(
        io.lstat(join(root, 'sources/capture-plans/' + p.eventId + '.json')),
      ).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readOwnerPrivacy(owner)).toMatchObject({ barrier: 'open' })
    })
  }
})

// An error return alone is not a proof of physical non-publication. Force the
// change inside the real native operation and inspect both bytes and the barrier.
it('11 an import arriving during fact-lock acquisition stops before the first effect', async () => {
  const root = await wallet()
  const owner = await owned(root)
  const p = plan()
  let fired = 0
  vi.mocked(fs.open).mockImplementation(async (...args) => {
    const handle = await io.open(...args)
    handles.push(handle)
    if (!fired && String(args[0]) === join(root, '.wallet-write.lock')) {
      fired++
      await io.mkdir(join(root, '.Portability'))
    }
    return handle
  })
  await owner.run('test:held-at-lock', async () => {
    const result = await prepareCapturePlan(root, p, allow)
    expect(fired).toBe(1)
    expect(result.ok).toBe(false)
    await expect(io.lstat(join(root, 'sources'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readOwnerPrivacy(owner)).toMatchObject({ barrier: 'open' })
  })
})
it('12 creating a known parent cannot absorb a second unowned root change', async () => {
  const root = await wallet()
  const owner = await owned(root)
  const p = plan()
  let fired = 0
  vi.mocked(fs.mkdir).mockImplementation(async (...args) => {
    const result = await io.mkdir(...args)
    if (!fired && String(args[0]) === join(root, 'sources')) {
      fired++
      await io.mkdir(join(root, 'unowned-change'))
    }
    return result
  })
  await owner.run('test:parent-change', async () => {
    const result = await prepareCapturePlan(root, p, allow)
    expect(fired).toBe(1)
    expect(await io.readdir(join(root, 'sources'))).toEqual([])
    expect(result.ok).toBe(false)
    expect(await readOwnerPrivacy(owner)).toMatchObject({ barrier: 'blocked' })
  })
})
for (const stage of ['plan', 'turn', 'marker']) {
  it(`13 guards the ${stage} link after real temporary-file close and retains prior outputs`, async () => {
    const root = await wallet()
    const owner = await owned(root)
    const p = plan()
    const planFile = join(root, 'sources/capture-plans', `${p.eventId}.json`)
    const markerFile = join(root, 'sources/captures', `${p.eventId}.json`)
    const turnFile = join(root, p.outputs[0].path)
    const target = stage === 'plan' ? planFile : stage === 'turn' ? turnFile : markerFile
    let temp = ''
    let fired = 0
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      const handle = await io.open(...args)
      handles.push(handle)
      const path = String(args[0])
      if (dirname(path) === dirname(target) && path.endsWith('.tmp')) {
        const close = handle.close.bind(handle)
        handle.close = async () => {
          await close()
          temp = path
          fired++
          await io.mkdir(join(root, '.portability'))
        }
      }
      return handle
    })
    await owner.run('test:held-before-link', async () => {
      const result = await publishCaptureEvent(root, id(p), async () => p, allow)
      expect(fired).toBe(1)
      expect(result.ok).toBe(false)
      await expect(io.lstat(temp)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(io.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(io.lstat(markerFile)).rejects.toMatchObject({ code: 'ENOENT' })
      if (stage !== 'plan') expect(await io.readFile(planFile, 'utf8')).toBe(recipe().planText)
      if (stage === 'marker') {
        for (const output of p.outputs)
          expect(await io.readFile(join(root, output.path), 'utf8')).toBe(output.content)
      }
      expect(await readOwnerPrivacy(owner)).toMatchObject({ barrier: 'blocked' })
    })
  })
}
it('14 an import during actual permit ownership assertion is a clean pre-effect refusal', async () => {
  const root = await wallet()
  const owner = await owned(root)
  const p = plan()
  let fired = 0
  const assertOwned = owner.assertOwned.bind(owner)
  vi.spyOn(owner, 'assertOwned').mockImplementation(async () => {
    await assertOwned()
    if (!fired && owner.status().pending.includes('owner-privacy-short-effect')) {
      fired++
      await io.mkdir(join(root, '.portability'))
    }
  })
  await owner.run('test:held-at-assertion', async () => {
    const result = await prepareCapturePlan(root, p, allow)
    expect(fired).toBe(1)
    expect(result.ok).toBe(false)
    await expect(io.lstat(join(root, 'sources'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readOwnerPrivacy(owner)).toMatchObject({ barrier: 'open' })
  })
})
for (const stage of ['output', 'marker']) {
  it(`15 an import during an entered ${stage} verification blocks the next publication`, async () => {
    const root = await wallet()
    const owner = await owned(root)
    const p = plan()
    const target = stage === 'output' ? p.outputs[0].path : `sources/captures/${p.eventId}.json`
    await io.mkdir(dirname(join(root, target)), { recursive: true })
    let fired = 0
    vi.mocked(fs.lstat).mockImplementation(async (...args) => {
      try {
        return await io.lstat(...args)
      } finally {
        if (
          !fired &&
          String(args[0]) === join(root, target) &&
          owner.status().pending.includes('owner-privacy-short-effect')
        ) {
          fired++
          await io.mkdir(join(root, '.PORTABILITY'))
        }
      }
    })
    await owner.run('test:held-during-verification', async () => {
      const result = await publishCaptureEvent(root, id(p), async () => p, allow)
      expect(fired).toBe(1)
      expect(result.ok).toBe(false)
      await expect(io.lstat(join(root, target))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await io.readdir(dirname(join(root, target)))).toEqual([])
      expect(await readOwnerPrivacy(owner)).toMatchObject({ barrier: 'blocked' })
    })
  })
}
for (const existing of [false, true]) {
  it(`16 a late change at ${existing ? 'EEXIST' : 'link'} retains bytes but cannot acknowledge the output`, async () => {
    const root = await wallet()
    const owner = await owned(root)
    const p = plan()
    const first = p.outputs[0]
    const target = join(root, first.path)
    const afterOutput = vi.fn(async () => {})
    let fired = 0
    await owner.run('test:link-outcome', async () => {
      expect((await prepareCapturePlan(root, p, allow)).ok).toBe(true)
      if (existing) await put(root, first.path, first.content)
      vi.mocked(fs.link).mockImplementation(async (...args) => {
        try {
          return await io.link(...args)
        } finally {
          if (String(args[1]) === target) {
            fired++
            await io.mkdir(join(root, '.portability'))
          }
        }
      })
      const result = await commitCapturePlan(root, p, { ...allow, afterOutput })
      expect(fired).toBe(1)
      expect(result.ok).toBe(false)
      expect(afterOutput).not.toHaveBeenCalled()
      expect(await io.readFile(target, 'utf8')).toBe(first.content)
      expect(await io.readdir(dirname(target))).toHaveLength(1)
      await expect(io.lstat(join(root, p.outputs[1].path))).rejects.toMatchObject({
        code: 'ENOENT',
      })
      await expect(
        io.lstat(join(root, 'sources/captures', `${p.eventId}.json`)),
      ).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readOwnerPrivacy(owner)).toMatchObject({ barrier: 'blocked' })
    })
  })
}

it('standalone owner churn cannot invalidate the next proposal mid-inventory', async () => {
  const root = join(await wallet(), 'competing-wallet')
  const p = plan()
  let started!: () => void, release!: () => void
  const pending = new Promise<void>((resolve) => {
    started = resolve
  })
  const barrier = new Promise<void>((resolve) => {
    release = resolve
  })
  let closed = false
  const first = prepareCapturePlan(root, p, {
    authorize: async () => {
      started()
      await barrier
    },
  }).finally(() => {
    closed = true
  })
  await pending
  // Stop the first owner inside authorization. Let it finish as soon as the
  // peer queues OR, on the broken path, in the middle of the peer's unowned
  // import check. Both owners, all inspections and every write are real.
  const activity = capturePrivacy.withCaptureActivity
  const inspect = WalletImportReader.prototype.inspect
  let early = 0,
    entered = 0
  vi.spyOn(capturePrivacy, 'withCaptureActivity').mockImplementation((...args) => {
    const result = activity(...args)
    if (args[1] === 'capture:import-reservation' && !currentWalletRuntime()) {
      entered++
      release()
    }
    return result
  })
  vi.spyOn(WalletImportReader.prototype, 'inspect').mockImplementation(async function (
    this: WalletImportReader,
  ) {
    if (!currentWalletRuntime() && !closed) {
      early++
      release()
      await first
    }
    return inspect.call(this)
  })
  try {
    const second = await prepareCapturePlan(root, p, allow)
    expect(await first).toMatchObject({ ok: true, value: { created: true } })
    expect.soft(second).toMatchObject({ ok: true, value: { created: false, plan: p } })
    expect({ early, entered }).toEqual({ early: 0, entered: 1 })
    expect((await inspectWalletRuntime(root)).status).toBe('unlocked')
  } finally {
    release()
    await first
  }
})

it.each([
  'removed-import',
  'replaced-root',
] as const)('queued evidence remains binding before another owner is acquired: %s', async (variant) => {
  const root = await wallet(),
    p = plan()
  let entered!: () => void, release!: () => void
  const held = new Promise<void>((resolve) => {
    entered = resolve
  })
  const barrier = new Promise<void>((resolve) => {
    release = resolve
  })
  const earlier = capturePrivacy.withCaptureActivity(root, 'test:hold-other-owner', async () => {
    if (variant === 'removed-import') await io.mkdir(join(root, '.PORTABILITY'))
    entered()
    await barrier
    if (variant === 'removed-import')
      await io.rename(join(root, '.PORTABILITY'), root + '-removed-import')
  })
  await held
  const note = WalletImportReader.prototype.noteQueuedImport
  let fired = 0
  vi.spyOn(WalletImportReader.prototype, 'noteQueuedImport').mockImplementation(async function (
    this: WalletImportReader,
  ) {
    await note.call(this)
    fired++
    release()
    await earlier
    if (variant === 'replaced-root') {
      await io.rename(root, root + '-retained')
      await io.mkdir(root)
    }
  })
  const authorize = vi.fn(allow.authorize)
  try {
    const result = await prepareCapturePlan(root, p, { authorize })
    expect(fired).toBe(1)
    expect(result).toMatchObject({ ok: false, error: { code: 'capture_authorization_denied' } })
    expect(authorize).not.toHaveBeenCalled()
    expect(await io.readdir(root)).toEqual([])
    expect((await inspectWalletRuntime(root)).status).toBe('unlocked')
  } finally {
    release()
    await earlier
  }
})
