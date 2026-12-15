import { describe, expect, it, vi } from 'vitest'
import {
  classifyPrivacyOwnerResponse,
  parsePrivacyOwnerCommand,
} from '../../src/cli-owner-privacy.js'

const id = 'pop_' + 'a'.repeat(32)
const other = 'pop_' + 'b'.repeat(32)
const digest = 'c'.repeat(64)
const from = 'prv_' + 'd'.repeat(64)
const to = 'prv_' + 'e'.repeat(64)
const coverage = 'enrolled-core-effects-only'
const change = { kind: 'set-paused', enabled: true }
const input = { expectedRevision: from, change }
const effective = { capture: 'allowed', recall: 'allowed', processing: 'allowed' }
function snapshot(revision = from) {
  return {
    coverage,
    status: 'enrolled',
    revision,
    paused: false,
    captureExclusions: { projects: [], sessions: [] },
    barrier: 'open',
    effective,
  }
}
function receipt(delta: Record<string, unknown> = {}) {
  return {
    coverage,
    operationId: id,
    fromRevision: from,
    toRevision: to,
    state: 'complete',
    durable: true,
    changed: true,
    effective,
    pendingWork: 'held-not-replayed',
    derived: 'omitted-or-revalidate',
    alreadyDelivered: 'not-retractable',
    ...delta,
  }
}
const commit = {
  method: 'POST' as const,
  path: '/api/policy/commit',
  body: { operationId: id, previewDigest: digest, expectedRevision: from, confirmation: 'apply' },
}
function preview() {
  return {
    operationId: id,
    previewDigest: digest,
    expectedRevision: from,
    expiresAt: '2999-01-01T00:00:00.000Z',
    change,
    changed: true,
    before: snapshot(),
    after: { paused: true, captureExclusions: { projects: [], sessions: [] } },
    warnings: ['no-erasure', 'no-replay', 'already-delivered-not-retractable', 'core-effects-only'],
    enrollment: 'already-enrolled',
  }
}

