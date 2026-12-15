// Source authored before implementation. Tests/types/runtime UNEXECUTED.

import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { encodeBundleManifest, verifyBundlePayloads } from '../../src/store/wallet-bundle.js'
import { projectBundleRecords } from '../../src/store/wallet-bundle-projection.js'
import type { BundleProjectionInput } from '../../src/store/wallet-bundle-types.js'

const bytes = (s: string) => new Uint8Array(Buffer.from(s))
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const fact = (id: string, extra = '', text = 'A durable statement.') =>
  '---\n' +
  'id: ' +
  id +
  '\nprojectId: explicit:example\nsalienceTier: standard\n' +
  extra +
  '---\n' +
  text +
  '\n'
const base = (): BundleProjectionInput => ({
  mode: { kind: 'portable', rawArchive: 'omit' },
  snapshot: { id: 'snapshot_1', at: '2026-10-14T06:30:00.000Z', walletId: 'wallet_1' },
  config: { incognito: true },
  records: [{ role: 'fact', id: 'f1', bytes: bytes(fact('f1')) }],
  lifecycle: null,
  recallPolicy: null,
  suppression: null,
  grants: null,
})
const privacy = () => ({
  schemaVersion: 1,
  generation: 'a'.repeat(32),
  captureExclusions: {
    projects: ['explicit:private'],
    sessions: [{ projectId: 'explicit:example', tool: 'codex', sessionId: 'native:1' }],
  },
  receipts: [],
})

