import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  type CapturePlan,
  type CaptureReceipt,
  readCapturePlan,
  readCommittedCapture,
} from '../../src/capture/commit.ts'
import { getDefaults } from '../../src/config/defaults.ts'
import {
  captureConversationOnce,
  createCaptureConversation,
  registerDaemonTransports,
} from '../../src/index.ts'
import { ingestTrace } from '../../src/ingest.ts'
import { parseAnthropicRequest } from '../../src/proxy/anthropic.ts'
import { createProxyServer } from '../../src/proxy/server.ts'
import { createWalletStore, getStoreRuntime } from '../../src/retrieval/store.ts'
import {
  commitOwnerPrivacy,
  previewOwnerPrivacy,
  readOwnerPrivacy,
} from '../../src/store/owner-privacy.ts'
import {
  bindOwnerPrivacyMirror,
  isOwnerPrivacyMirrorBound,
} from '../../src/store/owner-privacy-mirror.ts'
import { withWalletWriteLock } from '../../src/store/wallet-lock.ts'
import { inspectWalletRuntime, type WalletRuntime } from '../../src/store/wallet-runtime.ts'

function gate<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Watchdog: ${label}`)), 10_000)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}
async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}
async function close(server?: Server): Promise<void> {
  if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
}
it('plain-config runtime retains upstream and descendant capture across cutoff with a separate runtime-only held job', async () => {
  const wallet = await mkdtemp(join(tmpdir(), 'proxy-runtime-'))
  const opened = await createWalletStore(wallet)
  if (!opened.ok) throw opened.error
  const store = opened.value,
    runtime = getStoreRuntime(store)
  if (!runtime) throw new Error('Expected owned store')
  const db = store.internal.db
  const upstreamReady = gate(),
    releaseUpstream = gate(),
    archiveReady = gate(),
    releaseCapture = gate()
  const jobReady = gate(),
    releaseJob = gate(),
    committed = gate<CaptureReceipt>()
  let proxy: Server | undefined
  let request: Promise<string> | undefined
  const upstream = createServer((req, res) => {
    void (async () => {
      for await (const _chunk of req) {
        /* Drain the complete synthetic request. */
      }
      upstreamReady.resolve()
      await releaseUpstream.promise
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'synthetic-response',
          object: 'chat.completion',
          model: 'synthetic',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content:
                  'We selected PostgreSQL for its JSONB support and partial indexes, preserving the application query requirements.',
              },
              finish_reason: 'stop',
            },
          ],
        }),
      )
    })().catch(() => res.destroy())
  })
  // This independent job owns runtime lifetime only, never a fact lock.
  const held = runtime.run('test:runtime-only-held-job', async () => {
    jobReady.resolve()
    await releaseJob.promise
  })
  try {
    await jobReady.promise
    const upstreamPort = await listen(upstream)
    const config = { ...getDefaults(), walletDir: wallet }
    config.capture.pipelineVersion = 'v1'
    config.tools = [
      {
        name: 'cursor',
        provider: 'openai',
        apiKey: 'synthetic-local-key',
        baseUrl: `http://127.0.0.1:${upstreamPort}`,
      },
    ]
    const capture = createCaptureConversation(config, store, {
      deferIndex: true,
      afterOutput: async (index) => {
        if (index === 0) {
          archiveReady.resolve()
          await releaseCapture.promise
        }
      },
      onCommitted: (receipt) => committed.resolve(receipt),
    })
    proxy = createProxyServer(config, {
      runRequest: (work) => runtime.run('http:proxy', work),
      captureConversation: capture,
    })
    const closeTransports = await registerDaemonTransports(runtime, [proxy])
    const proxyPort = await listen(proxy)
    request = fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer synthetic-local-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'synthetic',
        messages: [
          {
            role: 'user',
            content:
              'For this application we chose PostgreSQL because JSONB and partial indexes preserve our specific query requirements. Remember the rationale behind this database decision.',
          },
        ],
      }),
    }).then(async (response) => {
      expect(response.status).toBe(200)
      return response.text()
    })
    await bounded(upstreamReady.promise, 'upstream accepted')
    runtime.beginDrain()
    const transports = closeTransports()
    await expect(runtime.close({ timeoutMs: 1 })).rejects.toMatchObject({
      code: 'WALLET_DRAIN_PENDING',
    })
    expect(runtime.status().pending).toContain('http:proxy')
    releaseUpstream.resolve()
    await bounded(archiveReady.promise, 'admitted capture reached archive')
    await bounded(request, 'client response')
    await bounded(transports, 'transport closed')
    expect(proxy.listening).toBe(false)
    expect(runtime.status().pending).toContain('capture:proxy')
    expect((await inspectWalletRuntime(wallet)).status).toBe('live')
    releaseCapture.resolve()
    const receipt = await bounded(committed.promise, 'committed capture')
    expect(receipt.durable).toBe(true)
    expect(runtime.status().pending).toContain('test:runtime-only-held-job')
    const verified = await readCommittedCapture(wallet, receipt.eventId)
    expect(verified.ok && verified.value?.durable).toBe(true)
    releaseJob.resolve()
    await held
    await runtime.close()
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
  } finally {
    releaseUpstream.resolve()
    releaseCapture.resolve()
    releaseJob.resolve()
    await held.catch(() => {})
    await request?.catch(() => {})
    await close(proxy)
    await close(upstream)
    expect(proxy?.listening ?? false).toBe(false)
    expect(upstream.listening).toBe(false)
    await runtime.close({ timeoutMs: 10_000 })
    expect(Reflect.get(db, 'open')).toBe(false)
    expect(runtime.status().phase).toBe('closed')
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
    await rm(wallet, { recursive: true, force: true })
  }
}, 30_000)

