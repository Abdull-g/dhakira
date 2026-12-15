import { type ChildProcess, spawn } from 'node:child_process'
import {
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RawCandidate, RetrievalBackend } from '../../src/retrieval/backend.js'
import { loadCandidates } from '../../src/retrieval/loader.js'
import type { QMDStore } from '../../src/retrieval/qmd-backend.js'
import { searchTurns } from '../../src/retrieval/search.js'
import { withStoreOpaqueActivity } from '../../src/retrieval/store.js'
import {
  assertWalletWriteLock,
  inspectWalletWriteLock,
  WALLET_RUNTIME_LOCK_FILE,
  WALLET_RUNTIME_RECOVERY_FILE,
  withWalletWriteLock,
} from '../../src/store/wallet-lock.js'
import * as runtimeApi from '../../src/store/wallet-runtime.js'
import {
  assertWalletRuntimeActivity,
  currentWalletRuntime,
  inspectWalletRuntime,
  openWalletRuntime,
  type ResourceCloseProof,
  recoverWalletRuntime,
  type WalletRuntime,
  withWalletActivity,
} from '../../src/store/wallet-runtime.js'

// Only controlled synthetic promises and temporary wallets. None of these
// imports initializes QMD, loads a model, opens a socket or uses a real wallet.
const finishers: Array<() => void> = []
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  finishers.push(resolve)
  return { promise, resolve }
}
async function within<T>(promise: Promise<T>, ms = 2000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Synthetic work did not settle')), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
function requiredCurrent(): WalletRuntime {
  const runtime = currentWalletRuntime()
  if (!runtime) throw new Error('Expected a live runtime activity')
  return runtime
}
let wallet: string
let other: string
const runtimes: WalletRuntime[] = []
async function own(
  root = wallet,
  mode: 'daemon' | 'standalone' = 'daemon',
): Promise<WalletRuntime> {
  const runtime = await openWalletRuntime(root, { mode })
  runtimes.push(runtime)
  return runtime
}

interface ChildReply {
  result: string
  code?: string
  message?: string
  proof?: unknown
  inspection?: Awaited<ReturnType<typeof inspectWalletRuntime>>
  status?: ReturnType<WalletRuntime['status']>
}
interface Child {
  process: ChildProcess
  exited: Promise<void>
  next: () => Promise<ChildReply>
}
const children: Child[] = []
function child(mode: string, token = '', root = wallet): Child {
  const proc = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(new URL('./fixtures/wallet-runtime-child.ts', import.meta.url)),
      mode,
      root,
      token,
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env, DHAKIRA_E2E_MODELS: '0' },
    },
  )
  const messages: ChildReply[] = []
  const waiters: Array<{
    resolve: (reply: ChildReply) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }> = []
  let stderr = ''
  let ended = false
  proc.stderr?.on('data', (chunk) => {
    stderr += String(chunk)
  })
  proc.on('message', (raw) => {
    const waiter = waiters.shift()
    if (waiter) {
      clearTimeout(waiter.timer)
      waiter.resolve(raw as ChildReply)
    } else messages.push(raw as ChildReply)
  })
  const exited = new Promise<void>((resolve, reject) => {
    proc.once('error', reject)
    proc.once('close', (code, signal) => {
      ended = true
      const error = new Error(`Runtime fixture exited before reply: ${code}/${signal} ${stderr}`)
      for (const waiter of waiters.splice(0)) {
        clearTimeout(waiter.timer)
        waiter.reject(error)
      }
      if (code === 0 || signal === 'SIGKILL') resolve()
      else reject(error)
    })
  })
  // A spawn failure is still reported by next()/exited, not an unhandled rejection.
  void exited.catch(() => {})
  const handle: Child = {
    process: proc,
    exited,
    next: () => {
      const queued = messages.shift()
      if (queued) return Promise.resolve(queued)
      if (ended) return Promise.reject(new Error(`Runtime fixture ended: ${stderr}`))
      return new Promise<ChildReply>((resolve, reject) => {
        const waiter = {
          resolve,
          reject,
          timer: setTimeout(() => {
            const index = waiters.indexOf(waiter)
            if (index >= 0) waiters.splice(index, 1)
            reject(new Error(`No runtime fixture reply: ${stderr}`))
          }, 10_000),
        }
        waiters.push(waiter)
      })
    },
  }
  children.push(handle)
  return handle
}
async function killChild(handle: Child): Promise<void> {
  if (handle.process.exitCode === null && handle.process.signalCode === null)
    handle.process.kill('SIGKILL')
  await within(handle.exited, 5000)
}

beforeEach(async () => {
  wallet = await mkdtemp(join(tmpdir(), 'wallet-runtime-'))
  other = await mkdtemp(join(tmpdir(), 'wallet-runtime-other-'))
})
afterEach(async () => {
  for (const resolve of finishers.splice(0)) resolve()
  try {
    await Promise.all(children.splice(0).map(killChild))
    await Promise.all(runtimes.splice(0).map((runtime) => runtime.close({ timeoutMs: 2000 })))
  } finally {
    await rm(wallet, { recursive: true, force: true })
    await rm(other, { recursive: true, force: true })
  }
})

