// CP3 tests for the Claude Code hook adapter.
//
// Two things matter most here:
//   1. Request shaping — the adapter sends the verified payloads to /api/recall and
//      /api/ingest, and extracts the right turn from a real-shaped transcript.
//   2. FAIL-OPEN (the acceptance bar) — daemon down / slow / 500 must NEVER throw and
//      must inject nothing / skip capture. A stuck daemon cannot stall Claude Code.
//
// Every daemon call is exercised through an injected fetch (no real sockets); the
// transcript reader is injected too, so these tests are hermetic and fast.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  extractLastTurn,
  handleEvent,
  runStop,
  runUserPromptSubmit,
} from '../../src/hooks/claude-code-adapter.ts'
import { runStop as runCodexStop } from '../../src/hooks/codex-adapter.ts'

interface FetchCall {
  url: string
  body: Record<string, unknown> | undefined
}

/** A fake fetch that records calls and replies with a fixed { ok, json }. No sockets. */
function recordingFetch(reply: { ok: boolean; json: unknown }): {
  fetchImpl: typeof fetch
  calls: FetchCall[]
} {
  const calls: FetchCall[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const bodyStr = typeof init?.body === 'string' ? init.body : undefined
    calls.push({
      url: String(input),
      body: bodyStr ? (JSON.parse(bodyStr) as Record<string, unknown>) : undefined,
    })
    return { ok: reply.ok, json: async () => reply.json } as Response
  }) as typeof fetch
  return { fetchImpl, calls }
}

/** A fake fetch that simulates the daemon being down (connection refused). */
const downFetch = (async () => {
  throw new Error('connect ECONNREFUSED 127.0.0.1:4101')
}) as typeof fetch

/** A fake fetch that never resolves until aborted — simulates a hung/slow daemon. */
const hangingFetch = ((_input: string | URL | Request, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
  })) as typeof fetch

const TRANSCRIPT = [
  JSON.stringify({ type: 'mode', mode: 'normal' }),
  // Meta caveat record — must be skipped, never treated as the user prompt.
  JSON.stringify({
    type: 'user',
    isMeta: true,
    message: { role: 'user', content: '<local-command-caveat>Caveat...</local-command-caveat>' },
  }),
  JSON.stringify({
    type: 'user',
    message: { role: 'user', content: 'How do I configure the retry backoff?' },
  }),
  // Assistant turn with thinking + tool_use only — yields no text on its own.
  JSON.stringify({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'let me check' },
        { type: 'tool_use', name: 'Read', input: {} },
      ],
    },
  }),
  // Tool result delivered as a user record — must be skipped (not a real prompt).
  JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', content: 'file contents here' }] },
  }),
  JSON.stringify({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'Set client.retry.backoffMs to an exponential schedule.' }],
    },
  }),
].join('\n')

describe('extractLastTurn', () => {
  it('pairs the last real user prompt with the assistant final reply (payload wins)', () => {
    const turn = extractLastTurn(
      TRANSCRIPT,
      'Set client.retry.backoffMs to an exponential schedule.',
    )
    expect(turn).not.toBeNull()
    expect(turn?.user).toBe('How do I configure the retry backoff?')
    expect(turn?.assistant).toContain('backoffMs')
  })

  it('falls back to last assistant text in transcript when no payload message', () => {
    const turn = extractLastTurn(TRANSCRIPT, '')
    expect(turn?.assistant).toBe('Set client.retry.backoffMs to an exponential schedule.')
  })

  it('skips isMeta and isSidechain records', () => {
    const raw = [
      JSON.stringify({ type: 'user', isMeta: true, message: { role: 'user', content: 'meta' } }),
      JSON.stringify({
        type: 'user',
        isSidechain: true,
        message: { role: 'user', content: 'subagent' },
      }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'real prompt' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'answer' } }),
    ].join('\n')
    const turn = extractLastTurn(raw, '')
    expect(turn?.user).toBe('real prompt')
  })

  it('strips injected dhakira_context / system-reminder so recall is not re-ingested', () => {
    const raw = [
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content:
            '<system-reminder><dhakira_context>old memory</dhakira_context></system-reminder>What is the cache policy?',
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: 'We version it.' },
      }),
    ].join('\n')
    const turn = extractLastTurn(raw, '')
    expect(turn?.user).toBe('What is the cache policy?')
    expect(turn?.user).not.toContain('old memory')
  })

  it('returns null when there is no user or no assistant turn', () => {
    expect(extractLastTurn('', '')).toBeNull()
    expect(
      extractLastTurn(
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }),
        '',
      ),
    ).toBeNull()
  })
})

