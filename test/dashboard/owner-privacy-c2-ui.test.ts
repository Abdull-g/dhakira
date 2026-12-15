// Actual whole app.js in a synthetic DOM. No rendered accessibility claim.
import { readFileSync } from 'node:fs'
import { createContext, Script } from 'node:vm'
import { expect, it, vi } from 'vitest'
const source = readFileSync(new URL('../../src/dashboard/public/app.js', import.meta.url), 'utf8')
const html = readFileSync(new URL('../../src/dashboard/public/index.html', import.meta.url), 'utf8')
const rev = 'prv_' + 'a'.repeat(64), eventId = 'event_' + 'b'.repeat(32), digest = 'c'.repeat(64)
const op = 'pop_' + 'd'.repeat(32)
function snapshot(paused = true) { return { coverage: 'enrolled-core-effects-only', status: 'enrolled', revision: rev,
  paused, barrier: 'open', captureExclusions: { projects: [], sessions: [] },
  effective: { capture: paused ? 'blocked' : 'allowed', recall: paused ? 'blocked' : 'allowed', processing: paused ? 'blocked' : 'allowed' } } }
type Wire = { status?: number; body: unknown }
type Handler = (path: string, body: Record<string, unknown> | undefined) => Promise<Wire>
function harness(handler?: Handler, saved = new Map<string, string>()) {
  const nodes = new Map<string, ReturnType<typeof element>>()
  function element() {
    const handlers = new Map<string, (event: unknown) => unknown>()
    return { checked: false, disabled: false, hidden: false, textContent: '', innerHTML: '', value: '',
      dataset: {} as Record<string, string>, children: [] as unknown[], focus: vi.fn(), handlers,
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener(name: string, callback: (event: unknown) => unknown) { handlers.set(name, callback) },
      appendChild(child: unknown) { this.children.push(child); return child },
      replaceChildren(...children: unknown[]) { this.children = children },
      setAttribute() {}, removeAttribute() {}, querySelectorAll() { return [] },
    }
  }
  const get = (id: string) => { if (!nodes.has(id)) nodes.set(id, element()); return nodes.get(id)! }
  const calls: { path: string; body?: Record<string, unknown> }[] = []
  const storage = { getItem: (k: string) => saved.get(k) ?? null,
    setItem: vi.fn((k: string, v: string) => { saved.set(k, v) }), removeItem: (k: string) => saved.delete(k) }
  const context = createContext({ document: { getElementById: get, createElement: element,
    querySelectorAll: () => [], addEventListener() {} }, localStorage: storage,
    console, setTimeout, clearTimeout, AbortController,
    fetch: async (path: string, opts: { body?: string } = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : undefined
      calls.push({ path, body })
      let reply: Wire
      if (handler) reply = await handler(path, body)
      else if (path === '/api/turns') reply = { body: [] }
      else if (path === '/api/status' || path === '/api/policy') reply = { body: { privacy: snapshot() } }
      else if (path === '/api/policy/resolve-project') reply = { body: { projectId: 'explicit:new-project' } }
      else if (path === '/api/record/preview') reply = { body: { ok: true, eventId, normalizedContentDigest: digest, privacy: snapshot() } }
      else reply = { body: { operationId: op, previewDigest: digest, expectedRevision: rev,
        expiresAt: new Date(Date.now() + 60000).toISOString(), change: body?.change, changed: true,
        before: snapshot(), after: { paused: true, captureExclusions: { projects: ['explicit:new-project'], sessions: [] } },
        warnings: ['no-erasure', 'no-replay', 'already-delivered-not-retractable', 'core-effects-only'], enrollment: 'already-enrolled' } }
      return { status: reply.status ?? 200, ok: (reply.status ?? 200) === 200,
        headers: { get: () => 'complete' }, json: async () => reply.body }
    } })
  new Script(source).runInContext(context)
  const run = (code: string): unknown => new Script(code).runInContext(context)
  const call = (name: string, ...args: unknown[]) => run(name + '(' + args.map(v => JSON.stringify(v)).join(',') + ')') as Promise<void>
  run('state.privacy=' + JSON.stringify(snapshot()))
  return { get, calls, storage, saved, run, call }
}
it('D1 RED whole-app exclusion controller resolves then previews an exact project without commit', async () => {
  const h = harness()
  await h.call('init')
  await Promise.resolve()
  expect(h.get('exclusion-resolve').handlers.has('click')).toBe(true)
  h.get('exclusion-input').value = 'New Project'
  await h.call('resolveCaptureProject')
  expect(h.get('exclusion-resolved').textContent).toContain('explicit:new-project')
  await h.call('previewCaptureExclusion')
  expect(h.calls.find(c => c.path === '/api/policy/preview')?.body).toEqual({ expectedRevision: rev,
    change: { kind: 'exclude-project', projectId: 'explicit:new-project' } })
  expect(h.calls.some(c => c.path === '/api/policy/commit')).toBe(false)
  expect(h.get('privacy-confirm').focus).toHaveBeenCalled()
  expect(h.get('incognito-toggle').checked).toBe(true)
  await h.call('cancelPrivacyPreview')
  expect(h.get('exclusion-preview').focus).toHaveBeenCalled()
})
it('D2 D3 exact native selections and removal preserve sibling tool identity and historical strings', async () => {
  const h = harness()
  const target = { projectId: 'قديم <مشروع>', session: { tool: 'codex', sessionId: 'native:same' }, evidence: 'committed' }
  h.run('state.turns=' + JSON.stringify([{ captureTarget: target }, { captureTarget: { ...target, session: { tool: 'claude-code', sessionId: 'native:same' } } },
    { sessionId: 'hooksess_fake', projectId: 'fp:bad' }]))
  await h.call('renderCaptureExclusions')
  expect(h.get('exclusion-target').children).toHaveLength(3)
  h.get('exclusion-target').value = JSON.stringify(target)
  await h.call('selectCaptureTarget')
  h.get('exclusion-scope').value = 'session'
  await h.call('previewCaptureExclusion')
  expect(h.calls.at(-1)?.body?.change).toEqual({ kind: 'exclude-session', projectId: target.projectId, ...target.session })
  await h.call('cancelPrivacyPreview')
  await h.call('previewCaptureRemoval', { projectId: target.projectId, tool: 'claude-code', sessionId: 'native:same' })
  expect(h.calls.at(-1)?.body?.change).toEqual({ kind: 'remove-session-exclusion', projectId: target.projectId, tool: 'claude-code', sessionId: 'native:same' })
  await h.call('cancelPrivacyPreview')
  h.get('exclusion-target').value = JSON.stringify({ projectId: 'fp:bad', session: { tool: 'codex', sessionId: 'hooksess_fake' }, evidence: 'committed' })
  await h.call('selectCaptureTarget')
  expect(h.get('exclusion-preview').disabled).toBe(true)
})
it('D4 selection change invalidates reordered preview replies', async () => {
  let release!: (wire: Wire) => void
  const delayed = new Promise<Wire>(r => { release = r })
  const h = harness(async path => path === '/api/policy' ? { body: { privacy: snapshot() } } : delayed)
  const pending = h.call('producePrivacyPreview', { kind: 'exclude-project', projectId: 'explicit:one' }, 'exclusion-preview')
  await Promise.resolve(); await Promise.resolve()
  await h.call('invalidateCaptureSelection')
  release({ body: { operationId: op, previewDigest: digest, expectedRevision: rev,
    change: { kind: 'exclude-project', projectId: 'explicit:one' }, after: snapshot() } })
  await pending
  expect(h.run('state.privacyPreview')).toBeNull()
  expect(h.get('privacy-confirm').disabled).toBe(true)
})
it('D6 paused review needs explicit checkbox; input/revision edits invalidate unsubmitted preview', async () => {
  const h = harness()
  h.get('record-input').value = ' reviewed <plain> content '
  await h.call('renderPrivacy', snapshot())
  expect(h.get('record-submit').disabled).toBe(false)
  await h.call('recordMemory')
  expect(h.get('record-confirm').disabled).toBe(true)
  expect(h.get('record-review').textContent).toContain(' reviewed <plain> content ')
  await h.call('confirmRecordMemory')
  expect(h.calls.some(c => c.path === '/api/record')).toBe(false)
  h.get('record-ack').checked = true
  await h.call('renderRecord')
  expect(h.get('record-confirm').disabled).toBe(false)
  await h.call('invalidateRecordDraft')
  expect(h.run('state.recordDraft')).toBeNull()
  await h.call('recordMemory')
  await h.call('renderPrivacy', { ...snapshot(), revision: 'prv_' + 'e'.repeat(64) })
  expect(h.run('state.recordDraft')).toBeNull()
})
it.each(['lost', 'mismatch', 'pending-index'] as const)('D7 D8 metadata-before-send, retained event and truthful %s inspection', async mode => {
  const saved = new Map<string, string>()
  const h = harness(async (path, body) => {
    if (path === '/api/record/preview') return { body: { ok: true, eventId, normalizedContentDigest: digest, privacy: snapshot() } }
    if (path === '/api/record') {
      expect(JSON.parse(saved.get('dhakira:record-event')!)).toEqual({ eventId, normalizedContentDigest: digest, acknowledgedPrivacyRevision: rev })
      expect(body).toEqual({ content: 'exact reviewed', eventId, privacyAcknowledgment: {
        kind: 'record-while-paused', eventId, normalizedContentDigest: digest, privacyRevision: rev } })
      if (mode === 'lost') throw new Error('lost')
      return { body: { ok: true, submitted: { eventId, normalizedContentDigest: digest, acknowledgedPrivacyRevision: rev },
        turnPair: { eventId: mode === 'mismatch' ? 'event_' + 'f'.repeat(32) : eventId,
          id: 'turn_' + eventId.slice(6), durable: true, captureState: 'committed', indexed: false, duplicate: true,
          followUp: { index: 'pending', extraction: 'not-required' } } } }
    }
    expect(path).toBe('/api/record/events/' + eventId)
    return { body: { ok: true, eventId, state: 'committed', durable: true,
      record: { turnId: 'turn_' + eventId.slice(6), normalizedContentDigest: digest, privacyRevision: rev, planHash: digest },
      index: 'not-checked', extraction: 'not-required' } }
  }, saved)
  h.get('record-input').value = 'exact reviewed'
  await h.call('recordMemory')
  h.get('record-ack').checked = true
  await h.call('confirmRecordMemory')
  expect(saved.get('dhakira:record-event')).not.toContain('exact reviewed')
  expect(h.get('incognito-toggle').checked).toBe(true)
  expect(h.get('record-inspect').focus).toHaveBeenCalled()
  if (mode === 'pending-index') expect(h.get('record-status').textContent).toMatch(/lexical registration pending\/not rechecked/i)
  else expect(h.get('record-input').value).toBe('exact reviewed')
  const reload = harness(async path => {
    expect(path).toBe('/api/record/events/' + eventId)
    return { body: { ok: true, eventId, state: 'unknown', durable: false, record: null, index: 'not-checked', extraction: 'not-required' } }
  }, saved)
  await reload.call('restoreRecordEvent')
  await reload.call('inspectRecordEvent')
  await reload.call('startDifferentRecord')
  expect(saved.has('dhakira:record-event')).toBe(true)
  expect(reload.get('record-submit').disabled).toBe(true)
  await h.call('inspectRecordEvent')
  expect(h.get('record-status').textContent).toMatch(/historical/i)
  expect(h.get('record-status').textContent).toMatch(/not.checked/i)
})
it('D7 storage failure prevents submission and D9 native labels remain distinct from recall consent', async () => {
  const h = harness()
  h.get('record-input').value = 'one source'
  await h.call('recordMemory')
  h.get('record-ack').checked = true
  h.storage.setItem.mockImplementation(() => { throw new Error('full') })
  await h.call('confirmRecordMemory')
  expect(h.calls.some(c => c.path === '/api/record')).toBe(false)
  for (const id of ['exclusion-target', 'exclusion-input', 'exclusion-scope', 'record-ack'])
    expect(html).toContain('for="' + id + '"')
  expect(html).toContain('future captures only')
  expect(html).toContain('does not erase saved sources')
  expect(html).toContain('role="status"')
  expect(html).toContain('id="policy-ack"')
  expect(html).toContain('id="owner-context"')
})

