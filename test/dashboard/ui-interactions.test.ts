// JavaScript/controller checks without a DOM dependency. These are NOT browser proofs.
import { createHash, webcrypto } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Script } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

const source = readFileSync(new URL('../../src/dashboard/public/app.js', import.meta.url), 'utf8')
const html = readFileSync(new URL('../../src/dashboard/public/index.html', import.meta.url), 'utf8')
function element() {
  const classes = new Set<string>()
  return {
    value: '',
    children: [] as unknown[],
    replaceChildren(...values: unknown[]) { this.children = values },
    appendChild(value: unknown) { this.children.push(value); return value },
    textContent: '',
    innerHTML: '',
    checked: false,
    disabled: false,
    hidden: false,
    open: false,
    isConnected: true,
    focus: vi.fn(),
    close() {
      this.open = false
    },
    showModal() {
      this.open = true
    },
    classList: {
      add: (value: string) => classes.add(value),
      remove: (value: string) => classes.delete(value),
      contains: (value: string) => classes.has(value),
      toggle: (value: string, force: boolean) =>
        force ? classes.add(value) : classes.delete(value),
    },
    querySelectorAll: () => [],
    addEventListener: vi.fn(),
  }
}
interface Ui {
  state: {
    selectedTurn: { id: string; userContent: string } | null
    lifecycleDetail: Record<string, unknown> | null
    lifecyclePreview: Record<string, unknown> | null
    lifecycleAction: string | null
    ownerOperation: { preview: Record<string, unknown>; status: string } | null
    policy: Record<string, unknown> | null
    policyBusy: boolean
    currentPage: string
    privacy: Record<string, unknown> | null
    privacyEpoch: number
    privacyOperation: Record<string, unknown> | null
    recoveryOperation: Record<string, unknown> | null
  }
  init: () => void
  checkOwnerOperation: () => Promise<void>
  beginOwnerAction: (kind: string) => void
  previewOwnerAction: () => Promise<void>
  commitOwnerAction: () => Promise<void>
  closeTurnModal: () => void
  inspectOwnerOperation: (id?: string) => Promise<void>
  resumeOwnerOperation: () => Promise<void>
  loadPendingOperations: () => Promise<void>
  loadPolicy: () => Promise<void>
  loadSettings: () => Promise<void>
  enablePolicy: () => Promise<void>
  loadOwnerDetail: (id: string) => Promise<void>
  renderPrivacy: (value: Record<string, unknown> | null) => void
  prepareContextPreview: () => Promise<void>
  invalidateContextPreview: () => void
  highlightText: (text: string, query: string) => string
}
function harness(
  fetchImpl: (path: string, options: unknown) => unknown,
  readiness?: {
    status?: unknown
    statusFetch?: () => unknown
    turnsFetch?: (path: string, options: unknown) => unknown
  },
) {
  const elements = new Map<string, ReturnType<typeof element>>()
  const get = (id: string) => {
    const existing = elements.get(id)
    if (existing) return existing
    const created = element()
    elements.set(id, created)
    return created
  }
  get('handoff-guide').hidden = /<details\b[^>]*id="handoff-guide"[^>]*\bhidden\b/.test(html)
  const expose =
    ';({init,checkOwnerOperation,state,beginOwnerAction,previewOwnerAction,commitOwnerAction,closeTurnModal,loadPolicy,loadSettings,enablePolicy,loadOwnerDetail,renderPrivacy,highlightText,inspectOwnerOperation,resumeOwnerOperation,loadPendingOperations,prepareContextPreview,invalidateContextPreview})'
  const script = new Script([source, expose].join(String.fromCharCode(10)))
  const ui = script.runInNewContext({
    document: {
      addEventListener: vi.fn(),
      getElementById: get,
      createElement: element,
      querySelector: get,
      querySelectorAll: () => [],
      activeElement: element(),
    },
    fetch: (path: string, options: unknown) => {
      if (path === '/api/turns') {
        if (readiness?.turnsFetch) return readiness.turnsFetch(path, options)
        return Promise.resolve(response([]))
      }
      if (path === '/api/status') {
        if (readiness?.statusFetch) return readiness.statusFetch()
        return Promise.resolve(response(readiness?.status ?? { incognito: false }))
      }
      // Existing owner-operation fixtures do not consume boot-only consent reads.
      // Readiness fixtures opt in to observing every real /api/policy request.
      if (path === '/api/policy' && !readiness &&
          !((options as { method?: string })?.method === 'POST'))
        return Promise.resolve(response(readyConsent))
      return fetchImpl(path, options)
    },
    crypto: webcrypto,
    TextEncoder,
    AbortController,
    setTimeout,
    clearTimeout,
    console,
  }) as Ui
  ui.state.selectedTurn = { id: 'turn_source', userContent: 'Original decision' }
  ui.state.lifecycleDetail = {
    ref: { kind: 'turn', id: 'turn_source', revision: 'a'.repeat(64) },
    projectId: 'explicit:shop',
    state: 'current',
  }
  ui.state.policy = readiness ? null : { status: 'ready' }
  const fire = async (id: string, kind: 'click' | 'input' | 'change', value?: string) => {
    const control = get(id)
    if (control.disabled) return
    if (value !== undefined) control.value = value
    const listener = control.addEventListener.mock.calls.find((call) => call[0] === kind)?.[1]
    if (typeof listener !== 'function') throw new Error(`Missing registered listener: ${id}`)
    await listener({ target: control, currentTarget: control, preventDefault() {} })
  }
  return { ui, get, fire, wire: () => ui.init() }
}
function response(body: unknown) {
  return { ok: true, json: async () => body }
}
const preview = {
  operationId: `op_${'9'.repeat(32)}`,
  target: { kind: 'turn', id: 'turn_source', revision: 'a'.repeat(64) },
  previewDigest: 'b'.repeat(64),
  kind: 'correct',
  projectId: 'explicit:shop',
  warnings: [],
  expiresAt: '2026-10-07T03:00:00Z',
}

