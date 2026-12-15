// End-to-end integration test: request → injection → upstream → response → capture
//
// Uses the production private recall factory, a model-off native owned wallet,
// a synthetic loopback provider and observed durable capture descendants.

import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import type { Server } from 'node:http'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CapturedConversation } from '../../src/capture/types.ts'
import { writeConversation } from '../../src/capture/writer.ts'
import type { WalletConfig } from '../../src/config/schema.ts'
import { createProxyRecall } from '../../src/proxy/recall-adapter.ts'
import type { ProxyDeps } from '../../src/proxy/server.ts'
import { createProxyServer } from '../../src/proxy/server.ts'
import type { Result } from '../../src/proxy/types.ts'
import { generateId } from '../../src/utils/ids.ts'
import { estimateMessagesTokens } from '../../src/utils/tokens.ts'
import { adapterWallet } from '../helpers/recall-adapter-wallet.ts'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal WalletConfig that routes all traffic to a local mock server */
function makeConfig(upstreamPort: number, walletDir: string): WalletConfig {
  return {
    walletDir,
    proxy: { port: 0, host: '127.0.0.1' },
    dashboard: { port: 0, host: '127.0.0.1' },
    tools: [
      {
        name: 'cursor',
        provider: 'openai',
        apiKey: 'sk-test-key',
        baseUrl: `http://127.0.0.1:${upstreamPort}`,
      },
    ],
    capture: { pipelineVersion: 'v1', debug: false },
    extraction: {
      model: 'gpt-4o-mini',
      apiKey: 'sk-test-key',
      baseUrl: 'https://api.openai.com/v1',
    },
    retrieval: { modelsResident: true },
    injection: {
      maxTokens: 1800,
      minRelevanceScore: 0.3,
      recencyBoost: 0.3,
      maxTurns: 8,
      globalMaxTokens: 600,
      projectMaxTokens: 1200,
    },
    incognito: false,
  }
}

function listenAsync(server: Server): Promise<number> {
  return new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as AddressInfo).port)
    })
  })
}

