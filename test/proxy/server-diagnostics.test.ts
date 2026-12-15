import { mkdtemp, rm } from 'node:fs/promises'
import type { ClientRequest, IncomingHttpHeaders, ServerResponse } from 'node:http'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDefaults } from '../../src/config/defaults.ts'
import type { ToolConfig } from '../../src/config/schema.ts'
import * as anthropic from '../../src/proxy/anthropic.ts'
import * as openai from '../../src/proxy/openai.ts'
import { createProxyRecall } from '../../src/proxy/recall-adapter.ts'
import { createProxyServer, type ProxyDeps } from '../../src/proxy/server.ts'
import * as stream from '../../src/proxy/stream.ts'
import { adapterWallet } from '../helpers/recall-adapter-wallet.ts'

const diagnosticMode = vi.hoisted(() => ({ emitSuppressed: false }))
vi.mock('../../src/utils/logger.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/logger.ts')>()
  return {
    ...actual,
    createLogger: (...args: Parameters<typeof actual.createLogger>) => {
      const logger = actual.createLogger(...args)
      return {
        ...logger,
        debug: (message: string, data?: Record<string, unknown>) => {
          logger.debug(message, data)
          // Exercise the real serializer/stderr for currently suppressed levels.
          if (diagnosticMode.emitSuppressed) logger.warn(message, data)
        },
        info: (message: string, data?: Record<string, unknown>) => {
          logger.info(message, data)
          if (diagnosticMode.emitSuppressed) logger.warn(message, data)
        },
      }
    },
  }
})

// All content/credentials are synthetic; every network fixture binds loopback.
const marker = 'SYNTHETIC_PRIVATE_PROXY'
const credential = `${marker}_CREDENTIAL`
const secretText = `${marker}_QUERY ${marker}_MODEL_OUTPUT /${marker}_SOURCE.md`
const servers: http.Server[] = []
const clients: ClientRequest[] = []
let stderr = ''

interface ObservedRequest {
  url: string | undefined
  method: string | undefined
  headers: IncomingHttpHeaders
  body: Buffer
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

async function listen(server: http.Server): Promise<string> {
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

async function providerFixture(
  respond: (res: ServerResponse) => void | Promise<void>,
): Promise<{ url: string; received: Promise<ObservedRequest> }> {
  const received = deferred<ObservedRequest>()
  const server = http.createServer((req, res) => {
    void stream
      .readBody(req)
      .then(async (body) => {
        received.resolve({ url: req.url, method: req.method, headers: req.headers, body })
        await respond(res)
      })
      .catch(() => res.destroy())
  })
  return { url: await listen(server), received: received.promise }
}

function toolFor(baseUrl: string, provider: ToolConfig['provider'] = 'openai'): ToolConfig {
  return { name: `${marker}_TOOL`, provider, apiKey: credential, baseUrl }
}

async function proxyFixture(
  tool: ToolConfig,
  deps: ProxyDeps = {},
  incognito = false,
): Promise<string> {
  return listen(
    createProxyServer(
      {
        ...getDefaults(),
        walletDir: `/${marker}_UNUSED_WALLET`,
        tools: [tool],
        incognito,
      },
      { captureConversation: vi.fn(), ...deps },
    ),
  )
}

function chatInput(provider: ToolConfig['provider'] = 'openai', streaming = false) {
  const path = `${provider === 'openai' ? '/v1/chat/completions' : '/v1/messages'}?query=${marker}_QUERY&token=${credential}`
  const parsed = {
    model: `${marker}_MODEL`,
    messages: [{ role: 'user', content: `${marker}_BODY` }],
    stream: streaming,
    metadata: { source: `/${marker}_SOURCE.md` },
    ...(provider === 'anthropic' ? { max_tokens: 32 } : {}),
  }
  // Deliberate whitespace detects reserialization on the no-injection path.
  const body = Buffer.from(` \n${JSON.stringify(parsed, null, 2)}\n `)
  const headers = {
    authorization: `Bearer ${credential}`,
    'x-api-key': credential,
    'content-type': 'application/json',
    'x-synthetic-private': `${marker}_HEADER`,
    ...(provider === 'anthropic' ? { 'anthropic-version': '2023-06-01' } : {}),
  }
  return { path, body, headers, parsed }
}

function request(
  baseUrl: string,
  input: {
    path: string
    method?: string
    body?: Buffer
    headers?: Record<string, string>
    onChunk?: (chunk: Buffer) => void
  },
): Promise<{ status: number | undefined; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const client = http.request(
      new URL(input.path, baseUrl),
      {
        method: input.method ?? 'POST',
        headers: input.headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk)
          input.onChunk?.(chunk)
        })
        res.on('error', reject)
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }),
        )
      },
    )
    clients.push(client)
    client.on('error', reject)
    client.setTimeout(2000, () => client.destroy(new Error('Loopback fixture timed out')))
    client.end(input.body)
  })
}

