import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { syntheticReplay } from '../helpers/synthetic-replay.js'

// Capture wiring uses real owned SQLite and durable receipts, never enrichment.
// Keep the model-backed auto-trigger inert even if a fixture omits its observer.
vi.mock('../../src/extraction/trigger.js', () => ({
  maybeTriggerExtraction: vi.fn().mockResolvedValue(undefined),
}))

import { getDefaults } from '../../src/config/defaults.js'
import type { WalletConfig } from '../../src/config/schema.ts'
import { parseAnthropicRequest } from '../../src/proxy/anthropic.ts'
import type { NormalizedRequest } from '../../src/proxy/types.ts'
import { openCaptureWiringFixture } from '../helpers/capture-wiring.js'

interface CorpusRecord {
  id: string
  startedAt: string
  url: string
  reqHeaders: Record<string, string>
  reqBody: unknown
  respBodyText: string
}

function makeConfig(walletDir: string, pipelineVersion: 'v1' | 'v2'): WalletConfig {
  return {
    walletDir,
    proxy: { port: 0, host: '127.0.0.1' },
    dashboard: { port: 0, host: '127.0.0.1' },
    tools: [],
    capture: { pipelineVersion, debug: false },
    extraction: {
      model: 'gpt-4o-mini',
      apiKey: '',
      baseUrl: 'https://api.openai.com/v1',
    },
    retrieval: { modelsResident: true },
    injection: getDefaults().injection,
    incognito: false,
  }
}

async function loadMessageRecords(): Promise<CorpusRecord[]> {
  return syntheticReplay(2).filter((record) => record.url.includes('/v1/messages'))
}

function normalizeRecord(record: CorpusRecord): NormalizedRequest {
  const parsed = parseAnthropicRequest(record.reqBody, record.reqHeaders, 'claude-code')
  if (!parsed.ok) throw parsed.error
  return { ...parsed.value, timestamp: new Date(record.startedAt) }
}

async function listTurnFiles(walletDir: string): Promise<string[]> {
  try {
    const entries = (await readdir(join(walletDir, 'turns'), { recursive: true })) as string[]
    return entries.filter((entry) => entry.endsWith('.md')).sort()
  } catch {
    return []
  }
}

async function readTurnFiles(walletDir: string): Promise<string[]> {
  const files = await listTurnFiles(walletDir)
  return Promise.all(files.map((file) => readFile(join(walletDir, 'turns', file), 'utf8')))
}

function section(content: string, heading: 'User' | 'Assistant'): string {
  const nextHeading = heading === 'User' ? '\n\n## Assistant\n' : ''
  const start = content.indexOf(`## ${heading}\n`)
  if (start === -1) return ''
  const bodyStart = start + `## ${heading}\n`.length
  if (nextHeading.length === 0) return content.slice(bodyStart)
  const end = content.indexOf(nextHeading, bodyStart)
  return end === -1 ? content.slice(bodyStart) : content.slice(bodyStart, end)
}

// A burst exercises 18 real SQLite-backed publications, not a single hook deadline.
describe('v2 capture pipeline live wiring', { timeout: 35_000 }, () => {
  let walletDir: string
  let fixture: Awaited<ReturnType<typeof openCaptureWiringFixture>>

  beforeEach(async () => {
    fixture = await openCaptureWiringFixture()
    walletDir = fixture.walletDir
  })

  afterEach(async () => {
    await fixture.close()
  })

  it('writes seven clean v2 turn pairs from synthetic Claude Code events', async () => {
    const records = await loadMessageRecords()
    expect(records).toHaveLength(18)

    const receipts = await fixture.capture(
      makeConfig(walletDir, 'v2'),
      records.map((record) => ({
        normalized: normalizeRecord(record),
        responseBody: Buffer.from(record.respBodyText, 'utf8'),
      })),
    )
    const committedPaths = await fixture.verifyReceipts(receipts)
    const files = await listTurnFiles(walletDir)
    expect(receipts).toHaveLength(7)
    expect(files).toHaveLength(7)
    expect(files.map((file) => `turns/${file}`)).toEqual(committedPaths)

    const contents = await readTurnFiles(walletDir)
    expect(contents.every((content) => !content.includes('<system-reminder>'))).toBe(true)
    expect(contents.every((content) => !section(content, 'Assistant').includes('{"title":'))).toBe(
      true,
    )
    expect(contents.every((content) => section(content, 'User').trim().length > 0)).toBe(true)
    expect(contents.every((content) => section(content, 'Assistant').trim().length > 0)).toBe(true)
  })

  it('keeps v1 capture broader than the gated v2 corpus path', async () => {
    const records = await loadMessageRecords()
    expect(records).toHaveLength(18)
    const receipts = await fixture.capture(
      makeConfig(walletDir, 'v1'),
      records.map((record) => ({
        normalized: normalizeRecord(record),
        responseBody: Buffer.from(record.respBodyText, 'utf8'),
      })),
    )
    const committedPaths = await fixture.verifyReceipts(receipts)
    const files = await listTurnFiles(walletDir)
    expect(files.length).toBeGreaterThan(7)
    expect(files.map((file) => `turns/${file}`)).toEqual(committedPaths)
  })

  it('falls back to v1 capture when v2 Anthropic ingest fails', async () => {
    const normalized: NormalizedRequest = {
      id: 'req_malformed',
      tool: 'claude-code',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      messages: [{ role: 'user', content: 'Please remember this malformed ingest fallback.' }],
      systemPrompt: null,
      stream: false,
      rawHeaders: {},
      rawBody: { model: 'claude-sonnet-4-6', max_tokens: 256 },
      timestamp: new Date('2026-05-02T00:00:00.000Z'),
    }
    const responseBody = Buffer.from(
      JSON.stringify({ content: [{ type: 'text', text: 'Fallback capture response.' }] }),
      'utf8',
    )

    const receipts = await fixture.capture(makeConfig(walletDir, 'v2'), [
      { normalized, responseBody },
    ])
    expect(receipts).toHaveLength(1)
    const committedPaths = await fixture.verifyReceipts(receipts)
    const files = await listTurnFiles(walletDir)
    expect(files).toHaveLength(1)
    expect(files.map((file) => `turns/${file}`)).toEqual(committedPaths)
    const [content] = await readTurnFiles(walletDir)
    expect(content).toContain('Please remember this malformed ingest fallback.')
    expect(content).toContain('Fallback capture response.')
  })
})
