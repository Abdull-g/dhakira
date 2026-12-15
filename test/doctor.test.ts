// `dhakira doctor` (D2, v0.3.1) — hermetic: injected fetch (no sockets), injected
// model-presence check (never touches ~/.cache), injected store (no QMD).

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { WalletConfig } from '../src/config/schema.ts'
import {
  defaultModelsPresent,
  HOOK_BUDGET_MS,
  REPRESENTATIVE_QUERY,
  runDoctor,
} from '../src/doctor.ts'
import { resetRetrievalMetrics } from '../src/retrieval/metrics.ts'

function makeConfig(overrides: Partial<WalletConfig['retrieval']> = {}): WalletConfig {
  return {
    walletDir: '/tmp/doctor-wallet',
    proxy: { port: 4100, host: '127.0.0.1' },
    dashboard: { port: 4101, host: '127.0.0.1' },
    tools: [],
    capture: { pipelineVersion: 'v2', debug: false },
    extraction: { model: 'm', apiKey: '', baseUrl: 'https://api.openai.com/v1' },
    retrieval: { modelsResident: true, ...overrides },
    injection: {
      maxTokens: 1800,
      minRelevanceScore: 0.3,
      recencyBoost: 0.3,
      maxTurns: 8,
      globalMaxTokens: 250,
      projectMaxTokens: 700,
    },
    incognito: false,
  }
}

/** A fake daemon: /api/status answers with the given metrics; /api/recall after `recallDelayMs`. */
function fakeDaemon(opts: {
  status?: Record<string, unknown> | null
  recallDelayMs?: number
  recallStatus?: number
  recallBody?: Record<string, unknown>
}): { fetchImpl: typeof fetch; calls: Array<{ url: string; init?: RequestInit }> } {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init })
    if (url.endsWith('/api/status')) {
      if (opts.status === null) throw new Error('ECONNREFUSED')
      return { ok: true, status: 200, json: async () => opts.status ?? {} } as Response
    }
    if (url.endsWith('/api/recall')) {
      await new Promise((r) => setTimeout(r, opts.recallDelayMs ?? 5))
      const status = opts.recallStatus ?? 200
      return {
        ok: status < 400,
        status,
        json: async () => opts.recallBody ?? { text: 'x', turnCount: 3, projectId: 'global' },
      } as Response
    }
    throw new Error(`unexpected url ${url}`)
  }) as typeof fetch
  return { fetchImpl, calls }
}

const turnBody = [
  '---',
  'id: turn_1',
  'sessionId: s',
  'tool: claude-code',
  `timestamp: ${new Date().toISOString()}`,
  'turnIndex: 0',
  '---',
  '',
  '## User',
  'what did we decide about the architecture',
  '',
  '## Assistant',
  'Hooks first.',
  '',
].join('\n')

