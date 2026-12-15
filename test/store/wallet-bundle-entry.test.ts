import { describe, expect, it } from 'vitest'
import {
  bundleBytes,
  bundleHash,
  encodeBundleManifest,
  verifyBundlePayloads,
} from '../../src/store/wallet-bundle.js'
import { projectBundleRecords } from '../../src/store/wallet-bundle-projection.js'
import { BundleError, type BundleProjectionInput } from '../../src/store/wallet-bundle-types.js'

function input(): BundleProjectionInput {
  return {
    mode: { kind: 'portable', rawArchive: 'omit' },
    snapshot: { id: 'entry_snapshot', at: '2026-10-30T06:30:00.000Z', walletId: 'entry_wallet' },
    config: {
      incognito: true,
      ownerPrivacy: {
        schemaVersion: 1,
        generation: 'b'.repeat(32),
        captureExclusions: { projects: ['explicit:private'], sessions: [] },
        receipts: [],
      },
    },
    records: [
      {
        role: 'fact',
        id: 'entry_fact',
        bytes: new TextEncoder().encode(
          '---\nid: entry_fact\nprojectId: explicit:entry\nsalienceTier: trivia\n' +
            'expiresAt: "2026-10-29T06:30:00.000Z"\n---\nPreserve the reason, not code.\n',
        ),
      },
    ],
    lifecycle: null,
    recallPolicy: null,
    suppression: null,
    grants: null,
  }
}

function limited(source: BundleProjectionInput) {
  const result = projectBundleRecords(source)
  if (result.status !== 'limited') throw new Error('expected limited current-source projection')
  return result
}

describe('current-source bundle entry placement', () => {
  it('joins current privacy, scope, tier and YAML dependencies without granting authority', () => {
    const source = input()
    const result = limited(source)
    expect(result.code).toBe('standalone-facts-only')
    expect(result.payloads).toHaveLength(2)
    expect(result.records).toEqual([
      {
        id: 'entry_fact',
        revision: bundleHash(source.records[0].bytes),
        projectId: 'explicit:entry',
        stateAtSnapshot: 'historical',
        lifecycleAtSnapshot: 'expired',
        sourceControlStatus: 'unknown',
        scope: 'known',
        provenance: 'unknown-preserved',
        eligibility: 'inspect-only',
      },
    ])
    const fact = result.payloads.find((p) => p.path === 'data/facts/entry_fact.md')
    expect(fact?.bytes).toEqual(source.records[0].bytes)
    const privacy = result.payloads.find((p) => p.path === 'data/privacy/owner.json')
    if (!privacy) throw new Error('missing privacy projection')
    expect(JSON.parse(new TextDecoder().decode(privacy.bytes))).toMatchObject({
      paused: true,
      status: 'enrolled',
      generation: 'b'.repeat(32),
      captureExclusions: { projects: ['explicit:private'], sessions: [] },
      receipts: 'omitted',
    })
    expect(verifyBundlePayloads(encodeBundleManifest(result.manifest), result.payloads)).toEqual({
      status: 'intact-provided-set',
      authority: 'none',
      completeWallet: false,
      semanticComplete: false,
      deletionFreshness: 'unknown',
      restoreEligible: false,
      files: 2,
      bytes: result.manifest.counts.bytes,
    })
    expect(result.manifest.scope).toBe('provided-subset-only')
    expect(result.manifest.omissions).toContain('embedded-capture-plans')
  })

  it('keeps supplied canonical suppression unsupported rather than dropping it', () => {
    const source = input()
    source.suppression = { generation: 1, suppressed: ['entry_fact'] }
    expect(projectBundleRecords(source)).toEqual({
      status: 'unsupported',
      code: 'control_closure_unsupported',
    })
  })

  it('rejects a supplied set with a same-count wrong path', () => {
    const result = limited(input())
    const wrong = result.payloads.map((payload, index) =>
      index === 0 ? { ...payload, path: 'data/facts/not_entry_fact.md' } : payload,
    )
    expect(() => verifyBundlePayloads(encodeBundleManifest(result.manifest), wrong)).toThrowError(
      new BundleError('payload_mismatch'),
    )
  })

  it('retains fresh output bytes and rejects a shadowed actual byte-boundary excess', () => {
    const source = input()
    const result = limited(source)
    const wire = encodeBundleManifest(result.manifest)
    const expected = new Uint8Array(source.records[0].bytes)
    source.records[0].bytes.fill(0)
    expect(result.payloads.find((p) => p.path === 'data/facts/entry_fact.md')?.bytes).toEqual(
      expected,
    )
    expect(verifyBundlePayloads(wire, result.payloads).status).toBe('intact-provided-set')
    const view = new Uint8Array([11, 12, 13])
    Object.defineProperty(view, 'byteLength', { value: 1 })
    expect(() => bundleBytes(view, 2)).toThrowError(new BundleError('limit_exceeded'))
  })
})
