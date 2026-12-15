// Model-off native owned wallet, actual public API/proxy/HTTP. No permission mocks.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { dirname, join } from 'node:path'

const [mode, wallet] = process.argv.slice(2)
const handles = [],
  servers = [],
  sockets = [],
  clients = [],
  responses = [],
  work = [],
  events = []
const nativeOpen = fs.open.bind(fs),
  nativeLstat = fs.lstat.bind(fs),
  nativeUnlink = fs.unlink.bind(fs)
let privateTrips = 0,
  owned,
  scenarioError = null,
  closeError = null
const stats = { requests: 0, captures: 0, searches: 0, apiCalls: 0, ends: 0 }
let expiry = 0
let cutArmed = false,
  releaseCount = 0,
  releaseResponse,
  realResult,
  closeOwner,
  selectedScope
let capture,
  inferredDeadline,
  inferredProofPaths = []
let projectId, store, config, turn, ownerClaimId
const run = (fn) => owned.runtime.run('fixture:adapter', fn)
const { FactRepository } = await import('../../src/store/fact-repository.ts')
const { buildTurnFilePath, formatTurnPair } = await import('../../src/capture/turns.ts')
const { stringify } = await import('yaml')
async function completedCapture() {
  const { ingestTrace } = await import('../../src/ingest.ts')
  const { readCommittedCapture } = await import('../../src/capture/commit.ts')
  const result = await ingestTrace(
    { store, config, capture: { deferIndex: true } },
    {
      tool: 'codex',
      projectId,
      sessionId: 'native-capture',
      turnId: 'engine-capture',
      messages: [
        {
          role: 'user',
          content:
            'We chose PostgreSQL for transaction correctness. Remember PostgreSQL for the project database architecture.',
        },
        {
          role: 'assistant',
          content:
            'PostgreSQL preserves relational invariants with transaction correctness. CANARY_COMPLETED_HISTORY',
        },
      ],
    },
  )
  assert.equal(result.ok, true)
  assert.equal(result.captureState, 'committed')
  assert.ok(result.turnRefs.length)
  const receipt = await run(() => readCommittedCapture(wallet, result.eventId))
  assert.equal(receipt.ok, true)
  assert.ok(receipt.value)
  capture = { result, receipt: receipt.value }
  await store.update({ collections: ['turns'] })
}
async function inferredSource(pending = false) {
  await completedCapture()
  const { initializeAutomaticLineage, beginAutomaticLineage, completeAutomaticLineage } =
    await import('../../src/store/automatic-lineage-registry.ts')
  const { automaticFactLineage, automaticJournalPath, automaticFencePath } = await import(
    '../../src/store/automatic-lineage.ts'
  )
  inferredDeadline = Date.now() + 60_000
  const journal = {
    version: 1,
    id: 'batch_engine_native',
    sourceDigest: factVersion('engine-native-batch'),
    projectId,
    facts: [{}],
    actions: [],
    completedAt: new Date().toISOString(),
    automaticLineage: {
      schemaVersion: 1,
      precision: 'batch-input',
      provenanceStatus: 'committed',
      captureSources: [
        {
          eventId: capture.receipt.eventId,
          planHash: capture.receipt.planHash,
          archiveId: capture.receipt.plan.outputs.find((o) => o.kind === 'archive').id,
          turns: capture.result.turnRefs,
        },
      ],
    },
  }
  const operationId = factVersion(`${journal.id}:${journal.sourceDigest}:0`),
    id = `mem_${operationId.slice(0, 32)}`
  const content =
    '---\n' +
    stringify({
      id,
      projectId,
      operationId,
      createdAt: new Date().toISOString(),
      salienceTier: 'trivia',
      expiresAt: new Date(inferredDeadline).toISOString(),
      automaticLineage: automaticFactLineage(journal),
    }) +
    '---\n\nInferred PostgreSQL dependency.'
  journal.actions = [
    { operationId, applied: true, decision: { action: 'ADD' }, replacement: { id, content } },
  ]
  await run(() =>
    withWalletWriteLock(wallet, async () => {
      await initializeAutomaticLineage(wallet, { acknowledgeUnmanagedHistory: true })
      await beginAutomaticLineage(wallet, journal)
      if (!pending) {
        await new FactRepository(wallet).create(id, content)
        const p = join(wallet, automaticJournalPath(journal.id))
        await fs.mkdir(dirname(p), { recursive: true })
        await fs.writeFile(p, JSON.stringify(journal))
        await completeAutomaticLineage(wallet, journal)
      }
    }),
  )
  // Remove only the unrelated synthetic legacy fixture, not a captured source.
  await run(() => withWalletWriteLock(wallet, () => fs.unlink(buildTurnFilePath(wallet, turn))))
  await store.update({ collections: ['turns'] })
  inferredProofPaths = [
    '.automatic-lineage/registry.json',
    ...capture.result.turnRefs.map((ref) => automaticFencePath(ref.id)),
  ]
}