describe('runtime lifetime owner namespace', () => {
  it('opens only the owner file, records its mode, and acquires no fact lock', async () => {
    const runtime = await own(wallet, 'standalone')
    expect(runtime.walletDir).toBe(await realpath(wallet))
    expect(runtime.mode).toBe('standalone')
    expect(runtime.status()).toEqual({ phase: 'open', pending: [], resources: [] })
    expect(await readdir(wallet)).toEqual([WALLET_RUNTIME_LOCK_FILE])
    expect(await inspectWalletWriteLock(wallet)).toEqual({ status: 'unlocked' })
    expect(await inspectWalletRuntime(wallet)).toMatchObject({
      status: 'live',
      owner: { pid: process.pid },
    })
    await expect(openWalletRuntime(wallet)).rejects.toMatchObject({ code: 'WALLET_RUNTIME_BUSY' })
    expect(await runtime.close()).toBeUndefined()
    expect(await inspectWalletRuntime(wallet)).toEqual({ status: 'unlocked' })
    await runtime.close()
  })

  it('blocks a second real process, then clean close admits a fresh nonce', async () => {
    const first = child('hold')
    const acquired = await first.next()
    expect(acquired).toMatchObject({ result: 'acquired', inspection: { status: 'live' } })
    const oldToken = acquired.inspection?.owner?.token
    expect(oldToken).toMatch(/^[a-f0-9]{48}$/)
    const contender = child('attempt')
    expect(await contender.next()).toMatchObject({ result: 'error', code: 'WALLET_RUNTIME_BUSY' })
    await contender.exited
    expect(
      (await readFile(join(wallet, 'runtime-visits'), 'utf8')).trim().split('\n'),
    ).toHaveLength(1)
    first.process.send('release')
    expect(await first.next()).toMatchObject({
      result: 'closed',
      inspection: { status: 'unlocked' },
    })
    await first.exited
    const fresh = child('attempt')
    const next = await fresh.next()
    expect(next).toMatchObject({ result: 'acquired' })
    expect(next.inspection?.owner?.token).not.toBe(oldToken)
    expect(await fresh.next()).toMatchObject({ result: 'closed' })
    await fresh.exited
    expect(
      (await readFile(join(wallet, 'runtime-visits'), 'utf8')).trim().split('\n'),
    ).toHaveLength(2)
  }, 30_000)

  it('requires reviewed exact nonce after SIGKILL, with only one successful competing recovery', async () => {
    const first = child('hold')
    const token = (await first.next()).inspection?.owner?.token ?? ''
    expect(token).toMatch(/^[a-f0-9]{48}$/)
    await killChild(first)
    expect(await inspectWalletRuntime(wallet)).toMatchObject({ status: 'dead', owner: { token } })
    const contender = child('attempt')
    expect(await contender.next()).toMatchObject({
      result: 'error',
      code: 'WALLET_RUNTIME_RECOVERY_REQUIRED',
    })
    await contender.exited
    const original = await readFile(join(wallet, WALLET_RUNTIME_LOCK_FILE), 'utf8')
    await expect(recoverWalletRuntime(wallet, 'f'.repeat(48))).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_RECOVERY_REQUIRED',
    })
    expect(await readFile(join(wallet, WALLET_RUNTIME_LOCK_FILE), 'utf8')).toBe(original)
    const a = child('recover', token)
    const b = child('recover', token)
    const replies = await Promise.all([a.next(), b.next()])
    await Promise.all([a.exited, b.exited])
    expect(replies.filter((reply) => reply.result === 'recovered')).toHaveLength(1)
    expect(
      replies.filter((reply) => reply.code === 'WALLET_RUNTIME_RECOVERY_REQUIRED'),
    ).toHaveLength(1)
    expect(await inspectWalletRuntime(wallet)).toEqual({ status: 'unlocked' })
    const fresh = child('attempt')
    expect(await fresh.next()).toMatchObject({ result: 'acquired' })
    expect(await fresh.next()).toMatchObject({ result: 'closed' })
    await fresh.exited
  }, 30_000)

  it('refuses exact-nonce recovery of a live real-process owner', async () => {
    const first = child('hold')
    const token = (await first.next()).inspection?.owner?.token ?? ''
    const recovery = child('recover', token)
    expect(await recovery.next()).toMatchObject({ result: 'error', code: 'WALLET_RUNTIME_BUSY' })
    await recovery.exited
    expect(await inspectWalletRuntime(wallet)).toMatchObject({ status: 'live', owner: { token } })
    first.process.send('release')
    expect(await first.next()).toMatchObject({ result: 'closed' })
    await first.exited
  }, 20_000)

  it.each([
    'corrupt',
    'foreign-host',
    'invalid-pid',
    'missing-token',
  ])('never steals unknown %s ownership', async (kind) => {
    const token = 'a'.repeat(48)
    const owner = {
      version: 1,
      token,
      pid: process.pid,
      hostname: `${hostname()}-unverified`,
      createdAt: new Date().toISOString(),
    }
    const content =
      kind === 'corrupt'
        ? '{broken'
        : JSON.stringify({
            ...owner,
            ...(kind === 'invalid-pid' ? { pid: -1 } : {}),
            ...(kind === 'missing-token' ? { token: '' } : {}),
          })
    await writeFile(join(wallet, WALLET_RUNTIME_LOCK_FILE), content)
    expect(await inspectWalletRuntime(wallet)).toMatchObject({ status: 'unknown' })
    await expect(openWalletRuntime(wallet)).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_RECOVERY_REQUIRED',
    })
    await expect(recoverWalletRuntime(wallet, token)).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_RECOVERY_REQUIRED',
    })
    expect(await readFile(join(wallet, WALLET_RUNTIME_LOCK_FILE), 'utf8')).toBe(content)
    await expect(readFile(join(wallet, WALLET_RUNTIME_RECOVERY_FILE))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('an interrupted runtime recovery fence blocks new owners and further recovery', async () => {
    await writeFile(join(wallet, WALLET_RUNTIME_RECOVERY_FILE), '')
    expect(await inspectWalletRuntime(wallet)).toEqual({ status: 'recovery' })
    await expect(openWalletRuntime(wallet)).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_RECOVERY_REQUIRED',
    })
    await expect(recoverWalletRuntime(wallet, 'a'.repeat(48))).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_RECOVERY_REQUIRED',
    })
    expect(await readFile(join(wallet, WALLET_RUNTIME_RECOVERY_FILE), 'utf8')).toBe('')
  })

  it.each([
    WALLET_RUNTIME_LOCK_FILE,
    WALLET_RUNTIME_RECOVERY_FILE,
  ])('refuses symlink %s without changing the referent', async (name) => {
    const target = join(other, 'referent')
    await writeFile(target, 'preserve')
    await symlink(target, join(wallet, name))
    await expect(openWalletRuntime(wallet)).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_RECOVERY_REQUIRED',
    })
    await expect(recoverWalletRuntime(wallet, 'a'.repeat(48))).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_RECOVERY_REQUIRED',
    })
    expect(await readFile(target, 'utf8')).toBe('preserve')
  })

  it('a blocked fact operation coexists with independently admitted runtime capture', async () => {
    const runtime = await own()
    const factEntered = gate()
    const factFinish = gate()
    const extraction = runtime.run('fact-extraction', () =>
      withWalletWriteLock(wallet, async () => {
        factEntered.resolve()
        await factFinish.promise
        await assertWalletWriteLock(wallet)
      }),
    )
    await factEntered.promise
    const factToken = (await inspectWalletWriteLock(wallet)).owner?.token
    const result = await within(
      runtime.run('immutable-capture', async () => {
        await assertWalletRuntimeActivity(wallet)
        await expect(assertWalletWriteLock(wallet)).rejects.toMatchObject({
          code: 'WALLET_WRITE_CONTEXT_EXPIRED',
        })
        await writeFile(join(wallet, 'synthetic-capture'), 'durable')
        return 'accepted'
      }),
    )
    expect(result).toBe('accepted')
    expect(await readFile(join(wallet, 'synthetic-capture'), 'utf8')).toBe('durable')
    expect((await inspectWalletWriteLock(wallet)).owner?.token).toBe(factToken)
    await expect(withWalletWriteLock(wallet, async () => {})).rejects.toMatchObject({
      code: 'WALLET_WRITE_BUSY',
    })
    expect(runtime.status().pending).toContain('fact-extraction')
    factFinish.resolve()
    await extraction
    await runtime.close()
    expect(await inspectWalletWriteLock(wallet)).toEqual({ status: 'unlocked' })
  })
})