function warning(message: string, data: Record<string, unknown>): string {
  return `[proxy] warn: ${message} ${JSON.stringify(data)}\n`
}

function expectLocalFailure(
  result: Awaited<ReturnType<typeof request>>,
  status: number,
  message: string,
  diagnosticMessage: string,
  failureCode: string,
): void {
  expect(result.status).toBe(status)
  expect(JSON.parse(result.body.toString())).toEqual({ error: { message, code: status } })
  expect(stderr).toBe(
    `[proxy] ${status >= 500 ? 'error' : 'warn'}: ${diagnosticMessage} ${JSON.stringify({ failureCode, status })}\n`,
  )
  expect(stderr + result.body.toString()).not.toContain(marker)
}

function privateError(): Error {
  return Object.assign(new Error(secretText, { cause: `${marker}_CAUSE` }), {
    name: `${marker}_NAME`,
    stack: `${marker}_STACK`,
    code: `${marker}_CODE`,
  })
}

const opaqueFailures = [
  { label: 'Error', make: privateError },
  { label: 'string', make: () => secretText },
  { label: 'object', make: () => ({ message: secretText, cause: privateError() }) },
]

const hostileFailures = [
  {
    label: 'throwing Error fields and stringifiers',
    make: () => {
      const inspect = vi.fn(() => {
        throw new Error('Forbidden exception inspection')
      })
      const payload = new Error('Synthetic failure')
      // Materialize V8's lazy stack before replacing message/name accessors.
      Object.defineProperty(payload, 'stack', { value: 'Synthetic stack', configurable: true })
      for (const key of [
        'message',
        'name',
        'stack',
        'cause',
        'code',
        'toJSON',
        'toString',
        Symbol.toPrimitive,
      ]) {
        Object.defineProperty(payload, key, { get: inspect })
      }
      return { payload, inspect }
    },
  },
  {
    label: 'throwing object reflection',
    make: () => {
      const inspect = vi.fn(() => {
        throw new Error('Forbidden exception reflection')
      })
      return {
        payload: new Proxy({}, { get: inspect, getPrototypeOf: inspect, ownKeys: inspect }),
        inspect,
      }
    },
  },
]

beforeEach(() => {
  stderr = ''
  diagnosticMode.emitSuppressed = false
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    return true
  })
})

afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy()
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()))
          server.closeAllConnections()
        }),
    ),
  )
  vi.restoreAllMocks()
})

