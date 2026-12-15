// DOM-controller proof only; not rendered-browser/model evidence.
import { readFileSync } from 'node:fs'
import { Script } from 'node:vm'
import { expect, it, vi } from 'vitest'

const source = readFileSync(new URL('../../src/dashboard/public/app.js', import.meta.url), 'utf8')
it('pause change previews without committing or announcing requested state', async () => {
  const elements = new Map<
    string,
    {
      checked: boolean
      disabled: boolean
      textContent: string
      value: string
      focus: ReturnType<typeof vi.fn>
      classList: { toggle(): void; add(): void; remove(): void }
      addEventListener(): void
      replaceChildren(...values: unknown[]): void
      appendChild(value: unknown): unknown
    }
  >()
  const get = (id: string) => {
    if (!elements.has(id))
      elements.set(id, {
        checked: false,
        disabled: false,
        textContent: '',
        value: '',
        focus: vi.fn(),
        classList: { toggle() {}, add() {}, remove() {} },
        addEventListener() {}, replaceChildren() {}, appendChild(v: unknown) { return v },
      })
    return elements.get(id)!
  }
  const fetch = vi.fn(async (path: string) => ({
    ok: true,
    status: 200,
    json: async () =>
      path === '/api/policy'
        ? {
            privacy: {
              coverage: 'enrolled-core-effects-only',
              revision: 'prv_' + 'a'.repeat(64),
              paused: false, status: 'enrolled', barrier: 'open', captureExclusions: { projects: [], sessions: [] },
              effective: { capture: 'allowed', recall: 'allowed', processing: 'allowed' },
            },
          }
        : {
            operationId: 'pop_' + 'b'.repeat(32),
            previewDigest: 'c'.repeat(64),
            expectedRevision: 'prv_' + 'a'.repeat(64),
            change: { kind: 'set-paused', enabled: true },
            expiresAt: new Date(Date.now() + 60000).toISOString(), changed: true,
            before: { coverage: 'enrolled-core-effects-only', status: 'enrolled',
              revision: 'prv_' + 'a'.repeat(64), paused: false, barrier: 'open',
              captureExclusions: { projects: [], sessions: [] },
              effective: { capture: 'allowed', recall: 'allowed', processing: 'allowed' } },
            after: { paused: true, captureExclusions: { projects: [], sessions: [] } },
            warnings: ['no-erasure', 'no-replay', 'already-delivered-not-retractable', 'core-effects-only'],
            enrollment: 'already-enrolled',
          },
  }))
  const ui = new Script(
    source + String.fromCharCode(10) + ';({toggleIncognito,state})',
  ).runInNewContext({
    document: { getElementById: get, createElement: () => ({ textContent: '', value: '', addEventListener() {}, appendChild(v: unknown) { return v } }), addEventListener() {} },
    fetch,
    setTimeout,
    clearTimeout,
    AbortController,
    console,
    localStorage: {
      getItem() {
        return null
      },
      setItem() {},
    },
  })
  await ui.toggleIncognito(true)
  expect(fetch.mock.calls.some((c) => c[0] === '/api/policy/preview')).toBe(true)
  expect(
    fetch.mock.calls.some((c) => c[0] === '/api/incognito' || c[0] === '/api/policy/commit'),
  ).toBe(false)
  expect(get('incognito-label').textContent).not.toBe('Dhakira is paused')
  expect(get('privacy-confirm').disabled).toBe(false)
})