function fakeStore(opts: { hybridDelayMs?: number; hybridThrows?: boolean } = {}): QMDStore {
  return {
    search: vi.fn().mockImplementation(async () => {
      if (opts.hybridThrows) throw new Error('models unavailable')
      await new Promise((r) => setTimeout(r, opts.hybridDelayMs ?? 1))
      return [{ file: '/w/turns/x.md', body: turnBody, score: 0.9 }]
    }),
    searchLex: vi
      .fn()
      .mockResolvedValue([{ filepath: '/w/turns/x.md', body: turnBody, score: 0.5 }]),
    getDocumentBody: vi.fn().mockResolvedValue(null),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as QMDStore
}

describe("runDoctor — daemon running (hook's-eye measurement)", () => {
  beforeEach(() => resetRetrievalMetrics())

  it('measures /api/recall through the daemon and passes when inside the budget', async () => {
    const daemon = fakeDaemon({
      status: { recallCount: 12, recallTimeouts: 0, lastRecallTimeoutAt: null, maxRecallMs: 300 },
      recallDelayMs: 5,
    })
    const report = await runDoctor({
      config: makeConfig(),
      fetchImpl: daemon.fetchImpl,
      modelsPresent: () => true,
    })
    expect(report.daemonRunning).toBe(true)
    expect(report.recall.path).toBe('daemon')
    expect(report.recall.turnCount).toBe(3)
    expect(report.recall.measuredMs).toBeLessThan(HOOK_BUDGET_MS)
    expect(report.verdict).toBe('pass')
    expect(report.daemonMetrics).toEqual({
      recallCount: 12,
      recallTimeouts: 0,
      lastRecallTimeoutAt: null,
      maxRecallMs: 300,
    })
    // The measurement uses a hook-shaped query and identifies itself as the CLI (CSRF guard).
    const recallCall = daemon.calls.find((c) => c.url.endsWith('/api/recall'))
    expect(JSON.parse(String(recallCall?.init?.body))).toMatchObject({
      query: REPRESENTATIVE_QUERY,
    })
    expect((recallCall?.init?.headers as Record<string, string>)['X-Dhakira-Client']).toBe('cli')
  })

  it.each([
    { text: null, turnCount: 0 },
    { text: '', turnCount: 3 },
    { text: '<context/>', turnCount: 0 },
  ])('does not pass a fast empty or inconsistent recall response: %j', async (recallBody) => {
    const daemon = fakeDaemon({ recallBody })
    const report = await runDoctor({
      config: makeConfig(),
      fetchImpl: daemon.fetchImpl,
      modelsPresent: () => true,
    })
    expect(report.verdict).toBe('warn')
    expect(report.recall.turnCount).toBe(0)
    expect(report.notes.join(' ')).toMatch(/No conversation evidence/)
  })

  it('counts a prepared owner claim even when no historical turn is included', async () => {
    const daemon = fakeDaemon({ recallBody: { text: 'Use SQLite for the corrected offline decision.', turnCount: 0, receipt: { includedClaimIds: ['mem_owner'] } } })
    const report = await runDoctor({ config: makeConfig(), fetchImpl: daemon.fetchImpl, modelsPresent: () => true, cwd: '/synthetic/project' })
    expect(report.recall.claimCount).toBe(1)
    expect(report.verdict).toBe('pass')
    const call = daemon.calls.find((item) => item.url.endsWith('/api/recall'))
    expect(JSON.parse(String(call?.init?.body)).cwd).toBe('/synthetic/project')
  })

  it('explains policy review instead of calling a policy-filtered wallet empty', async () => {
    const daemon = fakeDaemon({ recallBody: { text: null, turnCount: 0, policyStatus: 'needs-review' } })
    const report = await runDoctor({ config: makeConfig(), fetchImpl: daemon.fetchImpl, modelsPresent: () => true })
    expect(report.verdict).toBe('warn')
    expect(report.notes.join(' ')).toContain('owner policy review')
  })

  it('skips recall when the daemon says it is in incognito mode', async () => {
    const daemon = fakeDaemon({ status: { incognito: true } })
    const report = await runDoctor({
      config: makeConfig(),
      fetchImpl: daemon.fetchImpl,
      modelsPresent: () => true,
    })
    expect(report.verdict).toBe('warn')
    expect(report.recall.path).toBe('disabled')
    expect(daemon.calls.some((call) => call.url.endsWith('/api/recall'))).toBe(false)
  })

  it('does not touch the wallet or network under local incognito', async () => {
    const config = makeConfig()
    config.incognito = true
    const fetchImpl = vi.fn()
    const openStore = vi.fn()
    const report = await runDoctor({ config, fetchImpl, openStore, modelsPresent: () => false })
    expect(report.recall.path).toBe('disabled')
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(openStore).not.toHaveBeenCalled()
  })

  it('refuses a non-loopback endpoint instead of sending a diagnostic externally', async () => {
    const config = makeConfig()
    config.dashboard.host = 'external.example'
    const fetchImpl = vi.fn()
    const openStore = vi.fn()
    const report = await runDoctor({ config, fetchImpl, openStore, modelsPresent: () => false })
    expect(report.verdict).toBe('warn')
    expect(report.recall.error).toMatch(/loopback/)
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(openStore).not.toHaveBeenCalled()
  })

  it('snapshots daemon counters after the diagnostic recall', async () => {
    let measured = false
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith('/api/recall')) {
        measured = true
        return { ok: true, json: async () => ({ text: 'Evidence', turnCount: 1 }) } as Response
      }
      return { ok: true, json: async () => ({ recallCount: measured ? 2 : 1 }) } as Response
    }) as unknown as typeof fetch
    const report = await runDoctor({ config: makeConfig(), fetchImpl, modelsPresent: () => true })
    expect(report.daemonMetrics?.recallCount).toBe(2)
    expect(report.notes.join(' ')).toMatch(/not proof/)
  })

  it('WARNs and explains when the measured recall exceeds the hook budget', async () => {
    // Deterministic clock: started at 0, finished at 2000 → 2000 ms measured.
    const ticks = [0, 2000]
    const now = (): number => ticks.shift() ?? 2000
    const daemon = fakeDaemon({ status: { recallCount: 1, recallTimeouts: 0 }, recallDelayMs: 1 })
    const report = await runDoctor({
      config: makeConfig(),
      fetchImpl: daemon.fetchImpl,
      modelsPresent: () => true,
      now,
    })
    expect(report.recall.measuredMs).toBe(2000)
    expect(report.verdict).toBe('warn')
    expect(report.notes.join('\n')).toMatch(/exceeds the 1500 ms hook budget/)
  })

  it("surfaces the daemon's BM25-served counter as a note", async () => {
    const daemon = fakeDaemon({
      status: {
        recallCount: 40,
        recallTimeouts: 7,
        lastRecallTimeoutAt: '2026-09-06T06:00:00.000Z',
        maxRecallMs: 2400,
      },
    })
    const report = await runDoctor({
      config: makeConfig(),
      fetchImpl: daemon.fetchImpl,
      modelsPresent: () => true,
    })
    expect(report.notes.join('\n')).toMatch(/BM25 on 7 of 40 recalls/)
    expect(report.notes.join('\n')).toContain('2026-09-06T06:00:00.000Z')
  })

  it('reports a daemon HTTP error as path=error with a warn verdict', async () => {
    const daemon = fakeDaemon({ status: {}, recallStatus: 500 })
    const report = await runDoctor({
      config: makeConfig(),
      fetchImpl: daemon.fetchImpl,
      modelsPresent: () => true,
    })
    expect(report.recall.path).toBe('error')
    expect(report.recall.error).toBe('HTTP 500')
    expect(report.verdict).toBe('warn')
  })
})

