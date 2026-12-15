import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  assertWalletWriteLock,
  inspectWalletWriteLock,
  queueAfterWalletWriteLock,
  recoverWalletWriteLock,
  WALLET_WRITE_LOCK_FILE,
  WALLET_WRITE_RECOVERY_FILE,
  withWalletWriteLock,
} from '../../src/store/wallet-lock.js'
import { atomicWriteContained } from '../../src/utils/atomic-file.js'

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}
let wallet: string
let other: string
const children: ChildProcess[] = []
beforeEach(async () => {
  wallet = await mkdtemp(join(tmpdir(), 'wallet-lock-'))
  other = await mkdtemp(join(tmpdir(), 'wallet-lock-other-'))
})
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  await rm(wallet, { recursive: true, force: true })
  await rm(other, { recursive: true, force: true })
})

interface ChildReply {
  result: string
  code?: string
  inspection?: Awaited<ReturnType<typeof inspectWalletWriteLock>>
}
function child(mode: string, token = '') {
  const process = spawn(
    globalThis.process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(new URL('./fixtures/wallet-lock-child.ts', import.meta.url)),
      mode,
      wallet,
      token,
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...globalThis.process.env, DHAKIRA_E2E_MODELS: '0' },
    },
  )
  children.push(process)
  const messages: ChildReply[] = []
  const waiters: Array<(reply: ChildReply) => void> = []
  let stderr = ''
  process.stderr?.on('data', (chunk) => {
    stderr += String(chunk)
  })
  process.on('message', (raw) => {
    const reply = raw as ChildReply
    const waiter = waiters.shift()
    if (waiter) waiter(reply)
    else messages.push(reply)
  })
  const exited = new Promise<void>((resolve, reject) => {
    process.once('error', reject)
    process.once('exit', (code, signal) =>
      code === 0 || signal === 'SIGKILL' ? resolve() : reject(new Error(stderr)),
    )
  })
  return {
    process,
    exited,
    next: () =>
      messages.length
        ? Promise.resolve(messages.shift()!)
        : new Promise<ChildReply>((resolve) => waiters.push(resolve)),
  }
}

