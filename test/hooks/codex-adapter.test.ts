import { describe, expect, it } from 'vitest'

import {
  extractLastTurn,
  handleEvent,
  runStop,
  runUserPromptSubmit,
} from '../../src/hooks/codex-adapter.ts'

interface FetchCall {
  url: string
  body: Record<string, unknown> | undefined
}

function recordingFetch(reply: { ok: boolean; json: unknown }): {
  fetchImpl: typeof fetch
  calls: FetchCall[]
} {
  const calls: FetchCall[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? init.body : undefined
    calls.push({
      url: String(input),
      body: body ? (JSON.parse(body) as Record<string, unknown>) : undefined,
    })
    return { ok: reply.ok, json: async () => reply.json } as Response
  }) as typeof fetch
  return { fetchImpl, calls }
}

const downFetch = (async () => {
  throw new Error('connect ECONNREFUSED 127.0.0.1:4101')
}) as typeof fetch

const hangingFetch = ((_input: string | URL | Request, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
  })) as typeof fetch

const CODEX_TRANSCRIPT = [
  JSON.stringify({
    type: 'session_meta',
    payload: { id: 'session-1', cwd: '/work/repo' },
  }),
  // Environment context is represented as a user wire message, but it is not the prompt.
  JSON.stringify({
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: '<environment_context>...</environment_context>' }],
    },
  }),
  JSON.stringify({
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'How should retries be bounded?' }],
    },
  }),
  // The explicit user event is preferred over response_item user records.
  JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'user_message',
      message: 'How should retries be bounded?',
      images: [],
    },
  }),
  JSON.stringify({
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'Use capped exponential backoff.' }],
    },
  }),
].join('\n')

describe('Codex transcript parsing', () => {
  it('uses the explicit user event and Stop last_assistant_message', () => {
    expect(extractLastTurn(CODEX_TRANSCRIPT, 'Use capped exponential backoff.')).toMatchObject({
      user: 'How should retries be bounded?',
      assistant: 'Use capped exponential backoff.',
    })
  })

  it('falls back to Codex response_item messages when needed', () => {
    const transcript = [
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Fallback prompt' }],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Fallback answer' }],
        },
      }),
    ].join('\n')

    expect(extractLastTurn(transcript)).toMatchObject({
      user: 'Fallback prompt',
      assistant: 'Fallback answer',
    })
  })
})

describe('Codex UserPromptSubmit', () => {
  it('shapes recall with the codex stamp and turn_id', async () => {
    const { fetchImpl, calls } = recordingFetch({
      ok: true,
      json: { text: '<dhakira_context>memory</dhakira_context>' },
    })

    const output = await runUserPromptSubmit(
      {
        prompt: 'How does auth work?',
        cwd: '/work/repo',
        turn_id: 'turn-1',
        hook_event_name: 'UserPromptSubmit',
      },
      { fetchImpl },
    )

    expect(output).toEqual({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: '<dhakira_context>memory</dhakira_context>',
      },
    })
    expect(calls).toEqual([
      {
        url: 'http://127.0.0.1:4101/api/recall',
        body: {
          query: 'How does auth work?',
          tool: 'codex',
          cwd: '/work/repo',
          turnId: 'turn-1',
        },
      },
    ])
  })

  it('fails open when the daemon is down', async () => {
    await expect(
      runUserPromptSubmit({ prompt: 'hello', turn_id: 'turn-2' }, { fetchImpl: downFetch }),
    ).resolves.toBeNull()
  })

  it('emits empty output when the daemon times out', async () => {
    await expect(
      handleEvent(
        'UserPromptSubmit',
        { prompt: 'hello', turn_id: 'turn-3' },
        { fetchImpl: hangingFetch, timeoutMs: 20 },
      ),
    ).resolves.toBe('')
  })
})

describe('Codex Stop', () => {
  it('uses last_assistant_message and shapes ingest metadata', async () => {
    const { fetchImpl, calls } = recordingFetch({
      ok: true,
      json: { ok: true, captured: true },
    })

    const outcome = await runStop(
      {
        transcript_path: '/tmp/codex-rollout.jsonl',
        cwd: '/work/repo',
        turn_id: 'turn-4',
        model: 'gpt-5.6-sol',
        last_assistant_message: 'Use capped exponential backoff.',
        hook_event_name: 'Stop',
      },
      { fetchImpl, readTranscript: () => CODEX_TRANSCRIPT },
    )

    expect(outcome.posted).toBe(true)
    expect(calls[0]).toEqual({
      url: 'http://127.0.0.1:4101/api/ingest',
      body: {
        messages: [
          { role: 'user', content: 'How should retries be bounded?' },
          { role: 'assistant', content: 'Use capped exponential backoff.' },
        ],
        tool: 'codex',
        cwd: '/work/repo',
        model: 'gpt-5.6-sol',
        turnId: 'turn-4',
        sessionId: 'session-1',
      },
    })
  })

  it('fails open when ingest cannot reach the daemon', async () => {
    const outcome = await runStop(
      {
        transcript_path: '/tmp/codex-rollout.jsonl',
        last_assistant_message: 'Use capped exponential backoff.',
      },
      { fetchImpl: downFetch, readTranscript: () => CODEX_TRANSCRIPT },
    )
    expect(outcome).toEqual({ posted: false, reason: 'error' })
  })

  it('forwards session_id alongside turn_id (Codex common field; subagents carry the parent id)', async () => {
    const { fetchImpl, calls } = recordingFetch({ ok: true, json: { ok: true, captured: true } })
    await runStop(
      {
        session_id: 'session-1',
        turn_id: 'turn-5',
        transcript_path: '/tmp/codex-rollout.jsonl',
        cwd: '/work/repo',
        last_assistant_message: 'Use capped exponential backoff.',
        hook_event_name: 'Stop',
      },
      { fetchImpl, readTranscript: () => CODEX_TRANSCRIPT },
    )
    expect(calls[0]?.body).toMatchObject({
      tool: 'codex',
      sessionId: 'session-1',
      turnId: 'turn-5',
    })
  })
})

