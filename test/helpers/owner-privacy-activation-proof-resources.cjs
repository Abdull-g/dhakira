'use strict'
// Neutral native boundary observer. No owner/store/runtime method replacement.
const fs = require('node:fs'),
  fsp = require('node:fs/promises'),
  path = require('node:path')
const assert = require('node:assert/strict'),
  crypto = require('node:crypto')
/** @typedef {{_load:(spec:string,parent:unknown,main:boolean)=>unknown,_resolveFilename:(spec:string,parent:unknown,main:boolean)=>string}} NativeModuleLoader */
const mod = /** @type {typeof import('node:module') & NativeModuleLoader} */ (
    /** @type {unknown} */ (require('node:module'))
  ),
  http = require('node:http'),
  net = require('node:net')
const { EventEmitter } = require('node:events'),
  { createHook } = require('node:async_hooks')
const root = /** @type {string} */ (process.env.PROOF_ROOT)
assert(root && root.includes('/privacy-owner-activation-proof-completion-checks/runs/'))
assert.equal(process.env.HOME, path.join(root, 'home'))
for (const key of [
  'TMPDIR',
  'TMP',
  'TEMP',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
])
  assert(process.env[key]?.startsWith(root + '/'))
assert.equal(process.env.TSX_DISABLE_CACHE, '1')
const events = [],
  handles = [],
  directories = [],
  owners = new Set(),
  dbs = new Set(),
  servers = new Map(),
  sockets = new Map(),
  messages = new Map(),
  timers = new Map(),
  modules = new Map(),
  hooks = {}
