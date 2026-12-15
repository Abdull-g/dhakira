// Synthetic temp-wallet actor only. Parent owns each process and its settlement.

import fs, { type FileHandle, realpath, writeFile } from 'node:fs/promises'
import { register, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import {
  RUNTIME_LEASE_DATABASE,
  RUNTIME_LEASE_DIRECTORY,
} from '../../../src/store/runtime-lease-namespace.js'
import type { WalletRuntime } from '../../../src/store/wallet-runtime.js'

const [mode, walletArg] = process.argv.slice(2)
const wallet = await realpath(walletArg)
const prefix = relative(await realpath(tmpdir()), wallet)
if (prefix.startsWith('..') || !prefix || !wallet.includes('held-runtime-lease-'))
  throw new Error('Synthetic temp wallet required')
const path = join(wallet, RUNTIME_LEASE_DIRECTORY, RUNTIME_LEASE_DATABASE)
const send = (value: unknown) => process.send?.(value)
const errorCode = (error: unknown) => ({
  code: (error as { code?: string } | undefined)?.code,
  reason: (error as { reason?: string } | undefined)?.reason,
})
if (mode === 'sqlite-module-unavailable') {
  register(new URL('./runtime-lease-no-sqlite-loader.mjs', import.meta.url), import.meta.url)
} else if (mode.startsWith('sqlite-') && !['sqlite-probe', 'sqlite-hold'].includes(mode)) {
  register(new URL('./runtime-lease-driver-loader.mjs', import.meta.url), import.meta.url)
}
const { openLeasedWalletRuntime, openWalletRuntime } = await import(
  '../../../src/store/wallet-runtime.js'
)
try {
  if (mode === 'sqlite-probe' || mode === 'sqlite-hold') {
    // SAME node:sqlite library; never raw fs.open/read/close or better-sqlite3.
    const { DatabaseSync } = await import('node:sqlite')
    const database = new DatabaseSync(path, { timeout: 0, allowExtension: false })
    try {
      const start = performance.now()
      database.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE')
      send({ event: 'sqlite-acquired', elapsed: performance.now() - start })
      if (mode === 'sqlite-hold')
        await new Promise<void>((resolve) => process.once('message', () => resolve()))
    } catch (error) {
      send({
        event: 'sqlite-refused',
        errcode: (error as { errcode?: number }).errcode,
        ...errorCode(error),
      })
    } finally {
      database.close()
    }
    process.disconnect?.()
  } else if (mode === 'sqlite-release-repeat') {
    const { acquireLeasedRuntimeOwner } = await import('../../../src/store/runtime-lease.js')
    const { getCloseAttempts } = await import('./runtime-lease-driver-fault.mjs')
    const first = await acquireLeasedRuntimeOwner(wallet)
    send({ event: 'owned', token: first.owner.token })
    const a = first.release()
    const b = first.release()
    const results = await Promise.allSettled([a, b])
    const fulfilled = results.filter((value) => value.status === 'fulfilled').length
    send({
      event: 'release-check',
      samePromise: a === b,
      fulfilled,
      closeAttempts: getCloseAttempts(),
    })
    if (fulfilled === 2) {
      const next = await acquireLeasedRuntimeOwner(wallet)
      let replayed = false
      try {
        await first.release()
        replayed = true
      } catch {
        /* report, never conceal */
      }
      await next.assert()
      send({
        event: 'fresh-generation-held',
        replayed,
        nonceChanged: next.owner.token !== first.owner.token,
      })
      await new Promise<void>((resolve) => process.once('message', () => resolve()))
      await next.release()
      send({ event: 'released', closeAttempts: getCloseAttempts() })
      process.disconnect?.()
    } else if (fulfilled > 0) {
      // A fulfilled real release proves this actor's resources closed.
      process.disconnect?.()
    } else {
      // Unknown release effects are retained until the owning test ends us.
      process.on('message', () => send({ event: 'alive' }))
    }
  } else if (
    [
      'sqlite-release-unlink-before',
      'sqlite-release-unlink-after',
      'sqlite-release-sync-before',
      'sqlite-release-sync-after',
      'sqlite-release-real-unlink',
    ].includes(mode)
  ) {
    const { acquireLeasedRuntimeOwner } = await import('../../../src/store/runtime-lease.js')
    const { getCloseAttempts } = await import('./runtime-lease-driver-fault.mjs')
    const owner = await acquireLeasedRuntimeOwner(wallet)
    const originalOpen = fs.open
    const originalUnlink = fs.unlink
    const handles: FileHandle[] = []
    const counts = { unlink: 0, directorySync: 0, opened: 0, closed: 0 }
    const effects = { unlinked: false, directorySynced: false }
    const marker = join(wallet, '.wallet-runtime.lock')
    const fail = (code: string) => Object.assign(new Error('synthetic release cut'), { code })
    // Armed after acquisition: fault only the terminal nonce-release stage.
    fs.unlink = async (target) => {
      if (String(target) !== marker) return originalUnlink(target)
      counts.unlink++
      if (mode === 'sqlite-release-unlink-before') throw fail('EACCES')
      await originalUnlink(target)
      effects.unlinked = true
      if (mode === 'sqlite-release-unlink-after') throw fail('EIO')
    }
    fs.open = async (...args: Parameters<typeof fs.open>) => {
      if (String(args[0]) === path) throw new Error('Raw private SQLite open forbidden')
      const handle = await originalOpen(...args)
      handles.push(handle)
      counts.opened++
      const close = handle.close.bind(handle)
      handle.close = async () => {
        await close()
        counts.closed++
      }
      if (String(args[0]) === wallet) {
        const sync = handle.sync.bind(handle)
        handle.sync = async () => {
          counts.directorySync++
          if (mode === 'sqlite-release-sync-before') throw fail('EIO')
          await sync()
          effects.directorySynced = true
          if (mode === 'sqlite-release-sync-after') throw fail('EIO')
        }
      }
      return handle
    }
    syncBuiltinESMExports()
    let firstPromise: Promise<void> | undefined
    let firstFailure: unknown
    send({ event: 'owned', token: owner.owner.token })
    process.on('message', async (command) => {
      if (command !== 'release' && command !== 'repeat') return
      try {
        if (mode === 'sqlite-release-real-unlink' && !firstPromise) await fs.chmod(wallet, 0o500)
        const a = owner.release()
        const b = owner.release()
        firstPromise ??= a
        const outcomes = await Promise.allSettled([a, b])
        const failures = outcomes.filter(
          (value): value is PromiseRejectedResult => value.status === 'rejected',
        )
        firstFailure ??= failures[0]?.reason
        send({
          event: command === 'release' ? 'release-result' : 'release-replay',
          samePromise: a === b && a === firstPromise,
          sameFailure:
            failures.length === 2 && failures.every((value) => value.reason === firstFailure),
          fulfilled: outcomes.filter((value) => value.status === 'fulfilled').length,
          closeAttempts: getCloseAttempts(),
          ...errorCode(failures[0]?.reason),
          counts: { ...counts },
          effects: { ...effects },
          temporaryHandlesClosed: handles.every((handle) => handle.fd === -1),
        })
      } catch (error) {
        send({ event: 'actor-error', ...errorCode(error) })
      }
    })
    // Parent observes process exit before recovery or fixture disposal.
  } else {
    let runtime: WalletRuntime | undefined = await (mode === 'legacy'
      ? openWalletRuntime(wallet)
      : openLeasedWalletRuntime(wallet))
    send({
      event: 'owned',
      capability: runtime.ownershipCapability(),
      token: runtime.captureControlIdentity().nonce,
    })
    if (
      mode === 'uncertain' ||
      mode === 'throwing' ||
      mode === 'factory' ||
      ['sqlite-close-throw', 'sqlite-close-after-throw', 'sqlite-close-noop'].includes(mode)
    ) {
      if (mode === 'factory') {
        register(new URL('./runtime-lease-qmd-loader.mjs', import.meta.url), import.meta.url)
        const { createWalletStore } = await import('../../../src/retrieval/store.js')
        const result = await createWalletStore(wallet, { runtime })
        if (result.ok) throw new Error('Synthetic factory should reject')
      } else if (!mode.startsWith('sqlite-close-')) {
        const initializing = runtime
        await runtime.run('native-init', async () => {
          initializing.registerResource('synthetic-native', async () => {
            if (mode === 'throwing') throw new Error('synthetic-close')
            return 'process-exit-required'
          })
        })
      }
      try {
        await runtime.close()
        throw new Error('Unexpected close success')
      } catch (error) {
        send({ event: 'retained', ...errorCode(error), status: runtime.status() })
      }
      if (mode.startsWith('sqlite-close-')) {
        const { getCloseAttempts } = await import('./runtime-lease-driver-fault.mjs')
        try {
          await runtime.close()
          send({ event: 'unexpected-repeat-success' })
        } catch (error) {
          send({ event: 'close-repeat', closeAttempts: getCloseAttempts(), ...errorCode(error) })
        }
      }
      runtime = undefined
      global.gc?.()
      send({ event: 'reference-dropped' })
      // Only parent's explicit owned-child SIGKILL ends an uncertain actor.
      process.on('message', () => send({ event: 'alive' }))
    } else if (mode === 'attempt') {
      await runtime.close()
      send({ event: 'released' })
      process.disconnect?.()
    } else {
      await runtime.run('synthetic-marker', () =>
        writeFile(join(wallet, 'lease-actor-content'), 'admitted'),
      )
      const releasing = runtime
      process.once('message', async () => {
        try {
          await releasing.close()
          send({ event: 'released' })
        } catch (error) {
          send({ event: 'close-error', ...errorCode(error) })
        }
        process.disconnect?.()
      })
    }
  }
} catch (error) {
  send({ event: 'refused', ...errorCode(error) })
  if (mode === 'sqlite-startup-close-throw') {
    global.gc?.()
    process.on('message', () => send({ event: 'alive' }))
  } else process.disconnect?.()
}
