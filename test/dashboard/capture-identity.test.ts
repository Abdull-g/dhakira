import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDefaults } from '../../src/config/defaults.ts'
import { createApiHandler } from '../../src/dashboard/api.ts'
import { createWalletStore } from '../../src/retrieval/store.ts'

vi.mock('../../src/extraction/trigger.js', () => ({
  maybeTriggerExtraction: vi.fn().mockResolvedValue(undefined),
}))
let walletDir: string
let server: Server
let store: QMDStore
let baseUrl: string
let config: ReturnType<typeof getDefaults>
async function request(path: string, body?: unknown) {
  const response = await fetch(baseUrl + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Dhakira-Client': 'hook' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}
const event = {
  tool: 'codex',
  sessionId: 'session-1',
  turnId: 'turn-1',
  eventId: 'event-1',
  projectId: 'explicit:shop',
  messages: [
    {
      role: 'user',
      content: 'We decided to use PostgreSQL for durable transactional orders rather than MongoDB.',
    },
    {
      role: 'assistant',
      content:
        'The decision is PostgreSQL because orders need relational constraints and transactions.',
    },
  ],
}
beforeEach(async () => {
  walletDir = await mkdtemp(join(tmpdir(), 'dhakira-http-capture-'))
  config = getDefaults()
  config.walletDir = walletDir
  config.dashboard.port = 0
  const opened = await createWalletStore(walletDir, { modelsResident: false })
  if (!opened.ok) throw opened.error
  store = opened.value
  const handle = createApiHandler({ config, store })
  server = createServer((req, res) => {
    handle(req, res).catch(() => {
      res.writeHead(500)
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('listener missing')
  baseUrl = 'http://127.0.0.1:' + address.port
})
afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await store.close()
  await rm(walletDir, { recursive: true, force: true })
})

describe('HTTP capture identity through durable files and real lexical index', () => {
  it('preserves stable IDs and acknowledges an identical retry without duplicating turns', async () => {
    const first = await request('/api/ingest', event)
    const retry = await request('/api/ingest', event)
    expect(first.body).toMatchObject({
      ok: true,
      captured: true,
      durable: true,
      indexed: true,
      turnPairs: 1,
      duplicate: false,
    })
    expect(retry.body).toMatchObject({
      ok: true,
      durable: true,
      duplicate: true,
      eventId: first.body.eventId,
    })
    expect(
      (await readdir(join(walletDir, 'turns', 'events'))).filter((file) => file.endsWith('.md')),
    ).toHaveLength(1)
    const turns = (await request('/api/turns')).body
    expect(turns).toHaveLength(1)
    expect(turns[0]).toMatchObject({
      sourceSessionId: event.sessionId,
      sourceTurnId: event.turnId,
      sourceEventId: event.eventId,
      projectId: event.projectId,
    })
    const status = (await request('/api/status')).body
    expect(status).toMatchObject({
      turnCount: 1,
      sessionCount: 1,
      lastCaptureAt: turns[0].timestamp,
    })
  })
  it.each([
    'sessionId',
    'turnId',
    'eventId',
  ])('rejects non-string optional %s instead of silently dropping provenance', async (key) => {
    const result = await request('/api/ingest', { ...event, [key]: 12 })
    expect(result.status).toBe(400)
    expect(result.body.captured).toBe(false)
    expect((await request('/api/status')).body.turnCount).toBe(0)
  })
  it('rejects an invalid user boundary instead of pairing the old question with a new answer', async () => {
    const result = await request('/api/ingest', {
      ...event,
      messages: [
        event.messages[0],
        { role: 'user', content: [{ type: 'text', text: 'Different new question' }] },
        event.messages[1],
      ],
    })
    expect(result.status).toBe(400)
    expect(result.body.captured).toBe(false)
    expect((await request('/api/status')).body.turnCount).toBe(0)
  })

  it('does not treat the same vendor IDs from another tool as the same source', async () => {
    const first = await request('/api/ingest', event)
    const second = await request('/api/ingest', { ...event, tool: 'claude-code' })
    expect(second.body.eventId).not.toBe(first.body.eventId)
    expect((await request('/api/status')).body).toMatchObject({ turnCount: 2, sessionCount: 2 })
  })
  it('honors incognito for explicit recording and automatic capture at the API', async () => {
    config.incognito = true
    const capture = await request('/api/ingest', event)
    const record = await request('/api/record', { content: 'Synthetic paused record' })
    expect(capture.body).toMatchObject({ captured: false, reason: 'incognito' })
    expect(record.body.ok).toBe(false)
    expect((await request('/api/status')).body.turnCount).toBe(0)
  })
})
