import { type ChildProcess, spawn } from 'node:child_process'
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  RUNTIME_LEASE_DATABASE,
  RUNTIME_LEASE_DIRECTORY,
} from '../../src/store/runtime-lease-namespace.js'
import {
  inspectWalletWriteLock,
  WALLET_RUNTIME_LOCK_FILE,
  withWalletWriteLock,
} from '../../src/store/wallet-lock.js'
import {
  inspectWalletRuntime,
  openLeasedWalletRuntime,
  openWalletRuntime,
  recoverWalletRuntime,
  type WalletRuntime,
} from '../../src/store/wallet-runtime.js'

interface Reply {
  event: string
  code?: string
  reason?: string
  errcode?: number
  token?: string
  capability?: unknown
  status?: unknown
  samePromise?: boolean
  fulfilled?: number
  closeAttempts?: number
  replayed?: boolean
  nonceChanged?: boolean
  sameFailure?: boolean
  temporaryHandlesClosed?: boolean
  counts?: { unlink: number; directorySync: number; opened: number; closed: number }
  effects?: { unlinked: boolean; directorySynced: boolean }
}
interface Child {
  process: ChildProcess
  next(): Promise<Reply>
  exited: Promise<void>
}
const children: Child[] = []
const runtimes: WalletRuntime[] = []
const finishers: Array<() => void> = []
let wallet: string
const leasePath = () => join(wallet, RUNTIME_LEASE_DIRECTORY, RUNTIME_LEASE_DATABASE)
function tokenOf(value: { token?: string }): string {
  if (!value.token || !/^[a-f0-9]{48}$/.test(value.token)) throw new Error('Expected owner nonce')
  return value.token
}
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  finishers.push(resolve)
  return { promise, resolve }
}
function actor(mode: string): Child {
  const processChild = spawn(
    process.execPath,
    [
      '--expose-gc',
      '--import',
      'tsx',
      fileURLToPath(new URL('./fixtures/runtime-lease-child.ts', import.meta.url)),
      mode,
      wallet,
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: {
        ...process.env,
        DHAKIRA_E2E_MODELS: '0',
        HOME: join(wallet, '.synthetic-home'),
        XDG_CONFIG_HOME: join(wallet, '.synthetic-config'),
        XDG_CACHE_HOME: join(wallet, '.synthetic-cache'),
      },
    },
  )
  const queue: Reply[] = []
  let waiting:
    | {
        resolve(value: Reply): void
        reject(error: Error): void
        timer: ReturnType<typeof setTimeout>
      }
    | undefined
  let ended = false
  let stderr = ''
  processChild.stderr?.on('data', (chunk) => {
    stderr += String(chunk)
  })
  processChild.on('message', (value) => {
    if (waiting) {
      clearTimeout(waiting.timer)
      waiting.resolve(value as Reply)
      waiting = undefined
    } else queue.push(value as Reply)
  })
  const exited = new Promise<void>((resolve, reject) => {
    processChild.once('error', reject)
    processChild.once('close', (code, signal) => {
      ended = true
      if (waiting) {
        clearTimeout(waiting.timer)
        waiting.reject(new Error(`Actor ended: ${stderr}`))
        waiting = undefined
      }
      if (code === 0 || signal === 'SIGKILL') resolve()
      else reject(new Error(`Actor failed: ${code}/${signal} ${stderr}`))
    })
  })
  void exited.catch(() => {})
  const child = {
    process: processChild,
    exited,
    next: () => {
      const value = queue.shift()
      if (value) return Promise.resolve(value)
      if (ended) return Promise.reject(new Error(`Actor already ended: ${stderr}`))
      if (waiting) return Promise.reject(new Error('Only one outstanding next per actor'))
      return new Promise<Reply>((resolve, reject) => {
        waiting = {
          resolve,
          reject,
          timer: setTimeout(() => {
            waiting = undefined
            reject(new Error(`Actor timed out: ${stderr}`))
          }, 10000),
        }
      })
    },
  }
  children.push(child)
  return child
}
async function terminate(child: Child) {
  if (child.process.exitCode === null && child.process.signalCode === null)
    child.process.kill('SIGKILL')
  await child.exited
}
async function own() {
  const runtime = await openLeasedWalletRuntime(wallet)
  runtimes.push(runtime)
  return runtime
}
async function probe(held: boolean) {
  const child = actor('sqlite-probe')
  expect(await child.next()).toMatchObject(
    held ? { event: 'sqlite-refused', errcode: 5 } : { event: 'sqlite-acquired' },
  )
  await child.exited
}
beforeEach(async () => {
  wallet = await realpath(await mkdtemp(join(tmpdir(), 'held-runtime-lease-')))
})
afterEach(async () => {
  for (const finish of finishers.splice(0)) finish()
  await Promise.all(children.splice(0).map(terminate))
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close({ timeoutMs: 2000 })))
  // Whole synthetic fixture disposal only after every actor exited / close proved.
  // Production NEVER unlinks/renames the anchor on release or during maintenance.
  await rm(wallet, { recursive: true, force: true })
})

