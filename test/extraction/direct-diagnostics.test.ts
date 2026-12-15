import { EventEmitter } from 'node:events'
import { createServer, type IncomingMessage, type RequestListener, type Server } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Result } from '../../src/proxy/types.ts'

const transport = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock('node:https', () => ({ request: transport.request }))
// No real model load, native code, download or provider call is allowed here.
vi.mock('node-llama-cpp', () => ({
  getLlama: () => {
    throw new Error('Models forbidden in diagnostic tests')
  },
  resolveModelFile: () => {
    throw new Error('Downloads forbidden in diagnostic tests')
  },
  LlamaLogLevel: { error: 'error' },
  LlamaChatSession: class {},
}))

import { ExternalLLMExtractor } from '../../src/extraction/external-extractor.ts'
import {
  callExtractionLLM,
  callLLM,
  extractContent,
  extractFacts,
  type LLMMessage,
} from '../../src/extraction/extract.ts'
import { LocalLLMExtractor } from '../../src/extraction/local-extractor.ts'

const marker = 'SYNTHETIC_PRIVATE_EXTRACT'
const messages: LLMMessage[] = [{ role: 'user', content: `${marker}_PROMPT` }]
const externalConfig = {
  apiKey: `${marker}_CREDENTIAL`,
  model: `${marker}_MODEL`,
  baseUrl: `https://synthetic.invalid/${marker}_PATH`,
}
let stderr = ''
const servers: Server[] = []

beforeEach(() => {
  transport.request.mockReset()
  stderr = ''
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    return true
  })
})

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  vi.restoreAllMocks()
})

function expectSafeFailure(result: Result<unknown>, code: string): void {
  expect(result.ok).toBe(false)
  if (result.ok) return
  // Test returned diagnostics as well as actual stderr. No original cause/stack travels.
  expect(result.error).toBeInstanceOf(Error)
  expect(result.error.name).toBe('Error')
  expect(result.error.cause).toBeUndefined()
  expect(result.error).toHaveProperty('code', code)
  expect(String(result.error).includes(marker)).toBe(false)
  expect(result.error.stack?.includes(marker)).toBe(false)
  expect(JSON.stringify(result.error).includes(marker)).toBe(false)
  expect(stderr.includes(marker)).toBe(false)
}

function privateError(): Error {
  return Object.assign(new Error(`${marker}_MESSAGE`, { cause: `${marker}_CAUSE` }), {
    name: `${marker}_NAME`,
    stack: `${marker}_STACK`,
    code: `${marker}_CODE`,
  })
}

function fakeRequest() {
  const request = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() })
  const response = new EventEmitter()
  transport.request.mockImplementationOnce(
    (_url: unknown, _options: unknown, callback: (res: EventEmitter) => void) => {
      callback(response)
      return request
    },
  )
  return { request, response }
}

function invokeLLM() {
  return callLLM(externalConfig.baseUrl, externalConfig.apiKey, externalConfig.model, messages)
}

async function loopback(handler: RequestListener): Promise<string> {
  const server = createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Loopback server unavailable')
  return `http://127.0.0.1:${address.port}`
}

async function requestBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

