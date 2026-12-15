'use strict'
// Native delegation only; no application/runtime/store/internal method replacement.
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const crypto = require('node:crypto')
/** @typedef {{name:string, open:boolean, prepare:(...args:unknown[])=>Statement}} NativeDB */
/** @typedef {{database:NativeDB, source:string, get:(...args:unknown[])=>unknown, run:(...args:unknown[])=>{changes:number,lastInsertRowid:number|bigint}}} Statement */
/** @typedef {{path:string,method:string,stack:string,fd:number}} IO */
/** @typedef {{db:string,sql:string,changes:number,rowid:string,stack:string}} SQL */
/** @typedef {{db:string,sql:string,found:boolean,stack:string}} Lookup */
/** @typedef {{_load:(spec:string,parent:unknown,main:boolean)=>unknown,_resolveFilename:(spec:string,parent:unknown,main:boolean)=>string}} NativeModuleLoader */
const mod = /** @type {typeof import('node:module') & NativeModuleLoader} */ (
  /** @type {unknown} */ (require('node:module'))
)
const net = require('node:net')
const { createHook } = require('node:async_hooks')
const assert = require('node:assert/strict')
const root = process.env.PROOF_ROOT ?? ''
assert(root && path.isAbsolute(root) && fs.realpathSync(root) === root)
assert.equal(process.env.HOME, path.join(root, 'home'))
assert.equal(process.env.TSX_DISABLE_CACHE, '1')
for (const k of [
  'TMPDIR',
  'TMP',
  'TEMP',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
])
  assert(process.env[k]?.startsWith(root + '/'))
Error.stackTraceLimit = 60
/** @type {Array<{n:number,kind:string} & Record<string,unknown>>} */
const events = []
/** @type {Array<{path:string,h:import('node:fs/promises').FileHandle,closeEvent:boolean}>} */
const handles = []
/** @type {Array<{path:string,d:import('node:fs').Dir}>} */
const directories = []
/** @type {Set<NativeDB>} */
const dbs = new Set()
/** @type {Map<number,{id:number,type:string,resource:{_destroyed?:boolean,hasRef:()=>boolean},destroyed:boolean}>} */
const timers = new Map()
/** @type {Map<string,{path:string,kind:string,sha256:string}>} */
const modules = new Map()
/** @type {{afterIO?:(entry:IO)=>Promise<void>,afterSQL?:(entry:SQL)=>void,afterLookup?:(entry:Lookup)=>void}} */
const hooks = {}
/** @param {unknown} p */
const local = (p) => String(p).startsWith(root + '/')
/** @param {string} kind @param {Record<string,unknown>} [extra] */
const event = (kind, extra = {}) => events.push({ n: events.length + 1, kind, ...extra })
/** @param {unknown} p */
const safe = (p) => {
  assert(
    !String(p)
      .split('/')
      .some((n) => n.startsWith('.wallet-runtime-lease')),
    'private namespace prohibited',
  )
}
const raw = {
  open: fsp.open.bind(fsp),
  opendir: fsp.opendir.bind(fsp),
  readFile: fsp.readFile.bind(fsp),
}
fsp.open = async (...args) => {
  safe(args[0])
  const h = await raw.open(...args)
  if (!local(args[0])) return h
  const r = { path: String(args[0]), h, closeEvent: false }
  handles.push(r)
  event('native-open', { path: r.path, fd: h.fd })
  const emitter = /** @type {import('node:events').EventEmitter} */ (/** @type {unknown} */ (h))
  emitter.once('close', () => {
    r.closeEvent = true
    event('native-close-event', { path: r.path, fd: h.fd })
  })
  for (const method of ['read', 'close', 'sync']) {
    const fn = /** @type {(...args:unknown[])=>Promise<unknown>} */ (Reflect.get(h, method)).bind(h)
    /** @param {unknown[]} params */
    const delegated = async (...params) => {
      const stack = new Error().stack ?? ''
      const result = await fn(...params)
      await hooks.afterIO?.({ path: r.path, method, stack, fd: h.fd })
      return result
    }
    Reflect.set(h, method, delegated)
  }
  return h
}
// Reflect preserves the native overload surface; arguments/results are delegated intact.
/** @param {unknown[]} args */
const delegatedReadFile = (...args) => {
  safe(args[0])
  return Reflect.apply(raw.readFile, fsp, args)
}
Reflect.set(fsp, 'readFile', delegatedReadFile)
fsp.opendir = async (...args) => {
  safe(args[0])
  const d = await raw.opendir(...args)
  if (local(args[0])) directories.push({ path: String(args[0]), d })
  return d
}
const connect = net.Socket.prototype.connect
/** @this {import('node:net').Socket} @param {unknown[]} args */
function delegatedConnect(...args) {
  const opt = Array.isArray(args[0]) ? args[0][0] : args[0]
  const host =
    typeof opt === 'object' && opt !== null
      ? Reflect.get(opt, 'host')
      : typeof args[1] === 'string'
        ? args[1]
        : 'localhost'
  assert(!host || ['127.0.0.1', 'localhost', '::1'].includes(host), 'offline only')
  return Reflect.apply(connect, this, args)
}
Reflect.set(net.Socket.prototype, 'connect', delegatedConnect)
/** @param {unknown} file @param {string} kind */
function recordModule(file, kind) {
  if (
    typeof file !== 'string' ||
    !path.isAbsolute(file) ||
    !fs.existsSync(file) ||
    !fs.statSync(file).isFile()
  )
    return
  safe(file)
  if (!modules.has(file))
    modules.set(file, {
      path: file,
      kind,
      sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
    })
}
const load = mod._load,
  observed = new WeakSet(),
  statements = new WeakSet()