describe('private process-held SQLite runtime owner', () => {
  it('holds a private stable anchor across normal generations, distinct from fact ownership', async () => {
    const runtime = await own()
    expect(runtime.ownershipCapability()).toEqual({
      mode: 'sqlite-writer-and-file-nonce',
      maintenance: false,
    })
    expect(await inspectWalletWriteLock(wallet)).toEqual({ status: 'unlocked' })
    const before = await lstat(leasePath())
    expect(before.mode & 0o777).toBe(0o600)
    expect((await lstat(join(wallet, RUNTIME_LEASE_DIRECTORY))).mode & 0o777).toBe(0o700)
    await runtime.run('fact', () => withWalletWriteLock(wallet, async () => {}))
    await probe(true)
    await runtime.close()
    expect(await readdir(join(wallet, RUNTIME_LEASE_DIRECTORY))).toEqual([RUNTIME_LEASE_DATABASE])
    await probe(false)
    const next = await own()
    const after = await lstat(leasePath())
    expect([after.dev, after.ino]).toEqual([before.dev, before.ino])
    await next.close()
  }, 20000)

  it('blocks real runtime contenders before content admission and then admits a successor', async () => {
    const owner = actor('hold')
    const old = await owner.next()
    expect(old.event).toBe('owned')
    const contenders = [actor('attempt'), actor('attempt'), actor('attempt')]
    for (const child of contenders)
      expect(await child.next()).toMatchObject({ event: 'refused', code: 'WALLET_RUNTIME_BUSY' })
    await Promise.all(contenders.map((child) => child.exited))
    await probe(true)
    owner.process.send('release')
    expect(await owner.next()).toMatchObject({ event: 'released' })
    await owner.exited
    const next = actor('attempt')
    const fresh = await next.next()
    expect(fresh.event).toBe('owned')
    expect(fresh.token).not.toBe(old.token)
    expect(await next.next()).toMatchObject({ event: 'released' })
    await next.exited
  }, 30000)

  it('same-process connections use the same SQLite VFS; closing a loser does not cancel the owner lock', async () => {
    const runtime = await own()
    const database = new DatabaseSync(leasePath(), { timeout: 0, allowExtension: false })
    try {
      expect(() => database.exec('BEGIN EXCLUSIVE')).toThrow(
        expect.objectContaining({ errcode: 5 }),
      )
    } finally {
      database.close()
    }
    // isTransaction alone would NOT prove this. An independent process must fail.
    await probe(true)
    await runtime.assertOwned()
    await expect(openLeasedWalletRuntime(join(wallet, '.'))).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_BUSY',
    })
  }, 15000)

  it('a worker-isolate same-library losing close also preserves independent-process contention', async () => {
    await own()
    const worker = new Worker(
      "const {parentPort,workerData}=require('node:worker_threads'); const {DatabaseSync}=require('node:sqlite'); const db=new DatabaseSync(workerData,{timeout:0}); let code; try {db.exec('BEGIN EXCLUSIVE')} catch(e) {code=e.errcode} finally {db.close()} parentPort.postMessage(code)",
      { eval: true, workerData: leasePath() },
    )
    const exit = new Promise<number>((resolve, reject) => {
      worker.once('exit', resolve)
      worker.once('error', reject)
    })
    try {
      expect(
        await new Promise((resolve, reject) => {
          worker.once('message', resolve)
          worker.once('error', reject)
        }),
      ).toBe(5)
      expect(await exit).toBe(0)
    } finally {
      await worker.terminate()
    }
    await probe(true)
  }, 15000)

  it('actual SQLite BUSY is nonblocking and never falls back to a file-only owner', async () => {
    await (await own()).close()
    const raw = actor('sqlite-hold')
    expect(await raw.next()).toMatchObject({ event: 'sqlite-acquired' })
    const start = performance.now()
    await expect(openLeasedWalletRuntime(wallet)).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_BUSY',
      reason: 'sqlite-writer-lease-busy',
    })
    expect(performance.now() - start).toBeLessThan(1000)
    await probe(true)
    raw.process.send('release')
    await raw.exited
    await (await own()).close()
  }, 15000)

  it('only a synthetic owned-child crash releases SQLite, and does not recover its nonce', async () => {
    const owner = actor('hold')
    const old = await owner.next()
    await probe(true)
    await terminate(owner)
    await probe(false) // kernel release, NOT a runtime admission/recovery certificate
    await expect(openLeasedWalletRuntime(wallet)).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_RECOVERY_REQUIRED',
    })
    await expect(recoverWalletRuntime(wallet, 'f'.repeat(48))).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_RECOVERY_REQUIRED',
    })
    await recoverWalletRuntime(wallet, tokenOf(old))
    const successor = await own()
    await expect(recoverWalletRuntime(wallet, tokenOf(old))).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_RECOVERY_REQUIRED',
    })
    await successor.assertOwned()
  }, 25000)

  it.each([
    'uncertain',
    'throwing',
    'factory',
  ])('retains the strong lease after %s and a dropped runtime reference', async (mode) => {
    const owner = actor(mode)
    const old = await owner.next()
    expect(old.event).toBe('owned')
    expect(await owner.next()).toMatchObject({
      event: 'retained',
      code: mode === 'throwing' ? 'WALLET_RESOURCE_CLOSE_FAILED' : 'WALLET_RESOURCE_CLOSE_UNPROVEN',
    })
    expect(await owner.next()).toMatchObject({ event: 'reference-dropped' })
    await probe(true)
    const contender = actor('attempt')
    expect(await contender.next()).toMatchObject({ event: 'refused', code: 'WALLET_RUNTIME_BUSY' })
    await contender.exited
    await terminate(owner)
    await probe(false)
    await recoverWalletRuntime(wallet, tokenOf(old))
  }, 30000)

  it('legacy live/dead/PID-reused breadcrumbs are never overridden by a free SQLite lease', async () => {
    await (await own()).close()
    const legacy = actor('legacy')
    const old = await legacy.next()
    expect(old.event).toBe('owned')
    await probe(false) // old runtime does not participate in SQLite
    await expect(openLeasedWalletRuntime(wallet)).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_BUSY',
    })
    await terminate(legacy)
    await expect(openLeasedWalletRuntime(wallet)).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_RECOVERY_REQUIRED',
    })
    await recoverWalletRuntime(wallet, tokenOf(old))
    const token = 'a'.repeat(48)
    // PID points at this unrelated, still-live test runner. Recovery must neither
    // signal it nor reinterpret the stale file as an enrolled SQLite generation.
    await writeFile(
      join(wallet, WALLET_RUNTIME_LOCK_FILE),
      JSON.stringify({
        version: 1,
        token,
        hostname: hostname(),
        pid: process.pid,
        createdAt: '2000-01-01T00:00:00.000Z',
      }),
      { mode: 0o600 },
    )
    await probe(false)
    await expect(openLeasedWalletRuntime(wallet)).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_BUSY',
    })
    await expect(recoverWalletRuntime(wallet, token)).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_BUSY',
    })
    expect((await inspectWalletRuntime(wallet)).owner?.token).toBe(token)
  }, 20000)

  it('runtime root cutoff and actual descendant/closer settlement retain SQLite through reporting deadlines', async () => {
    const runtime = await own()
    const workDone = gate()
    const workStarted = gate()
    const closeDone = gate()
    const closeStarted = gate()
    const admitted = runtime.run('capture', async () => {
      runtime.registerResource('closer', async () => {
        closeStarted.resolve()
        await closeDone.promise
        return 'closed'
      })
      workStarted.resolve()
      await workDone.promise
      await runtime.run('admitted-descendant', () =>
        writeFile(join(wallet, 'final-content'), 'complete'),
      )
    })
    const closing = runtime.close({ timeoutMs: 10 })
    await expect(runtime.run('late-root', async () => {})).rejects.toMatchObject({
      code: 'WALLET_ADMISSION_CLOSED',
    })
    await expect(closing).rejects.toMatchObject({ code: 'WALLET_DRAIN_PENDING' })
    await workStarted.promise
    await probe(true)
    workDone.resolve()
    await admitted
    await closeStarted.promise
    await probe(true)
    closeDone.resolve()
    await runtime.close()
    expect(await readFile(join(wallet, 'final-content'), 'utf8')).toBe('complete')
    await probe(false)
    await expect(runtime.run('post-release-content', async () => {})).rejects.toMatchObject({
      code: 'WALLET_ADMISSION_CLOSED',
    })
  }, 20000)

  it('metadata-only safety detection closes admission and retains the lease until valid drain', async () => {
    const runtime = await own()
    const directory = join(wallet, RUNTIME_LEASE_DIRECTORY)
    await chmod(directory, 0o755)
    await expect(runtime.run('unsafe-root', async () => {})).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_OWNERSHIP_LOST',
    })
    expect(runtime.status().phase).toBe('draining')
    await probe(true)
    await chmod(directory, 0o700)
    await expect(runtime.run('no-reopen', async () => {})).rejects.toMatchObject({
      code: 'WALLET_ADMISSION_CLOSED',
    })
    await runtime.close()
  }, 15000)

  it('the existing single owner-executed shutdown seam drains while retaining the lease', async () => {
    const runtime = await own()
    const done = gate()
    const admitted = runtime.run('pre-stop', () => done.promise)
    let calls = 0
    const stop = runtime.createShutdownRequest(async () => {
      calls++
      await runtime.close()
    })
    const first = stop()
    const replay = stop()
    expect(replay).toBe(first)
    await expect(runtime.run('after-stop', async () => {})).rejects.toMatchObject({
      code: 'WALLET_ADMISSION_CLOSED',
    })
    await probe(true)
    done.resolve()
    await admitted
    await Promise.all([first, replay])
    expect(calls).toBe(1)
    expect(runtime.status().phase).toBe('closed')
    await probe(false)
  }, 15000)

  it('real built-in import rejection stays conservative without flags or lease creation', async () => {
    const owner = actor('sqlite-module-unavailable')
    expect(await owner.next()).toMatchObject({
      event: 'owned',
      capability: { mode: 'file-nonce-only', maintenance: false, reason: 'sqlite-unavailable' },
    })
    expect(await readdir(wallet)).not.toContain(RUNTIME_LEASE_DIRECTORY)
    await expect(openLeasedWalletRuntime(wallet)).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_BUSY',
    })
    owner.process.send('release')
    expect(await owner.next()).toMatchObject({ event: 'released' })
    await owner.exited
  }, 15000)

  it('bootstrap contenders cannot both return an admitted runtime', async () => {
    const attempts = await Promise.allSettled([
      openLeasedWalletRuntime(wallet),
      openLeasedWalletRuntime(wallet),
      openLeasedWalletRuntime(wallet),
    ])
    const winners = attempts.filter(
      (result): result is PromiseFulfilledResult<WalletRuntime> => result.status === 'fulfilled',
    )
    for (const result of winners) runtimes.push(result.value)
    expect(winners).toHaveLength(1)
    expect(attempts.filter((result) => result.status === 'rejected')).toHaveLength(2)
    await probe(true)
  }, 15000)

  it('unexpected transaction loss during acquisition is an error, never conservative success', async () => {
    await (await own()).close()
    const failed = actor('sqlite-transaction-missing')
    expect(await failed.next()).toMatchObject({
      event: 'refused',
      code: 'WALLET_RUNTIME_RECOVERY_REQUIRED',
      reason: 'lease-transaction-not-held',
    })
    await failed.exited
    await probe(false)
    await (await own()).close()
  }, 15000)

  it('an acquired lease survives startup validation plus close uncertainty until only its owned child exits', async () => {
    await (await own()).close()
    const failed = actor('sqlite-startup-close-throw')
    expect(await failed.next()).toMatchObject({
      event: 'refused',
      code: 'WALLET_RUNTIME_RECOVERY_REQUIRED',
      reason: 'lease-startup-cleanup-unconfirmed',
    })
    const token = (await inspectWalletRuntime(wallet)).owner?.token
    expect(token).toBeTypeOf('string')
    await probe(true)
    await expect(openLeasedWalletRuntime(wallet)).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_BUSY',
    })
    await terminate(failed)
    await probe(false)
    await recoverWalletRuntime(wallet, tokenOf({ token }))
  }, 20000)

  it.each([
    'sqlite-close-throw',
    'sqlite-close-after-throw',
    'sqlite-close-noop',
  ])('terminal release retains the nonce guard after %s', async (mode) => {
    const failed = actor(mode)
    const initial = await failed.next()
    expect(initial.event).toBe('owned')
    const token = tokenOf(initial)
    const anchor = await lstat(leasePath())
    expect(await failed.next()).toMatchObject({
      event: 'retained',
      code: 'WALLET_RUNTIME_RECOVERY_REQUIRED',
      reason: 'lease-close-unconfirmed',
    })
    expect(await failed.next()).toMatchObject({ event: 'close-repeat', closeAttempts: 1 })
    expect(await failed.next()).toMatchObject({ event: 'reference-dropped' })
    expect(await inspectWalletRuntime(wallet)).toMatchObject({ status: 'live', owner: { token } })
    // A throwing close may already have closed SQLite: never infer held from the error.
    await probe(mode !== 'sqlite-close-after-throw')
    for (const contenderMode of ['legacy', 'attempt']) {
      // legacy here means today's nonce-only API, NOT pre-protocol/raw binaries.
      const contender = actor(contenderMode)
      expect(await contender.next()).toMatchObject({
        event: 'refused',
        code: 'WALLET_RUNTIME_BUSY',
      })
      await contender.exited
    }
    await expect(recoverWalletRuntime(wallet, token)).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_BUSY',
    })
    await terminate(failed)
    await probe(false)
    await recoverWalletRuntime(wallet, token)
    await (await own()).close()
    const after = await lstat(leasePath())
    expect([after.dev, after.ino]).toEqual([anchor.dev, anchor.ino])
  }, 25000)

  it('terminal release joins concurrent calls and cannot disturb a new generation', async () => {
    const child = actor('sqlite-release-repeat')
    expect(await child.next()).toMatchObject({ event: 'owned' })
    expect(await child.next()).toMatchObject({
      event: 'release-check',
      samePromise: true,
      fulfilled: 2,
      closeAttempts: 1,
    })
    expect(await child.next()).toMatchObject({
      event: 'fresh-generation-held',
      replayed: true,
      nonceChanged: true,
    })
    await probe(true)
    child.process.send('release')
    expect(await child.next()).toMatchObject({ event: 'released', closeAttempts: 2 })
    await child.exited
    await probe(false)
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
  }, 20000)

  it.each([
    { mode: 'sqlite-release-unlink-before', nonceRetained: true, code: 'EACCES', synced: false },
    { mode: 'sqlite-release-unlink-after', nonceRetained: false, code: 'EIO', synced: false },
    { mode: 'sqlite-release-sync-before', nonceRetained: false, code: 'EIO', synced: false },
    { mode: 'sqlite-release-sync-after', nonceRetained: false, code: 'EIO', synced: true },
  ])('partial terminal release preserves actual effects and successors: $mode', async ({
    mode,
    nonceRetained,
    code,
    synced,
  }) => {
    const failed = actor(mode)
    const initial = await failed.next()
    expect(initial.event).toBe('owned')
    const token = tokenOf(initial)
    const anchor = await lstat(leasePath())
    await probe(true)
    failed.process.send('release')
    const release = await failed.next()
    expect(release).toMatchObject({
      event: 'release-result',
      samePromise: true,
      sameFailure: true,
      fulfilled: 0,
      closeAttempts: 1,
      code,
      temporaryHandlesClosed: true,
      effects: { unlinked: !nonceRetained, directorySynced: synced },
    })
    expect(release.counts).toMatchObject({
      unlink: 1,
      directorySync: mode.startsWith('sqlite-release-sync-') ? 1 : 0,
      opened: expect.any(Number),
      closed: expect.any(Number),
    })
    expect(release.counts?.opened).toBeGreaterThanOrEqual(2)
    expect(release.counts?.opened).toBe(release.counts?.closed)
    // SQLite is already closed in ALL file-stage failures, even when the nonce remains.
    await probe(false)
    expect((await inspectWalletRuntime(wallet)).owner?.token).toBe(
      nonceRetained ? token : undefined,
    )
    failed.process.send('repeat')
    const replay = await failed.next()
    expect(replay).toEqual({ ...release, event: 'release-replay' })
    for (const contenderMode of ['legacy', 'hold']) {
      // Current nonce-only and leased APIs, not arbitrary pre-protocol binaries.
      const contender = actor(contenderMode)
      const result = await contender.next()
      if (nonceRetained) {
        expect(result.event).toBe('refused')
        await contender.exited
      } else {
        expect(result.event).toBe('owned')
        const nextToken = tokenOf(result)
        expect(nextToken).not.toBe(token)
        failed.process.send('repeat')
        expect(await failed.next()).toEqual({ ...release, event: 'release-replay' })
        expect((await inspectWalletRuntime(wallet)).owner?.token).toBe(nextToken)
        await probe(contenderMode !== 'legacy')
        contender.process.send('release')
        expect(await contender.next()).toMatchObject({ event: 'released' })
        await contender.exited
      }
    }
    // Retained claims are recovered only AFTER actual exit of our owned process.
    await terminate(failed)
    if (nonceRetained) await recoverWalletRuntime(wallet, token)
    await (await own()).close()
    const after = await lstat(leasePath())
    expect([after.dev, after.ino]).toEqual([anchor.dev, anchor.ino])
  }, 40000)

  it.skipIf(!process.getuid || process.getuid() === 0 || process.platform === 'win32')(
    'partial terminal release retains the nonce after actual OS unlink denial',
    async () => {
      const failed = actor('sqlite-release-real-unlink')
      try {
        const initial = await failed.next()
        expect(initial.event).toBe('owned')
        const token = tokenOf(initial)
        failed.process.send('release')
        const release = await failed.next()
        expect(release).toMatchObject({
          event: 'release-result',
          samePromise: true,
          sameFailure: true,
          fulfilled: 0,
          closeAttempts: 1,
          code: 'EACCES',
          temporaryHandlesClosed: true,
          effects: { unlinked: false, directorySynced: false },
          counts: { unlink: 1, directorySync: 0 },
        })
        expect((await inspectWalletRuntime(wallet)).owner?.token).toBe(token)
        await probe(false)
        failed.process.send('repeat')
        expect(await failed.next()).toEqual({ ...release, event: 'release-replay' })
        for (const contenderMode of ['legacy', 'attempt']) {
          const contender = actor(contenderMode)
          expect((await contender.next()).event).toBe('refused')
          await contender.exited
        }
        await terminate(failed)
        await chmod(wallet, 0o700)
        await recoverWalletRuntime(wallet, token)
        await (await own()).close()
      } finally {
        // Permission restoration cannot race an actor still holding actual resources.
        await terminate(failed)
        await chmod(wallet, 0o700)
      }
    },
    30000,
  )

  it('the existing default API remains explicitly conservative without silently migrating a wallet', async () => {
    const runtime = await openWalletRuntime(wallet)
    try {
      expect(runtime.ownershipCapability()).toEqual({
        mode: 'file-nonce-only',
        maintenance: false,
        reason: 'lease-adoption-pending',
      })
      expect(await readdir(wallet)).toEqual([WALLET_RUNTIME_LOCK_FILE])
    } finally {
      await runtime.close()
    }
  })
})

