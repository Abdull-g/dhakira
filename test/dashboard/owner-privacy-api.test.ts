import type { FileHandle } from 'node:fs/promises'
import * as fs from 'node:fs/promises'
import { createServer, request as nativeRequest, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PrivacyOperation, PrivacyReceipt } from '../../src/store/owner-privacy.js'

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})
const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')

import {
  classifyPrivacyOwnerResponse,
  parsePrivacyOwnerCommand,
} from '../../src/cli-owner-privacy.js'
import { handleOwnerPrivacyApi } from '../../src/dashboard/owner-privacy-api.js'
import { MAX_API_BODY_BYTES } from '../../src/dashboard/request-body.js'
import {
  admitOwnerPrivacy,
  assertOwnerPrivacyEffect,
  commitOwnerPrivacy,
  type PrivacyChange,
  type PrivacyPreview,
  readOwnerPrivacy,
  withOwnerPrivacyEffect,
} from '../../src/store/owner-privacy.js'
import { openWalletRuntime, type WalletRuntime } from '../../src/store/wallet-runtime.js'

type HttpBody = Partial<PrivacyPreview & PrivacyReceipt & PrivacyOperation> & { code?: string }

let wallet: string, config: string, base: string
let server: Server, owner: WalletRuntime
let mode: 'owned' | 'missing' | 'detached' | 'stale'
let observerTimeoutMs: number
let configOpens = 0
const handles: FileHandle[] = []
const originalConfig =
  '# preserve owner settings\nincognito: false\nprivateMarker: DO_NOT_ECHO_CONFIG\n'
