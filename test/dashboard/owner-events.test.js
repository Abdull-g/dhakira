// Browser-free acceptance using actual registered events and HTML ancestor visibility.
// Origin: independent owner-adapter review OA-1/2/3 and residual F1/2/3.
// These are desired-behavior assertions, not tests expecting a defect to remain.

import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Script } from 'node:vm'
import { test } from 'vitest'

const source = readFileSync(new URL('../../src/dashboard/public/app.js', import.meta.url), 'utf8')
const html = readFileSync(new URL('../../src/dashboard/public/index.html', import.meta.url), 'utf8')
const idA = `op_${'a'.repeat(32)}`,
  idB = `op_${'b'.repeat(32)}`
const turnA = 'turn_A',
  turnB = 'turn_B'
function deferred() {
  let resolve, reject
  const promise = new Promise((a, b) => {
    resolve = a
    reject = b
  })
  return { promise, resolve, reject }
}
function response(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}
function preview(id = idA, changes = {}) {
  return {
    operationId: id,
    previewDigest: (id === idA ? 'a' : 'b').repeat(64),
    kind: 'correct',
    projectId: 'explicit:shop',
    target: { kind: 'turn', id: turnA, revision: 'f'.repeat(64) },
    replacement: 'Reviewed replacement',
    warnings: [],
    expiresAt: '2999-01-01T00:00:00Z',
    ...changes,
  }
}
function operation(id = idA, status = 'applying', changes = {}) {
  return { status, preview: preview(id, changes) }
}
function receipt(id = idA, state = 'partial') {
  return {
    operationId: id,
    state,
    durable: state === 'complete',
    index: 'rebuild-pending',
    derived: 'omitted',
    suppressedTurnIds: [turnA],
  }
}
function detail(id = turnA) {
  return {
    ref: { kind: 'turn', id, revision: 'f'.repeat(64) },
    projectId: 'explicit:shop',
    state: 'current',
    lifecycle: 'active',
    authority: 'dialogue',
  }
}
function element(id) {
  const classes = new Set(),
    listeners = new Map()
  return {
    id,
    value: '',
    textContent: '',
    innerHTML: '',
    checked: false,
    disabled: false,
    hidden: false,
    open: false,
    isConnected: true,
    dataset: {},
    children: [],
    replaceChildren(...values) {
      this.children = values
    },
    appendChild(value) {
      this.children.push(value)
      return value
    },
    focus() {},
    close() {
      this.open = false
    },
    showModal() {
      this.open = true
    },
    setAttribute() {},
    removeAttribute() {},
    querySelectorAll: () => [],
    classList: {
      add: (v) => classes.add(v),
      remove: (v) => classes.delete(v),
      contains: (v) => classes.has(v),
      toggle: (v, f) => (f ? classes.add(v) : classes.delete(v)),
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(fn)
    },
    listeners,
  }
}
const tick = () => new Promise((resolve) => setImmediate(resolve))
const readyConsent = {
  status: 'ready',
  revision: 'f'.repeat(64),
  policy: {
    schemaVersion: 1,
    mode: 'same-project',
    legacyGlobal: 'inspect-only',
    automaticLineage: 'registry-v1',
    initializedAt: '2026-10-30T00:00:00Z',
  },
}
async function harness(route, consent = readyConsent) {
  const elements = new Map(),
    parents = new Map()
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, element(id))
    return elements.get(id)
  }
  // Actual relevant DOM ancestor visibility, not just a button's own hidden class.
  const stack = [],
    voidTags = new Set([
      'input',
      'meta',
      'link',
      'br',
      'hr',
      'img',
      'area',
      'base',
      'col',
      'embed',
      'param',
      'source',
      'track',
      'wbr',
    ])
  for (const m of html.matchAll(/<\/?([a-z][\w:-]*)\b[^>]*>/gi)) {
    const tag = m[1].toLowerCase(),
      closing = m[0].startsWith('</')
    if (closing) {
      let i = stack.length - 1
      while (i >= 0 && stack[i].tag !== tag) i--
      if (i >= 0) stack.length = i
      continue
    }
    const id = m[0].match(/\bid="([^"]+)"/)?.[1]
    if (id) {
      const el = get(id)
      const p = [...stack].reverse().find((x) => x.id)?.id
      if (p) parents.set(id, p)
      for (const c of (m[0].match(/\bclass="([^"]*)"/)?.[1] || '').split(/\s+/).filter(Boolean))
        el.classList.add(c)
      el.disabled = /\sdisabled(?:\s|>|=)/.test(m[0])
      el.hidden = /\shidden(?:\s|>|=)/.test(m[0])
    }
    if (!voidTags.has(tag) && !m[0].endsWith('/>')) stack.push({ tag, id })
  }
  function visible(id) {
    for (let next = id; next; next = parents.get(next)) {
      const el = get(next)
      if (el.hidden || el.classList.contains('hidden')) return false
      if (el.classList.contains('page') && !el.classList.contains('active')) return false
      if (next === 'turn-modal' && !el.open) return false
    }
    return true
  }
  const clock = { now: Date.now() }
  class ClockDate extends Date {
    constructor(...args) {
      if (args.length) super(...args)
      else super(clock.now)
    }
    static now() {
      return clock.now
    }
  }
  const calls = []
  const fetch = async (path, opts) => {
    if (path === '/api/turns')
      return response(
        [turnA, turnB].map((id) => ({
          id,
          userContent: `Original ${id}`,
          assistantContent: 'Reply',
          projectId: 'explicit:shop',
          timestamp: '2026-10-07T00:00:00Z',
        })),
      )
    if (path === '/api/status') return response({ incognito: false })
    if (path === '/api/policy' && opts.method === 'GET') return response(consent)
    if (path.startsWith('/api/lifecycle/records/turn/'))
      return response(detail(path.split('/').at(-1)))
    calls.push({ path, method: opts.method, body: opts.body ? JSON.parse(opts.body) : undefined })
    return route(path, opts, calls)
  }
  const expose =
    ';({state,init,openTurnModal,closeTurnModal,beginOwnerAction,previewOwnerAction,commitOwnerAction,checkOwnerOperation,loadOwnerDetail,navigateTo,inspectOwnerOperation,resumeOwnerOperation})'
  const ui = new Script(source + String.fromCharCode(10) + expose, {
    filename: 'actual-app.js',
  }).runInNewContext({
    document: {
      getElementById: get,
      createElement: element,
      querySelector: get,
      querySelectorAll: (selector) =>
        selector === '.page'
          ? [...elements.values()].filter((el) => el.classList.contains('page'))
          : [],
      activeElement: element('active'),
      addEventListener() {},
    },
    fetch,
    setTimeout,
    clearTimeout,
    crypto: webcrypto,
    TextEncoder,
    AbortController,
    Date: ClockDate,
    console,
  })
  ui.init()
  await tick()
  ui.state.turns = [turnA, turnB].map((id) => ({
    id,
    userContent: `Original ${id}`,
    assistantContent: 'Reply',
    projectId: 'explicit:shop',
    timestamp: '2026-10-07T00:00:00Z',
  }))
  async function open(id = turnA) {
    if (ui.state.currentPage !== 'conversations') {
      ui.navigateTo('conversations')
      await tick()
    }
    ui.openTurnModal(id)
    await tick()
    assert.equal(visible('owner-correct'), true)
  }
  async function fire(id, type, value) {
    const control = get(id)
    if (control.disabled || !visible(id)) return false
    if (value !== undefined) control.value = value
    for (const fn of control.listeners.get(type) || [])
      await fn({ target: control, currentTarget: control, preventDefault() {} })
    return true
  }
  async function settings() {
    ui.closeTurnModal()
    ui.navigateTo('settings')
    await tick()
  }
  await open()
  return {
    ui,
    get,
    calls,
    visible,
    fire,
    open,
    settings,
    setNow: (value) => {
      clock.now = value
    },
  }
}
async function begin(h) {
  await h.fire('owner-correct', 'click')
  await h.fire('owner-replacement', 'input', 'Reviewed replacement')
  assert.equal(await h.fire('owner-preview', 'click'), true)
}
function commits(h) {
  return h.calls.filter((c) => c.path === '/api/lifecycle/commit')
}

