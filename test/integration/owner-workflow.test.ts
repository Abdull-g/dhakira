// Real HTTP -> canonical files -> real lexical index -> lifecycle -> composed recall.
// Only the enrichment trigger and model search are disabled; no real user wallet.
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runOwnerCommand } from '../../src/cli-owner.ts'
import { getDefaults } from '../../src/config/defaults.ts'
import { createApiHandler } from '../../src/dashboard/api.ts'
import { recallOnce } from '../../src/recall.ts'
import { searchTurns } from '../../src/retrieval/search.ts'
import { createWalletStore, getStoreRuntime } from '../../src/retrieval/store.ts'

vi.mock('../../src/extraction/trigger.js', () => ({
  maybeTriggerExtraction: vi.fn().mockResolvedValue(undefined),
}))
let walletDir: string
let server: Server
let store: QMDStore
let baseUrl: string
const projectId = 'explicit:shop'
const messages = [
  {
    role: 'user',
    content:
      'We decided to use PostgreSQL for order storage because relational transactions are required.',
  },
  {
    role: 'assistant',
    content:
      'PostgreSQL is the accepted decision for order storage and its relational constraints.',
  },
]
async function request(path: string, body?: unknown) {
  const response = await fetch(baseUrl + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Dhakira-Client': 'dashboard' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}
beforeEach(async () => {
  walletDir = await mkdtemp(join(tmpdir(), 'dhakira-owner-workflow-'))
  const config = getDefaults()
  config.walletDir = walletDir
  const opened = await createWalletStore(walletDir, { modelsResident: false })
  if (!opened.ok) throw opened.error
  store = opened.value
  const noModels = new Proxy(store, {
    get(target, key) {
      if (key === 'search' || key === 'embed')
        return async () => {
          throw new Error('Models disabled in owner workflow fixture')
        }
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const handler = createApiHandler({ config, store: noModels, runtime: getStoreRuntime(store) })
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
  expect(
    (await request('/api/policy', { mode: 'same-project', acknowledgeLegacyOmission: true }))
      .status,
  ).toBe(200)
  expect(
    (
      await request('/api/ingest', {
        tool: 'codex',
        sessionId: 'fixture',
        turnId: 'one',
        projectId,
        messages,
      })
    ).body.durable,
  ).toBe(true)
})
afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await store.close()
  await rm(walletDir, { recursive: true, force: true })
})
async function sourceDetail() {
  const turns = (await request('/api/turns')).body
  expect(turns).toHaveLength(1)
  return (await request(`/api/lifecycle/records/turn/${turns[0].id}`)).body
}
async function apply(kind: string, replacement?: string) {
  const source = await sourceDetail()
  const preview = await request('/api/lifecycle/preview', {
    kind,
    projectId,
    target: source.ref,
    replacement,
  })
  expect(preview.status).toBe(200)
  const commit = await request('/api/lifecycle/commit', {
    operationId: preview.body.operationId,
    previewDigest: preview.body.previewDigest,
    confirmation: 'apply',
  })
  expect(commit.status).toBe(200)
  expect(commit.body).toMatchObject({ durable: true, state: 'complete', index: 'rebuild-pending' })
  return commit.body
}

describe('owner lifecycle through real APIs', () => {
  it('corrects a captured source before reindexing and never presents the old source as current', async () => {
    const before = await request('/api/recall', { query: 'PostgreSQL', projectId })
    expect(before.body.text).toContain('PostgreSQL')
    const receipt = await apply(
      'correct',
      'Use SQLite rather than PostgreSQL for this offline order fixture. The deployment must work without a network service.',
    )
    const after = await request('/api/recall', { query: 'PostgreSQL', projectId })
    expect(after.body.text).toContain('Use SQLite')
    expect(after.body.receipt).toMatchObject({
      outcome: 'prepared',
      delivery: 'unverified',
      includedClaimIds: [receipt.replacementId],
    })
    expect(after.body.receipt.outputHash).toBe(
      createHash('sha256').update(after.body.text).digest('hex'),
    )
    expect(after.body.text).not.toContain('We decided to use PostgreSQL')
    expect((await sourceDetail()).state).toBe('historical')
    const replacement = await request(`/api/lifecycle/records/claim/${receipt.replacementId}`)
    expect(replacement.body.authority).toBe('owner-confirmed')
    expect(replacement.body.text).toContain('Use SQLite')
  }, 20_000)
  it('retirement suppresses old index evidence without erasing its historical source', async () => {
    await apply('retire')
    const recall = await request('/api/recall', { query: 'PostgreSQL', projectId })
    expect(recall.body.text).toBeNull()
    expect((await sourceDetail()).state).toBe('historical')
    expect((await request('/api/turns')).body).toHaveLength(1)
  }, 20_000)
  it('does not disclose a source to another project even when it matches the query', async () => {
    const result = await request('/api/recall', {
      query: 'PostgreSQL',
      projectId: 'explicit:unrelated',
    })
    expect(result.body.text).toBeNull()
  }, 20_000)
  it('inspects and confirms the same persisted operation through the CLI and replays without another mutation', async () => {
    const source = await sourceDetail()
    const preview = await request('/api/lifecycle/preview', {
      kind: 'retire',
      projectId,
      target: source.ref,
    })
    expect(preview.status).toBe(200)
    const output: string[] = []
    const errors: string[] = []
    const deps = {
      port: Number(new URL(baseUrl).port),
      output: (line: string) => output.push(line),
      error: (line: string) => errors.push(line),
    }
    expect(await runOwnerCommand(['operation', preview.body.operationId], deps)).toBe(0)
    expect(JSON.parse(output.at(-1) ?? '{}')).toMatchObject({
      status: 'prepared',
      preview: { previewDigest: preview.body.previewDigest },
    })
    expect((await sourceDetail()).state).toBe('current')
    const command = ['commit', preview.body.operationId, preview.body.previewDigest, '--confirm']
    expect(await runOwnerCommand(command, deps)).toBe(0)
    const receipt = JSON.parse(output.at(-1) ?? '{}')
    expect(receipt).toMatchObject({
      state: 'complete',
      durable: true,
      operationId: preview.body.operationId,
    })
    expect(await runOwnerCommand(command, deps)).toBe(0)
    expect(JSON.parse(output.at(-1) ?? '{}')).toEqual(receipt)
    expect((await request('/api/lifecycle/operations')).body.operationIds).toEqual([])
    expect((await sourceDetail()).state).toBe('historical')
    expect((await request('/api/turns')).body).toHaveLength(1)
    expect(errors).toEqual([])
  }, 20_000)
  it('recalls a just-captured source directly through owned engine APIs without enrichment or an ambient runtime frame', async () => {
    // Only hybrid/model search is stubbed. Actual ownership, SQLite lexical
    // retrieval, completion-marker validation, files and canonical recall run.
    const hybrid = vi.spyOn(store, 'search').mockRejectedValue(new Error('Models disabled'))
    try {
      const found = await searchTurns(store, { query: 'PostgreSQL', projectId, scopeMode: 'only' })
      expect(found.ok).toBe(true)
      if (!found.ok) throw found.error
      expect(found.value).toHaveLength(1)
      expect(found.value[0]?.turnPair.userContent).toContain('PostgreSQL')
      const config = getDefaults()
      config.walletDir = walletDir
      const prepared = await recallOnce({ config, store }, { query: 'PostgreSQL', projectId })
      expect(prepared.text).toContain('PostgreSQL')
      expect(prepared.receipt).toMatchObject({ outcome: 'prepared', delivery: 'unverified' })
    } finally {
      hybrid.mockRestore()
    }
  }, 20_000)

})
