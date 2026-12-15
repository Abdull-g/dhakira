import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RawCandidate, RetrievalBackend } from '../../src/retrieval/backend.ts'
import { loadCandidates } from '../../src/retrieval/loader.ts'

const diagnosticMode = vi.hoisted(() => ({ emitDebug: false }))

vi.mock('../../src/utils/logger.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/logger.ts')>()
  return {
    ...actual,
    createLogger: (...args: Parameters<typeof actual.createLogger>) => {
      const logger = actual.createLogger(...args)
      return {
        ...logger,
        debug: (message: string, data?: Record<string, unknown>) => {
          logger.debug(message, data)
          // Production currently silences debug. Exercise its metadata through
          // the REAL logger's serializer/stderr too, not a fake logger sink.
          if (diagnosticMode.emitDebug) logger.warn(message, data)
        },
      }
    },
  }
})

// Synthetic canaries only: no real wallet, model, query or source content.
const marker = 'SYNTHETIC_PRIVATE_LOADER'
const query = `${marker}_QUERY`
const privateMessage = `${query} ${marker}_MODEL_OUTPUT /${marker}_SOURCE.md`
const fetchLimit = 7
const deadlineMs = 25
const fallback: RawCandidate[] = [
  {
    score: 0.8,
    body: `${marker}_MEMORY_BODY`,
    file: `/${marker}_SOURCE.md`,
    source: 'lex',
  },
]
const immediateWarning =
  '[retrieval] warn: Hybrid search unavailable, falling back to BM25 ' +
  '{"failureCode":"HYBRID_SEARCH_FAILED"}\n'
const deadlineWarning =
  '[retrieval] warn: Hybrid search missed the daemon deadline, serving BM25 ' +
  '{"deadlineMs":25}\n'
const lateWarning =
  '[retrieval] warn: Late hybrid search failed ' + '{"failureCode":"LATE_HYBRID_SEARCH_FAILED"}\n'

const backendPayloads: Array<{ label: string; make: () => unknown }> = [
  {
    label: 'Error',
    make: () =>
      Object.assign(new Error(privateMessage), {
        name: `${marker}_NAME`,
        code: `${marker}_CODE`,
        stack: `${marker}_STACK`,
      }),
  },
  { label: 'string', make: () => privateMessage },
  {
    label: 'object',
    make: () => ({
      message: privateMessage,
      name: `${marker}_NAME`,
      code: `${marker}_CODE`,
      stack: `${marker}_STACK`,
      toString: () => privateMessage,
    }),
  },
]

function forbiddenInspection(): never {
  throw new Error('Synthetic hostile failure payload must not be inspected')
}

const hostilePayloads = [
  {
    label: 'throwing toString',
    make: () => {
      const inspect = vi.fn(forbiddenInspection)
      return { payload: { toString: inspect }, inspect }
    },
  },
  {
    label: 'throwing Error properties',
    make: () => {
      const inspect = vi.fn(forbiddenInspection)
      const payload = new Error('Synthetic failure')
      for (const key of ['message', 'name', 'code', 'stack']) {
        Object.defineProperty(payload, key, { get: inspect })
      }
      return { payload, inspect }
    },
  },
  {
    label: 'throwing object reflection',
    make: () => {
      const inspect = vi.fn(forbiddenInspection)
      const payload = new Proxy({}, { get: inspect, getPrototypeOf: inspect })
      return { payload, inspect }
    },
  },
]

function makeBackend(search: RetrievalBackend['search']) {
  return {
    search: vi.fn(search),
    searchLex: vi.fn<RetrievalBackend['searchLex']>().mockResolvedValue(fallback),
    getDocumentBody: vi.fn<RetrievalBackend['getDocumentBody']>().mockResolvedValue(null),
    close: vi.fn<RetrievalBackend['close']>().mockResolvedValue(undefined),
  } satisfies RetrievalBackend
}

