import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const engine = vi.hoisted(() => ({
  inspect: vi.fn(),
  list: vi.fn(),
  preview: vi.fn(),
  commit: vi.fn(),
  readPolicy: vi.fn(),
  initialize: vi.fn(),
  readOperation: vi.fn(),
  pending: vi.fn(),
}))
vi.mock('../../src/store/lifecycle.js', () => ({
  inspectLifecycleRecord: engine.inspect,
  listLifecycleRecords: engine.list,
  previewLifecycleMutation: engine.preview,
  commitLifecycleMutation: engine.commit,
  readLifecycleOperation: engine.readOperation,
  listPendingLifecycleOperations: engine.pending,
}))
vi.mock('../../src/store/policy.js', () => ({
  readVerifiedPolicy: engine.readPolicy,
  initializeVerifiedPolicy: engine.initialize,
}))

import { getDefaults } from '../../src/config/defaults.ts'
import { createApiHandler } from '../../src/dashboard/api.ts'
import { LifecycleError } from '../../src/store/lifecycle-types.ts'
import { WalletWriteLockError } from '../../src/store/wallet-lock.ts'

let server: Server
let baseUrl: string
let walletDir: string
const operationId = `op_${'1'.repeat(32)}`
const target = { kind: 'turn', id: 'turn_test', revision: 'a'.repeat(64) }
const input = {
  kind: 'correct',
  projectId: 'explicit:shop',
  target,
  replacement: 'Use SQLite, not PostgreSQL, for this offline-only fixture.',
}
async function request(
  path: string,
  body?: unknown,
  client = 'dashboard',
  extra: Record<string, string> = {},
) {
  const response = await fetch(baseUrl + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Dhakira-Client': client, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}
beforeEach(async () => {
  vi.resetAllMocks()
  walletDir = await mkdtemp(join(tmpdir(), 'dhakira-owner-api-'))
  const config = getDefaults()
  config.walletDir = walletDir
  engine.readPolicy.mockResolvedValue({ status: 'needs-review', reason: 'missing', revision: null })
  engine.list.mockResolvedValue({ items: [], total: 0, nextOffset: null, truncated: false })
  engine.inspect.mockResolvedValue({ ref: target, projectId: input.projectId, text: 'Original' })
  engine.preview.mockResolvedValue({
    operationId,
    previewDigest: 'b'.repeat(64),
    kind: input.kind,
    target,
  })
  engine.commit.mockResolvedValue({
    operationId,
    state: 'complete',
    durable: true,
    index: 'rebuild-pending',
    derived: 'omitted',
  })
  engine.initialize.mockResolvedValue({ status: 'ready' })
  engine.pending.mockResolvedValue([operationId])
  engine.readOperation.mockResolvedValue({
    preview: { operationId, previewDigest: 'b'.repeat(64), target },
    status: 'applying',
    receipt: { state: 'partial', durable: false },
  })
  const handler = createApiHandler({ config, store: {} as QMDStore })
  server = createServer((req, res) => {
    handler(req, res).catch(() => {
      res.writeHead(500)
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('listener unavailable')
  baseUrl = `http://127.0.0.1:${address.port}`
})
afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await rm(walletDir, { recursive: true, force: true })
})

describe('owner lifecycle HTTP adapter', () => {
  it('reads policy without implicitly initializing it', async () => {
    const result = await request('/api/policy')
    expect(result.body.status).toBe('needs-review')
    expect(result.body.privacy).toBeNull()
    expect(result.body.privacyError).toBe('owner_required')
    expect(engine.initialize).not.toHaveBeenCalled()
  })
  it('requires an explicit acknowledgment before policy initialization', async () => {
    expect((await request('/api/policy', { mode: 'same-project' })).status).toBe(409)
    expect(engine.initialize).not.toHaveBeenCalled()
    expect(
      (await request('/api/policy', { mode: 'same-project', acknowledgeLegacyOmission: true }))
        .status,
    ).toBe(200)
  })
  it('does not let automatic hook requests invoke owner mutations', async () => {
    expect((await request('/api/lifecycle/preview', input, 'hook')).status).toBe(403)
    expect(engine.preview).not.toHaveBeenCalled()
  })
  it('applies the common Origin guard to owner routes', async () => {
    expect(
      (
        await request('/api/lifecycle/preview', input, 'dashboard', {
          Origin: 'https://foreign.example',
        })
      ).status,
    ).toBe(403)
    expect(engine.preview).not.toHaveBeenCalled()
  })
  it('passes typed IDs/revisions to the engine, never client paths', async () => {
    const result = await request('/api/lifecycle/preview', input)
    expect(result.status).toBe(200)
    expect(engine.preview).toHaveBeenCalledWith(walletDir, expect.objectContaining(input))
    const invalid = await request('/api/lifecycle/preview', {
      ...input,
      target: { ...target, id: '../config' },
    })
    expect(invalid.status).toBe(400)
    expect(engine.preview).toHaveBeenCalledTimes(1)
  })
  it('bounds source lists and refuses non-turn source references', async () => {
    expect(
      (await request('/api/lifecycle/preview', { ...input, sourceTurns: Array(21).fill(target) }))
        .status,
    ).toBe(400)
    expect(
      (
        await request('/api/lifecycle/preview', {
          ...input,
          sourceTurns: [{ ...target, kind: 'claim' }],
        })
      ).status,
    ).toBe(400)
  })
  it('returns conflict rather than silently refreshing a stale preview', async () => {
    engine.preview.mockRejectedValue(new LifecycleError('stale_preview'))
    expect((await request('/api/lifecycle/preview', input)).status).toBe(409)
    expect(engine.commit).not.toHaveBeenCalled()
  })
  it('requires confirmation and preserves durable-versus-indexed commit receipts', async () => {
    const body = { operationId, previewDigest: 'b'.repeat(64) }
    expect((await request('/api/lifecycle/commit', body)).status).toBe(400)
    const response = await request('/api/lifecycle/commit', { ...body, confirmation: 'apply' })
    expect(response.body).toMatchObject({ durable: true, index: 'rebuild-pending' })
  })
  it('bounds list pagination and resolves source detail by canonical identifier', async () => {
    expect((await request('/api/lifecycle/records?limit=999')).status).toBe(400)
    expect((await request('/api/lifecycle/records/turn/turn_test')).status).toBe(200)
    expect(engine.inspect).toHaveBeenCalledWith(walletDir, { kind: 'turn', id: 'turn_test' })
  })
  it('does not leak arbitrary internal error bodies', async () => {
    engine.preview.mockRejectedValue(
      new Error('Synthetic private data MUST NOT appear in the HTTP response'),
    )
    const response = await request('/api/lifecycle/preview', input)
    expect(response.status).toBe(503)
    expect(JSON.stringify(response.body)).not.toContain('Synthetic private data')
  })
  it('lists pending operations and inspects a frozen preview without applying it', async () => {
    expect((await request('/api/lifecycle/operations')).body).toEqual({
      operationIds: [operationId],
    })
    const found = await request(`/api/lifecycle/operations/${operationId}`)
    expect(found.status).toBe(200)
    expect(found.body).toMatchObject({ status: 'applying', receipt: { durable: false } })
    expect(engine.readOperation).toHaveBeenCalledWith(walletDir, operationId)
    expect(engine.commit).not.toHaveBeenCalled()
  })
  it('refuses malformed operation IDs before reading or committing a plan', async () => {
    expect((await request('/api/lifecycle/operations/not-an-operation')).status).toBe(400)
    expect(
      (
        await request('/api/lifecycle/commit', {
          operationId: '../config',
          previewDigest: 'b'.repeat(64),
          confirmation: 'apply',
        })
      ).status,
    ).toBe(400)
    expect(engine.readOperation).not.toHaveBeenCalled()
    expect(engine.commit).not.toHaveBeenCalled()
  })
  it.each([
    ['WALLET_WRITE_BUSY', 'writer_busy'],
    ['WALLET_WRITE_RECOVERY_REQUIRED', 'writer_recovery_required'],
    ['WALLET_WRITE_OWNERSHIP_LOST', 'writer_recovery_required'],
  ] as const)('preserves a safe actionable %s outcome', async (code, expected) => {
    engine.commit.mockRejectedValue(new WalletWriteLockError(code, 'PRIVATE OWNER DATA'))
    const result = await request('/api/lifecycle/commit', {
      operationId,
      previewDigest: 'b'.repeat(64),
      confirmation: 'apply',
    })
    expect(result.status).toBe(503)
    expect(result.body.code).toBe(expected)
    expect(JSON.stringify(result.body)).not.toContain('PRIVATE OWNER DATA')
  })
  it.each([
    'operation_pending',
    'target_not_current',
    'scope_mismatch',
  ])('reports %s as conflict', async (code) => {
    engine.preview.mockRejectedValue(new LifecycleError(code))
    expect((await request('/api/lifecycle/preview', input)).status).toBe(409)
  })
  it('distinguishes control capacity from unavailable memory and arbitrary typed error text', async () => {
    engine.preview.mockRejectedValue(new LifecycleError('lifecycle_capacity'))
    expect((await request('/api/lifecycle/preview', input)).status).toBe(507)
    engine.preview.mockRejectedValue(new LifecycleError('PRIVATE CONTENT MUST STAY INTERNAL'))
    const result = await request('/api/lifecycle/preview', input)
    expect(result.body.code).toBe('operation_unavailable')
    expect(JSON.stringify(result.body)).not.toContain('PRIVATE CONTENT')
  })
  it.each([
    ['operation_inventory_capacity', 507],
    ['invalid_operation_inventory', 503],
    ['operation_unreadable', 503],
    ['operation_state_missing', 503],
    ['operation_state_conflict', 409],
  ])('surfaces canonical operation inspection error %s without losing the ID', async (code, status) => {
    engine.readOperation.mockRejectedValue(new LifecycleError(String(code)))
    const result = await request(`/api/lifecycle/operations/${operationId}`)
    expect(result.status).toBe(status)
    expect(result.body.code).toBe(code)
    expect(engine.commit).not.toHaveBeenCalled()
  })
})