describe('limited standalone canonical projection', () => {
  it('nonempty roundtrip preserves exact fact identity/revision/content and privacy', () => {
    const input = base()
    input.config = {
      incognito: true,
      ownerPrivacy: privacy(),
      provider: { apiKey: 'CONFIG_' + 'SENTINEL' },
    }
    const r = projectBundleRecords(input)
    expect(r.status).toBe('limited')
    if (r.status !== 'limited') throw new Error('expected positive projection')
    const f = r.payloads.find((p) => p.path === 'data/facts/f1.md')!
    expect(f.bytes).toEqual(input.records[0].bytes)
    expect(r.records[0]).toMatchObject({
      id: 'f1',
      revision: hash(fact('f1')),
      lifecycleAtSnapshot: 'active',
      stateAtSnapshot: 'current',
      eligibility: 'inspect-only',
      provenance: 'unknown-preserved',
    })
    const p = JSON.parse(
      Buffer.from(r.payloads.find((p) => p.path === 'data/privacy/owner.json')!.bytes).toString(),
    )
    expect(p.captureExclusions).toEqual(privacy().captureExclusions)
    expect(p.paused).toBe(true)
    expect(p.generation).toBe('a'.repeat(32))
    expect(Buffer.concat(r.payloads.map((p) => Buffer.from(p.bytes))).toString()).not.toContain(
      'CONFIG_' + 'SENTINEL',
    )
    expect(verifyBundlePayloads(encodeBundleManifest(r.manifest), r.payloads)).toMatchObject({
      authority: 'none',
      completeWallet: false,
      deletionFreshness: 'unknown',
      restoreEligible: false,
    })
  })
  it('preserves retired/expired/global facts without granting recall or resurrection', () => {
    const i = base()
    i.records = [
      {
        role: 'fact',
        id: 'retired',
        bytes: bytes(fact('retired', 'forgottenAt: "2026-01-01T00:00:00.000Z"\n')),
      },
      {
        role: 'fact',
        id: 'expired',
        bytes: bytes(
          fact('expired', 'expiresAt: "2020-01-01T00:00:00.000Z"\n').replace('standard', 'trivia'),
        ),
      },
      {
        role: 'fact',
        id: 'global1',
        bytes: bytes(fact('global1').replace('explicit:example', 'global')),
      },
    ]
    const r = projectBundleRecords(i)
    if (r.status !== 'limited') throw new Error('expected positive projection')
    expect(r.records.find((p) => p.id === 'retired')!.lifecycleAtSnapshot).toBe('retired')
    expect(r.records.find((p) => p.id === 'expired')!.stateAtSnapshot).toBe('historical')
    expect(r.records.every((p) => p.eligibility === 'inspect-only')).toBe(true)
    expect(r.records.find((p) => p.id === 'global1')!.scope).toBe('unknown')
    expect(r.manifest.suppression.freshness).toBe('unknown')
  })
  it('never calls an active standard fact expired because of a legacy expiry stamp', () => {
    const i = base()
    i.records[0].bytes = bytes(fact('f1', 'expiresAt: "2020-01-01T00:00:00.000Z"\n'))
    const r = projectBundleRecords(i)
    expect(r.status === 'limited' && r.records[0].lifecycleAtSnapshot).toBe('active')
  })
  it('rejects owner-correction/automatic-lineage closure rather than dropping provenance', () => {
    for (const extra of [
      'sourceRefs: []\n',
      'authority: owner-confirmed\noperationId: op_a\n',
      'automaticLineage: {schemaVersion: 2}\n',
      'supersededBy: newfact\n',
    ]) {
      const i = base()
      i.records[0].bytes = bytes(fact('f1', extra))
      expect(projectBundleRecords(i)).toEqual({
        status: 'unsupported',
        code: 'fact_closure_unsupported',
      })
    }
  })
  it.each([
    'capture-plan',
    'archive',
    'extraction-journal',
    'lifecycle-operation',
    'derived',
    'sqlite',
    'config',
  ])('does not treat %s as content-free receipts', (role) => {
    const i = base()
    i.records.push({
      role,
      id: 'hazard',
      bytes: bytes(
        JSON.stringify({
          outputs: [{ kind: 'archive', content: 'RAW_SENTINEL' }],
          replacement: 'BODY_SENTINEL',
        }),
      ),
    })
    const r = projectBundleRecords(i)
    expect(r.status).toBe('unsupported')
    expect(JSON.stringify(r)).not.toMatch(/RAW_SENTINEL|BODY_SENTINEL/)
    expect('payloads' in r).toBe(false)
  })
  it('unknown/future policy, grants, suppression and controls fail closed', () => {
    for (const field of ['lifecycle', 'recallPolicy', 'suppression', 'grants'] as const) {
      const i = base()
      i[field] = { schemaVersion: 2, current: true }
      expect(projectBundleRecords(i)).toEqual({
        status: 'unsupported',
        code: 'control_closure_unsupported',
      })
    }
    const i = base()
    i.config = { incognito: false, ownerPrivacy: { ...privacy(), schemaVersion: 2 } }
    expect(projectBundleRecords(i)).toEqual({
      status: 'unsupported',
      code: 'privacy_format_unsupported',
    })
    i.config = { incognito: false, ownerPrivacy: { ...privacy(), grants: [] } }
    expect(projectBundleRecords(i)).toEqual({
      status: 'unsupported',
      code: 'privacy_format_unsupported',
    })
  })
  it('rejects malformed canonical fact, mismatch, duplicate ID and alias metadata', () => {
    for (const body of [
      'not a canonical record',
      fact('other'),
      fact('f1', 'id: f1\n'),
      fact('f1', 'junk: &anchor {x: 1}\ncopy: *anchor\n'),
    ]) {
      const i = base()
      i.records[0].bytes = bytes(body)
      expect(projectBundleRecords(i).status).not.toBe('limited')
    }
    const i = base()
    i.records.push({ ...i.records[0], bytes: bytes(fact('f1', '', 'different')) })
    expect(projectBundleRecords(i).status).toBe('corrupt')
  })
  it('portable secret hit fails without rewriting canonical bytes or leaking snippets', () => {
    const i = base()
    const sentinel = 'sk-' + 'X'.repeat(24)
    i.records[0].bytes = bytes(fact('f1', '', sentinel))
    const before = i.records[0].bytes.slice()
    expect(projectBundleRecords(i)).toEqual({ status: 'unsupported', code: 'known_secret_present' })
    expect(i.records[0].bytes).toEqual(before)
    i.mode = { kind: 'private-backup', rawArchive: 'omit', acknowledgment: 'sensitive-unencrypted' }
    const r = projectBundleRecords(i)
    expect(r.status).toBe('limited')
    if (r.status === 'limited')
      expect(r.payloads.find((p) => p.path.endsWith('f1.md'))!.bytes).toEqual(before)
  })
  it('private backup never implicitly includes raw/config/credentials or advertises anonymity', () => {
    const i = base()
    i.mode = { kind: 'private-backup', rawArchive: 'omit', acknowledgment: 'sensitive-unencrypted' }
    i.config = { incognito: true, apiKey: 'CREDENTIAL_' + 'SENTINEL', hookConfig: 'HOOK_SENTINEL' }
    const r = projectBundleRecords(i)
    expect(r.status).toBe('limited')
    if (r.status === 'limited') {
      expect(Buffer.concat(r.payloads.map((p) => Buffer.from(p.bytes))).toString()).not.toMatch(
        /CREDENTIAL_SENTINEL|HOOK_SENTINEL/,
      )
      expect(r.manifest.warnings).toContain('sensitive-unencrypted-not-anonymous')
    }
    i.mode = { ...i.mode, rawArchive: 'include' } as unknown as BundleProjectionInput['mode']
    expect(projectBundleRecords(i).status).toBe('unsupported')
  })
  it('omits receipts without treating historical proof as current authority', () => {
    const i = base()
    i.config = {
      incognito: false,
      ownerPrivacy: {
        ...privacy(),
        receipts: [
          {
            operationId: 'pop_' + 'b'.repeat(32),
            previewDigest: 'c'.repeat(64),
            fromRevision: 'prv_' + 'd'.repeat(64),
            toRevision: 'prv_' + 'e'.repeat(64),
            committedAt: '2020-01-01T00:00:00.000Z',
          },
        ],
      },
    }
    const r = projectBundleRecords(i)
    if (r.status !== 'limited') throw new Error('expected positive projection')
    expect(r.manifest.omissions).toContain('privacy-receipts')
    expect(r.manifest.suppression.freshness).toBe('unknown')
    expect(Buffer.concat(r.payloads.map((p) => Buffer.from(p.bytes))).toString()).not.toContain(
      'pop_' + 'b'.repeat(32),
    )
  })
  it('requires a nonempty fact set and never evaluates config getters', () => {
    const i = base()
    i.records = []
    expect(projectBundleRecords(i).status).toBe('unsupported')
    let called = false
    const j = base()
    j.config = {
      get incognito() {
        called = true
        return true
      },
    }
    expect(projectBundleRecords(j).status).toBe('corrupt')
    expect(called).toBe(false)
  })
  it('fails closed on pathological portable scan tokens without truncation', () => {
    const i = base()
    i.records[0].bytes = bytes(fact('f1', '', 'a'.repeat(1025)))
    expect(projectBundleRecords(i)).toEqual({ status: 'unsupported', code: 'content_scan_limit' })
  })

  it('preserves superseded metadata while leaving source-control suppression unknown', () => {
    const i = base()
    i.records[0].bytes = bytes(fact('f1', 'invalidatedAt: "2020-01-01T00:00:00.000Z"\n'))
    const r = projectBundleRecords(i)
    if (r.status !== 'limited') throw new Error('expected supported historical metadata')
    expect(r.records[0]).toMatchObject({
      stateAtSnapshot: 'historical',
      lifecycleAtSnapshot: 'superseded',
      sourceControlStatus: 'unknown',
      eligibility: 'inspect-only',
    })
    i.lifecycle = { schemaVersion: 1, suppressedClaims: { f1: { projectId: 'explicit:example' } } }
    expect(projectBundleRecords(i)).toEqual({
      status: 'unsupported',
      code: 'control_closure_unsupported',
    })
  })
})
