import { describe, expect, it } from 'vitest'
import { parse, stringify } from 'yaml'
import { bundleHash } from '../../src/store/wallet-bundle.js'
import {
  encodeCanonicalSnapshotV2,
  verifyCanonicalSnapshotV2,
} from '../../src/store/wallet-snapshot.js'
import { projectCanonicalSnapshotV2 } from '../../src/store/wallet-snapshot-projection.js'
import { planFreshSnapshotRestoreV2 } from '../../src/store/wallet-snapshot-restore-plan.js'
import {
  type CanonicalSourceSetV2,
  type ProjectionResult,
  SNAPSHOT_LIMITS,
  SOURCE_ROLES,
  type SuppressionV1,
} from '../../src/store/wallet-snapshot-types.js'
import { fact as strictSnapshotFact } from '../../src/store/wallet-snapshot-validation.js'

const AT = '2026-10-30T06:45:00.000Z',
  ID = 's_' + '1'.repeat(32),
  ORIGIN = 'snapshot:' + ID
const bytes = (s: string) => new Uint8Array(Buffer.from(s)),
  text = (b: Uint8Array) => Buffer.from(b).toString()
function input(): CanonicalSourceSetV2 {
  return {
    snapshot: { id: ID, at: AT, sourceWalletId: null, originKey: ORIGIN },
    mode: { kind: 'portable', rawArchive: 'omit' },
    config: { incognito: false },
    artifacts: Object.fromEntries(
      SOURCE_ROLES.map((role) => [role, []]),
    ) as unknown as CanonicalSourceSetV2['artifacts'],
    omittedArtifacts: [],
    suppression: null,
  }
}
function add(x: CanonicalSourceSetV2, id = 'ordinary', scope = 'global'): void {
  x.artifacts.fact.push({
    originalPath: 'memories/' + id + '.md',
    bytes: bytes(
      '---\n' +
        stringify({ id, projectId: scope, createdAt: AT, invalidatedAt: null }) +
        '---\n\nA retained decision.\n',
    ),
  })
}
function ready(x: CanonicalSourceSetV2): Extract<ProjectionResult, { status: 'ready' }> {
  const r = projectCanonicalSnapshotV2(x)
  expect(r.status, JSON.stringify(r.status === 'ready' ? {} : r)).toBe('ready')
  if (r.status !== 'ready') throw Error('refused')
  return r
}
function reject(x: CanonicalSourceSetV2): void {
  const r = projectCanonicalSnapshotV2(x)
  expect(r.status).not.toBe('ready')
  expect(r).not.toHaveProperty('payloads')
  expect(JSON.stringify(r)).not.toContain('PRIVATE_SNIPPET')
}
const options = {
  targetDataWalletId: 'w_' + '4'.repeat(32),
  targetPrivacyGeneration: '5'.repeat(32),
  restoredAt: AT,
  currentSuppression: null as SuppressionV1 | null,
  acceptHistoricalSnapshot: false,
}
function report(x: CanonicalSourceSetV2) {
  const r = ready(x)
  return { ...r, wire: encodeCanonicalSnapshotV2(r.snapshot) }
}
describe('canonical snapshot strict transport and inert fresh restore', () => {
  it('16 rejects unknown versions families extensions staging aliases duplicate JSON/YAML and malformed UTF8 without snippets', () => {
    for (const body of [
      '---\nid: ordinary\nid: ordinary\n---\nPRIVATE_SNIPPET',
      '---\nid: ordinary\nsource: &source PRIVATE_SNIPPET\nprojectId: *source\n---\nretained',
      '---\nid: ordinary\nfutureControl: PRIVATE_SNIPPET\n---\nretained',
    ]) {
      const x = input()
      x.artifacts.fact = [{ originalPath: 'memories/ordinary.md', bytes: bytes(body) }]
      reject(x)
    }
    const utf = input()
    add(utf)
    utf.artifacts.fact[0].bytes = new Uint8Array([0xff, 0xfe])
    reject(utf)
    const stage = input()
    stage.omittedArtifacts = [
      { role: 'staging', count: 1 },
    ] as unknown as CanonicalSourceSetV2['omittedArtifacts']
    reject(stage)
    const unknown = input()
    add(unknown)
    unknown.artifacts.fact[0].originalPath = 'logs/private.log'
    reject(unknown)
    const extension = input()
    add(extension)
    extension.artifacts['extraction-state'] = [
      {
        originalPath: '.extraction-state.json',
        bytes: bytes('{\n"futureWork":"PRIVATE_SNIPPET"}'),
      },
    ]
    reject(extension)
    const x = input()
    add(x)
    const r = report(x)
    for (const mutated of [
      text(r.wire).replace('"formatVersion":2', '"formatVersion":3'),
      text(r.wire).replace('"formatVersion":2', '"formatVersion":2,"formatVersion":2'),
      text(r.wire) + '\n',
    ])
      expect(verifyCanonicalSnapshotV2(bytes(mutated), r.payloads).status).not.toBe(
        'intact-closed-supplied-set',
      )
    const missing = input()
    delete (missing.artifacts as Partial<CanonicalSourceSetV2['artifacts']>).archive
    reject(missing)
    const duplicateJson = input()
    duplicateJson.artifacts.policy = [
      {
        originalPath: '.lifecycle/policy.json',
        bytes: bytes(
          '{\n"schemaVersion":1,"schemaVersion":1,"mode":"same-project","legacyGlobal":"inspect-only","initializedAt":"' +
            AT +
            '"}',
        ),
      },
    ]
    reject(duplicateJson)
  })
  it('17 rejects current identity collisions and missing extra changed or descriptor-mismatched payloads', () => {
    const x = input()
    add(x)
    add(x)
    reject(x)
    const y = input()
    add(y, 'Case')
    add(y, 'case')
    reject(y)
    const z = input()
    add(z)
    z.artifacts.fact.push({
      ...z.artifacts.fact[0],
      bytes: bytes(text(z.artifacts.fact[0].bytes) + 'different'),
    })
    reject(z)
    const base = input()
    add(base)
    const r = report(base)
    expect(verifyCanonicalSnapshotV2(r.wire, []).status).not.toBe('intact-closed-supplied-set')
    expect(
      verifyCanonicalSnapshotV2(r.wire, [
        ...r.payloads,
        { path: 'blobs/' + 'f'.repeat(64) + '.bin', bytes: bytes('extra') },
      ]).status,
    ).not.toBe('intact-closed-supplied-set')
    const modified = r.payloads.map((p) => ({
      path: p.path,
      bytes: bytes(text(p.bytes) + 'changed'),
    }))
    expect(verifyCanonicalSnapshotV2(r.wire, modified).status).not.toBe(
      'intact-closed-supplied-set',
    )
    for (const change of [
      (s: typeof r.snapshot) => {
        s.blobs[0].bytes++
      },
      (s: typeof r.snapshot) => {
        s.records[0].ref.revision = 'a'.repeat(64)
      },
      (s: typeof r.snapshot) => {
        s.records[0].ref.originKey = 'snapshot:s_' + '9'.repeat(32)
      },
    ]) {
      const s = structuredClone(r.snapshot)
      change(s)
      expect(verifyCanonicalSnapshotV2(encodeCanonicalSnapshotV2(s), r.payloads).status).not.toBe(
        'intact-closed-supplied-set',
      )
    }
    expect(verifyCanonicalSnapshotV2(r.wire, [...r.payloads, r.payloads[0]]).status).not.toBe(
      'intact-closed-supplied-set',
    )
  })
  it('18 bounds intrinsic byte views and descriptor-only data without getters and encodes deterministic exact manifests', () => {
    const x = input()
    add(x)
    const original = x.artifacts.fact[0].bytes
    const backing = new Uint8Array(original.length + 8)
    backing.set(original, 4)
    x.artifacts.fact[0].bytes = backing.subarray(4, -4)
    let invoked = 0
    for (const key of [
      'buffer',
      'byteLength',
      'byteOffset',
      'length',
      'constructor',
      Symbol.iterator,
    ])
      Object.defineProperty(x.artifacts.fact[0].bytes, key, {
        get() {
          invoked++
          throw Error('accessor')
        },
        configurable: true,
      })
    const r = report(x)
    expect(invoked).toBe(0)
    backing.fill(0)
    expect(verifyCanonicalSnapshotV2(r.wire, r.payloads).status).toBe('intact-closed-supplied-set')
    for (const bad of [
      new Uint8Array(new SharedArrayBuffer(original.length)),
      new Uint8Array(SNAPSHOT_LIMITS.record + 1),
    ]) {
      Object.defineProperty(bad, 'byteLength', { value: 0 })
      Object.defineProperty(bad, 'buffer', { value: new ArrayBuffer(0) })
      const q = input()
      q.artifacts.fact = [{ originalPath: 'memories/ordinary.md', bytes: bad }]
      reject(q)
    }
    const detached = new Uint8Array(10)
    structuredClone(detached.buffer, { transfer: [detached.buffer] })
    const q = input()
    q.artifacts.fact = [{ originalPath: 'memories/ordinary.md', bytes: detached }]
    reject(q)
    const getters = input()
    Object.defineProperty(getters, 'config', {
      enumerable: true,
      get() {
        invoked++
        throw Error('getter')
      },
    })
    reject(getters)
    expect(invoked).toBe(0)
    const jsonGetter = input()
    jsonGetter.config = {
      incognito: false,
      get toJSON() {
        invoked++
        throw Error('toJSON')
      },
    }
    reject(jsonGetter)
    expect(invoked).toBe(0)
    const large = input()
    large.artifacts.fact = Array.from({ length: 4097 }, () => ({
      originalPath: 'memories/x.md',
      bytes: original,
    }))
    expect(projectCanonicalSnapshotV2(large)).toMatchObject({ code: 'limit_exceeded' })
    const safe = input()
    add(safe, 'z')
    add(safe, 'a')
    const a = report(safe)
    safe.artifacts.fact.reverse()
    const c = report(safe)
    expect(a.wire).toEqual(c.wire)
    let topCalls = 0
    const top = {
      ...a.snapshot,
      format: {
        toJSON() {
          topCalls++
          return 'dhakira-canonical-snapshot'
        },
      },
    } as unknown as typeof a.snapshot
    expect(() => encodeCanonicalSnapshotV2(top)).toThrow()
    expect(topCalls).toBe(0)
    const frozenWarnings = report(safe)
    frozenWarnings.snapshot.warnings[0] = 'wrong' as (typeof frozenWarnings.snapshot.warnings)[0]
    expect(() => encodeCanonicalSnapshotV2(frozenWarnings.snapshot)).toThrow()
    expect(report(safe).snapshot.warnings[0]).toBe('sensitive-unencrypted')
    // Node 22 supports resizable backing; the repository's ES2022 declarations predate it.
    const resizable = new (
      ArrayBuffer as unknown as {
        new (
          length: number,
          options: { maxByteLength: number },
        ): ArrayBuffer & { resize(length: number): void }
      }
    )(original.length, { maxByteLength: original.length + 32 })
    const resizableView = new Uint8Array(resizable, 0, original.length)
    resizableView.set(original)
    const resizeInput = input()
    resizeInput.artifacts.fact = [{ originalPath: 'memories/ordinary.md', bytes: resizableView }]
    ready(resizeInput)
    resizable.resize(0)
    reject(resizeInput)
    const forgedShared = new SharedArrayBuffer(12)
    Object.setPrototypeOf(forgedShared, ArrayBuffer.prototype)
    const sharedView = new Uint8Array(forgedShared)
    const sharedInput = input()
    sharedInput.artifacts.fact = [{ originalPath: 'memories/ordinary.md', bytes: sharedView }]
    reject(sharedInput)
    const overflow = structuredClone(a.snapshot)
    overflow.counts.bytes = Number.MAX_SAFE_INTEGER + 1
    expect(() => encodeCanonicalSnapshotV2(overflow)).toThrow()
    const huge = bytes('x'.repeat(SNAPSHOT_LIMITS.manifestBytes + 1))
    Object.defineProperty(huge, 'byteLength', { value: 0 })
    expect(verifyCanonicalSnapshotV2(huge, [])).toMatchObject({ code: 'limit_exceeded' })
    const exact = input()
    const prefix = '---\nid: bounded\n---\n\n',
      content = prefix + 'x '.repeat(Math.floor((SNAPSHOT_LIMITS.record - prefix.length) / 2))
    exact.artifacts.fact = [{ originalPath: 'memories/bounded.md', bytes: bytes(content) }]
    ready(exact)
  })
  it('19 plans fresh credential-free paused config import identity and held history only and re-verifies every call', () => {
    const x = input()
    add(x)
    x.config = {
      incognito: false,
      ownerPrivacy: {
        schemaVersion: 1,
        generation: '2'.repeat(32),
        captureExclusions: { projects: ['explicit:secret'], sessions: [] },
        receipts: [],
      },
      provider: { apiKey: 'CONFIG_PRIVATE' },
      hooks: 'HOOK_PRIVATE',
    }
    const r = report(x)
    const p = planFreshSnapshotRestoreV2(r.wire, r.payloads, options)
    expect(p.status).toBe('planned-paused')
    if (p.status !== 'planned-paused') throw Error('plan')
    expect(p).toMatchObject({
      activation: 'blocked',
      authority: 'none',
      deletionFreshness: 'unknown',
    })
    const config = parse(text(p.files.find((f) => f.path === 'config.yaml')!.bytes))
    expect(config).toEqual({
      incognito: true,
      ownerPrivacy: {
        schemaVersion: 1,
        generation: '5'.repeat(32),
        captureExclusions: { projects: ['explicit:secret'], sessions: [] },
        receipts: [],
      },
    })
    expect(
      p.files.some(
        (f) =>
          f.path === 'config.json' ||
          f.path.startsWith('sources/') ||
          f.path.startsWith('.extraction-journal/') ||
          f.path.includes('sqlite') ||
          f.path === '.lifecycle/policy.json',
      ),
    ).toBe(false)
    const origin = JSON.parse(text(p.files.find((f) => f.path.endsWith('/origin.json'))!.bytes))
    expect(origin).toMatchObject({
      targetDataWalletId: options.targetDataWalletId,
      manifestHash: bundleHash(r.wire),
      processing: 'held-import-history',
      deletionFreshness: 'unknown',
    })
    expect(origin.recordBindings[0]).toMatchObject({
      originKey: ORIGIN,
      id: 'ordinary',
      path: 'memories/ordinary.md',
    })
    expect(text(p.files.find((f) => f.path === '.portability/identity.json')!.bytes)).toContain(
      options.targetDataWalletId,
    )
    for (const overrides of [
      { targetPrivacyGeneration: '2'.repeat(32) },
      { targetDataWalletId: 'ordinary' },
      { targetPrivacyGeneration: 'prv_' + 'a'.repeat(64) },
      { restoredAt: 'bad' },
    ])
      expect(
        planFreshSnapshotRestoreV2(r.wire, r.payloads, { ...options, ...overrides }).status,
      ).not.toBe('planned-paused')
    r.payloads[0].bytes[0] ^= 1
    expect(planFreshSnapshotRestoreV2(r.wire, r.payloads, options).status).not.toBe(
      'planned-paused',
    )
  })
  it('20 never promotes unknown deletion freshness or activation and refuses wrong-origin and nonempty deny overlays', () => {
    const x = input()
    add(x)
    const r = report(x)
    for (const acceptHistoricalSnapshot of [false, true]) {
      const p = planFreshSnapshotRestoreV2(r.wire, r.payloads, {
        ...options,
        acceptHistoricalSnapshot,
      })
      expect(p).toMatchObject({
        status: 'planned-paused',
        activation: 'blocked',
        authority: 'none',
        deletionFreshness: 'unknown',
      })
    }
    const ledger: SuppressionV1 = {
      schemaVersion: 1,
      originKey: ORIGIN,
      generation: '6'.repeat(32),
      entries: [],
    }
    expect(
      planFreshSnapshotRestoreV2(r.wire, r.payloads, { ...options, currentSuppression: ledger }),
    ).toMatchObject({ status: 'planned-paused', deletionFreshness: 'unknown' })
    expect(
      planFreshSnapshotRestoreV2(r.wire, r.payloads, {
        ...options,
        currentSuppression: { ...ledger, originKey: 'snapshot:s_' + '7'.repeat(32) },
      }),
    ).toMatchObject({ code: 'suppression_origin_unknown' })
    for (const selector of [
      { kind: 'fact' as const, id: 'ordinary' },
      { kind: 'project' as const, projectId: 'explicit:orders' },
      {
        kind: 'session' as const,
        projectId: 'explicit:orders',
        tool: 'codex',
        nativeSessionId: 'native:one',
      },
    ]) {
      const denied = {
        ...ledger,
        entries: [{ id: 'deny1', at: AT, selector, effect: 'no-import-no-replay' as const }],
      }
      const p = planFreshSnapshotRestoreV2(r.wire, r.payloads, {
        ...options,
        currentSuppression: denied,
        acceptHistoricalSnapshot: true,
      })
      expect(p).toMatchObject({ status: 'unsupported', code: 'suppression_closure_unsupported' })
      expect(p).not.toHaveProperty('files')
    }
    const source = input()
    add(source)
    source.suppression = {
      ...ledger,
      entries: [
        {
          id: 'deny1',
          at: AT,
          selector: { kind: 'fact', id: 'ordinary' },
          effect: 'no-import-no-replay',
        },
      ],
    }
    const carried = report(source)
    expect(planFreshSnapshotRestoreV2(carried.wire, carried.payloads, options)).toMatchObject({
      code: 'suppression_closure_unsupported',
    })
  })
})