function deferredHybrid() {
  let resolve: (hits: RawCandidate[]) => void = () => {}
  let reject: (reason: unknown) => void = () => {}
  const promise = new Promise<RawCandidate[]>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

let stderr = ''
const unhandled = vi.fn()

beforeEach(() => {
  diagnosticMode.emitDebug = false
  stderr = ''
  unhandled.mockClear()
  process.on('unhandledRejection', unhandled)
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    return true
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})

afterEach(() => {
  process.off('unhandledRejection', unhandled)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function expectFallback(backend: ReturnType<typeof makeBackend>, hits: RawCandidate[]): void {
  expect(hits).toBe(fallback)
  expect(backend.search).toHaveBeenCalledExactlyOnceWith({
    query,
    collection: 'turns',
    limit: fetchLimit,
  })
  expect(backend.searchLex).toHaveBeenCalledExactlyOnceWith(query, {
    collection: 'turns',
    limit: fetchLimit,
  })
}

async function loadAfterDeadline(hybrid: Promise<RawCandidate[]>) {
  const backend = makeBackend(() => hybrid)
  const onDeadline = vi.fn()
  const loading = loadCandidates(backend, query, fetchLimit, { deadlineMs, onDeadline })
  await vi.advanceTimersByTimeAsync(deadlineMs)
  const hits = await loading
  expectFallback(backend, hits)
  expect(onDeadline).toHaveBeenCalledTimes(1)
  expect(stderr).toBe(deadlineWarning)
  return { backend, hits }
}

async function rejectLate(hybrid: ReturnType<typeof deferredHybrid>, payload: unknown) {
  const settled = hybrid.promise.then(
    () => false,
    () => true,
  )
  hybrid.reject(payload)
  expect(await settled).toBe(true)
  // Let the detached callback and Node's unhandled-rejection turn complete.
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(unhandled).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
}

describe('loadCandidates metadata-only diagnostics', () => {
  it.each(backendPayloads)('does not leak an immediate $label backend payload', async ({
    make,
  }) => {
    const backend = makeBackend(() => Promise.reject(make()))
    const hits = await loadCandidates(backend, query, fetchLimit)
    expectFallback(backend, hits)
    expect(stderr.includes(marker)).toBe(false)
    expect(stderr).toBe(immediateWarning)
  })

  it.each(backendPayloads)('does not leak a late $label backend payload', async ({ make }) => {
    diagnosticMode.emitDebug = true
    const hybrid = deferredHybrid()
    const { backend, hits } = await loadAfterDeadline(hybrid.promise)
    await rejectLate(hybrid, make())
    expectFallback(backend, hits)
    expect(stderr.includes(marker)).toBe(false)
    expect(stderr).toBe(deadlineWarning + lateWarning)
  })

  it.each(hostilePayloads)('keeps fallback working without $label', async ({ make }) => {
    const { payload, inspect } = make()
    const backend = makeBackend(() => Promise.reject(payload))
    const hits = await loadCandidates(backend, query, fetchLimit)
    expectFallback(backend, hits)
    expect(inspect).not.toHaveBeenCalled()
    expect(stderr).toBe(immediateWarning)
  })

  it.each(hostilePayloads)('settles a detached rejection without $label', async ({ make }) => {
    diagnosticMode.emitDebug = true
    const { payload, inspect } = make()
    const hybrid = deferredHybrid()
    const { backend, hits } = await loadAfterDeadline(hybrid.promise)
    await rejectLate(hybrid, payload)
    expectFallback(backend, hits)
    expect(inspect).not.toHaveBeenCalled()
    expect(stderr).toBe(deadlineWarning + lateWarning)
  })

  it('keeps production debug silent while a late rejection settles', async () => {
    const hybrid = deferredHybrid()
    await loadAfterDeadline(hybrid.promise)
    await rejectLate(hybrid, new Error(privateMessage))
    expect(stderr.includes(marker)).toBe(false)
    expect(stderr).toBe(deadlineWarning)
  })

  it('retains only the late candidate count when hybrid eventually succeeds', async () => {
    diagnosticMode.emitDebug = true
    const hybrid = deferredHybrid()
    const { backend, hits } = await loadAfterDeadline(hybrid.promise)
    hybrid.resolve(fallback)
    await hybrid.promise
    await new Promise<void>((resolve) => setImmediate(resolve))
    expectFallback(backend, hits)
    expect(stderr.includes(marker)).toBe(false)
    expect(stderr).toBe(
      `${deadlineWarning}[retrieval] warn: Late hybrid result discarded {"candidates":1}\n`,
    )
    expect(unhandled).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('returns timely hybrid hits without logging their contents or invoking fallback', async () => {
    diagnosticMode.emitDebug = true
    const backend = makeBackend(async () => fallback)
    const onDeadline = vi.fn()
    const hits = await loadCandidates(backend, query, fetchLimit, { deadlineMs, onDeadline })
    expect(hits).toBe(fallback)
    expect(backend.searchLex).not.toHaveBeenCalled()
    expect(onDeadline).not.toHaveBeenCalled()
    expect(stderr).toBe('')
    expect(vi.getTimerCount()).toBe(0)
  })
})