describe('runUserPromptSubmit — recall + inject', () => {
  it('injects daemon text as additionalContext and sends the verified payload', async () => {
    const { fetchImpl, calls } = recordingFetch({
      ok: true,
      json: { text: '<dhakira_context>remembered</dhakira_context>', turnCount: 2, projectId: 'p' },
    })
    const out = await runUserPromptSubmit(
      { prompt: 'how does auth work?', cwd: '/home/me/proj', hook_event_name: 'UserPromptSubmit' },
      { fetchImpl, baseUrl: 'http://127.0.0.1:4101' },
    )

    expect(out).toEqual({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: '<dhakira_context>remembered</dhakira_context>',
      },
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('http://127.0.0.1:4101/api/recall')
    expect(calls[0]?.body).toMatchObject({
      query: 'how does auth work?',
      tool: 'claude-code',
      cwd: '/home/me/proj',
    })
  })

  it('returns null (inject nothing) when the daemon has no memory', async () => {
    const { fetchImpl } = recordingFetch({
      ok: true,
      json: { text: null, turnCount: 0, projectId: 'global' },
    })
    const out = await runUserPromptSubmit({ prompt: 'hi' }, { fetchImpl })
    expect(out).toBeNull()
  })

  it('returns null without calling the daemon when the prompt is empty', async () => {
    const { fetchImpl, calls } = recordingFetch({ ok: true, json: { text: 'x' } })
    const out = await runUserPromptSubmit({ prompt: '   ' }, { fetchImpl })
    expect(out).toBeNull()
    expect(calls).toHaveLength(0)
  })

  it('FAIL-OPEN: daemon DOWN → returns null, does not throw', async () => {
    const out = await runUserPromptSubmit({ prompt: 'hello' }, { fetchImpl: downFetch })
    expect(out).toBeNull()
  })

  it('FAIL-OPEN: daemon SLOW (hang) → aborts on timeout and returns null', async () => {
    const out = await runUserPromptSubmit(
      { prompt: 'hello' },
      { fetchImpl: hangingFetch, timeoutMs: 20 },
    )
    expect(out).toBeNull()
  })

  it('FAIL-OPEN: daemon 500 → returns null', async () => {
    const { fetchImpl } = recordingFetch({ ok: false, json: {} })
    const out = await runUserPromptSubmit({ prompt: 'hello' }, { fetchImpl })
    expect(out).toBeNull()
  })
})

describe('runStop — transcript → ingest', () => {
  it('posts the just-finished turn with the verified ingest payload', async () => {
    const { fetchImpl, calls } = recordingFetch({ ok: true, json: { ok: true, captured: true } })
    const outcome = await runStop(
      {
        transcript_path: '/tmp/session.jsonl',
        cwd: '/home/me/proj',
        last_assistant_message: 'Set client.retry.backoffMs to an exponential schedule.',
        hook_event_name: 'Stop',
      },
      { fetchImpl, readTranscript: () => TRANSCRIPT },
    )

    expect(outcome.posted).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toContain('/api/ingest')
    expect(calls[0]?.body).toMatchObject({ tool: 'claude-code', cwd: '/home/me/proj' })
    const messages = calls[0]?.body?.messages as Array<{ role: string; content: string }>
    expect(messages).toHaveLength(2)
    expect(messages[0]).toMatchObject({
      role: 'user',
      content: 'How do I configure the retry backoff?',
    })
    expect(messages[1]?.role).toBe('assistant')
  })

  it('skips capture (no post) when the transcript has no extractable turn', async () => {
    const { fetchImpl, calls } = recordingFetch({ ok: true, json: {} })
    const outcome = await runStop(
      { transcript_path: '/tmp/session.jsonl' },
      { fetchImpl, readTranscript: () => '' },
    )
    expect(outcome.posted).toBe(false)
    expect(calls).toHaveLength(0)
  })

  it('skips capture when no transcript_path is provided', async () => {
    const { fetchImpl, calls } = recordingFetch({ ok: true, json: {} })
    const outcome = await runStop({}, { fetchImpl })
    expect(outcome.posted).toBe(false)
    expect(calls).toHaveLength(0)
  })

  it('FAIL-OPEN: daemon DOWN during ingest → no throw, posted false', async () => {
    const outcome = await runStop(
      {
        transcript_path: '/tmp/session.jsonl',
        last_assistant_message: 'Set client.retry.backoffMs to an exponential schedule.',
      },
      { fetchImpl: downFetch, readTranscript: () => TRANSCRIPT },
    )
    expect(outcome.posted).toBe(false)
  })

  it('forwards the hook payload session_id (documented common field) so the daemon can group turns (D1)', async () => {
    const { fetchImpl, calls } = recordingFetch({ ok: true, json: { ok: true, captured: true } })
    await runStop(
      {
        session_id: 'abc123',
        transcript_path: '/tmp/session.jsonl',
        cwd: '/home/me/proj',
        last_assistant_message: 'Set client.retry.backoffMs to an exponential schedule.',
        hook_event_name: 'Stop',
      },
      { fetchImpl, readTranscript: () => TRANSCRIPT },
    )
    expect(calls[0]?.body).toMatchObject({ tool: 'claude-code', sessionId: 'abc123' })
  })

  it('omits sessionId when the payload has none (older payloads keep working)', async () => {
    const { fetchImpl, calls } = recordingFetch({ ok: true, json: { ok: true, captured: true } })
    await runStop(
      {
        transcript_path: '/tmp/session.jsonl',
        last_assistant_message: 'Set client.retry.backoffMs to an exponential schedule.',
      },
      { fetchImpl, readTranscript: () => TRANSCRIPT },
    )
    expect(calls[0]?.body).not.toHaveProperty('sessionId')
  })
})

describe('handleEvent — stdout dispatch', () => {
  it('UserPromptSubmit success → JSON string for stdout', async () => {
    const { fetchImpl } = recordingFetch({ ok: true, json: { text: 'mem' } })
    const out = await handleEvent('UserPromptSubmit', { prompt: 'q' }, { fetchImpl })
    expect(JSON.parse(out)).toMatchObject({
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'mem' },
    })
  })

  it('UserPromptSubmit with daemon down → empty string (inject nothing)', async () => {
    const out = await handleEvent('UserPromptSubmit', { prompt: 'q' }, { fetchImpl: downFetch })
    expect(out).toBe('')
  })

  it('Stop always returns empty string (let Claude stop)', async () => {
    const { fetchImpl } = recordingFetch({ ok: true, json: { ok: true } })
    const out = await handleEvent(
      'Stop',
      { transcript_path: '/tmp/s.jsonl', last_assistant_message: 'a' },
      { fetchImpl, readTranscript: () => TRANSCRIPT },
    )
    expect(out).toBe('')
  })

  it('unknown event → empty string', async () => {
    const out = await handleEvent('SessionStart', {})
    expect(out).toBe('')
  })
})