test('A ready label alone never enables corrections, retirement or context', async () => {
  const h = await harness(async () => response({}, 404), { status: 'ready' })
  assert.equal(h.ui.state.policyObservation, 'malformed')
  assert.equal(h.ui.state.policy, null)
  for (const id of ['owner-correct', 'owner-retire', 'owner-context']) {
    assert.equal(h.get(id).disabled, true)
    assert.equal(await h.fire(id, 'click'), false)
  }
  assert.equal(h.visible('owner-form'), false)
  assert.equal(
    h.calls.some(({ method }) => method !== 'GET'),
    false,
  )
})

// OA-1 acceptance: actual disabled click/input controls and immutable submitted identity.
test('OA-1 pending and partial lock all draft mutation events, retain ID and inspect same operation', async () => {
  const p = deferred()
  const _n = 0
  const h = await harness(async (path) =>
    path.endsWith('/preview')
      ? response(preview())
      : path.endsWith('/commit')
        ? p.promise
        : response(operation()),
  )
  await begin(h)
  assert.match(h.get('owner-preview-summary').textContent, new RegExp(idA))
  const send = h.fire('owner-commit', 'click')
  for (const [id, type, value] of [
    ['owner-replacement', 'input', 'B'],
    ['owner-correct', 'click'],
    ['owner-retire', 'click'],
    ['owner-preview', 'click'],
  ]) {
    assert.equal(h.get(id).disabled, true)
    assert.equal(await h.fire(id, type, value), false)
  }
  p.resolve(response(receipt()))
  await send
  assert.equal(h.ui.state.ownerOperation.status, 'partial')
  assert.equal(h.ui.state.ownerOperation.preview.operationId, idA)
  assert.match(h.get('owner-result').textContent, /Partially applied/)
  assert.match(h.get('owner-result').textContent, new RegExp(idA))
  assert.equal(await h.fire('owner-preview', 'click'), false)
  await h.fire('owner-check', 'click')
  assert.equal(
    h.calls.filter((c) => c.path.includes('/operations/'))[0].path,
    `/api/lifecycle/operations/${idA}`,
  )
  assert.equal(h.calls.filter((c) => c.path.endsWith('/preview')).length, 1)
})
test('OA-1 unknown outcome retains frozen ID and later retry uses same ID/digest', async () => {
  let n = 0
  const h = await harness(async (path) =>
    path.endsWith('/preview')
      ? response(preview())
      : ++n === 1
        ? Promise.reject(new Error('lost response'))
        : response(receipt()),
  )
  await begin(h)
  await h.fire('owner-commit', 'click')
  assert.equal(h.ui.state.ownerOperation.status, 'unknown')
  const frozen = JSON.stringify(h.ui.state.ownerOperation.preview)
  assert.equal(await h.fire('owner-replacement', 'input', 'Unreviewed B'), false)
  assert.equal(await h.fire('owner-preview', 'click'), false)
  await h.fire('owner-commit', 'click')
  assert.equal(commits(h).length, 2)
  assert.deepEqual(commits(h)[0].body, commits(h)[1].body)
  assert.equal(JSON.stringify(h.ui.state.ownerOperation.preview), frozen)
})
test('OA-2 late failed submission cannot switch the normal retry payload to another draft', async () => {
  const p = deferred()
  let n = 0
  const h = await harness(async (path) =>
    path.endsWith('/preview') ? response(preview()) : ++n === 1 ? p.promise : response(receipt()),
  )
  await begin(h)
  const send = h.fire('owner-commit', 'click')
  await h.fire('owner-correct', 'click')
  await h.fire('owner-replacement', 'input', 'B')
  await h.fire('owner-preview', 'click')
  p.reject(new Error('A lost'))
  await send
  assert.match(h.get('owner-commit').textContent, new RegExp(idA))
  await h.fire('owner-commit', 'click')
  assert.deepEqual(
    commits(h).map((c) => c.body.operationId),
    [idA, idA],
  )
  assert.equal(h.calls.filter((c) => c.path.endsWith('/preview')).length, 1)
})
test('OA-2 frozen retry is not affected even by injected editable-preview pointer drift', async () => {
  const h = await harness(async (path) =>
    path.endsWith('/preview') ? response(preview()) : response(receipt()),
  )
  await begin(h)
  await h.fire('owner-commit', 'click')
  h.ui.state.lifecyclePreview = preview(idB)
  await h.fire('owner-commit', 'click')
  assert.deepEqual(
    commits(h).map((c) => c.body.operationId),
    [idA, idA],
  )
})
test('OA-3 changing ID clears prior completion immediately and failed inspection is explicitly unknown for B', async () => {
  const h = await harness(async (path) =>
    path.endsWith(idA)
      ? response(operation(idA, 'complete'))
      : Promise.reject(new Error('B read failed')),
  )
  await h.settings()
  await h.fire('recovery-id', 'input', idA)
  await h.fire('recovery-inspect', 'click')
  assert.match(h.get('recovery-result').textContent, new RegExp(`${idA}.*is committed`))
  await h.fire('recovery-id', 'input', idB)
  assert.equal(h.get('recovery-result').textContent, '')
  assert.equal(h.get('recovery-preview').textContent, '')
  await h.fire('recovery-inspect', 'click')
  assert.match(h.get('recovery-result').textContent, new RegExp(idB))
  assert.match(h.get('recovery-result').textContent, /unknown/)
  assert.doesNotMatch(h.get('recovery-result').textContent, /is committed/)
})
test('OA-3 invalid replacement recovery ID also clears old completion claim', async () => {
  const h = await harness(async () => response(operation(idA, 'complete')))
  await h.settings()
  await h.fire('recovery-id', 'input', idA)
  await h.fire('recovery-inspect', 'click')
  await h.fire('recovery-id', 'input', 'bad-id')
  await h.fire('recovery-inspect', 'click')
  assert.equal(h.get('recovery-result').textContent, '')
  assert.equal(h.ui.state.recoveryOperation, null)
  assert.equal(commits(h).length, 0)
})
test('Recovery resume locks identity, sends exact digest once, restores fields on partial result', async () => {
  const p = deferred()
  const h = await harness(async (path) =>
    path.includes('/operations/') ? response(operation()) : p.promise,
  )
  await h.settings()
  await h.fire('recovery-id', 'input', idA)
  await h.fire('recovery-inspect', 'click')
  const send = h.fire('recovery-confirm', 'click')
  assert.equal(h.get('recovery-id').disabled, true)
  assert.equal(h.get('recovery-inspect').disabled, true)
  assert.equal(await h.fire('recovery-id', 'input', idB), false)
  assert.equal(await h.fire('recovery-confirm', 'click'), false)
  p.resolve(response(receipt()))
  await send
  assert.equal(h.get('recovery-id').value, idA)
  assert.equal(h.get('recovery-id').disabled, false)
  assert.equal(commits(h).length, 1)
  assert.equal(commits(h)[0].body.previewDigest, preview().previewDigest)
})
test('Pending commit retained through close and reopen; actual visible Inspect targets A', async () => {
  const p = deferred()
  const h = await harness(async (path) =>
    path.endsWith('/preview')
      ? response(preview())
      : path.endsWith('/commit')
        ? p.promise
        : response(operation()),
  )
  await begin(h)
  const send = h.fire('owner-commit', 'click')
  h.ui.closeTurnModal()
  await h.open(turnB)
  p.resolve(response(receipt()))
  await send
  assert.equal(h.ui.state.ownerOperation.preview.operationId, idA)
  assert.match(h.get('owner-result').textContent, new RegExp(idA))
  assert.equal(await h.fire('owner-check', 'click'), true)
  assert.equal(h.calls.at(-1).path, `/api/lifecycle/operations/${idA}`)
})
test('Acceptance: partial retry remains visibly reachable after closing and reopening source dialog', async () => {
  const h = await harness(async (path) =>
    path.endsWith('/preview') ? response(preview()) : response(receipt()),
  )
  await begin(h)
  await h.fire('owner-commit', 'click')
  h.ui.closeTurnModal()
  await h.open()
  assert.equal(h.ui.state.ownerOperation.preview.operationId, idA)
  assert.equal(
    h.visible('owner-commit'),
    true,
    'Retry button must not be hidden by owner-form ancestor',
  )
  await h.fire('owner-commit', 'click')
  assert.deepEqual(
    commits(h).map((c) => c.body.operationId),
    [idA, idA],
  )
})
test('Acceptance: inspected expired UNUSED preview permits a fresh operation instead of permanent unresolved lock', async () => {
  const expired = preview(idA, { expiresAt: new Date(Date.now() + 60_000).toISOString() })
  let previews = 0
  const h = await harness(async (path) => {
    if (path.endsWith('/preview')) return response(++previews === 1 ? expired : preview(idB))
    if (path.endsWith('/commit'))
      return response(
        { ok: false, code: 'preview_expired', error: 'Inspect operation before retrying' },
        409,
      )
    return response({ status: 'prepared', preview: expired })
  })
  await begin(h)
  h.setNow(Date.parse(expired.expiresAt) + 1000)
  await h.fire('owner-commit', 'click')
  await h.settings()
  await h.fire('recovery-id', 'input', idA)
  await h.fire('recovery-inspect', 'click')
  assert.match(h.get('recovery-result').textContent, /unused preview has expired/)
  await h.open()
  await h.fire('owner-correct', 'click')
  await h.fire('owner-preview', 'click')
  assert.equal(
    previews,
    2,
    'UI advises fresh preview, so inspected unused expiry must have a usable fresh-preview path',
  )
  assert.equal(commits(h).length, 1, 'Expired operation must not be automatically retried')
})
for (const [label, bad] of [
  ['different identity', receipt(idB, 'complete')],
  ['nonboolean durability', { ...receipt(idA, 'complete'), durable: 'true' }],
  ['missing receipt', {}],
]) {
  test(`Owner receipt acceptance rejects ${label} without completed claim`, async () => {
    const h = await harness(async (path) =>
      path.endsWith('/preview') ? response(preview()) : response(bad),
    )
    await begin(h)
    await h.fire('owner-commit', 'click')
    assert.equal(h.ui.state.ownerOperation.status, 'unknown')
    assert.doesNotMatch(h.get('owner-result').textContent, /Change committed/)
    assert.equal(commits(h).length, 1)
  })
}
test('Late lost POST cannot undo independently inspected completion', async () => {
  const p = deferred()
  const h = await harness(async (path) =>
    path.endsWith('/preview')
      ? response(preview())
      : path.endsWith('/commit')
        ? p.promise
        : response(operation(idA, 'complete')),
  )
  await begin(h)
  const send = h.fire('owner-commit', 'click')
  await h.fire('owner-check', 'click')
  assert.equal(h.ui.state.ownerOperation.status, 'complete')
  p.reject(new Error('lost old response'))
  await send
  assert.equal(h.ui.state.ownerOperation.status, 'complete')
  assert.doesNotMatch(h.get('owner-result').textContent, /Outcome not confirmed/)
})

test('Acceptance: late inspection of completed A cannot erase a newly reviewed B draft', async () => {
  const inspection = deferred()
  let previews = 0
  const h = await harness(async (path) => {
    if (path.endsWith('/preview'))
      return response(
        ++previews === 1
          ? preview()
          : preview(idB, { target: { kind: 'turn', id: turnB, revision: 'f'.repeat(64) } }),
      )
    if (path.endsWith('/commit')) return response(receipt(idA, 'complete'))
    return inspection.promise
  })
  await begin(h)
  await h.fire('owner-commit', 'click')
  assert.equal(h.ui.state.ownerOperation.status, 'complete')
  const check = h.fire('owner-check', 'click')
  h.ui.closeTurnModal()
  await h.open(turnB)
  await begin(h)
  assert.equal(h.ui.state.lifecyclePreview.operationId, idB)
  inspection.resolve(response(operation(idA, 'complete')))
  await check
  assert.equal(
    h.ui.state.lifecyclePreview?.operationId,
    idB,
    'Old inspection must not clear newer view draft before its revision check',
  )
  assert.equal(h.visible('owner-commit'), true)
})
