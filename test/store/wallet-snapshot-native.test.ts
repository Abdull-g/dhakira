import { describe, expect, it } from 'vitest'
import { normalizeExportRequest, PORTABILITY_LIMITS } from '../../src/store/wallet-portability.js'
import { encodeCanonicalSnapshotV2 } from '../../src/store/wallet-snapshot.js'
import {
  assembleNativeSnapshotSource,
  NATIVE_SNAPSHOT_LIMITS,
  NATIVE_SOURCE_CAPS,
  type NativeSourceEntry,
  nativeSnapshotDiskLayout,
  nativeSnapshotReceipt,
  normalizeNativeSnapshotExport,
  normalizeNativeSnapshotVerify,
  projectNativeSnapshotSource,
  selectNativeSnapshotEntries,
  verifyNativeSnapshotFiles,
} from '../../src/store/wallet-snapshot-native.js'
import { SNAPSHOT_LIMITS, SOURCE_ROLES } from '../../src/store/wallet-snapshot-types.js'

const portable = { kind: 'portable', rawArchive: 'omit' } as const
const backup = {
  kind: 'private-backup',
  rawArchive: 'include',
  acknowledgment: 'sensitive-unencrypted',
  rawAcknowledgment: 'include-retained-raw',
} as const
const snapshot = {
  id: 's_' + '1'.repeat(32),
  at: '2026-11-02T00:00:00.000Z',
  sourceWalletId: null,
  originKey: 'snapshot:s_' + '1'.repeat(32),
}
const body = (s: string) => new TextEncoder().encode(s)
const file = (path: string): NativeSourceEntry => ({ path, kind: 'file' })
const dir = (path: string): NativeSourceEntry => ({ path, kind: 'directory' })
const metadata = [dir('memories'), file('memories/f1.md')]
const fact = () => ({
  path: 'memories/f1.md',
  bytes: body(
    '---\nid: f1\nprojectId: explicit:demo\ncreatedAt: 2026-11-02T00:00:00.000Z\ninvalidatedAt: null\n---\nA retained decision.\n',
  ),
})
const options = () => ({
  destination: { parentDir: '/private/out', name: 'snapshot' },
  mode: portable,
})
function projected() {
  const result = projectNativeSnapshotSource(
    assembleNativeSnapshotSource(metadata, [fact()], snapshot, portable),
  )
  expect(result.status).toBe('ready')
  if (result.status !== 'ready') throw new Error('projection refused')
  return result
}
describe('native snapshot pure adapter (no runtime evaluation)', () => {
  it('copies descriptor-only requests and requires both raw acknowledgments', () => {
    const o = options(),
      normalized = normalizeNativeSnapshotExport('/private/source', o)
    o.destination.name = 'changed'
    expect(normalized.destination.name).toBe('snapshot')
    expect(Object.isFrozen(normalized.destination)).toBe(true)
    expect(
      normalizeNativeSnapshotExport('/private/source', { ...options(), mode: backup }).mode,
    ).toEqual(backup)
    for (const key of ['acknowledgment', 'rawAcknowledgment']) {
      const incomplete = { ...backup } as Record<string, unknown>
      delete incomplete[key]
      expect(() =>
        normalizeNativeSnapshotExport('/source', { ...options(), mode: incomplete }),
      ).toThrow()
    }
    let gets = 0
    expect(() =>
      normalizeNativeSnapshotExport('/source', {
        ...options(),
        get mode() {
          gets++
          return portable
        },
      }),
    ).toThrow()
    expect(() =>
      normalizeNativeSnapshotExport('/source', { ...options(), callback: () => {} }),
    ).toThrow()
    expect(gets).toBe(0)
    expect(() => normalizeNativeSnapshotVerify('/a/../b')).toThrow()
    expect(() => normalizeNativeSnapshotVerify('/bundle', { waitMs: 0 })).toThrow()
  })
  it('selects all twelve source families and only recognized metadata omissions', () => {
    const roots = [
      'memories',
      'turns',
      'conversations',
      'sources',
      'sources/capture-plans',
      'sources/captures',
      '.lifecycle',
      '.lifecycle/operations',
      '.automatic-lineage',
      '.automatic-lineage/sources',
      '.extraction-journal',
      'projects',
      '.wallet-runtime-lease',
    ].map(dir)
    const canonical = [
      'sources/capture-plans/a.json',
      'sources/captures/a.json',
      'turns/a.md',
      'conversations/a.md',
      'memories/a.md',
      '.extraction-journal/a.json',
      '.lifecycle/operations/a.json',
      '.lifecycle/state.json',
      '.lifecycle/policy.json',
      '.automatic-lineage/registry.json',
      '.automatic-lineage/sources/a.json',
      '.extraction-state.json',
    ].map(file)
    const rows = selectNativeSnapshotEntries([
      ...roots,
      ...canonical,
      ...[
        'config.yaml',
        'wallet.sqlite',
        'profile.md',
        'projects/demo.md',
        '.first-injection-done',
        '.wallet-runtime.lock',
        '.wallet-runtime-lease/owner.sqlite',
      ].map(file),
    ])
    expect(
      new Set(
        rows.filter((r) => (SOURCE_ROLES as readonly string[]).includes(r.role)).map((r) => r.role),
      ),
    ).toEqual(new Set(SOURCE_ROLES))
    expect(rows.filter((r) => r.role === 'runtime').every((r) => r.maxBytes === 0)).toBe(true)
  })
  it('refuses staging, unknown and imported history without treating them as caches', () => {
    for (const p of [
      '.portability',
      '.wallet-write.lock',
      '.wallet-runtime.recovery',
      'logs',
      'cache',
      'unknown',
      'memories/.atomic-' + '1'.repeat(24),
    ]) {
      expect(() => selectNativeSnapshotEntries([dir('memories'), file(p)])).toThrow()
    }
    expect(() => selectNativeSnapshotEntries([file('memories/f1.md')])).toThrow()
    expect(() => selectNativeSnapshotEntries([dir('memories'), dir('memories/a.md')])).toThrow()
  })
  it('bounds aliases, depth, populations and role bytes with two-cut read allowance', () => {
    for (const p of [
      'memories/F1.md',
      'memories/../f2.md',
      'memories/' + 'a/'.repeat(8) + 'f.md',
      'memories/' + 'a'.repeat(513) + '.md',
    ]) {
      expect(() => selectNativeSnapshotEntries([...metadata, file(p)])).toThrow()
    }
    expect(() =>
      selectNativeSnapshotEntries([
        dir('memories'),
        ...Array.from({ length: SNAPSHOT_LIMITS.artifacts + 1 }, (_, i) =>
          file('memories/f' + i + '.md'),
        ),
      ]),
    ).toThrow()
    expect(() =>
      assembleNativeSnapshotSource(
        metadata,
        [{ path: 'memories/f1.md', bytes: new Uint8Array(NATIVE_SOURCE_CAPS.fact + 1) }],
        snapshot,
        portable,
      ),
    ).toThrow()
    expect(NATIVE_SNAPSHOT_LIMITS.readBytes).toBeGreaterThan(
      3 * SNAPSHOT_LIMITS.totalBytes + SNAPSHOT_LIMITS.manifestBytes,
    )
    expect(NATIVE_SNAPSHOT_LIMITS.observations).toBeGreaterThan(
      2 * NATIVE_SNAPSHOT_LIMITS.entries + SNAPSHOT_LIMITS.blobs,
    )
    expect(Object.isFrozen(NATIVE_SNAPSHOT_LIMITS)).toBe(true)
  })
  it('assembles nonempty originals, copies bytes and omits credential-bearing config', () => {
    const f = fact(),
      input = assembleNativeSnapshotSource(
        [...metadata, file('config.yaml')],
        [
          f,
          {
            path: 'config.yaml',
            bytes: body('incognito: true\nextraction:\n  apiKey: SYNTHETIC_CONFIG_VALUE\n'),
          },
        ],
        snapshot,
        portable,
      )
    f.bytes.fill(0)
    expect(input.sourceHashes).toHaveLength(2)
    const result = projectNativeSnapshotSource(input)
    expect(result.status).toBe('ready')
    if (result.status !== 'ready') throw new Error('projection refused')
    expect(result.snapshot.privacy.sourcePaused).toBe(true)
    expect(JSON.stringify(result.snapshot)).not.toContain('SYNTHETIC_CONFIG_VALUE')
    expect(result.snapshot.records).toHaveLength(1)
    expect(() => assembleNativeSnapshotSource(metadata, [], snapshot, portable)).toThrow()
    expect(() =>
      assembleNativeSnapshotSource(metadata, [fact(), fact()], snapshot, portable),
    ).toThrow()
  })
  it('derives exact v2 disk blobs and rejects missing/extra payloads through accepted verification', () => {
    const r = projected(),
      wire = encodeCanonicalSnapshotV2(r.snapshot),
      layout = nativeSnapshotDiskLayout(wire)
    expect(layout.payloads.map((p) => p.path)).toEqual(r.payloads.map((p) => p.path))
    expect(layout.payloads.every((p) => /^blobs\/[a-f0-9]{64}\.bin$/.test(p.path))).toBe(true)
    expect(verifyNativeSnapshotFiles(wire, r.payloads).status).toBe('intact-closed-supplied-set')
    expect(verifyNativeSnapshotFiles(wire, []).status).not.toBe('intact-closed-supplied-set')
    expect(
      verifyNativeSnapshotFiles(wire, [...r.payloads, { path: 'data/extra', bytes: body('extra') }])
        .status,
    ).not.toBe('intact-closed-supplied-set')
    expect(() => nativeSnapshotDiskLayout(body('{}'))).toThrow()
    const mismatch = structuredClone(r.snapshot)
    mismatch.counts.bytes++
    const mismatchedWire = encodeCanonicalSnapshotV2(mismatch)
    expect(() => nativeSnapshotDiskLayout(mismatchedWire)).toThrow()
    const duplicated = structuredClone(r.snapshot)
    duplicated.blobs.push({ ...duplicated.blobs[0], bytes: duplicated.blobs[0].bytes + 1 })
    const duplicateWire = encodeCanonicalSnapshotV2(duplicated)
    expect(() => nativeSnapshotDiskLayout(duplicateWire)).toThrow()
    const oversized = structuredClone(r.snapshot)
    oversized.blobs = Array.from({ length: 6 }, (_, i) => ({
      sha256: String(i).repeat(64),
      bytes: SNAPSHOT_LIMITS.plan,
    }))
    const oversizedWire = encodeCanonicalSnapshotV2(oversized)
    expect(() => nativeSnapshotDiskLayout(oversizedWire)).toThrow()
  })
  it('enforces operation-specific success, closure and release without authority promotion', () => {
    const success = {
      operation: 'export-canonical-snapshot',
      operationId: 'op_' + 'a'.repeat(32),
      outcome: 'exported',
      stage: 'closed',
      code: 'canonical-snapshot-exported',
      sourceEnumeration: 'held-two-cut',
      publication: 'verified-visible',
      durability: 'directory-sync-confirmed',
      release: 'complete',
      resources: 'closed',
      remainder: 'none',
      files: 2,
    }
    expect(nativeSnapshotReceipt(success)).toMatchObject({
      authority: 'none',
      completeWallet: false,
      restore: 'fresh-paused-plan-only',
    })
    for (const delta of [
      { resources: 'pending' },
      { release: 'unconfirmed' },
      { sourceEnumeration: 'unproven' },
      { publication: 'rename-unconfirmed' },
      { authority: 'yes' },
      { outcome: 'verified' },
      { files: 0 },
    ])
      expect(() => nativeSnapshotReceipt({ ...success, ...delta })).toThrow()
    const verified = {
      ...success,
      operation: 'verify-canonical-snapshot',
      outcome: 'verified',
      code: 'supplied-set-intact',
      sourceEnumeration: 'not-applicable',
      publication: 'none',
      durability: 'not-applicable',
      release: 'not-applicable',
    }
    expect(nativeSnapshotReceipt(verified).sourceEnumeration).toBe('not-applicable')
    expect(() =>
      nativeSnapshotReceipt({ ...verified, sourceEnumeration: 'held-two-cut' }),
    ).toThrow()
  })
  it('keeps legacy mode, limits and claims separate from v2', () => {
    expect(PORTABILITY_LIMITS.readBytes).toBe(8 * 1024 * 1024)
    expect(PORTABILITY_LIMITS.facts).toBe(127)
    expect(() => normalizeExportRequest('/source', { ...options(), mode: backup })).toThrow()
    expect(normalizeNativeSnapshotExport('/source', { ...options(), mode: backup }).operation).toBe(
      'export-canonical-snapshot',
    )
    expect(normalizeNativeSnapshotVerify('/bundle').operation).toBe('verify-canonical-snapshot')
    expect(NATIVE_SNAPSHOT_LIMITS.manifestBytes).toBe(SNAPSHOT_LIMITS.manifestBytes)
  })
})

