// Source authored before implementation. ALL CASES UNEXECUTED under C3 admission.

import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  buildBundleManifest,
  bundleBytes,
  encodeBundleManifest,
  parseBundleManifest,
  verifyBundlePayloads,
} from '../../src/store/wallet-bundle.js'
import type { BundleBuildInput, BundleFileInput } from '../../src/store/wallet-bundle-types.js'
import { BUNDLE_LIMITS } from '../../src/store/wallet-bundle-types.js'

const bytes = (s: string) => new Uint8Array(Buffer.from(s))
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const snapshot = { id: 'snapshot_1', at: '2026-10-14T06:30:00.000Z', walletId: 'wallet_1' }
const row = (id = 'a', body = 'abc'): BundleFileInput => ({
  path: `data/facts/${id}.md`,
  role: 'fact',
  id,
  revision: hash(body),
  bytes: bytes(body),
  requiredRefs: [],
})
const input = (payloads = [row()]): BundleBuildInput => ({
  mode: { kind: 'portable', rawArchive: 'omit' },
  snapshot,
  privacyRevision: null,
  payloads,
})
const raw = (value: unknown) => bytes(JSON.stringify(value))

describe('directory bundle integrity (not canonical/restore authority)', () => {
  it('round trips a nonempty provided set with fixed truthful boundaries', () => {
    const manifest = buildBundleManifest(input())
    const encoded = encodeBundleManifest(manifest)
    expect(parseBundleManifest(encoded)).toEqual(manifest)
    expect(verifyBundlePayloads(encoded, [{ path: row().path, bytes: row().bytes }])).toEqual({
      status: 'intact-provided-set',
      authority: 'none',
      completeWallet: false,
      semanticComplete: false,
      deletionFreshness: 'unknown',
      restoreEligible: false,
      files: 1,
      bytes: 3,
    })
  })
  it('sorts files deterministically, without normalizing exact IDs or bytes', () => {
    const a = encodeBundleManifest(buildBundleManifest(input([row('z'), row('a', 'é')])))
    const b = encodeBundleManifest(buildBundleManifest(input([row('a', 'é'), row('z')])))
    expect(a).toEqual(b)
    expect(parseBundleManifest(a).counts.bytes).toBe(5)
  })
  it('uses the exact supplied byte view, not the complete backing buffer', () => {
    const storage = bytes('XabcY')
    const record = { ...row(), bytes: storage.subarray(1, 4) }
    expect(buildBundleManifest(input([record])).entries[0].sha256).toBe(hash('abc'))
  })
  it('rejects empty sets, excess count and per-file/aggregate byte bounds', () => {
    expect(() => buildBundleManifest(input([]))).toThrow()
    expect(() =>
      buildBundleManifest(input(Array.from({ length: 129 }, (_, i) => row('f' + i)))),
    ).toThrow()
    expect(() =>
      buildBundleManifest(
        input([{ ...row(), bytes: new Uint8Array(BUNDLE_LIMITS.fileBytes + 1) }]),
      ),
    ).toThrow()
    const large = Array.from({ length: 33 }, (_, i) => ({
      ...row('f' + i),
      bytes: new Uint8Array(BUNDLE_LIMITS.fileBytes),
    }))
    expect(() => buildBundleManifest(input(large))).toThrow()
  })
  it.each([
    '../a',
    '/tmp/a',
    'data/facts/../a.md',
    'data\\facts\\a.md',
    'data/facts/%2e.md',
    '.wallet-write.lock',
    'config.yaml',
    'data/facts/a.md/',
    'data/facts/a.md\0',
    'C:/a',
  ])('rejects unsafe path %s', (path) => {
    expect(() => buildBundleManifest(input([{ ...row(), path }]))).toThrow()
  })
  it('rejects duplicate paths, case aliases, duplicate IDs and ID byte conflicts', () => {
    for (const files of [
      [row(), row()],
      [row(), row('a', 'xyz')],
      [row('A'), row('a')],
    ]) {
      expect(() => buildBundleManifest(input(files))).toThrow()
    }
  })
  it('requires every exact required ref and rejects ambiguous/self refs', () => {
    const a = {
      ...row('a'),
      requiredRefs: [{ role: 'fact' as const, id: 'b', revision: hash('abc') }],
    }
    expect(buildBundleManifest(input([a, row('b')])).counts.files).toBe(2)
    expect(() => buildBundleManifest(input([a]))).toThrow()
    expect(() => buildBundleManifest(input([a, row('b', 'wrong')]))).toThrow()
    expect(() =>
      buildBundleManifest(
        input([{ ...row(), requiredRefs: [{ role: 'fact', id: 'a', revision: hash('abc') }] }]),
      ),
    ).toThrow()
  })
  it('rejects malformed/unknown manifest schema and caller authority assertions', () => {
    const m = buildBundleManifest(input())
    for (const change of [
      { formatVersion: 2 },
      { minimumReaderVersion: 2 },
      { authority: true },
      { completeWallet: true },
      { counts: { files: 1, bytes: -1 } },
      { suppression: { freshness: 'current', state: 'not-carried' } },
    ]) {
      expect(() => parseBundleManifest(raw({ ...m, ...change }))).toThrow()
    }
    expect(() =>
      encodeBundleManifest({ ...m, entries: [{ ...m.entries[0], role: 'sqlite' }] }),
    ).toThrow()
    expect(() =>
      encodeBundleManifest({ ...m, entries: [{ ...m.entries[0], sha256: 'A'.repeat(64) }] }),
    ).toThrow()
  })
  it('rejects noncanonical/duplicate-key JSON, invalid UTF8 and oversize manifest', () => {
    const text = Buffer.from(encodeBundleManifest(buildBundleManifest(input()))).toString()
    expect(() => parseBundleManifest(bytes(text.replace('{', '{"formatVersion":2,')))).toThrow()
    expect(() => parseBundleManifest(bytes(' ' + text))).toThrow()
    expect(() => parseBundleManifest(new Uint8Array([0xc3, 0x28]))).toThrow()
    expect(() => parseBundleManifest(new Uint8Array(BUNDLE_LIMITS.manifestBytes + 1))).toThrow()
  })
  it('rejects missing, extra, duplicate, changed and length-mismatched bytes', () => {
    const m = encodeBundleManifest(buildBundleManifest(input()))
    for (const set of [
      [],
      [row(), row()],
      [{ path: row().path, bytes: bytes('abd') }],
      [{ path: row().path, bytes: bytes('abcd') }],
      [row(), row('b')],
    ]) {
      expect(() =>
        verifyBundlePayloads(
          m,
          set.map(({ path, bytes: b }) => ({ path, bytes: b })),
        ),
      ).toThrow()
    }
  })
  it('requires explicit private-backup sensitivity; raw inclusion unsupported', () => {
    expect(() =>
      buildBundleManifest({
        ...input(),
        mode: { kind: 'private-backup', rawArchive: 'omit' },
      } as BundleBuildInput),
    ).toThrow()
    const mode = {
      kind: 'private-backup',
      rawArchive: 'omit',
      acknowledgment: 'sensitive-unencrypted',
    } as const
    expect(buildBundleManifest({ ...input(), mode }).mode).toEqual(mode)
    expect(() =>
      buildBundleManifest({
        ...input(),
        mode: { ...mode, rawArchive: 'include' },
      } as unknown as BundleBuildInput),
    ).toThrow()
  })
  it('does not evaluate getters or accept shared mutable bytes', () => {
    let calls = 0
    const m = buildBundleManifest(input())
    Object.defineProperty(m, 'authority', {
      enumerable: true,
      get() {
        calls++
        return true
      },
    })
    expect(() => encodeBundleManifest(m)).toThrow()
    expect(calls).toBe(0)
    expect(() =>
      buildBundleManifest(input([{ ...row(), bytes: new Uint8Array(new SharedArrayBuffer(3)) }])),
    ).toThrow()
  })
  it('rejects ref overflow, unsafe counts and manifest metadata extensions', () => {
    const refs = Array.from({ length: 17 }, (_, i) => ({
      role: 'fact' as const,
      id: 'b' + i,
      revision: hash('abc'),
    }))
    expect(() => buildBundleManifest(input([{ ...row(), requiredRefs: refs }]))).toThrow()
    const m = buildBundleManifest(input())
    for (const bytes of [Number.MAX_SAFE_INTEGER + 1, Infinity, 0.5, -1]) {
      expect(() => encodeBundleManifest({ ...m, counts: { files: 1, bytes } })).toThrow()
    }
    expect(() =>
      encodeBundleManifest({ ...m, snapshot: { ...m.snapshot, currentReceipt: true } }),
    ).toThrow()
    expect(() =>
      encodeBundleManifest({ ...m, canonicalSchemas: { fact: 2, privacy: 1 } }),
    ).toThrow()
    expect(() => encodeBundleManifest({ ...m, omissions: [] })).toThrow()
  })
  it('does not alias manifest metadata back into caller inputs', () => {
    const source = input()
    const m = buildBundleManifest(source)
    m.snapshot.id = 'changed'
    m.entries[0].requiredRefs.push({ role: 'fact', id: 'not-input', revision: hash('abc') })
    expect(source.snapshot.id).toBe('snapshot_1')
    expect(source.payloads[0].requiredRefs).toEqual([])
  })

  it('rejects trailing-newline IDs and digests rather than accepting dollar-anchor suffixes', () => {
    expect(() => buildBundleManifest(input([row('a\n')]))).toThrow()
    const m = buildBundleManifest(input())
    expect(() =>
      encodeBundleManifest({
        ...m,
        entries: [{ ...m.entries[0], revision: hash('abc') + '\n', sha256: hash('abc') + '\n' }],
      }),
    ).toThrow()
  })
})

