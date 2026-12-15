// Native VM/controller and explicit DOM events. NOT rendered-browser automation.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { Script } from 'node:vm'
import observer from '../helpers/owner-privacy-activation-proof-resources.cjs'
const path = new URL('../../src/dashboard/public/app.js', import.meta.url)
observer.recordModule(path.pathname, 'actual VM source read')
const source = await readFile(path, 'utf8'),
  html = await readFile(new URL('../../src/dashboard/public/index.html', import.meta.url), 'utf8')
const id = 'pop_' + 'b'.repeat(32),
  revision = 'prv_' + 'a'.repeat(64),
  next = 'prv_' + 'c'.repeat(64)
const allowed = {
  revision,
  paused: false,
  effective: { capture: 'allowed', recall: 'allowed', processing: 'allowed' },
}
const paused = {
  revision: next,
  paused: true,
  effective: { capture: 'blocked', recall: 'blocked', processing: 'blocked' },
}
const preview = {
  operationId: id,
  previewDigest: 'd'.repeat(64),
  expectedRevision: revision,
  change: { kind: 'set-paused', enabled: true },
  after: { paused: true },
  enrollment: 'first-change-holds-old-work',
}
const receipt = {
  operationId: id,
  fromRevision: revision,
  toRevision: next,
  state: 'complete',
  durable: true,
}
const saved = new Map(),
  calls = [],
  nodes = new Map(),
  listeners = [],
  docListeners = new Map()
let error = null,
  ui,
  route /** @type {(v:ReturnType<typeof response>)=>void} */