const RealDate = Date
function clock(now) {
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [now]))
    }
    static now() {
      return now
    }
  }
}
fs.open = async (...args) => {
  const p = String(args[0]),
    local = p === wallet || p.startsWith(wallet + '/')
  if (local) {
    const [a, b] = await Promise.all([
      nativeLstat(p).catch(() => null),
      nativeLstat(join(wallet, '.wallet-runtime-lease/owner.sqlite')).catch(() => null),
    ])
    if (p.includes('/.wallet-runtime-lease/') || (a && b && a.dev === b.dev && a.ino === b.ino)) {
      privateTrips++
      throw Error('private content forbidden')
    }
  }
  const h = await nativeOpen(...args)
  if (local) handles.push(h)
  if (cutArmed && mode === 'api-config-fault' && p === join(wallet, 'config.yaml')) {
    const read = h.read.bind(h)
    h.read = async (...a) => {
      await read(...a)
      events.push('native-config-read-fault')
      throw Error('synthetic config fault')
    }
  }
  return h
}
fs.unlink = async (...args) => {
  const value = await nativeUnlink(...args)
  if (cutArmed && String(args[0]) === join(wallet, '.wallet-write.lock')) {
    releaseCount++
    if (releaseCount === 1 && mode === 'api-source-change') {
      await fs.appendFile(owned.turnPath, '\nCANARY_CHANGED_SOURCE\n')
      events.push('source-changed-after-prepare')
    }
    if (releaseCount === 1 && mode === 'api-fallback') {
      clock(inferredDeadline + 1)
      events.push('expiry-after-prepare')
    }
    if (releaseCount === 1 && mode === 'api-drain') {
      owned.runtime.beginDrain()
      events.push('drain-after-prepare')
    }
  }
  return value
}
syncBuiltinESMExports()
const { adapterWallet } = await import('../helpers/recall-adapter-wallet.ts')
const { createProxyRecall, gatherProxyRecallScope } = await import(
  '../../src/proxy/recall-adapter.ts'
)
const { createProxyServer } = await import('../../src/proxy/server.ts')
const { createApiHandler } = await import('../../src/dashboard/api.ts')
const { readOwnerPrivacy, previewOwnerPrivacy, commitOwnerPrivacy } = await import(
  '../../src/store/owner-privacy.ts'
)
const { withWalletWriteLock } = await import('../../src/store/wallet-lock.ts')
const { factVersion } = await import('../../src/store/fact-repository.ts')
const { createHookAdapter } = await import('../../src/hooks/shared-adapter.ts')
async function change(change) {
  return owned.runtime.run('fixture:privacy', async () => {
    const s = await readOwnerPrivacy(owned.runtime)
    const p = await previewOwnerPrivacy(owned.runtime, { expectedRevision: s.revision, change })
    const r = await commitOwnerPrivacy(owned.runtime, {
      operationId: p.operationId,
      previewDigest: p.previewDigest,
      expectedRevision: p.expectedRevision,
      confirmation: 'apply',
    })
    assert.equal(r.state, 'complete')
    return r
  })
}
const pause = () => change({ kind: 'set-paused', enabled: true })
function launch(p) {
  work.push(p)
  void p.catch(() => {})
  return p
}
const observedHttpRequests = [],
  observedHttpResponses = []