async function captureFiles(wallet: string, folder: string): Promise<string[]> {
  return readdir(join(wallet, folder), { recursive: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    },
  )
}
async function setPaused(runtime: WalletRuntime, enabled: boolean) {
  return runtime.run('test:privacy-change', async () => {
    const snapshot = await readOwnerPrivacy(runtime)
    if (!snapshot.revision) throw new Error('Expected authoritative privacy revision')
    const preview = await previewOwnerPrivacy(runtime, {
      expectedRevision: snapshot.revision,
      change: { kind: 'set-paused', enabled },
    })
    return commitOwnerPrivacy(runtime, {
      operationId: preview.operationId,
      previewDigest: preview.previewDigest,
      expectedRevision: preview.expectedRevision,
      confirmation: 'apply',
    })
  })
}

it('distinct held fact lock denies capture while pause completes, with no queued replay after release', async () => {
  const wallet = await mkdtemp(join(tmpdir(), 'proxy-fact-busy-'))
  const opened = await createWalletStore(wallet, { modelsResident: false })
  if (!opened.ok) throw opened.error
  const store = opened.value
  const runtime = getStoreRuntime(store)
  if (!runtime) throw new Error('Expected owned store')
  const db = store.internal.db
  const entered = gate(),
    release = gate()
  const committed: CaptureReceipt[] = []
  let heldSettled = false
  const held = runtime
    .run('test:distinct-fact-holder', () =>
      withWalletWriteLock(wallet, async () => {
        entered.resolve()
        await release.promise
      }),
    )
    .then(() => {
      heldSettled = true
    })
  const config = { ...getDefaults(), walletDir: wallet }
  const input = (eventId: string) => ({
    tool: 'claude-code',
    projectId: 'alpha',
    sessionId: 'distinct-fact-session',
    eventId,
    messages: [
      {
        role: 'user' as const,
        content:
          'We chose PostgreSQL for this service because JSONB and partial indexes fit our query requirements.',
      },
      {
        role: 'assistant' as const,
        content:
          'The PostgreSQL decision is recorded; use JSONB for flexible attributes and partial indexes for active rows.',
      },
    ],
  })
  const integration = { onCommitted: (receipt: CaptureReceipt) => committed.push(receipt) }
  const noContent = async () => {
    for (const folder of ['sources/capture-plans', 'sources/captures', 'conversations', 'turns'])
      expect(await captureFiles(wallet, folder)).toEqual([])
    expect(store.internal.getActiveDocumentPaths('turns')).toEqual([])
    expect(committed).toEqual([])
  }
  try {
    await entered.promise
    const denied = await ingestTrace({ store, config, capture: integration }, input('held-attempt'))
    expect(denied).toMatchObject({
      ok: false,
      captured: false,
      durable: false,
      turnPairs: 0,
      reason: 'capture_not_authorized_or_prepare_failed',
    })
    expect(heldSettled).toBe(false)
    expect(runtime.status().pending).toContain('test:distinct-fact-holder')
    await noContent()
    expect(await setPaused(runtime, true)).toMatchObject({ state: 'complete', durable: true })
    expect(heldSettled).toBe(false)
    expect(runtime.status().pending).toContain('test:distinct-fact-holder')
    await noContent()
    release.resolve()
    await held
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(runtime.status().pending).toEqual([])
    await noContent()
    // New explicit authorization and a different event, never replay of denied content.
    expect(await setPaused(runtime, false)).toMatchObject({ state: 'complete', durable: true })
    const fresh = await ingestTrace(
      { store, config, capture: integration },
      input('fresh-after-resume'),
    )
    expect(fresh).toMatchObject({
      ok: true,
      captured: true,
      durable: true,
      indexed: true,
      turnPairs: 1,
    })
    expect(committed).toHaveLength(1)
    expect(committed[0].eventId).toBe(fresh.eventId)
    expect(fresh.eventId).not.toBe(denied.eventId)
    expect(store.internal.getActiveDocumentPaths('turns')).toHaveLength(1)
    expect(await store.searchLex('PostgreSQL', { collection: 'turns' })).toHaveLength(1)
    const receipt = await readCommittedCapture(wallet, committed[0].eventId)
    expect(receipt.ok && receipt.value?.durable).toBe(true)
  } finally {
    release.resolve()
    await held
    await store.close()
    expect(Reflect.get(db, 'open')).toBe(false)
    expect(runtime.status().phase).toBe('closed')
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
    await rm(wallet, { recursive: true, force: true })
  }
})

