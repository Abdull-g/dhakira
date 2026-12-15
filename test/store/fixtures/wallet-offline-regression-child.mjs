// Owned synthetic process only. Intrusive ALS observation tests private guards,
// not a promise that the engine sandboxes malicious same-process JavaScript.
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

const [mode, rootArg] = process.argv.slice(2)
const root = await fs.realpath(rootArg)
const rel = relative(await fs.realpath(tmpdir()), root)
assert(rel && !rel.startsWith('..') && root.includes('offline-regression-'))
const gate = () => {
  let release
  const promise = new Promise((resolve) => {
    release = resolve
  })
  return { promise, release }
}
const report = (value) => process.send?.({ event: 'result', ...value })
process.once('message', () => process.exit(0)) // parent awaits actual exit before cleanup
try {
  if (mode.startsWith('import:')) {
    const entry = mode.slice(7)
    assert(
      [
        'store/wallet-inventory',
        'store/wallet-runtime',
        'store/wallet-preflight',
        'store/wallet-preflight-reader',
        'store/wallet-lock',
        'store/runtime-lease',
        'capture/commit',
        'store/lifecycle',
      ].includes(entry),
    )
    await import(new URL('../../../src/' + entry + '.js', import.meta.url).href)
    const api = await import('../../../src/store/wallet-runtime.js')
    const { inventoryWalletMetadata } = await import('../../../src/store/wallet-inventory.js')
    const runtime = await api.openWalletRuntime(root)
    let inventory
    try {
      inventory = await runtime.run('fresh-entry', () => inventoryWalletMetadata(root))
    } finally {
      await runtime.close()
    }
    report({
      ok: true,
      mode: runtime.ownershipCapability().mode,
      phase: runtime.status().phase,
      maxEntries: inventory.limits.maxEntries,
      maintenanceReady: inventory.maintenanceReady,
      inventory: inventory.status,
    })
  } else {
    assert(['action-self-close', 'external-close-join', 'expired-control'].includes(mode))
    const api = await import('../../../src/store/wallet-runtime.js')
    const nativeRun = AsyncLocalStorage.prototype.run
    const ordinaryRun = api.WalletRuntime.prototype.run
    const nativeOpen = fs.open
    const reached = gate(),
      finish = gate(),
      lateStart = gate()
    let runtime, lateTask, closeCode, controlCode
    let controlAccepted = false,
      controlClosed = false,
      nativeStarts = 0,
      watchOpen = false
    let actionEntries = 0
    api.WalletRuntime.prototype.run = function (kind, work) {
      if (kind !== 'offline:preflight') return ordinaryRun.call(this, kind, work)
      runtime = this
      return ordinaryRun.call(this, kind, async () => {
        if (mode === 'expired-control')
          this.onRootSettled(() => {
            lateTask = lateStart.promise.then(async () => {
              watchOpen = true
              try {
                const handle = await api.openWalletControlFile(
                  join(root, '.wallet-runtime.lock'),
                  0,
                )
                controlAccepted = true
                await handle.close()
                controlClosed = handle.fd === -1
              } catch (error) {
                controlCode = error.code
              } finally {
                watchOpen = false
              }
            })
          })
        return work()
      })
    }
    fs.open = async (...args) => {
      if (watchOpen) nativeStarts++
      return nativeOpen(...args)
    }
    syncBuiltinESMExports()
    AsyncLocalStorage.prototype.run = function (store, callback, ...args) {
      if (!store || !Object.hasOwn(store, 'context') || !Object.hasOwn(store, 'active'))
        return nativeRun.call(this, store, callback, ...args)
      actionEntries++
      return nativeRun.call(this, store, async () => {
        if (mode === 'action-self-close') {
          try {
            await runtime.close({ timeoutMs: 25 })
            closeCode = 'unexpected-success'
          } catch (error) {
            closeCode = error.code
          }
        } else {
          reached.release()
          await finish.promise
        }
        return callback(...args)
      })
    }
    const task = api.checkWalletOffline(root, { waitMs: 10000 })
    let joined,
      externalSettledEarly = false
    if (mode !== 'action-self-close') {
      await reached.promise
      if (mode === 'expired-control') {
        lateStart.release()
        await lateTask
      } else {
        joined = runtime.close({ timeoutMs: 10000 })
        void joined.then(
          () => {
            externalSettledEarly = true
          },
          () => {
            externalSettledEarly = true
          },
        )
        await new Promise((resolve) => setImmediate(resolve))
      }
      const premature = externalSettledEarly
      finish.release()
      const result = await task
      if (joined) await joined
      report({
        ok: true,
        result,
        actionEntries,
        externalSettledEarly: premature,
        controlAccepted,
        controlClosed,
        controlCode,
        nativeStarts,
      })
    } else {
      const result = await task
      report({ ok: true, result, actionEntries, closeCode })
    }
    AsyncLocalStorage.prototype.run = nativeRun
    api.WalletRuntime.prototype.run = ordinaryRun
    fs.open = nativeOpen
    syncBuiltinESMExports()
  }
} catch (error) {
  report({ ok: false, error: error.message, code: error.code })
}