describe('synchronous root admission and activity-frame lifetime', () => {
  it('reserves run before its first await and closes new root admissions synchronously', async () => {
    const runtime = await own()
    const entered = gate()
    const finish = gate()
    const work = runtime.run('reserved-before-drain', async () => {
      entered.resolve()
      await finish.promise
      await assertWalletRuntimeActivity(wallet)
    })
    expect(runtime.status().pending).toContain('reserved-before-drain')
    const closing = runtime.close()
    expect(runtime.status().phase).toBe('draining')
    const forbidden = vi.fn(async () => {})
    await expect(runtime.run('late-root', forbidden)).rejects.toMatchObject({
      code: 'WALLET_ADMISSION_CLOSED',
    })
    await expect(runtime.detach('late-detach', forbidden)).rejects.toMatchObject({
      code: 'WALLET_ADMISSION_CLOSED',
    })
    await expect(
      withWalletActivity(wallet, 'late-wrapper', forbidden, runtime),
    ).rejects.toMatchObject({ code: 'WALLET_ADMISSION_CLOSED' })
    expect(forbidden).not.toHaveBeenCalled()
    await entered.promise
    expect(await inspectWalletRuntime(wallet)).toMatchObject({ status: 'live' })
    finish.resolve()
    await work
    expect(await closing).toBeUndefined()
    expect(runtime.status()).toEqual({ phase: 'closed', pending: [], resources: [] })
    await expect(runtime.run('closed-root', forbidden)).rejects.toMatchObject({
      code: 'WALLET_ADMISSION_CLOSED',
    })
  })

  it('beginDrain is idempotent and does not release ownership or reopen admission', async () => {
    const runtime = await own()
    runtime.beginDrain()
    runtime.beginDrain()
    expect(runtime.status().phase).toBe('draining')
    expect(await inspectWalletRuntime(wallet)).toMatchObject({ status: 'live' })
    await expect(runtime.run('new-root', async () => {})).rejects.toMatchObject({
      code: 'WALLET_ADMISSION_CLOSED',
    })
    await runtime.close()
    runtime.beginDrain()
    expect(runtime.status().phase).toBe('closed')
  })

  it('admitted work may enter nested work during drain but cannot detach a fresh root', async () => {
    const runtime = await own()
    const entered = gate()
    const continueWork = gate()
    const root = runtime.run('capture', async () => {
      entered.resolve()
      await continueWork.promise
      await expect(runtime.detach('new-independent-root', async () => {})).rejects.toMatchObject({
        code: 'WALLET_ADMISSION_CLOSED',
      })
      return runtime.run('already-owned-child', async () => {
        await assertWalletRuntimeActivity(wallet)
        return withWalletActivity(wallet, 'already-owned-grandchild', async () => 'drained')
      })
    })
    await entered.promise
    const closing = runtime.close()
    continueWork.resolve()
    expect(await root).toBe('drained')
    await closing
    expect(await inspectWalletRuntime(wallet)).toEqual({ status: 'unlocked' })
  })

  it('tracks already-entered unawaited children and grandchildren after parent response', async () => {
    const runtime = await own()
    const childEntered = gate()
    const grandchildEntered = gate()
    const childFinish = gate()
    const grandchildFinish = gate()
    let childWork!: Promise<void>
    let grandchildWork!: Promise<void>
    const response = await runtime.run('request', async () => {
      childWork = runtime.run('child', async () => {
        grandchildWork = runtime.run('grandchild', async () => {
          grandchildEntered.resolve()
          await grandchildFinish.promise
          await assertWalletRuntimeActivity(wallet)
          await writeFile(join(wallet, 'grandchild-published'), 'done')
        })
        await grandchildEntered.promise
        childEntered.resolve()
        await childFinish.promise
      })
      await childEntered.promise
      return 'response'
    })
    expect(response).toBe('response')
    expect(runtime.status().pending.sort()).toEqual(['child', 'grandchild'])
    await expect(runtime.close({ timeoutMs: 5 })).rejects.toMatchObject({
      code: 'WALLET_DRAIN_PENDING',
    })
    childFinish.resolve()
    await childWork
    expect(runtime.status().pending).toEqual(['grandchild'])
    await expect(openWalletRuntime(wallet)).rejects.toMatchObject({ code: 'WALLET_RUNTIME_BUSY' })
    grandchildFinish.resolve()
    await grandchildWork
    await runtime.close()
    expect(await readFile(join(wallet, 'grandchild-published'), 'utf8')).toBe('done')
  })

  it.each([
    'current',
    'run',
    'detach',
    'publish',
    'inherited-wrapper',
    'explicit-wrapper',
    'register-resource',
  ])('expired inherited context cannot %s even while its runtime remains open', async (kind) => {
    const runtime = await own()
    const later = gate()
    const forbidden = vi.fn(async () => 'unexpected')
    let escaped!: Promise<unknown>
    await runtime.run('finished-parent', async () => {
      escaped = (async () => {
        await later.promise
        switch (kind) {
          case 'current':
            return currentWalletRuntime()
          case 'run':
            return runtime.run('escaped', forbidden)
          case 'detach':
            return runtime.detach('escaped', forbidden)
          case 'inherited-wrapper':
            return withWalletActivity(wallet, 'escaped', forbidden)
          case 'explicit-wrapper':
            return withWalletActivity(wallet, 'escaped', forbidden, runtime)
          case 'register-resource':
            return runtime.registerResource('escaped', async () => 'closed')
          default:
            await assertWalletRuntimeActivity(wallet)
            return writeFile(join(wallet, 'late-publication'), 'must not exist')
        }
      })()
    })
    const refusal = expect(escaped).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_CONTEXT_EXPIRED',
    })
    later.resolve()
    await refusal
    expect(forbidden).not.toHaveBeenCalled()
    expect(runtime.status()).toEqual({ phase: 'open', pending: [], resources: [] })
    await expect(readFile(join(wallet, 'late-publication'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await runtime.run('fresh-unrelated-root', async () => {
      await assertWalletRuntimeActivity(wallet)
    })
  })

  it('rejects close from an owned activity rather than self-deadlocking', async () => {
    const runtime = await own()
    await runtime.run('root', async () => {
      await expect(runtime.close()).rejects.toMatchObject({
        code: 'WALLET_RUNTIME_CONTEXT_EXPIRED',
      })
      expect(runtime.status().phase).toBe('open')
      await assertWalletRuntimeActivity(wallet)
    })
    await runtime.close()
  })

  it('a failed parent response does not abandon a registered child', async () => {
    const runtime = await own()
    const entered = gate()
    const finish = gate()
    const failure = new Error('synthetic response failure')
    let nested!: Promise<void>
    await expect(
      runtime.run('failed-request', async () => {
        nested = runtime.run('index-child', async () => {
          entered.resolve()
          await finish.promise
          await assertWalletRuntimeActivity(wallet)
        })
        await entered.promise
        throw failure
      }),
    ).rejects.toBe(failure)
    expect(runtime.status().pending).toEqual(['index-child'])
    await expect(runtime.close({ timeoutMs: 5 })).rejects.toMatchObject({
      code: 'WALLET_DRAIN_PENDING',
    })
    finish.resolve()
    await nested
    await runtime.close()
  })

  it('runtime timeout does not cancel work or release owner, and later close really settles', async () => {
    const runtime = await own()
    const entered = gate()
    const finish = gate()
    const work = runtime.run('blocked-native-model', async () => {
      entered.resolve()
      await finish.promise
      await assertWalletRuntimeActivity(wallet)
    })
    await entered.promise
    const token = (await inspectWalletRuntime(wallet)).owner?.token
    await expect(runtime.close({ timeoutMs: 5 })).rejects.toMatchObject({
      code: 'WALLET_DRAIN_PENDING',
    })
    expect(runtime.status()).toMatchObject({ phase: 'draining', pending: ['blocked-native-model'] })
    expect((await inspectWalletRuntime(wallet)).owner?.token).toBe(token)
    await expect(openWalletRuntime(wallet)).rejects.toMatchObject({ code: 'WALLET_RUNTIME_BUSY' })
    await expect(recoverWalletRuntime(wallet, token ?? '')).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_BUSY',
    })
    finish.resolve()
    await work
    expect(await runtime.close()).toBeUndefined()
    const fresh = await own()
    expect((await inspectWalletRuntime(wallet)).owner?.token).not.toBe(token)
    await fresh.close()
  })
})