describe('unsafe or interrupted namespace is never reinitialized', () => {
  it.each([
    'missing',
    'empty',
    'corrupt',
    'journal',
    'wal',
    'symlink',
    'hardlink',
    'permissions',
  ])('fails closed for %s', async (kind) => {
    const directory = join(wallet, RUNTIME_LEASE_DIRECTORY)
    await mkdir(directory, { mode: 0o700 })
    const path = leasePath()
    if (kind !== 'missing') {
      if (kind === 'symlink' || kind === 'hardlink') {
        const target = join(wallet, 'synthetic-not-a-lease')
        await writeFile(target, Buffer.alloc(4096), { mode: 0o600 })
        if (kind === 'symlink') await symlink(target, path)
        else await link(target, path)
      } else await writeFile(path, kind === 'empty' ? '' : Buffer.alloc(4096, 65), { mode: 0o600 })
    }
    if (kind === 'journal' || kind === 'wal')
      await writeFile(`${path}-${kind}`, 'synthetic-interrupted', { mode: 0o600 })
    if (kind === 'permissions') await chmod(path, 0o644)
    const before = await readdir(directory)
    await expect(openLeasedWalletRuntime(wallet)).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_RECOVERY_REQUIRED',
    })
    expect(await readdir(directory)).toEqual(before)
  })

  it('rejects a valid but alien SQLite format without mutating it into a lease', async () => {
    const directory = join(wallet, RUNTIME_LEASE_DIRECTORY)
    await mkdir(directory, { mode: 0o700 })
    const database = new DatabaseSync(leasePath())
    database.exec("CREATE TABLE alien (value TEXT); INSERT INTO alien VALUES ('preserve')")
    database.close()
    await chmod(leasePath(), 0o600)
    const before = await lstat(leasePath())
    await expect(openLeasedWalletRuntime(wallet)).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_RECOVERY_REQUIRED',
    })
    const check = new DatabaseSync(leasePath())
    try {
      expect(check.prepare('SELECT value FROM alien').get()).toMatchObject({ value: 'preserve' })
    } finally {
      check.close()
    }
    expect((await lstat(leasePath())).ino).toBe(before.ino)
  })
})
