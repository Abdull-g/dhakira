import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDefaults } from '../../src/config/defaults.ts'
import { ingestTrace } from '../../src/ingest.ts'
import type { RawCandidate, RetrievalBackend } from '../../src/retrieval/backend.ts'
import { loadCandidates, MAX_RUNTIME_HYBRID_JOBS } from '../../src/retrieval/loader.ts'
import {
  assertWalletRuntimeActivity,
  inspectWalletRuntime,
  openWalletRuntime,
  type WalletRuntime,
} from '../../src/store/wallet-runtime.ts'

const lexical: RawCandidate[] = [
  { score: 1, body: 'synthetic lexical result', file: 'legacy-hint', source: 'lex' },
]
const hybrid: RawCandidate[] = [
  { score: 1, body: 'synthetic hybrid result', file: 'legacy-hint', source: 'hybrid' },
]
const roots: Array<{ wallet: string; runtime: WalletRuntime }> = []
const cleanup: Array<() => void> = []
let wallet: string, runtime: WalletRuntime
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
async function root() {
  const wallet = await mkdtemp(join(tmpdir(), 'hybrid-admission-'))
  const runtime = await openWalletRuntime(wallet)
  const result = { wallet, runtime }
  roots.push(result)
  return result
}
function heldBackend() {
  const work = deferred<RawCandidate[]>(),
    entered = deferred<void>()
  cleanup.push(() => work.resolve(hybrid))
  const backend = {
    search: vi.fn(() => {
      entered.resolve()
      return work.promise
    }),
    searchLex: vi.fn().mockResolvedValue(lexical),
    getDocumentBody: vi.fn(),
    close: vi.fn(),
  } satisfies RetrievalBackend
  return { backend, work, entered }
}
const drainMicrotasks = () => new Promise<void>((resolve) => setImmediate(resolve))
beforeEach(async () => {
  ;({ wallet, runtime } = await root())
})
afterEach(async () => {
  for (const release of cleanup.splice(0)) release()
  for (const entry of roots.splice(0)) {
    await entry.runtime.close()
    await rm(entry.wallet, { recursive: true, force: true })
  }
  vi.restoreAllMocks()
})
describe('per-runtime hybrid admission', () => {
  it('does not queue a burst behind a timed-out hybrid and does not reject immutable capture', async () => {
    const { backend, work, entered } = heldBackend()
    const deadline = vi.fn(),
      saturated = vi.fn()
    const first = runtime.run('recall:first', () =>
      loadCandidates(backend, 'first', 8, { deadlineMs: 1, onDeadline: deadline }),
    )
    await entered.promise
    expect(await first).toBe(lexical)
    expect(deadline).toHaveBeenCalledOnce()
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const burstDeadline = vi.fn()
    const results = await Promise.all(
      Array.from({ length: 25 }, (_, index) =>
        runtime.run('recall:burst', () =>
          loadCandidates(backend, `bounded-query-${index}`, 8, {
            deadlineMs: 1,
            onSaturated: saturated,
            onDeadline: burstDeadline,
          }),
        ),
      ),
    )
    expect(results.every((rows) => rows === lexical)).toBe(true)
    expect(backend.search).toHaveBeenCalledTimes(MAX_RUNTIME_HYBRID_JOBS)
    expect(backend.searchLex).toHaveBeenCalledTimes(26)
    expect(saturated).toHaveBeenCalledTimes(25)
    expect(burstDeadline).not.toHaveBeenCalled()
    expect(
      stderr.mock.calls
        .map(([text]) => String(text))
        .join('')
        .match(/HYBRID_CAPACITY_SATURATED/g),
    ).toHaveLength(1)
    expect(runtime.status().pending.filter((kind) => kind === 'retrieval:hybrid')).toHaveLength(1)
    const captured = await runtime.run('capture:immutable', () =>
      ingestTrace(
        {
          store: {} as QMDStore,
          config: { ...getDefaults(), walletDir: wallet },
          capture: {
            deferIndex: true,
            authorize: () => assertWalletRuntimeActivity(wallet),
            onCommitted: () => {},
          },
        },
        {
          tool: 'codex',
          sessionId: 'synthetic-hybrid-session',
          turnId: 'capture-during-saturation',
          projectId: 'explicit:hybrid-test',
          messages: [
            {
              role: 'user',
              content:
                'We chose PostgreSQL because JSONB and partial indexes preserve the application query requirements. Keep the rationale for this database decision.',
            },
            {
              role: 'assistant',
              content: 'The database decision is PostgreSQL for JSONB support and partial indexes.',
            },
          ],
        },
      ),
    )
    expect(captured).toMatchObject({ ok: true, captured: true, durable: true, indexed: false })
    expect(runtime.status().pending.filter((kind) => kind === 'retrieval:hybrid')).toHaveLength(1)
    work.resolve(hybrid)
    await drainMicrotasks()
    backend.search.mockResolvedValueOnce(hybrid)
    expect(await runtime.run('recall:next', () => loadCandidates(backend, 'next', 8))).toBe(hybrid)
    expect(backend.search).toHaveBeenCalledTimes(2)
  })
  it.each([
    'late reject',
    'immediate reject',
  ])('releases capacity after %s without treating saturation as a timeout', async (mode) => {
    const { backend, work, entered } = heldBackend()
    const pending = runtime.run('recall', () =>
      loadCandidates(backend, 'query', 8, { deadlineMs: mode === 'late reject' ? 1 : undefined }),
    )
    await entered.promise
    if (mode === 'late reject') expect(await pending).toBe(lexical)
    work.reject(new Error('synthetic model failure'))
    expect(await pending).toBe(lexical)
    await drainMicrotasks()
    backend.search.mockResolvedValueOnce(hybrid)
    expect(await runtime.run('recall:retry', () => loadCandidates(backend, 'retry', 8))).toBe(
      hybrid,
    )
    expect(backend.search).toHaveBeenCalledTimes(2)
  })
  it('bounds each runtime independently rather than blocking other wallets', async () => {
    const { backend, entered } = heldBackend()
    const pending = runtime.run('recall:first', () =>
      loadCandidates(backend, 'one', 8, { deadlineMs: 1 }),
    )
    await entered.promise
    await pending
    const other = await root()
    const second = {
      search: vi.fn().mockResolvedValue(hybrid),
      searchLex: vi.fn(),
      getDocumentBody: vi.fn(),
      close: vi.fn(),
    }
    expect(
      await other.runtime.run('recall:other-wallet', () => loadCandidates(second, 'two', 8)),
    ).toBe(hybrid)
    expect(second.search).toHaveBeenCalledOnce()
    expect(second.searchLex).not.toHaveBeenCalled()
  })
  it('keeps actual hybrid work owned through drain after its request returned lexical results', async () => {
    const { backend, work, entered } = heldBackend()
    const request = runtime.run('recall', () =>
      loadCandidates(backend, 'one', 8, { deadlineMs: 1 }),
    )
    await entered.promise
    await request
    await expect(runtime.close({ timeoutMs: 1 })).rejects.toMatchObject({
      code: 'WALLET_DRAIN_PENDING',
    })
    expect((await inspectWalletRuntime(wallet)).status).toBe('live')
    work.resolve(hybrid)
    await runtime.close()
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
  })
  it('contains synchronous backend failure and frees the admitted slot', async () => {
    const backend = {
      search: vi
        .fn()
        .mockImplementationOnce(() => {
          throw new Error('synthetic synchronous failure')
        })
        .mockResolvedValue(hybrid),
      searchLex: vi.fn().mockResolvedValue(lexical),
      getDocumentBody: vi.fn(),
      close: vi.fn(),
    }
    expect(await runtime.run('recall:bad', () => loadCandidates(backend, 'one', 8))).toBe(lexical)
    expect(await runtime.run('recall:retry', () => loadCandidates(backend, 'two', 8))).toBe(hybrid)
    expect(backend.search).toHaveBeenCalledTimes(2)
  })
})
