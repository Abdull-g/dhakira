// HTTP proxy server — the core of Dhakira

import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { createServer } from 'node:http'
import type { CapturedConversation } from '../capture/types.js'
import { writeConversation } from '../capture/writer.js'
import type { ToolConfig, WalletConfig } from '../config/schema.js'
import { preparePrivacyDelivery } from '../injection/privacy.js'
import { type PreparedRecall, withValidatedRecallDelivery } from '../recall.js'
import { generateId } from '../utils/ids.js'
import { createLogger } from '../utils/logger.js'
import { estimateMessagesTokens } from '../utils/tokens.js'
import { parseAnthropicRequest } from './anthropic.js'
import { classifyProviderByUrl, detectFormat, HOP_BY_HOP_HEADERS, isRecord } from './detect.js'
import { parseOpenAIRequest } from './openai.js'
import { forwardRequest, pipeResponse, readBody } from './stream.js'
import type { NormalizedRequest } from './types.js'

/**
 * Optional execution owner and content hooks injected at startup.
 * Without an executor, requests run directly. Injection is optional; capture
 * retains the default writer unless a caller supplies its own callback.
 */
export interface ProxyDeps {
  /**
   * Optional admission/lifetime owner for the complete request promise, including
   * body reads, upstream response streaming and synchronous capture handoff.
   * Capture must register any detached descendant before its callback returns.
   */
  runRequest?: (work: () => Promise<void>) => Promise<void>
  /**
   * Prepare private engine authority, never a public receipt or prompt string.
   * Null/missing/invalid authority forwards the exact original request bytes.
   */
  injectMemories?: (normalized: NormalizedRequest) => Promise<PreparedRecall | null>
  /**
   * Called after the response is fully streamed back to the client.
   * Must not block — fire and forget. Used for conversation capture.
   */
  captureConversation?: (normalized: NormalizedRequest, responseBody: Buffer) => void
}

/** Resolve an API key that may use the "env:VAR_NAME" indirection */
export function resolveApiKey(apiKey: string): string {
  if (apiKey.startsWith('env:')) {
    const varName = apiKey.slice(4)
    const value = process.env[varName]
    if (value === undefined) {
      throw new Error(`Environment variable "${varName}" is not set`)
    }
    return value
  }
  return apiKey
}

/**
 * Find the tool config whose resolved API key matches the incoming request.
 * OpenAI tools use `Authorization: Bearer <key>`; Anthropic tools use `x-api-key: <key>`.
 *
 * If a tool's apiKey is set to "*", it matches any request for that provider.
 * This is useful for tools like Claude Code CLI that use OAuth tokens instead
 * of a static API key.
 */
export function matchTool(
  tools: ToolConfig[],
  authHeader: string | undefined,
  xApiKeyHeader: string | undefined,
  requestUrl: string,
): ToolConfig | null {
  const bearerToken = authHeader?.replace(/^Bearer\s+/i, '')
  const requestProvider = classifyProviderByUrl(requestUrl)

  for (const tool of tools) {
    // Wildcard: match only requests whose URL belongs to the same provider.
    if (tool.apiKey === '*') {
      if (requestProvider !== tool.provider) {
        continue
      }
      if (tool.provider === 'openai' && (bearerToken || xApiKeyHeader)) return tool
      if (tool.provider === 'anthropic' && (xApiKeyHeader || bearerToken)) return tool
      continue
    }

    let resolvedKey: string
    try {
      resolvedKey = resolveApiKey(tool.apiKey)
    } catch {
      continue // skip tool if env var is unset
    }

    if (tool.provider === 'openai' && bearerToken === resolvedKey) return tool
    if (tool.provider === 'anthropic' && xApiKeyHeader === resolvedKey) return tool
  }

  return null
}

/**
 * Build the upstream URL. We use the provider origin from baseUrl combined with
 * the full request path (which already includes the /v1/... prefix).
 *
 * Example: baseUrl="https://api.openai.com/v1", path="/v1/chat/completions"
 *   → "https://api.openai.com/v1/chat/completions"
 */
function buildForwardUrl(baseUrl: string, requestUrl: string): string {
  const { origin } = new URL(baseUrl)
  return origin + requestUrl
}

