// CP2 tests for the ingest verb.
//
// The central assertion (the judges' trap): hygiene ACTUALLY runs. We don't just
// check "something got captured" — we prove classify gates (a skippable trace is
// dropped with NOTHING written) and sanitize runs (a <system-reminder> never
// reaches disk). We also confirm the ingest→extraction path flows through
// cleanSessionContent (the SUGGESTION poison filter), incognito is honored, the
// projectId ladder works, and malformed bodies fail safe at the HTTP edge.

import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parse } from 'yaml'

// These tests are about the INGEST verb. ingestTrace fire-and-forgets the Layer-2
// auto-trigger after every capture; since v0.3.1 hook captures actually reach
// extraction, so the 10th capture in this file would start a real runExtraction
// (external LLM call with the fixture key, background writes racing the tmpdir
// cleanup). Keep it inert here — the trigger → extraction path has its own
// end-to-end coverage in test/integration/hook-to-extraction.test.ts.
vi.mock('../src/extraction/trigger.js', () => ({
  maybeTriggerExtraction: vi.fn().mockResolvedValue(undefined),
}))

import type { WalletConfig } from '../src/config/schema.ts'
import { createApiHandler } from '../src/dashboard/api.ts'
import { cleanSessionContent } from '../src/extraction/session-reconstructor.ts'
import { maybeTriggerExtraction } from '../src/extraction/trigger.ts'
import { ingestTrace, normalizeSessionId } from '../src/ingest.ts'
import type { NormalizedMessage } from '../src/proxy/types.ts'
import { createWalletStore } from '../src/retrieval/store.ts'
import { resolveProjectId } from '../src/store/project.ts'

function makeConfig(walletDir: string, incognito = false): WalletConfig {
  return {
    walletDir,
    proxy: { port: 0, host: '127.0.0.1' },
    dashboard: { port: 0, host: '127.0.0.1' },
    tools: [],
    capture: { pipelineVersion: 'v2', debug: false },
    extraction: {
      schedule: '0 2 * * *',
      model: 'gpt-4o-mini',
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com/v1',
    },
    retrieval: { modelsResident: true },
    injection: { maxTokens: 1800, minRelevanceScore: 0.3, recencyBoost: 0.3, maxTurns: 8 },
    incognito,
  }
}

async function readDirMd(walletDir: string, sub: string): Promise<string[]> {
  try {
    const entries = (await readdir(join(walletDir, sub), { recursive: true })) as string[]
    const files = entries.filter((f) => f.endsWith('.md'))
    return await Promise.all(files.map((f) => readFile(join(walletDir, sub, f), 'utf8')))
  } catch {
    return []
  }
}
const readConversations = (w: string) => readDirMd(w, 'conversations')
const readTurns = (w: string) => readDirMd(w, 'turns')

const realConversation: NormalizedMessage[] = [
  { role: 'user', content: 'How do I configure the retry backoff in our http client?' },
  {
    role: 'assistant',
    content: 'Set client.retry.backoffMs to an exponential schedule; we cap it at 30s in config.',
  },
]