describe('native wiring data obligations', () => {
  it('requires original raw bytes before portable omission and carries them only with both acknowledgments', () => {
    const meta = [dir('conversations'), file('conversations/a.md')]
    const original = {
      path: 'conversations/a.md',
      bytes: body('---\nid: a\nprojectId: explicit:demo\n---\nRAW_SYNTHETIC_HISTORY\n'),
    }
    expect(() => assembleNativeSnapshotSource(meta, [], snapshot, portable)).toThrow()
    const portableSet = assembleNativeSnapshotSource(meta, [original], snapshot, portable)
    expect(portableSet.source.artifacts.archive[0].bytes).toEqual(original.bytes)
    const omitted = projectNativeSnapshotSource(portableSet)
    expect(omitted.status).toBe('ready')
    if (omitted.status !== 'ready') throw new Error('refused')
    expect(omitted.snapshot.legacyArchives[0].body.state).toBe('omitted')
    expect(
      omitted.payloads.some((p) =>
        new TextDecoder().decode(p.bytes).includes('RAW_SYNTHETIC_HISTORY'),
      ),
    ).toBe(false)
    const retained = projectNativeSnapshotSource(
      assembleNativeSnapshotSource(meta, [original], snapshot, backup),
    )
    expect(retained.status).toBe('ready')
    if (retained.status !== 'ready') throw new Error('refused')
    expect(retained.snapshot.legacyArchives[0].body.state).toBe('included')
    expect(
      retained.payloads.some((p) =>
        new TextDecoder().decode(p.bytes).includes('RAW_SYNTHETIC_HISTORY'),
      ),
    ).toBe(true)
    const malformed = projectNativeSnapshotSource(
      assembleNativeSnapshotSource(
        meta,
        [{ path: original.path, bytes: body('not a canonical archive') }],
        snapshot,
        portable,
      ),
    )
    expect(malformed.status).not.toBe('ready')
  })
  it('rejects aggregate original-byte overflow before projection even with shared caller buffers', () => {
    const rows = Array.from({ length: 129 }, (_, i) => file('memories/f' + i + '.md'))
    const one = new Uint8Array(SNAPSHOT_LIMITS.record)
    expect(() =>
      assembleNativeSnapshotSource(
        [dir('memories'), ...rows],
        rows.map((r) => ({ path: r.path, bytes: one })),
        snapshot,
        portable,
      ),
    ).toThrow('limit_exceeded')
  })
  it('represents real seal, mkdir uncertainty and release failure without successful receipt promotion', () => {
    const blocked = {
      operation: 'export-canonical-snapshot',
      operationId: 'op_' + 'a'.repeat(32),
      outcome: 'blocked',
      stage: 'release-unconfirmed',
      code: 'release-unconfirmed',
      sourceEnumeration: 'held-two-cut',
      publication: 'verified-visible',
      durability: 'directory-sync-confirmed',
      release: 'unconfirmed',
      resources: 'closed',
      remainder: 'private-envelope-retained',
      files: 2,
    }
    expect(nativeSnapshotReceipt(blocked).outcome).toBe('blocked')
    expect(() =>
      nativeSnapshotReceipt({
        ...blocked,
        outcome: 'exported',
        code: 'canonical-snapshot-exported',
      }),
    ).toThrow()
    expect(
      nativeSnapshotReceipt({
        ...blocked,
        stage: 'destination-create',
        code: 'io-unconfirmed',
        publication: 'none',
        durability: 'not-applicable',
        sourceEnumeration: 'unproven',
        resources: 'unconfirmed',
        release: 'not-attempted',
        remainder: 'unknown',
        files: 0,
      }).remainder,
    ).toBe('unknown')
    for (const stage of ['sealing', 'finalizing'])
      expect(
        nativeSnapshotReceipt({ ...blocked, stage, code: 'lifetime-unconfirmed' }).authority,
      ).toBe('none')
  })
})