// S0/S1/S2 review regressions: append-only; complete production DTOs, whole app + init.
import type { PrivacySnapshot, PrivacyPreview, PrivacyOperation } from '../../src/store/owner-privacy-types.js'
type ReviewHarness = ReturnType<typeof harness>
function reviewSnapshot(status: 'legacy' | 'enrolled' = 'enrolled', revision = rev, paused = false): PrivacySnapshot {
  return { coverage: 'enrolled-core-effects-only', status, revision, paused, barrier: 'open',
    captureExclusions: { projects: [], sessions: [] },
    effective: { capture: paused ? 'blocked' : 'allowed', recall: paused ? 'blocked' : 'allowed', processing: paused ? 'blocked' : 'allowed' } }
}
function reviewPreview(before: PrivacySnapshot, projectId: string): PrivacyPreview {
  return { operationId: op, previewDigest: digest, expectedRevision: before.revision!,
    expiresAt: new Date(Date.now() + 60000).toISOString(), change: { kind: 'exclude-project', projectId },
    changed: !before.captureExclusions.projects.includes(projectId), before,
    after: { paused: before.paused!, captureExclusions: {
      projects: [...before.captureExclusions.projects.filter(p => p !== projectId), projectId],
      sessions: [...before.captureExclusions.sessions] } },
    warnings: ['no-erasure', 'no-replay', 'already-delivered-not-retractable', 'core-effects-only'],
    enrollment: before.status === 'legacy' ? 'first-change-holds-old-work' : 'already-enrolled' }
}
function reviewOperation(id: string, current: PrivacySnapshot): PrivacyOperation {
  return { receipt: { coverage: 'enrolled-core-effects-only', operationId: id, fromRevision: rev,
    toRevision: current.revision, state: 'complete', durable: true, changed: true, effective: current.effective,
    pendingWork: 'held-not-replayed', derived: 'omitted-or-revalidate', alreadyDelivered: 'not-retractable' },
    current, historical: false }
}
function reviewHarness(current: PrivacySnapshot, previewReply?: (project: string) => Promise<Wire>, inspectionReply?: (id: string) => Promise<Wire>) {
  return harness(async (path, body) => {
    if (path === '/api/turns') return { body: [] }
    if (path === '/api/status' || path === '/api/policy') return { body: { privacy: current } }
    if (path === '/api/policy/resolve-project') return { body: { projectId: 'explicit:' + String(body?.input) } }
    if (path === '/api/policy/preview') {
      const change = body?.change as { kind: string; projectId: string }
      expect(body?.expectedRevision).toBe(current.revision)
      expect(change.kind).toBe('exclude-project')
      return previewReply ? previewReply(change.projectId) : { body: reviewPreview(current, change.projectId) }
    }
    if (path.startsWith('/api/policy/operations/') && inspectionReply) return inspectionReply(path.slice('/api/policy/operations/'.length))
    throw new Error('Unexpected synthetic request: ' + path)
  })
}
async function reviewInit(h: ReviewHarness) {
  await h.call('init')
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(h.calls.filter(c => c.path === '/api/status')).toHaveLength(1)
  expect(h.calls.filter(c => c.path === '/api/turns')).toHaveLength(1)
  expect(h.get('privacy-inspect').handlers.has('click')).toBe(true)
  expect(h.get('privacy-operation-id').handlers.has('keydown')).toBe(true)
}
async function reviewEvent(h: ReviewHarness, id: string, name: string, event: unknown = {}) {
  const listener = h.get(id).handlers.get(name)
  expect(listener, id + ':' + name + ' registered by actual init').toBeTypeOf('function')
  await listener!(event)
  await new Promise<void>(resolve => setImmediate(resolve))
}
async function reviewResolve(h: ReviewHarness, input: string) {
  h.get('exclusion-input').value = input
  await reviewEvent(h, 'exclusion-input', 'input')
  await reviewEvent(h, 'exclusion-resolve', 'click')
  expect(h.get('exclusion-resolved').textContent).toContain('explicit:' + input)
  expect(h.get('exclusion-preview').disabled).toBe(false)
}
function reviewDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}
it.each(['enrolled', 'legacy'] as const)('S0 complete %s preview reaches eligible confirm without automatic commit', async status => {
  const current = reviewSnapshot(status)
  const h = reviewHarness(current)
  await reviewInit(h)
  await reviewResolve(h, 'healthy')
  await reviewEvent(h, 'exclusion-preview', 'click')
  expect(h.run('state.privacyPreview')).toMatchObject({ before: current,
    enrollment: status === 'legacy' ? 'first-change-holds-old-work' : 'already-enrolled',
    warnings: ['no-erasure', 'no-replay', 'already-delivered-not-retractable', 'core-effects-only'] })
  expect(h.get('privacy-confirm').disabled).toBe(false)
  expect(h.get('privacy-confirm').focus).toHaveBeenCalled()
  expect(h.run('state.privacyBusy')).toBe(false)
  expect(h.run('state.privacy')).toEqual(current)
  expect(h.get('privacy-result').textContent.includes('First enrollment holds old pending work.')).toBe(status === 'legacy')
  expect(h.calls.filter(c => c.path === '/api/policy/preview')).toHaveLength(1)
  expect(h.calls.filter(c => c.path === '/api/policy/commit')).toHaveLength(0)
})
it('S0 delayed valid obsolete preview neither revives nor clears a newer request', async () => {
  const current = reviewSnapshot()
  const first = reviewDeferred<Wire>(), second = reviewDeferred<Wire>()
  const firstEntered = reviewDeferred<void>(), secondEntered = reviewDeferred<void>()
  const h = reviewHarness(current, async project => {
    if (project === 'explicit:old') { firstEntered.resolve(); return first.promise }
    expect(project).toBe('explicit:new')
    secondEntered.resolve(); return second.promise
  })
  await reviewInit(h)
  await reviewResolve(h, 'old')
  const oldRequest = reviewEvent(h, 'exclusion-preview', 'click')
  await firstEntered.promise
  expect(h.run('state.privacyBusy')).toBe(true)
  await reviewResolve(h, 'new')
  const newRequest = reviewEvent(h, 'exclusion-preview', 'click')
  await secondEntered.promise
  const newerEpoch = h.run('state.privacyEpoch')
  first.resolve({ body: reviewPreview(current, 'explicit:old') })
  await oldRequest
  expect(h.run('state.privacyEpoch')).toBe(newerEpoch)
  expect(h.run('state.privacyPreview')).toBeNull()
  expect(h.run('state.privacyBusy')).toBe(true)
  expect(h.get('privacy-confirm').disabled).toBe(true)
  second.resolve({ body: reviewPreview(current, 'explicit:new') })
  await newRequest
  expect(h.run('state.privacyPreview')).toMatchObject({ before: current, change: { kind: 'exclude-project', projectId: 'explicit:new' } })
  expect(h.run('state.privacyBusy')).toBe(false)
  expect(h.get('privacy-confirm').disabled).toBe(false)
  expect(h.calls.filter(c => c.path === '/api/policy/preview')).toHaveLength(2)
  expect(h.calls.filter(c => c.path === '/api/policy/commit')).toHaveLength(0)
})
it('S1 explicit inspection of R2 retires R1 preview and releases only its own busy state', async () => {
  const current = reviewSnapshot(), next = reviewSnapshot('enrolled', 'prv_' + 'e'.repeat(64), true)
  next.captureExclusions = { projects: ['explicit:other'], sessions: [{ projectId: 'قديم <مشروع>', tool: 'codex', sessionId: 'native:other' }] }
  const inspectedId = 'pop_' + '9'.repeat(32)
  const h = reviewHarness(current, undefined, async id => {
    expect(id).toBe(inspectedId)
    return { body: reviewOperation(id, next) }
  })
  await reviewInit(h)
  await reviewResolve(h, 'draft')
  await reviewEvent(h, 'exclusion-preview', 'click')
  expect(h.run('state.privacyPreview')).toMatchObject({ expectedRevision: rev, before: current })
  expect(h.get('privacy-confirm').disabled).toBe(false)
  h.get('privacy-operation-id').value = inspectedId
  await reviewEvent(h, 'privacy-inspect', 'click')
  expect(h.run('state.privacyPreview')).toBeNull()
  expect(h.run('state.privacyBusy'), 'S1 inspection must release its own busy state').toBe(false)
  expect(h.run('state.privacy')).toEqual(next)
  expect(h.run('state.privacyOperation')).toEqual({ operationId: inspectedId, state: 'complete' })
  expect(h.get('incognito-toggle').checked).toBe(true)
  for (const id of ['incognito-toggle', 'record-submit', 'exclusion-resolve', 'exclusion-preview']) expect(h.get(id).disabled).toBe(false)
  expect(h.get('privacy-confirm').disabled).toBe(true)
  const preventDefault = vi.fn()
  await reviewEvent(h, 'privacy-operation-id', 'keydown', { key: 'Enter', preventDefault })
  expect(preventDefault).toHaveBeenCalledOnce()
  expect(h.calls.filter(c => c.path === '/api/policy/operations/' + inspectedId)).toHaveLength(2)
  expect(h.run('state.privacyBusy')).toBe(false)
  expect(h.calls.filter(c => c.path === '/api/policy/commit')).toHaveLength(0)
})
it.each(['minimal-before-without-warnings', 'stale-before-revision', 'legacy-enrollment-mismatch'] as const)('S2 rejects %s without a confirmable preview or commit', async family => {
  const current = reviewSnapshot(family === 'legacy-enrollment-mismatch' ? 'legacy' : 'enrolled')
  const h = reviewHarness(current, async project => {
    const valid = reviewPreview(current, project)
    const invalid: Record<string, unknown> = { ...valid }
    if (family === 'minimal-before-without-warnings') {
      invalid.before = { paused: current.paused, captureExclusions: current.captureExclusions }
      delete invalid.warnings
    } else if (family === 'stale-before-revision') invalid.before = { ...current, revision: 'prv_' + 'e'.repeat(64) }
    else invalid.enrollment = 'already-enrolled'
    return { body: invalid }
  })
  await reviewInit(h)
  await reviewResolve(h, 'rejected')
  await reviewEvent(h, 'exclusion-preview', 'click')
  expect(h.calls.filter(c => c.path === '/api/policy/preview')).toHaveLength(1)
  expect(h.calls.filter(c => c.path === '/api/policy/commit')).toHaveLength(0)
  expect(h.run('state.privacyPreview'), 'S2 invalid preview must not become confirmable').toBeNull()
  expect(h.get('privacy-confirm').disabled).toBe(true)
  expect(h.run('state.privacyBusy')).toBe(false)
  expect(h.run('state.privacy')).toEqual(current)
  expect(h.get('privacy-result').textContent).toContain('Preview unavailable. No commit submitted.')
})
