// QMD store initialization and management
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { createStore as qmdCreateStore } from '@tobilu/qmd'

import type { Result } from '../proxy/types.js'
import {
  assertOwnerPrivacyOpaque,
  createOwnerPrivacyOpaqueRunner,
  OpaquePrivacyHeldError,
} from '../store/owner-privacy.js'
import {
  currentWalletRuntime,
  openWalletRuntime,
  type WalletRuntime,
} from '../store/wallet-runtime.js'
import { createLogger } from '../utils/logger.js'
import { committedTurnBody } from './loader.js'

export interface WalletStoreOptions {
  /** Explicit daemon ownership; omitted callers acquire a standalone owner. */
  runtime?: WalletRuntime
  /**
   * Keep QMD's search models resident for the process lifetime (default true).
   * See WalletConfig.retrieval.modelsResident for the RAM cost and rationale.
   */
  modelsResident?: boolean
}

/**
 * The runtime shape of QMD's per-store LlamaCpp handle that model residency
 * depends on. These are plain (TypeScript-private) instance fields in QMD 2.0.1
 * — `createStore` hardcodes `inactivityTimeoutMs: 5 min` +
 * `disposeModelsOnInactivity: true` with no StoreOptions knob, so the only way to
 * keep models loaded is to flip them after construction. Guarded: if a future
 * QMD renames them, residency silently degrades to QMD's default and we log it.
 */
interface ResidencyHandle {
  inactivityTimeoutMs: number
  disposeModelsOnInactivity: boolean
}

function isResidencyHandle(value: unknown): value is ResidencyHandle {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return (
    typeof v.inactivityTimeoutMs === 'number' && typeof v.disposeModelsOnInactivity === 'boolean'
  )
}

/**
 * D2 (v0.3.1): make QMD's models resident. QMD's default disposes the
 * query-expansion / embedding / reranker models after 5 minutes idle; the first
 * recall after any pause then reloads them INSIDE the hook's 1.5 s budget, the
 * hook aborts, and the user silently gets no memory. With the timer disabled
 * (`inactivityTimeoutMs = 0` → QMD never schedules the unload) the models stay
 * warm for the daemon's lifetime at ~2 GB of RAM.
 *
 * Returns whether residency could be applied (false = QMD internals drifted).
 */
export function applyModelResidency(store: QMDStore, modelsResident: boolean): boolean {
  if (!modelsResident) return false
  const llm: unknown = (store as { internal?: { llm?: unknown } }).internal?.llm
  if (!isResidencyHandle(llm)) {
    createLogger('retrieval').warn(
      'Model residency not applied: QMD internal llm handle has an unexpected shape',
    )
    return false
  }
  llm.inactivityTimeoutMs = 0
  llm.disposeModelsOnInactivity = false
  return true
}

/**
 * Initialize the QMD store for Dhakira.
 *
 * Configures two searchable collections:
 *   - "memories" — extracted memory facts about the user
 *   - "turns"    — individual turn pair files (v2 RAG-first primary index)
 *
 * The conversations/ directory is still created as a raw audit log on disk,
 * but it is not registered as a searchable QMD collection.
 *
 * The SQLite index lives at {walletDir}/wallet.sqlite.
 * Parent directories are created automatically if they don't exist.
 */