describe('owner dashboard controllers (model-free, not a browser)', () => {
  it('discards an old correction preview after the owner switches to retirement', async () => {
    let finish: (value: unknown) => void = () => {}
    const pending = new Promise((resolve) => {
      finish = resolve
    })
    const h = harness(vi.fn(async () => ({ ok: true, json: async () => pending })))
    h.ui.beginOwnerAction('correct')
    const request = h.ui.previewOwnerAction()
    h.ui.beginOwnerAction('retire')
    finish(preview)
    await request
    expect(h.ui.state.lifecyclePreview).toBeNull()
    expect(h.get('owner-commit').classList.contains('hidden')).toBe(true)
  })
  it('discards an in-flight preview when its source dialog is closed', async () => {
    let finish: (value: unknown) => void = () => {}
    const pending = new Promise((resolve) => {
      finish = resolve
    })
    const h = harness(vi.fn(async () => ({ ok: true, json: async () => pending })))
    h.ui.beginOwnerAction('correct')
    const request = h.ui.previewOwnerAction()
    h.ui.closeTurnModal()
    finish(preview)
    await request
    expect(h.ui.state.lifecyclePreview).toBeNull()
    expect(h.ui.state.lifecycleDetail).toBeNull()
  })
  it('retries the same partial operation rather than generating another correction', async () => {
    const fetchImpl = vi.fn(async () =>
      response({ operationId: preview.operationId, state: 'partial', durable: false }),
    )
    const h = harness(fetchImpl)
    h.ui.state.lifecyclePreview = preview
    await h.ui.commitOwnerAction()
    expect(h.get('owner-result').textContent).toContain('Partially applied')
    await h.ui.commitOwnerAction()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(fetchImpl.mock.calls[0]).toEqual(fetchImpl.mock.calls[1])
    expect(h.ui.state.lifecyclePreview).toBe(preview)
  })
  it('preserves the draft and operation ID when commit outcome is unknown', async () => {
    const h = harness(
      vi.fn(async () => {
        throw new Error('connection lost')
      }),
    )
    h.ui.state.lifecyclePreview = preview
    h.get('owner-replacement').value = 'My carefully reviewed replacement'
    await h.ui.commitOwnerAction()
    expect(h.get('owner-replacement').value).toBe('My carefully reviewed replacement')
    expect(h.ui.state.lifecyclePreview).toBe(preview)
    expect(h.get('owner-result').textContent).toContain('Outcome not confirmed')
  })
  it('does not initialize sharing policy merely by displaying settings', async () => {
    const fetchImpl = vi.fn<(path: string, options: unknown) => Promise<ReturnType<typeof response>>>(async () => response({ status: 'needs-review', reason: 'missing' }))
    const h = harness(fetchImpl, {})
    await h.ui.loadPolicy()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({ method: 'GET' })
    expect(h.get('policy-enable').disabled).toBe(true)
  })
  it('escapes source text before generating highlighted HTML', () => {
    const h = harness(vi.fn())
    const rendered = h.ui.highlightText('<img src=x onerror="alert(1)"> ذاكرة', 'ذاكرة')
    expect(rendered).not.toContain('<img')
    expect(rendered).toContain('&lt;img')
    expect(rendered).toContain('<mark class="hl">ذاكرة</mark>')
  })
  it('inspects an operation without writing and resumes only the same stored digest', async () => {
    const id = `op_${'1'.repeat(32)}`
    const frozen = {
      ...preview,
      operationId: id,
      target: { kind: 'turn', id: 'turn_source' },
      expiresAt: '2999-01-01T00:00:00Z',
    }
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(response({ status: 'applying', preview: frozen }))
      .mockResolvedValueOnce(response({ operationId: id, state: 'complete', durable: true }))
    const h = harness(fetchImpl)
    await h.ui.inspectOwnerOperation(id)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({ method: 'GET' })
    expect(h.get('recovery-confirm').classList.contains('hidden')).toBe(false)
    await h.ui.resumeOwnerOperation()
    expect(JSON.parse(fetchImpl.mock.calls[1]?.[1].body)).toEqual({
      operationId: id,
      previewDigest: frozen.previewDigest,
      confirmation: 'apply',
    })
    expect(h.get('recovery-result').textContent).toContain('Same operation committed')
    expect(h.ui.state.recoveryOperation).toBeNull()
  })
  it('requires another inspection after an unknown recovery outcome', async () => {
    const id = `op_${'2'.repeat(32)}`
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        response({
          status: 'applying',
          preview: {
            ...preview,
            operationId: id,
            target: { kind: 'turn', id: 'turn_source' },
          },
        }),
      )
      .mockRejectedValueOnce(new Error('connection lost'))
    const h = harness(fetchImpl)
    await h.ui.inspectOwnerOperation(id)
    await h.ui.resumeOwnerOperation()
    expect(h.get('recovery-id').value).toBe(id)
    expect(h.get('recovery-confirm').classList.contains('hidden')).toBe(true)
    expect(h.get('recovery-result').textContent).toContain('unconfirmed')
    await h.ui.resumeOwnerOperation()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })
  it.each([
    'complete',
    'prepared',
  ])('does not resume a completed or expired prepared operation: %s', async (status) => {
    const id = `op_${'3'.repeat(32)}`
    const fetchImpl = vi.fn(async () =>
      response({
        status,
        preview: {
          ...preview,
          operationId: id,
          target: { kind: 'turn', id: 'turn_source' },
          expiresAt: '2000-01-01T00:00:00Z',
        },
      }),
    )
    const h = harness(fetchImpl)
    await h.ui.inspectOwnerOperation(id)
    expect(h.get('recovery-confirm').classList.contains('hidden')).toBe(true)
    await h.ui.resumeOwnerOperation()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
  it('discards late operation inspection after a different operation is selected', async () => {
    const first = `op_${'4'.repeat(32)}`
    const second = `op_${'5'.repeat(32)}`
    let finish: (value: unknown) => void = () => {}
    const pending = new Promise((resolve) => {
      finish = resolve
    })
    const operation = (id: string) => ({
      status: 'applying',
      preview: {
        ...preview,
        operationId: id,
        target: { kind: 'turn', id: 'turn_source' },
      },
    })
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => pending })
      .mockResolvedValueOnce(response(operation(second)))
    const h = harness(fetchImpl)
    const old = h.ui.inspectOwnerOperation(first)
    await h.ui.inspectOwnerOperation(second)
    finish(operation(first))
    await old
    expect(h.get('recovery-preview').textContent).toContain(second)
    expect(h.get('recovery-preview').textContent).not.toContain(first)
  })
  it('shows inventory failure as unknown, never as no pending operations', async () => {
    const h = harness(
      vi.fn(async () => {
        throw new Error('unavailable')
      }),
    )
    await h.ui.loadPendingOperations()
    expect(h.get('recovery-pending').textContent).toContain('could not be verified')
    expect(h.get('recovery-pending').textContent).not.toContain('No applying')
  })
  it('shows owner-claim-only prepared context, verifies its hash, and never labels it delivered', async () => {
    const text = '<dhakira_context>Use SQLite for this offline project.</dhakira_context>'
    const result = {
      text,
      turnCount: 0,
      projectId: 'explicit:shop',
      policyStatus: 'ready',
      receipt: {
        outcome: 'prepared',
        includedTurnIds: [],
        includedClaimIds: ['mem_owner_test'],
        outputHash: createHash('sha256').update(text).digest('hex'),
        delivery: 'unverified',
      },
    }
    const fetchImpl = vi.fn(async () => response(result))
    const h = harness(fetchImpl)
    h.get('context-query').value = 'Which database?'
    h.get('context-project').value = 'explicit:shop'
    await h.ui.prepareContextPreview()
    expect(h.get('context-preview-text').textContent).toBe(text)
    expect(h.get('context-preview-text').innerHTML).toBe('')
    expect(h.get('context-preview-status').textContent).toContain('Not sent to an assistant')
    expect(h.get('context-preview-receipt').textContent).toContain('mem_owner_test')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
  it.each([
    'wrong-project',
    'wrong-hash',
    'missing-receipt',
  ])('does not present unverifiable prepared text: %s', async (fault) => {
    const text = 'Owner context'
    const fetchImpl = vi.fn(async () =>
      response({
        text,
        policyStatus: 'ready',
        projectId: fault === 'wrong-project' ? 'explicit:other' : 'explicit:shop',
        receipt:
          fault === 'missing-receipt'
            ? undefined
            : {
                outcome: 'prepared',
                includedTurnIds: [],
                includedClaimIds: [],
                delivery: 'unverified',
                outputHash:
                  fault === 'wrong-hash'
                    ? '0'.repeat(64)
                    : createHash('sha256').update(text).digest('hex'),
              },
      }),
    )
    const h = harness(fetchImpl)
    h.get('context-query').value = 'Which database?'
    h.get('context-project').value = 'explicit:shop'
    await h.ui.prepareContextPreview()
    expect(h.get('context-preview-text').textContent).toBe('')
    expect(h.get('context-preview-status').textContent).toContain('could not be verified')
  })
  it('distinguishes busy preparation from no matching memory', async () => {
    const h = harness(vi.fn(async () => response({ text: null, reason: 'writer_busy' })))
    h.get('context-query').value = 'Which database?'
    h.get('context-project').value = 'explicit:shop'
    await h.ui.prepareContextPreview()
    expect(h.get('context-preview-status').textContent).toContain('wallet is busy')
    expect(h.get('context-preview-status').textContent).not.toContain('No match')
  })
  it('discards a late preview after input changes without claiming the backend work was canceled', async () => {
    let finish: (value: unknown) => void = () => {}
    const pending = new Promise((resolve) => {
      finish = resolve
    })
    const h = harness(vi.fn(async () => ({ ok: true, json: async () => pending })))
    h.get('context-query').value = 'Old prompt'
    h.get('context-project').value = 'explicit:shop'
    const old = h.ui.prepareContextPreview()
    h.ui.invalidateContextPreview()
    finish({ text: null, reason: 'no_match' })
    await old
    expect(h.get('context-preview-status').textContent).toContain('Prompt or project changed')
    expect(h.get('context-preview-text').textContent).toBe('')
    expect(h.get('context-preview-run').disabled).toBe(false)
  })
  it('does not start an empty or oversized preview request', async () => {
    const fetchImpl = vi.fn()
    const h = harness(fetchImpl)
    await h.ui.prepareContextPreview()
    h.get('context-query').value = 'x'.repeat(16_385)
    h.get('context-project').value = 'explicit:shop'
    await h.ui.prepareContextPreview()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('OA-1 locks normal draft events while submitted and retains partial effects for inspection', async () => {
    let finish: (value: unknown) => void = () => {}
    const pending = new Promise((resolve) => {
      finish = resolve
    })
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(response(preview))
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(response({ status: 'applying', preview }))
    const h = harness(fetchImpl)
    h.wire()
    await h.fire('owner-correct', 'click')
    await h.fire('owner-replacement', 'input', 'Reviewed statement A')
    await h.fire('owner-preview', 'click')
    const commit = h.fire('owner-commit', 'click')
    expect(h.get('owner-replacement').disabled).toBe(true)
    await h.fire('owner-replacement', 'input', 'Changed statement B')
    await h.fire('owner-correct', 'click')
    await h.fire('owner-preview', 'click')
    finish(response({ operationId: preview.operationId, state: 'partial', durable: false }))
    await commit
    expect(h.ui.state.ownerOperation).toMatchObject({
      status: 'partial',
      preview: { operationId: preview.operationId },
    })
    expect(h.get('owner-result').textContent).toContain('Partially applied')
    expect(h.get('owner-result').textContent).toContain(preview.operationId)
    await h.fire('owner-preview', 'click')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    await h.fire('owner-check', 'click')
    expect(fetchImpl.mock.calls[2]?.[0]).toBe(`/api/lifecycle/operations/${preview.operationId}`)
    expect(h.get('owner-result').textContent).toContain(preview.operationId)
  })
  it('OA-2 a lost result cannot label another draft as a retry of the submitted operation', async () => {
    let reject: (value: unknown) => void = () => {}
    const pending = new Promise((_, fail) => {
      reject = fail
    })
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(response(preview))
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(
        response({ operationId: preview.operationId, state: 'partial', durable: false }),
      )
    const h = harness(fetchImpl)
    h.wire()
    await h.fire('owner-correct', 'click')
    await h.fire('owner-preview', 'click')
    const commit = h.fire('owner-commit', 'click')
    await h.fire('owner-correct', 'click')
    await h.fire('owner-replacement', 'input', 'Another statement')
    await h.fire('owner-preview', 'click')
    reject(new Error('response lost'))
    await commit
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(h.get('owner-commit').textContent).toContain(preview.operationId)
    // Defensive pointer-drift injection in addition to the normal event-path check above.
    h.ui.state.lifecyclePreview = { ...preview, operationId: `op_${'2'.repeat(32)}` }
    await h.fire('owner-commit', 'click')
    const commits = fetchImpl.mock.calls.filter((call) => call[0] === '/api/lifecycle/commit')
    expect(commits.map((call) => JSON.parse(call[1].body).operationId)).toEqual([
      preview.operationId,
      preview.operationId,
    ])
  })
  it('OA-3 changing recovery IDs clears a prior success before a failed inspection', async () => {
    const a = `op_${'1'.repeat(32)}`
    const b = `op_${'2'.repeat(32)}`
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        response({ status: 'complete', preview: { ...preview, operationId: a } }),
      )
      .mockRejectedValueOnce(new Error('inspection unavailable'))
    const h = harness(fetchImpl)
    h.wire()
    await h.ui.inspectOwnerOperation(a)
    expect(h.get('recovery-result').textContent).toContain('is committed')
    await h.fire('recovery-id', 'input', b)
    expect(h.get('recovery-result').textContent).toBe('')
    await h.fire('recovery-inspect', 'click')
    expect(h.get('recovery-result').textContent).toContain(b)
    expect(h.get('recovery-result').textContent).toContain('unknown')
    expect(h.get('recovery-result').textContent).not.toContain('is committed')
  })
  it('preserves the recovery identity while a resume is pending', async () => {
    const id = `op_${'1'.repeat(32)}`
    let finish: (value: unknown) => void = () => {}
    const pending = new Promise((resolve) => {
      finish = resolve
    })
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        response({ status: 'applying', preview: { ...preview, operationId: id } }),
      )
      .mockReturnValueOnce(pending)
    const h = harness(fetchImpl)
    h.wire()
    await h.ui.inspectOwnerOperation(id)
    const commit = h.fire('recovery-confirm', 'click')
    await h.fire('recovery-id', 'input', `op_${'2'.repeat(32)}`)
    expect(h.get('recovery-id').value).toBe(id)
    expect(h.get('recovery-inspect').disabled).toBe(true)
    finish(response({ operationId: id, state: 'complete', durable: true }))
    await commit
    expect(h.get('recovery-result').textContent).toContain(id)
    expect(h.get('recovery-id').disabled).toBe(false)
  })
  it('releases an inspected unused preview only after its matched server expiry refusal', async () => {
    const expired = { ...preview, expiresAt: '2000-01-01T00:00:00Z' }
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        json: async () => ({ code: 'preview_expired', error: 'Expired unused preview' }),
      })
      .mockResolvedValueOnce(response({ status: 'prepared', preview: expired }))
    const h = harness(fetchImpl)
    h.ui.state.lifecyclePreview = expired
    await h.ui.commitOwnerAction()
    expect(h.ui.state.ownerOperation?.status).toBe('unknown')
    await h.ui.inspectOwnerOperation(expired.operationId)
    expect(h.ui.state.ownerOperation?.status).toBe('unused-expired')
    expect(h.get('owner-correct').disabled).toBe(false)
    h.ui.beginOwnerAction('correct')
    expect(h.ui.state.lifecycleAction).toBe('correct')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })
  it('does not use client-side expiry alone to release an unconfirmed submission', async () => {
    const expired = { ...preview, expiresAt: '2000-01-01T00:00:00Z' }
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error('transport lost'))
      .mockResolvedValueOnce(response({ status: 'prepared', preview: expired }))
    const h = harness(fetchImpl)
    h.ui.state.lifecyclePreview = expired
    await h.ui.commitOwnerAction()
    await h.ui.inspectOwnerOperation(expired.operationId)
    expect(h.ui.state.ownerOperation?.status).toBe('unknown')
    expect(h.get('owner-correct').disabled).toBe(true)
    expect(h.get('recovery-result').textContent).toContain('submitted outcome is unconfirmed')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('permits fresh review after a matched stale-policy rejection and unused-plan inspection', async () => {
    const unused = { ...preview, expiresAt: '2999-01-01T00:00:00Z' }
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        json: async () => ({ code: 'stale_policy', error: 'Policy changed' }),
      })
      .mockResolvedValueOnce(response({ status: 'prepared', preview: unused }))
    const h = harness(fetchImpl)
    h.ui.state.lifecyclePreview = unused
    await h.ui.commitOwnerAction()
    await h.ui.inspectOwnerOperation(unused.operationId)
    expect(h.ui.state.ownerOperation?.status).toBe('unused-rejected')
    expect(h.get('owner-correct').disabled).toBe(false)
    expect(h.get('recovery-result').textContent).not.toContain('expired')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })
})