/** Flatten IncomingMessage headers (which may have string[] values) to Record<string, string> */
function flattenHeaders(headers: IncomingMessage['headers']): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === 'string') {
      result[key] = value
    } else if (Array.isArray(value)) {
      result[key] = value.join(', ')
    }
  }
  return result
}

/**
 * Build the headers to send to the upstream provider.
 * - Strips hop-by-hop headers
 * - Updates Host to the provider host
 * - Sets Content-Length to the (possibly modified) body length
 * - Replaces the API key header with the resolved key from config
 */
function buildForwardHeaders(
  req: IncomingMessage,
  tool: ToolConfig,
  bodyLength: number,
): Record<string, string> {
  const headers: Record<string, string> = {}

  for (const [key, value] of Object.entries(req.headers)) {
    const lowerKey = key.toLowerCase()
    if (!HOP_BY_HOP_HEADERS.has(lowerKey) && typeof value === 'string') {
      headers[lowerKey] = value
    }
  }

  headers.host = new URL(tool.baseUrl).host
  headers['content-type'] = 'application/json'
  headers['content-length'] = String(bodyLength)

  // Wildcard tools pass through the original auth headers unchanged
  if (tool.apiKey !== '*') {
    const resolvedKey = resolveApiKey(tool.apiKey)
    if (tool.provider === 'openai') {
      headers.authorization = `Bearer ${resolvedKey}`
      delete headers['x-api-key']
    } else {
      headers['x-api-key'] = resolvedKey
      delete headers.authorization
    }
  }

  return headers
}

function sendError(res: ServerResponse, status: number, message: string): void {
  if (!res.headersSent) {
    res.writeHead(status, { 'content-type': 'application/json' })
  }
  res.end(JSON.stringify({ error: { message, code: status } }))
}

/**
 * Forward a request whose format is unknown (e.g. GET /v1/models) or has no body.
 * Passes through untouched — no injection, no capture.
 */
async function forwardRaw(
  tool: ToolConfig,
  req: IncomingMessage,
  requestUrl: string,
  body: Buffer,
  res: ServerResponse,
): Promise<void> {
  const targetUrl = buildForwardUrl(tool.baseUrl, requestUrl)
  const headers: Record<string, string> = {}

  for (const [key, value] of Object.entries(req.headers)) {
    const lowerKey = key.toLowerCase()
    if (!HOP_BY_HOP_HEADERS.has(lowerKey) && typeof value === 'string') {
      headers[lowerKey] = value
    }
  }

  headers.host = new URL(tool.baseUrl).host

  if (body.length > 0) {
    headers['content-length'] = String(body.length)
  }

  // Wildcard tools keep original auth headers; configured tools substitute their key
  if (tool.apiKey !== '*') {
    const resolvedKey = resolveApiKey(tool.apiKey)
    if (tool.provider === 'openai') {
      headers.authorization = `Bearer ${resolvedKey}`
    } else {
      headers['x-api-key'] = resolvedKey
    }
  }

  const providerRes = await forwardRequest({
    url: targetUrl,
    method: req.method ?? 'GET',
    headers,
    body,
  })

  await pipeResponse(providerRes, res, () => {})
}

/** Copy changed messages, including array content; capture retains its original objects. */
function appendOpenAIMemory(input: unknown, text: string): unknown[] {
  const messages = Array.isArray(input) ? [...input] : []
  let index = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isRecord(messages[i]) && messages[i].role === 'system') {
      index = i
      break
    }
  }
  if (index === -1) messages.unshift({ role: 'system', content: text })
  else {
    const original = messages[index] as Record<string, unknown>
    const content = original.content
    messages[index] = {
      ...original,
      content: Array.isArray(content)
        ? [...content, { type: 'text', text }]
        : String(content ?? '') + '\n\n' + text,
    }
  }
  return messages
}
/** Append only fresh memory DELTA; Anthropic billing/system ordering remains unchanged. */
function appendMemoryDelta(
  body: Record<string, unknown>,
  format: string,
  text: string | null,
): Buffer {
  const modified = { ...body }
  if (text && format === 'anthropic') {
    const original = body.system
    if (original === undefined) modified.system = text
    else if (typeof original === 'string') modified.system = original + '\n\n' + text
    else if (Array.isArray(original)) modified.system = [...original, { type: 'text', text }]
  } else if (text) modified.messages = appendOpenAIMemory(body.messages, text)
  return Buffer.from(JSON.stringify(modified), 'utf8')
}

