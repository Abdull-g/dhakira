// A bounded, control-only loopback listener. It is deliberately NOT a content
// runtime resource: its receipt requests must never participate in their own drain.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mutationGuard, type RequestDenial } from '../dashboard/request-security.js'
import { type WalletRuntime, WalletRuntimeError } from '../store/wallet-runtime.js'
import { publishControlEndpoint } from './discovery.js'
import {
  CONTROL_MAX_BYTES,
  CONTROL_PATH,
  CONTROL_REQUEST_MS,
  type ControlIdentity,
  type ControlRequest,
  type ControlState,
  makeControlReceipt,
  verifyControlRequest,
} from './protocol.js'

export interface DaemonControl {
  readonly port: number
  requestStop(): void
  close(): Promise<void>
}
export interface DaemonControlOptions {
  shutdown: () => Promise<void>
  drainDeadlineMs?: number
  receiptGraceMs?: number
  requestTimeoutMs?: number
  onIncomplete?: (code: string) => void
  onClosed?: () => void
}
// Structural control bound, not a measured throughput tuning claim.
const MAX_INFLIGHT_CONTROLS = 16
const FAILURE_CODES = new Set([
  'WALLET_DRAIN_PENDING',
  'WALLET_RESOURCE_CLOSE_FAILED',
  'WALLET_RESOURCE_CLOSE_UNPROVEN',
  'WALLET_RUNTIME_OWNERSHIP_LOST',
  'WALLET_RUNTIME_CONTEXT_EXPIRED',
  'WALLET_RUNTIME_RECOVERY_REQUIRED',
])

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    Connection: 'close',
  })
  res.end(JSON.stringify(body))
}
function safeHeaders(req: IncomingMessage): boolean {
  const single = new Set([
    'host',
    'origin',
    'content-type',
    'content-length',
    'x-dhakira-client',
    'sec-fetch-site',
  ])
  const seen = new Set<string>()
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i].toLowerCase()
    if (single.has(name) && seen.has(name)) return false
    seen.add(name)
  }
  return (
    req.headers['content-type'] === 'application/json' &&
    req.headers['x-dhakira-client'] === 'cli' &&
    req.headers['content-encoding'] === undefined
  )
}
function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let bytes = 0
    const data = (chunk: Buffer): void => {
      bytes += chunk.length
      if (bytes > CONTROL_MAX_BYTES) {
        cleanup()
        req.resume()
        reject(new Error('body-limit'))
        return
      }
      chunks.push(chunk)
    }
    const end = (): void => {
      cleanup()
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown)
      } catch {
        reject(new Error('body-invalid'))
      }
    }
    const failed = (): void => {
      cleanup()
      reject(new Error('body-incomplete'))
    }
    const cleanup = (): void => {
      req.off('data', data)
      req.off('end', end)
      req.off('error', failed)
      req.off('aborted', failed)
    }
    req.on('data', data)
    req.once('end', end)
    req.once('error', failed)
    req.once('aborted', failed)
  })
}
function controlRequestGuard(req: IncomingMessage): RequestDenial | null {
  const denied = mutationGuard(req)
  if (denied) return { status: denied.status, error: 'CONTROL_FORBIDDEN' }
  if (req.url !== CONTROL_PATH) return { status: 404, error: 'CONTROL_NOT_FOUND' }
  if (req.method !== 'POST') return { status: 405, error: 'CONTROL_METHOD_REQUIRED' }
  if (!safeHeaders(req)) return { status: 400, error: 'CONTROL_HEADERS_INVALID' }
  const length = req.headers['content-length']
  if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > CONTROL_MAX_BYTES))
    return { status: 413, error: 'CONTROL_BODY_LIMIT' }
  return null
}
async function readControlRequest(
  req: IncomingMessage,
  res: ServerResponse,
  identity: ControlIdentity,
): Promise<ControlRequest | undefined> {
  let body: unknown
  try {
    body = await readBody(req)
  } catch {
    send(res, 400, { error: 'CONTROL_BODY_INVALID' })
    return
  }
  if (!verifyControlRequest(identity, body)) {
    send(res, 403, { error: 'CONTROL_FORBIDDEN' })
    return
  }
  return body
}
function positiveBound(value: number | undefined, fallback: number, maximum: number): number {
  const n = value ?? fallback
  if (!Number.isSafeInteger(n) || n < 1 || n > maximum) throw new Error('invalid-control-deadline')
  return n
}

