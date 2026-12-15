import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, request, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { recordContentDigest } from '../../src/capture/record-content.js'
import { getDefaults } from '../../src/config/defaults.js'
import { bindOwnerPrivacyMirror } from '../../src/store/owner-privacy-mirror.js'
import { openWalletRuntime, type WalletRuntime } from '../../src/store/wallet-runtime.js'

const record = vi.hoisted(() => vi.fn())
vi.mock('../../src/capture/record.js', () => ({ recordTurn: record }))
const { createApiHandler } = await import('../../src/dashboard/api.js')
let wallet: string, owner: WalletRuntime, server: Server, port: number
const eventId = 'event_' + 'a'.repeat(32)
let config: ReturnType<typeof getDefaults>
let mode: 'bound' | 'clone' | 'missing'
beforeEach(async () => {
  wallet = await realpath(await mkdtemp(join(tmpdir(), 'c2-adapter-')))
  await writeFile(join(wallet, 'config.yaml'), 'incognito: false\n')
  owner = await openWalletRuntime(wallet)
  config = getDefaults()
  config.walletDir = wallet
  await owner.run('bind', () => bindOwnerPrivacyMirror(config, owner))
  mode = 'bound'
  record.mockReset().mockImplementation(async (_wallet, _content, opts) => ({
    ok: true,
    value: { id: 'turn_' + opts.eventId.slice(6), eventId: opts.eventId, durable: true,
      captureState: 'committed', captureLedger: 1, indexed: false, duplicate: false,
      followUp: { index: 'pending', extraction: 'not-required' } },
  }))
  server = createServer((req, res) => {
    const handler = createApiHandler({ config: mode === 'clone' ? { ...config } : config,
      store: {} as QMDStore, runtime: mode === 'missing' ? undefined : owner })
    void handler(req, res).catch(() => { if (!res.headersSent) { res.writeHead(500); res.end('{}') } })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as { port: number }).port
  config.dashboard.port = port
})
afterEach(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve()))
  await owner.close()
  expect(owner.status().phase).toBe('closed')
  await rm(wallet, { recursive: true, force: true })
})
async function http(path: string, body?: unknown, client = 'dashboard') {
  return new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, agent: false,
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'X-Dhakira-Client': client, 'Content-Type': 'application/json' } }, res => {
      let text = ''
      res.on('data', b => { text += b })
      res.once('error', reject)
      res.once('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text) }))
    })
    req.once('error', reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}
it('P1 exact HTTP body and owner labels reject alternate permission and identities', async () => {
  for (const body of [null, [], { content: '' }, { content: 'x'.repeat(10001) },
    { content: 'x', allow: true }, { content: 'x', tool: 'codex' },
    { content: 'x', eventId: 'event_short' }, { content: 'x', eventId: eventId.toUpperCase() },
    { content: 'x', privacyAcknowledgment: null },
    { content: 'x', privacyAcknowledgment: { kind: 'record-while-paused' } }]) {
    expect((await http('/api/record', body)).status).toBe(400)
  }
  expect((await http('/api/record', { content: 'x' }, 'hook')).status).toBe(403)
  expect((await http('/api/record?allow=true', { content: 'x' })).status).toBe(400)
  expect(record).not.toHaveBeenCalled()
  for (const value of ['clone', 'missing'] as const) {
    mode = value
    expect((await http('/api/record', { content: 'x' })).body.code).toBe('owner_required')
  }
  expect(record).not.toHaveBeenCalled()
})
it('P2 shared adapter accepts data only and keeps the exact pre-redaction digest vectors', async () => {
  const modulePath = '../../src/owner-record-adapter.js'
  const { parseOwnerRecordInput } = await import(modulePath)
  let getters = 0
  expect(() => parseOwnerRecordInput({ get content() { getters++; return 'x' } })).toThrow()
  expect(getters).toBe(0)
  for (const value of [new Date(), Object.assign(Object.create({}), { content: 'x' }),
    { content: 'x', capture: {} }, { content: 'x', privacyAcknowledgment: { kind: 'record-while-paused',
      eventId, privacyRevision: 'prv_' + 'a'.repeat(64), normalizedContentDigest: recordContentDigest('x') } }])
    expect(() => parseOwnerRecordInput(value)).toThrow()
  expect(recordContentDigest(' x ')).toBe(recordContentDigest('x'))
  expect(recordContentDigest('a\r\nb')).not.toBe(recordContentDigest('a\nb'))
  expect(recordContentDigest('é')).not.toBe(recordContentDigest('e\u0301'))
  const secret = 'sk-' + 's'.repeat(40)
  expect(recordContentDigest(secret)).not.toBe(recordContentDigest('[REDACTED]'))
  for (const content of ['a\r\nb', 'e\u0301', secret, 'inside\n## Assistant\nkept\n---\ntext']) {
    const response = await http('/api/record/preview', { content, eventId })
    expect(response.status).toBe(200)
    expect(response.body.normalizedContentDigest).toBe(recordContentDigest(content))
  }
  expect(record).not.toHaveBeenCalled()
})
it('P4 explicit project resolver is pure, preserves canonical IDs and refuses unknown scope', async () => {
  const before = await readFile(join(wallet, 'config.yaml'), 'utf8')
  for (const [input, projectId] of [['My Project', 'explicit:my-project'], ['explicit:Keep', 'explicit:Keep']]) {
    const result = await http('/api/policy/resolve-project', { input })
    expect(result).toEqual({ status: 200, body: { projectId } })
  }
  for (const body of [{ input: 'global' }, { input: 'fp:abc' }, { input: '*' },
    { input: 'bad\nname' }, { input: ' x' }, { input: 'x', extra: true }])
    expect((await http('/api/policy/resolve-project', body)).status).toBe(400)
  expect((await http('/api/policy/resolve-project?x=1', { input: 'x' })).status).toBe(400)
  expect((await http('/api/policy/resolve-project', { input: 'x' }, 'hook')).status).toBe(403)
  expect(await readFile(join(wallet, 'config.yaml'), 'utf8')).toBe(before)
})
it('P5 preflight retains exact submitted identity and distinguishes entered engine ambiguity', async () => {
  for (const id of [eventId, 'event_' + 'b'.repeat(64)]) {
    const result = await http('/api/record', { content: 'x', eventId: id })
    expect(result.status).toBe(200)
    expect(result.body.submitted).toEqual({ eventId: id,
      normalizedContentDigest: recordContentDigest('x'), acknowledgedPrivacyRevision: null })
  }
  const opts = record.mock.calls[0][2]
  expect(opts).toMatchObject({ eventId, incognito: false, capture: { authorize: expect.any(Function) } })
  expect(Object.keys(opts.capture)).toEqual(['authorize'])
  record.mockResolvedValueOnce({ ok: false, error: new Error('DO_NOT_ECHO_CONTENT') })
  const result = await http('/api/record', { content: 'x', eventId })
  expect(result.status).toBe(503)
  expect(result.body).toMatchObject({ ok: false, code: 'record_unconfirmed', eventId })
  expect(JSON.stringify(result.body)).not.toContain('DO_NOT_ECHO_CONTENT')
  record.mockResolvedValueOnce({ ok: true, value: { eventId, id: 'wrong', durable: true } })
  expect((await http('/api/record', { content: 'x', eventId })).status).toBe(503)
})