describe('runDoctor — daemon stopped (in-process measurement)', () => {
  beforeEach(() => resetRetrievalMetrics())

  it('in-process candidate retrieval is not evidence of composed or delivered memory', async () => {
    const store = fakeStore({ hybridDelayMs: 1 })
    const report = await runDoctor({
      config: makeConfig(),
      fetchImpl: fakeDaemon({ status: null }).fetchImpl,
      modelsPresent: () => true,
      openStore: async () => ({ ok: true, value: store }),
    })
    expect(report.daemonRunning).toBe(false)
    expect(report.recall.path).toBe('retrieval-only')
    expect(report.recall.turnCount).toBe(1)
    expect(report.verdict).toBe('warn')
    expect(report.notes.join(' ')).toContain('cannot PASS')
    expect(store.close).toHaveBeenCalled()
    expect(report.notes.join('\n')).toMatch(/Daemon not running/)
  })

  it('models NOT downloaded → BM25 only, hybrid never attempted (no download), warn with guidance', async () => {
    const store = fakeStore()
    const report = await runDoctor({
      config: makeConfig(),
      fetchImpl: fakeDaemon({ status: null }).fetchImpl,
      modelsPresent: () => false,
      openStore: async () => ({ ok: true, value: store }),
    })
    expect(report.modelsPresent).toBe(false)
    expect(report.recall.path).toBe('bm25-only')
    expect(store.search).not.toHaveBeenCalled()
    expect(store.searchLex).toHaveBeenCalledTimes(1)
    expect(report.verdict).toBe('warn')
    expect(report.notes.join('\n')).toMatch(/not downloaded/)
  })

  it('hybrid misses the deadline → BM25 served, path=bm25-deadline, warn explains cold models', async () => {
    // Deadline is fixed at HYBRID_DEADLINE_MS inside searchTurns; use a hybrid FAR slower
    // than that so scheduling jitter under a loaded test runner cannot flip the race.
    const hybridDelayMs = 4000
    const store = fakeStore({ hybridDelayMs })
    const report = await runDoctor({
      config: makeConfig(),
      fetchImpl: fakeDaemon({ status: null }).fetchImpl,
      modelsPresent: () => true,
      openStore: async () => ({ ok: true, value: store }),
    })
    expect(report.recall.path).toBe('bm25-deadline')
    // BM25 answered without waiting for hybrid (the property that matters).
    expect(report.recall.measuredMs).toBeLessThan(hybridDelayMs)
    expect(report.recall.turnCount).toBe(1)
    expect(report.verdict).toBe('warn')
    expect(report.notes.join('\n')).toMatch(/missed the 900 ms daemon deadline/)
  }, 15_000)

  it('modelsResident=false is called out as a note', async () => {
    const report = await runDoctor({
      config: makeConfig({ modelsResident: false }),
      fetchImpl: fakeDaemon({ status: null }).fetchImpl,
      modelsPresent: () => true,
      openStore: async () => ({ ok: true, value: fakeStore() }),
    })
    expect(report.modelsResident).toBe(false)
    expect(report.notes.join('\n')).toMatch(/modelsResident is false/)
  })

  it('turns a thrown store-opening failure into a warning report', async () => {
    const report = await runDoctor({
      config: makeConfig(),
      fetchImpl: fakeDaemon({ status: null }).fetchImpl,
      modelsPresent: () => false,
      openStore: async () => {
        throw new Error('synthetic storage failure')
      },
    })
    expect(report.verdict).toBe('warn')
    expect(report.recall.path).toBe('error')
    expect(report.notes.join(' ')).toContain('not verified')
  })

  it('store failure → path=error, never throws', async () => {
    const report = await runDoctor({
      config: makeConfig(),
      fetchImpl: fakeDaemon({ status: null }).fetchImpl,
      modelsPresent: () => true,
      openStore: async () => ({ ok: false, error: new Error('sqlite locked') }),
    })
    expect(report.recall.path).toBe('error')
    expect(report.recall.error).toBe('sqlite locked')
    expect(report.verdict).toBe('warn')
  })
})

