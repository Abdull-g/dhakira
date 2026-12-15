import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  type CapturePlanInput,
  createCapturePlan,
  prepareCapturePlan,
} from '../../src/capture/commit.ts'
import { formatConversation } from '../../src/capture/formatter.ts'

function fixture(): CapturePlanInput {
  const eventId = 'event_' + 'a'.repeat(64)
  const id = 'conv_' + 'b'.repeat(64)
  const timestamp = '2026-01-01T00:00:00.000Z'
  const content = formatConversation({
    id,
    eventId,
    captureLedger: 1,
    tool: 'fixture',
    provider: 'hook',
    model: 'synthetic',
    timestamp: new Date(timestamp),
    tokenEstimate: 4,
    incognito: false,
    projectId: 'explicit:alpha',
    sourceSessionId: 'native-session',
    sourceTurnId: 'native-turn',
    sourceEventId: 'native-event',
    messages: [{ role: 'user', content: 'Synthetic allowed source.' }],
  })
  return {
    eventId,
    requestDigest: createHash('sha256').update('synthetic request').digest('hex'),
    tool: 'fixture',
    projectId: 'explicit:alpha',
    timestamp,
    policyRevision: null,
    sourceSessionId: 'native-session',
    sourceTurnId: 'native-turn',
    sourceEventId: 'native-event',
    intent: { index: false, extract: true },
    outputs: [{ kind: 'archive', id, path: 'conversations/events/' + id + '.md', content }],
  }
}
describe('capture plan metadata cannot misrepresent output authority', () => {
  it('accepts matching retained metadata', () => {
    expect(createCapturePlan(fixture()).projectId).toBe('explicit:alpha')
  })
  it.each([
    { projectId: 'explicit:another' },
    { tool: 'another-tool' },
    { timestamp: '2026-02-01T00:00:00.000Z' },
    { sourceSessionId: 'another-session' },
    { sourceTurnId: 'another-turn' },
    { sourceEventId: 'another-event' },
  ])('rejects a plan whose permission metadata differs from its retained file: %j', (delta) => {
    expect(() => createCapturePlan({ ...fixture(), ...delta })).toThrow('capture_invalid_plan')
  })
})

it('rejects forged permission metadata before authorizing or retaining any file', async () => {
  const wallet = await mkdtemp(join(tmpdir(), 'capture-ledger-authority-'))
  try {
    const valid = createCapturePlan(fixture())
    const authorize = vi.fn().mockResolvedValue(undefined)
    const result = await prepareCapturePlan(
      wallet,
      { ...valid, projectId: 'explicit:another' },
      { authorize },
    )
    expect(result.ok).toBe(false)
    expect(authorize).not.toHaveBeenCalled()
    expect(await readdir(wallet)).toEqual([])
  } finally {
    await rm(wallet, { recursive: true, force: true })
  }
})

it('cannot retain an incognito-declared archive as an allowed plan', () => {
  const source = fixture()
  source.outputs = source.outputs.map((output) => ({
    ...output,
    content: output.content.replace('incognito: false', 'incognito: true'),
  }))
  expect(() => createCapturePlan(source)).toThrow('capture_invalid_plan')
})
