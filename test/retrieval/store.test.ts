import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyModelResidency,
  createWalletStore,
  getStoreRuntime,
} from '../../src/retrieval/store.ts'
import { inspectWalletRuntime, openWalletRuntime } from '../../src/store/wallet-runtime.ts'

vi.mock('@tobilu/qmd', () => ({ createStore: vi.fn() }))
const qmd = await import('@tobilu/qmd')
let wallet: string
let stores: QMDStore[]
let raw: QMDStore
let llm: ReturnType<typeof dormantLlm>
let db: { open: boolean }
function dormantLlm() {
  return {
    inactivityTimeoutMs: 300_000,
    disposeModelsOnInactivity: true,
    llama: null,
    embedModel: null,
    generateModel: null,
    rerankModel: null,
    embedModelLoadPromise: null,
    generateModelLoadPromise: null,
    rerankModelLoadPromise: null,
    embedContextsCreatePromise: null,
  }
}
beforeEach(async () => {
  wallet = await mkdtemp(join(tmpdir(), 'owned-qmd-'))
  stores = []
  vi.clearAllMocks()
  llm = dormantLlm()
  db = { open: true }
  raw = {
    internal: { llm, db, getActiveDocumentPaths: () => [], getHashesNeedingEmbedding: () => 0 },
    dbPath: join(wallet, 'wallet.sqlite'),
    search: vi.fn().mockResolvedValue([]),
    searchLex: vi.fn().mockResolvedValue([]),
    listCollections: vi.fn().mockResolvedValue([{ name: 'memories' }, { name: 'turns' }]),
    update: vi.fn().mockResolvedValue({
      collections: 1,
      indexed: 0,
      updated: 0,
      unchanged: 0,
      removed: 0,
      needsEmbedding: 0,
    }),
    embed: vi.fn().mockResolvedValue({}),
    close: vi.fn().mockImplementation(async () => {
      db.open = false
    }),
  } as unknown as QMDStore
  vi.mocked(qmd.createStore).mockResolvedValue(raw)
})
afterEach(async () => {
  for (const store of stores) await store.close().catch(() => {})
  await rm(wallet, { recursive: true, force: true })
})
async function open(options: Parameters<typeof createWalletStore>[1] = {}) {
  const result = await createWalletStore(wallet, options)
  expect(result.ok).toBe(true)
  if (!result.ok) throw result.error
  stores.push(result.value)
  return result.value
}
function gate<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('owned createWalletStore', () => {
  it('acquires runtime ownership before opening QMD and releases after verified close', async () => {
    vi.mocked(qmd.createStore).mockImplementationOnce(async () => {
      expect((await inspectWalletRuntime(wallet)).status).toBe('live')
      return raw
    })
    const store = await open()
    expect(getStoreRuntime(store)?.status().phase).toBe('open')
    expect(store.dbPath).toBe(raw.dbPath)
    await store.close()
    expect(db.open).toBe(false)
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
  })
  it('creates only the three expected collection directories and QMD configuration', async () => {
    await open()
    for (const name of ['conversations', 'memories', 'turns'])
      expect((await stat(join(wallet, name))).isDirectory()).toBe(true)
    expect(qmd.createStore).toHaveBeenCalledWith({
      dbPath: join(wallet, 'wallet.sqlite'),
      config: {
        collections: {
          memories: {
            path: join(wallet, 'memories'),
            pattern: '**/*.md',
            context: { '/': 'Personal memories and facts extracted from AI conversations' },
          },
          turns: {
            path: join(wallet, 'turns'),
            pattern: '**/*.md',
            ignore: ['**/*'],
            context: {
              '/': 'Individual conversation turn pairs — one user message and one assistant response per file',
            },
          },
        },
      },
    })
  })
  it('rejects a second store before QMD construction while another runtime owns the wallet', async () => {
    await open()
    const result = await createWalletStore(wallet)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toMatchObject({ code: 'WALLET_RUNTIME_BUSY' })
    expect(qmd.createStore).toHaveBeenCalledTimes(1)
  })
  it('reuses an explicit daemon runtime but does not lend it after close', async () => {
    const runtime = await openWalletRuntime(wallet, { mode: 'daemon' })
    const store = await open({ runtime })
    expect(getStoreRuntime(store)).toBe(runtime)
    await runtime.close()
    await expect(store.searchLex('x')).rejects.toMatchObject({ code: 'WALLET_ADMISSION_CLOSED' })
  })
  it('keeps actual backend work registered until it settles', async () => {
    const wait = gate<never[]>()
    const entered = gate()
    vi.mocked(raw.searchLex).mockImplementation(() => {
      entered.resolve()
      return wait.promise
    })
    const store = await open()
    const query = store.searchLex('synthetic')
    await entered.promise
    expect(raw.searchLex).toHaveBeenCalledOnce()
    const runtime = getStoreRuntime(store)
    if (!runtime) throw new Error('Expected owned store')
    await expect(runtime.close({ timeoutMs: 1 })).rejects.toMatchObject({
      code: 'WALLET_DRAIN_PENDING',
    })
    expect(db.open).toBe(true)
    wait.resolve([])
    await expect(query).resolves.toEqual([])
    await runtime.close()
    expect(db.open).toBe(false)
    expect(runtime.status().phase).toBe('closed')
  })
  it('denies a queued query before backend entry when the owner starts draining', async () => {
    const store = await open()
    const runtime = getStoreRuntime(store)
    if (!runtime) throw new Error('Expected owned store')
    const query = store.search({ query: 'synthetic queued' })
    // Observe rejection before initiating drain; registration alone does not
    // authorize a factory that has not actually entered.
    const rejected = expect(query).rejects.toMatchObject({
      code: 'OPAQUE_PRIVACY_HELD',
      reason: 'owner-draining',
    })
    await Promise.all([rejected, runtime.close()])
    expect(raw.search).not.toHaveBeenCalled()
    expect(db.open).toBe(false)
    expect(runtime.status().phase).toBe('closed')
  })
  it('awaits actual resource close before releasing ownership', async () => {
    const wait = gate()
    vi.mocked(raw.close).mockImplementation(async () => {
      await wait.promise
      db.open = false
    })
    const store = await open()
    await expect(getStoreRuntime(store)?.close({ timeoutMs: 1 })).rejects.toMatchObject({
      code: 'WALLET_DRAIN_PENDING',
    })
    expect((await inspectWalletRuntime(wallet)).status).toBe('live')
    wait.resolve()
    await store.close()
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
  })
  it('does not pretend an upstream resolved model-dispose timeout proves native close', async () => {
    // Already-present unknown native state cannot be proved closed by QMD's
    // resolved dispose Promise, even if it clears all observable fields.
    Object.assign(llm, { llama: { dispose: vi.fn().mockResolvedValue(undefined) } })
    const store = await open()
    await expect(store.close()).rejects.toMatchObject({ code: 'WALLET_RESOURCE_CLOSE_UNPROVEN' })
    expect(db.open).toBe(false)
    expect((await inspectWalletRuntime(wallet)).status).toBe('live')
  })
  it('does not convert synchronous native helpers into Promises', async () => {
    const touch = vi.fn()
    Object.assign(llm, { hasLoadedContexts: () => false, touchActivity: touch })
    const store = await open()
    const helpers = store.internal.llm as unknown as {
      hasLoadedContexts(): boolean
      touchActivity(): void
    }
    expect(helpers.hasLoadedContexts()).toBe(false)
    expect(helpers.touchActivity()).toBeUndefined()
    expect(touch).toHaveBeenCalledOnce()
    await store.close()
  })

  it('logs only stable initialization metadata even for hostile unknown diagnostics', async () => {
    const logged = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    try {
      vi.mocked(qmd.createStore).mockRejectedValue({
        toString() {
          throw new Error('private diagnostic must not stringify')
        },
      })
      const result = await createWalletStore(wallet)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.message).toBe('STORE_INITIALIZATION_FAILED')
      const text = logged.mock.calls.map(([value]) => String(value)).join('')
      expect(text).toContain('STORE_INITIALIZATION_FAILED')
      expect(text).not.toContain('private diagnostic')
    } finally {
      logged.mockRestore()
    }
  })

  it('retains ownership on an opaque factory failure with no close handle', async () => {
    vi.mocked(qmd.createStore).mockRejectedValue(new Error('DB init failed'))
    const result = await createWalletStore(wallet)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.message).toBe('DB init failed')
    expect((await inspectWalletRuntime(wallet)).status).toBe('live')
  })
  it('returns filesystem initialization errors as Results without constructing QMD', async () => {
    await writeFile(join(wallet, 'blocked'), 'file')
    const result = await createWalletStore(join(wallet, 'blocked', 'wallet'))
    expect(result.ok).toBe(false)
    expect(qmd.createStore).not.toHaveBeenCalled()
  })
  it('preserves callable mock method properties through tracking wrappers', async () => {
    const store = await open()
    expect(vi.isMockFunction(store.update)).toBe(true)
    vi.mocked(store.update).mockResolvedValue({ needsEmbedding: 0 } as never)
    await store.update()
    expect(raw.update).toHaveBeenCalledOnce()
  })
})

describe('model residency', () => {
  it('disables idle unload when enabled', () => {
    expect(applyModelResidency(raw, true)).toBe(true)
    expect(llm.inactivityTimeoutMs).toBe(0)
    expect(llm.disposeModelsOnInactivity).toBe(false)
  })
  it('leaves vendor defaults alone when disabled', () => {
    expect(applyModelResidency(raw, false)).toBe(false)
    expect(llm.inactivityTimeoutMs).toBe(300_000)
    expect(llm.disposeModelsOnInactivity).toBe(true)
  })
  it('degrades safely when the vendor residency shape changes', () => {
    const unknown = { internal: { llm: {} } } as unknown as QMDStore
    expect(applyModelResidency(unknown, true)).toBe(false)
  })
  it('factory defaults to resident and honors opt-out', async () => {
    const first = await open()
    expect(llm.inactivityTimeoutMs).toBe(0)
    await first.close()
    llm = dormantLlm()
    db = { open: true }
    raw.internal.llm = llm as never
    raw.internal.db = db as never
    await open({ modelsResident: false })
    expect(llm.inactivityTimeoutMs).toBe(300_000)
  })
})
