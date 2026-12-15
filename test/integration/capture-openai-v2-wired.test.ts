import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Capture wiring uses real owned SQLite and durable receipts, never enrichment.
// Keep the model-backed auto-trigger inert even if a fixture omits its observer.
vi.mock('../../src/extraction/trigger.js', () => ({
  maybeTriggerExtraction: vi.fn().mockResolvedValue(undefined),
}))

import { readCommittedCapture } from '../../src/capture/commit.js'
import { getDefaults } from '../../src/config/defaults.js'
import type { WalletConfig } from '../../src/config/schema.ts'
import { parseOpenAIRequest } from '../../src/proxy/openai.ts'
import type { NormalizedRequest } from '../../src/proxy/types.ts'
import { openCaptureWiringFixture } from '../helpers/capture-wiring.js'

function makeConfig(walletDir: string): WalletConfig {
  return {
    walletDir,
    proxy: { port: 0, host: '127.0.0.1' },
    dashboard: { port: 0, host: '127.0.0.1' },
    tools: [],
    capture: { pipelineVersion: 'v2', debug: false },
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

function normalizeOpenAI(body: unknown): NormalizedRequest {
  const parsed = parseOpenAIRequest(body, {}, 'aider')
  if (!parsed.ok) throw parsed.error
  return { ...parsed.value, timestamp: new Date('2026-05-07T00:00:00.000Z') }
}

function sse(events: unknown[]): Buffer {
  return Buffer.from(
    `${events.map((event) => `data: ${JSON.stringify(event)}`).join('\n')}\ndata: [DONE]\n`,
    'utf8',
  )
}

async function listTurnFiles(walletDir: string): Promise<string[]> {
  try {
    const entries = (await readdir(join(walletDir, 'turns'), { recursive: true })) as string[]
    return entries.filter((entry) => entry.endsWith('.md')).sort()
  } catch {
    return []
  }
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

describe('OpenAI v2 capture pipeline live wiring', () => {
  let walletDir: string
  let fixture: Awaited<ReturnType<typeof openCaptureWiringFixture>>

  beforeEach(async () => {
    fixture = await openCaptureWiringFixture()
    walletDir = fixture.walletDir
  })

  afterEach(async () => {
    await fixture.close()
  })

  it('runs the full v2 pipeline and indexes a synthesized OpenAI SSE turn', async () => {
    const requestBody = {
      model: 'gpt-4.1',
      stream: true,
      messages: [
        {
          role: 'system',
          content:
            'I am working with you on code in a git repository.\nHere are summaries of some files present in my git repo.',
        },
        {
          role: 'user',
          content: 'Please explain the capture flow.\n<source>\nsrc/capture/ingest.ts\n</source>',
        },
      ],
    }
    const responseBody = sse([
      {
        choices: [
          {
            delta: {
              content:
                'The capture flow adapts provider traffic into trace messages before writing turn pairs.',
            },
            finish_reason: null,
          },
        ],
      },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ])
    const receipts = await fixture.capture(makeConfig(walletDir), [
      { normalized: normalizeOpenAI(requestBody), responseBody },
    ])
    expect(receipts).toHaveLength(1)
    const committedPaths = await fixture.verifyReceipts(receipts)
    expect(committedPaths).toHaveLength(1)
    const files = await listTurnFiles(walletDir)
    expect(files).toHaveLength(1)
    expect(files.map((file) => `turns/${file}`)).toEqual(committedPaths)

    const content = await readFile(join(walletDir, 'turns', files[0] ?? ''), 'utf8')
    expect(section(content, 'User')).toContain('Please explain the capture flow.')
    expect(section(content, 'Assistant')).toContain(
      'The capture flow adapts provider traffic into trace messages',
    )
    const hits = await fixture.store.searchLex('capture flow', { collection: 'turns' })
    expect(hits).toHaveLength(1)
    expect(await fixture.store.getDocumentBody(hits[0].filepath)).toBe(content)
  })

  it('waits for the completion marker and real index, not merely a visible turn file', async () => {
    const normalized = normalizeOpenAI({
      model: 'synthetic',
      messages: [{ role: 'user', content: 'Why choose durable capture receipts?' }],
    })
    const responseBody = Buffer.from(
      JSON.stringify({
        choices: [
          {
            message: {
              content: 'Durable capture receipts prove all source outputs survived publication.',
            },
          },
        ],
      }),
    )
    let entered!: () => void
    let release!: () => void
    const visible = new Promise<void>((resolve) => {
      entered = resolve
    })
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    let completed = false
    const pending = fixture
      .capture(makeConfig(walletDir), [{ normalized, responseBody }], {
        afterOutput: async (index) => {
          if (index === 1) {
            entered()
            await hold
          }
        },
      })
      .then((receipts) => {
        completed = true
        return receipts
      })
    try {
      await Promise.race([
        visible,
        pending.then(() => {
          throw new Error('Capture ended before output cut')
        }),
      ])
      expect(await listTurnFiles(walletDir)).toHaveLength(1)
      const plans = await readdir(join(walletDir, 'sources/capture-plans'))
      expect(plans).toHaveLength(1)
      expect(await readCommittedCapture(walletDir, plans[0].replace(/[.]json$/, ''))).toEqual({
        ok: true,
        value: null,
      })
      expect(fixture.store.internal.getActiveDocumentPaths('turns')).toEqual([])
      expect(
        await fixture.store.searchLex('durable capture receipts', { collection: 'turns' }),
      ).toEqual([])
      expect(completed).toBe(false)
    } finally {
      release()
      await pending
    }
    const receipts = await pending
    expect(receipts).toHaveLength(1)
    expect(await fixture.verifyReceipts(receipts)).toHaveLength(1)
  })

  it('keeps durable-but-deferred indexing distinct and repairs it on the same-event retry', async () => {
    const normalized = normalizeOpenAI({
      model: 'synthetic',
      messages: [
        { role: 'user', content: 'Why keep pending indexing separate from source durability?' },
      ],
    })
    const responseBody = Buffer.from(
      JSON.stringify({
        choices: [
          {
            message: {
              content:
                'The source is durable before indexing completes; a retry can repair the derived index.',
            },
          },
        ],
      }),
    )
    const receipts = await fixture.capture(makeConfig(walletDir), [{ normalized, responseBody }], {
      deferIndex: true,
    })
    expect(receipts).toHaveLength(1)
    const receipt = receipts[0]
    expect(receipt).toMatchObject({ durable: true, duplicate: false })
    expect(await readCommittedCapture(walletDir, receipt.eventId)).toMatchObject({
      ok: true,
      value: { durable: true },
    })
    expect(await listTurnFiles(walletDir)).toHaveLength(1)
    expect(fixture.store.internal.getActiveDocumentPaths('turns')).toEqual([])
    expect(await fixture.store.searchLex('pending indexing', { collection: 'turns' })).toEqual([])
    const replay = await fixture.capture(makeConfig(walletDir), [{ normalized, responseBody }])
    expect(replay).toHaveLength(1)
    expect(replay[0]).toMatchObject({
      durable: true,
      duplicate: true,
      eventId: receipt.eventId,
      planHash: receipt.planHash,
    })
    expect(await fixture.verifyReceipts(replay)).toHaveLength(1)
    expect(await fixture.store.searchLex('pending indexing', { collection: 'turns' })).toHaveLength(
      1,
    )
    expect(await listTurnFiles(walletDir)).toHaveLength(1)
  })
})
