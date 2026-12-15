import { describe, expect, it } from 'vitest'
import { ingestAnthropicTrace } from '../../src/capture/ingest.ts'
import { syntheticReplay } from '../helpers/synthetic-replay.js'

interface CorpusRecord {
  id: string
  reqBody: unknown
  respBodyText: string
  respSseEvents: unknown[] | null
}

async function loadV2Corpus(): Promise<CorpusRecord[]> {
  return syntheticReplay(2)
}

describe('ingestAnthropicTrace', () => {
  it('coalesces split SSE events into structured assistant content blocks', async () => {
    const record = (await loadV2Corpus()).find((item) => item.id === 'read-call-0')
    if (record === undefined) throw new Error('Expected tool-use v2 corpus record')

    const result = ingestAnthropicTrace({
      requestBody: record.reqBody,
      responseBody: record.respBodyText,
      responseSseEvents: record.respSseEvents,
      sourceTool: 'claude-code',
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return

    const assistant = result.value.messages.at(-1)
    expect(assistant?.role).toBe('assistant')
    expect(assistant?.content).toEqual(
      expect.arrayContaining([
        { type: 'text', text: 'Reading `sample.js` now.' },
        {
          type: 'tool_use',
          id: expect.any(String),
          name: 'Read',
          input: { file_path: '/fixture/sample.js' },
        },
      ]),
    )
  })
})