describe('non-activating owner privacy CLI protocol', () => {
  it('leaves all existing commands to their current parser', async () => {
    const read = vi.fn()
    expect(await parsePrivacyOwnerCommand(['policy'], read)).toEqual({ kind: 'unrecognized' })
    expect(await parsePrivacyOwnerCommand(['commit', id], read)).toEqual({ kind: 'unrecognized' })
    expect(read).not.toHaveBeenCalled()
  })
  it('uses the selected bounded JSON reader once for a preview, without committing', async () => {
    const read = vi.fn(async () => input)
    expect(await parsePrivacyOwnerCommand(['policy-preview', 'owned-request.json'], read)).toEqual({
      kind: 'request',
      request: { method: 'POST', path: '/api/policy/preview', body: input },
    })
    expect(read).toHaveBeenCalledOnce()
    expect(read).toHaveBeenCalledWith('owned-request.json')
  })
  it('preserves the exact operation, digest and expected revision on confirmation', async () => {
    const read = vi.fn()
    expect(
      await parsePrivacyOwnerCommand(['policy-commit', id, digest, from, '--confirm'], read),
    ).toEqual({
      kind: 'request',
      request: commit,
    })
    expect(read).not.toHaveBeenCalled()
  })
  it('inspects the same privacy operation without mutation', async () => {
    expect(await parsePrivacyOwnerCommand(['policy-operation', id], vi.fn())).toEqual({
      kind: 'request',
      request: { method: 'GET', path: '/api/policy/operations/' + id },
    })
  })
  it.each([
    ['policy-preview'],
    ['policy-preview', 'a', 'extra'],
    ['policy-operation', '../unsafe'],
    ['policy-operation', id, 'extra'],
    ['policy-commit', id, digest, from],
    ['policy-commit', id, digest, from, '--yes'],
    ['policy-commit', other + '/bad', digest, from, '--confirm'],
    ['policy-commit', id, 'bad', from, '--confirm'],
    ['policy-commit', id, digest, 'bad', '--confirm'],
  ])('rejects malformed privacy command %j before file loading', async (...args) => {
    const read = vi.fn()
    expect(await parsePrivacyOwnerCommand(args, read)).toEqual({ kind: 'invalid' })
    expect(read).not.toHaveBeenCalled()
  })
  it.each([
    null,
    [],
    {},
    { expectedRevision: 'bad', change },
    { ...input, extra: true },
    { expectedRevision: from, change: { kind: 'set-paused', enabled: 'yes' } },
  ])('rejects invalid preview envelope %#', async (body) => {
    expect(await parsePrivacyOwnerCommand(['policy-preview', 'f'], async () => body)).toEqual({
      kind: 'invalid',
    })
  })
  it.each([0, 127, 133, 8207])('rejects hidden selector control U+%d', async (code) => {
    const body = {
      expectedRevision: from,
      change: {
        kind: 'exclude-project',
        projectId: 'explicit:a' + String.fromCharCode(code) + 'b',
      },
    }
    expect(await parsePrivacyOwnerCommand(['policy-preview', 'f'], async () => body)).toEqual({
      kind: 'invalid',
    })
  })
  it('keeps request-reader failure for the existing sanitized CLI error boundary', async () => {
    await expect(
      parsePrivacyOwnerCommand(['policy-preview', 'f'], async () => {
        throw Error('synthetic read failure')
      }),
    ).rejects.toThrow('synthetic read failure')
  })
  it('accepts only a matching prepared preview, never calls it a committed mutation', () => {
    const request = { method: 'POST' as const, path: '/api/policy/preview', body: input }
    expect(classifyPrivacyOwnerResponse(request, preview())).toBe('ok')
    expect(classifyPrivacyOwnerResponse(request, { ...preview(), expectedRevision: to })).toBe(
      'invalid',
    )
    expect(
      classifyPrivacyOwnerResponse(request, {
        ...preview(),
        change: { kind: 'set-paused', enabled: false },
      }),
    ).toBe('invalid')
    expect(classifyPrivacyOwnerResponse(request, { ...preview(), previewDigest: 'bad' })).toBe(
      'invalid',
    )
    expect(classifyPrivacyOwnerResponse(request, { ...preview(), changed: false })).toBe('invalid')
    expect(
      classifyPrivacyOwnerResponse(request, {
        ...preview(),
        after: { ...preview().after, paused: false },
      }),
    ).toBe('invalid')
  })
  it.each([
    'exclude-project',
    'remove-project-exclusion',
    'exclude-session',
    'remove-session-exclusion',
  ])('validates exact preview effects for %s', (kind) => {
    const session = { projectId: 'explicit:shop', tool: 'codex', sessionId: 'native_session' }
    const item = kind.includes('session')
      ? { kind, ...session }
      : { kind, projectId: session.projectId }
    const removing = kind.startsWith('remove-')
    const selected = {
      projects: kind.includes('session') ? [] : [session.projectId],
      sessions: kind.includes('session') ? [session] : [],
    }
    const empty = { projects: [], sessions: [] }
    const before = { ...snapshot(), captureExclusions: removing ? selected : empty }
    const body = {
      ...preview(),
      change: item,
      before,
      after: { paused: false, captureExclusions: removing ? empty : selected },
    }
    const request = {
      method: 'POST' as const,
      path: '/api/policy/preview',
      body: { expectedRevision: from, change: item },
    }
    expect(classifyPrivacyOwnerResponse(request, body)).toBe('ok')
    expect(
      classifyPrivacyOwnerResponse(request, {
        ...body,
        after: { paused: false, captureExclusions: before.captureExclusions },
      }),
    ).toBe('invalid')
    expect(
      classifyPrivacyOwnerResponse(request, {
        ...body,
        changed: false,
        after: { paused: false, captureExclusions: before.captureExclusions },
      }),
    ).toBe('invalid')
  })
  it('accepts a matched complete receipt and unchanged no-op receipt', () => {
    expect(classifyPrivacyOwnerResponse(commit, receipt())).toBe('ok')
    expect(
      classifyPrivacyOwnerResponse(commit, receipt({ changed: false, toRevision: from })),
    ).toBe('ok')
  })
  it.each(['pending', 'unconfirmed'])('retains a truthful non-success %s receipt', (state) => {
    expect(
      classifyPrivacyOwnerResponse(
        commit,
        receipt({
          state,
          durable: false,
          changed: null,
          toRevision: null,
          effective: { capture: 'pending', recall: 'pending', processing: 'unavailable' },
        }),
      ),
    ).toBe('unconfirmed')
  })
  it.each([
    { operationId: other },
    { fromRevision: to },
    { durable: false },
    { changed: false },
    { toRevision: from },
    { toRevision: 'bad' },
    { effective: { capture: 'allowed' } },
    { coverage: 'global-closure' },
    { state: 'applied' },
    { debugConfig: 'PRIVATE-SYNTHETIC' },
  ])('rejects mismatched or contradictory success receipt %#', (delta) => {
    expect(classifyPrivacyOwnerResponse(commit, receipt(delta))).toBe('invalid')
  })
  it('distinguishes historical proof from the current policy snapshot', () => {
    const request = { method: 'GET' as const, path: '/api/policy/operations/' + id }
    const body = { receipt: receipt(), current: snapshot(from), historical: true }
    expect(classifyPrivacyOwnerResponse(request, body)).toBe('ok')
    expect(classifyPrivacyOwnerResponse(request, { ...body, historical: false })).toBe('invalid')
    expect(
      classifyPrivacyOwnerResponse(request, { ...body, receipt: receipt({ operationId: other }) }),
    ).toBe('invalid')
    expect(
      classifyPrivacyOwnerResponse(request, {
        ...body,
        receipt: receipt({ state: 'unconfirmed', durable: false, changed: null, toRevision: null }),
      }),
    ).toBe('unconfirmed')
  })
  it('rejects accessors without reading private payloads', () => {
    let reads = 0
    const body = {
      ...receipt(),
      get debugConfig() {
        reads++
        return 'PRIVATE'
      },
    }
    expect(classifyPrivacyOwnerResponse(commit, body)).toBe('invalid')
    expect(reads).toBe(0)
    const request = { method: 'GET' as const, path: '/api/policy/operations/' + id }
    const current = {
      ...snapshot(to),
      status: {
        toString() {
          reads++
          return 'enrolled'
        },
      },
    }
    expect(
      classifyPrivacyOwnerResponse(request, { receipt: receipt(), current, historical: false }),
    ).toBe('invalid')
    expect(reads).toBe(0)
  })
  it('does not change validation of unrelated owner endpoints', () => {
    expect(
      classifyPrivacyOwnerResponse({ method: 'GET', path: '/api/policy' }, { status: 'ready' }),
    ).toBe('not-privacy')
    expect(
      classifyPrivacyOwnerResponse({ method: 'POST', path: '/api/lifecycle/commit' }, {}),
    ).toBe('not-privacy')
  })
})