async function listen(server) {
  // Additive native lifetime observation; original case bodies remain unchanged.
  server.on('request', (req, res) => {
    observedHttpRequests.push(req)
    observedHttpResponses.push(res)
    req.once('close', () => events.push('native-http-request-close'))
    res.once('close', () => events.push('native-http-response-close'))
  })
  servers.push(server)
  server.on('connection', (s) => sockets.push(s))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return 'http://127.0.0.1:' + server.address().port
}
async function request(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, agent: false },
      (res) => {
        responses.push(res)
        const chunks = []
        res.on('data', (b) => chunks.push(b))
        res.on('error', reject)
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }),
        )
      },
    )
    clients.push(req)
    req.on('error', reject)
    req.setTimeout(8000, () => req.destroy(Error('native deadline')))
    req.end(body)
  })
}
async function proxyCase() {
  const format = mode.startsWith('anthropic') ? 'anthropic' : 'openai'
  let observed, requestResolve
  const received = new Promise((r) => (requestResolve = r))
  const provider = await listen(
    http.createServer((req, res) => {
      launch(
        (async () => {
          const chunks = []
          for await (const b of req) chunks.push(b)
          stats.requests++
          observed = { body: Buffer.concat(chunks), headers: req.headers }
          events.push('provider-received')
          requestResolve()
          if (mode === 'proxy-response-error') {
            res.destroy()
            return
          }
          if (mode === 'proxy-pending') await new Promise((r) => (releaseResponse = r))
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end('data: synthetic\n\ndata: [DONE]\n\n')
        })(),
      )
    }),
  )
  const body = {
    model: 'synthetic',
    stream: true,
    metadata: { unknown: 'preserved' },
    messages: [{ role: 'user', content: 'PostgreSQL' }],
  }
  if (format === 'openai')
    body.messages.unshift({ role: 'system', content: 'ORIGINAL_SYSTEM', unknown: 17 })
  else {
    body.max_tokens = 80
    body.system =
      mode === 'anthropic-array'
        ? [
            { type: 'text', text: 'BILLING_PREFIX' },
            { type: 'text', text: 'ORIGINAL_SYSTEM' },
          ]
        : 'BILLING_PREFIX ORIGINAL_SYSTEM'
  }
  const raw = Buffer.from(' \n' + JSON.stringify(body, null, 2) + '\n ')
  const config = {
    ...owned.config,
    tools: [{ name: 'codex', provider: format, apiKey: 'synthetic', baseUrl: provider }],
  }
  if (mode === 'proxy-final-drain' || mode === 'proxy-final-deadline') {
    const actualRequest = http.request
    http.request = function (...args) {
      const req = actualRequest.apply(this, args)
      if (String(args[0]?.port) === new URL(provider).port) {
        const end = req.end.bind(req)
        Object.defineProperty(req, 'end', {
          get() {
            if (mode === 'proxy-final-drain') owned.runtime.beginDrain()
            else clock(expiry + 1)
            events.push('proxy-native-cut')
            return end
          },
        })
      }
      return req
    }
  }
  const factory = createProxyRecall({
    ...owned,
    config,
    onPrepared: async (result) => {
      realResult = result
      events.push('prepared')
      assert.equal(result.receipt.outputHash, factVersion(result.text))
      if (mode === 'proxy-fallback') {
        assert.ok(result.text.includes('CANARY_COMPLETED_HISTORY'))
        clock(inferredDeadline + 1)
      }
      if (mode === 'proxy-pause') await pause()
      if (mode === 'proxy-source-change')
        await owned.runtime.run('fixture:source', () =>
          withWalletWriteLock(wallet, () => fs.appendFile(owned.turnPath, '\nSOURCE_CHANGED\n')),
        )
      if (mode === 'proxy-deadline') clock(expiry + 1)
      if (mode === 'proxy-drain') {
        owned.runtime.beginDrain()
      }
      if (mode === 'proxy-preparation-error') throw Error('CANARY_PREPARATION_ERROR')
    },
  })
  const deps = {
    runRequest: (fn) => owned.runtime.run('fixture:http', fn),
    injectMemories: async (normalized) => {
      selectedScope = await gatherProxyRecallScope(normalized)
      if (mode === 'proxy-invalid') return 'FORGED_MEMORY'
      if (mode === 'proxy-null') return null
      return factory(normalized)
    },
    captureConversation: (normalized) => {
      stats.captures++
      assert.deepEqual(normalized.rawBody, body)
      assert.equal(
        normalized.systemPrompt,
        format === 'openai'
          ? 'ORIGINAL_SYSTEM'
          : format === 'anthropic' && Array.isArray(body.system)
            ? 'BILLING_PREFIX\nORIGINAL_SYSTEM'
            : body.system,
      )
    },
  }
  const url = await listen(createProxyServer(config, deps))
  const sending = launch(
    request(url + (format === 'openai' ? '/v1/chat/completions' : '/v1/messages'), raw, {
      authorization: 'Bearer synthetic',
      'x-api-key': 'synthetic',
      'x-dhakira-project': owned.projectId,
    }),
  )
  if (mode === 'proxy-pending') {
    await received
    await owned.runtime.run('fixture:lease', () =>
      withWalletWriteLock(wallet, async () => events.push('lease-before-response')),
    )
    releaseResponse()
    events.push('response-released')
  }
  const response = await sending
  assert.equal(response.status, mode === 'proxy-response-error' ? 502 : 200)
  assert.equal(stats.requests, 1)
  assert.equal(observed.headers['content-length'], String(observed.body.length))
  assert.equal(selectedScope.tool, 'codex')
  assert.equal(selectedScope.nativeSessionId, null)
  assert.equal(selectedScope.projectSource, 'explicit')
  const denied = [
    'proxy-pause',
    'proxy-source-change',
    'proxy-deadline',
    'proxy-drain',
    'proxy-preparation-error',
    'proxy-null',
    'proxy-invalid',
    'proxy-final-drain',
    'proxy-final-deadline',
  ].includes(mode)
  if (denied) assert.deepEqual(observed.body, raw)
  else if (mode === 'proxy-fallback') {
    const wire = observed.body.toString()
    assert.ok(wire.includes('CANARY_OWNER_ONLY'))
    assert.ok(!wire.includes('CANARY_COMPLETED_HISTORY'))
    assert.ok(!wire.includes('CANARY_ADAPTER'))
    assert.equal(stats.searches, 1)
  } else {
    const wire = observed.body.toString()
    assert.equal(wire.split('CANARY_ADAPTER').length - 1, 1)
    assert.equal(wire.split('ORIGINAL_SYSTEM').length - 1, 1)
    const parsed = JSON.parse(wire)
    assert.deepEqual(parsed.metadata, body.metadata)
    if (format === 'anthropic')
      assert.ok(
        (Array.isArray(parsed.system) ? parsed.system[0].text : parsed.system).startsWith(
          'BILLING_PREFIX',
        ),
      )
  }
  assert.equal(stats.captures, mode === 'proxy-response-error' ? 0 : 1)
}

