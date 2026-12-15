// Synthetic owned process. Faults retain real descriptors until observed exit.

import { AsyncLocalStorage } from 'node:async_hooks'
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import module, { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'

const [scenario, root] = process.argv.slice(2)
const native = {
  open: fs.open,
  opendir: fs.opendir,
  lstat: fs.lstat,
  unlink: fs.unlink,
  readdir: fs.readdir,
}
const files = [],
  dirs = []
let privateOpens = 0,
  rawReaddir = 0,
  fired = false,
  snapshotOpens = 0,
  contentOpens = 0,
  unlinkCalls = 0
let releaseGate
const gate = new Promise((resolve) => {
  releaseGate = resolve
})
let gateReached
const reached = new Promise((resolve) => {
  gateReached = resolve
})
const fault = () => Object.assign(new Error('synthetic-private-detail'), { code: 'EIO' })
function announce(value) {
  process.send?.(value)
}
fs.readdir = async (...args) => {
  rawReaddir++
  return native.readdir(...args)
}
fs.lstat = async (...args) => {
  const info = await native.lstat(...args)
  if (
    !fired &&
    scenario === 'acquisition-unsafe-owner' &&
    String(args[0]).endsWith('.wallet-runtime.lock')
  ) {
    fired = true
    info.nlink = 2
  }
  return info
}
fs.open = async (path, flags, mode) => {
  if (String(path).includes('owner.sqlite')) {
    privateOpens++
    throw Error('forbidden-private-open')
  }
  const isNonce = String(path).endsWith('.wallet-runtime.lock')
  const isFence = String(path).endsWith('.wallet-runtime.recovery')
  const isContent = String(path).endsWith('.md')
  const claim = isNonce && (Number(flags) & constants.O_CREAT) !== 0
  if (isNonce && !claim) snapshotOpens++
  if (isContent) contentOpens++
  if (!fired && scenario === 'unknown-factory' && isContent) {
    fired = true
    throw fault()
  }
  const handle = await native.open(path, flags, mode)
  const record = { handle, closeCalls: 0, closed: false, isContent, isNonce, claim }
  files.push(record)
  const close = handle.close.bind(handle),
    read = handle.read.bind(handle),
    sync = handle.sync.bind(handle)
  handle.close = async () => {
    record.closeCalls++
    if (
      !fired &&
      ((scenario === 'content-close' && isContent) ||
        ((scenario === 'snapshot-close' || scenario === 'caught-control') &&
          isNonce &&
          !claim &&
          snapshotOpens >= 5) ||
        ((scenario === 'claim-close' || scenario === 'fallback-close') && claim) ||
        (scenario === 'fence-close' && isFence))
    ) {
      fired = true
      throw fault()
    }
    if (!fired && scenario === 'pending-close' && isContent) {
      fired = true
      gateReached()
      await gate
    }
    await close()
    record.closed = true
  }
  handle.sync = async () => {
    if (
      !fired &&
      ((scenario === 'claim-sync' && claim) ||
        (scenario === 'bootstrap-sync' && String(path).endsWith('.wallet-runtime-lease')) ||
        ((scenario === 'release-sync' || scenario === 'startup-release-sync') &&
          unlinkCalls > 0 &&
          String(path) === root))
    ) {
      fired = true
      throw fault()
    }
    return sync()
  }
  handle.read = async (...args) => {
    if (!fired && scenario === 'pending-control' && isNonce && !claim && snapshotOpens >= 5) {
      fired = true
      gateReached()
      await gate
    }
    if (!fired && scenario === 'snapshot-read' && isNonce && !claim && snapshotOpens >= 5) {
      fired = true
      throw fault()
    }
    if (!fired && scenario === 'content-read' && isContent) {
      fired = true
      throw fault()
    }
    return read(...args)
  }
  if (
    !fired &&
    ((scenario === 'late-factory' && isContent) ||
      (scenario === 'late-control-factory' && isNonce && !claim && snapshotOpens >= 5))
  ) {
    fired = true
    gateReached()
    await gate
  }
  return handle
}
fs.opendir = async (...args) => {
  const handle = await native.opendir(...args)
  const record = { handle, closeCalls: 0, closed: false, read: handle.read.bind(handle) }
  dirs.push(record)
  handle.read = async () => {
    if (
      !fired &&
      ((scenario === 'directory-read' && String(args[0]) === root) ||
        (scenario === 'lease-directory-read' && String(args[0]).endsWith('.wallet-runtime-lease')))
    ) {
      fired = true
      throw fault()
    }
    return record.read()
  }
  const close = handle.close.bind(handle)
  handle.close = async () => {
    record.closeCalls++
    if (
      !fired &&
      ((scenario === 'directory-close' && String(args[0]) === root) ||
        (scenario === 'lease-directory-close' && String(args[0]).endsWith('.wallet-runtime-lease')))
    ) {
      fired = true
      throw Object.assign(fault(), {
        code: scenario === 'directory-close' ? 'ERR_DIR_CLOSED' : 'EIO',
      })
    }
    await close()
    record.closed = true
  }
  return handle
}
fs.unlink = async (...args) => {
  unlinkCalls++
  if (!fired && scenario === 'release-unlink') {
    fired = true
    throw fault()
  }
  return native.unlink(...args)
}
syncBuiltinESMExports()
if (scenario.startsWith('fallback-')) {
  const isBuiltin = module.isBuiltin
  module.isBuiltin = (name) => (name === 'node:sqlite' ? false : isBuiltin(name))
  syncBuiltinESMExports()
}
let actionEntries = 0,
  savedAction,
  staleDenied = false
const nativeRun = AsyncLocalStorage.prototype.run
AsyncLocalStorage.prototype.run = function (store, callback, ...args) {
  if (store && Object.hasOwn(store, 'context') && Object.hasOwn(store, 'active')) {
    actionEntries++
    savedAction = { storage: this, store, callback, args }
    if (scenario === 'fake-context')
      return nativeRun.call(this, { ...store, context: {} }, callback, ...args)
    if (scenario === 'expired-action')
      return nativeRun.call(this, { ...store, active: false }, callback, ...args)
    if (scenario === 'action-wait')
      return nativeRun.call(this, store, async () => {
        fired = true
        gateReached()
        await gate
        return callback(...args)
      })
  }
  return nativeRun.call(this, store, callback, ...args)
}
const api = await import('../../../src/store/wallet-runtime.ts')
let nonceRestored = false
let grandchildDone = false
let laterSuccesses = 0,
  genericCloserCalls = 0
if (scenario === 'ownership-restore') {
  const original = api.WalletRuntime.prototype.assertOwned
  let calls = 0
  api.WalletRuntime.prototype.assertOwned = async function () {
    calls++
    if (fired) {
      laterSuccesses++
      return
    }
    if (calls === 2) {
      const path = join(root, '.wallet-runtime.lock'),
        moved = join(root, '.moved-owner')
      const before = await fs.readFile(path, 'utf8')
      await fs.rename(path, moved)
      try {
        await original.call(this)
      } catch {
        fired = true
      } finally {
        await fs.rename(moved, path)
      }
      nonceRestored = before === (await fs.readFile(path, 'utf8'))
      return
    }
    return original.call(this)
  }
}
if (scenario === 'caught-control') {
  const original = api.WalletRuntime.prototype.assertOwned
  api.WalletRuntime.prototype.assertOwned = async function () {
    if (fired) {
      laterSuccesses++
      return
    }
    try {
      await original.call(this)
    } catch {
      if (!fired) throw Error('unexpected assertion failure')
    }
  }
}
if (scenario === 'child-drain') {
  const original = api.WalletRuntime.prototype.run
  api.WalletRuntime.prototype.run = function (kind, work) {
    if (kind !== 'offline:preflight') return original.call(this, kind, work)
    return original.call(this, kind, async () => {
      void this.run('fixture-child', async () => {
        fired = true
        gateReached()
        await gate
        void this.run('fixture-grandchild', async () => {
          await new Promise((resolve) => setTimeout(resolve, 80))
          const handle = await api.openWalletInspectionFile(
            join(root, 'memories', 'mem_test.md'),
            constants.O_RDONLY | constants.O_NOFOLLOW,
          )
          try {
            await handle.stat()
          } finally {
            await handle.close()
          }
          grandchildDone = true
        }).catch(() => {})
      }).catch(() => {})
      return work()
    })
  }
}
if (scenario === 'generic-resource') {
  const original = api.WalletRuntime.prototype.run
  api.WalletRuntime.prototype.run = function (kind, work) {
    return original.call(this, kind, async () => {
      fired = true
      this.registerResource('fake-closed', async () => {
        genericCloserCalls++
        return 'closed'
      })
      return work()
    })
  }
}
const snapshot = async () => {
  const openFiles = files.filter((record) => record.handle.fd !== -1)
  let openDirs = 0
  for (const record of dirs.filter((record) => !record.closed)) {
    try {
      await record.read()
      openDirs++
    } catch (error) {
      if (error.code !== 'ERR_DIR_CLOSED') throw error
    }
  }
  let noncePresent = false
  try {
    await native.lstat(join(root, '.wallet-runtime.lock'))
    noncePresent = true
  } catch {}
  return {
    nonceRestored,
    grandchildDone,
    actionEntries,
    staleDenied,
    laterSuccesses,
    genericCloserCalls,
    privateOpens,
    rawReaddir,
    contentOpens,
    snapshotOpens,
    fired,
    unlinkCalls,
    openFiles: openFiles.length,
    openDirs,
    maxFileCloseCalls: Math.max(0, ...files.map((r) => r.closeCalls)),
    maxDirCloseCalls: Math.max(0, ...dirs.map((r) => r.closeCalls)),
    noncePresent,
  }
}
process.on('message', async (message) => {
  if (message === 'release') releaseGate()
  if (message === 'exit') process.exit(0)
})
const waiting = [
  'pending-close',
  'late-factory',
  'action-wait',
  'child-drain',
  'pending-control',
  'late-control-factory',
].includes(scenario)
const task = api.checkWalletOffline(root, {
  waitMs: scenario === 'action-wait' ? 2000 : waiting ? 300 : 15000,
})
if (waiting) {
  await reached
  const initial = await task
  const duplicate = await api.checkWalletOffline(root)
  announce({ event: 'pending', initial, duplicate, state: await snapshot() })
  await gate
  // This observes eventual ordinary admission, never resets/retries the offline
  // lifetime. A bounded wait is test orchestration, not a product latency claim.
  let admitted = false
  for (let i = 0; i < 200; i++) {
    try {
      const runtime = await api.openWalletRuntime(root)
      await runtime.close()
      admitted = true
      break
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  announce({ event: 'result', admitted, state: await snapshot() })
} else {
  const result = await task
  if (scenario === 'stale-context' && savedAction) {
    // Restoring a prior frame boolean cannot restore WeakMap membership.
    savedAction.store.active = true
    try {
      await nativeRun.call(
        savedAction.storage,
        savedAction.store,
        savedAction.callback,
        ...savedAction.args,
      )
    } catch {
      staleDenied = true
    }
    savedAction.store.active = false
  }
  const before = await snapshot()
  const duplicate = await api.checkWalletOffline(root)
  announce({ event: 'result', result, duplicate, state: await snapshot(), before })
}