let serial = 0
const event = (kind, extra = {}) => events.push({ n: ++serial, kind, ...extra })
const ids = new WeakMap()
let nextId = 0
const id = (o) => {
  if (!ids.has(o)) ids.set(o, ++nextId)
  return ids.get(o)
}
const local = (p) => String(p) === root || String(p).startsWith(root + '/')
function safe(p) {
  if (
    String(p)
      .split('/')
      .some((n) => n.startsWith('.wallet-runtime-lease'))
  )
    throw Error('private namespace prohibited')
}
const raw = {
  open: fsp.open.bind(fsp),
  opendir: fsp.opendir.bind(fsp),
  rename: fsp.rename.bind(fsp),
  writeFile: fsp.writeFile.bind(fsp),
  readFile: fsp.readFile.bind(fsp),
  lstat: fsp.lstat.bind(fsp),
}
fsp.open = async function (...args) {
  safe(args[0])
  const h = await raw.open(...args)
  if (!local(args[0])) return h
  const rec = { id: id(h), path: String(args[0]), h, opened: serial + 1, closed: false }
  handles.push(rec)
  event('fd-open', { id: rec.id, path: rec.path, fd: h.fd })
  for (const method of ['read', 'write', 'sync', 'close']) {
    const fn = h[method].bind(h)
    h[method] = async function (...params) {
      if (method === 'close') await hooks.beforeClose?.(rec)
      let value
      try {
        value = await fn(...params)
        if (method === 'close') {
          rec.closed = h.fd === -1
          event('fd-close', { id: rec.id, fd: h.fd })
        }
        await hooks['after' + method[0].toUpperCase() + method.slice(1)]?.(rec, value, params)
        return value
      } catch (error) {
        event('fd-error', { id: rec.id, method, message: error.message, code: error.code })
        throw error
      }
    }
  }
  await hooks.onOpen?.(rec)
  return h
}
fsp.rename = async function (...args) {
  safe(args[0])
  safe(args[1])
  const result = await raw.rename(...args)
  if (local(args[0])) {
    event('rename', { from: String(args[0]), to: String(args[1]) })
    await hooks.afterRename?.(...args)
  }
  return result
}
fsp.opendir = async function (...args) {
  safe(args[0])
  const d = await raw.opendir(...args)
  if (!local(args[0])) return d
  const rec = { id: id(d), path: String(args[0]), d, closed: false }
  directories.push(rec)
  event('dir-open', { id: rec.id, path: rec.path })
  const close = d.close.bind(d)
  d.close = function (...args) {
    if (typeof args[0] === 'function') {
      const cb = args[0]
      return close((e) => {
        if (!e) {
          rec.closed = true
          event('dir-close', { id: rec.id })
        }
        cb(e)
      })
    }
    return close().then((v) => {
      rec.closed = true
      event('dir-close', { id: rec.id })
      return v
    })
  }
  return d
}
// Track actual emitted transport lifetimes without adding/removing their listeners.
const emit = EventEmitter.prototype.emit
EventEmitter.prototype.emit = function (name, ...args) {
  if (this instanceof http.Server) {
    if (['listening', 'request', 'connection', 'close'].includes(name)) {
      if (!servers.has(this)) servers.set(this, { id: id(this), closed: false, listening: false })
      const r = servers.get(this)
      if (name === 'listening') r.listening = true
      if (name === 'close') r.closed = true
      event('server-' + name, {
        id: r.id,
        ...(name === 'listening' ? { address: this.address() } : {}),
      })
      if (name === 'connection') trackSocket(args[0], 'server')
      if (name === 'request') {
        trackMessage(args[0], 'server-request')
        trackMessage(args[1], 'server-response')
      }
    }
  }
  if (this instanceof http.ClientRequest) {
    trackMessage(this, 'client-request')
    if (name === 'socket') trackSocket(args[0], 'client')
    if (name === 'response') trackMessage(args[0], 'client-response')
  }
  if (messages.has(this) && ['close', 'end', 'finish', 'aborted', 'error'].includes(name)) {
    const r = messages.get(this)
    r[name] = true
    event(r.kind + '-' + name, {
      id: r.id,
      listeners: this.eventNames().map((k) => [String(k), this.listenerCount(k)]),
    })
  }
  if (sockets.has(this) && ['close', 'end', 'error'].includes(name)) {
    const r = sockets.get(this)
    r[name] = true
    event('socket-' + name, { id: r.id, side: r.side })
  }
  if (messages.get(this)?.kind === 'server-request' && name === 'data')
    hooks.onRequestData?.(this, args[0])
  return Reflect.apply(emit, this, [name, ...args])
}
function trackMessage(o, kind) {
  if (messages.has(o)) return
  messages.set(o, { id: id(o), kind, close: false })
  event(kind + '-observed', { id: id(o) })
}
function trackSocket(o, side) {
  if (sockets.has(o)) return
  sockets.set(o, { id: id(o), side, close: false })
  event('socket-observed', { id: id(o), side })
}
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const opt = Array.isArray(args[0]) ? args[0][0] : args[0]
  const host =
    typeof opt === 'object' ? opt.host : typeof args[1] === 'string' ? args[1] : 'localhost'
  if (host && !['127.0.0.1', 'localhost', '::1'].includes(host))
    throw Error('offline network tripwire: ' + host)
  return Reflect.apply(connect, this, args)
}
/** @type {Set<()=>void>} */
const timerListeners = new Set()
const ah = createHook({
  init(asyncId, type, trigger, resource) {
    if (type === 'Timeout' || type === 'Immediate')
      timers.set(asyncId, { id: asyncId, type, resource, destroyed: false, trigger, stack: new Error().stack, delay: /** @type {{_idleTimeout?:number}} */ (resource)._idleTimeout, callbackName: /** @type {{_onTimeout?:(...args:unknown[])=>unknown}} */ (resource)._onTimeout?.name })
  },
  destroy(asyncId) {
    const r = timers.get(asyncId)
    if (r) {
      r.destroyed = true
      event('native-timer-destroy', { id: asyncId })
      for (const inspect of timerListeners) inspect()
    }
  },
})
ah.enable()
// Keep the observation alive until existing producer timers emit native destroy.
// Never clear/ref/unref a producer resource; only the observer deadline is ours.
async function waitForTimers(ms = 12000) {
  const targets = [...timers.values()].filter(r => !r.destroyed && r.resource._destroyed !== true)
  event('timer-settlement-observation', { targets: targets.map(r => ({id:r.id,delay:r.delay,callbackName:r.callbackName,stack:r.stack})) })
  if (!targets.length) return
  let deadline
  let inspect = () => {}
  try {
    await /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
      inspect = () => {
        if (targets.every(r => r.destroyed)) {
          timerListeners.delete(inspect)
          clearTimeout(deadline)
          event('timers-actually-destroyed', { ids: targets.map(r => r.id) })
          resolve()
        }
      }
      timerListeners.add(inspect)
      deadline = setTimeout(() => reject(Error('UNEXPLAINED_DEADLINE native timer destruction')), ms)
      inspect()
    }))
  } finally {
    timerListeners.delete(inspect)
    clearTimeout(deadline)
    event('timer-observer-disposed', { remainingListeners: timerListeners.size })
  }
}

