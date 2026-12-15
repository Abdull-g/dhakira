import { describe, expect, it } from 'vitest'
import type { OwnerPrivacyV1, PrivacyScope } from '../../src/store/owner-privacy-types.js'
import {
  data,
  exclusionDecision,
  privacyRevision,
  resolveOwnerPrivacyProject,
  validateAdmission,
  validateOwnerPrivacy,
  validatePrivacyChange,
} from '../../src/store/owner-privacy-validation.js'

const ext = (): OwnerPrivacyV1 => ({
  schemaVersion: 1,
  generation: '1'.repeat(32),
  captureExclusions: { projects: [], sessions: [] },
  receipts: [],
})
const scope: PrivacyScope = {
  projectId: 'explicit:alpha',
  projectSource: 'explicit',
  tool: 'claude-code',
  nativeSessionId: 'native1',
}
describe('privacy exact bounded values', () => {
  it('accepts 128 exact selectors, rejects 129, never truncates', () => {
    const e = ext()
    e.captureExclusions.projects = Array.from({ length: 128 }, (_, i) => 'explicit:p' + i)
    expect(validateOwnerPrivacy(e).captureExclusions.projects).toHaveLength(128)
    e.captureExclusions.projects.push('explicit:overflow')
    expect(() => validateOwnerPrivacy(e)).toThrow()
  })
  it('accepts a 512-byte exact historical ID and rejects 513', () => {
    expect(
      validatePrivacyChange({ kind: 'exclude-project', projectId: 'a'.repeat(512) }),
    ).toBeDefined()
    expect(() =>
      validatePrivacyChange({ kind: 'exclude-project', projectId: 'a'.repeat(513) }),
    ).toThrow()
  })
  it('enforces 64KiB serialized extension, not just selector count', () => {
    const e = ext()
    e.captureExclusions.projects = Array.from(
      { length: 128 },
      (_, i) => String(i).padStart(3, '0') + 'x'.repeat(509),
    )
    expect(() => validateOwnerPrivacy(e)).toThrow()
  })
  it.each([
    'global',
    ' a',
    'a ',
    'a*',
    'a?',
    'a\0b',
    'a\nb',
    'a\u200bb',
    'a\\b',
  ])('rejects non-exact selector %j', (projectId) =>
    expect(() => validatePrivacyChange({ kind: 'exclude-project', projectId })).toThrow())
  it('normalization is an explicit input step, never hidden mutation trimming', () => {
    expect(resolveOwnerPrivacyProject('MyProject')).toBe('explicit:myproject')
    expect(resolveOwnerPrivacyProject('git:github.com/team/repo')).toBe('git:github.com/team/repo')
    expect(() => resolveOwnerPrivacyProject(' x')).toThrow()
    expect(() => resolveOwnerPrivacyProject('global')).toThrow()
  })
  it.each([
    { kind: 'set-paused', enabled: 1 },
    { kind: 'set-paused', enabled: true, extra: 1 },
    { kind: 'exclude-session', projectId: 'a', tool: 'tool space', sessionId: 's' },
    { kind: 'exclude-session', projectId: 'a', tool: 't', sessionId: 's*' },
  ])('rejects malformed mutation data', (v) => expect(() => validatePrivacyChange(v)).toThrow())
  it('rejects duplicate projects, duplicate sessions and receipt IDs', () => {
    const e = ext()
    e.captureExclusions.projects = ['a', 'a']
    expect(() => validateOwnerPrivacy(e)).toThrow()
    e.captureExclusions.projects = []
    e.captureExclusions.sessions = [
      { projectId: 'a', tool: 't', sessionId: 's' },
      { projectId: 'a', tool: 't', sessionId: 's' },
    ]
    expect(() => validateOwnerPrivacy(e)).toThrow()
    e.captureExclusions.sessions = []
    const r = {
      operationId: 'pop_' + '1'.repeat(32),
      previewDigest: '2'.repeat(64),
      fromRevision: 'prv_' + '3'.repeat(64),
      toRevision: 'prv_' + '4'.repeat(64),
      committedAt: '2026-10-08T00:00:00.000Z',
    }
    e.receipts = [r, r]
    expect(() => validateOwnerPrivacy(e)).toThrow()
  })
  it('rejects prototypes/accessors without invoking their code', () => {
    let touched = false
    for (const value of [
      Object.create({ enabled: true }),
      Object.defineProperty({ kind: 'set-paused' }, 'enabled', {
        enumerable: true,
        get() {
          touched = true
          return true
        },
      }),
      {
        kind: 'set-paused',
        enabled: true,
        toJSON() {
          touched = true
          return {}
        },
      },
      JSON.parse('{"__proto__": {"polluted": true}}'),
    ])
      expect(() => data(value)).toThrow()
    expect(touched).toBe(false)
  })
  it('rejects sparse arrays, extra keys, symbol keys and array getters', () => {
    const sparse = new Array(2)
    const extra = Object.assign([1], { extra: 1 })
    const getter = Object.defineProperty([1], '0', {
      get() {
        throw new Error('should not run')
      },
    })
    for (const v of [sparse, extra, getter, { [Symbol('key')]: 1 }]) expect(() => data(v)).toThrow()
  })
  it('receipt content does not rotate canonical privacy revision; generation does', () => {
    const e = ext()
    const before = privacyRevision(false, e)
    e.receipts = [
      {
        operationId: 'pop_' + '1'.repeat(32),
        previewDigest: '2'.repeat(64),
        fromRevision: 'prv_' + '3'.repeat(64),
        toRevision: 'prv_' + '4'.repeat(64),
        committedAt: '2026-10-08T00:00:00.000Z',
      },
    ]
    expect(privacyRevision(false, e)).toBe(before)
    e.generation = '2'.repeat(32)
    expect(privacyRevision(false, e)).not.toBe(before)
  })
  it('canonical selector sorting is stable', () => {
    const a = ext()
    a.captureExclusions.projects = ['b', 'a']
    const b = ext()
    b.captureExclusions.projects = ['a', 'b']
    expect(privacyRevision(false, a)).toBe(privacyRevision(false, b))
  })
  it('mixed session selectors deny only potential tuple matches', () => {
    const rules = {
      projects: [],
      sessions: [{ projectId: 'explicit:alpha', tool: 'claude-code', sessionId: 'native1' }],
    }
    expect(exclusionDecision(rules, scope)).toBe('excluded')
    expect(exclusionDecision(rules, { ...scope, tool: null })).toBe('scope_unavailable')
    expect(
      exclusionDecision(rules, {
        ...scope,
        projectId: 'explicit:beta',
        tool: null,
        nativeSessionId: null,
      }),
    ).toBe(null)
    expect(exclusionDecision(rules, { ...scope, projectId: 'fp:abc' })).toBe('scope_unavailable')
    expect(exclusionDecision(rules, { ...scope, tool: 'codex', nativeSessionId: null })).toBe(null)
  })
  it('does not accept acknowledgment as general processing permission', () => {
    expect(() =>
      validateAdmission({
        purpose: 'processing',
        scope,
        acknowledgment: {
          kind: 'record-while-paused',
          privacyRevision: 'prv_' + 'a'.repeat(64),
          eventId: 'e',
          normalizedContentDigest: 'b'.repeat(64),
        },
      }),
    ).toThrow()
  })
})

it.each([
  'Payments API',
  'مشروع-اختبار',
  'legacy:team@example.org',
  'legacy/path/../name',
])('accepts exact valid historical opaque project identity %s', (projectId) => {
  expect(validatePrivacyChange({ kind: 'exclude-project', projectId })).toEqual({
    kind: 'exclude-project',
    projectId,
  })
})

it('rejects a calendar-invalid receipt timestamp instead of normalizing it', () => {
  const value = ext()
  value.receipts = [
    {
      operationId: 'pop_' + '1'.repeat(32),
      previewDigest: '2'.repeat(64),
      fromRevision: 'prv_' + '3'.repeat(64),
      toRevision: 'prv_' + '4'.repeat(64),
      committedAt: '2026-02-30T00:00:00.000Z',
    },
  ]
  expect(() => validateOwnerPrivacy(value)).toThrow()
})
