import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WalletConfig } from '../../src/config/schema.ts'

const recordTurnMock = vi.fn()
const searchTurnsMock = vi.fn()
const runExtractionMock = vi.fn()

vi.mock('../../src/capture/record.js', () => ({
  recordTurn: recordTurnMock,
}))

vi.mock('../../src/retrieval/search.js', () => ({
  searchTurns: searchTurnsMock,
}))

vi.mock('../../src/extraction/runner.js', () => ({
  runExtraction: runExtractionMock,
}))

const { createApiHandler } = await import('../../src/dashboard/api.ts')
const { recordRecall, resetRetrievalMetrics } = await import('../../src/retrieval/metrics.ts')

let recordOwner: import('../../src/store/wallet-runtime.js').WalletRuntime | undefined
let walletDir: string
let server: Server
let baseUrl: string
const store = {} as QMDStore

function makeConfig(): WalletConfig {
  return {
    walletDir,
    proxy: { port: 4100, host: '127.0.0.1' },
    dashboard: { port: 4101, host: '127.0.0.1' },
    tools: [],
    capture: { pipelineVersion: 'v2', debug: false },
    extraction: {
      local: true,
      model: 'gpt-4o-mini',
      apiKey: '',
      baseUrl: 'https://api.openai.com/v1',
    },
    retrieval: { modelsResident: true },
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

async function startApi(config = makeConfig()): Promise<void> {
  const handler = createApiHandler({ config, store, ...(recordOwner ? { runtime: recordOwner } : {}) })
  server = createServer((req, res) => {
    handler(req, res).catch((err: unknown) => {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: String(err) }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (typeof address !== 'object' || address === null) throw new Error('server did not listen')
  baseUrl = `http://127.0.0.1:${address.port}`
}

async function bindRecordOwner(): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  const { openWalletRuntime } = await import('../../src/store/wallet-runtime.js')
  const { bindOwnerPrivacyMirror } = await import('../../src/store/owner-privacy-mirror.js')
  recordOwner = await openWalletRuntime(walletDir)
  const config = makeConfig()
  await recordOwner.run('record-fixture', () => bindOwnerPrivacyMirror(config, recordOwner!))
  await startApi(config)
}

async function request(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = { 'X-Dhakira-Client': 'dashboard' },
) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return {
    status: response.status,
    body: await response.json(),
  }
}

describe('dashboard API', () => {
  beforeEach(async () => {
    walletDir = await mkdtemp(join(tmpdir(), 'memory-wallet-dashboard-api-'))
    recordOwner = undefined
    recordTurnMock.mockImplementation(async (_wallet, _content, opts) => ({
      ok: true,
      value: {
        id: 'turn_' + opts.eventId.slice(6),
        eventId: opts.eventId,
        durable: true, captureState: 'committed', captureLedger: 1, indexed: false, duplicate: false,
        followUp: { index: 'pending', extraction: 'not-required' },
        userContent: 'I prefer TypeScript',
        assistantContent: '',
        timestamp: '2026-05-10T00:00:00.000Z',
        tool: 'user-recorded',
        sessionId: 'user-records',
        turnIndex: 0,
        contextFingerprint: 'default',
        projectId: 'global',
        userRecorded: true,
      },
    }))
    searchTurnsMock.mockResolvedValue({ ok: true, value: [] })
    runExtractionMock.mockResolvedValue({
      ok: true,
      value: {
        conversationsProcessed: 1,
        factsExtracted: 2,
        memoriesCreated: 1,
        memoriesUpdated: 0,
        memoriesInvalidated: 0,
        memoriesNoop: 0,
      },
    })
    await startApi()
  })

  afterEach(async () => {
    vi.clearAllMocks()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await recordOwner?.close()
    if (recordOwner) expect(recordOwner.status().phase).toBe('closed')
    await rm(walletDir, { recursive: true, force: true })
  })

  it('rejects a rebinding Host on GET before exposing wallet data', async () => {
    const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(
        baseUrl + '/api/status',
        {
          headers: {
            Host: 'attacker.example:' + new URL(baseUrl).port,
            Origin: 'http://attacker.example:' + new URL(baseUrl).port,
          },
        },
        (res) => {
          let body = ''
          res.setEncoding('utf8')
          res.on('data', (chunk: string) => {
            body += chunk
          })
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
        },
      )
      req.on('error', reject)
      req.end()
    })
    expect(response.status).toBe(403)
    expect(response.body).not.toContain(walletDir)
  })

  it('rejects cross-origin reads rather than only guarding POST', async () => {
    const response = await request('GET', '/api/profile', undefined, {
      Origin: 'https://attacker.example',
    })
    expect(response.status).toBe(403)
  })

  it('returns 413 on an oversized body without calling the record engine', async () => {
    const response = await request('POST', '/api/record', { content: 'x'.repeat(1024 * 1024) })
    expect(response.status).toBe(413)
    expect(recordTurnMock).not.toHaveBeenCalled()
  })

  it('POST /api/record returns 200 and turnPair on success', async () => {
    await bindRecordOwner()
    const response = await request('POST', '/api/record', { content: 'I prefer TypeScript' })

    expect(response.status).toBe(200)
    expect(response.body.ok).toBe(true)
    expect(response.body.turnPair.id).toBe('turn_' + response.body.submitted.eventId.slice(6))
    expect(recordTurnMock).toHaveBeenCalledWith(walletDir, 'I prefer TypeScript', {
      store,
      incognito: false,
      eventId: response.body.submitted.eventId,
      capture: { authorize: expect.any(Function) },
    })
  })

  it('POST /api/record returns 400 on empty content', async () => {
    const response = await request('POST', '/api/record', { content: '' })

    expect(response.status).toBe(400)
    expect(response.body.ok).toBe(false)
  })

  it('POST /api/record returns 400 on missing content field', async () => {
    const response = await request('POST', '/api/record', {})

    expect(response.status).toBe(400)
    expect(response.body.ok).toBe(false)
  })

  it('POST /api/record returns 503 on engine error', async () => {
    await bindRecordOwner()
    recordTurnMock.mockResolvedValueOnce({ ok: false, error: new Error('record failed') })

    const response = await request('POST', '/api/record', { content: 'fact' })

    expect(response.status).toBe(503)
    expect(response.body.code).toBe('record_unconfirmed')
    expect(response.body.error).not.toContain('record failed')
  })

  it('refuses ownerless pause while preserving existing configuration and comments', async () => {
    await writeFile(
      join(walletDir, 'config.yaml'),
      '# Keep this operator note\nextraction:\n  model: synthetic-worker\ncustom: preserved\nincognito: false\n',
    )
    const result = await request('POST', '/api/incognito', { enabled: true })
    expect(result.status).toBe(503)
    expect(result.body.code).toBe('owner_required')
    const configText = await readFile(join(walletDir, 'config.yaml'), 'utf8')
    expect(configText).toContain('# Keep this operator note')
    expect(configText).toContain('model: synthetic-worker')
    expect(configText).toContain('custom: preserved')
    expect(configText).toContain('incognito: false')
    expect((await request('GET', '/api/status')).body.incognito).toBe(false)
  })

  it('does not enroll ownerless empty commented config', async () => {
    await writeFile(join(walletDir, 'config.yaml'), '# Reserved owner settings\n')
    const result = await request('POST', '/api/incognito', { enabled: true })
    expect(result.status).toBe(503)
    expect(result.body.code).toBe('owner_required')
    const text = await readFile(join(walletDir, 'config.yaml'), 'utf8')
    expect(text).toContain('Reserved owner settings')
    expect(text).toBe('# Reserved owner settings' + String.fromCharCode(10))
  })

  it('does not replace malformed configuration or change runtime pause state on failure', async () => {
    const malformed = 'extraction: [unfinished\n'
    await writeFile(join(walletDir, 'config.yaml'), malformed)
    const result = await request('POST', '/api/incognito', { enabled: true })
    expect(result.status).toBe(503)
    expect(result.body.code).toBe('owner_required')
    expect(await readFile(join(walletDir, 'config.yaml'), 'utf8')).toBe(malformed)
    expect((await request('GET', '/api/status')).body.incognito).toBe(false)
  })

  it('GET /api/search returns 400 when q is missing', async () => {
    const response = await request('GET', '/api/search')

    expect(response.status).toBe(400)
    expect(response.body.error).toBe('q parameter is required')
  })

  it('GET /api/search returns results from searchTurns', async () => {
    searchTurnsMock.mockResolvedValueOnce({
      ok: true,
      value: [{ turnPair: { id: 'turn_1' }, score: 0.8, source: 'file.md' }],
    })

    const response = await request('GET', '/api/search?q=typescript')

    expect(response.status).toBe(200)
    expect(response.body.results).toHaveLength(1)
    expect(response.body.results[0].turnPair.id).toBe('turn_1')
  })

  it('GET /api/search clamps limit', async () => {
    await request('GET', '/api/search?q=typescript&limit=999')

    expect(searchTurnsMock).toHaveBeenCalledWith(store, { query: 'typescript', limit: 50 })
  })

  it('POST /api/extract explains disabled extraction without invoking the runner', async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    const config = makeConfig()
    config.extraction.local = false
    await startApi(config)
    const response = await request('POST', '/api/extract')
    expect(response.status).toBe(409)
    expect(response.body).toMatchObject({ ok: false, code: 'extraction_disabled' })
    expect(runExtractionMock).not.toHaveBeenCalled()
  })

  it('POST /api/extract returns 200 and stats on success', async () => {
    const response = await request('POST', '/api/extract')

    expect(response.status).toBe(200)
    expect(response.body.ok).toBe(true)
    expect(response.body.stats.memoriesCreated).toBe(1)
  })

  it('POST /api/extract returns 500 on engine error', async () => {
    runExtractionMock.mockResolvedValueOnce({ ok: false, error: new Error('extract failed') })

    const response = await request('POST', '/api/extract')

    expect(response.status).toBe(500)
    expect(response.body.code).toBe('extraction_unconfirmed')
    expect(response.body.error).not.toContain('extract failed')
  })

  it('PUT /api/profile returns 404', async () => {
    const response = await request('PUT', '/api/profile', { content: 'nope' })

    expect(response.status).toBe(404)
  })

  // v0.3.1 — audit D8: localhost CSRF. A page in the user's browser can fire a
  // "simple" cross-origin POST at 127.0.0.1:4101 and plant memories, toggle
  // incognito off, or trigger extraction. Both checks must hold.
  describe('mutation guard (D8)', () => {
    it('rejects a POST carrying a foreign Origin, even with a client header', async () => {
      const response = await request(
        'POST',
        '/api/record',
        { content: 'planted memory' },
        { Origin: 'https://evil.example', 'X-Dhakira-Client': 'dashboard' },
      )
      expect(response.status).toBe(403)
      expect(response.body.error).toMatch(/cross-origin/)
      expect(recordTurnMock).not.toHaveBeenCalled()
    })

    it('rejects a headerless POST (what a cross-origin text/plain form or fetch produces)', async () => {
      const response = await request('POST', '/api/incognito', { enabled: false }, {})
      expect(response.status).toBe(403)
      expect(response.body.error).toMatch(/X-Dhakira-Client/)
    })

    it('rejects an unknown client label', async () => {
      const response = await request(
        'POST',
        '/api/record',
        { content: 'x' },
        { 'X-Dhakira-Client': 'browser-extension' },
      )
      expect(response.status).toBe(403)
      expect(recordTurnMock).not.toHaveBeenCalled()
    })

    it('rejects the hook record label without engine entry', async () => {
      const response = await request('POST', '/api/record', { content: 'x' }, { 'X-Dhakira-Client': 'hook' })
      expect(response.status).toBe(403)
      expect(recordTurnMock).not.toHaveBeenCalled()
    })

    it.each(['cli', 'dashboard'])('allows a trusted local client: %s', async (client) => {
      await bindRecordOwner()
      const response = await request(
        'POST',
        '/api/record',
        { content: 'I prefer TypeScript' },
        { 'X-Dhakira-Client': client },
      )
      expect(response.status).toBe(200)
    })

    it("allows the dashboard's own same-origin POST (Origin === host)", async () => {
      await bindRecordOwner()
      const response = await request(
        'POST',
        '/api/record',
        { content: 'I prefer TypeScript' },
        { Origin: baseUrl, 'X-Dhakira-Client': 'dashboard' },
      )
      expect(response.status).toBe(200)
    })

    it('leaves read-only GET routes open (no header needed)', async () => {
      const response = await request('GET', '/api/status', undefined, {})
      expect(response.status).toBe(200)
    })

    it('guards every mutating route, not just /api/record', async () => {
      for (const [path, body] of [
        ['/api/ingest', { messages: [], tool: 'x' }],
        ['/api/recall', { query: 'q' }],
        ['/api/extract', undefined],
        ['/api/incognito', { enabled: true }],
      ] as const) {
        const response = await request('POST', path, body, {})
        expect(response.status, path).toBe(403)
      }
    })
  })

  it('GET /api/status surfaces recall latency + timeout counters (D2 visibility)', async () => {
    resetRetrievalMetrics()
    recordRecall(120, false)
    recordRecall(950, true)

    const response = await request('GET', '/api/status')

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      recallCount: 2,
      recallTimeouts: 1,
      lastRecallMs: 950,
      maxRecallMs: 950,
      modelsResident: true,
    })
    expect(typeof response.body.lastRecallTimeoutAt).toBe('string')
  })

  it('GET /api/status keeps legacy records unknown and includes lastExtractionAt', async () => {
    await mkdir(join(walletDir, 'turns', '2026-05-10'), { recursive: true })
    const turn = (id: string, recorded: boolean): string =>
      [
        '---',
        `id: ${id}`,
        `sessionId: ${recorded ? 'user-records' : 'session'}`,
        `tool: ${recorded ? 'user-recorded' : 'synthetic'}`,
        'timestamp: 2026-05-10T00:00:00.000Z',
        'turnIndex: 0',
        `userRecorded: ${recorded}`,
        '---',
        '',
        '## User',
        'Synthetic decision',
        '',
        '## Assistant',
        'Confirmed',
      ].join('\n')
    await writeFile(
      join(walletDir, 'turns', '2026-05-10', 'user-records-0.md'),
      turn('turn_0', true),
      'utf8',
    )
    await writeFile(
      join(walletDir, 'turns', '2026-05-10', 'turn_event_identity.md'),
      turn('turn_1', true),
      'utf8',
    )
    await mkdir(join(walletDir, 'turns', 'events'), { recursive: true })
    await writeFile(
      join(walletDir, 'turns', 'events', 'turn_capture.md'),
      turn('turn_2', false),
      'utf8',
    )
    await writeFile(
      join(walletDir, '.extraction-state.json'),
      JSON.stringify({ lastRunAt: '2026-05-10T00:00:00.000Z' }),
      'utf8',
    )

    const response = await request('GET', '/api/status')

    expect(response.status).toBe(200)
    expect(response.body.userRecordsCount).toBe(0)
    expect(response.body.turnCount).toBe(0)
    expect(response.body.sessionCount).toBe(0)
    expect(response.body.lastCaptureAt).toBeNull()
    expect(response.body.retainedTurnCount).toBe(3)
    expect(response.body.captureCounts.legacy_unknown).toBe(3)
    expect(response.body.lastExtractionAt).toBe('2026-05-10T00:00:00.000Z')
  })
})