// First-run recall readiness: whole-controller synthetic observations, not browser proof.
const missingConsent = { status: 'needs-review', revision: null, reason: 'missing' }
const readyConsent = {
  status: 'ready', revision: 'f'.repeat(64),
  policy: { schemaVersion: 1, mode: 'same-project', legacyGlobal: 'inspect-only',
    automaticLineage: 'registry-v1', initializedAt: '2026-10-30T00:00:00Z' },
}
function readinessPrivacy(paused = false) {
  return { coverage: 'enrolled-core-effects-only', status: 'enrolled',
    revision: 'prv_' + (paused ? 'b' : 'a').repeat(64), paused, barrier: 'open',
    captureExclusions: { projects: [], sessions: [] },
    effective: { capture: paused ? 'blocked' : 'allowed', recall: paused ? 'blocked' : 'allowed',
      processing: paused ? 'blocked' : 'allowed' } }
}
async function settleReadiness() { await new Promise<void>(resolve => setImmediate(resolve)) }
function deferredReadiness() {
  let resolve!: (value: unknown) => void
  let reject!: (reason: Error) => void
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
describe('guided handoff (synthetic controller only)', () => {
  it('keeps review and return read-only, focused and separate from the example', async () => {
    const policy = vi.fn(async () => response(missingConsent))
    const turnsFetch = vi.fn(async () => response([]))
    const h = harness(policy, { turnsFetch })
    h.wire()
    await settleReadiness()
    const guide = html.match(/<details id="handoff-guide"[\s\S]*?<\/details>/)?.[0] ?? ''
    for (const text of ['dhakira connect claude-code', 'dhakira connect codex', '/hooks',
      'same-project sharing', 'provider', 'disposable project', 'Juniper-47', 'because',
      'Capture verified', 'same folder', 'why', 'source', 'account-wide', 'before sharing',
      'Correct this source', 'Review impact', 'fresh chat']) expect(guide).toContain(text)
    expect(guide).not.toMatch(/dhakira start|Start the daemon/i)
    expect(html).toMatch(/<button type="button" id="source-refresh"[^>]*aria-controls="conversations-list"/)
    expect(html).toMatch(/id="capture-inspection-notice"[^>]*role="status"/)
    expect(h.get('handoff-guide')).toMatchObject({ hidden: false, open: true })
    h.get('handoff-guide').open = false
    await h.fire('recall-readiness-review', 'click')
    await h.fire('policy-return', 'click')
    await settleReadiness()
    expect(h.ui.state.currentPage).toBe('conversations')
    expect(h.get('#page-conversations h1').focus).toHaveBeenCalledOnce()
    expect(h.get('handoff-guide').open).toBe(false)
    expect(h.get('policy-ack').checked).toBe(false)
    expect(h.get('record-input').value).toBe('')
    expect(turnsFetch).toHaveBeenCalledTimes(2)
    for (const call of [...turnsFetch.mock.calls, ...policy.mock.calls])
      expect(call).toMatchObject([expect.stringMatching(/^\/api\/(turns|policy)$/), { method: 'GET' }])
  })

  it('refreshes unfiltered evidence, permits a focused retry and ignores a late read', async () => {
    const stale = deferredReadiness()
    const row = { id: 'turn_demo', tool: 'claude-code', userContent: 'عبّارة', assistantContent: 'OK',
      timestamp: '2026-12-15T00:00:00Z', capture: { state: 'pending' } }
    const turnsFetch = vi.fn().mockResolvedValueOnce(response([])).mockReturnValueOnce(stale.promise)
      .mockRejectedValueOnce(new Error('synthetic offline')).mockResolvedValueOnce(response([row]))
    const h = harness(vi.fn(async () => response(missingConsent)), { turnsFetch })
    h.wire()
    await settleReadiness()
    await h.fire('search-input', 'input', 'ع')
    expect(h.get('conversations-list').innerHTML).toContain('No results')
    expect(h.get('handoff-check').textContent).toContain('Clear search')
    const old = h.fire('handoff-check', 'click')
    expect(h.get('source-refresh').focus).toHaveBeenCalledOnce()
    expect(h.get('search-input').value).toBe('')
    expect(h.get('capture-inspection-notice').textContent).toContain('Checking')
    await h.fire('source-refresh', 'click')
    expect(h.get('capture-inspection-notice').textContent).toContain('Refresh sources to retry')
    await h.fire('source-refresh', 'click')
    stale.resolve(response([]))
    await old
    expect(h.get('handoff-guide').open).toBe(true)
    expect(h.get('source-refresh').focus).toHaveBeenCalledTimes(3)
    expect(h.get('conversations-list').innerHTML).toContain('Capture pending')
    expect(h.get('conversations-list').innerHTML).not.toContain('Capture verified')
    expect(h.get('conversations-count').textContent).toBe('1 shown')
    expect(h.get('capture-inspection-notice').textContent).toContain('does not establish')
    for (const call of turnsFetch.mock.calls) expect(call).toMatchObject(['/api/turns', { method: 'GET' }])
  })
})

describe('first-run recall readiness (synthetic controller only)', () => {
  it('R1 first Source memory load observes missing consent with no writes', async () => {
    const fetchImpl = vi.fn(async () => response({ ...missingConsent, privacy: readinessPrivacy() }))
    const h = harness(fetchImpl, { status: { privacy: readinessPrivacy() } })
    h.wire()
    await settleReadiness()
    expect(h.ui.state.currentPage).toBe('conversations')
    expect(h.ui.state.privacy).toEqual(readinessPrivacy())
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls[0]).toMatchObject(['/api/policy', { method: 'GET' }])
    expect(h.get('recall-readiness-status').textContent).toContain('Review sharing before automatic recall')
    expect(h.get('recall-readiness-status').textContent).toContain('Local inspection remains available')
    expect(h.get('policy-enable').disabled).toBe(true)
    expect(h.get('policy-ack').checked).toBe(false)
    expect(h.get('search-input').disabled).toBe(false)
    expect(h.get('recall-readiness-review').disabled).toBe(false)
  })
  it.each([
    ['invalid', { ...missingConsent, reason: 'invalid' }, 'Sharing policy is invalid'],
    ['null', null, 'Sharing policy response was malformed'],
    ['unknown-status', { status: 'future' }, 'Sharing policy response was malformed'],
    ['incomplete-ready', { status: 'ready' }, 'Sharing policy response was malformed'],
    ['wrong-mode', { ...readyConsent, policy: { ...readyConsent.policy, mode: 'global' } }, 'Sharing policy response was malformed'],
    ['missing-revision', { status: 'needs-review', reason: 'missing' }, 'Sharing policy response was malformed'],
  ])('R2 %s never becomes an enable shortcut', async (_name, body, message) => {
    const fetchImpl = vi.fn(async (_path: string, _options: unknown) => response(body))
    const h = harness(fetchImpl, {})
    h.wire()
    await settleReadiness()
    h.get('policy-ack').checked = true
    await h.fire('policy-ack', 'change')
    await h.ui.enablePolicy()
    expect(h.get('recall-readiness-status').textContent).toContain(message)
    expect(h.get('recall-readiness-status').textContent).not.toContain('Review sharing before automatic recall')
    expect(h.get('policy-ack').disabled).toBe(true)
    expect(h.get('policy-enable').disabled).toBe(true)
    expect(fetchImpl.mock.calls.every(call => (call[1] as { method: string }).method === 'GET')).toBe(true)
  })
  it('R2 failed observation clears formerly missing consent instead of retaining enable authority', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(response(missingConsent))
      .mockRejectedValueOnce(new Error('synthetic offline'))
    const h = harness(fetchImpl, {})
    await h.ui.loadPolicy()
    h.get('policy-ack').checked = true
    await h.ui.loadPolicy()
    // Defensive direct call cannot bypass disabled/unknown state.
    await h.ui.enablePolicy()
    expect(h.get('recall-readiness-status').textContent).toContain('Sharing policy could not be checked')
    expect(h.get('policy-enable').disabled).toBe(true)
    expect(h.get('policy-ack').disabled).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })
  it.each(['late-missing', 'late-failure'] as const)('R2 %s cannot overwrite a newer explicit enable result', async mode => {
    const stale = deferredReadiness()
    const fetchImpl = vi.fn().mockResolvedValueOnce(response(missingConsent))
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(response(missingConsent))
      .mockResolvedValueOnce(response(readyConsent))
      .mockResolvedValueOnce(response(readyConsent))
    const h = harness(fetchImpl, {})
    h.wire()
    await settleReadiness()
    // Keep this race test independent of the separately asserted boot defect.
    if (fetchImpl.mock.calls.length === 0) await h.ui.loadPolicy()
    h.get('policy-ack').checked = true
    await h.fire('policy-ack', 'change')
    const old = h.ui.loadPolicy()
    // A newer read observes missing consent, allowing an explicit reviewed grant.
    await h.ui.loadPolicy()
    h.get('policy-ack').checked = true
    await h.fire('policy-ack', 'change')
    await h.ui.enablePolicy()
    if (mode === 'late-failure') stale.reject(new Error('late offline'))
    else stale.resolve(response(missingConsent))
    await old
    expect(h.get('recall-readiness-status').textContent).toContain('Same-project sharing enabled')
    expect(h.ui.state.policy?.status).toBe('ready')
    expect(h.get('policy-enable').disabled).toBe(true)
    expect(fetchImpl.mock.calls.filter(call => call[1]?.method === 'POST')).toHaveLength(1)
  })
  it('when the writer is busy, rechecks sharing without silently repeating consent', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(response(missingConsent))
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ code: 'writer_busy' }) })
      .mockResolvedValueOnce(response(missingConsent))
    const h = harness(fetchImpl, {})
    h.wire()
    await settleReadiness()
    h.get('policy-ack').checked = true
    await h.fire('policy-ack', 'change')
    await h.fire('policy-enable', 'click')
    expect(h.get('policy-status').textContent).toContain('wallet is busy')
    expect(h.get('policy-ack').checked).toBe(false)
    expect(h.get('policy-enable').disabled).toBe(true)
    await h.fire('policy-refresh', 'click')
    expect(h.get('policy-ack').disabled).toBe(false)
    expect(h.get('policy-enable').disabled).toBe(true)
    expect(fetchImpl.mock.calls.map(call => call[1]?.method)).toEqual(['GET', 'POST', 'GET'])
  })
  it('R2 loading keeps consent controls disabled and source inspection available', async () => {
    const pending = deferredReadiness()
    const fetchImpl = vi.fn(async () => pending.promise)
    const h = harness(fetchImpl, {})
    h.wire()
    await settleReadiness()
    expect(h.get('recall-readiness-status').textContent).toContain('Checking sharing consent')
    expect(h.get('policy-ack').disabled).toBe(true)
    expect(h.get('policy-enable').disabled).toBe(true)
    expect(h.get('search-input').disabled).toBe(false)
    pending.resolve(response(missingConsent))
    await settleReadiness()
    expect(h.get('recall-readiness-status').textContent).toContain('Review sharing before automatic recall')
  })
  it('R2 late source-detail policy cannot overwrite explicit consent or newer privacy', async () => {
    const stale = deferredReadiness()
    let reads = 0
    let granted = false
    const fetchImpl = vi.fn(async (path: string, options: unknown) => {
      if (path.startsWith('/api/lifecycle/records/'))
        return response({ ref: { kind: 'turn', id: 'turn_source', revision: 'a'.repeat(64) },
          projectId: 'explicit:shop', state: 'current', lifecycle: 'active', authority: 'dialogue' })
      expect(path).toBe('/api/policy')
      if ((options as { method: string }).method === 'POST') granted = true
      else if (++reads === 2) return stale.promise
      return response(granted ? readyConsent : missingConsent)
    })
    const h = harness(fetchImpl, {})
    h.wire()
    await settleReadiness()
    const detail = h.ui.loadOwnerDetail('turn_source')
    h.get('policy-ack').checked = true
    await h.fire('policy-ack', 'change')
    await h.fire('policy-enable', 'click')
    const paused = readinessPrivacy(true)
    h.ui.state.privacyEpoch++
    h.ui.renderPrivacy(paused)
    stale.resolve(response({ ...missingConsent, privacy: readinessPrivacy(false) }))
    await detail
    expect(h.ui.state.policy?.status).toBe('ready')
    expect(h.ui.state.privacy).toEqual(paused)
    expect(h.get('recall-readiness-status').textContent).toContain('Same-project sharing enabled')
    expect(h.get('recall-readiness-privacy').textContent).toContain('Automatic memory is paused')
    expect(h.get('policy-enable').disabled).toBe(true)
    expect(fetchImpl.mock.calls.filter(call => (call[1] as { method: string }).method === 'POST')).toHaveLength(1)
  })
  it('R2 a late consent read never replaces a newer privacy observation', async () => {
    const stale = deferredReadiness()
    const h = harness(vi.fn(async () => stale.promise), {})
    const old = h.ui.loadPolicy()
    h.ui.state.privacyEpoch++
    const paused = readinessPrivacy(true)
    h.ui.renderPrivacy(paused)
    stale.resolve(response({ ...readyConsent, privacy: readinessPrivacy(false) }))
    await old
    expect(h.ui.state.privacy).toEqual(paused)
    expect(h.get('recall-readiness-privacy').textContent).toContain('Automatic memory is paused')
    expect(h.get('recall-readiness-status').textContent).toContain('Same-project sharing enabled')
  })
  it.each(['paused', 'unavailable', 'unpaused', 'unconfirmed'] as const)(
    'R3 ready consent remains separate from %s privacy and delivery', async mode => {
      const privacy = mode === 'unavailable' ? null : readinessPrivacy(mode === 'paused')
      const h = harness(vi.fn(async () => response(readyConsent)), { status: { privacy } })
      if (mode === 'unconfirmed') h.ui.state.privacyOperation = { operationId: 'pop_' + 'c'.repeat(32), state: 'unconfirmed' }
      h.wire()
      await settleReadiness()
      const consent = h.get('recall-readiness-status').textContent
      expect(consent).toContain('Same-project sharing enabled')
      expect(consent).toContain('Capture, indexing and delivery are separate')
      expect(consent).not.toMatch(/memory (works|is ready)|recall is working/i)
      expect(h.get('recall-readiness-privacy').textContent).toContain({
        paused: 'Automatic memory is paused', unavailable: 'Owner/privacy availability is unconfirmed',
        unpaused: 'Pause is off', unconfirmed: 'Privacy change is unconfirmed',
      }[mode])
      expect(h.get('search-input').disabled).toBe(false)
    },
  )
  it('R4 native button targets focusable sharing heading; navigation never grants consent', async () => {
    const fetchImpl = vi.fn(async (_path: string, _options: unknown) => response(missingConsent))
    const h = harness(fetchImpl, { status: { privacy: readinessPrivacy() } })
    h.wire()
    await settleReadiness()
    await h.fire('recall-readiness-review', 'click')
    await settleReadiness()
    expect(h.ui.state.currentPage).toBe('settings')
    expect(h.get('policy-title').focus).toHaveBeenCalledOnce()
    expect(html).toMatch(/<button\b[^>]*type="button"[^>]*id="recall-readiness-review"/)
    expect(html).toMatch(/<h2\b[^>]*id="policy-title"[^>]*tabindex="-1"/)
    expect(html).toMatch(/id="recall-readiness-status"[^>]*role="status"/)
    expect(fetchImpl.mock.calls.every(call => (call[1] as { method: string }).method === 'GET')).toBe(true)
    await h.fire('policy-enable', 'click')
    expect(fetchImpl.mock.calls.some(call => (call[1] as { method: string }).method === 'POST')).toBe(false)
    h.get('policy-ack').checked = true
    await h.fire('policy-ack', 'change')
    expect(h.get('policy-enable').disabled).toBe(false)
    expect(fetchImpl.mock.calls.some(call => (call[1] as { method: string }).method === 'POST')).toBe(false)
  })
  it('R4 only explicit acknowledged grant posts and refreshes the initial notice', async () => {
    let granted = false
    const fetchImpl = vi.fn(async (_path: string, options: unknown) => {
      const request = options as { method: string; body?: string }
      if (request.method === 'POST') {
        expect(JSON.parse(request.body!)).toEqual({ mode: 'same-project', acknowledgeLegacyOmission: true })
        granted = true
      }
      return response(granted ? readyConsent : missingConsent)
    })
    const h = harness(fetchImpl, {})
    h.wire()
    await settleReadiness()
    await h.ui.enablePolicy()
    expect(granted).toBe(false)
    h.get('policy-ack').checked = true
    await h.fire('policy-ack', 'change')
    await h.fire('policy-enable', 'click')
    expect(granted).toBe(true)
    expect(fetchImpl.mock.calls.filter(call => (call[1] as { method: string }).method === 'POST')).toHaveLength(1)
    expect(h.get('recall-readiness-status').textContent).toContain('Same-project sharing enabled')
    expect(h.get('policy-enable').disabled).toBe(true)
  })
  it('R4 lost grant response stays unknown and cannot automatically resubmit', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(response(missingConsent))
      .mockRejectedValueOnce(new Error('lost grant result'))
    const h = harness(fetchImpl, {})
    h.wire()
    await settleReadiness()
    h.get('policy-ack').checked = true
    await h.fire('policy-ack', 'change')
    await h.fire('policy-enable', 'click')
    expect(h.get('policy-status').textContent).toContain('Sharing change outcome is unconfirmed')
    expect(h.get('policy-enable').disabled).toBe(true)
    await h.ui.enablePolicy()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    fetchImpl.mockResolvedValueOnce(response(readyConsent))
    await h.fire('policy-refresh', 'click')
    expect(h.get('recall-readiness-status').textContent).toContain('Same-project sharing enabled')
    expect(fetchImpl.mock.calls.filter(call => call[1]?.method === 'POST')).toHaveLength(1)
    expect(fetchImpl.mock.calls[2]).toMatchObject(['/api/policy', { method: 'GET' }])
  })
})