let operationResolve, settingsResolve
const tick = () => new Promise((r) => setImmediate(r))
const checked = (name) => {
  observer.event('check', { name })
  console.log('CHECK', name)
}
const document = {
  activeElement: /** @type {{id:string}|null} */ (null),
  getElementById(id) {
    if (!nodes.has(id)) {
      const handlers = new Map()
      const node = {
        id,
        tagName: id.includes('id') ? 'INPUT' : 'BUTTON',
        value: '',
        checked: false,
        disabled: false,
        textContent: '',
        innerHTML: '',
        dataset: {},
        className: '',
        classList: { add() {}, remove() {}, toggle() {} },
        focus() {
          document.activeElement = node
        },
        setAttribute() {},
        removeAttribute() {},
        addEventListener(type, fn) {
          if (!handlers.has(type)) handlers.set(type, [])
          handlers.get(type).push(fn)
          listeners.push({ node: id, type, fn })
        },
        dispatch(type, event = {}) {
          for (const fn of handlers.get(type) || [])
            fn({
              target: node,
              currentTarget: node,
              preventDefault() {
                event.prevented = true
              },
              ...event,
            })
        },
      }
      nodes.set(id, node)
    }
    return nodes.get(id)
  },
  querySelectorAll() {
    return []
  },
  querySelector() {
    return null
  },
  addEventListener(type, fn) {
    docListeners.set(type, fn)
    listeners.push({ node: 'document', type, fn })
  },
}
function response(body, status = 200) {
  return {
    ok: status < 300,
    status,
    json: async () => body,
    headers: {
      get() {
        return null
      },
    },
  }
}
const fetch = async (path, options) => {
  calls.push({ path, method: options.method, body: options.body })
  return route(path, options)
}
function make() {
  return new Script(
    source +
      '\n;({state,init,loadSettings,toggleIncognito,cancelPrivacyPreview,confirmPrivacyPreview,inspectPrivacyOperation,restorePrivacyOperation,renderPrivacy})',
    { filename: path.pathname },
  ).runInNewContext({
    document,
    fetch,
    console,
    setTimeout,
    clearTimeout,
    AbortController,
    localStorage: {
      getItem: (key) => saved.get(key),
      setItem: (key, value) => saved.set(key, value),
    },
  })
}
try {
  route = (path) => response(path === '/api/turns' ? [] : { privacy: allowed })
  ui = make()
  docListeners.get('DOMContentLoaded')()
  await tick()
  await tick()
  assert.equal(ui.state.privacy.revision, revision)
  for (const name of ['privacy-confirm', 'privacy-cancel', 'privacy-inspect'])
    assert(new RegExp('<button[^>]*id="' + name + '"').test(html))
  checked('M12 actual native-button markup and init event wiring')
  route = (path) => response(path === '/api/policy' ? { privacy: allowed } : preview)
  const toggle = document.getElementById('incognito-toggle')
  toggle.checked = true
  toggle.dispatch('change')
  await tick()
  assert.equal(/** @type {{id:string}} */ (document.activeElement).id, 'privacy-confirm')
  assert.equal(document.getElementById('privacy-confirm').disabled, false)
  assert.equal(ui.state.privacy.paused, false)
  checked('M12 keyboard-accessible preview moves confirmation focus without optimistic pause')
  document.getElementById('privacy-cancel').dispatch('click')
  assert.equal(/** @type {{id:string}} */ (document.activeElement).id, 'incognito-toggle')
  assert.equal(ui.state.privacyPreview, null)
  assert.equal(saved.size, 0)
  assert(!calls.some((x) => x.path === '/api/policy/commit'))
  checked('M12 cancel returns focus and submits no operation')
  await ui.toggleIncognito(true)
  route = (path) => {
    if (path === '/api/policy/commit') {
      assert.equal(saved.get('dhakira:privacy-operation'), id)
      throw Error('synthetic transport ambiguity')
    }
    return response({ privacy: allowed })
  }
  document.getElementById('privacy-confirm').dispatch('click')
  await tick()
  assert.equal(/** @type {{id:string}} */ (document.activeElement).id, 'privacy-inspect')
  assert.equal(document.getElementById('privacy-operation-id').value, id)
  assert.equal(ui.state.privacyOperation.state, 'unconfirmed')
  const before = calls.length
  document.getElementById('privacy-cancel').dispatch('click')
  await ui.toggleIncognito(false)
  assert.equal(calls.length, before)
  checked('M12 ambiguous submit persists full ID, inspect focus, no cancel or reapply')
  const input = document.getElementById('privacy-operation-id')
  input.value = 'pop_' + 'e'.repeat(32)
  input.dispatch('input')
  assert.equal(input.value, id)
  let prevented = false
  route = (path) => {
    assert.equal(path, '/api/policy/operations/' + id)
    return new Promise((resolve) => {
      operationResolve = resolve
    })
  }
  input.dispatch('keydown', {
    key: 'Enter',
    preventDefault() {
      prevented = true
    },
  })
  await tick()
  assert(prevented)
  assert.equal(ui.state.privacyBusy, true)
  const during = calls.length
  input.dispatch('keydown', { key: 'Enter' })
  await ui.loadSettings()
  assert.equal(calls.length, during)
  checked(
    'M12 Enter inspects exact retained ID once; parallel inspect/settings blocked',
  ) /** @type {(v:ReturnType<typeof response>)=>void} */
  ;(/** @type {(v:ReturnType<typeof response>)=>void} */ (/** @type {unknown} */ (operationResolve)))(
    response({ receipt, historical: false, current: paused }),
  )
  await tick()
  assert.equal(document.getElementById('incognito-label').textContent, 'Durable pause is on')
  assert.equal(ui.state.privacyOperation.state, 'complete')
  checked('M12 operation/current association settles without claiming active')
  route = (path) => {
    if (path === '/api/status')
      return new Promise((resolve) => {
        settingsResolve = resolve
      })
    return response({ receipt, historical: false, current: paused })
  }
  const stale = ui.loadSettings()
  await tick()
  input.dispatch('keydown', { key: 'Enter' })
  await tick() /** @type {(v:ReturnType<typeof response>)=>void} */
  ;(/** @type {(v:ReturnType<typeof response>)=>void} */ (/** @type {unknown} */ (settingsResolve)))(response({ incognito: false, privacy: allowed }))
  await stale
  assert.equal(ui.state.privacy.revision, next)
  assert.equal(ui.state.privacy.paused, true)
  checked('M12 reordered old current response cannot overwrite newer operation observation')
  // Reload uses the stored full ID and no automatic network mutation.
  const reloaded = make()
  const callCount = calls.length
  reloaded.restorePrivacyOperation()
  assert.equal(reloaded.state.privacyOperation.operationId, id)
  assert.equal(reloaded.state.privacyOperation.state, 'unconfirmed')
  assert.equal(calls.length, callCount)
  checked('M12 reload retains complete ID but requires explicit inspection')
  route = () =>
    response({
      receipt: { ...receipt, operationId: 'pop_' + 'f'.repeat(32) },
      historical: false,
      current: allowed,
    })
  await reloaded.inspectPrivacyOperation()
  assert.equal(reloaded.state.privacyOperation.state, 'unconfirmed')
  assert.equal(input.value, id)
  assert(document.getElementById('incognito-label').textContent.includes('unconfirmed'))
  checked('M12 mismatched operation response never updates current permission')
  assert.equal(calls.filter((x) => x.path === '/api/policy/commit').length, 1)
} catch (e) {
  error = e
  observer.event('strict-failure', { message: e.message, stack: e.stack })
}
// Listener ownership is the two local VM/DOM contexts, explicitly disposed here.
observer.event('dom-dispose', {
  listeners: listeners.map(({ node, type }) => ({ node, type })),
  contexts: 2,
})
listeners.length = 0
docListeners.clear()
nodes.clear()
await tick()
const packet = observer.finish({
  error: error ? { message: error.message, stack: error.stack } : null,
  domOnly: true,
  browserRendering: false,
  contextDisposal: 'local references released, not browser/native process closure',
})
console.log(
  'PROOF_RESULT',
  JSON.stringify({
    checks: packet.events.filter((e) => e.kind === 'check').length,
    error: packet.error,
  }),
)
if (error) process.exitCode = 1