describe('live wallet ownership and async context lifetime', () => {
  it('serializes sibling nested RMW callbacks rather than sharing a token concurrently', async () => {
    await writeFile(join(wallet, 'counter'), '0')
    await withWalletWriteLock(wallet, async () => {
      await Promise.all(
        Array.from({ length: 4 }, () =>
          withWalletWriteLock(wallet, async () => {
            const count = Number(await readFile(join(wallet, 'counter'), 'utf8'))
            await new Promise((resolve) => setImmediate(resolve))
            await atomicWriteContained(wallet, 'counter', String(count + 1))
          }),
        ),
      )
    })
    expect(await readFile(join(wallet, 'counter'), 'utf8')).toBe('4')
  })
  it('does not let a sibling overlap an entered unawaited grandchild', async () => {
    const entered = gate()
    const finish = gate()
    let siblingEntered = false
    const outer = withWalletWriteLock(wallet, async () => {
      const first = withWalletWriteLock(wallet, async () => {
        void withWalletWriteLock(wallet, async () => {
          entered.resolve()
          await finish.promise
          await atomicWriteContained(wallet, 'grandchild', 'done')
        })
        await entered.promise
      })
      await entered.promise
      const second = withWalletWriteLock(wallet, async () => {
        siblingEntered = true
      })
      await Promise.all([first, second])
    })
    await entered.promise
    try {
      await new Promise((resolve) => setImmediate(resolve))
      expect(siblingEntered).toBe(false)
    } finally {
      finish.resolve()
    }
    await outer
    expect(siblingEntered).toBe(true)
  })
  it('cancels after-release callbacks if ownership was lost instead of leaving phantom queued work', async () => {
    let ran = false
    let cancelled = false
    await expect(
      withWalletWriteLock(wallet, async () => {
        queueAfterWalletWriteLock(
          () => {
            ran = true
          },
          () => {
            cancelled = true
          },
        )
        await writeFile(join(wallet, WALLET_WRITE_LOCK_FILE), 'unknown owner')
      }),
    ).rejects.toMatchObject({ code: 'WALLET_WRITE_OWNERSHIP_LOST' })
    expect(cancelled).toBe(true)
    await new Promise((resolve) => setImmediate(resolve))
    expect(ran).toBe(false)
  })

  it('fails fast rather than waiting behind another operation in this process', async () => {
    const entered = gate()
    const release = gate()
    const first = withWalletWriteLock(wallet, async () => {
      entered.resolve()
      await release.promise
    })
    await entered.promise
    await expect(withWalletWriteLock(wallet, async () => {})).rejects.toMatchObject({
      code: 'WALLET_WRITE_BUSY',
    })
    release.resolve()
    await first
    expect(await inspectWalletWriteLock(wallet)).toEqual({ status: 'unlocked' })
  })
  it('nested awaited ownership and atomic publication do not deadlock', async () => {
    await withWalletWriteLock(wallet, async () => {
      await withWalletWriteLock(wallet, () => atomicWriteContained(wallet, 'nested.json', '{}'))
      await assertWalletWriteLock(wallet)
    })
    expect(await readFile(join(wallet, 'nested.json'), 'utf8')).toBe('{}')
  })
  it('rejects cross-wallet nesting instead of introducing lock-order waits', async () => {
    await expect(
      withWalletWriteLock(wallet, () => withWalletWriteLock(other, async () => {})),
    ).rejects.toMatchObject({ code: 'WALLET_WRITE_CONTEXT_EXPIRED' })
    expect(await inspectWalletWriteLock(wallet)).toEqual({ status: 'unlocked' })
  })
  it.each([
    'nested-lock',
    'atomic-file',
  ])('expired background descendant cannot reuse a token through %s', async (mode) => {
    const later = gate()
    let escaped!: Promise<unknown>
    await withWalletWriteLock(wallet, async () => {
      escaped = (async () => {
        await later.promise
        return mode === 'nested-lock'
          ? withWalletWriteLock(wallet, async () => {})
          : atomicWriteContained(wallet, 'escape.json', '{}')
      })()
    })
    later.resolve()
    await expect(escaped).rejects.toMatchObject({ code: 'WALLET_WRITE_CONTEXT_EXPIRED' })
    await expect(readFile(join(wallet, 'escape.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('drains already-entered detached nested writers before releasing ownership', async () => {
    const nestedEntered = gate()
    const outerReturned = gate()
    const finish = gate()
    let outerDone = false
    let nested!: Promise<void>
    const outer = withWalletWriteLock(wallet, async () => {
      nested = withWalletWriteLock(wallet, async () => {
        nestedEntered.resolve()
        await finish.promise
        await atomicWriteContained(wallet, 'drained.json', '{}')
      })
      await nestedEntered.promise
      outerReturned.resolve()
    }).then(() => {
      outerDone = true
    })
    await outerReturned.promise
    await new Promise((resolve) => setImmediate(resolve))
    expect(outerDone).toBe(false)
    await expect(withWalletWriteLock(wallet, async () => {})).rejects.toMatchObject({
      code: 'WALLET_WRITE_BUSY',
    })
    finish.resolve()
    await nested
    await outer
    expect(await readFile(join(wallet, 'drained.json'), 'utf8')).toBe('{}')
  })
  it('after-release work starts in a fresh context and obtains its own owner nonce', async () => {
    const finished = gate()
    let first = ''
    let second = ''
    let failure: unknown
    await withWalletWriteLock(wallet, async () => {
      first = (await inspectWalletWriteLock(wallet)).owner?.token ?? ''
      queueAfterWalletWriteLock(() => {
        void withWalletWriteLock(wallet, async () => {
          second = (await inspectWalletWriteLock(wallet)).owner?.token ?? ''
        })
          .catch((e) => {
            failure = e
          })
          .finally(finished.resolve)
      })
      expect(second).toBe('')
    })
    await finished.promise
    expect(failure).toBeUndefined()
    expect(first).not.toBe('')
    expect(second).not.toBe(first)
  })
  it('detects replacement of ownership and never removes the replacement file', async () => {
    await expect(
      withWalletWriteLock(wallet, async () => {
        await writeFile(join(wallet, WALLET_WRITE_LOCK_FILE), 'unknown replacement')
        await atomicWriteContained(wallet, 'must-not-exist', 'bad')
      }),
    ).rejects.toMatchObject({ code: 'WALLET_WRITE_OWNERSHIP_LOST' })
    expect(await readFile(join(wallet, WALLET_WRITE_LOCK_FILE), 'utf8')).toBe('unknown replacement')
    await expect(readFile(join(wallet, 'must-not-exist'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('conservative recovery contract', () => {
  it('never steals a live owner, even during explicit recovery', async () => {
    const hold = child('hold')
    const acquired = await hold.next()
    const token = acquired.inspection?.owner?.token ?? ''
    const recovery = child('recover', token)
    expect(await recovery.next()).toMatchObject({ result: 'error', code: 'WALLET_WRITE_BUSY' })
    await recovery.exited
    expect((await inspectWalletWriteLock(wallet)).owner?.token).toBe(token)
    hold.process.send('release')
    expect(await hold.next()).toMatchObject({ result: 'released' })
    await hold.exited
  })
  it.each(['corrupt', 'foreign-host'])('never steals %s ownership', async (mode) => {
    const token = 'a'.repeat(48)
    const owner = {
      version: 1,
      token,
      pid: process.pid,
      hostname: hostname() + '-unknown',
      createdAt: new Date().toISOString(),
    }
    const content = mode === 'corrupt' ? '{broken' : JSON.stringify(owner)
    await writeFile(join(wallet, WALLET_WRITE_LOCK_FILE), content)
    await expect(withWalletWriteLock(wallet, async () => {})).rejects.toMatchObject({
      code: 'WALLET_WRITE_RECOVERY_REQUIRED',
    })
    await expect(recoverWalletWriteLock(wallet, token)).rejects.toMatchObject({
      code: 'WALLET_WRITE_RECOVERY_REQUIRED',
    })
    expect(await readFile(join(wallet, WALLET_WRITE_LOCK_FILE), 'utf8')).toBe(content)
  })
  it('interrupted recovery fence blocks all writers and requires quiescent operator repair', async () => {
    await writeFile(join(wallet, WALLET_WRITE_RECOVERY_FILE), '')
    await expect(withWalletWriteLock(wallet, async () => {})).rejects.toMatchObject({
      code: 'WALLET_WRITE_RECOVERY_REQUIRED',
    })
    await expect(recoverWalletWriteLock(wallet, 'unknown')).rejects.toMatchObject({
      code: 'WALLET_WRITE_RECOVERY_REQUIRED',
    })
    expect(await readFile(join(wallet, WALLET_WRITE_RECOVERY_FILE), 'utf8')).toBe('')
  })
  it.each([
    WALLET_WRITE_LOCK_FILE,
    WALLET_WRITE_RECOVERY_FILE,
  ])('refuses a symlink at %s without changing its referent', async (name) => {
    const target = join(other, 'referent')
    await writeFile(target, 'preserve')
    await symlink(target, join(wallet, name))
    await expect(withWalletWriteLock(wallet, async () => {})).rejects.toMatchObject({
      code: 'WALLET_WRITE_RECOVERY_REQUIRED',
    })
    expect(await readFile(target, 'utf8')).toBe('preserve')
  })
})

describe('two real Node processes', () => {
  it('excludes a contender while the first owns the wallet, then permits it after release', async () => {
    const first = child('hold')
    expect(await first.next()).toMatchObject({ result: 'acquired' })
    const blocked = child('attempt')
    expect(await blocked.next()).toMatchObject({ result: 'error', code: 'WALLET_WRITE_BUSY' })
    await blocked.exited
    expect((await readFile(join(wallet, 'owned-visits'), 'utf8')).trim().split('\n')).toHaveLength(
      1,
    )
    first.process.send('release')
    expect(await first.next()).toMatchObject({ result: 'released' })
    await first.exited
    const next = child('attempt')
    expect(await next.next()).toMatchObject({ result: 'acquired' })
    expect(await next.next()).toMatchObject({ result: 'released' })
    await next.exited
    expect((await readFile(join(wallet, 'owned-visits'), 'utf8')).trim().split('\n')).toHaveLength(
      2,
    )
  }, 15000)
  it('SIGKILL leaves explicit recovery required; reviewed dead-owner recovery allows a fresh writer', async () => {
    const first = child('hold')
    const acquired = await first.next()
    const token = acquired.inspection?.owner?.token ?? ''
    first.process.kill('SIGKILL')
    await first.exited
    expect(await inspectWalletWriteLock(wallet)).toMatchObject({ status: 'dead', owner: { token } })
    const blocked = child('attempt')
    expect(await blocked.next()).toMatchObject({
      result: 'error',
      code: 'WALLET_WRITE_RECOVERY_REQUIRED',
    })
    await blocked.exited
    await expect(recoverWalletWriteLock(wallet, 'wrong-token')).rejects.toMatchObject({
      code: 'WALLET_WRITE_RECOVERY_REQUIRED',
    })
    const recoveryA = child('recover', token)
    const recoveryB = child('recover', token)
    const replies = await Promise.all([recoveryA.next(), recoveryB.next()])
    await Promise.all([recoveryA.exited, recoveryB.exited])
    expect(replies.filter((r) => r.result === 'recovered')).toHaveLength(1)
    expect(replies.filter((r) => r.result === 'error')).toHaveLength(1)
    const next = child('attempt')
    expect(await next.next()).toMatchObject({ result: 'acquired' })
    expect(await next.next()).toMatchObject({ result: 'released' })
    await next.exited
  }, 20000)
})