describe('Claude capture correctness regressions', () => {
  it.each([
    { ok: false, json: { ok: true } },
    { ok: true, json: null },
    { ok: true, json: { ok: false } },
    { ok: true, json: {} },
  ])('does not acknowledge failed or malformed ingest: %j', async (reply) => {
    const { fetchImpl, calls } = recordingFetch(reply)
    const outcome = await runStop(
      { transcript_path: '/tmp/s.jsonl' },
      { fetchImpl, readTranscript: () => TRANSCRIPT },
    )
    expect(calls).toHaveLength(1)
    expect(outcome.posted).toBe(false)
  })

  it('separates transport acknowledgment from capture and index state', async () => {
    const { fetchImpl } = recordingFetch({
      ok: true,
      json: { ok: true, captured: false, durable: false, indexed: false, reason: 'incognito' },
    })
    const outcome = await runStop(
      { transcript_path: '/tmp/s.jsonl' },
      { fetchImpl, readTranscript: () => TRANSCRIPT },
    )
    expect(outcome).toMatchObject({
      posted: true,
      captured: false,
      durable: false,
      indexed: false,
      reason: 'incognito',
    })
  })

  it('rejects an answer from Stop that is not in the latest completed transcript turn', async () => {
    const { fetchImpl, calls } = recordingFetch({ ok: true, json: { ok: true } })
    expect(extractLastTurn(TRANSCRIPT, 'new answer not yet written')).toBeNull()
    const result = await runStop(
      { transcript_path: '/tmp/s.jsonl', last_assistant_message: 'new answer not yet written' },
      { fetchImpl, readTranscript: () => TRANSCRIPT },
    )
    expect(result).toEqual({ posted: false, reason: 'no_turn' })
    expect(calls).toHaveLength(0)
  })

  it('does not pair the latest unanswered user with a previous assistant response', () => {
    const raw =
      TRANSCRIPT +
      '\n' +
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'new prompt' } })
    expect(extractLastTurn(raw)).toBeNull()
    expect(extractLastTurn(raw, 'new answer not yet written')).toBeNull()
  })

  it('preserves native UUID/session identity and rejects a different source session', async () => {
    const raw = [
      {
        type: 'user',
        uuid: 'user-uuid',
        sessionId: 'native-session',
        message: { role: 'user', content: 'prompt' },
      },
      {
        type: 'assistant',
        uuid: 'assistant-uuid',
        sessionId: 'native-session',
        message: { role: 'assistant', content: 'answer' },
      },
    ]
      .map((record) => JSON.stringify(record))
      .join('\n')
    expect(extractLastTurn(raw)).toMatchObject({ sessionId: 'native-session', turnId: 'user-uuid' })
    expect(extractLastTurn(raw, 'answer', { sessionId: 'other-session' })).toBeNull()
    const { fetchImpl, calls } = recordingFetch({ ok: true, json: { ok: true, captured: true } })
    await runStop({ transcript_path: '/tmp/s.jsonl' }, { fetchImpl, readTranscript: () => raw })
    await runStop({ transcript_path: '/tmp/s.jsonl' }, { fetchImpl, readTranscript: () => raw })
    expect(calls[0]?.body).toMatchObject({ sessionId: 'native-session', turnId: 'user-uuid' })
    expect(calls[0]?.body).toEqual(calls[1]?.body)
  })

  it('legacy transcript retries get a stable path/position key, not content-only deduplication', async () => {
    const { fetchImpl, calls } = recordingFetch({ ok: true, json: { ok: true } })
    for (const raw of [
      TRANSCRIPT,
      `${TRANSCRIPT}\n${JSON.stringify({ type: 'progress' })}`,
      `${TRANSCRIPT}\n${TRANSCRIPT}`,
    ]) {
      await runStop({ transcript_path: '/tmp/s.jsonl' }, { fetchImpl, readTranscript: () => raw })
    }
    expect(calls[0]?.body?.eventId).toMatch(/^transcript_[a-f0-9]{64}$/)
    expect(calls[0]?.body?.eventId).toBe(calls[1]?.body?.eventId)
    expect(calls[0]?.body?.eventId).not.toBe(calls[2]?.body?.eventId)
  })

  it('ignores malformed JSON scalars without crashing the parser', () => {
    expect(extractLastTurn(`null\n[]\n42\n"string"\n${TRANSCRIPT}`)).not.toBeNull()
  })

  it('keeps the 1500ms timeout ceiling even if a caller requests a longer wait', async () => {
    const timer = vi.spyOn(globalThis, 'setTimeout')
    const { fetchImpl } = recordingFetch({ ok: true, json: { ok: true } })
    try {
      await runStop(
        { transcript_path: '/tmp/s.jsonl' },
        { fetchImpl, readTranscript: () => TRANSCRIPT, timeoutMs: 60_000 },
      )
      expect(timer).toHaveBeenCalledWith(expect.any(Function), 1500)
    } finally {
      timer.mockRestore()
    }
  })

  it('treats an image-only user as a boundary instead of pairing its answer with an old prompt', () => {
    const raw = [
      TRANSCRIPT,
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'image', source: {} }] },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: 'new image answer' },
      }),
    ].join('\n')
    expect(extractLastTurn(raw, 'new image answer')).toBeNull()
  })
})