describe('direct exported extraction error boundaries', () => {
  it('does not reflect an invalid base URL', async () => {
    expectSafeFailure(await callLLM(`not a URL ${marker}`, 'k', 'm', messages), 'INVALID_LLM_URL')
    expect(transport.request).not.toHaveBeenCalled()
  })

  it('does not reflect a malformed provider body', async () => {
    const { response } = fakeRequest()
    const operation = invokeLLM()
    response.emit('data', Buffer.from(`${marker}_MALFORMED_BODY`))
    response.emit('end')
    expectSafeFailure(await operation, 'INVALID_LLM_JSON')
  })

  it.each(['request', 'response'] as const)('contains the %s event error payload', async (side) => {
    const http = fakeRequest()
    const operation = invokeLLM()
    http[side].emit('error', privateError())
    expectSafeFailure(
      await operation,
      side === 'request' ? 'LLM_REQUEST_FAILED' : 'LLM_RESPONSE_FAILED',
    )
  })

  it.each([
    'request',
    'response',
  ] as const)('contains non-Error %s rejection values', async (side) => {
    const stringify = vi.fn(() => marker)
    for (const payload of [marker, { toString: stringify, message: marker }]) {
      const http = fakeRequest()
      const operation = invokeLLM()
      http[side].emit('error', payload)
      expectSafeFailure(
        await operation,
        side === 'request' ? 'LLM_REQUEST_FAILED' : 'LLM_RESPONSE_FAILED',
      )
    }
    expect(stringify).not.toHaveBeenCalled()
  })

  it('contains synchronous request setup failures instead of rejecting with their payload', async () => {
    transport.request.mockImplementationOnce(() => {
      throw privateError()
    })
    expectSafeFailure(await invokeLLM(), 'LLM_REQUEST_FAILED')
  })

  it('contains request serialization exceptions at the exported boundary', async () => {
    const unsafe = {
      toJSON() {
        throw privateError()
      },
    }
    const result = await callLLM(
      externalConfig.baseUrl,
      'k',
      'm',
      unsafe as unknown as LLMMessage[],
    )
    expectSafeFailure(result, 'LLM_REQUEST_FAILED')
    expect(transport.request).not.toHaveBeenCalled()
  })

  it.each(['request', 'response'] as const)('never inspects a hostile %s error', async (side) => {
    const inspect = vi.fn(() => {
      throw new Error('Do not inspect private failure values')
    })
    const payload = new Proxy({}, { get: inspect, getPrototypeOf: inspect, ownKeys: inspect })
    const http = fakeRequest()
    const operation = invokeLLM()
    expect(() => http[side].emit('error', payload)).not.toThrow()
    const result = await operation
    expect(inspect).not.toHaveBeenCalled()
    expectSafeFailure(result, side === 'request' ? 'LLM_REQUEST_FAILED' : 'LLM_RESPONSE_FAILED')
  })

  it('does not mistake an error-supplied timeout name for the owned deadline', async () => {
    const { request } = fakeRequest()
    const operation = invokeLLM()
    request.emit('error', Object.assign(privateError(), { name: 'AbortError' }))
    expectSafeFailure(await operation, 'LLM_REQUEST_FAILED')
  })

  it('returns a stable provider failure without error message or type', () => {
    expectSafeFailure(
      extractContent({
        error: {
          message: `${marker}_PROVIDER_MESSAGE`,
          type: `${marker}_PROVIDER_TYPE`,
        },
      }),
      'LLM_PROVIDER_ERROR',
    )
  })

  it('does not inspect provider failure properties', () => {
    const inspect = vi.fn(() => {
      throw new Error('Provider error properties are private')
    })
    const error = Object.defineProperties(
      {},
      {
        message: { get: inspect },
        type: { get: inspect },
      },
    ) as { message: string; type: string }
    const result = extractContent({ error })
    expect(inspect).not.toHaveBeenCalled()
    expectSafeFailure(result, 'LLM_PROVIDER_ERROR')
  })

  it.each([
    'local',
    'external',
  ] as const)('contains a returned %s extractor failure', async (kind) => {
    const prototype =
      kind === 'local' ? LocalLLMExtractor.prototype : ExternalLLMExtractor.prototype
    const extract = vi
      .spyOn(prototype, 'extract')
      .mockResolvedValue({ ok: false, error: privateError() })
    const config =
      kind === 'local' ? { ...externalConfig, apiKey: '', local: true } : externalConfig
    expectSafeFailure(await callExtractionLLM(config, messages), 'EXTRACTION_REQUEST_FAILED')
    expect(extract).toHaveBeenCalledExactlyOnceWith(messages, undefined)
  })

  it.each([
    'local',
    'external',
  ] as const)('contains a thrown %s extractor failure', async (kind) => {
    const prototype =
      kind === 'local' ? LocalLLMExtractor.prototype : ExternalLLMExtractor.prototype
    vi.spyOn(prototype, 'extract').mockRejectedValue(privateError())
    const config =
      kind === 'local' ? { ...externalConfig, apiKey: '', local: true } : externalConfig
    expectSafeFailure(await callExtractionLLM(config, messages), 'EXTRACTION_REQUEST_FAILED')
  })

  it('does not inspect a failure returned by an extractor', async () => {
    const inspect = vi.fn(() => {
      throw new Error('Do not inspect extractor errors')
    })
    const failure = Object.defineProperty({ ok: false as const }, 'error', { get: inspect })
    vi.spyOn(LocalLLMExtractor.prototype, 'extract').mockResolvedValue(failure as Result<never>)
    expectSafeFailure(
      await callExtractionLLM({ ...externalConfig, apiKey: '', local: true }, messages),
      'EXTRACTION_REQUEST_FAILED',
    )
    expect(inspect).not.toHaveBeenCalled()
  })

  it('preserves successful direct extractor output and options without retrying', async () => {
    const success = {
      ok: true as const,
      value: { choices: [{ message: { content: `${marker}_OUTPUT` } }] },
    }
    const extract = vi.spyOn(LocalLLMExtractor.prototype, 'extract').mockResolvedValue(success)
    const options = { maxTokens: 17, temperature: 0.2 }
    const result = await callExtractionLLM(
      { ...externalConfig, apiKey: '', local: true },
      messages,
      options,
    )
    expect(result).toBe(success)
    expect(extract).toHaveBeenCalledExactlyOnceWith(messages, options)
    expect(extractContent(success.value)).toEqual({ ok: true, value: `${marker}_OUTPUT` })
    expect(stderr).toBe('')
  })

  it('keeps direct extraction failure diagnostics independent of conversation IDs', async () => {
    vi.spyOn(ExternalLLMExtractor.prototype, 'extract').mockResolvedValue({
      ok: false,
      error: privateError(),
    })
    const result = await extractFacts(
      `${marker}_CONVERSATION`,
      '',
      '',
      externalConfig,
      `/${marker}.md`,
      undefined,
    )
    expect(result.ok).toBe(false)
    expect(stderr.includes(marker)).toBe(false)
    expect(stderr).toContain('"failureCode":"EXTRACTION_FAILED"')
  })
})