it.each([
  'network',
  'pending',
  'mismatch',
] as const)('M12 keeps full submitted ID over %s and reload; inspect same operation without reapply', async (mode) => {
  const id = 'pop_' + 'd'.repeat(32),
    revision = 'prv_' + 'e'.repeat(64)
  const saved = new Map<string, string>(),
    elements = new Map<string, ReturnType<typeof element>>()
  function element() {
    return {
      checked: false,
      disabled: false,
      textContent: '',
      value: '',
      focus: vi.fn(),
      classList: { toggle() {}, add() {}, remove() {} },
      addEventListener() {}, replaceChildren() {}, appendChild(v: unknown) { return v },
    }
  }
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, element())
    return elements.get(id)!
  }
  const current = {
    revision,
    paused: true, status: 'enrolled', barrier: 'open', captureExclusions: { projects: [], sessions: [] },
    effective: { capture: 'blocked', recall: 'blocked', processing: 'blocked' },
  }
  const calls: Array<{ path: string; options: { method: string; body?: string } }> = []
  const fetch = async (path: string, options: { method: string; body?: string }) => {
    calls.push({ path, options })
    if (path === '/api/policy/commit') {
      expect(saved.get('dhakira:privacy-operation')).toBe(id)
      expect(JSON.parse(options.body!)).toEqual({
        operationId: id,
        previewDigest: 'f'.repeat(64),
        expectedRevision: revision,
        confirmation: 'apply',
      })
      if (mode === 'network') throw new Error('synthetic network loss')
      return {
        status: mode === 'pending' ? 202 : 200,
        json: async () => ({
          operationId: mode === 'mismatch' ? 'pop_' + 'a'.repeat(32) : id,
          fromRevision: revision,
          state: mode === 'pending' ? 'pending' : 'complete',
          durable: mode !== 'pending',
        }),
      }
    }
    return {
      status: 200,
      json: async () => ({
        receipt: {
          operationId: id,
          fromRevision: revision,
          state: 'complete',
          durable: true,
          toRevision: 'prv_' + 'a'.repeat(64),
        },
        historical: true,
        current,
      }),
    }
  }
  const make = () =>
    new Script(
      source +
        String.fromCharCode(10) +
        ';({state,confirmPrivacyPreview,inspectPrivacyOperation,restorePrivacyOperation,renderPrivacy,toggleIncognito})',
    ).runInNewContext({
      document: { getElementById: get, createElement: () => ({ textContent: '', value: '', addEventListener() {}, appendChild(v: unknown) { return v } }), addEventListener() {} },
      fetch,
      setTimeout,
      clearTimeout,
      AbortController,
      console,
      localStorage: {
        getItem: (key: string) => saved.get(key),
        setItem: (key: string, value: string) => saved.set(key, value),
      },
    })
  const ui = make()
  ui.state.privacy = current
  ui.state.privacyPreview = {
    operationId: id,
    previewDigest: 'f'.repeat(64),
    expectedRevision: revision,
    change: { kind: 'set-paused', enabled: false },
  }
  await ui.confirmPrivacyPreview()
  expect(get('privacy-operation-id').value).toBe(id)
  expect(get('incognito-label').textContent).toContain('unconfirmed')
  expect(get('incognito-toggle').disabled).toBe(true)
  await ui.toggleIncognito(false)
  expect(calls.length).toBe(1)
  const reload = make()
  reload.restorePrivacyOperation()
  expect(get('privacy-operation-id').value).toHaveLength(36)
  get('privacy-operation-id').value = 'pop_' + '1'.repeat(32)
  await reload.inspectPrivacyOperation()
  expect(calls[1].path).toBe('/api/policy/operations/' + id)
  expect(calls.filter((c) => c.options.method === 'POST')).toHaveLength(1)
  expect(get('incognito-label').textContent).toBe('Durable pause is on')
  expect(get('privacy-result').textContent).toContain('historical')
})

it('M12 stale settings response cannot overwrite a newer pending change', async () => {
  let resolve!: (value: unknown) => void
  const response = new Promise((r) => {
    resolve = r
  })
  const nodes = new Map<
    string,
    {
      textContent: string
      disabled: boolean
      checked: boolean
      innerHTML: string
      classList: { toggle(): void }
      focus(): void
      replaceChildren(...values: unknown[]): void
      appendChild(value: unknown): unknown
    }
  >()
  const get = (id: string) => {
    if (!nodes.has(id))
      nodes.set(id, {
        textContent: '',
        disabled: false,
        checked: false,
        innerHTML: '',
        classList: { toggle() {} },
        focus() {}, replaceChildren() {}, appendChild(v: unknown) { return v },
      })
    return nodes.get(id)!
  }
  const ui = new Script(
    source + String.fromCharCode(10) + ';({state,loadSettings,renderPrivacy})',
  ).runInNewContext({
    document: { getElementById: get, createElement: () => ({ textContent: '', value: '', addEventListener() {}, appendChild(v: unknown) { return v } }), addEventListener() {} },
    fetch: async () => ({ ok: true, json: () => response }),
    console,
    setTimeout,
    clearTimeout,
  })
  const old = ui.loadSettings()
  ui.state.privacyEpoch++
  ui.state.privacyOperation = { operationId: 'pop_' + 'a'.repeat(32), state: 'unconfirmed' }
  ui.renderPrivacy(null)
  resolve({
    incognito: false,
    privacy: {
      paused: false,
      revision: 'prv_' + 'b'.repeat(64),
      effective: { capture: 'allowed', recall: 'allowed', processing: 'allowed' },
    },
  })
  await old
  expect(get('incognito-label').textContent).toContain('unconfirmed')
  expect(get('incognito-toggle').disabled).toBe(true)
  expect(ui.state.privacy).toBeNull()
})
