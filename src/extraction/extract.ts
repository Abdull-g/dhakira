import { assertProcessingPrivacy } from '../store/automatic-privacy.js'
// Phase 1: extract facts from a conversation via LLM

import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

import { extractionMode, resolveApiKey } from '../config/extraction.js'
import type { WalletConfig } from '../config/schema.js'
import { ModelHarness } from '../harness/harness.js'
import { LlamaHandle } from '../harness/llama-handle.js'
import type { ModelHandle } from '../harness/model-handle.js'
import type { HarnessTask } from '../harness/types.js'
import { createLogger } from '../utils/logger.js'
import { ExternalLLMExtractor } from './external-extractor.js'
import type { Extractor, ExtractorOptions } from './extractor.js'
import { LocalLLMExtractor } from './local-extractor.js'
import { EXTRACT_PROMPT, fillTemplate } from './prompts.js'
import type { ExtractedFact, ExtractionResult } from './types.js'

type Result<T> = import('../proxy/types.js').Result<T>

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface OpenAIResponse {
  choices?: Array<{
    message?: {
      content?: string
    }
  }>
  error?: {
    message: string
    type: string
  }
}

interface AnthropicResponse {
  content?: Array<{
    type: string
    text?: string
  }>
  error?: {
    type: string
    message: string
  }
}

type LLMResponse = OpenAIResponse | AnthropicResponse

function isAnthropicUrl(baseUrl: string): boolean {
  return baseUrl.includes('anthropic.com')
}

/** Normalize any LLM response to OpenAIResponse shape for downstream code */
function normalizeResponse(raw: LLMResponse, isAnthropic: boolean): OpenAIResponse {
  if (!isAnthropic) return raw as OpenAIResponse
  const ar = raw as AnthropicResponse
  if (ar.error) {
    return { error: { message: ar.error.message, type: ar.error.type } }
  }
  const text = ar.content?.find((c) => c.type === 'text')?.text ?? ''
  return { choices: [{ message: { content: text } }] }
}

interface ExtractLLMPayload {
  facts: ExtractedFact[]
  summary_update: string
}

export { resolveApiKey } from '../config/extraction.js'

/**
 * Hard ceiling on one external LLM request (v0.3.1, audit D4). Without it a
 * stalled provider could hang an extraction run forever (the trigger lock would
 * then block every later run). 60 s is generous for a single chat completion.
 */
export const LLM_REQUEST_TIMEOUT_MS = 60_000

// Direct callers do not necessarily use ModelHarness. Error values crossing
// these boundaries must not retain provider bodies, URLs or native exceptions.
const FAILURE_MESSAGES = {
  INVALID_LLM_URL: 'Invalid baseUrl',
  INVALID_LLM_JSON: 'Invalid JSON from LLM',
  LLM_RESPONSE_FAILED: 'LLM response failed',
  LLM_REQUEST_FAILED: 'LLM request failed',
  LLM_PROVIDER_ERROR: 'LLM API error',
  EXTRACTION_REQUEST_FAILED: 'Extraction request failed',
} as const

function extractionFailure(code: keyof typeof FAILURE_MESSAGES): Error {
  return Object.assign(new Error(FAILURE_MESSAGES[code]), { code })
}

/**
 * Make a raw HTTP(S) POST to an OpenAI-compatible /chat/completions endpoint.
 * Chooses node:https or node:http based on the URL protocol. Aborts after
 * `timeoutMs` (default LLM_REQUEST_TIMEOUT_MS) and resolves ok:false.
 */
export async function callLLM(
  baseUrl: string,
  apiKey: string,
  model: string,
  messages: LLMMessage[],
  timeoutMs: number = LLM_REQUEST_TIMEOUT_MS,
): Promise<Result<OpenAIResponse>> {
  try {
    assertProcessingPrivacy(true)
    const result = await requestLLM(baseUrl, apiKey, model, messages, timeoutMs)
    assertProcessingPrivacy(true)
    return result
  } catch {
    // Includes synchronous request/serialization failures and rejected setup.
    return { ok: false, error: extractionFailure('LLM_REQUEST_FAILED') }
  }
}