export async function startDaemonControl(
  runtime: WalletRuntime,
  options: DaemonControlOptions,
): Promise<DaemonControl> {
  if (runtime.mode !== 'daemon')
    throw new WalletRuntimeError('WALLET_RUNTIME_CONTEXT_EXPIRED', 'daemon-control-requires-daemon')
  const deadlineMs = positiveBound(options.drainDeadlineMs, 30_000, 300_000)
  const graceMs = positiveBound(options.receiptGraceMs, 5_000, 30_000)
  const requestMs = positiveBound(options.requestTimeoutMs, CONTROL_REQUEST_MS, CONTROL_REQUEST_MS)
  const identity = runtime.captureControlIdentity()
  await runtime.assertOwned()
  const shutdown = runtime.createShutdownRequest(options.shutdown)
  let state: ControlState = 'running',
    code: string | null = null
  let requested = false
  let ready = false
  let inflight = 0
  let drainTimer: ReturnType<typeof setTimeout> | undefined
  let graceTimer: ReturnType<typeof setTimeout> | undefined
  let closePromise: Promise<void> | undefined
  let closedReported = false
  const close = (): Promise<void> => {
    if (graceTimer) clearTimeout(graceTimer)
    if (drainTimer) clearTimeout(drainTimer)
    closePromise ??= new Promise<void>((resolve) => {
      server.close(() => resolve())
      // Control requests contain no admitted content; their absolute connection
      // deadlines guarantee bounded close without destroying proxy/capture work.
    })
    return closePromise
  }
  const incomplete = (failure: string): void => {
    if (state === 'closed') return
    state = 'unconfirmed'
    code = failure
    try {
      options.onIncomplete?.(failure)
    } catch {
      /* diagnostics are not proof */
    }
  }
  const markClosed = (): void => {
    if (runtime.status().phase !== 'closed') {
      incomplete('SHUTDOWN_INCOMPLETE')
      return
    }
    state = 'closed'
    code = null
    if (drainTimer) clearTimeout(drainTimer)
    if (!closedReported) {
      closedReported = true
      try {
        options.onClosed?.()
      } catch {
        /* diagnostics are not proof */
      }
      if (!closePromise)
        graceTimer = setTimeout(() => {
          void close()
        }, graceMs)
    }
  }
  const requestStop = (): void => {
    if (runtime.status().phase === 'closed') {
      markClosed()
      return
    }
    if (requested || state === 'closed') return
    requested = true
    state = 'requested'
    code = null
    // This call synchronously closes root admission, outside ordinary activity.
    let task: Promise<void>
    try {
      task = shutdown()
    } catch {
      incomplete('SHUTDOWN_INCOMPLETE')
      return
    }
    drainTimer = setTimeout(() => incomplete('WALLET_DRAIN_PENDING'), deadlineMs)
    void task.then(
      () => {
        if (drainTimer) clearTimeout(drainTimer)
        markClosed()
      },
      (error: unknown) => {
        if (drainTimer) clearTimeout(drainTimer)
        incomplete(
          error instanceof WalletRuntimeError && FAILURE_CODES.has(error.code)
            ? error.code
            : 'SHUTDOWN_INCOMPLETE',
        )
      },
    )
  }
  const assertControlOwner = async (res: ServerResponse): Promise<boolean> => {
    if (runtime.status().phase === 'closed') markClosed()
    if (state === 'closed') return true
    try {
      await runtime.assertOwned()
      return true
    } catch {
      // Final release, not ENOENT itself, is proof of this generation's closure.
      if (runtime.status().phase === 'closed') {
        markClosed()
        return true
      }
      send(res, 409, { error: 'CONTROL_OWNERSHIP_UNCONFIRMED' })
      return false
    }
  }
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const denied = controlRequestGuard(req)
    if (denied) {
      send(res, denied.status, { error: denied.error })
      return
    }
    if (!ready) {
      send(res, 503, { error: 'CONTROL_NOT_READY' })
      return
    }
    const body = await readControlRequest(req, res, identity)
    if (!body || !(await assertControlOwner(res))) return
    // A timeout/disconnected client cannot start a new stop after a slow assert.
    if ((req.destroyed && !req.complete) || res.destroyed || res.writableEnded) return
    if (body.action === 'stop') requestStop()
    if (state === 'running' && runtime.status().phase !== 'open') incomplete('WALLET_DRAIN_PENDING')
    send(res, state === 'requested' ? 202 : 200, makeControlReceipt(identity, body, state, code))
  }
  const server = createServer({ maxHeaderSize: 4096 }, (req, res) => {
    req.on('error', () => {
      /* malformed/aborted controls carry no content work */
    })
    if (inflight >= MAX_INFLIGHT_CONTROLS) {
      send(res, 503, { error: 'CONTROL_BUSY' })
      return
    }
    inflight++
    const timer = setTimeout(() => send(res, 408, { error: 'CONTROL_DEADLINE' }), requestMs)
    res.once('close', () => clearTimeout(timer))
    void handle(req, res)
      .catch(() => send(res, 500, { error: 'CONTROL_FAILED' }))
      .finally(() => {
        inflight--
      })
  })
  server.maxConnections = MAX_INFLIGHT_CONTROLS
  server.headersTimeout = requestMs
  server.requestTimeout = requestMs
  server.keepAliveTimeout = 1
  server.on('connection', (socket) => {
    // Absolute lifetime also bounds slow headers/body trickles, not only idle time.
    const timer = setTimeout(() => socket.destroy(), requestMs + 50)
    socket.once('close', () => clearTimeout(timer))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const port = (server.address() as AddressInfo).port
  try {
    await publishControlEndpoint(runtime, identity, port)
  } catch {
    await close()
    throw new WalletRuntimeError(
      'WALLET_RUNTIME_RECOVERY_REQUIRED',
      'control-discovery-publication-failed',
    )
  }
  ready = true
  return { port, requestStop, close }
}