it('R3 requires scalar salience tiers before the explicit-clock canonical fact parser', () => {
  const fm = {
    id: 'tier_fact',
    projectId: 'explicit:orders',
    salienceTier: 'trivia',
    expiresAt: '2026-10-29T06:45:00.000Z',
    invalidatedAt: null,
  }
  const content = (fields: object) => '---\n' + stringify(fields) + '---\n\nExpiry control.\n'
  for (const tier of ['core', 'standard', 'trivia']) {
    const raw = content({ ...fm, salienceTier: tier })
    expect(strictSnapshotFact('tier_fact', raw, AT).active).toBe(tier !== 'trivia')
  }
  const { salienceTier: _removed, ...missingTier } = fm
  expect(strictSnapshotFact('tier_fact', content(missingTier), AT).active).toBe(true)
  const source = input()
  source.artifacts.fact = [{ originalPath: 'memories/tier_fact.md', bytes: bytes(content(fm)) }]
  const baseline = report(source)
  expect(verifyCanonicalSnapshotV2(baseline.wire, baseline.payloads).status).toBe(
    'intact-closed-supplied-set',
  )
  expect(planFreshSnapshotRestoreV2(baseline.wire, baseline.payloads, options).status).toBe(
    'planned-paused',
  )
  for (const tier of [['trivia'], ['standard'], {}, 1, true, null, 'unknown']) {
    const invalid = content({ ...fm, salienceTier: tier })
    // The review's formerly uncaught invalid call is now expressly required to throw.
    expect(() => strictSnapshotFact('tier_fact', invalid, AT)).toThrow()
    const badSource = input()
    badSource.artifacts.fact = [{ originalPath: 'memories/tier_fact.md', bytes: bytes(invalid) }]
    expect(projectCanonicalSnapshotV2(badSource)).toEqual({
      status: 'corrupt',
      code: 'malformed_source',
      ids: [],
    })
    const snapshot = structuredClone(baseline.snapshot)
    const body = bytes(invalid),
      blob = { sha256: bundleHash(body), bytes: body.byteLength }
    snapshot.records[0].ref.revision = blob.sha256
    snapshot.records[0].body = blob
    snapshot.blobs = [blob]
    snapshot.counts.bytes = blob.bytes
    const payloads = [{ path: 'blobs/' + blob.sha256 + '.bin', bytes: body }]
    expect(bundleHash(payloads[0].bytes)).toBe(snapshot.blobs[0].sha256)
    expect(payloads[0].bytes.byteLength).toBe(snapshot.blobs[0].bytes)
    const wire = encodeCanonicalSnapshotV2(snapshot)
    expect(verifyCanonicalSnapshotV2(wire, payloads)).toMatchObject({ code: 'malformed_source' })
    const plan = planFreshSnapshotRestoreV2(wire, payloads, options)
    expect(plan).toMatchObject({ code: 'malformed_source' })
    expect(plan).not.toHaveProperty('files')
  }
})