describe('ingestTrace — generic hygiene chain', () => {
  let walletDir: string
  let store: QMDStore

  beforeEach(async () => {
    walletDir = await mkdtemp(join(tmpdir(), 'mw-ingest-'))
    const res = await createWalletStore(walletDir)
    if (!res.ok) throw res.error
    store = res.value
  })

  afterEach(async () => {
    try {
      await store.close()
    } catch {
      // already closed
    }
    await rm(walletDir, { recursive: true, force: true })
  })

  it('captures a normal conversation through the full chain (conversation + turns written)', async () => {
    const result = await ingestTrace(
      { store, config: makeConfig(walletDir) },
      { messages: realConversation, tool: 'claude-code' },
    )

    expect(result.ok).toBe(true)
    expect(result.captured).toBe(true)
    expect(result.turnPairs).toBeGreaterThanOrEqual(1)
    expect(result.projectId).toBe('global')
    expect(await readConversations(walletDir)).toHaveLength(1)
    expect((await readTurns(walletDir)).length).toBeGreaterThanOrEqual(1)
  })

  it('CLASSIFY runs (not bypassed): a [SUGGESTION MODE] first turn is skipped, NOTHING written', async () => {
    const result = await ingestTrace(
      { store, config: makeConfig(walletDir) },
      {
        messages: [
          { role: 'user', content: '[SUGGESTION MODE: complete the function signature]' },
          { role: 'assistant', content: 'function add(a: number, b: number): number' },
        ],
        tool: 'claude-code',
      },
    )

    expect(result.captured).toBe(false)
    expect(result.turnPairs).toBe(0)
    expect(result.reason).toBe('classified_skip:tool_internal_autocomplete')
    // The anti-bypass proof: the classify gate fired BEFORE any disk write.
    expect(await readConversations(walletDir)).toHaveLength(0)
    expect(await readTurns(walletDir)).toHaveLength(0)
  })

  it('SANITIZE runs (not bypassed): <system-reminder> never reaches disk', async () => {
    const result = await ingestTrace(
      { store, config: makeConfig(walletDir) },
      {
        messages: [
          {
            role: 'user',
            content:
              '<system-reminder>INTERNAL_SECRET_TOKEN</system-reminder>What does the auth middleware do?',
          },
          {
            role: 'assistant',
            content: 'It validates the bearer token and attaches req.user before the handler runs.',
          },
        ],
        tool: 'claude-code',
      },
    )

    expect(result.captured).toBe(true)
    const all = [...(await readConversations(walletDir)), ...(await readTurns(walletDir))].join(
      '\n',
    )
    expect(all).not.toContain('INTERNAL_SECRET_TOKEN')
    expect(all).not.toContain('system-reminder')
    expect(all).toContain('auth middleware') // real content survived
  })

  it('ingest→extraction path flows through cleanSessionContent (SUGGESTION poison filter)', async () => {
    await ingestTrace(
      { store, config: makeConfig(walletDir) },
      {
        messages: [
          { role: 'user', content: 'Real question: how is the cache invalidated?' },
          {
            role: 'assistant',
            content: 'We bump a version key; readers compare versions and refetch on mismatch.',
          },
          { role: 'user', content: '[SUGGESTION MODE: invalidate cache on write]' },
          { role: 'assistant', content: 'cache.delete(key)' },
        ],
        tool: 'claude-code',
      },
    )

    const [conversation] = await readConversations(walletDir)
    expect(conversation).toBeDefined()
    // This is exactly what reconstructSessions feeds the poison filter at extraction.
    const cleaned = cleanSessionContent(conversation as string)
    expect(cleaned).toContain('how is the cache invalidated')
    expect(cleaned).not.toContain('[SUGGESTION MODE')
  })

  it('projectId ladder: an explicit CANONICAL id wins and passes through unchanged', async () => {
    const result = await ingestTrace(
      { store, config: makeConfig(walletDir) },
      { messages: realConversation, tool: 'claude-code', projectId: 'git:github.com/acme/widgets' },
    )
    expect(result.projectId).toBe('git:github.com/acme/widgets')
  })

  it('projectId ladder (D12): an explicit human TAG is canonicalized to explicit:<slug>, identical to the proxy header path', async () => {
    const result = await ingestTrace(
      { store, config: makeConfig(walletDir) },
      { messages: realConversation, tool: 'claude-code', projectId: 'My Payments App' },
    )
    expect(result.projectId).toBe('explicit:my-payments-app')
    expect(result.projectId).toBe(resolveProjectId({ explicitTag: 'My Payments App' }))
    // And it is what landed in the archive + turn frontmatter.
    const [conversation] = await readConversations(walletDir)
    expect(conversation).toContain('projectId: explicit:my-payments-app')
    const [turn] = await readTurns(walletDir)
    expect(turn).toContain('projectId: explicit:my-payments-app')
  })

  it('projectId ladder: resolves from cwd locally (folder id) with no explicit id', async () => {
    const result = await ingestTrace(
      { store, config: makeConfig(walletDir) },
      { messages: realConversation, tool: 'claude-code', cwd: walletDir },
    )
    expect(result.projectId.startsWith('folder:')).toBe(true)
  })

  it('empty message array is a graceful no-op (not an error)', async () => {
    const result = await ingestTrace(
      { store, config: makeConfig(walletDir) },
      { messages: [], tool: 'claude-code' },
    )
    expect(result.ok).toBe(true)
    expect(result.captured).toBe(false)
    expect(result.reason).toBe('empty_messages')
  })

  it('persists the hook session_id on the archive frontmatter (D1 grouping key), omitted when absent', async () => {
    await ingestTrace(
      { store, config: makeConfig(walletDir) },
      { messages: realConversation, tool: 'claude-code', sessionId: 'sess-42' },
    )
    await ingestTrace(
      { store, config: makeConfig(walletDir) },
      { messages: realConversation, tool: 'claude-code' },
    )
    const conversations = await readConversations(walletDir)
    expect(conversations).toHaveLength(2)
    const withId = conversations.filter((c) => c.includes('sessionId: sess-42'))
    expect(withId).toHaveLength(1)
    expect(conversations.filter((c) => /^sessionId:/m.test(c))).toHaveLength(1)
  })

  it('drops a session_id that could break YAML frontmatter instead of writing it', async () => {
    await ingestTrace(
      { store, config: makeConfig(walletDir) },
      { messages: realConversation, tool: 'claude-code', sessionId: 'evil\nincognito: true' },
    )
    const [conversation] = await readConversations(walletDir)
    expect(conversation).not.toMatch(/^sessionId:/m)
    expect(conversation).toContain('incognito: false')
    expect(normalizeSessionId('  ok-id_1.2:3  ')).toBe('ok-id_1.2:3')
    expect(normalizeSessionId('has space')).toBeUndefined()
    expect(normalizeSessionId('x'.repeat(129))).toBeUndefined()
    expect(normalizeSessionId(undefined)).toBeUndefined()
  })

  it('core incognito prevents project reads, capture and indexing without an HTTP adapter', async () => {
    const result = await ingestTrace(
      { store, config: makeConfig(walletDir, true) },
      {
        messages: realConversation,
        tool: 'claude-code',
        get cwd(): string {
          throw new Error('incognito must not inspect cwd')
        },
      },
    )
    expect(result).toMatchObject({
      ok: true,
      captured: false,
      durable: false,
      indexed: false,
      reason: 'incognito',
    })
    expect(await readConversations(walletDir)).toEqual([])
    expect(await readTurns(walletDir)).toEqual([])
  })

  it('parallel stable retries and a later-day retry keep one archive and turn with first timestamp', async () => {
    vi.mocked(maybeTriggerExtraction).mockClear()
    const deps = { store, config: makeConfig(walletDir) }
    const input = {
      messages: realConversation,
      tool: 'claude-code',
      sessionId: 'native-session',
      turnId: 'native-turn',
      eventId: 'native-event',
      timestamp: new Date('2026-01-01'),
    }
    const results = await Promise.all(Array.from({ length: 8 }, () => ingestTrace(deps, input)))
    expect(results.every((result) => result.ok && result.durable && result.indexed)).toBe(true)
    expect(new Set(results.map((result) => result.eventId)).size).toBe(1)
    const before = [...(await readConversations(walletDir)), ...(await readTurns(walletDir))]
    expect(before).toHaveLength(2)
    const replay = await ingestTrace(deps, { ...input, timestamp: new Date('2026-10-07') })
    expect(replay).toMatchObject({
      ok: true,
      durable: true,
      duplicate: true,
      turnPairs: 1,
      indexedTurnPairs: 1,
    })
    expect([...(await readConversations(walletDir)), ...(await readTurns(walletDir))]).toEqual(
      before,
    )
    const turn = parse((await readTurns(walletDir))[0]?.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '')
    expect(turn).toMatchObject({
      tool: 'claude-code',
      sourceSessionId: 'native-session',
      sourceTurnId: 'native-turn',
      sourceEventId: 'native-event',
      timestamp: '2026-01-01T00:00:00.000Z',
    })
    expect(turn.sessionId).toMatch(/^sess_[a-f0-9]{64}$/)
    expect((await store.searchLex('backoff', { collection: 'turns' })).length).toBe(1)
    // Standalone SDK capture leaves durable follow-up for an explicit owner-local
    // controller/startup; it must not create unregistered model work.
    expect(maybeTriggerExtraction).not.toHaveBeenCalled()
    expect(replay.followUp?.extraction).toBe('pending')
  })

  it('same vendor IDs from different tools stay distinct, and each tool keeps stable session grouping', async () => {
    const deps = { store, config: makeConfig(walletDir) }
    const input = {
      messages: realConversation,
      tool: 'claude-code',
      sessionId: 'same-session',
      turnId: 'same-turn',
    }
    const first = await ingestTrace(deps, input)
    const otherTool = await ingestTrace(deps, { ...input, tool: 'codex' })
    const nextTurn = await ingestTrace(deps, { ...input, turnId: 'next-turn' })
    expect(first.eventId).not.toBe(otherTool.eventId)
    expect(first.eventId).not.toBe(nextTurn.eventId)
    const turns = (await readTurns(walletDir)).map((body) =>
      parse(body.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? ''),
    )
    expect(turns).toHaveLength(3)
    const claude = turns.filter((turn) => turn.tool === 'claude-code')
    expect(claude[0].sessionId).toBe(claude[1].sessionId)
    expect(turns.find((turn) => turn.tool === 'codex').sessionId).not.toBe(claude[0].sessionId)
    expect(turns.every((turn) => turn.sourceSessionId === 'same-session')).toBe(true)
  })

  it('conflicting content or project under one source identity cannot overwrite or add evidence', async () => {
    const deps = { store, config: makeConfig(walletDir) }
    const input = { messages: realConversation, tool: 'codex', sessionId: 's', turnId: 't' }
    await ingestTrace(deps, input)
    const before = [...(await readConversations(walletDir)), ...(await readTurns(walletDir))]
    const conflict = await ingestTrace(deps, {
      ...input,
      messages: [
        realConversation[0],
        { role: 'assistant', content: 'A conflicting answer that must not replace the first one.' },
      ],
    })
    expect(conflict).toMatchObject({
      ok: false,
      captured: false,
      durable: false,
      reason: 'capture_identity_conflict',
    })
    const scopeConflict = await ingestTrace(deps, { ...input, projectId: 'other-project' })
    expect(scopeConflict.reason).toBe('capture_identity_conflict')
    expect([...(await readConversations(walletDir)), ...(await readTurns(walletDir))]).toEqual(
      before,
    )
  })

  it('archive write failure is not a successful capture and creates no turn', async () => {
    await rm(join(walletDir, 'conversations'), { recursive: true, force: true })
    await writeFile(join(walletDir, 'conversations'), 'blocked by synthetic file')
    const result = await ingestTrace(
      { store, config: makeConfig(walletDir) },
      { messages: realConversation, tool: 'codex', sessionId: 's', turnId: 't' },
    )
    expect(result).toMatchObject({
      ok: false,
      captured: false,
      durable: false,
      captureState: 'pending',
      reason: 'capture_incomplete',
    })
    expect(await readTurns(walletDir)).toEqual([])
  })

  it('partial turn failure is explicit and the same event repairs it without a duplicate archive', async () => {
    await rm(join(walletDir, 'turns'), { recursive: true, force: true })
    await writeFile(join(walletDir, 'turns'), 'blocked by synthetic file')
    const deps = { store, config: makeConfig(walletDir) }
    const input = { messages: realConversation, tool: 'codex', sessionId: 's', turnId: 't' }
    const failed = await ingestTrace(deps, input)
    expect(failed).toMatchObject({
      ok: false,
      captured: false, // retained partial bytes are not an accepted complete batch
      durable: false,
      captureState: 'pending',
      turnPairs: 0,
      reason: 'capture_incomplete',
    })
    const archive = await readConversations(walletDir)
    await rm(join(walletDir, 'turns'))
    const repaired = await ingestTrace(deps, input)
    expect(repaired).toMatchObject({
      ok: true,
      captured: true,
      durable: true,
      indexed: true,
      turnPairs: 1,
    })
    expect(await readConversations(walletDir)).toEqual(archive)
    expect(await readTurns(walletDir)).toHaveLength(1)
  })

  it('index failure latches the owner; a fresh legacy owner can explicitly retry the index', async () => {
    const failIndex = vi.spyOn(store.internal, 'insertContent').mockImplementation(() => {
      throw new Error('synthetic index unavailable while owner remains live')
    })
    const input = { messages: realConversation, tool: 'codex', sessionId: 's', turnId: 't' }
    const result = await ingestTrace({ store, config: makeConfig(walletDir) }, input)
    expect(result).toMatchObject({
      ok: true,
      captured: true,
      durable: true,
      indexed: false,
      indexedTurnPairs: 0,
      reason: 'index_registration_failed',
    })
    failIndex.mockRestore()
    const held = await ingestTrace({ store, config: makeConfig(walletDir) }, input)
    expect(held.captured).toBe(false)
    await store.close()
    const reopened = await createWalletStore(walletDir)
    if (!reopened.ok) throw reopened.error
    store = reopened.value
    const replay = await ingestTrace({ store, config: makeConfig(walletDir) }, input)
    expect(replay).toMatchObject({ ok: true, durable: true, indexed: true, duplicate: true })
    expect(await readConversations(walletDir)).toHaveLength(1)
    expect(await readTurns(walletDir)).toHaveLength(1)
  })

  it.each([
    { timestamp: new Date('invalid') },
    { eventId: 'x'.repeat(129) },
    { turnId: 'bad\nkey' },
    { tool: 'tool\nincognito: true' },
    { model: 'x'.repeat(257) },
    { projectId: 'git:repo/project\nincognito: true' },
    { projectId: 'folder:../outside' },
  ])('rejects invalid metadata at the exported boundary: %j', async (metadata) => {
    const result = await ingestTrace(
      { store, config: makeConfig(walletDir) },
      { messages: realConversation, tool: 'codex', ...metadata },
    )
    expect(result.ok).toBe(false)
    expect(result.captured).toBe(false)
    expect(await readConversations(walletDir)).toEqual([])
    expect(await readTurns(walletDir)).toEqual([])
  })

  it('quotes malicious model metadata instead of creating new frontmatter fields', async () => {
    const model = 'synthetic\nincognito: true\nprojectId: global\n---'
    const result = await ingestTrace(
      { store, config: makeConfig(walletDir) },
      { messages: realConversation, tool: 'codex', model, projectId: 'safe-project' },
    )
    expect(result.ok).toBe(true)
    const fm = parse(
      (await readConversations(walletDir))[0]?.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '',
    )
    expect(fm).toMatchObject({ model, incognito: false, projectId: 'explicit:safe-project' })
  })
})