it.each([
  'before output',
  'afterOutput',
] as const)('same config owner mirror denies capture at drain %s with truthful partial bytes', async (boundary) => {
  const wallet = await mkdtemp(join(tmpdir(), 'proxy-mirror-drain-'))
  const opened = await createWalletStore(wallet, { modelsResident: false })
  if (!opened.ok) throw opened.error
  const store = opened.value
  const runtime = getStoreRuntime(store)
  if (!runtime) throw new Error('Expected owned store')
  const db = store.internal.db
  const upstreamReady = gate(),
    releaseUpstream = gate(),
    archiveReady = gate(),
    releaseCapture = gate()
  const captureFinished = gate()
  const committed: CaptureReceipt[] = []
  const outputs: number[] = []
  const plans: CapturePlan[] = []
  let proxy: Server | undefined
  let request: Promise<string> | undefined
  let captureTask: Promise<void> | undefined
  let captureError: unknown
  let captureCalls = 0
  const upstream = createServer((req, res) => {
    void (async () => {
      for await (const _chunk of req) {
        /* Drain the synthetic request. */
      }
      upstreamReady.resolve()
      await releaseUpstream.promise
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'synthetic-response',
          object: 'chat.completion',
          model: 'synthetic',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content:
                  'We selected PostgreSQL for its JSONB support and partial indexes, preserving the application query requirements.',
              },
              finish_reason: 'stop',
            },
          ],
        }),
      )
    })().catch(() => res.destroy())
  })
  try {
    const upstreamPort = await listen(upstream)
    const config = { ...getDefaults(), walletDir: wallet }
    config.capture.pipelineVersion = 'v1'
    config.tools = [
      {
        name: 'cursor',
        provider: 'openai',
        apiKey: 'synthetic-fixture-key',
        baseUrl: 'http://127.0.0.1:' + upstreamPort,
      },
    ]
    await runtime.run('test:bind-mirror', () => bindOwnerPrivacyMirror(config, runtime))
    expect(isOwnerPrivacyMirrorBound(config, runtime)).toBe(true)
    expect(config.incognito).toBe(false)
    proxy = createProxyServer(config, {
      runRequest: (work) => runtime.run('http:proxy', work),
      captureConversation: (normalized, responseBody) => {
        captureCalls++
        // Observe the exported engine promise; do not replace any owner/store method.
        captureTask = captureConversationOnce(normalized, responseBody, config, store, {
          deferIndex: true,
          authorize: async (plan) => {
            plans.push(plan)
          },
          afterOutput: async (index) => {
            outputs.push(index)
            if (index === 0) {
              archiveReady.resolve()
              await releaseCapture.promise
            }
          },
          onCommitted: (receipt) => {
            committed.push(receipt)
          },
        })
        void captureTask.then(
          () => captureFinished.resolve(),
          (error: unknown) => {
            captureError = error
            captureFinished.resolve()
          },
        )
      },
    })
    const closeTransports = await registerDaemonTransports(runtime, [proxy])
    const proxyPort = await listen(proxy)
    request = fetch('http://127.0.0.1:' + proxyPort + '/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer synthetic-fixture-key',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'synthetic',
        messages: [
          {
            role: 'user',
            content:
              'For this application we chose PostgreSQL because JSONB and partial indexes preserve our specific query requirements. Remember the rationale behind this database decision.',
          },
        ],
      }),
    }).then(async (response) => {
      expect(response.status).toBe(200)
      return response.text()
    })
    await bounded(upstreamReady.promise, 'mirror upstream accepted')
    if (boundary === 'before output') runtime.beginDrain()
    releaseUpstream.resolve()
    if (boundary === 'afterOutput') {
      await bounded(archiveReady.promise, 'mirror first real archive output')
      expect(outputs).toEqual([0])
      expect(runtime.status().pending).toContain('capture:proxy')
      runtime.beginDrain()
    }
    expect(config.incognito).toBe(true)
    expect(isOwnerPrivacyMirrorBound(config, runtime)).toBe(true)
    const transports = closeTransports()
    releaseCapture.resolve()
    expect(await bounded(request, 'mirror client response')).toContain('PostgreSQL')
    if (boundary === 'afterOutput') {
      await bounded(captureFinished.promise, 'mirror capture actually settled')
      await captureTask
    }
    expect(captureError).toBeUndefined()
    await bounded(transports, 'mirror HTTP transport closed')
    expect(captureCalls).toBe(boundary === 'before output' ? 0 : 1)
    if (boundary === 'before output') expect(captureTask).toBeUndefined()
    expect(proxy.listening).toBe(false)
    expect(committed).toEqual([])
    expect(store.internal.getActiveDocumentPaths('turns')).toEqual([])
    if (boundary === 'before output') {
      expect(plans).toEqual([])
      expect(outputs).toEqual([])
      for (const folder of ['sources/capture-plans', 'sources/captures', 'conversations', 'turns'])
        expect(await captureFiles(wallet, folder)).toEqual([])
    } else {
      expect(plans.length).toBeGreaterThan(0)
      expect(outputs).toEqual([0])
      const plan = plans[0]
      expect(plan.outputs[0].kind).toBe('archive')
      expect(await readFile(join(wallet, plan.outputs[0].path), 'utf8')).toBe(
        plan.outputs[0].content,
      )
      for (const output of plan.outputs.slice(1))
        await expect(readFile(join(wallet, output.path), 'utf8')).rejects.toMatchObject({
          code: 'ENOENT',
        })
      const saved = await readCapturePlan(wallet, plan.eventId)
      expect(saved.ok && saved.value).toEqual(plan)
      const receipt = await readCommittedCapture(wallet, plan.eventId)
      expect(receipt.ok && receipt.value).toBeNull()
      expect(await captureFiles(wallet, 'sources/captures')).toEqual([])
      expect(await captureFiles(wallet, 'turns')).toEqual([])
    }
    expect(runtime.status().pending).toEqual([])
    await runtime.close()
    expect(runtime.status().phase).toBe('closed')
    expect(Reflect.get(db, 'open')).toBe(false)
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
  } finally {
    releaseUpstream.resolve()
    releaseCapture.resolve()
    await request?.catch(() => {})
    await captureTask?.catch(() => {})
    await close(proxy)
    await close(upstream)
    expect(proxy?.listening ?? false).toBe(false)
    expect(upstream.listening).toBe(false)
    await runtime.close({ timeoutMs: 10_000 })
    expect(Reflect.get(db, 'open')).toBe(false)
    expect(runtime.status().phase).toBe('closed')
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
    await rm(wallet, { recursive: true, force: true })
  }
})