describe('detached work, response deadlines and registered resource drain', () => {
  it('a durable capture response does not wait for its registered detached root', async () => {
    const runtime = await own()
    const detachedEntered = gate()
    const finish = gate()
    let background!: Promise<void>
    const receipt = await within(
      runtime.run('capture', async () => {
        await writeFile(join(wallet, 'synthetic-index-intent'), 'pending')
        background = runtime.detach('detached-index', async () => {
          detachedEntered.resolve()
          await finish.promise
          await assertWalletRuntimeActivity(wallet)
          await writeFile(join(wallet, 'synthetic-index-intent'), 'complete')
        })
        return { durable: true, indexed: false }
      }),
    )
    expect(receipt).toEqual({ durable: true, indexed: false })
    await detachedEntered.promise
    expect(runtime.status().pending).toEqual(['detached-index'])
    expect(await readFile(join(wallet, 'synthetic-index-intent'), 'utf8')).toBe('pending')
    await expect(runtime.close({ timeoutMs: 5 })).rejects.toMatchObject({
      code: 'WALLET_DRAIN_PENDING',
    })
    finish.resolve()
    await background
    await runtime.close()
    expect(await readFile(join(wallet, 'synthetic-index-intent'), 'utf8')).toBe('complete')
  })

  it.each([
    'model-inference',
    'index-update',
  ])('registered %s outlives its response deadline and prevents resource close', async (kind) => {
    const runtime = await own()
    const entered = gate()
    const finish = gate()
    const responseDeadline = gate()
    const closeResource = vi.fn(async (): Promise<ResourceCloseProof> => 'closed')
    let nativeWork!: Promise<string>
    const response = runtime.run('request', async () => {
      runtime.registerResource(`${kind}-resource`, closeResource)
      nativeWork = runtime.run(kind, async () => {
        entered.resolve()
        await finish.promise
        await assertWalletRuntimeActivity(wallet)
        return 'native-result'
      })
      return Promise.race([nativeWork, responseDeadline.promise.then(() => 'deadline-fallback')])
    })
    await entered.promise
    responseDeadline.resolve()
    expect(await response).toBe('deadline-fallback')
    expect(runtime.status().pending).toEqual([kind])
    await expect(runtime.close({ timeoutMs: 5 })).rejects.toMatchObject({
      code: 'WALLET_DRAIN_PENDING',
    })
    expect(closeResource).not.toHaveBeenCalled()
    finish.resolve()
    expect(await nativeWork).toBe('native-result')
    await runtime.close()
    expect(closeResource).toHaveBeenCalledTimes(1)
  })

  it('owned searchTurns rejects fake opaque entry and returns lexical fallback without a late vendor job', async () => {
    const runtime = await own()
    const closeResource = vi.fn(async (): Promise<ResourceCloseProof> => 'closed')
    const search = vi.fn(async () => [])
    const searchLex = vi.fn(async () => [])
    const store = { search, searchLex } as unknown as QMDStore
    const response = runtime.run('recall-response', async () => {
      runtime.registerResource('synthetic-fake-store-fixture', closeResource)
      await expect(
        withStoreOpaqueActivity(store, 'test:fake-opaque', () =>
          store.search({ query: 'synthetic only' }),
        ),
      ).rejects.toMatchObject({ code: 'OPAQUE_PRIVACY_HELD', reason: 'context' })
      return searchTurns(store, { query: 'synthetic only', hybridDeadlineMs: 5 })
    })
    expect(await within(response)).toEqual({ ok: true, value: [] })
    expect(search).not.toHaveBeenCalled()
    expect(searchLex).toHaveBeenCalledTimes(1)
    expect(runtime.status().pending).toEqual([])
    await runtime.close()
    expect(closeResource).toHaveBeenCalledTimes(1)
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
  })

  it('source-owned backend deadline leaves registered work pending until resource drain', async () => {
    const runtime = await own()
    const entered = gate()
    const finish = gate()
    const resource = await open(join(wallet, 'source-owned-backend-resource'), 'w+')
    const closeResource = vi.fn(async (): Promise<ResourceCloseProof> => {
      await resource.close()
      return 'closed'
    })
    let backendWork: Promise<RawCandidate[]> | undefined
    let settled = false
    const backend = {
      search: vi.fn(() => {
        backendWork = (async (): Promise<RawCandidate[]> => {
          entered.resolve()
          await finish.promise
          await assertWalletRuntimeActivity(wallet)
          settled = true
          return []
        })()
        return backendWork
      }),
      searchLex: vi.fn(async () => []),
      getDocumentBody: vi.fn(async () => null),
      close: vi.fn(async () => {}),
    } satisfies RetrievalBackend
    const onDeadline = vi.fn()
    const response = runtime.run('recall-response', async () => {
      runtime.registerResource('source-owned-backend-file', closeResource)
      return loadCandidates(backend, 'synthetic only', 8, { deadlineMs: 5, onDeadline })
    })
    await entered.promise
    expect(onDeadline).not.toHaveBeenCalled()
    // This is the real loader's raw result, not searchTurns or vendor QMD disposal.
    expect(await within(response)).toEqual([])
    expect(onDeadline).toHaveBeenCalledTimes(1)
    expect(backend.search).toHaveBeenCalledTimes(1)
    expect(backend.searchLex).toHaveBeenCalledTimes(1)
    expect(settled).toBe(false)
    expect(runtime.status().pending).toEqual(['retrieval:hybrid'])
    await expect(runtime.close({ timeoutMs: 5 })).rejects.toMatchObject({
      code: 'WALLET_DRAIN_PENDING',
    })
    expect(closeResource).not.toHaveBeenCalled()
    expect(resource.fd).toBeGreaterThanOrEqual(0)
    expect(await inspectWalletRuntime(wallet)).toMatchObject({ status: 'live' })
    finish.resolve()
    if (!backendWork) throw new Error('Expected entered source-owned backend')
    await backendWork
    expect(settled).toBe(true)
    await runtime.close()
    expect(closeResource).toHaveBeenCalledTimes(1)
    expect(resource.fd).toBe(-1)
    expect(runtime.status().phase).toBe('closed')
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
  })

  it('resource close must settle with closed; concurrent callers share one LIFO close operation', async () => {
    const runtime = await own()
    const closeStarted = gate()
    const closeFinish = gate()
    const order: string[] = []
    const first = vi.fn(async (): Promise<ResourceCloseProof> => {
      order.push('first')
      return 'closed'
    })
    const second = vi.fn(async (): Promise<ResourceCloseProof> => {
      order.push('second-start')
      closeStarted.resolve()
      await closeFinish.promise
      order.push('second-finished')
      return 'closed'
    })
    await runtime.run('resource-init', async () => {
      runtime.registerResource('first', first)
      runtime.registerResource('second', second)
    })
    let settled = false
    const fullClose = runtime.close().then((result) => {
      settled = true
      return result
    })
    await closeStarted.promise
    expect(runtime.status()).toEqual({
      phase: 'draining',
      pending: [],
      resources: ['first', 'second'],
    })
    await expect(runtime.close({ timeoutMs: 5 })).rejects.toMatchObject({
      code: 'WALLET_DRAIN_PENDING',
    })
    await expect(runtime.close({ timeoutMs: 5 })).rejects.toMatchObject({
      code: 'WALLET_DRAIN_PENDING',
    })
    expect(settled).toBe(false)
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
    await expect(openWalletRuntime(wallet)).rejects.toMatchObject({ code: 'WALLET_RUNTIME_BUSY' })
    closeFinish.resolve()
    expect(await fullClose).toBeUndefined()
    expect(order).toEqual(['second-start', 'second-finished', 'first'])
    expect(runtime.status().phase).toBe('closed')
    expect(await inspectWalletRuntime(wallet)).toEqual({ status: 'unlocked' })
    await runtime.close()
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(1)
    expect(
      Object.keys(runtimeApi).filter((name) => /maintenance|quiescent|erase/i.test(name)),
    ).toEqual([])
  })

  it.each([
    ['close-unproven', 'WALLET_RESOURCE_CLOSE_UNPROVEN'],
    ['close-failed', 'WALLET_RESOURCE_CLOSE_FAILED'],
    ['close-void', 'WALLET_RESOURCE_CLOSE_UNPROVEN'],
  ])(
    '%s retains the owner on repeated close and provides no maintenance proof',
    async (mode, code) => {
      const first = child(mode)
      const token = (await first.next()).inspection?.owner?.token ?? ''
      for (let attempt = 0; attempt < 2; attempt++) {
        const reply = await first.next()
        expect(reply).toMatchObject({
          result: 'close-error',
          code,
          status: { phase: 'draining', pending: [], resources: ['synthetic-native'] },
        })
        expect(reply.proof).toBeUndefined()
      }
      expect(await inspectWalletRuntime(wallet)).toMatchObject({ status: 'live', owner: { token } })
      const contender = child('attempt')
      expect(await contender.next()).toMatchObject({ result: 'error', code: 'WALLET_RUNTIME_BUSY' })
      await contender.exited
      await expect(recoverWalletRuntime(wallet, token)).rejects.toMatchObject({
        code: 'WALLET_RUNTIME_BUSY',
      })
      await killChild(first)
      expect(await inspectWalletRuntime(wallet)).toMatchObject({ status: 'dead', owner: { token } })
      await recoverWalletRuntime(wallet, token)
      const fresh = await own()
      await fresh.close()
    },
    20_000,
  )

  it('a resource-close callback cannot mint new activity, publish, or register more resources', async () => {
    const runtime = await own()
    const forbidden = vi.fn(async () => 'unexpected')
    await runtime.run('initialize', async () => {
      runtime.registerResource('adversarial-close', async () => {
        let liveContext: WalletRuntime | undefined
        try {
          liveContext = currentWalletRuntime()
        } catch (error) {
          expect(error).toMatchObject({ code: 'WALLET_RUNTIME_CONTEXT_EXPIRED' })
        }
        expect(liveContext).toBeUndefined()
        const noAdmission = {
          code: expect.stringMatching(/^(WALLET_ADMISSION_CLOSED|WALLET_RUNTIME_CONTEXT_EXPIRED)$/),
        }
        await expect(runtime.run('close-callback-root', forbidden)).rejects.toMatchObject(
          noAdmission,
        )
        await expect(runtime.detach('close-callback-detach', forbidden)).rejects.toMatchObject(
          noAdmission,
        )
        await expect(
          withWalletActivity(wallet, 'close-callback-explicit', forbidden, runtime),
        ).rejects.toMatchObject(noAdmission)
        await expect(
          withWalletActivity(wallet, 'close-callback-standalone', forbidden),
        ).rejects.toMatchObject({
          code: expect.stringMatching(/^(WALLET_RUNTIME_BUSY|WALLET_RUNTIME_CONTEXT_EXPIRED)$/),
        })
        await expect(assertWalletRuntimeActivity(wallet)).rejects.toMatchObject({
          code: 'WALLET_RUNTIME_CONTEXT_EXPIRED',
        })
        expect(() => runtime.registerResource('late-resource', async () => 'closed')).toThrow(
          expect.objectContaining({ code: 'WALLET_RUNTIME_CONTEXT_EXPIRED' }),
        )
        return 'closed'
      })
    })
    await runtime.close()
    expect(forbidden).not.toHaveBeenCalled()
    expect(runtime.status().resources).toEqual(['adversarial-close'])
  })

  it('a delayed resource-close descendant cannot reopen a standalone runtime after owner release', async () => {
    const runtime = await own()
    const later = gate()
    let escaped!: Promise<string>
    const publish = vi.fn(async () => {
      await assertWalletRuntimeActivity(wallet)
      await writeFile(join(wallet, 'late-close-publication'), 'must not exist')
      return 'published'
    })
    await runtime.run('initialize', async () => {
      runtime.registerResource('close-with-delayed-callback', async () => {
        escaped = (async () => {
          await later.promise
          return withWalletActivity(wallet, 'escaped-close-callback', publish)
        })()
        return 'closed'
      })
    })
    await runtime.close()
    expect(await inspectWalletRuntime(wallet)).toEqual({ status: 'unlocked' })
    const outcome = escaped.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    )
    later.resolve()
    expect(await outcome).toMatchObject({ error: { code: 'WALLET_RUNTIME_CONTEXT_EXPIRED' } })
    expect(publish).not.toHaveBeenCalled()
    await expect(readFile(join(wallet, 'late-close-publication'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('detects ownership loss inside already-admitted work before publication', async () => {
    const runtime = await own()
    const path = join(wallet, WALLET_RUNTIME_LOCK_FILE)
    const original = await readFile(path, 'utf8')
    try {
      await expect(
        runtime.run('owner-lost-during-work', async () => {
          await writeFile(path, 'unknown replacement')
          await assertWalletRuntimeActivity(wallet)
          await writeFile(join(wallet, 'lost-owner-publication'), 'must not exist')
        }),
      ).rejects.toMatchObject({ code: 'WALLET_RUNTIME_OWNERSHIP_LOST' })
      await expect(readFile(join(wallet, 'lost-owner-publication'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
      expect(await readFile(path, 'utf8')).toBe('unknown replacement')
    } finally {
      await writeFile(path, original)
    }
    await runtime.close()
  })

  it('detects changed owner before work/publication/close and preserves the replacement', async () => {
    const runtime = await own()
    const path = join(wallet, WALLET_RUNTIME_LOCK_FILE)
    const original = await readFile(path, 'utf8')
    try {
      await writeFile(path, 'unknown replacement')
      const forbidden = vi.fn(async () => {})
      await expect(runtime.run('lost-owner', forbidden)).rejects.toMatchObject({
        code: 'WALLET_RUNTIME_OWNERSHIP_LOST',
      })
      await expect(runtime.close()).rejects.toMatchObject({ code: 'WALLET_RUNTIME_OWNERSHIP_LOST' })
      expect(forbidden).not.toHaveBeenCalled()
      expect(runtime.status().phase).toBe('draining')
      expect(await readFile(path, 'utf8')).toBe('unknown replacement')
    } finally {
      // Restore only our synthetic in-place corruption so the genuine owner can
      // close its handle; no forced ownership release or production test flag.
      await writeFile(path, original)
    }
    await runtime.close()
  })
})

describe('current runtime, root matching and direct standalone operations', () => {
  it('requires an activity for publication/resource registration and restores current outside', async () => {
    const runtime = await own()
    expect(currentWalletRuntime()).toBeUndefined()
    await expect(assertWalletRuntimeActivity(wallet)).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_CONTEXT_EXPIRED',
    })
    expect(() => runtime.registerResource('outside', async () => 'closed')).toThrow(
      expect.objectContaining({ code: 'WALLET_RUNTIME_CONTEXT_EXPIRED' }),
    )
    await runtime.run('outer', async () => {
      expect(currentWalletRuntime()).toBe(runtime)
      await withWalletActivity(wallet, 'nested-helper', async () => {
        expect(currentWalletRuntime()).toBe(runtime)
        await assertWalletRuntimeActivity(wallet)
      })
      expect(currentWalletRuntime()).toBe(runtime)
    })
    expect(currentWalletRuntime()).toBeUndefined()
  })

  it('a direct standalone call owns the entire operation then releases on success', async () => {
    let used!: WalletRuntime
    const result = await withWalletActivity(wallet, 'standalone', async () => {
      used = requiredCurrent()
      expect(used.mode).toBe('standalone')
      expect(await inspectWalletRuntime(wallet)).toMatchObject({ status: 'live' })
      await assertWalletRuntimeActivity(wallet)
      await writeFile(join(wallet, 'standalone-result'), 'done')
      return 42
    })
    expect(result).toBe(42)
    expect(used.status().phase).toBe('closed')
    expect(currentWalletRuntime()).toBeUndefined()
    expect(await inspectWalletRuntime(wallet)).toEqual({ status: 'unlocked' })
    expect(await readFile(join(wallet, 'standalone-result'), 'utf8')).toBe('done')
  })

  it('standalone failure preserves the work error while still closing resources and ownership', async () => {
    const failure = new Error('synthetic standalone error')
    const closeResource = vi.fn(async (): Promise<ResourceCloseProof> => 'closed')
    await expect(
      withWalletActivity(wallet, 'standalone-failure', async () => {
        requiredCurrent().registerResource('standalone-resource', closeResource)
        throw failure
      }),
    ).rejects.toBe(failure)
    expect(closeResource).toHaveBeenCalledTimes(1)
    expect(await inspectWalletRuntime(wallet)).toEqual({ status: 'unlocked' })
  })

  it('standalone cleanup retains ownership until its detached roots have settled', async () => {
    const entered = gate()
    const finish = gate()
    let settled = false
    let background!: Promise<void>
    const response = withWalletActivity(wallet, 'standalone-with-background', async () => {
      background = requiredCurrent().detach('standalone-index', async () => {
        entered.resolve()
        await finish.promise
        await assertWalletRuntimeActivity(wallet)
      })
      return 'standalone-result'
    }).then((value) => {
      settled = true
      return value
    })
    await entered.promise
    expect(settled).toBe(false)
    expect(await inspectWalletRuntime(wallet)).toMatchObject({ status: 'live' })
    await expect(openWalletRuntime(wallet)).rejects.toMatchObject({ code: 'WALLET_RUNTIME_BUSY' })
    finish.resolve()
    await background
    expect(await response).toBe('standalone-result')
    expect(await inspectWalletRuntime(wallet)).toEqual({ status: 'unlocked' })
  })

  it('explicit borrowed runtime is not closed by withWalletActivity', async () => {
    const runtime = await own()
    const token = (await inspectWalletRuntime(wallet)).owner?.token
    expect(
      await withWalletActivity(wallet, 'borrowed', async () => currentWalletRuntime(), runtime),
    ).toBe(runtime)
    expect(runtime.status().phase).toBe('open')
    expect((await inspectWalletRuntime(wallet)).owner?.token).toBe(token)
  })

  it.each([
    'inherited',
    'explicit',
  ])('%s runtime rejects a different wallet before invoking work', async (kind) => {
    const runtime = await own()
    const forbidden = vi.fn(async () => {})
    if (kind === 'explicit') {
      await expect(
        withWalletActivity(other, 'wrong-root', forbidden, runtime),
      ).rejects.toMatchObject({ code: 'WALLET_RUNTIME_CONTEXT_EXPIRED' })
    } else {
      await runtime.run('outer', async () => {
        await expect(withWalletActivity(other, 'wrong-root', forbidden)).rejects.toMatchObject({
          code: 'WALLET_RUNTIME_CONTEXT_EXPIRED',
        })
        await expect(assertWalletRuntimeActivity(other)).rejects.toMatchObject({
          code: 'WALLET_RUNTIME_CONTEXT_EXPIRED',
        })
      })
    }
    expect(forbidden).not.toHaveBeenCalled()
    expect(await inspectWalletRuntime(other)).toEqual({ status: 'unlocked' })
  })

  it('cannot cross from one live runtime frame into another runtime', async () => {
    const a = await own()
    const b = await own(other)
    const forbidden = vi.fn(async () => {})
    await a.run('wallet-a', async () => {
      await expect(b.run('wallet-b', forbidden)).rejects.toMatchObject({
        code: 'WALLET_RUNTIME_CONTEXT_EXPIRED',
      })
      await expect(b.detach('wallet-b', forbidden)).rejects.toMatchObject({
        code: 'WALLET_RUNTIME_CONTEXT_EXPIRED',
      })
      await expect(withWalletActivity(other, 'wallet-b', forbidden, b)).rejects.toMatchObject({
        code: 'WALLET_RUNTIME_CONTEXT_EXPIRED',
      })
      expect(() => b.registerResource('cross-wallet', async () => 'closed')).toThrow(
        expect.objectContaining({ code: 'WALLET_RUNTIME_CONTEXT_EXPIRED' }),
      )
      expect(currentWalletRuntime()).toBe(a)
    })
    expect(forbidden).not.toHaveBeenCalled()
  })
})