describe('Claude Stop — one bounded transcript flush recheck', () => {
  const payload = {
    hook_event_name: 'Stop',
    stop_hook_active: false,
    transcript_path: '/synthetic/stop.jsonl',
    session_id: 'session',
    last_assistant_message: 'The decision is Iris.',
  }
  const user = {
    type: 'user',
    sessionId: 'session',
    uuid: 'prompt-id',
    parentUuid: null,
    isSidechain: false,
    message: { role: 'user', content: 'Which queue?' },
  }
  const reply = {
    type: 'assistant',
    sessionId: 'session',
    uuid: 'reply-id',
    parentUuid: 'prompt-id',
    isSidechain: false,
    message: {
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: payload.last_assistant_message }],
    },
  }
  const line = (row: unknown) => `${JSON.stringify(row)}\n`
  const first = line(user)
  const complete = first + line(reply)
  const snapshots = (before = first, after = complete) =>
    vi.fn((_path: string) => after).mockReturnValueOnce(before)

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('recovers a directly linked final reply once, with the original prompt identity', async () => {
    const { fetchImpl, calls } = recordingFetch({ ok: true, json: { ok: true, captured: true } })
    const readTranscript = snapshots()
    const result = runStop(payload, { fetchImpl, readTranscript })
    await vi.advanceTimersByTimeAsync(49)
    expect(readTranscript).toHaveBeenCalledTimes(1)
    expect(calls).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toMatchObject({ posted: true, captured: true })
    expect(readTranscript.mock.calls).toEqual([
      [payload.transcript_path],
      [payload.transcript_path],
    ])
    expect(calls).toHaveLength(1)
    expect(calls[0]?.body).toEqual({
      tool: 'claude-code',
      sessionId: 'session',
      turnId: 'prompt-id',
      messages: [user.message, { role: 'assistant', content: payload.last_assistant_message }],
    })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('sends an already complete Claude pair immediately and does not recheck Codex', async () => {
    const { fetchImpl, calls } = recordingFetch({ ok: true, json: { ok: true } })
    const readTranscript = snapshots(complete)
    expect((await runStop(payload, { fetchImpl, readTranscript })).posted).toBe(true)
    expect(readTranscript).toHaveBeenCalledTimes(1)
    const rollout = line({
      type: 'event_msg',
      payload: { type: 'user_message', message: 'Which queue?' },
    })
    const readCodex = snapshots(
      rollout,
      rollout +
        line({
          type: 'response_item',
          payload: { type: 'message', role: 'assistant', content: payload.last_assistant_message },
        }),
    )
    expect(
      await runCodexStop(
        { ...payload, turn_id: 'turn-one' },
        { fetchImpl, readTranscript: readCodex },
      ),
    ).toEqual({ posted: false, reason: 'no_turn' })
    expect(readCodex).toHaveBeenCalledTimes(1)
    expect(calls).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    ['unflushed forever', first],
    ['truncated transcript', line(reply)],
    ['truncated final row', complete.slice(0, -1)],
    [
      'same UUID, changed prompt',
      line({ ...user, message: { role: 'user', content: 'Other?' } }) + line(reply),
    ],
    [
      'new prompt, identical text',
      line({ ...user, uuid: 'new' }) + line({ ...reply, parentUuid: 'new' }),
    ],
    ['new user before answer', first + line({ ...user, uuid: 'other' }) + line(reply)],
    [
      'mismatch then later match',
      first + line({ ...reply, message: { ...reply.message, content: 'Other.' } }) + line(reply),
    ],
    ['second answer', complete + line({ ...reply, uuid: 'later' })],
    ['wrong answer', first + line({ ...reply, message: { ...reply.message, content: 'No.' } })],
    ['wrong parent', first + line({ ...reply, parentUuid: 'other' })],
    ['wrong session', first + line({ ...reply, sessionId: 'other' })],
    ['missing parent', first + line({ ...reply, parentUuid: undefined })],
    ['missing answer ID', first + line({ ...reply, uuid: undefined })],
    ['reused ID', first + line({ ...reply, uuid: user.uuid })],
    ['conflicting native turn', first + line({ ...reply, turn_id: 'another-turn' })],
    ['sidechain', first + line({ ...reply, isSidechain: true })],
    [
      'not final',
      first + line({ ...reply, message: { ...reply.message, stop_reason: 'tool_use' } }),
    ],
    ['oversized snapshot', first + line({ ...reply, padding: 'x'.repeat(128 * 1024) })],
  ])('does not POST or poll again on %s', async (_name, after) => {
    const { fetchImpl, calls } = recordingFetch({ ok: true, json: { ok: true } })
    const readTranscript = snapshots(first, after)
    const result = runStop(payload, { fetchImpl, readTranscript })
    await vi.runAllTimersAsync()
    expect(await result).toEqual({ posted: false, reason: 'no_turn' })
    expect(readTranscript).toHaveBeenCalledTimes(2)
    expect(calls).toHaveLength(0)
  })

  it.each([
    {
      name: 'old mismatched answer',
      raw: first + line({ ...reply, message: { ...reply.message, content: 'Other.' } }),
    },
    { name: 'ambiguous history', raw: complete + first },
    { name: 'truncated prefix', raw: first.slice(0, -1) },
    { name: 'missing UUID', raw: line({ ...user, uuid: undefined }) },
    { name: 'missing source session', raw: line({ ...user, sessionId: undefined }) },
    { name: 'missing main-chain indicator', raw: line({ ...user, isSidechain: undefined }) },
    { name: 'duplicate identity key', raw: first.replace('"uuid":', '"uuid":"other","uuid":') },
    { name: 'not a root', raw: line({ ...user, parentUuid: 'previous' }) },
    { name: 'missing Stop session', event: { session_id: '' } },
    { name: 'wrong Stop session', event: { session_id: 'other' } },
    { name: 'missing Stop text', event: { last_assistant_message: ' ' } },
    { name: 'subagent', event: { agent_id: 'subagent' } },
    { name: 'continuation', event: { stop_hook_active: true } },
  ])('never retries an ineligible first snapshot: $name', async ({ raw, event }) => {
    const { fetchImpl, calls } = recordingFetch({ ok: true, json: { ok: true } })
    const readTranscript = snapshots(raw)
    const result = runStop({ ...payload, ...event }, { fetchImpl, readTranscript })
    await vi.runAllTimersAsync()
    expect(await result).toEqual({ posted: false, reason: 'no_turn' })
    expect(readTranscript).toHaveBeenCalledTimes(1)
    expect(calls).toHaveLength(0)
  })

  it('does not retry a rejected POST and remains silent on recheck errors', async () => {
    const { fetchImpl, calls } = recordingFetch({ ok: false, json: {} })
    const rejected = runStop(payload, { fetchImpl, readTranscript: snapshots() })
    await vi.runAllTimersAsync()
    expect((await rejected).posted).toBe(false)
    expect(calls).toHaveLength(1)
    const readTranscript = snapshots().mockImplementationOnce(() => {
      throw new Error('read')
    })
    const silent = handleEvent('Stop', payload, { fetchImpl, readTranscript })
    await vi.runAllTimersAsync()
    expect(await silent).toBe('')
    expect(readTranscript).toHaveBeenCalledTimes(2)
    expect(calls).toHaveLength(1)
  })

  it('skips the wait if the first read leaves only 50 ms', async () => {
    const readTranscript = vi.fn(() => {
      vi.advanceTimersByTime(20)
      return first
    })
    const fetchImpl = vi.fn(downFetch)
    const result = runStop(payload, { fetchImpl, readTranscript, timeoutMs: 70 })
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(await result).toEqual({ posted: false, reason: 'no_turn' })
    expect(readTranscript).toHaveBeenCalledTimes(1)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('does not POST if the second read uses the remaining budget', async () => {
    const readTranscript = snapshots().mockImplementationOnce(() => {
      vi.advanceTimersByTime(20)
      return complete
    })
    const fetchImpl = vi.fn(downFetch)
    const result = runStop(payload, { fetchImpl, readTranscript, timeoutMs: 70 })
    await vi.runAllTimersAsync()
    expect((await result).posted).toBe(false)
    expect(readTranscript).toHaveBeenCalledTimes(2)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('still returns silently at the deadline when the response ignores cancellation', async () => {
    const fetchImpl = vi.fn(() => new Promise<Response>(() => {}))
    const result = handleEvent('Stop', payload, {
      fetchImpl,
      readTranscript: snapshots(),
      timeoutMs: 70,
    })
    await vi.advanceTimersByTimeAsync(70)
    expect(await result).toBe('')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('charges the wait against the same capped 1500 ms abort, never a fresh POST timer', async () => {
    const fetchImpl = vi.fn(hangingFetch)
    const result = runStop(payload, { fetchImpl, readTranscript: snapshots(), timeoutMs: 60_000 })
    await vi.advanceTimersByTimeAsync(1499)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const signal = fetchImpl.mock.calls[0]?.[1]?.signal
    expect(signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(signal?.aborted).toBe(true)
    expect(await result).toEqual({ posted: false, reason: 'error' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('Claude explicit native turn identity', () => {
  const question = 'This is the first user question'
  const answer = 'This answers another turn'

  function pair(
    userIdentity: Record<string, string | undefined>,
    assistantIdentity: Record<string, string | undefined>,
  ): string {
    return [
      {
        type: 'user',
        sessionId: 's',
        ...userIdentity,
        message: { role: 'user', content: question },
      },
      {
        type: 'assistant',
        sessionId: 's',
        ...assistantIdentity,
        message: { role: 'assistant', content: answer },
      },
    ]
      .map((record) => JSON.stringify(record))
      .join('\n')
  }

  it.each([
    { userKey: 'turn_id', assistantKey: 'turn_id' },
    { userKey: 'turnId', assistantKey: 'turnId' },
    { userKey: 'turn_id', assistantKey: 'turnId' },
    { userKey: 'turnId', assistantKey: 'turn_id' },
  ])('rejects conflicting explicit $userKey/$assistantKey even when Stop text matches', ({
    userKey,
    assistantKey,
  }) => {
    // R5 review counterexample: same session and corroborating text are not
    // sufficient when the paired records explicitly identify different turns.
    const raw = pair({ [userKey]: 'turn-one' }, { [assistantKey]: 'turn-two' })
    expect(extractLastTurn(raw, answer, { sessionId: 's', turnId: 'turn-one' })).toBeNull()
    expect(extractLastTurn(raw, answer)).toBeNull()
    expect(extractLastTurn(raw)).toBeNull()
  })

  it('does not post or emit stdout for conflicting native turns', async () => {
    const raw = pair({ turn_id: 'turn-one' }, { turn_id: 'turn-two' })
    const { fetchImpl, calls } = recordingFetch({ ok: true, json: { ok: true, captured: true } })
    const payload = {
      transcript_path: '/tmp/s.jsonl',
      session_id: 's',
      turn_id: 'turn-one',
      last_assistant_message: answer,
    }
    const options = { fetchImpl, readTranscript: () => raw }
    expect(await runStop(payload, options)).toEqual({ posted: false, reason: 'no_turn' })
    expect(await handleEvent('Stop', payload, options)).toBe('')
    expect(calls).toHaveLength(0)
  })

  it.each([
    { userKey: 'turn_id', assistantKey: 'turn_id' },
    { userKey: 'turnId', assistantKey: 'turnId' },
    { userKey: 'turn_id', assistantKey: 'turnId' },
    { userKey: 'turnId', assistantKey: 'turn_id' },
  ])('keeps matching $userKey/$assistantKey with distinct message UUIDs', async ({
    userKey,
    assistantKey,
  }) => {
    const raw = pair(
      { [userKey]: 'turn-one', uuid: 'user-message-uuid' },
      { [assistantKey]: 'turn-one', uuid: 'assistant-message-uuid' },
    )
    expect(extractLastTurn(raw, answer, { sessionId: 's', turnId: 'turn-one' })).toEqual({
      user: question,
      assistant: answer,
      sessionId: 's',
      turnId: 'turn-one',
      sourcePosition: 0,
    })
    const { fetchImpl, calls } = recordingFetch({ ok: true, json: { ok: true, captured: true } })
    expect(
      (await runStop({ transcript_path: '/tmp/s.jsonl' }, { fetchImpl, readTranscript: () => raw }))
        .posted,
    ).toBe(true)
    expect(calls[0]?.body).toMatchObject({ sessionId: 's', turnId: 'turn-one' })
  })

  it.each([
    {
      label: 'neither native ID',
      user: { uuid: 'user-uuid' },
      assistant: { uuid: 'assistant-uuid' },
      expected: 'user-uuid',
    },
    {
      label: 'user native ID only',
      user: { turn_id: 'turn-one', uuid: 'user-uuid' },
      assistant: { uuid: 'assistant-uuid' },
      expected: 'turn-one',
    },
    {
      label: 'assistant native ID only',
      user: { uuid: 'user-uuid' },
      assistant: { turn_id: 'turn-two', uuid: 'assistant-uuid' },
      expected: 'user-uuid',
    },
  ])('does not compare message UUIDs as native turns: $label', ({ user, assistant, expected }) => {
    const raw = pair(user, assistant)
    expect(extractLastTurn(raw, answer)).toEqual({
      user: question,
      assistant: answer,
      sessionId: 's',
      turnId: expected,
      sourcePosition: 0,
    })
  })

  it.each([
    true,
    false,
  ])('keeps tool continuations and final answer identity (native ID present: %s)', (hasNativeId) => {
    const nativeIdentity = hasNativeId ? { turn_id: 'turn-one' } : {}
    const raw = [
      {
        type: 'user',
        sessionId: 's',
        ...nativeIdentity,
        uuid: 'user-uuid',
        message: { role: 'user', content: question },
      },
      {
        type: 'assistant',
        sessionId: 's',
        ...nativeIdentity,
        uuid: 'tool-call-uuid',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Checking the file first.' },
            { type: 'tool_use', id: 'call-one', name: 'Read', input: {} },
          ],
        },
      },
      {
        type: 'user',
        sessionId: 's',
        ...nativeIdentity,
        uuid: 'tool-result-uuid',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call-one', content: 'Synthetic file result.' },
          ],
        },
      },
      {
        type: 'assistant',
        sessionId: 's',
        ...nativeIdentity,
        uuid: 'final-message-uuid',
        message: { role: 'assistant', content: answer },
      },
    ]
      .map((record) => JSON.stringify(record))
      .join('\n')
    expect(extractLastTurn(raw, answer)).toEqual({
      user: question,
      assistant: answer,
      sessionId: 's',
      turnId: hasNativeId ? 'turn-one' : 'user-uuid',
      sourcePosition: 0,
    })
  })

  it('rejects a conflicting final assistant instead of falling back to an older matching answer', () => {
    const raw = [
      pair({ turn_id: 'turn-one' }, { turn_id: 'turn-one' }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 's',
        turn_id: 'turn-two',
        message: { role: 'assistant', content: answer },
      }),
    ].join('\n')
    expect(extractLastTurn(raw, answer, { sessionId: 's', turnId: 'turn-one' })).toBeNull()
  })
})