it('does not publish an already queued proxy reply after a pause and a separate resume', async () => {
  const wallet = await mkdtemp(join(tmpdir(), 'proxy-queued-privacy-'))
  const opened = await createWalletStore(wallet, { modelsResident: false })
  if (!opened.ok) throw opened.error
  const store = opened.value
  const runtime = getStoreRuntime(store)
  if (!runtime) throw new Error('Expected owned store')
  const config = { ...getDefaults(), walletDir: wallet }
  const held = gate(),
    release = gate(),
    waiting = gate()
  const receipts: CaptureReceipt[] = []
  const tasks: Promise<void>[] = []
  const submit = (project: string, queued = false) => {
    const body = {
      model: 'synthetic',
      max_tokens: 128,
      messages: [{ role: 'user', content: `Which ferry should we take to ${project} tonight?` }],
    }
    const parsed = parseAnthropicRequest(body, { 'x-dhakira-project': project }, 'claude-code')
    if (!parsed.ok) throw parsed.error
    const answer = Buffer.from(
      JSON.stringify({
        content: [{ type: 'text', text: `Choose the evening ferry to ${project}.` }],
      }),
    )
    return captureConversationOnce(parsed.value, answer, config, store, {
      deferIndex: true,
      get privacy() {
        if (queued) waiting.resolve()
        return undefined // use the actual owner admission path
      },
      afterOutput: async (index) => {
        if (!queued && index === 0) {
          held.resolve()
          await release.promise
        }
      },
      onCommitted: (receipt) => {
        receipts.push(receipt)
      },
    })
  }
  try {
    tasks.push(submit('first'))
    await bounded(held.promise, 'first archive published')
    tasks.push(submit('second', true))
    await bounded(waiting.promise, 'second capture entered admission')
    expect(runtime.status().pending).toContain('capture:proxy')
    await setPaused(runtime, true)
    expect((await runtime.run('test:paused', () => readOwnerPrivacy(runtime))).paused).toBe(true)
    await setPaused(runtime, false)
    expect((await runtime.run('test:resumed', () => readOwnerPrivacy(runtime))).paused).toBe(false)
    release.resolve()
    await Promise.all(tasks)
    expect(receipts).toEqual([])
    expect(await captureFiles(wallet, 'sources/captures')).toEqual([])
    expect(await captureFiles(wallet, 'turns')).toEqual([])
    expect(
      (await captureFiles(wallet, 'sources/capture-plans')).filter((p) => p.endsWith('.json')),
    ).toHaveLength(1)
  } finally {
    release.resolve()
    await Promise.allSettled(tasks)
    await store.close()
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
    await rm(wallet, { recursive: true, force: true })
  }
}, 30_000)
