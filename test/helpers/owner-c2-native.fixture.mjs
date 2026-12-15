// Finite native fixture, launched by owner-c2-native.test.ts, never at collection.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const root = fileURLToPath(new URL('../../', import.meta.url))
const mode = process.argv[2]
assert(['N1', 'N2', 'N3', 'N4'].includes(mode))
assert.equal(process.env.DHAKIRA_E2E_MODELS, '0')
const { getDefaults } = await import('../../src/config/defaults.ts')
const { createApiHandler } = await import('../../src/dashboard/api.ts')
const { createWalletStore } = await import('../../src/retrieval/store.ts')
const { openWalletRuntime, currentWalletRuntime, assertWalletRuntimeActivity, inspectWalletRuntime } = await import('../../src/store/wallet-runtime.ts')
const { bindOwnerPrivacyMirror } = await import('../../src/store/owner-privacy-mirror.ts')
const { readOwnerPrivacy, previewOwnerPrivacy, commitOwnerPrivacy } = await import('../../src/store/owner-privacy.ts')
const { recordContentDigest } = await import('../../src/capture/record-content.ts')
const { readCapturePlan, readCommittedCapture } = await import('../../src/capture/commit.ts')
const { ingestTrace } = await import('../../src/ingest.ts')
const observer = process.env.C2_OBSERVER ? (await import(process.env.C2_OBSERVER)).default : undefined
observer?.setOwnerObserver(currentWalletRuntime)
const events = []
const event = (kind, value = {}) => { events.push({ n: events.length + 1, kind, ...value }) }
const id = () => 'event_' + randomBytes(16).toString('hex')
async function scope(withStore = true, paused = false) {
  const wallet = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'c2-native-' + mode + '-')))
  const config = getDefaults()
  config.walletDir = wallet
  config.retrieval.modelsResident = false
  await fs.writeFile(join(wallet, 'config.yaml'), 'walletDir: ' + JSON.stringify(wallet) + '\nincognito: ' + paused + '\nretrieval:\n  modelsResident: false\n')
  const owner = await openWalletRuntime(wallet)
  observer?.captureOwner(owner, { scope: true })
  await owner.run('bind', () => bindOwnerPrivacyMirror(config, owner))
  const opened = withStore ? await createWalletStore(wallet, { runtime: owner, modelsResident: false }) : null
  if (opened) assert(opened.ok)
  const store = opened?.value
  const db = store?.internal.db
  let server, automatic = 0, notified = 0, afterOutput, override, responseLost = false
  const tasks = new Set()
  const resources = { sockets: 0, socketCloses: 0, requests: 0, requestCloses: 0, responses: 0, responseCloses: 0 }
  const capture = { authorize: async () => { automatic++; await assertWalletRuntimeActivity(wallet); if (config.incognito) throw Error('automatic paused') },
    deferIndex: true, onCommitted: () => { notified++ }, afterOutput: async (...args) => { await afterOutput?.(...args) } }
  async function listen() {
    server = createServer((req, res) => {
      resources.requests++; resources.responses++
      req.once('close', () => resources.requestCloses++)
      res.once('close', () => resources.responseCloses++)
      const task = (async () => {
        if (override) return override(req, res)
        await createApiHandler({ config, store: store ?? {}, runtime: owner, capture })(req, res)
      })()
      tasks.add(task)
      void task.finally(() => tasks.delete(task)).catch(() => { if (!res.headersSent) { res.writeHead(500); res.end('{}') } })
    })
    server.on('connection', s => { resources.sockets++; s.once('close', () => resources.socketCloses++) })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    config.dashboard.port = server.address().port
  }
  async function http(path, body, client = 'dashboard', lose = false) {
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: config.dashboard.port, path, agent: false,
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Dhakira-Client': client } }, res => {
        if (lose) { responseLost = true; res.destroy(); req.destroy(); resolve({ lost: true }); return }
        let text = ''; res.on('data', b => { text += b }); res.once('error', reject)
        res.once('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }))
      })
      req.once('error', error => { if (!lose) reject(error) })
      req.end(body === undefined ? undefined : JSON.stringify(body))
    })
  }
  async function change(change) {
    return owner.run('explicit-policy-change', async () => {
      const p = await previewOwnerPrivacy(owner, { expectedRevision: (await readOwnerPrivacy(owner)).revision, change })
      const receipt = await commitOwnerPrivacy(owner, { operationId: p.operationId, expectedRevision: p.expectedRevision, previewDigest: p.previewDigest, confirmation: 'apply' })
      assert.equal(receipt.state, 'complete'); return receipt
    })
  }
  async function observation() { return owner.run('inspect', () => readOwnerPrivacy(owner)) }
  async function close() {
    if (server?.listening) await new Promise((resolve, reject) => server.close(e => e ? reject(e) : resolve()))
    await Promise.all([...tasks])
    if (store) await store.close()
    await owner.close()
    await new Promise(setImmediate)
    assert.equal(owner.status().phase, 'closed')
    assert.deepEqual(owner.status().pending, [])
    if (db) assert.equal(db.open, false)
    assert.equal(resources.requestCloses, resources.requests)
    assert.equal(resources.responseCloses, resources.responses)
    assert.equal(resources.socketCloses, resources.sockets)
    event('closed', { wallet, dbClosed: db ? !db.open : null, ownerClosed: true, resources, responseLost })
    assert.equal((await inspectWalletRuntime(wallet)).status, 'unlocked')
    observer?.scopeSettled(owner)
  }
  return { wallet, owner, store, config, capture, http, listen, change, observation, close,
    set afterOutput(v) { afterOutput = v }, set override(v) { override = v },
    get automatic() { return automatic }, get notified() { return notified } }
}
function ack(eventId, content, revision) { return { kind: 'record-while-paused', eventId, privacyRevision: revision, normalizedContentDigest: recordContentDigest(content) } }
async function N1() {
  const s = await scope()
  try {
    await s.listen(); await s.change({ kind: 'set-paused', enabled: true })
    const privacy = await s.observation(), eventId = id(), content = 'native lexical zebra preference'
    const bytes = await fs.readFile(join(s.wallet, 'config.yaml'), 'utf8')
    const result = await s.http('/api/record', { content, eventId, privacyAcknowledgment: ack(eventId, content, privacy.revision) })
    assert.equal(result.status, 200, 'C2_HTTP_ACK_POSITIVE')
    assert.equal(result.body.turnPair.durable, true); assert.equal(result.body.turnPair.indexed, true)
    assert.equal(result.body.turnPair.id, 'turn_' + eventId.slice(6))
    assert.equal(s.config.incognito, true); assert.equal(s.automatic, 0); assert.equal(s.notified, 0)
    await assert.rejects(s.owner.run('automatic trap', () => s.capture.authorize()), /automatic paused/)
    const rejected = id()
    const noAck = await s.http('/api/record', { content: 'denied', eventId: rejected })
    assert.equal(noAck.status, 409); assert.equal(noAck.body.code, 'record_ack_required')
    assert.equal((await readCapturePlan(s.wallet, rejected)).value, null)
    for (const bad of [ack(eventId, 'other', privacy.revision), ack(id(), content, privacy.revision), ack(eventId, content, 'prv_' + 'f'.repeat(64))])
      assert.equal((await s.http('/api/record', { content, eventId, privacyAcknowledgment: bad })).status, 409)
    assert.equal((await s.http('/api/record', { content }, 'hook')).status, 403)
    const duplicate = await s.http('/api/record', { content, eventId, privacyAcknowledgment: ack(eventId, content, privacy.revision) })
    assert.equal(duplicate.status, 200); assert.equal(duplicate.body.turnPair.duplicate, true)
    assert.equal(duplicate.body.turnPair.indexed, false); assert.equal(duplicate.body.turnPair.followUp.index, 'pending')
    const read = await s.http('/api/record/events/' + eventId)
    assert.equal(read.body.state, 'committed'); assert.equal(read.body.index, 'not-checked')
    assert(!JSON.stringify(read.body).includes(content)); assert(!('plan' in read.body))
    const preview = await s.http('/api/record/preview', { content: 'delimiter\n\n## Assistant\nkept', eventId: id() })
    assert.equal(preview.status, 200)
    const pd = preview.body
    const delimiter = await s.http('/api/record', { content: 'delimiter\n\n## Assistant\nkept', eventId: pd.eventId,
      privacyAcknowledgment: ack(pd.eventId, 'delimiter\n\n## Assistant\nkept', pd.privacy.revision) })
    assert.equal(delimiter.status, 200); assert.equal(delimiter.body.turnPair.indexed, false)
    assert.equal((await fs.readdir(join(s.wallet, 'turns/events'))).length, 2)
    assert.equal(await fs.readFile(join(s.wallet, 'config.yaml'), 'utf8'), bytes)
    await assert.rejects(fs.lstat(join(s.wallet, '.lifecycle/policy.json')), { code: 'ENOENT' })
    await s.change({ kind: 'set-paused', enabled: false })
    assert.equal((await s.http('/api/record', { content, eventId, privacyAcknowledgment: ack(eventId, content, privacy.revision) })).body.code, 'stale_revision')
    assert.equal((await s.http('/api/record/events/' + eventId)).body.state, 'committed')
    event('N1 effects', { eventId, duplicate: true, automaticNotUsed: true })
  } finally { await s.close() }
}
async function N2() {
  const first = await scope(false)
  try {
    let received; const ready = new Promise(r => { received = r })
    first.override = async (req, res) => {
      const task = createApiHandler({ config: first.config, store: {}, runtime: first.owner })(req, res)
      req.once('data', received)
      await task
    }
    await first.listen()
    const eventId = id(), body = JSON.stringify({ content: 'must not enter', eventId })
    const pending = new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: first.config.dashboard.port, path: '/api/record', method: 'POST', agent: false,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'X-Dhakira-Client': 'dashboard' } }, res => {
        let text = ''; res.on('data', b => { text += b }); res.once('end', () => resolve(JSON.parse(text)))
      })
      req.once('error', reject); req.write(body.slice(0, 10))
      ready.then(() => { const closing = first.owner.close(); event('owner-draining'); req.end(body.slice(10)); return closing }).catch(reject)
    })
    const result = await pending
    assert.equal(result.ok, false)
    assert.equal((await readCapturePlan(first.wallet, eventId)).value, null)
  } finally { await first.close() }
  const s = await scope()
  try {
    await s.listen(); await s.change({ kind: 'set-paused', enabled: true })
    const eventId = id(), content = 'pending retained source', privacy = await s.observation()
    s.afterOutput = async () => { s.afterOutput = undefined; await s.change({ kind: 'set-paused', enabled: false }) }
    const result = await s.http('/api/record', { content, eventId, privacyAcknowledgment: ack(eventId, content, privacy.revision) })
    assert.equal(result.status, 503); assert.equal(result.body.eventId, eventId)
    const plan = await readCapturePlan(s.wallet, eventId); assert(plan.ok && plan.value)
    const frozen = JSON.stringify(plan.value)
    assert.equal((await s.http('/api/record/events/' + eventId)).body.state, 'pending')
    const current = await s.observation()
    assert.equal((await s.http('/api/record/preview', { content, eventId })).body.code, 'stale_revision')
    assert.equal((await s.http('/api/record', { content, eventId, privacyAcknowledgment: ack(eventId, content, current.revision) })).body.code, 'stale_revision')
    assert.equal(JSON.stringify((await readCapturePlan(s.wallet, eventId)).value), frozen)
    const lost = id()
    assert.deepEqual(await s.http('/api/record', { content: 'response loss source', eventId: lost }, 'dashboard', true), { lost: true })
    const inspection = await s.http('/api/record/events/' + lost)
    assert.equal(inspection.body.state, 'committed')
    assert.equal((await fs.readdir(join(s.wallet, 'turns/events'))).length, 2)
    event('N2 effects', { eventId, lost, pendingFrozen: true })
  } finally { await s.close() }
}
async function cli(args, home, name) {
  const env = { ...process.env, HOME: home, C2_CHILD_NAME: name }
  const argv = [...(process.env.C2_OBSERVER ? ['--require', process.env.C2_OBSERVER] : []), '--import', join(root, 'node_modules/tsx/dist/loader.mjs')]
  if (process.env.C2_CLI_OBSERVE_IMPORT) argv.push('--import', process.env.C2_CLI_OBSERVE_IMPORT)
  argv.push(join(root, 'src/cli.ts'), 'record', ...args)
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, argv, { env, cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', b => { stdout += b }); child.stderr.on('data', b => { stderr += b })
    child.once('error', reject)
    child.once('close', (code, signal) => { event('cli-close', { name, pid: child.pid, code, signal, stdout, stderr }); resolve({ code, signal, stdout, stderr }) })
  })
}
async function N3() {
  const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'c2-cli-home-'))), wallet = join(home, '.dhakira')
  await fs.mkdir(wallet)
  await fs.writeFile(join(wallet, 'config.yaml'), 'walletDir: ' + JSON.stringify(wallet) + '\nincognito: true\nretrieval:\n  modelsResident: false\n')
  let owner = await openWalletRuntime(wallet), privacy
  observer?.captureOwner(owner)
  try { privacy = await owner.run('inspect', () => readOwnerPrivacy(owner)) } finally { await owner.close() }
  const eventId = id(), content = 'cli exact preference', digest = recordContentDigest(content)
  const flags = ['--event-id', eventId, '--expected-revision', privacy.revision, '--content-digest', digest, '--acknowledge-paused', '--', content]
  const positive = await cli(flags, home, 'ack')
  assert.equal(positive.code, 0, 'C2_CLI_ACK_POSITIVE')
  assert(positive.stdout.includes(eventId)); assert(positive.stdout.includes('turn_' + eventId.slice(6)))
  assert(!positive.stdout.includes(content))
  assert.equal((await inspectWalletRuntime(wallet)).status, 'unlocked')
  const p = await cli(['--preview', '--', 'second source'], home, 'preview')
  assert.equal(p.code, 0); const preview = JSON.parse(p.stdout.trim()); assert(preview.eventId); assert.equal(preview.privacy.paused, true)
  assert.equal((await cli(['must deny'], home, 'no-ack')).code, 1)
  const duplicate = await cli(flags, home, 'duplicate'); assert.equal(duplicate.code, 0); assert(/duplicate.*true/i.test(duplicate.stdout))
  const inspected = await cli(['--inspect', eventId], home, 'inspect'); assert.equal(inspected.code, 0)
  assert.equal(JSON.parse(inspected.stdout.trim()).index, 'not-checked')
  const plan = JSON.stringify((await readCapturePlan(wallet, eventId)).value)
  owner = await openWalletRuntime(wallet)
  observer?.captureOwner(owner)
  try {
    await owner.run('change', async () => {
      const p = await previewOwnerPrivacy(owner, { expectedRevision: (await readOwnerPrivacy(owner)).revision, change: { kind: 'set-paused', enabled: false } })
      assert.equal((await commitOwnerPrivacy(owner, { operationId: p.operationId, previewDigest: p.previewDigest, expectedRevision: p.expectedRevision, confirmation: 'apply' })).state, 'complete')
    })
    const busy = await cli(['--inspect', eventId], home, 'busy'); assert.notEqual(busy.code, 0)
  } finally { await owner.close() }
  assert.equal((await cli(flags, home, 'stale')).code, 1)
  assert.equal(JSON.stringify((await readCapturePlan(wallet, eventId)).value), plan)
  const wrong = [...flags]; wrong[5] = recordContentDigest('wrong')
  assert.notEqual((await cli(wrong, home, 'digest')).code, 0)
  assert.equal((await cli(['--unknown', 'x'], home, 'unknown')).code, 2)
  assert.equal((await fs.readdir(join(wallet, 'turns/events'))).length, 1)
  assert.equal((await inspectWalletRuntime(wallet)).status, 'unlocked')
  event('N3 complete', { wallet, eventId })
}
async function N4() {
  const s = await scope()
  try {
    await s.listen()
    const { initializeVerifiedPolicy } = await import('../../src/store/policy.ts')
    const { recallOnce } = await import('../../src/recall.ts')
    await s.owner.run('explicit fixture recall consent', () => initializeVerifiedPolicy(s.wallet, { mode: 'same-project', acknowledgeLegacyOmission: true }))
    const policyBefore = await fs.readFile(join(s.wallet, '.lifecycle/policy.json'), 'utf8')
    s.config.injection.minRelevanceScore = 0
    const input = { tool: 'codex', projectId: 'explicit:shop', sessionId: 'native:one', eventId: 'history',
      messages: [{ role: 'user', content: 'We selected PostgreSQL for order transaction durability and consistent constraints.' },
        { role: 'assistant', content: 'PostgreSQL preserves the relational invariant; keep the transactional design.' }] }
    const ingest = (change = {}, capture = undefined) => s.owner.run('automatic ingest', () => ingestTrace({ store: s.store, config: s.config, capture }, { ...input, ...change }))
    const historical = await ingest(); assert(historical.captured && historical.eventId)
    const committed = await readCommittedCapture(s.wallet, historical.eventId); assert(committed.ok && committed.value)
    const retained = committed.value.plan.outputs.map(o => [o.path, o.content])
    const pending = await ingest({ eventId: 'pending' }, { afterOutput: async () => { throw Error('synthetic pending') } })
    assert(!pending.captured && pending.eventId)
    const frozen = JSON.stringify((await readCapturePlan(s.wallet, pending.eventId)).value)
    async function change(change) {
      const p = await s.http('/api/policy/preview', { expectedRevision: (await s.observation()).revision, change })
      assert.equal(p.status, 200)
      const c = await s.http('/api/policy/commit', { operationId: p.body.operationId, previewDigest: p.body.previewDigest, expectedRevision: p.body.expectedRevision, confirmation: 'apply' })
      assert.equal(c.body.state, 'complete')
      const inspected = await s.http('/api/policy/operations/' + p.body.operationId)
      assert.equal(inspected.body.historical, false)
      return c.body
    }
    assert.equal((await s.http('/api/policy/resolve-project', { input: 'shop' })).body.projectId, 'explicit:shop')
    await change({ kind: 'exclude-project', projectId: input.projectId })
    assert.equal((await change({ kind: 'exclude-project', projectId: input.projectId })).changed, false)
    assert.equal((await ingest({ eventId: 'blocked' })).captured, false)
    const recall = await recallOnce({ store: s.store, config: s.config, runtime: s.owner }, { query: 'PostgreSQL transaction durability', projectId: input.projectId })
    assert(recall.text?.includes('PostgreSQL'), 'historical same-project recall survives prospective exclusion')
    assert.equal((await ingest({ eventId: 'other', projectId: 'explicit:other' })).captured, true)
    for (const [path, bytes] of retained) assert.equal(await fs.readFile(join(s.wallet, path), 'utf8'), bytes)
    await change({ kind: 'remove-project-exclusion', projectId: input.projectId })
    const tuple = { projectId: input.projectId, tool: 'codex', sessionId: input.sessionId }
    await change({ kind: 'exclude-session', ...tuple })
    assert.deepEqual((await s.observation()).captureExclusions.sessions, [tuple])
    assert.equal((await ingest({ eventId: 'session-blocked' })).captured, false)
    assert.equal((await ingest({ eventId: 'other-tool', tool: 'claude-code' })).captured, true)
    await change({ kind: 'remove-session-exclusion', ...tuple })
    assert.equal((await ingest({ eventId: 'fresh' })).captured, true)
    assert.equal((await ingest({ eventId: 'pending' })).captured, false)
    assert.equal(JSON.stringify((await readCapturePlan(s.wallet, pending.eventId)).value), frozen)
    assert.equal((await s.http('/api/turns')).status, 200)

    assert.equal(await fs.readFile(join(s.wallet, '.lifecycle/policy.json'), 'utf8'), policyBefore)
    event('N4 effects', { retainedSources: retained.length, freshOnly: true })
  } finally { await s.close() }
}
let producerFailure
try { await ({ N1, N2, N3, N4 })[mode](); event('complete', { mode }); console.log('C2_NATIVE_RESULT ' + JSON.stringify({ mode, ok: true, events })) }
catch (error) { producerFailure = error; console.error('C2_NATIVE_RESULT ' + JSON.stringify({ mode, ok: false, events, failure: { name: error.name, message: error.message, stack: error.stack } })); process.exitCode = 1 }
finally { await observer?.producerDone({ producer: 'fixture', mode, outcome: producerFailure ? 'rejected' : 'fulfilled' }) }
