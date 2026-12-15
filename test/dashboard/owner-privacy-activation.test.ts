import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, request, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { getDefaults } from '../../src/config/defaults.js'
import { createApiHandler } from '../../src/dashboard/api.js'
import { handleOwnerPrivacyApi } from '../../src/dashboard/owner-privacy-api.js'
import { ingestTrace } from '../../src/ingest.js'
import { createProxyServer } from '../../src/proxy/server.js'
import { recallOnce, takePreparedRecall, withValidatedRecallDelivery } from '../../src/recall.js'
import { createWalletStore } from '../../src/retrieval/store.js'
import {
  admitOwnerPrivacy,
  commitOwnerPrivacy,
  previewOwnerPrivacy,
  readOwnerPrivacy,
  readOwnerPrivacyOperation,
  withOwnerPrivacyEffect,
} from '../../src/store/owner-privacy.js'
import { bindOwnerPrivacyMirror } from '../../src/store/owner-privacy-mirror.js'
import { initializeVerifiedPolicy } from '../../src/store/policy.js'
import { openWalletRuntime } from '../../src/store/wallet-runtime.js'
import { gate, waitForPrivacyIdle } from '../helpers/owner-privacy-activation.js'

it('activates exact privacy routes only under an actual bound owner; preserves consent and YAML', async () => {
  const wallet = await realpath(await mkdtemp(join(tmpdir(), 'owner-privacy-activation-')))
  const config = getDefaults()
  config.walletDir = wallet
  config.retrieval.modelsResident = false
  const original = `# unrelated bytes stay
incognito: false
other: synthetic
`
  await writeFile(join(wallet, 'config.yaml'), original)
  const owner = await openWalletRuntime(wallet)
  const result = await createWalletStore(wallet, { runtime: owner, modelsResident: false })
  if (!result.ok) throw result.error
  const store = result.value
  const db = store.internal.db
  let server: Server | undefined
  let closedSockets = 0,
    sockets = 0,
    responses = 0,
    closedResponses = 0
  try {
    // RED executes real routes before the binding module exists. No fake permit.
    const mirrorPath = '../../src/store/owner-privacy-mirror.js'
    try {
      const { bindOwnerPrivacyMirror } = await import(mirrorPath)
      await owner.run('startup:mirror', () => bindOwnerPrivacyMirror(config, owner))
    } catch (error) {
      if (!String(error).includes('Cannot find module')) throw error
    }
    const handler = createApiHandler({ config, store, runtime: owner })
    server = createServer((req, res) => {
      responses++
      res.once('close', () => closedResponses++)
      void handler(req, res).catch(() => {
        res.writeHead(500)
        res.end('{}')
      })
    })
    server.on('connection', (socket) => {
      sockets++
      socket.once('close', () => closedSockets++)
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    config.dashboard.port = port
    async function http(path: string, body?: unknown, client = 'dashboard') {
      return new Promise<{
        status: number
        body: import('../../src/store/owner-privacy.js').PrivacyPreview &
          import('../../src/store/owner-privacy.js').PrivacyReceipt &
          import('../../src/store/owner-privacy.js').PrivacyOperation & {
            privacy: import('../../src/store/owner-privacy.js').PrivacySnapshot
            status: string
          }
      }>((resolve, reject) => {
        const req = request(
          {
            host: '127.0.0.1',
            port,
            path,
            method: body ? 'POST' : 'GET',
            headers: {
              'X-Dhakira-Client': client,
              'Content-Type': 'application/json',
              Connection: 'close',
            },
          },
          (res) => {
            let text = ''
            res.on('data', (b) => (text += b))
            res.once('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text) }))
          },
        )
        req.once('error', reject)
        req.end(body ? JSON.stringify(body) : undefined)
      })
    }
    const before = await http('/api/policy')
    expect(before.status).toBe(200)
    expect(before.body.status).toBe('needs-review')
    expect(before.body.privacy).toMatchObject({ paused: false, status: 'legacy' })
    const p = await http('/api/policy/preview', {
      expectedRevision: before.body.privacy.revision,
      change: { kind: 'set-paused', enabled: true },
    })
    expect(p.status).toBe(200)
    expect(await readFile(join(wallet, 'config.yaml'), 'utf8')).toBe(original)
    const exclusion = await http('/api/policy/preview', {
      expectedRevision: p.body.expectedRevision,
      change: { kind: 'exclude-project', projectId: 'explicit:other' },
    })
    expect(exclusion.status).toBe(200)
    const c = await http('/api/policy/commit', {
      operationId: p.body.operationId,
      previewDigest: p.body.previewDigest,
      expectedRevision: p.body.expectedRevision,
      confirmation: 'apply',
    })
    expect(c.status).toBe(200)
    expect(c.body).toMatchObject({ state: 'complete', durable: true, changed: true })
    expect(config.incognito).toBe(true)
    const stale = await http('/api/policy/commit', {
      operationId: exclusion.body.operationId,
      previewDigest: exclusion.body.previewDigest,
      expectedRevision: exclusion.body.expectedRevision,
      confirmation: 'apply',
    })
    expect(stale.status).toBe(409)
    const bytes = await readFile(join(wallet, 'config.yaml'), 'utf8')
    expect(bytes).toContain(`# unrelated bytes stay
`)
    expect(bytes).toContain(`other: synthetic
`)
    const no = await http('/api/incognito', { enabled: true })
    expect(no.status).toBe(200)
    expect(no.body).toMatchObject({
      state: 'complete',
      changed: false,
      toRevision: c.body.toRevision,
    })
    expect(await readFile(join(wallet, 'config.yaml'), 'utf8')).toBe(bytes)
    expect((await http('/api/incognito', { enabled: false }, 'hook')).status).toBe(403)
    const resume = await http('/api/incognito', { enabled: false })
    expect(resume.body).toMatchObject({ state: 'complete', changed: true })
    expect(config.incognito).toBe(false)
    const historical = await http('/api/policy/operations/' + p.body.operationId)
    expect(historical.body.historical).toBe(true)
    expect(historical.body.current.paused).toBe(false)
    expect((await http('/api/policy')).body.status).toBe('needs-review')
  } finally {
    if (server?.listening)
      await new Promise<void>((resolve, reject) =>
        server!.close((e) => (e ? reject(e) : resolve())),
      )
    await new Promise<void>((resolve) => setImmediate(resolve))
    await owner.close({ timeoutMs: 3000 })
    expect(owner.status().phase).toBe('closed')
    expect(Reflect.get(db, 'open')).toBe(false)
    expect(closedSockets).toBe(sockets)
    expect(closedResponses).toBe(responses)
    console.log(
      'C1_RESOURCES',
      JSON.stringify({
        ownerClosed: true,
        dbClosed: true,
        sockets,
        closedSockets,
        responses,
        closedResponses,
      }),
    )
    await rm(wallet, { recursive: true, force: true })
  }
}, 15000)

it.each([
  'resume',
  'drain',
] as const)('M03/M09/M11 real alias bounded observer retains one task through %s', async (mode) => {
  const wallet = await realpath(await mkdtemp(join(tmpdir(), 'owner-privacy-activation-pending-')))
  await writeFile(join(wallet, 'config.yaml'), 'incognito: false')
  const owner = await openWalletRuntime(wallet)
  const config = getDefaults()
  config.walletDir = wallet
  const hold = gate(),
    entered = gate()
  let server: Server | undefined
  let effect: Promise<void> | undefined
  const binding = {
    purpose: 'capture' as const,
    scope: {
      projectId: 'explicit:alpha',
      projectSource: 'explicit' as const,
      tool: 'codex',
      nativeSessionId: 'one',
    },
  }
  let submitted: Promise<unknown> | undefined
  try {
    await owner.run('startup', () => bindOwnerPrivacyMirror(config, owner))
    // Enter a real short effect, then pause waits behind that lifetime. A resume
    // at legacy=false is tested separately below after a paused entered read.
    effect = owner.run('entered-effect', async () => {
      const ticket = await admitOwnerPrivacy(owner, binding)
      await withOwnerPrivacyEffect(owner, ticket, binding, async () => {
        entered.resolve()
        await hold.promise
      })
    })
    await entered.promise
    server = createServer((req, res) => {
      submitted = owner.run('http', async () => {
        await handleOwnerPrivacyApi(req, res, owner, { observerTimeoutMs: 30 })
      })
      void submitted.catch(() => {
        if (!res.destroyed) {
          res.writeHead(503)
          res.end('{}')
        }
      })
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const http = (enabled: boolean) =>
      new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
        const req = request(
          {
            host: '127.0.0.1',
            port,
            path: '/api/incognito',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Dhakira-Client': 'dashboard',
              Connection: 'close',
            },
          },
          (res) => {
            let text = ''
            res.on('data', (b) => (text += b))
            res.once('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text) }))
          },
        )
        req.once('error', reject)
        req.end(JSON.stringify({ enabled }))
      })
    const observed = await http(true)
    expect(observed.status).toBe(503)
    expect(observed.body).toMatchObject({ ok: false, code: 'publication_unconfirmed' })
    expect(observed.body).not.toHaveProperty('receipt')
    expect(observed.body).not.toHaveProperty('state')
    expect(String(observed.body.operationId)).toMatch(/^pop_[a-f0-9]{32}$/)
    expect(config.incognito).toBe(true)
    expect(owner.status().pending).toContain('owner-privacy:legacy-set')
    const busy = await http(false)
    expect(busy.status).toBe(503)
    expect(busy.body.code).toBe('privacy_pending')
    const operationId = String(observed.body.operationId)
    const pending = await owner.run('inspect', () => readOwnerPrivacyOperation(owner, operationId))
    expect(pending.receipt.state).toBe('pending')
    if (mode === 'drain') owner.beginDrain()
    hold.resolve()
    await effect
    await submitted
    await waitForPrivacyIdle(owner)
    expect(config.incognito).toBe(true)
    const text = await readFile(join(wallet, 'config.yaml'), 'utf8')
    expect(text).toContain('incognito: true')
    expect(text.split(operationId).length - 1).toBe(1)
    if (mode !== 'drain') {
      const resume = await http(false)
      expect([200, 503]).toContain(resume.status)
      await submitted
      await waitForPrivacyIdle(owner)
      expect(config.incognito).toBe(false)
      const current = await owner.run('current-after-resume', () => readOwnerPrivacy(owner))
      expect(current.paused).toBe(false)
      await owner.run('fresh', async () => {
        expect(await admitOwnerPrivacy(owner, binding)).toBeDefined()
      })
    }
  } finally {
    hold.resolve()
    await effect?.catch(() => {})
    await submitted?.catch(() => {})
    if (server?.listening) await new Promise<void>((resolve) => server!.close(() => resolve()))
    await owner.close({ timeoutMs: 3000 })
    expect(owner.status().phase).toBe('closed')
    console.log(
      'C1_ALIAS_RESOURCES',
      JSON.stringify({
        mode,
        ownerClosed: true,
        serverClosed: !server?.listening,
        pending: owner.status().pending,
      }),
    )
    await rm(wallet, { recursive: true, force: true })
  }
}, 15000)

it('M03/M12 bound production ingest/recall resume fresh work, hold backlog and revoke copied recall', async () => {
  const wallet = await realpath(await mkdtemp(join(tmpdir(), 'owner-privacy-activation-capture-')))
  await writeFile(join(wallet, 'config.yaml'), 'incognito: false')
  const owner = await openWalletRuntime(wallet),
    config = getDefaults()
  config.walletDir = wallet
  config.retrieval.modelsResident = false
  config.injection.minRelevanceScore = 0
  await owner.run('startup', () => bindOwnerPrivacyMirror(config, owner))
  const result = await createWalletStore(wallet, { runtime: owner, modelsResident: false })
  if (!result.ok) throw result.error
  const store = result.value,
    db = store.internal.db
  const change = async (enabled: boolean) =>
    owner.run('privacy', async () => {
      const s = await readOwnerPrivacy(owner)
      const p = await previewOwnerPrivacy(owner, {
        expectedRevision: s.revision!,
        change: { kind: 'set-paused', enabled },
      })
      return commitOwnerPrivacy(owner, {
        operationId: p.operationId,
        previewDigest: p.previewDigest,
        expectedRevision: p.expectedRevision,
        confirmation: 'apply',
      })
    })
  const input = {
    tool: 'codex',
    projectId: 'explicit:activation',
    sessionId: 'native-one',
    turnId: 'old-held',
    messages: [
      {
        role: 'user' as const,
        content:
          'We chose PostgreSQL for transaction correctness. Remember PostgreSQL for the project database architecture.',
      },
      {
        role: 'assistant' as const,
        content:
          'PostgreSQL preserves relational invariants with transaction correctness. CANARY_C1_FRESH',
      },
    ],
  }
  try {
    const pending = await ingestTrace(
      {
        store,
        config,
        capture: {
          deferIndex: true,
          afterOutput: async () => {
            throw new Error('synthetic owned publication interruption')
          },
        },
      },
      input,
    )
    expect(pending.captureState).toBe('pending')
    await change(true)
    expect(config.incognito).toBe(true)
    expect((await ingestTrace({ store, config }, { ...input, turnId: 'denied' })).captured).toBe(
      false,
    )
    await change(false)
    expect(config.incognito).toBe(false)
    expect((await ingestTrace({ store, config }, input)).captured).toBe(false)
    const fresh = await ingestTrace({ store, config }, { ...input, turnId: 'fresh' })
    expect(fresh).toMatchObject({
      ok: true,
      captured: true,
      captureState: 'committed',
      indexed: true,
    })
    await owner.run('consent', () =>
      initializeVerifiedPolicy(wallet, { mode: 'same-project', acknowledgeLegacyOmission: true }),
    )
    const consent = await readFile(join(wallet, '.lifecycle/policy.json'), 'utf8')
    const query = {
      query: 'PostgreSQL',
      projectId: input.projectId,
      projectSource: 'explicit' as const,
      tool: 'codex',
      nativeSessionId: 'native-one',
    }
    const recalled = await recallOnce({ store, config, runtime: owner }, query)
    expect(recalled.text).toContain('CANARY_C1_FRESH')
    const prepared = takePreparedRecall(recalled)
    expect(prepared).toBeDefined()
    await change(true)
    let sends = 0
    expect(
      await withValidatedRecallDelivery(prepared, () => {
        sends++
        return { response: Promise.resolve(undefined) }
      }),
    ).toBeUndefined()
    expect(sends).toBe(0)
    expect(await readFile(join(wallet, '.lifecycle/policy.json'), 'utf8')).toBe(consent)
    await change(false)
    expect((await recallOnce({ store, config, runtime: owner }, query)).text).toContain(
      'CANARY_C1_FRESH',
    )
    expect(
      ['llama', 'embedModel', 'generateModel', 'rerankModel'].every(
        (key) => store.internal.llm !== undefined && Reflect.get(store.internal.llm, key) === null,
      ),
    ).toBe(true)
  } finally {
    await owner.close({ timeoutMs: 3000 })
    expect(Reflect.get(db, 'open')).toBe(false)
    await rm(wallet, { recursive: true, force: true })
  }
}, 15000)

it('M12 real shared config proxy keeps raw chat flowing while pause prevents capture', async () => {
  const wallet = await realpath(await mkdtemp(join(tmpdir(), 'owner-privacy-activation-proxy-')))
  await writeFile(join(wallet, 'config.yaml'), 'incognito: true')
  const owner = await openWalletRuntime(wallet),
    config = getDefaults()
  config.walletDir = wallet
  await owner.run('startup', () => bindOwnerPrivacyMirror(config, owner))
  const bodies: string[] = [],
    tasks: Promise<unknown>[] = []
  let captures = 0
  const upstream = createServer((req, res) => {
    let body = ''
    req.on('data', (b) => (body += b))
    req.once('end', () => {
      bodies.push(body)
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' })
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'synthetic raw response' } }],
        }),
      )
    })
  })
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  config.tools = [
    {
      name: 'synthetic',
      provider: 'openai',
      apiKey: 'synthetic-local-only',
      baseUrl: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port,
    },
  ]
  const proxy = createProxyServer(config, {
    runRequest: (work) => {
      const task = owner.run('proxy:request', work)
      tasks.push(task)
      return task
    },
    captureConversation: async () => {
      captures++
    },
  })
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  const body = JSON.stringify({
    model: 'synthetic-no-model',
    messages: [{ role: 'user', content: 'RAW_CHAT_CANARY' }],
  })
  try {
    const port = (proxy.address() as { port: number }).port
    const response = await new Promise<{ code: number; body: string }>((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port,
          path: '/v1/chat/completions',
          method: 'POST',
          headers: {
            Authorization: 'Bearer synthetic-local-only',
            'Content-Type': 'application/json',
            Connection: 'close',
          },
        },
        (res) => {
          let value = ''
          res.on('data', (b) => (value += b))
          res.once('end', () => resolve({ code: res.statusCode!, body: value }))
        },
      )
      req.once('error', reject)
      req.end(body)
    })
    await Promise.all(tasks)
    expect(response.code).toBe(200)
    expect(response.body).toContain('synthetic raw response')
    expect(bodies).toEqual([body])
    expect(captures).toBe(0)
    expect(config.incognito).toBe(true)
  } finally {
    await Promise.allSettled(tasks)
    await Promise.all([
      new Promise<void>((resolve) => proxy.close(() => resolve())),
      new Promise<void>((resolve) => upstream.close(() => resolve())),
    ])
    await owner.close()
    await rm(wallet, { recursive: true, force: true })
  }
}, 15000)

it('M02 unbound custom server refuses privacy writes even with an actual owner', async () => {
  const wallet = await realpath(await mkdtemp(join(tmpdir(), 'owner-privacy-activation-unbound-')))
  await writeFile(join(wallet, 'config.yaml'), 'incognito: false')
  const owner = await openWalletRuntime(wallet),
    config = getDefaults()
  config.walletDir = wallet
  const made = await createWalletStore(wallet, { runtime: owner, modelsResident: false })
  if (!made.ok) throw made.error
  const store = made.value,
    handler = createApiHandler({ store, config, runtime: owner })
  const server = createServer((req, res) => {
    void handler(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = (server.address() as { port: number }).port
    const response = await fetch('http://127.0.0.1:' + port + '/api/incognito', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Dhakira-Client': 'dashboard',
        Connection: 'close',
      },
      body: JSON.stringify({ enabled: true }),
    })
    expect(response.status).toBe(503)
    expect((await response.json()).code).toBe('owner_required')
    expect(config.incognito).toBe(false)
    expect(await readFile(join(wallet, 'config.yaml'), 'utf8')).toBe('incognito: false')
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await owner.close()
    await rm(wallet, { recursive: true, force: true })
  }
}, 15000)