async function apiCase() {
  if (mode === 'api-paused' || mode === 'hook-denied') await pause()
  if (mode === 'api-session-historical' || mode === 'api-session-positive')
    await change({
      kind: 'exclude-session',
      projectId: owned.projectId,
      tool: 'codex',
      sessionId: 'native-blocked',
    })
  let endReached
  const ended = new Promise((r) => {
    endReached = r
  })
  const handler = createApiHandler(owned)
  const url = await listen(
    http.createServer((req, res) => {
      stats.apiCalls++
      if (mode === 'api-session-historical' || mode === 'api-session-positive') {
        events.push('actual-hook-metadata-request')
      }
      const actualEnd = res.end.bind(res)
      if (mode === 'api-final-cut' || mode === 'api-final-deadline')
        Object.defineProperty(res, 'end', {
          configurable: true,
          get() {
            if (mode === 'api-final-cut') owned.runtime.beginDrain()
            else clock(expiry + 1)
            events.push('cut-at-native-method')
            return (...a) => {
              stats.ends++
              return actualEnd(...a)
            }
          },
        })
      else if (mode === 'api-disconnect')
        res.end = () => {
          stats.ends++
          endReached()
          return res
        }
      else if (mode === 'api-response-error')
        res.end = (...args) => {
          stats.ends++
          res.destroy()
          throw Error('synthetic native response error')
        }
      else
        res.end = (...args) => {
          stats.ends++
          return actualEnd(...args)
        }
      launch(
        handler(req, res).catch(() => {
          events.push('handler-error')
          res.destroy()
        }),
      )
    }),
  )
  cutArmed = true
  if (mode === 'api-disconnect') {
    const pending = launch(
      request(
        url + '/api/recall',
        JSON.stringify({
          query: 'PostgreSQL',
          projectId: owned.projectId,
          tool: 'codex',
          sessionId: 'native-safe',
        }),
        { 'X-Dhakira-Client': 'hook' },
      ),
    )
    await ended
    await run(() => withWalletWriteLock(wallet, async () => events.push('lease-before-disconnect')))
    clients[clients.length - 1].destroy()
    await assert.rejects(pending)
    await Promise.allSettled(work)
    assert.equal(stats.ends, 1)
    assert.equal(stats.apiCalls, 1)
    return
  }
  if (mode.startsWith('hook-')) {
    const hook = createHookAdapter({ tool: 'codex', extractLastTurn: () => null })
    const text = await hook.handleEvent(
      'UserPromptSubmit',
      { prompt: 'PostgreSQL', projectId: owned.projectId, session_id: 'native-safe' },
      { baseUrl: url },
    )
    assert.equal(stats.apiCalls, 1)
    if (mode === 'hook-denied') assert.equal(text, '')
    else assert.ok(text.includes('CANARY_ADAPTER'))
    return
  }
  const body = {
    query: 'PostgreSQL',
    projectId: owned.projectId,
    tool: 'codex',
    sessionId: mode === 'api-session-historical' ? 'native-blocked' : 'native-safe',
  }
  if (mode === 'api-invalid-metadata') body.sessionId = { not: 'native' }
  let response
  try {
    response = await request(url + '/api/recall', JSON.stringify(body), {
      'X-Dhakira-Client': 'hook',
    })
  } catch (error) {
    if (mode !== 'api-response-error') throw error
    assert.equal(stats.apiCalls, 1)
    assert.equal(stats.ends, 1)
    return
  }
  if (mode === 'api-invalid-metadata') {
    assert.equal(response.status, 400)
    assert.equal(JSON.parse(response.body).reason, 'invalid_metadata')
    assert.equal(stats.searches, 0)
    return
  }
  assert.equal(response.status, 200)
  assert.equal(response.headers['content-length'], String(response.body.length))
  assert.equal(response.headers['content-type'], 'application/json')
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.equal(response.headers['x-content-type-options'], 'nosniff')
  const parsed = JSON.parse(response.body)
  const denied = [
    'api-paused',
    'api-config-fault',
    'api-source-change',
    'api-drain',
    'api-final-cut',
    'api-final-deadline',
  ].includes(mode)
  if (denied) {
    assert.equal(parsed.text, null)
    assert.equal(parsed.turnCount, 0)
    assert.equal(parsed.receipt, undefined)
    assert.ok(!response.body.includes('CANARY_ADAPTER'))
  } else if (mode === 'api-fallback') {
    assert.ok(parsed.text.includes('CANARY_OWNER_ONLY'))
    assert.ok(!parsed.text.includes('CANARY_COMPLETED_HISTORY'))
    assert.equal(parsed.receipt.fallback, 'source-expired-owner-only')
    assert.deepEqual(parsed.receipt.includedTurnIds, [])
    assert.deepEqual(parsed.receipt.includedClaimIds, [ownerClaimId])
    assert.equal(parsed.receipt.outputHash, factVersion(parsed.text))
    assert.equal(stats.searches, 1)
  } else {
    assert.ok(parsed.text.includes('CANARY_ADAPTER'))
    assert.equal(parsed.receipt.delivery, 'unverified')
    assert.equal(parsed.receipt.outputHash, factVersion(parsed.text))
    assert.deepEqual(parsed.receipt.includedTurnIds, ['turn_adapter'])
  }
  assert.equal(stats.apiCalls, 1)
  assert.equal(stats.ends, 1)
}