export async function createWalletStore(
  walletDir: string,
  options: WalletStoreOptions = {},
): Promise<Result<QMDStore>> {
  const logger = createLogger('retrieval')

  let runtime: WalletRuntime | undefined
  let ownRuntime = false
  try {
    runtime = options.runtime ?? currentWalletRuntime()
    if (!runtime) {
      runtime = await openWalletRuntime(walletDir)
      ownRuntime = true
    }
    await runtime.assertWallet(walletDir)
    const owner = runtime
    return await owner.run('store:open', async () => {
      // Ensure collection directories exist before QMD tries to scan them
      await mkdir(join(walletDir, 'conversations'), { recursive: true })
      await mkdir(join(walletDir, 'memories'), { recursive: true })
      await mkdir(join(walletDir, 'turns'), { recursive: true })

      // A rejected native factory may retain an unreturned handle. No cleanup
      // capability means no proof: leave the runtime owned for explicit recovery.
      let registered = false
      owner.registerResource('qmd-initialization', async () =>
        registered ? 'closed' : 'process-exit-required',
      )
      const store = await qmdCreateStore({
        dbPath: join(walletDir, 'wallet.sqlite'),
        config: {
          collections: {
            memories: {
              path: join(walletDir, 'memories'),
              pattern: '**/*.md',
              context: {
                '/': 'Personal memories and facts extracted from AI conversations',
              },
            },
            turns: {
              path: join(walletDir, 'turns'),
              pattern: '**/*.md',
              // Raw vendor glob scans cannot authorize a multi-file capture.
              // Our owned update wrapper supplies verified turn registration.
              ignore: ['**/*'],
              context: {
                '/': 'Individual conversation turn pairs — one user message and one assistant response per file',
              },
            },
          },
        },
      })

      const modelsResident = options.modelsResident ?? true
      const resident = applyModelResidency(store, modelsResident)

      logger.info('QMD store initialized', { walletDir, modelsResident: resident })
      const owned = ownStore(store, owner)
      registered = true
      return { ok: true as const, value: owned }
    })
  } catch (err) {
    if (ownRuntime && runtime) await runtime.close().catch(() => {})
    logger.error('Failed to initialize QMD store', { failureClass: 'STORE_INITIALIZATION_FAILED' })
    return {
      ok: false,
      error: err instanceof Error ? err : new Error('STORE_INITIALIZATION_FAILED'),
    }
  }
}

const storeOwners = new WeakMap<object, WalletRuntime>()
const opaqueRunners = new WeakMap<
  WalletRuntime,
  ReturnType<typeof createOwnerPrivacyOpaqueRunner>
>()
export function getStoreRuntime(store: object): WalletRuntime | undefined {
  return storeOwners.get(store)
}

/** Also used by direct-index helpers; test-only fake stores keep their injected semantics. */
export function withStoreActivity<T>(
  store: object,
  kind: string,
  work: () => Promise<T>,
): Promise<T> {
  const runtime = getStoreRuntime(store) ?? currentWalletRuntime()
  return runtime ? runtime.run(kind, work) : work()
}