// Prospective R1 regressions: assert desired behavior, not the saved reviewer defect.
describe('intrinsic byte-view admission', () => {
  it('rejects actual shared backing even when an own buffer data property hides it', () => {
    const shared = new Uint8Array(new SharedArrayBuffer(3))
    shared.set(bytes('abc'))
    Object.defineProperty(shared, 'buffer', { value: new ArrayBuffer(3) })
    expect(() => bundleBytes(shared)).toThrow()
    expect(() => buildBundleManifest(input([{ ...row(), bytes: shared }]))).toThrow()
  })
  it('rejects shared backing even when its prototype impersonates ArrayBuffer', () => {
    const backing = new SharedArrayBuffer(3)
    const shared = new Uint8Array(backing)
    Object.setPrototypeOf(backing, ArrayBuffer.prototype)
    expect(() => bundleBytes(shared)).toThrow()
  })
  it.each([
    'Uint8Array',
    'Buffer',
  ] as const)('bounds actual %s bytes before copying despite an own byteLength data shadow', (kind) => {
    const value =
      kind === 'Buffer'
        ? Buffer.alloc(BUNDLE_LIMITS.fileBytes + 1)
        : new Uint8Array(BUNDLE_LIMITS.fileBytes + 1)
    Object.defineProperty(value, 'byteLength', { value: 0 })
    expect(() => bundleBytes(value)).toThrow()
    const small = bytes('abc')
    Object.defineProperty(small, 'byteLength', { value: 0 })
    expect(() => bundleBytes(small, 2)).toThrow()
  })
  it.each([
    'Uint8Array',
    'Buffer',
  ] as const)('never invokes own %s accessors or iterator while admitting and copying actual bytes', (kind) => {
    const storage = kind === 'Buffer' ? Buffer.from('XabcY') : bytes('XabcY')
    const view = storage.subarray(1, 4)
    let calls = 0
    for (const key of [
      'buffer',
      'byteLength',
      'byteOffset',
      'length',
      'constructor',
      Symbol.iterator,
    ]) {
      Object.defineProperty(view, key, {
        get() {
          calls++
          throw new Error('caller accessor must not execute')
        },
      })
    }
    const copy = bundleBytes(view)
    expect(copy).toEqual(bytes('abc'))
    expect(buildBundleManifest(input([{ ...row(), bytes: view }])).entries[0].sha256).toBe(
      hash('abc'),
    )
    expect(calls).toBe(0)
    storage[1] = 120
    expect(copy).toEqual(bytes('abc'))
    copy[1] = 121
    expect(storage[2]).toBe(98)
  })
  it.each([
    'Uint8Array',
    'Buffer',
  ] as const)('preserves legitimate %s offset views and private copies at the exact bound', (kind) => {
    const storage = kind === 'Buffer' ? Buffer.from('XabcY') : bytes('XabcY')
    const view = storage.subarray(1, 4)
    const copy = bundleBytes(view, 3)
    expect(Object.getPrototypeOf(copy)).toBe(Uint8Array.prototype)
    expect(copy).toEqual(bytes('abc'))
    expect(copy.buffer).not.toBe(storage.buffer)
    storage.fill(0)
    expect(copy).toEqual(bytes('abc'))
    copy.fill(1)
    expect([...storage]).toEqual([0, 0, 0, 0, 0])
  })
  it('uses actual offset and length despite misleading own data properties', () => {
    const view = bytes('XabcY').subarray(1, 4)
    Object.defineProperties(view, {
      buffer: { value: new SharedArrayBuffer(1) },
      byteOffset: { value: 0 },
      byteLength: { value: BUNDLE_LIMITS.fileBytes + 1 },
      length: { value: 100 },
    })
    expect(bundleBytes(view, 3)).toEqual(bytes('abc'))
  })
  it('rejects out-of-bounds resizable views while retaining valid resizable and empty views', () => {
    // Node22 supports resizable buffers; the repository still targets ES2022 library types.
    const ResizableBuffer = ArrayBuffer as unknown as {
      new (
        length: number,
        options: { maxByteLength: number },
      ): ArrayBuffer & {
        resize(length: number): void
      }
    }
    const backing = new ResizableBuffer(5, { maxByteLength: 10 })
    const view = new Uint8Array(backing, 1, 3)
    view.set(bytes('abc'))
    expect(bundleBytes(view, 3)).toEqual(bytes('abc'))
    backing.resize(2)
    expect(() => bundleBytes(view)).toThrow()
    expect(bundleBytes(new Uint8Array(backing, 0, 0), 0)).toEqual(new Uint8Array(0))
  })
  it('rejects detached views instead of accepting their zero intrinsic length', () => {
    const backing = new ArrayBuffer(3)
    const value = new Uint8Array(backing)
    structuredClone(backing, { transfer: [backing] })
    expect(() => bundleBytes(value)).toThrow()
  })
  it('rejects forged brands, proxies and subclasses without widening admitted prototypes', () => {
    class OtherBytes extends Uint8Array {}
    for (const value of [
      Object.create(Uint8Array.prototype),
      new Proxy(bytes('abc'), {}),
      new OtherBytes(3),
    ]) {
      expect(() => bundleBytes(value)).toThrow()
    }
    expect(bundleBytes(new Uint8Array(0), 0)).toEqual(new Uint8Array(0))
  })
})