describe('proxy content-free local failures', () => {
  it('keeps unmatched paths, queries and credentials out of real warning stderr', async () => {
    const url = await proxyFixture(toolFor('http://127.0.0.1:1'))
    const input = chatInput()
    const result = await request(url, { ...input, headers: {} })
    expectLocalFailure(
      result,
      401,
      'No matching tool configuration. Check your API key.',
      'No matching tool configuration found',
      'TOOL_NOT_CONFIGURED',
    )
  })

  it('reports malformed JSON with a static local response and failure code', async () => {
    const url = await proxyFixture(toolFor('http://127.0.0.1:1'))
    const result = await request(url, { ...chatInput(), body: Buffer.from(`{${secretText}`) })
    expectLocalFailure(
      result,
      400,
      'Request body is not valid JSON',
      'Failed to parse request JSON',
      'REQUEST_JSON_INVALID',
    )
  })

  for (const provider of ['openai', 'anthropic'] as const) {
    it(`uses a static 400 for real ${provider} parser validation failures`, async () => {
      const url = await proxyFixture(toolFor('http://127.0.0.1:1', provider))
      const result = await request(url, {
        ...chatInput(provider),
        body: Buffer.from(JSON.stringify({ model: secretText })),
      })
      expectLocalFailure(
        result,
        400,
        'Invalid request body',
        'Failed to parse request body',
        'REQUEST_PARSE_FAILED',
      )
    })

    it(`does not reflect ${provider} parser exception content into stderr or local 400`, async () => {
      if (provider === 'openai') {
        vi.spyOn(openai, 'parseOpenAIRequest').mockReturnValueOnce({
          ok: false,
          error: privateError(),
        })
      } else {
        vi.spyOn(anthropic, 'parseAnthropicRequest').mockReturnValueOnce({
          ok: false,
          error: privateError(),
        })
      }
      const url = await proxyFixture(toolFor('http://127.0.0.1:1', provider))
      const result = await request(url, chatInput(provider))
      expectLocalFailure(
        result,
        400,
        'Invalid request body',
        'Failed to parse request body',
        'REQUEST_PARSE_FAILED',
      )
    })

    it(`never reads even the ${provider} failed-result error property`, async () => {
      const inspect = vi.fn((): never => {
        throw new Error('Forbidden failed-result inspection')
      })
      const failure = {
        ok: false as const,
        get error(): Error {
          return inspect()
        },
      }
      if (provider === 'openai') vi.spyOn(openai, 'parseOpenAIRequest').mockReturnValueOnce(failure)
      else vi.spyOn(anthropic, 'parseAnthropicRequest').mockReturnValueOnce(failure)
      const url = await proxyFixture(toolFor('http://127.0.0.1:1', provider))
      const result = await request(url, chatInput(provider))
      expect(inspect).not.toHaveBeenCalled()
      expectLocalFailure(
        result,
        400,
        'Invalid request body',
        'Failed to parse request body',
        'REQUEST_PARSE_FAILED',
      )
    })
  }

  it.each(
    opaqueFailures,
  )('does not reflect forwarding $label exceptions into stderr or local 502', async ({ make }) => {
    vi.spyOn(stream, 'forwardRequest').mockRejectedValueOnce(make())
    const url = await proxyFixture(toolFor('http://127.0.0.1:1'))
    const result = await request(url, chatInput())
    expectLocalFailure(
      result,
      502,
      'Failed to reach provider',
      'Failed to reach provider',
      'PROVIDER_REQUEST_FAILED',
    )
  })

  it.each(opaqueFailures)('fails open on preparation $label without its content', async ({
    make,
  }) => {
    const provider = await providerFixture((res) => {
      res.end('{}')
    })
    const captureConversation = vi.fn()
    const url = await proxyFixture(toolFor(provider.url), {
      injectMemories: async () => {
        throw make()
      },
      captureConversation,
    })
    const input = chatInput()
    const result = await request(url, input)
    expect(result.status).toBe(200)
    expect((await provider.received).body).toEqual(input.body)
    expect(captureConversation).toHaveBeenCalledTimes(1)
    expect(stderr).toContain('RECALL_PREPARATION_FAILED')
    expect(stderr).not.toContain(marker)
  })

  it('retains generic outer failures independently of recall preparation', async () => {
    const url = await proxyFixture(toolFor('http://127.0.0.1:1'), {
      runRequest: async () => {
        throw privateError()
      },
    })
    expectLocalFailure(
      await request(url, chatInput()),
      500,
      'Internal proxy error',
      'Unhandled error in request handler',
      'PROXY_REQUEST_FAILED',
    )
  })

  for (const boundary of ['forwarding', 'preparation'] as const) {
    it.each(hostileFailures)(`does not inspect $label at the ${boundary} boundary`, async ({
      make,
    }) => {
      const { payload, inspect } = make()
      const deps: ProxyDeps = {}
      if (boundary === 'forwarding')
        vi.spyOn(stream, 'forwardRequest').mockRejectedValueOnce(payload)
      else
        deps.injectMemories = async () => {
          throw payload
        }
      const provider =
        boundary === 'preparation'
          ? await providerFixture((res) => {
              res.end('{}')
            })
          : undefined
      const url = await proxyFixture(toolFor(provider?.url ?? 'http://127.0.0.1:1'), deps)
      const input = chatInput()
      const result = await request(url, input)
      expect(inspect).not.toHaveBeenCalled()
      if (boundary === 'forwarding') {
        expectLocalFailure(
          result,
          502,
          'Failed to reach provider',
          'Failed to reach provider',
          'PROVIDER_REQUEST_FAILED',
        )
      } else {
        expect(result.status).toBe(200)
        expect((await provider?.received)?.body).toEqual(input.body)
        expect(stderr).toContain('RECALL_PREPARATION_FAILED')
        expect(stderr).not.toContain(marker)
      }
    })
  }

  it('reports a real loopback socket failure without target URL or exception text', async () => {
    const provider = await providerFixture((res) => {
      res.destroy()
    })
    const url = await proxyFixture(toolFor(provider.url))
    const result = await request(url, chatInput())
    expectLocalFailure(
      result,
      502,
      'Failed to reach provider',
      'Failed to reach provider',
      'PROVIDER_REQUEST_FAILED',
    )
    expect((await provider.received).url).toBe(chatInput().path)
  })

  it('keeps raw-forwarding failures loud but content-free', async () => {
    vi.spyOn(stream, 'forwardRequest').mockRejectedValueOnce(privateError())
    const url = await proxyFixture(toolFor('http://127.0.0.1:1'))
    const result = await request(url, { ...chatInput(), method: 'GET', body: undefined })
    expectLocalFailure(
      result,
      500,
      'Internal proxy error',
      'Unhandled error in request handler',
      'PROXY_REQUEST_FAILED',
    )
  })
})