async function requestLLM(
  baseUrl: string,
  apiKey: string,
  model: string,
  messages: LLMMessage[],
  timeoutMs: number,
): Promise<Result<OpenAIResponse>> {
  const resolvedKey = resolveApiKey(apiKey)
  if (!resolvedKey) return { ok: false, error: extractionFailure('LLM_REQUEST_FAILED') }
  const anthropic = isAnthropicUrl(baseUrl)

  // Build endpoint URL and request body based on provider
  let endpoint: string
  let body: string
  let headers: Record<string, string>

  if (anthropic) {
    endpoint = `${baseUrl.replace(/\/$/, '')}/messages`

    // Separate system message from user/assistant messages
    const systemMsg = messages.find((m) => m.role === 'system')
    const nonSystemMsgs = messages.filter((m) => m.role !== 'system')

    const payload: Record<string, unknown> = {
      model,
      max_tokens: 4096,
      messages: nonSystemMsgs,
      temperature: 0,
    }
    if (systemMsg) {
      payload.system = systemMsg.content
    }
    body = JSON.stringify(payload)
    headers = {
      'Content-Type': 'application/json',
      'x-api-key': resolvedKey,
      'anthropic-version': '2023-06-01',
      'Content-Length': String(Buffer.byteLength(body)),
    }
  } else {
    endpoint = `${baseUrl.replace(/\/$/, '')}/chat/completions`
    body = JSON.stringify({
      model,
      messages,
      temperature: 0,
    })
    headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${resolvedKey}`,
      'Content-Length': String(Buffer.byteLength(body)),
    }
  }

  return new Promise((resolve) => {
    let url: URL
    try {
      url = new URL(endpoint)
    } catch {
      resolve({ ok: false, error: extractionFailure('INVALID_LLM_URL') })
      return
    }

    const requestFn = url.protocol === 'https:' ? httpsRequest : httpRequest
    const signal = AbortSignal.timeout(timeoutMs)

    const req = requestFn(
      url,
      {
        method: 'POST',
        headers,
        // Whole-request deadline: connect + headers + body. A fired timer surfaces
        // as an 'error' event (AbortError) → ok:false, same path as a network error.
        signal,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const rawText = Buffer.concat(chunks).toString('utf8')
          try {
            const parsed = JSON.parse(rawText) as LLMResponse
            resolve({ ok: true, value: normalizeResponse(parsed, anthropic) })
          } catch {
            resolve({
              ok: false,
              error: extractionFailure('INVALID_LLM_JSON'),
            })
          }
        })
        res.on('error', () =>
          resolve({ ok: false, error: extractionFailure('LLM_RESPONSE_FAILED') }),
        )
      },
    )

    req.on('error', () => {
      // Classify the deadline from our own signal, never exception properties.
      resolve({
        ok: false,
        error: signal.aborted
          ? Object.assign(new Error(`LLM request timed out after ${timeoutMs} ms`), {
              code: 'LLM_REQUEST_TIMEOUT',
            })
          : extractionFailure('LLM_REQUEST_FAILED'),
      })
    })
    assertProcessingPrivacy(true)
    req.write(body)
    req.end()
  })
}

export async function callExtractionLLM(
  config: WalletConfig['extraction'],
  messages: LLMMessage[],
  options?: ExtractorOptions,
): Promise<Result<OpenAIResponse>> {
  try {
    assertProcessingPrivacy(true)
    const result = await resolveExtractor(config).extract(messages, options)
    assertProcessingPrivacy(true)
    return result.ok ? result : { ok: false, error: extractionFailure('EXTRACTION_REQUEST_FAILED') }
  } catch {
    return { ok: false, error: extractionFailure('EXTRACTION_REQUEST_FAILED') }
  }
}

let localExtractor: LocalLLMExtractor | null = null

export function resolveExtractor(config: WalletConfig['extraction']): Extractor {
  assertProcessingPrivacy(true)
  const mode = extractionMode(config)
  if (mode === 'off') throw new Error('Fact extraction is not configured')
  if (mode === 'external') {
    return new ExternalLLMExtractor({
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      model: config.model,
    })
  }

  localExtractor ??= new LocalLLMExtractor()
  return localExtractor
}

/** Extract the text content from an OpenAI response */
export function extractContent(response: OpenAIResponse): Result<string> {
  if (response.error) {
    return { ok: false, error: extractionFailure('LLM_PROVIDER_ERROR') }
  }
  const content = response.choices?.[0]?.message?.content
  if (!content) {
    return { ok: false, error: new Error('LLM returned empty content') }
  }
  return { ok: true, value: content }
}

function isValidCategory(value: string): value is ExtractedFact['category'] {
  return ['IDENTITY', 'PREFERENCE', 'CONTEXT', 'RELATIONSHIP', 'SKILL', 'EVENT'].includes(value)
}

function isValidConfidence(value: string): value is ExtractedFact['confidence'] {
  return ['HIGH', 'MEDIUM', 'LOW'].includes(value)
}

function validateFact(raw: unknown): ExtractedFact | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const fact = raw as Record<string, unknown>
  if (typeof fact.text !== 'string' || !fact.text.trim()) return null
  if (typeof fact.category !== 'string' || !isValidCategory(fact.category)) return null
  if (typeof fact.confidence !== 'string' || !isValidConfidence(fact.confidence)) return null
  return { text: fact.text.trim(), category: fact.category, confidence: fact.confidence }
}

/** Validate the entire payload. Dropping malformed rows would acknowledge lost facts. */
function validateExtractPayload(parsed: unknown): ExtractLLMPayload | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const obj = parsed as Record<string, unknown>
  if (!Array.isArray(obj.facts)) return null
  if (obj.summary_update !== undefined && typeof obj.summary_update !== 'string') return null
  const facts: ExtractedFact[] = []
  for (const raw of obj.facts) {
    const fact = validateFact(raw)
    if (!fact) return null
    facts.push(fact)
  }
  return { facts, summary_update: String(obj.summary_update ?? '').trim() }
}

/** JSON-schema describing the extraction payload (constrains LOCAL grammar generation). */
const EXTRACT_JSON_SCHEMA = {
  type: 'object',
  properties: {
    facts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          category: {
            enum: ['IDENTITY', 'PREFERENCE', 'CONTEXT', 'RELATIONSHIP', 'SKILL', 'EVENT'],
          },
          confidence: { enum: ['HIGH', 'MEDIUM', 'LOW'] },
        },
      },
    },
    summary_update: { type: 'string' },
  },
} as const

/** Extraction has no successful floor: only an explicit valid empty array means no facts. */
const extractTask: HarnessTask<ExtractLLMPayload> = {
  name: 'extract',
  schema: {
    jsonSchema: EXTRACT_JSON_SCHEMA,
    validate: validateExtractPayload,
  },
  failureMessage: 'Extraction response missing facts array',
}

/**
 * ModelHandle over an Extractor that CANNOT enforce grammar constraints
 * (external HTTP models). Delegates to `extract()` + `extractContent()` and
 * throws on infrastructure failure (the harness treats that as terminal).
 */
class UnconstrainedExtractorHandle implements ModelHandle {
  constructor(private readonly extractor: Extractor) {}

  async generate(
    prompt: string,
    opts: { maxTokens?: number; temperature?: number },
  ): Promise<{ text: string; constrained: boolean }> {
    const result = await this.extractor.extract([{ role: 'user', content: prompt }], {
      maxTokens: opts.maxTokens,
      temperature: opts.temperature,
    })
    if (!result.ok) throw result.error

    const content = extractContent(result.value)
    if (!content.ok) throw content.error

    return { text: content.value, constrained: false }
  }

  supportsConstraint(): boolean {
    return false
  }
}

/** Build the right ModelHandle for the resolved extractor (local = grammar-capable). */
function buildHandle(extractor: Extractor): ModelHandle {
  if (extractor instanceof LocalLLMExtractor) {
    return new LlamaHandle(extractor)
  }
  return new UnconstrainedExtractorHandle(extractor)
}

/**
 * Build a ModelHarness over the configured extractor's handle. Additive factory
 * so OTHER harness consumers (salience) reuse the SAME warm handle extraction
 * uses — `resolveExtractor` returns the cached local model singleton, so no
 * second model is ever spun up. Extraction itself keeps building its handle
 * inline (behavior unchanged); this just exposes the wiring for reuse.
 */
export function buildExtractionHarness(config: WalletConfig['extraction']): ModelHarness {
  return new ModelHarness(buildHandle(resolveExtractor(config)))
}

/**
 * Phase 1: Extract personal facts from a conversation markdown string.
 *
 * Calls the configured LLM with EXTRACT_PROMPT and parses the JSON response
 * into an ExtractionResult containing facts and a rolling summary update.
 */
export async function extractFacts(
  conversation: string,
  existingProfile: string,
  rollingSummary: string,
  config: WalletConfig['extraction'],
  conversationId: string,
  conversationDate: string | undefined,
): Promise<Result<ExtractionResult>> {
  const logger = createLogger('extraction')

  const prompt = fillTemplate(EXTRACT_PROMPT, {
    conversation,
    existing_profile: existingProfile.trim() || '(none)',
    rolling_summary: rollingSummary.trim() || '(none)',
    conversation_date: conversationDate ?? new Date().toISOString().split('T')[0],
  })

  logger.info('Extracting facts', { conversationId })

  // Wire extraction through the model-control harness: grammar-constrained +
  // retry for the local model, validate-only for external HTTP models. Both
  // paths leave malformed or exhausted responses retryable.
  const handle = buildHandle(resolveExtractor(config))
  const harness = new ModelHarness(handle)
  const runResult = await harness.run(extractTask, prompt, {
    maxAttempts: handle.supportsConstraint() ? 2 : 1,
  })

  assertProcessingPrivacy(true)
  if (!runResult.ok) {
    logger.error('Extraction failed', { failureCode: 'EXTRACTION_FAILED' })
    return runResult
  }

  // Defensive even if another harness implementation supplies an empty floor.
  // A valid explicit facts:[] is success; a parser/model failure is never one.
  if (runResult.value.meta.usedFloor) {
    return { ok: false, error: new Error('Extraction used a fallback; input remains retryable') }
  }
  const { facts, summary_update } = runResult.value.value
  logger.info('Facts extracted', { conversationId, factCount: facts.length })

  return {
    ok: true,
    value: { facts, summaryUpdate: summary_update, conversationId },
  }
}