describe('POST /api/ingest — handler', () => {
  let walletDir: string
  let store: QMDStore
  let server: Server
  let baseUrl: string

  async function startApi(config: WalletConfig): Promise<void> {
    const handler = createApiHandler({ config, store })
    server = createServer((req, res) => {
      handler(req, res).catch(() => {
        res.writeHead(500)
        res.end()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (typeof address !== 'object' || address === null) throw new Error('no listen')
    baseUrl = `http://127.0.0.1:${address.port}`
  }

  async function postRaw(rawBody: string): Promise<{ status: number; body: unknown }> {
    const response = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Dhakira-Client': 'hook' },
      body: rawBody,
    })
    return { status: response.status, body: await response.json() }
  }

  beforeEach(async () => {
    walletDir = await mkdtemp(join(tmpdir(), 'mw-ingest-http-'))
    const res = await createWalletStore(walletDir)
    if (!res.ok) throw res.error
    store = res.value
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    // Close the store BEFORE removing the dir — a late sqlite WAL checkpoint used
    // to race `rm` and produce a flaky ENOTEMPTY under a loaded suite.
    try {
      await store.close()
    } catch {
      // already closed
    }
    await rm(walletDir, { recursive: true, force: true })
  })

  it('valid body → 200 and captures', async () => {
    await startApi(makeConfig(walletDir))
    const { status, body } = await postRaw(
      JSON.stringify({ messages: realConversation, tool: 'claude-code' }),
    )
    expect(status).toBe(200)
    expect(body).toMatchObject({ ok: true, captured: true })
    expect((body as { turnPairs: number }).turnPairs).toBeGreaterThanOrEqual(1)
  })

  it('malformed JSON → 400, fail-safe (no throw)', async () => {
    await startApi(makeConfig(walletDir))
    const { status, body } = await postRaw('{ this is not json')
    expect(status).toBe(400)
    expect(body).toMatchObject({ ok: false, reason: 'invalid_json' })
  })

  it('missing tool / non-array messages → 400', async () => {
    await startApi(makeConfig(walletDir))
    const missingTool = await postRaw(JSON.stringify({ messages: realConversation }))
    expect(missingTool.status).toBe(400)
    const badMessages = await postRaw(JSON.stringify({ messages: 'nope', tool: 'claude-code' }))
    expect(badMessages.status).toBe(400)
  })

  it('tool with path separators or dot-dot → 400 before capture', async () => {
    await startApi(makeConfig(walletDir))

    for (const tool of ['../../tmp/PWNED', 'claude\\code', 'claude..code']) {
      const response = await postRaw(JSON.stringify({ messages: realConversation, tool }))
      expect(response.status).toBe(400)
      expect(response.body).toMatchObject({
        ok: false,
        captured: false,
        turnPairs: 0,
        reason: 'invalid_body: tool must not contain path separators or ..',
      })
    }

    expect(await readConversations(walletDir)).toHaveLength(0)
    expect(await readTurns(walletDir)).toHaveLength(0)
  })

  it('incognito → 200 captured:false, NOTHING written', async () => {
    await startApi(makeConfig(walletDir, true))
    const { status, body } = await postRaw(
      JSON.stringify({ messages: realConversation, tool: 'claude-code' }),
    )
    expect(status).toBe(200)
    expect(body).toMatchObject({ ok: true, captured: false, reason: 'incognito' })
    expect(await readConversations(walletDir)).toHaveLength(0)
    expect(await readTurns(walletDir)).toHaveLength(0)
  })
})