describe('defaultModelsPresent — QMD cache probe (no download ever)', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'qmd-models-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('false for a missing or empty cache dir', async () => {
    expect(defaultModelsPresent(join(dir, 'nope'))).toBe(false)
    expect(defaultModelsPresent(dir)).toBe(false)
  })

  it('false while any of the three models is still a partial (.ipull) download', async () => {
    await writeFile(join(dir, 'hf_ggml-org_embeddinggemma-300M-Q8_0.gguf'), '')
    await writeFile(join(dir, 'hf_ggml-org_qwen3-reranker-0.6b-q8_0.gguf'), '')
    await writeFile(join(dir, 'hf_tobil_qmd-query-expansion-1.7B-q4_k_m.gguf.ipull'), '')
    expect(defaultModelsPresent(dir)).toBe(false)
  })

  it('true once all three .gguf files are complete', async () => {
    await writeFile(join(dir, 'hf_ggml-org_embeddinggemma-300M-Q8_0.gguf'), '')
    await writeFile(join(dir, 'hf_ggml-org_qwen3-reranker-0.6b-q8_0.gguf'), '')
    await writeFile(join(dir, 'hf_tobil_qmd-query-expansion-1.7B-q4_k_m.gguf'), '')
    expect(defaultModelsPresent(dir)).toBe(true)
  })
})

it('can measure a nonempty daemon response without mistaking model-cache status for delivery', async () => {
  const daemon = fakeDaemon({ recallBody: { text: 'Source: turn_1', turnCount: 1 } })
  const report = await runDoctor({ config: makeConfig(), fetchImpl: daemon.fetchImpl, modelsPresent: () => false })
  expect(report.verdict).toBe('pass')
  expect(report.modelsPresent).toBe(false)
  expect(report.notes.join(' ')).toMatch(/not proof/)
  expect(report.notes.join(' ')).not.toContain('downloads ~2 GB')
  expect(report.notes.join(' ')).toMatch(/lexical|keyword/i)
})


it.each(['scope_unknown', 'policy_needs_review'])('does not pass a contradictory refused response: %s', async (reason) => {
  const daemon = fakeDaemon({ recallBody: { text: 'inconsistent evidence', turnCount: 1, reason } })
  const report = await runDoctor({ config: makeConfig(), fetchImpl: daemon.fetchImpl, modelsPresent: () => true })
  expect(report.verdict).toBe('warn')
})