describe('proxy opaque upstream passthrough controls', () => {
  for (const format of ['openai', 'anthropic'] as const) {
    for (const status of [429, 503]) {
      it(`preserves ${format} upstream ${status} bytes, status, auth and request while diagnostics stay bounded`, async () => {
        diagnosticMode.emitSuppressed = true
        const responseBody = Buffer.from(`${marker}_UPSTREAM_${status}\n${secretText}\0 العربية`)
        const provider = await providerFixture((res) => {
          res.writeHead(status, {
            'content-type': 'application/octet-stream',
            'x-private-upstream': marker,
          })
          res.end(responseBody)
        })
        const tool = toolFor(provider.url, format)
        // Both auth modes remain covered: configured (429) and wildcard (503).
        if (status === 503) tool.apiKey = '*'
        const injectMemories = vi.fn().mockResolvedValue(null)
        const captureConversation = vi.fn()
        const url = await proxyFixture(tool, { injectMemories, captureConversation })
        const input = chatInput(format)
        const result = await request(url, input)
        const observed = await provider.received
        expect(result.status).toBe(status)
        expect(result.body).toEqual(responseBody)
        expect(result.headers['x-private-upstream']).toBe(marker)
        expect(observed.url).toBe(input.path)
        expect(observed.method).toBe('POST')
        expect(observed.body).toEqual(input.body)
        expect(observed.headers['x-synthetic-private']).toBe(input.headers['x-synthetic-private'])
        expect(observed.headers.authorization).toBe(
          status === 503 || format === 'openai' ? input.headers.authorization : undefined,
        )
        expect(observed.headers['x-api-key']).toBe(
          status === 503 || format === 'anthropic' ? credential : undefined,
        )
        expect(injectMemories).toHaveBeenCalledTimes(1)
        expect(captureConversation).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            model: input.parsed.model,
            tool: tool.name,
            rawBody: input.parsed,
          }),
          responseBody,
        )
        expect(stderr).toBe(
          '[proxy] warn: Incoming request\n' +
            warning('Forwarding request', { bodyBytes: input.body.length }) +
            warning('Streaming response', { statusCode: status }) +
            warning('Request complete', { status }),
        )
        expect(stderr).not.toContain(marker)
      })
    }

    it(`streams ${format} SSE bytes before upstream completion, including split UTF-8`, async () => {
      diagnosticMode.emitSuppressed = true
      const wholeBody = Buffer.from(
        `event: message\r\ndata: {"text":"${marker}_SSE العربية"}\r\n\r\ndata: [DONE]\n\n`,
      )
      const splitAt = wholeBody.indexOf(Buffer.from('العربية')) + 1
      const first = wholeBody.subarray(0, splitAt)
      const second = wholeBody.subarray(splitAt)
      const release = deferred<void>()
      const firstChunk = deferred<Buffer>()
      const provider = await providerFixture(async (res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(first)
        await release.promise
        res.end(second)
      })
      const captureConversation = vi.fn()
      const injectMemories = vi.fn().mockResolvedValue(null)
      const tool = { ...toolFor(provider.url, format), apiKey: '*' }
      const url = await proxyFixture(tool, { captureConversation, injectMemories })
      const input = chatInput(format, true)
      const chunks: Buffer[] = []
      let ended = false
      const response = request(url, {
        ...input,
        onChunk: (chunk) => {
          chunks.push(chunk)
          firstChunk.resolve(chunk)
        },
      }).then((result) => {
        ended = true
        return result
      })
      try {
        const chunk = await Promise.race([
          firstChunk.promise,
          response.then(() => {
            throw new Error('Missing streaming chunk')
          }),
        ])
        expect(chunk).toEqual(first)
        expect(ended).toBe(false)
        expect(captureConversation).not.toHaveBeenCalled()
      } finally {
        release.resolve()
      }
      const result = await response
      expect(result.status).toBe(200)
      expect(result.headers['content-type']).toBe('text/event-stream')
      expect(result.body).toEqual(wholeBody)
      expect(chunks).toEqual([first, second])
      expect(captureConversation).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ provider: format }),
        wholeBody,
      )
      const observed = await provider.received
      expect(observed.body).toEqual(input.body)
      expect(observed.url).toBe(input.path)
      expect(observed.headers.authorization).toBe(input.headers.authorization)
      expect(observed.headers['x-api-key']).toBe(credential)
      expect(stderr).not.toContain(marker)
    })

    it(`preserves ${format} injection and capture semantics without diagnostic content`, async () => {
      diagnosticMode.emitSuppressed = true
      const provider = await providerFixture((res) => {
        res.end('{}')
      })
      const captureConversation = vi.fn()
      const wallet = await mkdtemp(join(tmpdir(), 'adapter-diagnostic-'))
      const owned = await adapterWallet(wallet, 'codex', marker + '_INJECTION ' + marker + '_BODY')
      let injection = ''
      const injectMemories = vi.fn(
        createProxyRecall({
          ...owned,
          onPrepared: async (result) => {
            injection = result.text ?? ''
          },
        }),
      )
      const tool = { ...toolFor(provider.url, format), name: 'codex' }
      const url = await listen(
        createProxyServer(
          { ...owned.config, tools: [tool] },
          {
            runRequest: (work) => owned.runtime.run('fixture:http', work),
            injectMemories,
            captureConversation,
          },
        ),
      )
      try {
        const input = chatInput(format)
        input.parsed.messages[0].content = 'PostgreSQL'
        input.body = Buffer.from(JSON.stringify(input.parsed))
        const result = await request(url, {
          ...input,
          headers: { ...input.headers, 'x-dhakira-project': owned.projectId },
        })
        const observed = await provider.received
        expect(injection).toContain(marker + '_INJECTION')
        const expected =
          format === 'anthropic'
            ? { ...input.parsed, system: injection }
            : {
                ...input.parsed,
                messages: [{ role: 'system', content: injection }, ...input.parsed.messages],
              }
        expect(result.status).toBe(200)
        expect(JSON.parse(observed.body.toString())).toEqual(expected)
        expect(observed.url).toBe(input.path)
        expect(injectMemories).toHaveBeenCalledTimes(1)
        expect(captureConversation).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            rawBody: input.parsed,
            systemPrompt: null,
          }),
          Buffer.from('{}'),
        )
        expect(stderr).not.toContain(marker)
      } finally {
        await owned.runtime.close()
        await rm(wallet, { recursive: true, force: true })
      }
    })
  }

  it.each([
    404, 502,
  ])('preserves raw upstream %s response bytes and arbitrary request URL', async (status) => {
    diagnosticMode.emitSuppressed = true
    const responseBody = Buffer.from(`${marker}_RAW_UPSTREAM ${secretText}`)
    const provider = await providerFixture((res) => {
      res.writeHead(status, { 'content-type': 'text/plain' })
      res.end(responseBody)
    })
    const captureConversation = vi.fn()
    const injectMemories = vi.fn()
    const url = await proxyFixture(toolFor(provider.url), { captureConversation, injectMemories })
    const path = `/${marker}_PATH?token=${credential}`
    const headers = chatInput().headers
    const result = await request(url, { method: 'GET', path, headers })
    const observed = await provider.received
    expect(result.status).toBe(status)
    expect(result.body).toEqual(responseBody)
    expect(observed.url).toBe(path)
    expect(observed.method).toBe('GET')
    expect(observed.headers.authorization).toBe(headers.authorization)
    expect(observed.body).toEqual(Buffer.alloc(0))
    expect(injectMemories).not.toHaveBeenCalled()
    expect(captureConversation).not.toHaveBeenCalled()
    expect(stderr).toBe('[proxy] warn: Incoming request\n')
  })

  it('leaves incognito request bytes unchanged and skips injection and capture', async () => {
    diagnosticMode.emitSuppressed = true
    const provider = await providerFixture((res) => {
      res.end('{}')
    })
    const injectMemories = vi.fn().mockResolvedValue(`${marker}_INJECTION`)
    const captureConversation = vi.fn()
    const url = await proxyFixture(
      toolFor(provider.url),
      { injectMemories, captureConversation },
      true,
    )
    const input = chatInput()
    const result = await request(url, input)
    expect(result.status).toBe(200)
    expect((await provider.received).body).toEqual(input.body)
    expect(injectMemories).not.toHaveBeenCalled()
    expect(captureConversation).not.toHaveBeenCalled()
    expect(stderr).not.toContain(marker)
  })
})
