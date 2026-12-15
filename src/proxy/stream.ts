// SSE streaming passthrough + capture

import type { IncomingMessage, ServerResponse } from 'node:http'
import http from 'node:http'
import https from 'node:https'
import { gunzipSync } from 'node:zlib'
import {
  copyPrivacyBody,
  type PreparedPrivacyDelivery,
  selectPrivacyDelivery,
} from '../injection/privacy.js'

/** Read the full body of an incoming request into a Buffer */
export async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string))
  }
  return Buffer.concat(chunks)
}

export interface ForwardOptions {
  url: string
  method: string
  headers: Record<string, string>
  body: Buffer
  /** Internal only; existing string-returning injection callers are NOT enrolled. */
  privacyDelivery?: { prepared: PreparedPrivacyDelivery | undefined; originalBody: Buffer }
}

/** All getters/coercions finish before the factory and final authorization. */
function snapshotDelivery(options: ForwardOptions) {
  if (!('privacyDelivery' in options)) return undefined
  try {
    const guard = options.privacyDelivery
    const original = copyPrivacyBody(guard?.originalBody as Buffer)
    const prepared = guard?.prepared
    const proposed = copyPrivacyBody(options.body)
    return { original, proposed, prepared }
  } catch {
    // Never log or reflect a getter's potentially sensitive error.
    throw new Error('Invalid privacy delivery')
  }
}
function deliveryHeaders(input: Record<string, string>): {
  headers: Record<string, string>
  expect: string | undefined
} {
  const headers = { ...input }
  let expect: string | undefined
  for (const key of Object.keys(headers)) {
    const name = key.toLowerCase()
    if (name === 'expect') {
      // Node flushes Expect headers during ClientRequest construction, before
      // the final privacy cut can select the body length. Stage, do not strip:
      // restore the same wire header after construction without flushing it.
      const value = headers[key]
      if (typeof value !== 'string') throw new TypeError('Invalid Expect header')
      http.validateHeaderValue(key, value)
      expect = value
      delete headers[key]
    } else if (name === 'content-length' || name === 'transfer-encoding') {
      delete headers[key]
    }
  }
  return { headers, expect }
}

/**
 * Make an outgoing HTTP or HTTPS request to the upstream provider.
 * Returns the provider's IncomingMessage (response stream) without buffering it.
 */
export function forwardRequest(options: ForwardOptions): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const delivery = snapshotDelivery(options)
    const target = new URL(options.url)
    const method = options.method
    const staged = delivery ? deliveryHeaders(options.headers) : undefined
    const headers = staged ? staged.headers : options.headers
    const isHttps = target.protocol === 'https:'
    const transport = isHttps ? https : http

    const req = transport.request(
      {
        hostname: target.hostname,
        port: target.port || (isHttps ? 443 : 80),
        path: target.pathname + target.search,
        method,
        headers,
      },
      resolve,
    )

    let failing = false
    const fail = (error: unknown): void => {
      if (failing) return
      failing = true
      // Rejection is not disposal. Wait for this actual native request to close,
      // including a socket acquired before a synchronous send/getter failure.
      if (req.closed) {
        reject(error)
        return
      }
      req.once('close', () => reject(error))
      req.destroy()
    }
    req.on('error', fail)

    try {
      if (delivery) {
        // The factory may synchronously revoke the ticket or mutate caller buffers.
        // Stabilize method getters and staged headers BEFORE final authorization.
        // No user callback/getter/await separates selection from one whole end(body).
        const end = req.end.bind(req)
        const setHeader = http.OutgoingMessage.prototype.setHeader.bind(req)
        if (staged?.expect !== undefined) setHeader('expect', staged.expect)
        const body = selectPrivacyDelivery(delivery.prepared, delivery.original, delivery.proposed)
        setHeader('content-length', String(body.length))
        end(body)
      } else {
        if (options.body.length > 0) req.write(options.body)
        req.end()
      }
    } catch (error) {
      fail(error)
    }
  })
}

/**
 * Pipe a provider response to the client response, chunk by chunk.
 *
 * This is the SSE tee: each chunk is written to the client immediately
 * (preserving streaming latency) and simultaneously accumulated in a buffer.
 * When the provider closes the connection, `onComplete` is called with the
 * full accumulated body — used for async conversation capture.
 *
 * Works for both streaming (SSE) and non-streaming (JSON) responses.
 */
export async function pipeResponse(
  providerRes: IncomingMessage,
  clientRes: ServerResponse,
  onComplete: (body: Buffer) => void,
): Promise<void> {
  const statusCode = providerRes.statusCode ?? 200

  // The provider and client are independent HTTP hops. IncomingMessage has
  // already removed chunk framing; let ServerResponse choose downstream framing
  // and persistence. This pipe does not forward trailers or negotiate upgrades.
  const hopHeaders = new Set([
    'connection',
    'keep-alive',
    'proxy-connection',
    'transfer-encoding',
    'te',
    'trailer',
    'upgrade',
    'proxy-authenticate',
    'proxy-authorization',
  ])
  for (const option of (providerRes.headers.connection ?? '').split(',')) {
    const name = option.trim().toLowerCase()
    if (name) hopHeaders.add(name)
  }
  const headers: Record<string, string | string[]> = {}
  for (const [key, value] of Object.entries(providerRes.headers)) {
    if (value !== undefined && !hopHeaders.has(key.toLowerCase())) {
      headers[key] = value
    }
  }
  clientRes.writeHead(statusCode, headers)

  const chunks: Buffer[] = []

  for await (const chunk of providerRes) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    // Write to client immediately — critical for SSE latency
    clientRes.write(buffer)
    // Accumulate a copy for post-response capture
    chunks.push(buffer)
  }

  clientRes.end()

  // Decompress the body if it's gzip-encoded before passing to capture.
  // The raw (possibly compressed) chunks were already piped to the client above.
  let body = Buffer.concat(chunks)
  const encoding = providerRes.headers['content-encoding']
  if (encoding === 'gzip' || encoding === 'deflate') {
    try {
      body = gunzipSync(body)
    } catch {
      // If decompression fails, pass raw body — parseAssistantResponse will handle the error
    }
  }
  onComplete(body)
}