const hash = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')
function recordModule(f, kind) {
  if (typeof f !== 'string' || !path.isAbsolute(f) || !fs.existsSync(f) || !fs.statSync(f).isFile())
    return
  safe(f)
  if (!modules.has(f)) modules.set(f, { path: f, kind, sha256: hash(f) })
}
const load = mod._load
mod._load = function (spec, parent, main) {
  let resolved
  try {
    resolved = mod._resolveFilename(spec, parent, main)
    recordModule(resolved, 'cjs-resolved-before-load')
  } catch {}
  const value = Reflect.apply(load, this, [spec, parent, main])
  if (
    resolved?.endsWith('/better-sqlite3/lib/index.js') &&
    typeof value === 'function' &&
    !value.prototype.__proofObserved
  ) {
    const prepare = value.prototype.prepare
    Object.defineProperty(value.prototype, '__proofObserved', { value: true })
    value.prototype.prepare = function (...args) {
      safe(this.name)
      dbs.add(this)
      return Reflect.apply(prepare, this, args)
    }
  }
  return value
}
let esmScope = 'explicit-import-only'
// Node22 synchronous hooks cannot compose with installed tsx asynchronous loader.
esmScope =
  'actual CJS resolved-before-load plus explicitly recorded ESM imports; not exhaustive ESM/native/OS trace'
mod.syncBuiltinESMExports()
const unhandled = []
const reject = (e) => {
  unhandled.push({ message: e?.message, code: e?.code })
  event('unhandled-rejection', { message: e?.message })
}
process.on('unhandledRejection', reject)
let completed = false
function snapshot() {
  return {
    pid: process.pid,
    root,
    handles: handles.map((r) => ({ id: r.id, path: r.path, fd: r.h.fd, closed: r.closed })),
    directories: directories.map((r) => ({ id: r.id, path: r.path, closed: r.closed })),
    owners: [...owners].map((o) => ({ wallet: o.walletDir, ...o.status() })),
    publicDB: [...dbs].map((d) => ({ name: d.name, open: d.open })),
    servers: [...servers.values()],
    sockets: [...sockets.values()],
    messages: [...messages.values()],
    timers: [...timers.values()].map((r) => ({
      id: r.id,
      type: r.type,
      destroyed: r.destroyed || r.resource._destroyed === true,
      ref: r.resource.hasRef?.(),
      delay: r.delay, callbackName: r.callbackName, stack: r.stack,
    })),
    unhandled,
    modules: [...modules.values()],
    moduleScope: esmScope,
    events,
  }
}
/** @template {Record<string,unknown>} T @param {T} extra */
function finish(extra = /** @type {T} */ ({})) {
  assert(!completed)
  completed = true
  const result = { ...snapshot(), ...extra }
  fs.writeFileSync(path.join(root, 'resources.json'), JSON.stringify(result, null, 2) + '\n', {
    flag: 'wx',
  })
  event('observer-finished')
  process.off('unhandledRejection', reject)
  ah.disable()
  return result
}
process.once('beforeExit', (code) => {
  fs.writeFileSync(
    path.join(root, 'before-exit.json'),
    JSON.stringify({
      code,
      naturalLoopBoundary: true,
      explicitExitCalled: false,
      at: new Date().toISOString(),
      completed,
    }) + '\n',
  )
})
process.once('exit', (code) => {
  fs.writeFileSync(
    path.join(root, 'process-exit.json'),
    JSON.stringify({ code, at: new Date().toISOString(), completed }) + '\n',
  )
})
module.exports = {
  root,
  raw,
  hooks,
  event,
  handles,
  directories,
  owners,
  dbs,
  servers,
  sockets,
  messages,
  timers,
  modules,
  recordModule,
  finish,
  snapshot,
  waitForTimers,
}