/** Fake stores retain injection semantics only outside a real wallet activity. */
export function withStoreOpaqueActivity<T>(
  store: object,
  kind: string,
  work: () => Promise<T>,
): Promise<T> {
  try {
    const owner = getStoreRuntime(store)
    if (!owner) {
      if (currentWalletRuntime()) throw new OpaquePrivacyHeldError('context')
      return work()
    }
    return ownedOpaque(owner, kind, work)
  } catch (error) {
    return Promise.reject(error)
  }
}
function ownedOpaque<T>(owner: WalletRuntime, _kind: string, work: () => Promise<T>): Promise<T> {
  const run = opaqueRunners.get(owner)
  // Captured during actual owned construction; both roots and children reserve
  // before ANY asynchronous ownership check. No task-name authority or detach.
  return run ? run(work) : Promise.reject(new OpaquePrivacyHeldError('context'))
}
function nativeNeverLoaded(llm: unknown): boolean {
  if (!llm || typeof llm !== 'object') return false
  const fields = llm as Record<string, unknown>
  return [
    'llama',
    'embedModel',
    'generateModel',
    'rerankModel',
    'embedModelLoadPromise',
    'generateModelLoadPromise',
    'rerankModelLoadPromise',
    'embedContextsCreatePromise',
  ].every((name) => Object.hasOwn(fields, name) && fields[name] === null)
}
const ASYNC_MODEL_METHODS = new Set<PropertyKey>([
  'tokenize',
  'countTokens',
  'detokenize',
  'embed',
  'embedBatch',
  'generate',
  'modelExists',
  'expandQuery',
  'rerank',
  'getDeviceInfo',
  'ensureLlama',
  'resolveModel',
  'ensureEmbedModel',
  'computeParallelism',
  'threadsPerContext',
  'ensureEmbedContexts',
  'ensureEmbedContext',
  'ensureGenerateModel',
  'ensureRerankModel',
  'ensureRerankContexts',
])
const READ_STORE_METHODS = new Set<PropertyKey>([
  'searchLex',
  'get',
  'getDocumentBody',
  'multiGet',
  'listCollections',
  'getDefaultCollectionNames',
  'getGlobalContext',
  'listContexts',
  'getStatus',
  'getIndexHealth',
])
function ownStore(store: QMDStore, runtime: WalletRuntime): QMDStore {
  opaqueRunners.set(runtime, createOwnerPrivacyOpaqueRunner(runtime))
  const internal = store.internal
  const llm = internal.llm
  const nativeInitiallyAbsent = nativeNeverLoaded(llm)
  const pendingHashes = internal.getHashesForEmbedding?.bind(internal)
  // Installed split-GGUF loading can reject before sibling native reads settle.
  // No model method here has a source-owned complete lifetime proof: even a
  // preloaded-looking target can fall back through raw `this` into that loader.
  // Hold ALL optional model entries, not just ensureEmbedModel/rerank. This is
  // deliberate lexical-only degradation, not proof of vendor quiescence.
  if (llm && typeof llm === 'object') {
    const methods = new Map<PropertyKey, { original: unknown; wrapped: unknown }>()
    internal.llm = new Proxy(llm, {
      get(target, key, receiver) {
        const value: unknown = Reflect.get(target, key, receiver)
        if (typeof value !== 'function') return value
        // Do not turn hasLoadedContexts/touchActivity/etc. into Promises.
        if (!ASYNC_MODEL_METHODS.has(key)) {
          if (
            ['hasLoadedContexts', 'touchActivity', 'dispose', 'unloadIdleResources'].includes(
              String(key),
            )
          )
            return value.bind(target)
          return () => {
            throw new OpaquePrivacyHeldError('context')
          }
        }
        const found = methods.get(key)
        if (found?.original === value) return found.wrapped
        const wrapped = new Proxy(value, {
          apply() {
            return ownedOpaque(runtime, `model:${String(key)}`, async () => {
              throw new OpaquePrivacyHeldError('unproved-lifetime')
            })
          },
        })
        methods.set(key, { original: value, wrapped })
        return wrapped
      },
    })
  }
  // These actual internal methods are callable independently of the public store.
  // searchVec in QMD 2.0.1 can reach the GLOBAL model, not internal.llm.
  for (const key of ['searchVec', 'expandQuery', 'rerank'] as const) {
    const fn = internal[key]
    if (typeof fn !== 'function') continue
    Reflect.set(
      internal,
      key,
      new Proxy(fn, {
        apply() {
          return ownedOpaque(runtime, 'qmd-internal:' + key, async () => {
            throw new OpaquePrivacyHeldError('unproved-lifetime')
          })
        },
      }),
    )
  }
  // Raw synchronous opaque mutators cannot perform asynchronous admission. Only
  // an already-entered source frame can use them; canonical turn registration
  // has its separate accepted short-effect lane and is deliberately untouched.
  for (const key of [
    'setCachedResult',
    'clearCache',
    'deleteLLMCache',
    'ensureVecTable',
    'insertEmbedding',
    'clearAllEmbeddings',
    'cleanupOrphanedVectors',
  ] as const) {
    const fn = internal[key]
    if (typeof fn !== 'function') continue
    Reflect.set(
      internal,
      key,
      new Proxy(fn, {
        apply(target, self, args) {
          assertOwnerPrivacyOpaque(runtime)
          return Reflect.apply(target, self, args)
        },
      }),
    )
  }
  const originalUpdate = store.update
  const rawClose = store.close.bind(store)
  runtime.registerResource('qmd-store', async () => {
    const noNative = nativeInitiallyAbsent && nativeNeverLoaded(llm)
    await rawClose()
    // Upstream llm.dispose races a timeout. After any native model entry we
    // cannot claim true resource disposal from its resolved Promise alone.
    const db: unknown = internal.db
    const dbClosed = !!db && typeof db === 'object' && (db as { open?: unknown }).open === false
    return noNative && dbClosed ? 'closed' : 'process-exit-required'
  })
  const methods = new Map<PropertyKey, { original: unknown; wrapped: unknown }>()
  const owned = new Proxy(store, {
    get(target, key, receiver) {
      if (key === 'close') return () => runtime.close()
      const value: unknown = Reflect.get(target, key, receiver)
      if (typeof value !== 'function') return value
      const found = methods.get(key)
      if (found?.original === value) return found.wrapped
      const wrapped = new Proxy(value, {
        apply(fn, _self, args) {
          const invoke = async (): Promise<unknown> => {
            if (key === 'update' && fn === originalUpdate)
              return updateOwnedStore(store, runtime.walletDir, args[0])
            // Public hybrid search and embedding can reach lexical-bound GLOBAL
            // models without crossing internal.llm. Deny them at the actual outer
            // entry too; owner retention/disposePromise cannot repair their drain.
            if (['search', 'searchVector', 'expandQuery'].includes(String(key)))
              throw new OpaquePrivacyHeldError('unproved-lifetime')
            if (key === 'embed') {
              // Preserve QMD's empty-batch result without invoking ANY vendor
              // embedding method or global singleton. The captured synchronous
              // DB query is the proof; force remains held even on an empty DB.
              if (
                (args[0] as Parameters<QMDStore['embed']>[0])?.force ||
                !pendingHashes ||
                pendingHashes().length > 0
              )
                throw new OpaquePrivacyHeldError('unproved-lifetime')
              return { docsProcessed: 0, chunksEmbedded: 0, errors: 0, durationMs: 0 }
            }
            const result: unknown = await Reflect.apply(fn, target, args)
            return filterOwnedStoreResult(store, runtime.walletDir, key, result)
          }
          const selected = (args[0] as Parameters<QMDStore['update']>[0])?.collections
          const lexicalUpdate =
            key === 'update' &&
            fn === originalUpdate &&
            Array.isArray(selected) &&
            selected.every((name) => name === 'turns')
          return lexicalUpdate || READ_STORE_METHODS.has(key)
            ? runtime.run(`store:${String(key)}`, invoke)
            : ownedOpaque(runtime, `store:${String(key)}`, invoke)
        },
      })
      methods.set(key, { original: value, wrapped })
      return wrapped
    },
  })
  storeOwners.set(store, runtime)
  storeOwners.set(owned, runtime)
  return owned
}

