import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  formatPreparedContextStatus,
  registerDaemonTransports,
  startCaptureDiscoveryAfter,
} from '../../src/index.ts'
import {
  inspectWalletRuntime,
  openWalletRuntime,
  type WalletRuntime,
  withWalletActivity,
} from '../../src/store/wallet-runtime.ts'

let wallet: string, runtime: WalletRuntime
beforeEach(async () => {
  wallet = await mkdtemp(join(tmpdir(), 'runtime-compose-'))
  runtime = await openWalletRuntime(wallet)
})
afterEach(async () => {
  await runtime.close().catch(() => {})
  await rm(wallet, { recursive: true, force: true })
})
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
function controller() {
  return {
    notify: vi.fn(),
    resume: vi.fn(),
    jobCompleted: vi.fn(),
    stopScheduling: vi.fn(),
    settled: vi.fn().mockResolvedValue(undefined),
  }
}
describe('runtime composition ordering', () => {
  it('reports claim-only preparation without calling it delivery or inventing unique totals', () => {
    const status = formatPreparedContextStatus({
      sourceTurns: 0,
      ownerEntries: 1,
      elapsedMs: 20,
      first: true,
    })
    expect(status).toContain('First context prepared')
    expect(status).toContain('0 source turns; 1 owner entry')
    expect(status).toContain('Delivery and usefulness unverified')
    expect(status).not.toMatch(/injected|remembered|unique memories/)
  })
  it('keeps historical/source turns separate from owner entries and does not invent a missing count', () => {
    expect(
      formatPreparedContextStatus({ sourceTurns: 2, ownerEntries: 3, elapsedMs: 20 }),
    ).toContain('2 source turns; 3 owner entries')
    expect(formatPreparedContextStatus({ sourceTurns: 2, elapsedMs: 20 })).toContain(
      'owner entry count unavailable',
    )
  })

  it('cannot start discovery from setup-root completion before the startup sweep settles', async () => {
    const discovery = controller(),
      entered = gate(),
      finish = gate()
    const starting = startCaptureDiscoveryAfter(runtime, discovery, () =>
      runtime.run('startup:forget', async () => {
        entered.resolve()
        await finish.promise
      }),
    )
    await entered.promise
    await runtime.run('startup:another-resource', async () => {})
    expect(discovery.jobCompleted).not.toHaveBeenCalled()
    expect(discovery.resume).not.toHaveBeenCalled()
    finish.resolve()
    const unsubscribe = await starting
    expect(discovery.resume).toHaveBeenCalledOnce()
    await runtime.run('fact-owner-completed', async () => {})
    expect(discovery.jobCompleted).toHaveBeenCalledOnce()
    await runtime.run('capture:discovery', async () => {})
    expect(discovery.jobCompleted).toHaveBeenCalledOnce()
    unsubscribe()
  })
  it('does not request an idle rescan for dashboard observations or hook lookups', async () => {
    const discovery = controller()
    const unsubscribe = await startCaptureDiscoveryAfter(runtime, discovery, async () => {})
    try {
      await runtime.run('http:observe', async () => {})
      expect(discovery.jobCompleted).toHaveBeenCalledExactlyOnceWith('observation')
      await runtime.run('http:api', async () => {})
      expect(discovery.jobCompleted).toHaveBeenLastCalledWith()
    } finally {
      unsubscribe()
    }
  })

  it('does not activate discovery when required initialization throws', async () => {
    const discovery = controller()
    await expect(
      startCaptureDiscoveryAfter(runtime, discovery, async () => {
        throw new Error('synthetic startup failure')
      }),
    ).rejects.toThrow('synthetic startup failure')
    await runtime.run('later-root', async () => {})
    expect(discovery.resume).not.toHaveBeenCalled()
    expect(discovery.jobCompleted).not.toHaveBeenCalled()
  })
  it('includes transport close in the reporting deadline and retains ownership until real callback', async () => {
    let finish!: (error?: Error) => void
    const transport = {
      close: vi.fn((callback: (error?: Error) => void) => {
        finish = callback
      }),
    }
    const requestClose = await registerDaemonTransports(runtime, [transport])
    const closingTransport = requestClose()
    await expect(runtime.close({ timeoutMs: 1 })).rejects.toMatchObject({
      code: 'WALLET_DRAIN_PENDING',
    })
    expect(transport.close).toHaveBeenCalledOnce()
    expect((await inspectWalletRuntime(wallet)).status).toBe('live')
    finish()
    await closingTransport
    await runtime.close()
    expect(transport.close).toHaveBeenCalledOnce()
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
  })
  it('retains ownership when transport closure cannot be proven', async () => {
    const transport = {
      close: (callback: (error?: Error) => void) => callback(new Error('synthetic close failure')),
    }
    await registerDaemonTransports(runtime, [transport])
    await expect(runtime.close()).rejects.toMatchObject({ code: 'WALLET_RESOURCE_CLOSE_FAILED' })
    expect((await inspectWalletRuntime(wallet)).status).toBe('live')
  })
  it('does not let lifecycle observers acquire an implicit fresh operation', async () => {
    const done = gate()
    let result: unknown
    const unsubscribe = runtime.onRootSettled(() => {
      unsubscribe()
      void withWalletActivity(wallet, 'escaped-observer', async () => 'published').then(
        (value) => {
          result = value
          done.resolve()
        },
        (error: unknown) => {
          result = error
          done.resolve()
        },
      )
    })
    await runtime.run('source', async () => {})
    await done.promise
    expect(result).toMatchObject({ code: 'WALLET_RUNTIME_CONTEXT_EXPIRED' })
  })
  it('lets an explicitly minted scheduler reserve a new tracked root from a lifecycle hint', async () => {
    const run = runtime.createJobRunner('explicit-controller')
    const done = gate()
    let ran = false
    const unsubscribe = runtime.onRootSettled(() => {
      unsubscribe()
      void run(async () => {
        ran = true
      }).finally(done.resolve)
    })
    await runtime.run('source', async () => {})
    await done.promise
    expect(ran).toBe(true)
  })

  it('treats a never-listened transport as closed, not a leaked native handle', async () => {
    const transport = {
      close: (callback: (error?: Error) => void) =>
        callback(Object.assign(new Error('not started'), { code: 'ERR_SERVER_NOT_RUNNING' })),
    }
    await registerDaemonTransports(runtime, [transport])
    await runtime.close()
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
  })
})