/** @param {string} spec @param {unknown} parent @param {boolean} main */
mod._load = function (spec, parent, main) {
  let file
  try {
    file = mod._resolveFilename(spec, parent, main)
    recordModule(file, 'actual CJS/native resolution')
  } catch {}
  const value = Reflect.apply(load, this, [spec, parent, main])
  if (
    file?.endsWith('/better-sqlite3/lib/index.js') &&
    typeof value === 'function' &&
    !observed.has(value)
  ) {
    observed.add(value)
    const prototype = /** @type {NativeDB} */ (value.prototype)
    const prepare = prototype.prepare
    prototype.prepare = function (...args) {
      safe(this.name)
      const statement = Reflect.apply(prepare, this, args)
      if (!local(this.name)) return statement
      dbs.add(this)
      const proto = /** @type {Statement} */ (Object.getPrototypeOf(statement))
      if (!statements.has(proto)) {
        statements.add(proto)
        const get = proto.get
        proto.get = function (...params) {
          const value = Reflect.apply(get, this, params)
          const stack = new Error().stack ?? ''
          if (local(this.database.name) && stack.includes('/src/retrieval/indexer.ts')) {
            const entry = {
              db: this.database.name,
              sql: this.source,
              found: value !== undefined,
              stack,
            }
            event('native-index-lookup', entry)
            hooks.afterLookup?.(entry)
          }
          return value
        }
        const run = proto.run
        proto.run = function (...params) {
          const sql = this.source
          const value = Reflect.apply(run, this, params)
          if (
            local(this.database.name) &&
            /(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+(?:content|documents)\b/i.test(
              sql,
            )
          ) {
            const entry = {
              db: this.database.name,
              sql,
              changes: value.changes,
              rowid: String(value.lastInsertRowid),
              stack: new Error().stack ?? '',
            }
            event('native-index-sql', entry)
            hooks.afterSQL?.(entry)
          }
          return value
        }
      }
      return statement
    }
  }
  return value
}
const ah = createHook({
  init(id, type, _trigger, resource) {
    if (type === 'Timeout' || type === 'Immediate')
      timers.set(id, {
        id,
        type,
        resource: /** @type {NodeJS.Timeout | NodeJS.Immediate} */ (resource),
        destroyed: false,
      })
  },
  destroy(id) {
    const r = timers.get(id)
    if (r) r.destroyed = true
  },
})
ah.enable()
mod.syncBuiltinESMExports()
async function snapshot() {
  const dirs = []
  for (const r of directories) {
    let closed = false
    try {
      await r.d.read()
    } catch (e) {
      if (e instanceof Error && Reflect.get(e, 'code') === 'ERR_DIR_CLOSED') closed = true
      else throw e
    }
    dirs.push({ path: r.path, closed })
  }
  return {
    pid: process.pid,
    root,
    handles: handles.map((r) => ({ path: r.path, fd: r.h.fd, closeEvent: r.closeEvent })),
    directories: dirs,
    publicDB: [...dbs].map((d) => ({ name: d.name, open: d.open })),
    timers: [...timers.values()].map((r) => ({
      id: r.id,
      type: r.type,
      destroyed: r.destroyed || r.resource._destroyed === true,
      ref: r.resource.hasRef(),
    })),
    modules: [...modules.values()],
    moduleScope:
      'actual CJS/native resolutions plus explicit ESM bindings; not exhaustive OS/ESM tracing',
    events,
  }
}
let completed = false
/** @param {Record<string,unknown>} [extra] */
async function finish(extra = {}) {
  assert(!completed)
  const result = { ...(await snapshot()), ...extra }
  fs.writeFileSync(
    path.join(root, 'native-resources.json'),
    JSON.stringify(result, null, 2) + '\n',
    { flag: 'wx' },
  )
  completed = true
  return result
}
// Supplemental P1 uses the unchanged old fixture. Inspect native resources at its
// real event-loop settlement, not by inferring closure from beforeExit alone.
if (process.env.PROOF_SUPPLEMENT === '1')
  process.once('beforeExit', async () => {
    await finish({ supplemental: true })
    ah.disable()
  })
process.once('exit', (code) =>
  fs.writeFileSync(
    path.join(root, 'native-exit.json'),
    JSON.stringify({ pid: process.pid, code, completed }) + '\n',
    { flag: 'wx' },
  ),
)
module.exports = {
  root,
  hooks,
  event,
  events,
  handles,
  directories,
  dbs,
  modules,
  recordModule,
  snapshot,
  finish,
}