// HTTP metadata regressions are isolated from the original adapter schedules.
const metadataRequests = [],
  metadataResponses = [],
  metadataObservations = []
async function metadataCase() {
  const { resolveHttpRecallScope } = await import('../../src/dashboard/recall-delivery.ts')
  const handler = createApiHandler({ ...owned, capture: { deferIndex: true } })
  const url = await listen(
    http.createServer((req, res) => {
      metadataRequests.push(req)
      metadataResponses.push(res)
      req.once('close', () => events.push('metadata-request-close'))
      res.once('close', () => events.push('metadata-response-close'))
      stats.apiCalls++
      launch(
        handler(req, res).catch((error) => {
          events.push('metadata-handler-error:' + error.message)
          res.destroy()
          throw error
        }),
      )
    }),
  )
  async function post(route, body) {
    const response = await request(url + route, JSON.stringify(body), {
      'X-Dhakira-Client': 'hook',
    })
    const parsed = JSON.parse(response.body)
    metadataObservations.push({ route, input: body, status: response.status, parsed })
    assert.equal(response.headers['content-type'], 'application/json')
    assert.equal(response.headers['cache-control'], 'no-store')
    assert.equal(response.headers['x-content-type-options'], 'nosniff')
    if (response.headers['content-length'] !== undefined)
      assert.equal(response.headers['content-length'], String(response.body.length))
    else assert.equal(response.headers['transfer-encoding'], 'chunked')
    return { ...response, parsed }
  }
  function healthy(response, id, canary, turnId) {
    assert.equal(response.status, 200)
    assert.equal(response.headers['content-length'], String(response.body.length))
    assert.equal(response.parsed.projectId, id)
    assert.ok(response.parsed.text?.includes(canary))
    assert.equal(response.parsed.receipt.delivery, 'unverified')
    assert.equal(response.parsed.receipt.outputHash, factVersion(response.parsed.text))
    assert.ok(response.parsed.receipt.includedTurnIds.includes(turnId))
  }
  const base = { query: 'PostgreSQL', projectId, tool: 'codex', sessionId: ' native-metadata ' }
  const control = await post('/api/recall', base)
  healthy(control, projectId, 'CANARY_ADAPTER', 'turn_adapter')
  const messages = [
    {
      role: 'user',
      content:
        'PostgreSQL is our database architecture choice for relational transaction correctness.',
    },
    {
      role: 'assistant',
      content:
        'PostgreSQL supplies reliable transaction correctness for this project. CANARY_METADATA_CAPTURE',
    },
  ]
  if (mode.startsWith('metadata-tool-')) {
    const tools = {
      'metadata-tool-codex': 'codex',
      'metadata-tool-uppercase': 'CODEX',
      'metadata-tool-dot': 'vendor.tool',
      'metadata-tool-65': 'a'.repeat(65),
      'metadata-tool-128': 'a'.repeat(128),
      'metadata-tool-padding': ' codex ',
    }
    const tool = tools[mode]
    assert.equal(typeof tool, 'string')
    const capture = await post('/api/ingest', {
      projectId,
      tool,
      sessionId: ' native-metadata ',
      turnId: 'metadata-capture',
      messages,
    })
    if (mode === 'metadata-tool-padding') {
      assert.equal(capture.parsed.ok, false)
      assert.equal(capture.parsed.reason, 'invalid_tool')
    } else {
      assert.equal(capture.parsed.ok, true)
      assert.equal(capture.parsed.captureState, 'committed')
      assert.equal(capture.parsed.durable, true)
      assert.ok(capture.parsed.turnRefs.length > 0)
      await store.update({ collections: ['turns'] })
    }
    const searches = stats.searches
    const response = await post('/api/recall', { ...base, tool })
    const scope = await resolveHttpRecallScope({ ...base, tool })
    metadataObservations.push({ kind: 'exact-scope', scope })
    if (mode === 'metadata-tool-padding') {
      assert.equal(response.status, 400)
      assert.equal(response.parsed.reason, 'invalid_metadata')
      assert.equal(response.parsed.text, null)
      assert.equal(response.parsed.turnCount, 0)
      assert.equal(response.parsed.receipt, undefined)
      assert.equal(stats.searches, searches)
      assert.equal(scope, null)
    } else {
      healthy(response, projectId, 'CANARY_METADATA_CAPTURE', capture.parsed.turnRefs[0].id)
      assert.deepEqual(scope, {
        projectId,
        projectSource: 'explicit',
        tool,
        nativeSessionId: 'native-metadata',
      })
    }
  } else {
    const invalid = {
      'metadata-project-git': 'git:broken',
      'metadata-project-c1': 'x' + String.fromCharCode(133) + 'y',
      'metadata-project-line': 'x' + String.fromCharCode(0x2028) + 'y',
    }[mode]
    assert.equal(typeof invalid, 'string')
    const alias = mode === 'metadata-project-git' ? 'explicit:git-broken' : 'explicit:x-y'
    const aliasTurn = {
      ...turn,
      id: 'turn_metadata_alias',
      sessionId: 'metadata_alias',
      projectId: alias,
      assistantContent: 'PostgreSQL CANARY_METADATA_ALIAS',
    }
    const aliasPath = buildTurnFilePath(wallet, aliasTurn)
    await run(() =>
      withWalletWriteLock(wallet, async () => {
        await fs.mkdir(dirname(aliasPath), { recursive: true })
        await fs.writeFile(aliasPath, formatTurnPair(aliasTurn))
      }),
    )
    await store.update({ collections: ['turns'] })
    const aliasControl = await post('/api/recall', { ...base, projectId: alias })
    healthy(aliasControl, alias, 'CANARY_METADATA_ALIAS', aliasTurn.id)
    // A valid local-git fallback also cannot rescue supplied invalid metadata.
    const cwd = join(dirname(wallet), 'metadata-project')
    await fs.mkdir(join(cwd, '.git'), { recursive: true })
    await fs.writeFile(
      join(cwd, '.git', 'config'),
      ['[remote "origin"]', 'url = https://github.com/acme/metadata.git', ''].join(
        String.fromCharCode(10),
      ),
    )
    const capture = await post('/api/ingest', { tool: 'codex', projectId: invalid, cwd, messages })
    assert.equal(capture.parsed.ok, false)
    assert.equal(capture.parsed.reason, 'invalid_project_id')
    const searches = stats.searches
    const response = await post('/api/recall', { ...base, projectId: invalid, cwd })
    assert.equal(response.status, 400)
    assert.equal(response.parsed.reason, 'invalid_metadata')
    assert.equal(response.parsed.text, null)
    assert.equal(response.parsed.turnCount, 0)
    assert.equal(response.parsed.receipt, undefined)
    assert.ok(!response.body.includes('CANARY_METADATA_ALIAS'))
    assert.equal(stats.searches, searches)
    assert.equal(await resolveHttpRecallScope({ ...base, projectId: invalid, cwd }), null)
  }
  const completed = await Promise.allSettled(work)
  assert.ok(completed.every((r) => r.status === 'fulfilled'))
}
// End isolated HTTP metadata regressions.