describe('real loopback extraction boundary controls', () => {
  it('reports malformed HTTP content without a response snippet', async () => {
    const baseUrl = await loopback((_req, res) => {
      res.writeHead(502, { 'content-type': 'text/plain' })
      res.end(`${marker}_HTTP_BODY`)
    })
    expectSafeFailure(await callLLM(baseUrl, 'k', 'm', messages), 'INVALID_LLM_JSON')
  })

  it('preserves the existing parsed provider error response until extractContent handles it', async () => {
    const body = { error: { message: `${marker}_PROVIDER_BODY`, type: `${marker}_TYPE` } }
    const baseUrl = await loopback((_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    })
    const result = await callLLM(baseUrl, 'k', 'm', messages)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value).toEqual(body)
    expectSafeFailure(extractContent(result.value), 'LLM_PROVIDER_ERROR')
  })

  it.each([
    'openai',
    'anthropic',
  ] as const)('preserves %s request and output content', async (provider) => {
    const received: { url?: string; authorization?: string; apiKey?: string; body?: unknown } = {}
    const output = `${marker}_MODEL_OUTPUT`
    const baseUrl = await loopback(async (req, res) => {
      received.url = req.url
      received.authorization = req.headers.authorization
      received.apiKey = req.headers['x-api-key'] as string | undefined
      received.body = JSON.parse(await requestBody(req))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify(
          provider === 'openai'
            ? { choices: [{ message: { content: output } }] }
            : { content: [{ type: 'text', text: output }] },
        ),
      )
    })
    const path = provider === 'anthropic' ? '/anthropic.com/v1' : '/v1'
    const result = await callLLM(baseUrl + path, `${marker}_KEY`, `${marker}_MODEL`, messages)
    expect(result).toEqual({ ok: true, value: { choices: [{ message: { content: output } }] } })
    expect(received.url).toBe(path + (provider === 'openai' ? '/chat/completions' : '/messages'))
    expect(received.body).toMatchObject({ model: `${marker}_MODEL`, messages, temperature: 0 })
    if (provider === 'openai') {
      expect(received.authorization).toBe(`Bearer ${marker}_KEY`)
      expect(received.apiKey).toBeUndefined()
    } else {
      expect(received.apiKey).toBe(`${marker}_KEY`)
      expect(received.authorization).toBeUndefined()
    }
    expect(stderr).toBe('')
  })
})