async function updateOwnedStore(
  store: QMDStore,
  walletDir: string,
  options: Parameters<QMDStore['update']>[0] = {},
): Promise<Awaited<ReturnType<QMDStore['update']>>> {
  const names =
    options?.collections ?? (await store.listCollections()).map((collection) => collection.name)
  const nonTurns = names.filter((name) => name !== 'turns')
  // Never send an empty selection to the vendor: the source-owned lexical lane
  // must not clear caches, scan non-turn collections, or restamp old backlog.
  const native = nonTurns.length
    ? await withStoreOpaqueActivity(store, 'store:update-nonturn', () =>
        store.update({ ...options, collections: nonTurns }),
      )
    : { collections: 0, indexed: 0, updated: 0, unchanged: 0, removed: 0, needsEmbedding: 0 }
  if (!names.includes('turns')) return native
  const { reconcileTurnFiles } = await import('./indexer.js')
  const turns = await reconcileTurnFiles(store, walletDir)
  return {
    ...native,
    collections: native.collections + 1,
    indexed: native.indexed + turns.indexed,
    updated: native.updated + turns.updated,
    unchanged: native.unchanged + turns.unchanged,
    removed: native.removed + turns.removed,
    needsEmbedding: store.internal.getHashesNeedingEmbedding(),
  }
}
async function filterOwnedStoreResult(
  store: QMDStore,
  walletDir: string,
  key: PropertyKey,
  result: unknown,
): Promise<unknown> {
  if (['search', 'searchLex', 'searchVector'].includes(String(key)))
    return committedStoreHits(store, walletDir, result)
  if (key === 'getDocumentBody' && typeof result === 'string')
    return (await committedTurnBody(walletDir, result)) ? result : null
  return result
}
async function committedStoreHit(
  store: QMDStore,
  walletDir: string,
  row: unknown,
): Promise<boolean> {
  if (!row || typeof row !== 'object') return false
  const candidate = row as Record<string, unknown>
  let body = typeof candidate.body === 'string' ? candidate.body : undefined
  if (body === undefined) {
    const file = candidate.filepath ?? candidate.file
    if (typeof file === 'string') body = (await store.getDocumentBody(file)) ?? undefined
  }
  return body !== undefined && committedTurnBody(walletDir, body)
}
async function committedStoreHits(
  store: QMDStore,
  walletDir: string,
  result: unknown,
): Promise<unknown> {
  if (!Array.isArray(result)) return result
  const kept: unknown[] = []
  for (const row of result) if (await committedStoreHit(store, walletDir, row)) kept.push(row)
  return kept.length === result.length ? result : kept
}