const scope = {
  projectId: 'explicit:shop',
  projectSource: 'explicit' as const,
  tool: 'codex',
  nativeSessionId: 'native-1',
}
const binding = { purpose: 'capture' as const, scope }
beforeEach(async () => {
  mode = 'owned'
  observerTimeoutMs = 2000
  handles.length = 0
  configOpens = 0
  wallet = await actual.realpath(await actual.mkdtemp(join(tmpdir(), 'privacy-http-')))
  config = join(wallet, 'config.yaml')
  await actual.writeFile(config, originalConfig)
  vi.mocked(fs.open).mockImplementation(async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args)
    const path = String(args[0])
    if (path === config) configOpens++
    if (path === wallet || path.startsWith(wallet + '/')) handles.push(handle)
    return handle
  })
  owner = await openWalletRuntime(wallet)
  await owner.run('baseline', () => readOwnerPrivacy(owner))
  server = createServer((req, res) => {
    const dispatch = async () => {
      const handled = await handleOwnerPrivacyApi(
        req,
        res,
        mode === 'missing' ? undefined : owner,
        { observerTimeoutMs },
      )
      if (!handled) {
        res.writeHead(404)
        res.end('unrelated route')
      }
    }
    const operation =
      mode === 'stale'
        ? new Promise<void>((resolve, reject) => {
            void owner
              .run('already-returned-root', async () => {
                setImmediate(() => {
                  void dispatch().then(resolve, reject)
                })
              })
              .catch(reject)
          })
        : mode === 'owned'
          ? owner.run('http:privacy-test', dispatch)
          : dispatch()
    void operation.catch(() => {
      if (!res.headersSent) {
        res.writeHead(500)
        res.end('fixture dispatch error')
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected owned loopback listener')
  base = 'http://127.0.0.1:' + address.port
})
afterEach(async () => {
  if (server?.listening)
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
  await owner.close({ timeoutMs: 3000 })
  expect(owner.status().phase).toBe('closed')
  expect(handles.length).toBeGreaterThan(0)
  expect(handles.every((handle) => handle.fd === -1)).toBe(true)
  vi.mocked(fs.open).mockImplementation(actual.open)
  await actual.rm(wallet, { recursive: true, force: true })
})
async function http(
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
  method?: string,
) {
  const target = new URL(base)
  // Native HTTP preserves the exact Host header; fetch may replace it.
  return new Promise<{ status: number; body: HttpBody; headers: Headers; text: string }>(
    (resolve, reject) => {
      const request = nativeRequest(
        {
          hostname: target.hostname,
          agent: false,
          port: target.port,
          path,
          method: method ?? (body === undefined ? 'GET' : 'POST'),
          headers: { 'Content-Type': 'application/json', 'X-Dhakira-Client': 'cli', ...extra },
        },
        (res) => {
          let text = ''
          res.setEncoding('utf8')
          res.on('data', (value) => {
            text += value
          })
          res.once('error', reject)
          res.once('end', () => {
            try {
              const headers = new Headers()
              for (const [key, value] of Object.entries(res.headers))
                if (value !== undefined)
                  headers.set(key, Array.isArray(value) ? value.join(', ') : value)
              resolve({
                status: res.statusCode!,
                body: text ? JSON.parse(text) : null,
                headers,
                text,
              })
            } catch (error) {
              reject(error)
            }
          })
        },
      )
      request.once('error', reject)
      request.end(
        body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      )
    },
  )
}
async function revision() {
  return owner.run('test:inspect', async () => (await readOwnerPrivacy(owner)).revision!)
}
async function preview(
  change: PrivacyChange = { kind: 'set-paused', enabled: true },
): Promise<PrivacyPreview> {
  const response = await http('/api/policy/preview', { expectedRevision: await revision(), change })
  expect(response.status).toBe(200)
  return response.body as PrivacyPreview
}
function commit(p: PrivacyPreview) {
  return {
    operationId: p.operationId,
    previewDigest: p.previewDigest,
    expectedRevision: p.expectedRevision,
    confirmation: 'apply' as const,
  }
}
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe('unwired owner privacy HTTP adapter with actual core/runtime/files', () => {
  it('round-trips the real CLI protocol and preserves durable settings without returning private config', async () => {
    const request = {
      expectedRevision: await revision(),
      change: { kind: 'set-paused', enabled: true },
    }
    const parsed = await parsePrivacyOwnerCommand(
      ['policy-preview', 'owner.json'],
      async () => request,
    )
    expect(parsed.kind).toBe('request')
    if (parsed.kind !== 'request') throw new Error('Expected request')
    const p = await http(parsed.request.path, parsed.request.body)
    expect(classifyPrivacyOwnerResponse(parsed.request, p.body)).toBe('ok')
    const wirePreview = p.body as PrivacyPreview
    const next = await parsePrivacyOwnerCommand(
      [
        'policy-commit',
        wirePreview.operationId,
        wirePreview.previewDigest,
        wirePreview.expectedRevision,
        '--confirm',
      ],
      async () => {
        throw new Error('No file needed')
      },
    )
    if (next.kind !== 'request') throw new Error('Expected commit')
    const receipt = await http(next.request.path, next.request.body)
    expect(receipt.status).toBe(200)
    expect(classifyPrivacyOwnerResponse(next.request, receipt.body)).toBe('ok')
    expect(receipt.body).toMatchObject({ state: 'complete', durable: true, changed: true })
    expect(receipt.headers.get('cache-control')).toBe('no-store')
    expect(receipt.headers.get('x-content-type-options')).toBe('nosniff')
    expect(receipt.headers.get('content-type')).toBe('application/json')
    expect(receipt.text).not.toContain('DO_NOT_ECHO_CONFIG')
    const text = await actual.readFile(config, 'utf8')
    expect(text).toContain('incognito: true')
    expect(text).toContain('privateMarker: DO_NOT_ECHO_CONFIG')
    const operation = await http('/api/policy/operations/' + wirePreview.operationId)
    expect(operation.status).toBe(200)
    expect(operation.body).toMatchObject({
      historical: false,
      receipt: { state: 'complete' },
      current: { paused: true },
    })
    await expect(
      owner.run('capture denied', () => admitOwnerPrivacy(owner, binding)),
    ).rejects.toMatchObject({ code: 'paused' })
  }, 20000)
  it('returns exact no-op without replacing config or enrolling defaults', async () => {
    const before = await actual.stat(config)
    const p = await preview({ kind: 'set-paused', enabled: false })
    const result = await http('/api/policy/commit', commit(p))
    expect(result.status).toBe(200)
    expect(result.body).toMatchObject({
      state: 'complete',
      durable: true,
      changed: false,
      fromRevision: p.expectedRevision,
      toRevision: p.expectedRevision,
    })
    expect((await actual.stat(config)).ino).toBe(before.ino)
    expect(await actual.readFile(config, 'utf8')).toBe(originalConfig)
  })
  it('retains historical receipt separately from current unpaused state', async () => {
    const first = await preview()
    expect((await http('/api/policy/commit', commit(first))).status).toBe(200)
    const resume = await preview({ kind: 'set-paused', enabled: false })
    expect((await http('/api/policy/commit', commit(resume))).status).toBe(200)
    const inspected = await http('/api/policy/operations/' + first.operationId)
    expect(inspected.body).toMatchObject({
      historical: true,
      receipt: { state: 'complete' },
      current: { paused: false },
    })
    expect(inspected.body.receipt?.toRevision).not.toBe(inspected.body.current?.revision)
  })
  it('returns stale preview conflict rather than silently applying a different revision', async () => {
    const a = await preview(),
      b = await preview({ kind: 'exclude-project', projectId: 'explicit:other' })
    expect((await http('/api/policy/commit', commit(a))).status).toBe(200)
    const result = await http('/api/policy/commit', commit(b))
    expect(result.status).toBe(409)
    expect(result.body.code).toBe('stale_revision')
    expect(await actual.readFile(config, 'utf8')).not.toContain('explicit:other')
  })
  it.each([
    'digest',
    'revision',
    'confirmation',
    'extra',
  ])('rejects mismatched or additional commit %s', async (field) => {
    const p = await preview()
    const body: Record<string, unknown> = commit(p)
    if (field === 'digest') body.previewDigest = '0'.repeat(64)
    if (field === 'revision') body.expectedRevision = 'prv_' + '0'.repeat(64)
    if (field === 'confirmation') body.confirmation = 'yes'
    if (field === 'extra') body.timeoutMs = 0
    const result = await http('/api/policy/commit', body)
    expect(result.status).toBe(field === 'digest' || field === 'revision' ? 409 : 400)
    expect(await actual.readFile(config, 'utf8')).toBe(originalConfig)
  })
  it.each([
    { kind: 'exclude-project', projectId: 'global' },
    {
      kind: 'exclude-session',
      projectId: 'explicit:shop',
      tool: 'wild*tool',
      sessionId: 'native-1',
    },
    {
      kind: 'exclude-session',
      projectId: 'explicit:shop',
      tool: 'codex',
      sessionId: 'slash/value',
    },
  ])('uses authoritative core selector validation for %j', async (change) => {
    const result = await http('/api/policy/preview', { expectedRevision: await revision(), change })
    expect(result.status).toBe(400)
    expect(result.body.code).toBe('invalid_input')
    expect(await actual.readFile(config, 'utf8')).toBe(originalConfig)
  })
  it('preserves exact Unicode project and native session identifiers', async () => {
    const p = await preview({
      kind: 'exclude-session',
      projectId: 'مشروع تجريبي',
      tool: 'codex',
      sessionId: 'native:_one-2.3',
    })
    expect((await http('/api/policy/commit', commit(p))).status).toBe(200)
    const result = await http('/api/policy/operations/' + p.operationId)
    expect(result.body.current?.captureExclusions.sessions).toEqual([
      { projectId: 'مشروع تجريبي', tool: 'codex', sessionId: 'native:_one-2.3' },
    ])
  })
  it.each(['{', 'null', '[]', '42'])('sanitizes malformed or non-object input %s', async (raw) => {
    const before = configOpens
    const result = await http('/api/policy/preview', raw)
    expect(result.status).toBe(400)
    expect(result.body.code).toBe('invalid_input')
    expect(configOpens).toBe(before)
  })
  it.each([
    'hook',
    'unknown',
    '',
  ])('rejects non-owner client label %j before body/core I/O', async (client) => {
    const before = configOpens
    const result = await http('/api/policy/preview', '{', { 'X-Dhakira-Client': client })
    expect(result.status).toBe(403)
    expect(configOpens).toBe(before)
  })
  const deniedHeaders: Array<Record<string, string>> = [
    { Host: 'evil.invalid:80' },
    { Origin: 'http://evil.invalid' },
    { 'Sec-Fetch-Site': 'cross-site' },
  ]
  it.each(deniedHeaders)('reuses common Host/Origin/fetch protections %j', async (headers) => {
    const before = configOpens
    const result = await http('/api/policy/preview', '{', headers)
    expect(result.status).toBe(403)
    expect(configOpens).toBe(before)
  })
  it.each([
    'missing',
    'detached',
  ] as const)('refuses %s ownership without opening another runtime', async (value) => {
    mode = value
    const before = configOpens
    const result = await http('/api/policy/operations/pop_' + 'a'.repeat(32))
    expect(result.status).toBe(503)
    expect(result.body.code).toBe('owner_required')
    expect(configOpens).toBe(before)
  })
  it('normalizes an expired inherited activity as owner_required without config access', async () => {
    mode = 'stale'
    const before = configOpens
    const denied = await http('/api/policy/preview', {})
    expect(denied.status).toBe(503)
    expect(denied.body.code).toBe('owner_required')
    expect(configOpens).toBe(before)
    expect(await actual.readFile(config, 'utf8')).toBe(originalConfig)
    mode = 'owned'
    expect((await preview()).operationId).toMatch(/^pop_[a-f0-9]{32}$/)
  })
  it('returns unknown operation without inferring permission to reapply', async () => {
    const result = await http('/api/policy/operations/pop_' + 'a'.repeat(32))
    expect(result.status).toBe(200)
    expect(result.body).toMatchObject({
      historical: true,
      receipt: { state: 'unconfirmed', durable: false, errorCode: 'operation_unknown' },
    })
    expect(await actual.readFile(config, 'utf8')).toBe(originalConfig)
  })
  it('returns pending promptly while an entered effect drains, then reconciles the same ID', async () => {
    observerTimeoutMs = 5
    const p = await preview(),
      entered = gate(),
      release = gate()
    const effect = owner.run('held short effect', async () => {
      const ticket = await admitOwnerPrivacy(owner, binding)
      await withOwnerPrivacyEffect(owner, ticket, binding, async (permit) => {
        await assertOwnerPrivacyEffect(owner, permit)
        entered.resolve()
        await release.promise
        await assertOwnerPrivacyEffect(owner, permit)
      })
    })
    await entered.promise
    try {
      const result = await http('/api/policy/commit', commit(p))
      expect(result.status).toBe(202)
      expect(result.body).toMatchObject({
        operationId: p.operationId,
        state: 'pending',
        durable: false,
      })
      expect(await actual.readFile(config, 'utf8')).toBe(originalConfig)
    } finally {
      release.resolve()
      await effect
    }
    const actualReceipt = await owner.run('join same operation', () =>
      commitOwnerPrivacy(owner, commit(p)),
    )
    expect(actualReceipt.state).toBe('complete')
    const readback = await http('/api/policy/operations/' + p.operationId)
    expect(readback.body.receipt?.state).toBe('complete')
    expect(readback.body.current?.paused).toBe(true)
  }, 20000)
  it('preserves unconfirmed mutation and never echoes unreadable private settings', async () => {
    const p = await preview()
    await actual.writeFile(config, 'incognito: PRIVATE_INVALID_SETTING\n')
    const result = await http('/api/policy/commit', commit(p))
    expect(result.status).toBe(503)
    expect(result.body).toMatchObject({
      operationId: p.operationId,
      state: 'unconfirmed',
      durable: false,
      errorCode: 'publication_unconfirmed',
    })
    expect(result.text).not.toContain('PRIVATE_INVALID_SETTING')
    const inspected = await http('/api/policy/operations/' + p.operationId)
    expect(inspected.body.receipt?.state).toBe('unconfirmed')
    expect(inspected.body.current?.status).toBe('needs-review')
    expect(inspected.text).not.toContain('PRIVATE_INVALID_SETTING')
  })
  it.each([
    ['/api/policy/preview', 'GET', 404],
    ['/api/policy/commit', 'DELETE', 404],
    ['/api/policy/operations/not-an-operation', 'GET', 400],
    ['/api/policy/operations/pop_' + 'a'.repeat(32) + '?retry=true', 'GET', 400],
  ] as const)('rejects unsupported or malformed route %s %s', async (path, method, status) => {
    const result = await http(path, undefined, {}, method)
    expect(result.status).toBe(status)
  })
  it.each([
    false,
    true,
  ])('bounds %s declared/chunked bodies using the shared reader', async (chunked) => {
    const before = configOpens
    const response = await new Promise<{ status: number | undefined; text: string }>(
      (resolve, reject) => {
        const target = new URL(base)
        const body = Buffer.alloc(MAX_API_BODY_BYTES + 1, 0x61)
        const request = nativeRequest(
          {
            hostname: target.hostname,
            agent: false,
            port: target.port,
            path: '/api/policy/preview',
            method: 'POST',
            headers: {
              'X-Dhakira-Client': 'cli',
              'Content-Type': 'application/json',
              ...(chunked ? {} : { 'Content-Length': body.length }),
            },
          },
          (res) => {
            let text = ''
            res.setEncoding('utf8')
            res.on('data', (value) => {
              text += value
            })
            res.once('end', () => resolve({ status: res.statusCode, text }))
            res.once('error', reject)
          },
        )
        request.once('error', reject)
        request.write(body)
        request.end()
      },
    )
    expect(response.status).toBe(413)
    expect(JSON.parse(response.text).code).toBe('invalid_input')
    expect(configOpens).toBe(before)
  })
})
