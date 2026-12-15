import { describe, expect, it } from 'vitest'
import { projectBundleRecords } from '../../src/store/wallet-bundle-projection.js'
import {
  fixedBundleLayout,
  normalizeExportRequest,
  normalizeVerifyRequest,
  PORTABILITY_LIMITS,
  parseSourcePrivacy,
  portabilityReceipt,
  selectSourceFacts,
  selectSourceLayout,
} from '../../src/store/wallet-portability.js'

const mode = { kind: 'portable', rawArchive: 'omit' } as const
const options = () => ({
  destination: { parentDir: '/private/export', name: 'snapshot' },
  mode,
})
const bytes = (s: string) => new Uint8Array(Buffer.from(s))
describe('fixed pure portability boundary (no runtime import)', () => {
  it('copies and freezes primitive request data', () => {
    const o = options()
    const n = normalizeExportRequest('/private/source', o)
    o.destination.name = 'later'
    expect(n.destination.name).toBe('snapshot')
    expect(Object.isFrozen(n)).toBe(true)
    expect(n.waitMs).toBe(30000)
  })
  it('never invokes input getters and rejects symbols/nonenumerable fields', () => {
    let gets = 0
    const o = {
      get destination() {
        gets++
        return {}
      },
      mode,
    }
    expect(() => normalizeExportRequest('/source', o)).toThrow()
    expect(gets).toBe(0)
    for (const v of [
      { ...options(), [Symbol('x')]: 1 },
      Object.defineProperty(options(), 'x', { value: 1 }),
    ])
      expect(() => normalizeExportRequest('/source', v)).toThrow()
  })
  it.each([
    'runtime',
    'callback',
    'receipt',
    'snapshot',
    'config',
    'closed',
    'limits',
  ])('rejects extra authority input %s', (key) => {
    expect(() => normalizeExportRequest('/source', { ...options(), [key]: {} })).toThrow()
  })
  it.each([
    'relative',
    '/a/../b',
    '/a//b',
    '/a/',
    '/a\0b',
    '/.wallet-runtime-lease/x',
  ])('denies noncanonical/control paths %s', (path) => {
    expect(() => normalizeVerifyRequest(path, {})).toThrow()
  })
  it.each([0, 300001, 1.1, NaN, Infinity, '30'])('denies invalid observer wait %s', (waitMs) => {
    expect(() => normalizeVerifyRequest('/bundle', { waitMs })).toThrow()
  })
  it('bounds exact paths/names and supports acknowledged backup omission only', () => {
    expect(() => normalizeExportRequest('/' + 'x'.repeat(4096), options())).toThrow()
    for (const name of ['..', 'a.b', '.stage_x', 'wallet.sqlite', 'x'.repeat(65)])
      expect(() =>
        normalizeExportRequest('/source', {
          ...options(),
          destination: { parentDir: '/out', name },
        }),
      ).toThrow()
    expect(
      normalizeExportRequest('/source', {
        ...options(),
        mode: {
          kind: 'private-backup',
          rawArchive: 'omit',
          acknowledgment: 'sensitive-unencrypted',
        },
      }).mode.kind,
    ).toBe('private-backup')
    expect(() =>
      normalizeExportRequest('/source', {
        ...options(),
        mode: { kind: 'private-backup', rawArchive: 'include' },
      }),
    ).toThrow()
  })
  it('accepts only exact standalone source names and nonempty1..127 facts', () => {
    expect(
      selectSourceLayout([
        'memories',
        'config.yaml',
        '.wallet-runtime.lock',
        '.wallet-runtime-lease',
        'wallet.sqlite',
      ]),
    ).toEqual({ config: true, caches: ['wallet.sqlite'] })
    expect(selectSourceFacts(['f1.md', 'f2.md'])).toEqual(['f1', 'f2'])
    expect(selectSourceFacts(Array.from({ length: 127 }, (_, i) => 'f' + i + '.md')).length).toBe(
      127,
    )
    for (const names of [
      [],
      ['A.md', 'a.md'],
      ['a.MD'],
      ['.x.md'],
      ['dir'],
      Array.from({ length: 128 }, (_, i) => 'f' + i + '.md'),
    ])
      expect(() => selectSourceFacts(names)).toThrow()
  })
  it.each([
    'sources',
    '.lifecycle',
    '.automatic-lineage',
    'plans',
    'turns',
    'grants.json',
    'suppression.json',
    'journals',
    '.wallet-write.lock',
    'unknown',
  ])('rejects unsupported root %s before projection', (name) => {
    expect(() => selectSourceLayout(['memories', name])).toThrow()
  })
  it('parses actual legacy absence/default and never carries ordinary secrets', () => {
    expect(parseSourcePrivacy(null)).toEqual({ incognito: false })
    expect(
      parseSourcePrivacy(
        bytes(
          'tools:\n - name: test\n   provider: openai\n   apiKey: secret-sentinel\n   baseUrl: env:URL\n',
        ),
      ),
    ).toEqual({ incognito: false })
    expect(parseSourcePrivacy(bytes('incognito: true\n'))).toEqual({ incognito: true })
  })
  it.each([
    'incognito: no',
    'incognito: 1',
    'incognito: true\nincognito: false',
    'ownerPrivacyStatus: enrolled',
    'futurePrivacy: {}',
    'capture:\n  futureGrant: true',
    'tools:\n - provider: future',
    'a: &a {}\nproxy: *a',
    'incognito: [true]',
  ])('fails closed config %s', (raw) => {
    expect(() => parseSourcePrivacy(bytes(raw))).toThrow()
  })
  it('preserves validated pause/exclusions through accepted projection, omits receipt/credentials', () => {
    const ownerPrivacy = {
      schemaVersion: 1,
      generation: 'a'.repeat(32),
      captureExclusions: {
        projects: ['explicit:example'],
        sessions: [{ projectId: 'explicit:example', tool: 'tool', sessionId: 's1' }],
      },
      receipts: [],
    }
    const c = parseSourcePrivacy(
      bytes(
        JSON.stringify({
          incognito: true,
          ownerPrivacy,
          extraction: { apiKey: 'sentinel-secret' },
        }),
      ),
    )
    const p = projectBundleRecords({
      mode,
      snapshot: {
        id: 'exp_' + '1'.repeat(32),
        walletId: 'export_local_' + '2'.repeat(32),
        at: '2026-10-14T00:00:00.000Z',
      },
      config: c,
      records: [
        {
          role: 'fact',
          id: 'f1',
          bytes: bytes('---\nid: f1\nprojectId: explicit:example\n---\nA plain fact.\n'),
        },
      ],
      lifecycle: null,
      recallPolicy: null,
      suppression: null,
      grants: null,
    })
    expect(p.status).toBe('limited')
    if (p.status !== 'limited') throw new Error('not limited')
    expect(fixedBundleLayout(p.manifest)).toEqual(['data/facts/f1.md', 'data/privacy/owner.json'])
    const privacy = JSON.parse(
      Buffer.from(p.payloads.find((x) => x.path === 'data/privacy/owner.json')!.bytes).toString(),
    )
    expect(privacy.paused).toBe(true)
    expect(privacy.captureExclusions).toEqual(ownerPrivacy.captureExclusions)
    expect(JSON.stringify(p)).not.toContain('sentinel-secret')
  })
  it('rejects impossible success receipts and returns deeply frozen snapshots', () => {
    const base = {
      operation: 'export-standalone-facts',
      operationId: 'op_' + 'a'.repeat(32),
      outcome: 'exported-limited',
      code: 'standalone-facts-only',
      stage: 'closed',
      publication: 'verified-visible',
      durability: 'directory-sync-confirmed',
      release: 'complete',
      resources: 'closed',
      remainder: 'none',
      summary: { files: 2, payloadBytes: 2, manifestSha256: 'a'.repeat(64) },
    }
    const r = portabilityReceipt(base)
    expect(Object.isFrozen(r)).toBe(true)
    expect(Object.isFrozen('summary' in r && r.summary)).toBe(true)
    expect(() => portabilityReceipt({ ...base, resources: 'pending' })).toThrow()
    expect(() => portabilityReceipt({ ...base, release: 'not-attempted' })).toThrow()
  })
  it('rejects unknown receipt codes and cross-operation authority fields', () => {
    const base = {
      operation: 'verify-standalone-fact-bundle',
      operationId: null,
      outcome: 'blocked',
      code: 'invalid-bundle',
      stage: 'validation',
      resources: 'closed',
      sourceOwnership: 'not-applicable',
    }
    expect(portabilityReceipt(base).authority).toBe('none')
    for (const change of [
      { code: 'secret-parser-message' },
      { stage: 'magic' },
      { resources: 'maybe' },
      { release: 'complete' },
      { outcome: 'pending' },
      { operation: 'arbitrary' },
    ])
      expect(() => portabilityReceipt({ ...base, ...change })).toThrow()
  })
  it('bounds actual config bytes without invoking shadowed length getters', () => {
    const value = bytes('incognito: true')
    let gets = 0
    Object.defineProperty(value, 'byteLength', {
      get() {
        gets++
        return 0
      },
    })
    expect(parseSourcePrivacy(value)).toEqual({ incognito: true })
    expect(gets).toBe(0)
    expect(() =>
      parseSourcePrivacy(bytes('x'.repeat(PORTABILITY_LIMITS.configBytes + 1))),
    ).toThrow()
    expect(() => parseSourcePrivacy(bytes('proxy:\n  port: .inf'))).toThrow()
  })
  it('uses fixed shared cumulative budgets', () => {
    expect(PORTABILITY_LIMITS.steps).toBe(20000)
    expect(PORTABILITY_LIMITS.readBytes).toBe(8 * 1024 * 1024)
  })
})