let database,
  llm,
  modelsInitiallyAbsent = false
try {
  owned = await adapterWallet(wallet)
  ;({ projectId, store, config, turn } = owned)
  if (['proxy-deadline', 'proxy-final-deadline', 'api-final-deadline'].includes(mode)) {
    const { inspectLifecycleRecord, previewLifecycleMutation, commitLifecycleMutation } =
      await import('../../src/store/lifecycle.ts')
    const { parse, stringify } = await import('yaml')
    await owned.runtime.run('fixture:expiry', async () => {
      const detail = await inspectLifecycleRecord(wallet, { kind: 'turn', id: owned.turn.id })
      const p = await previewLifecycleMutation(wallet, {
        kind: 'correct',
        projectId: owned.projectId,
        target: detail.ref,
        replacement: 'CANARY_ADAPTER owner PostgreSQL',
      })
      const r = await commitLifecycleMutation(wallet, {
        operationId: p.operationId,
        previewDigest: p.previewDigest,
        confirmation: 'apply',
      })
      const path = join(wallet, 'memories', r.replacementId + '.md'),
        raw = await fs.readFile(path, 'utf8'),
        m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/)
      const fm = parse(m[1])
      expiry = RealDate.now() + 60000
      fm.salienceTier = 'trivia'
      fm.expiresAt = new RealDate(expiry).toISOString()
      await withWalletWriteLock(wallet, () =>
        fs.writeFile(path, '---\n' + stringify(fm) + '---' + raw.slice(m[0].length)),
      )
    })
  }
  if (mode === 'proxy-fallback' || mode === 'api-fallback') {
    const { inspectLifecycleRecord, previewLifecycleMutation, commitLifecycleMutation } =
      await import('../../src/store/lifecycle.ts')
    const ownerTurn = {
      ...turn,
      id: 'turn_owner_adapter',
      sessionId: 'session_owner_adapter',
      // The old term must locate the current claim through its own verified source.
      userContent: 'Should PostgreSQL be replaced by SQLite?',
      assistantContent: 'SQLite owner source',
    }
    const path = buildTurnFilePath(wallet, ownerTurn)
    await fs.mkdir(dirname(path), { recursive: true })
    await fs.writeFile(path, formatTurnPair(ownerTurn))
    await run(async () => {
      const d = await inspectLifecycleRecord(wallet, { kind: 'turn', id: ownerTurn.id })
      const p = await previewLifecycleMutation(wallet, {
        kind: 'correct',
        projectId,
        target: d.ref,
        replacement: 'SQLite CANARY_OWNER_ONLY',
      })
      const r = await commitLifecycleMutation(wallet, {
        operationId: p.operationId,
        previewDigest: p.previewDigest,
        confirmation: 'apply',
      })
      ownerClaimId = r.replacementId
    })
    await inferredSource()
  }
  database = owned.store.internal.db
  llm = owned.store.internal.llm
  modelsInitiallyAbsent = ['llama', 'embedModel', 'generateModel', 'rerankModel'].every(
    (k) => llm[k] === null,
  )
  const search = owned.store.searchLex.bind(owned.store)
  owned.store.searchLex = async (...a) => {
    stats.searches++
    return search(...a)
  }
  if (mode.startsWith('metadata-')) await metadataCase()
  else if (mode.startsWith('api-') || mode.startsWith('hook-')) await apiCase()
  else await proxyCase()
} catch (error) {
  scenarioError = { message: error.message, stack: error.stack }
} finally {
  globalThis.Date = RealDate
  cutArmed = false
  releaseResponse?.()
  try {
    for (const client of clients) if (!client.closed) client.destroy()
    for (const socket of sockets) socket.destroy()
    for (const server of servers)
      await new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())))
    await Promise.allSettled(work)
    if (closeOwner) await closeOwner
    else if (owned) await owned.runtime.close()
  } catch (error) {
    closeError = { message: error.message }
  }
}
await new Promise((r) => setImmediate(r))
// New metadata modes require observed native closure before the supervisor may clean up.
if (
  mode.startsWith('metadata-') &&
  (!metadataRequests.every((r) => r.closed) ||
    !metadataResponses.every((r) => r.closed) ||
    !responses.every((r) => r.closed))
) {
  scenarioError ??= { message: 'Metadata HTTP resources did not close' }
}
if (
  !observedHttpRequests.every((r) => r.closed) ||
  !observedHttpResponses.every((r) => r.closed) ||
  !responses.every((r) => r.closed)
) {
  scenarioError ??= { message: 'Observed HTTP resources did not close' }
}
const result = {
  mode,
  scenarioError,
  closeError,
  stats,
  events,
  nativeHttp: {
    requests: observedHttpRequests.length,
    requestsClosed: observedHttpRequests.every((r) => r.closed),
    responses: observedHttpResponses.length,
    responsesClosed: observedHttpResponses.every((r) => r.closed),
    clientResponses: responses.length,
    clientResponsesClosed: responses.every((r) => r.closed),
  },
  metadata: {
    observations: metadataObservations,
    requests: metadataRequests.length,
    requestsClosed: metadataRequests.every((r) => r.closed),
    responses: metadataResponses.length,
    responsesClosed: metadataResponses.every((r) => r.closed),
    clientResponses: responses.length,
    clientResponsesClosed: responses.every((r) => r.closed),
  },
  handles: handles.length,
  openHandles: handles.filter((h) => h.fd !== -1).length,
  ownerPhase: owned?.runtime.status().phase,
  databaseClosed: database?.open === false,
  privateTrips,
  modelsInitiallyAbsent,
  modelsFinallyAbsent: llm
    ? ['llama', 'embedModel', 'generateModel', 'rerankModel'].every((k) => llm[k] === null)
    : false,
  servers: servers.length,
  serversClosed: servers.every((s) => !s.listening),
  sockets: sockets.length,
  socketsClosed: sockets.every((s) => s.destroyed),
  clients: clients.length,
  clientsClosed: clients.every((c) => c.closed),
  responsesClosed: responses.every((r) => r.destroyed || r.complete),
}
process.exitCode =
  scenarioError || closeError || result.openHandles || !result.databaseClosed ? 1 : 0
if (process.send) {
  process.send(result)
  process.once('message', () => process.disconnect())
} else console.log(JSON.stringify(result))