/** Wrap server.close in a Promise, ignoring errors if already closed */
function closeAsync(server: Server): Promise<void> {
  return new Promise<void>((resolve) => server.close(() => resolve()))
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('full-loop integration', () => {
  let upstream: Server
  let proxy: Server
  let walletDir: string
  let proxyPort: number

  // Resolved when the mock upstream receives and processes the forwarded request
  let upstreamBodyPromise: Promise<Record<string, unknown>>
  // Resolved when writeConversation finishes writing to disk
  let captureCompletePromise: Promise<Result<string>>
  let captureWrites: Array<Promise<Result<string>>>
  let extraServers: Server[]
  let owned: Awaited<ReturnType<typeof adapterWallet>>

  beforeEach(async () => {
    captureWrites = []
    extraServers = []
    walletDir = await mkdtemp(join(tmpdir(), 'mw-test-'))

    // --- Mock upstream: fake OpenAI that captures request body ---
    let resolveUpstreamBody!: (body: Record<string, unknown>) => void
    upstreamBodyPromise = new Promise<Record<string, unknown>>((res) => {
      resolveUpstreamBody = res
    })

    upstream = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string))
      })
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        resolveUpstreamBody(body)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion',
            model: 'gpt-4o',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'Hello from mock!' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
          }),
        )
      })
    })
    const upstreamPort = await listenAsync(upstream)

    owned = await adapterWallet(
      walletDir,
      'cursor',
      'I prefer TypeScript over JavaScript for its static typing and tooling.',
    )
    const config = {
      ...owned.config,
      ...makeConfig(upstreamPort, walletDir),
      injection: owned.config.injection,
    }
    let resolveCaptureComplete!: (result: Result<string>) => void
    captureCompletePromise = new Promise<Result<string>>((res) => {
      resolveCaptureComplete = res
    })

    const deps: ProxyDeps = {
      runRequest: (work) => owned.runtime.run('fixture:request', work),
      injectMemories: createProxyRecall({ ...owned, config }),

      captureConversation: (normalized) => {
        const messages =
          normalized.systemPrompt !== null
            ? [
                { role: 'system' as const, content: normalized.systemPrompt },
                ...normalized.messages,
              ]
            : normalized.messages

        const conversation: CapturedConversation = {
          id: generateId('conv'),
          tool: normalized.tool,
          provider: normalized.provider,
          model: normalized.model,
          messages,
          timestamp: normalized.timestamp,
          tokenEstimate: estimateMessagesTokens(messages),
          incognito: config.incognito,
          projectId: 'global',
        }

        const writing = owned.runtime
          .run('fixture:capture', () => writeConversation(conversation, config.walletDir))
          .catch(
            (error: unknown): Result<string> => ({
              ok: false,
              error: error instanceof Error ? error : new Error(String(error)),
            }),
          )
        captureWrites.push(writing)
        // Keep the proxy hook nonblocking, but give assertions/teardown a real
        // completion handle and preserve failed Results instead of hiding them.
        void writing.then(resolveCaptureComplete)
      },
    }

    proxy = createProxyServer(config, deps)
    proxyPort = await listenAsync(proxy)
  })

  afterEach(async () => {
    await closeAsync(proxy)
    for (const server of extraServers.reverse()) await closeAsync(server)
    await closeAsync(upstream)
    // Closed servers cannot schedule another capture; drain every registered write
    // before deleting its directory, including when an earlier assertion failed.
    const completed = await Promise.all(captureWrites)
    await owned.runtime.close()
    expect(owned.runtime.status().phase).toBe('closed')
    await rm(walletDir, { recursive: true, force: true })
    for (const result of completed) expect(result.ok).toBe(true)
  })

  it('should inject memories into system prompt when forwarding to upstream', async () => {
    const response = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer sk-test-key',
        'content-type': 'application/json',
        'x-dhakira-project': 'explicit:adapter',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [
          { role: 'system', content: 'You are a helpful assistant.' },
          { role: 'user', content: 'PostgreSQL coding preferences' },
        ],
      }),
    })

    expect(response.status).toBe(200)
    await response.arrayBuffer()
    expect((await captureCompletePromise).ok).toBe(true)

    // The forwarded body must have the injection prepended to the system message
    const upstreamBody = await upstreamBodyPromise
    const messages = upstreamBody['messages'] as Array<{ role: string; content: string }>

    expect(messages[0]?.role).toBe('system')
    // Injection block wraps content in <dhakira_context>
    expect(messages[0]?.content).toContain('<dhakira_context>')
    // Original system prompt is preserved after the injection block
    expect(messages[0]?.content).toContain('You are a helpful assistant.')
    // The fake turn pair content appears in the injection
    expect(messages[0]?.content).toContain('TypeScript')
  })

  it('should capture the conversation to disk after response completes', async () => {
    const response = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer sk-test-key',
        'content-type': 'application/json',
        'x-dhakira-project': 'explicit:adapter',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Hello!' }],
      }),
    })

    await response.arrayBuffer()
    const captured = await captureCompletePromise
    expect(captured.ok).toBe(true)
    if (captured.ok) expect(await readFile(captured.value, 'utf8')).toContain('## User\nHello!')

    // A dated subdirectory should exist inside conversations/
    const conversationsDir = join(walletDir, 'conversations')
    const dateDirs = await readdir(conversationsDir)
    expect(dateDirs.length).toBe(1)

    // The date dir should contain exactly one conversation file
    const dateDir = dateDirs[0]
    if (dateDir === undefined) throw new Error('Expected a date directory')
    const files = await readdir(join(conversationsDir, dateDir))
    expect(files.length).toBe(1)

    // File should match the expected naming pattern: cursor-HHhMMm-<shortid>.md
    expect(files[0]).toMatch(/^cursor-\d+h\d+m-\w+\.md$/)
  })

  it('should not inject or capture when incognito is true', async () => {
    await closeAsync(proxy)

    // Rebuild proxy with incognito config
    let resolveUpstreamBodyIncognito!: (body: Record<string, unknown>) => void
    const upstreamBodyIncognito = new Promise<Record<string, unknown>>((res) => {
      resolveUpstreamBodyIncognito = res
    })

    const incognitoWallet = await mkdtemp(join(tmpdir(), 'adapter-incognito-'))
    // Replace upstream handler to resolve the incognito promise
    const incognitoUpstream = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string))
      })
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        resolveUpstreamBodyIncognito(body)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }))
      })
    })
    extraServers.push(incognitoUpstream)
    const incognitoUpstreamPort = await listenAsync(incognitoUpstream)

    const injectSpy = { called: false }
    const incognitoConfig: WalletConfig = {
      ...makeConfig(incognitoUpstreamPort, incognitoWallet),
      incognito: true,
    }
    const incognitoDeps: ProxyDeps = {
      injectMemories: async () => {
        injectSpy.called = true
        return null
      },
      captureConversation: () => {
        injectSpy.called = true
      },
    }

    const incognitoProxy = createProxyServer(incognitoConfig, incognitoDeps)
    extraServers.push(incognitoProxy)
    const incognitoProxyPort = await listenAsync(incognitoProxy)

    const incognitoResponse = await fetch(
      `http://127.0.0.1:${incognitoProxyPort}/v1/chat/completions`,
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer sk-test-key',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-4o',
          messages: [{ role: 'user', content: 'Hi' }],
        }),
      },
    )

    await incognitoResponse.arrayBuffer()
    const incognitoBody = await upstreamBodyIncognito
    const incognitoMessages = incognitoBody['messages'] as Array<{ role: string; content: string }>

    // No injection: messages should not contain <dhakira_context>
    expect(JSON.stringify(incognitoMessages)).not.toContain('<dhakira_context>')
    // Neither hook was called
    expect(injectSpy.called).toBe(false)
    expect(captureWrites).toHaveLength(0)
    expect(await readdir(incognitoWallet)).toEqual([])

    await closeAsync(incognitoProxy)
    await closeAsync(incognitoUpstream)
    await rm(incognitoWallet, { recursive: true, force: true })
  })
})