// Bounded independent-review repairs: actual controller requests and retained outcomes.
describe('readiness repair F1 F2', () => {
  it.each(['missing', 'ready'] as const)(
    'F1 detail begun during grant cannot replace unknown outcome with late %s consent',
    async late => {
      const grantReply = deferredReadiness()
      const detailReply = deferredReadiness()
      let reads = 0
      const detail = { ref: { kind: 'turn', id: 'turn_source', revision: 'a'.repeat(64) },
        projectId: 'explicit:shop', state: 'current', lifecycle: 'active', authority: 'dialogue' }
      const fetchImpl = vi.fn(async (path: string, options: unknown) => {
        if (path.startsWith('/api/lifecycle/records/')) return response(detail)
        expect(path).toBe('/api/policy')
        if ((options as { method: string }).method === 'POST') return grantReply.promise
        if (++reads === 1) return response(missingConsent)
        if (reads === 2) return detailReply.promise
        return response(readyConsent)
      })
      const h = harness(fetchImpl, {})
      h.wire()
      await settleReadiness()
      h.get('policy-ack').checked = true
      await h.fire('policy-ack', 'change')
      const grant = h.fire('policy-enable', 'click')
      expect(h.ui.state.policyBusy).toBe(true)
      const inspecting = h.ui.loadOwnerDetail('turn_source')
      expect(reads).toBe(2)
      grantReply.reject(new Error('synthetic lost grant response'))
      await grant
      expect(h.ui.state.policyBusy).toBe(false)
      expect(h.get('policy-status').textContent).toContain('Sharing change outcome is unconfirmed')
      detailReply.resolve(response(late === 'missing' ? missingConsent : readyConsent))
      await inspecting
      expect(h.get('policy-status').textContent).toContain('Sharing change outcome is unconfirmed')
      expect(h.ui.state.policy).toBeNull()
      expect(h.get('policy-ack').checked).toBe(false)
      expect(h.get('policy-ack').disabled).toBe(true)
      expect(h.get('policy-enable').disabled).toBe(true)
      expect(h.ui.state.lifecycleDetail).toEqual(detail)
      expect(h.get('owner-controls').classList.contains('hidden')).toBe(false)
      // A genuinely new post-settlement inspection may reconcile consent, without retrying grant.
      await h.ui.loadOwnerDetail('turn_source')
      expect(h.get('policy-status').textContent).toContain('Same-project sharing enabled')
      expect(h.ui.state.policy?.status).toBe('ready')
      expect(fetchImpl.mock.calls.filter(call => (call[1] as { method: string }).method === 'POST')).toHaveLength(1)
    },
  )
  it.each(['complete', 'unconfirmed'] as const)(
    'F2 matched status failure invalidates availability, retains %s operation, then recovers',
    async operationState => {
      const original = readinessPrivacy()
      const next = { ...readinessPrivacy(), revision: 'prv_' + 'e'.repeat(64) }
      const statusFetch = vi.fn().mockResolvedValueOnce(response({ privacy: original }))
        .mockRejectedValueOnce(new Error('synthetic owner unavailable'))
        .mockResolvedValueOnce(response({ privacy: next }))
      const h = harness(vi.fn(async () => response(readyConsent)), { statusFetch })
      h.wire()
      await settleReadiness()
      const operation = { operationId: 'pop_' + 'd'.repeat(32), state: operationState }
      h.ui.state.privacyOperation = operation
      h.get('privacy-operation-id').value = operation.operationId
      const previousEpoch = h.ui.state.privacyEpoch
      await h.ui.loadSettings()
      expect(h.ui.state.privacyEpoch).toBe(previousEpoch + 1)
      expect(h.ui.state.privacy).toEqual(original)
      expect(h.ui.state.privacyOperation).toBe(operation)
      expect(h.get('privacy-operation-id').value).toBe(operation.operationId)
      expect(h.get('recall-readiness-privacy').textContent).toContain('Owner/privacy availability is unconfirmed')
      expect(h.get('recall-readiness-privacy').textContent).toContain('last observed')
      expect(h.get('recall-readiness-privacy').textContent).not.toContain('permits fresh work')
      expect(h.get('status-dot-label').textContent).toContain('unconfirmed')
      // Neither a separate consent GET nor re-rendering retained privacy repairs failed availability.
      await h.ui.loadPolicy()
      h.ui.renderPrivacy(h.ui.state.privacy)
      expect(h.get('recall-readiness-privacy').textContent).toContain('Owner/privacy availability is unconfirmed')
      expect(h.get('status-dot-label').textContent).toContain('unconfirmed')
      await h.ui.loadSettings()
      expect(h.get('recall-readiness-privacy').textContent).not.toContain('last observed')
      expect(h.ui.state.privacyOperation).toBe(operation)
      if (operationState === 'complete') {
        expect(h.ui.state.privacy).toEqual(next)
        expect(h.get('recall-readiness-privacy').textContent).toContain('permits fresh work')
      } else {
        expect(h.ui.state.privacy).toEqual(original)
        expect(h.get('recall-readiness-privacy').textContent).toContain('Privacy change is unconfirmed')
        expect(h.get('recall-readiness-privacy').textContent).not.toContain('permits fresh work')
        expect(h.get('incognito-toggle').disabled).toBe(true)
      }
      expect(statusFetch).toHaveBeenCalledTimes(3)
    },
  )
  it.each(['settings', 'boot'] as const)(
    'F2 stale %s failure cannot downgrade a newer accepted status observation', async origin => {
      const stale = deferredReadiness()
      const next = { ...readinessPrivacy(), revision: 'prv_' + 'f'.repeat(64) }
      const statusFetch = vi.fn()
      if (origin === 'settings') statusFetch.mockResolvedValueOnce(response({ privacy: readinessPrivacy() }))
      statusFetch.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(response({ privacy: next }))
      const h = harness(vi.fn(async () => response(readyConsent)), { statusFetch })
      h.wire()
      await settleReadiness()
      const old = origin === 'settings' ? h.ui.loadSettings() : undefined
      await h.ui.loadSettings()
      const acceptedEpoch = h.ui.state.privacyEpoch
      const notice = h.get('recall-readiness-privacy').textContent
      const dot = h.get('status-dot-label').textContent
      expect(notice).toContain('permits fresh work')
      stale.reject(new Error('stale failed observation'))
      await old
      await settleReadiness()
      expect(h.ui.state.privacyEpoch).toBe(acceptedEpoch)
      expect(h.ui.state.privacy).toEqual(next)
      expect(h.get('recall-readiness-privacy').textContent).toBe(notice)
      expect(h.get('status-dot-label').textContent).toBe(dot)
    },
  )
})