describe('Codex subagent policy', () => {
  it('skips recall and capture when agent_id marks a subagent sidechain', async () => {
    const { fetchImpl, calls } = recordingFetch({ ok: true, json: { text: 'memory' } })
    const subagent = {
      agent_id: 'agent-1',
      agent_type: 'explore',
      turn_id: 'turn-5',
      prompt: 'internal delegated prompt',
      transcript_path: '/tmp/subagent.jsonl',
      last_assistant_message: 'internal answer',
    }

    await expect(runUserPromptSubmit(subagent, { fetchImpl })).resolves.toBeNull()
    await expect(
      runStop(subagent, { fetchImpl, readTranscript: () => CODEX_TRANSCRIPT }),
    ).resolves.toEqual({ posted: false, reason: 'subagent' })
    expect(calls).toHaveLength(0)
  })
})

describe('Codex capture correctness regressions', () => {
  const user = (text: string) =>
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: text } })
  const wire = (role: string, text: string) =>
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role,
        content: [{ type: 'text', text }],
      },
    })

  it('rejects stale transcript/payload mismatches and an unanswered current prompt', () => {
    expect(extractLastTurn(CODEX_TRANSCRIPT, 'answer from a newer turn')).toBeNull()
    expect(extractLastTurn(`${CODEX_TRANSCRIPT}\n${user('next prompt')}`)).toBeNull()
    expect(extractLastTurn(`${CODEX_TRANSCRIPT}\n${user('next prompt')}`, 'new answer')).toBeNull()
  })

  it('does not let an old explicit prompt override the next wire-only prompt', () => {
    const raw =
      CODEX_TRANSCRIPT +
      '\n' +
      wire('user', 'next real prompt') +
      '\n' +
      wire('assistant', 'next real answer')
    expect(extractLastTurn(raw)).toMatchObject({
      user: 'next real prompt',
      assistant: 'next real answer',
    })
  })

  it('carries native turn_context identity and rejects mismatched hook IDs', async () => {
    const raw = [
      JSON.stringify({ type: 'session_meta', payload: { id: 'source-session' } }),
      JSON.stringify({ type: 'turn_context', payload: { turn_id: 'source-turn' } }),
      user('prompt'),
      wire('assistant', 'answer'),
    ].join('\n')
    expect(extractLastTurn(raw)).toMatchObject({
      sessionId: 'source-session',
      turnId: 'source-turn',
    })
    expect(extractLastTurn(raw, 'answer', { turnId: 'other-turn' })).toBeNull()
    expect(extractLastTurn(raw, 'answer', { sessionId: 'other-session' })).toBeNull()
    const { fetchImpl, calls } = recordingFetch({ ok: true, json: { ok: true } })
    await runStop({ transcript_path: '/tmp/s.jsonl' }, { fetchImpl, readTranscript: () => raw })
    await runStop({ transcript_path: '/tmp/s.jsonl' }, { fetchImpl, readTranscript: () => raw })
    expect(calls[0]?.body).toMatchObject({ sessionId: 'source-session', turnId: 'source-turn' })
    expect(calls[0]?.body).toEqual(calls[1]?.body)
  })

  it('a newer turn_context cannot reuse an earlier completed pair', () => {
    const raw =
      CODEX_TRANSCRIPT +
      '\n' +
      JSON.stringify({ type: 'turn_context', payload: { turn_id: 'new-turn' } })
    expect(extractLastTurn(raw)).toBeNull()
  })

  it.each([
    { ok: false, json: { ok: true } },
    { ok: true, json: null },
    { ok: true, json: { ok: false } },
  ])('reports a failed capture acknowledgment honestly: %j', async (reply) => {
    const { fetchImpl, calls } = recordingFetch(reply)
    const outcome = await runStop(
      { transcript_path: '/tmp/s.jsonl' },
      { fetchImpl, readTranscript: () => CODEX_TRANSCRIPT },
    )
    expect(calls).toHaveLength(1)
    expect(outcome.posted).toBe(false)
  })

  it('binds context written after the next prompt instead of dropping or misidentifying it', () => {
    const raw = [
      JSON.stringify({ type: 'turn_context', payload: { turn_id: 'old-turn' } }),
      user('old prompt'),
      wire('assistant', 'old answer'),
      user('new prompt'),
      JSON.stringify({ type: 'turn_context', payload: { turn_id: 'new-turn' } }),
      wire('assistant', 'new answer'),
    ].join('\n')
    expect(extractLastTurn(raw, 'new answer', { turnId: 'new-turn' })).toMatchObject({
      user: 'new prompt',
      assistant: 'new answer',
      turnId: 'new-turn',
    })
  })

  it('does not pair an image-only or empty new prompt with an old explicit prompt', () => {
    const raw = [
      CODEX_TRANSCRIPT,
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'user_message', message: '', images: ['synthetic'] },
      }),
      wire('assistant', 'new image answer'),
    ].join('\n')
    expect(extractLastTurn(raw, 'new image answer')).toBeNull()
  })

  it('does not reuse an earlier prompt for a context-only wire exchange', () => {
    const raw = [
      CODEX_TRANSCRIPT,
      wire('user', '<environment_context>new context</environment_context>'),
      wire('assistant', 'new context answer'),
    ].join('\n')
    expect(extractLastTurn(raw)).toBeNull()
  })
})