/**
 * Parse the request body, apply injection, forward to the provider, and pipe back.
 * Extracted from handleRequest to keep cognitive complexity within limits.
 */
async function forwardChatRequest(
  config: WalletConfig,
  deps: ProxyDeps,
  logger: ReturnType<typeof createLogger>,
  req: IncomingMessage,
  res: ServerResponse,
  tool: ToolConfig,
  parsedBody: Record<string, unknown>,
  rawBodyBuffer: Buffer,
  requestUrl: string,
  method: string,
): Promise<void> {
  const format = detectFormat(req, parsedBody)
  const rawHeaders = flattenHeaders(req.headers)

  const parseResult =
    format === 'openai'
      ? parseOpenAIRequest(parsedBody, rawHeaders, tool.name)
      : parseAnthropicRequest(parsedBody, rawHeaders, tool.name)

  if (!parseResult.ok) {
    // Diagnostics and local errors must not inspect exception payloads.
    logger.warn('Failed to parse request body', {
      failureCode: 'REQUEST_PARSE_FAILED',
      status: 400,
    })
    sendError(res, 400, 'Invalid request body')
    return
  }

  const normalized = parseResult.value

  const targetUrl = buildForwardUrl(tool.baseUrl, requestUrl)
  const headers = buildForwardHeaders(req, tool, rawBodyBuffer.length)
  let prepared: PreparedRecall | undefined
  try {
    if (!config.incognito) prepared = (await deps.injectMemories?.(normalized)) ?? undefined
  } catch {
    // Preparation failure is not transport failure. Never inspect the thrown value.
    logger.warn('Memory preparation unavailable', { failureCode: 'RECALL_PREPARATION_FAILED' })
  }

  let entered = false
  let submission: { readonly response: Promise<IncomingMessage> } | undefined
  try {
    submission = await withValidatedRecallDelivery(prepared, (fresh, privacy) => {
      entered = true
      const body = appendMemoryDelta(parsedBody, format, fresh.text)
      const capability = preparePrivacyDelivery(privacy, rawBodyBuffer, body)
      // forwardRequest reaches native end synchronously; do not await its response
      // while the engine holds the canonical validation lease.
      return {
        response: forwardRequest({
          url: targetUrl,
          method,
          headers,
          body,
          privacyDelivery: { prepared: capability, originalBody: rawBodyBuffer },
        }),
      }
    })
  } catch {
    if (entered) {
      logger.error('Failed to reach provider', {
        failureCode: 'PROVIDER_REQUEST_FAILED',
        status: 502,
      })
      sendError(res, 502, 'Failed to reach provider')
      return
    }
    logger.warn('Memory preparation unavailable', { failureCode: 'RECALL_PREPARATION_FAILED' })
  }

  logger.debug('Forwarding request', { bodyBytes: rawBodyBuffer.length })
  let providerRes: IncomingMessage
  try {
    providerRes = await (submission?.response ??
      forwardRequest({
        url: targetUrl,
        method,
        headers,
        body: rawBodyBuffer,
        privacyDelivery: { prepared: undefined, originalBody: rawBodyBuffer },
      }))
  } catch {
    logger.error('Failed to reach provider', {
      failureCode: 'PROVIDER_REQUEST_FAILED',
      status: 502,
    })
    sendError(res, 502, 'Failed to reach provider')
    return
  }

  logger.debug('Streaming response', { statusCode: providerRes.statusCode })

  await pipeResponse(providerRes, res, (responseBody) => {
    if (!config.incognito && deps.captureConversation !== undefined) {
      deps.captureConversation(normalized, responseBody)
    }
  })

  logger.info('Request complete', { status: providerRes.statusCode })
}

