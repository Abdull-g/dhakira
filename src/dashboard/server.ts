// Dashboard HTTP server — serves static files and API routes

import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import type { Server } from 'node:http'
import { createServer } from 'node:http'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { QMDStore } from '@tobilu/qmd'

import type { WalletConfig } from '../config/schema.js'
import type { CaptureIntegration } from '../ingest.js'
import { getStoreRuntime } from '../retrieval/store.js'
import { type WalletRuntime, WalletRuntimeError } from '../store/wallet-runtime.js'
import { createLogger } from '../utils/logger.js'
import { createApiHandler } from './api.js'
import { isLoopbackHost, requestGuard } from './request-security.js'

const log = createLogger('dashboard')

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
}

const __dirname = dirname(fileURLToPath(import.meta.url))
const PUBLIC_DIR = join(__dirname, 'public')

import type { ServerResponse } from 'node:http'

async function serveStatic(res: ServerResponse, urlPath: string): Promise<void> {
  let pathname: string
  try {
    pathname = decodeURIComponent(new URL(urlPath, 'http://localhost').pathname)
  } catch {
    res.writeHead(400)
    res.end()
    return
  }
  const normalized = pathname === '/' ? '/index.html' : pathname
  const filePath = resolve(PUBLIC_DIR, `.${normalized}`)
  const rel = relative(PUBLIC_DIR, filePath)

  // A sibling directory sharing PUBLIC_DIR's prefix is not contained either.
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || pathname.includes('\\')) {
    res.writeHead(403)
    res.end()
    return
  }

  try {
    const stats = await stat(filePath)
    if (!stats.isFile()) throw new Error('Not a file')
    const mime = MIME_TYPES[extname(filePath)] ?? 'application/octet-stream'
    res.writeHead(200, { 'Content-Type': mime })
    createReadStream(filePath)
      .on('error', () => res.destroy())
      .pipe(res)
  } catch {
    // SPA fallback — serve index.html for unknown paths
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    createReadStream(join(PUBLIC_DIR, 'index.html'))
      .on('error', () => res.destroy())
      .pipe(res)
  }
}

const PUBLIC_RUNTIME_FAILURES = new Set([
  'WALLET_RUNTIME_BUSY',
  'WALLET_RUNTIME_RECOVERY_REQUIRED',
  'WALLET_RUNTIME_OWNERSHIP_LOST',
  'WALLET_RUNTIME_CONTEXT_EXPIRED',
  'WALLET_ADMISSION_CLOSED',
  'WALLET_DRAIN_PENDING',
  'WALLET_RESOURCE_CLOSE_FAILED',
  'WALLET_RESOURCE_CLOSE_UNPROVEN',
  'WALLET_WRITE_BUSY',
  'WALLET_WRITE_RECOVERY_REQUIRED',
  'WALLET_WRITE_CONTEXT_EXPIRED',
  'WALLET_WRITE_OWNERSHIP_LOST',
])

function sendApiFailure(res: ServerResponse, error: unknown): void {
  let code = ''
  try {
    if (error instanceof Error && 'code' in error && typeof error.code === 'string')
      code = error.code
  } catch {
    /* untrusted diagnostics must not leak or throw again */
  }
  const unavailable = PUBLIC_RUNTIME_FAILURES.has(code)
  log.error('API handler failed', { failureClass: unavailable ? code : 'API_FAILED' })
  if (res.headersSent) {
    res.destroy()
    return
  }
  res.writeHead(unavailable ? 503 : 500, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ ok: false, error: unavailable ? code : 'Internal server error' }))
}

export function createDashboardServer(
  config: WalletConfig,
  store: QMDStore,
  options: { runtime?: WalletRuntime; capture?: CaptureIntegration } = {},
): Server {
  const storeRuntime = getStoreRuntime(store)
  if (options.runtime && storeRuntime && options.runtime !== storeRuntime) {
    throw new WalletRuntimeError('WALLET_RUNTIME_CONTEXT_EXPIRED', 'server-runtime-mismatch')
  }
  const runtime = options.runtime ?? storeRuntime
  if (!isLoopbackHost(config.dashboard.host)) {
    throw new Error(
      'Dashboard requires a loopback host; remote access needs an authenticated transport',
    )
  }
  // Additive composition seam; API owner consumes capture/runtime dependencies.
  const apiDeps = { config, store, runtime, capture: options.capture }
  const handleApi = createApiHandler(apiDeps)

  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Frame-Options', 'DENY')
    const denied = requestGuard(req, config.dashboard.port)
    if (denied) {
      res.writeHead(denied.status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: denied.error }))
      return
    }
    const url = req.url ?? '/'

    if (url.startsWith('/api/')) {
      const handled = async (): Promise<void> => {
        await runtime?.assertWallet(config.walletDir)
        const sent = new Promise<void>((resolve) => {
          if (res.writableFinished || res.destroyed) resolve()
          else {
            res.once('finish', resolve)
            res.once('close', resolve)
          }
        })
        await handleApi(req, res)
        await sent
      }
      // Scheduling hint only. A read can release a busy lease, but cannot commit a capture.
      const path = url.split('?', 1)[0]
      const observe =
        (req.method === 'GET' && (path === '/api/status' || path === '/api/turns')) ||
        (req.method === 'POST' && path === '/api/recall')
      const task = runtime ? runtime.run(observe ? 'http:observe' : 'http:api', handled) : handled()
      task.catch((err: unknown) => sendApiFailure(res, err))
    } else {
      serveStatic(res, url).catch((_err: unknown) => {
        log.error('Static file error', { failureClass: 'STATIC_FILE_FAILED' })
        if (!res.headersSent) {
          res.writeHead(500)
          res.end()
        }
      })
    }
  })
  server.headersTimeout = 10_000
  server.requestTimeout = 15_000
  server.keepAliveTimeout = 5_000
  return server
}