async function handleRequest(
  config: WalletConfig,
  deps: ProxyDeps,
  logger: ReturnType<typeof createLogger>,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const requestUrl = req.url ?? '/'
  const method = req.method ?? 'GET'
  logger.debug('Incoming request')

  const rawBodyBuffer = await readBody(req)

  // Bare root path with no body: treat as health check.
  // Claude Code probes GET / and HEAD / at base URL on startup.
  if (requestUrl === '/' && (method === 'GET' || method === 'HEAD') && rawBodyBuffer.length === 0) {
    res.writeHead(204, { 'content-type': 'text/plain' })
    res.end()
    return
  }

  let parsedBody: unknown = null
  if (rawBodyBuffer.length > 0) {
    try {
      parsedBody = JSON.parse(rawBodyBuffer.toString('utf8'))
    } catch {
      logger.warn('Failed to parse request JSON', {
        failureCode: 'REQUEST_JSON_INVALID',
        status: 400,
      })
      sendError(res, 400, 'Request body is not valid JSON')
      return
    }
  }

  const authHeader = req.headers.authorization as string | undefined
  const xApiKeyHeader = req.headers['x-api-key'] as string | undefined
  const tool = matchTool(config.tools, authHeader, xApiKeyHeader, requestUrl)

  if (tool === null) {
    logger.warn('No matching tool configuration found', {
      failureCode: 'TOOL_NOT_CONFIGURED',
      status: 401,
    })
    sendError(res, 401, 'No matching tool configuration. Check your API key.')
    return
  }

  // Non-chat requests (e.g. GET /v1/models): forward as-is without parsing
  if (parsedBody === null || !isRecord(parsedBody)) {
    await forwardRaw(tool, req, requestUrl, rawBodyBuffer, res)
    return
  }

  await forwardChatRequest(
    config,
    deps,
    logger,
    req,
    res,
    tool,
    parsedBody,
    rawBodyBuffer,
    requestUrl,
    method,
  )
}

/**
 * Build a CapturedConversation from a normalized request.
 * System prompt (if present) is prepended as a system message so the full
 * context is preserved in the conversation file.
 */
function buildCapturedConversation(
  normalized: NormalizedRequest,
  incognito: boolean,
): CapturedConversation {
  const messages =
    normalized.systemPrompt !== null
      ? [{ role: 'system' as const, content: normalized.systemPrompt }, ...normalized.messages]
      : normalized.messages

  return {
    id: generateId('conv'),
    tool: normalized.tool,
    provider: normalized.provider,
    model: normalized.model,
    messages,
    timestamp: normalized.timestamp,
    tokenEstimate: estimateMessagesTokens(messages),
    incognito,
    // This default-capture fallback has no resolved project context, so it
    // degrades to the 'global' scope (additive discipline: never break a capture
    // for project-stamping). The real capture path resolves projectId at the edge.
    projectId: 'global',
  }
}

/** Create the proxy HTTP server. Call `.listen()` on the returned server to start it. */
export function createProxyServer(config: WalletConfig, deps: ProxyDeps = {}): Server {
  const logger = createLogger('proxy')

  // Default capture: write conversations to walletDir. Can be overridden via deps.
  const defaultCapture: ProxyDeps['captureConversation'] = (normalized) => {
    const conversation = buildCapturedConversation(normalized, config.incognito)
    // Fire and forget — writeConversation handles and logs its own errors
    writeConversation(conversation, config.walletDir).catch(() => {})
  }

  const effectiveDeps: ProxyDeps = {
    runRequest: deps.runRequest,
    injectMemories: deps.injectMemories,
    captureConversation: deps.captureConversation ?? defaultCapture,
  }

  const server = createServer((req, res) => {
    const dispatch = async (): Promise<void> => {
      const work = () => handleRequest(config, effectiveDeps, logger, req, res)
      // Admission precedes even body parsing. A client/transport close is not
      // completion: retain the upstream promise through capture registration.
      return effectiveDeps.runRequest ? effectiveDeps.runRequest(work) : work()
    }
    dispatch().catch(() => {
      logger.error('Unhandled error in request handler', {
        failureCode: 'PROXY_REQUEST_FAILED',
        status: 500,
      })
      sendError(res, 500, 'Internal proxy error')
    })
  })

  return server
}
