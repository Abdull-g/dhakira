import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('../../../', import.meta.url)),
  mode = process.argv[2],
  wallet = process.argv[3],
  root = dirname(wallet)
const sha = (x) => createHash('sha256').update(x).digest('hex'),
  events = [],
  observations = [],
  checks = [],
  fds = [],
  servers = [],
  sockets = [],
  clients = [],
  responses = [],
  incoming = [],
  serverResponses = [],
  work = [],
  closeTasks = []
const closed = { servers: 0, sockets: 0, clients: 0, responses: 0, incoming: 0, serverResponses: 0 }
let phase = 'init',
  owned,
  db,
  llm,
  error = null,
  cleanupError = null,
  privateTrips = 0,
  outsideGitTrips = 0
const rootStamps = new Map()
const check = (name, fn) => {
  try {
    fn()
    checks.push({ name, pass: true })
  } catch (e) {
    checks.push({ name, pass: false, message: e.message, actual: e.actual, expected: e.expected })
  }
}
const mark = (kind, data = {}) => events.push({ seq: events.length, kind, phase, ...data })
const nativeOpen = fs.open.bind(fs),
  nativeReadFile = fs.readFile.bind(fs),
  nativeLstat = fs.lstat.bind(fs),
  nativeUnlink = fs.unlink.bind(fs),
  nativeOpendir = fs.opendir.bind(fs)
function named(p) {
  const path = String(p)
  if (!path.startsWith(wallet + '/turns/')) return null
  const file = path.split('/').at(-1)
  return /^(session_adapter-0|scope_session_turn_scope_[0-5]-0).md$/.test(file) ? file : null
}
fs.open = (...args) => {
  const path = String(args[0])
  if (path.startsWith(wallet + '/.wallet-runtime-lease/')) {
    privateTrips++
    return Promise.reject(Error('private content forbidden'))
  }
  const promise = nativeOpen(...args)
  void promise.then(
    (h) => {
      if (path.startsWith(wallet + '/')) fds.push(h)
      if (path === join(wallet, '.wallet-write.lock'))
        mark('lock-created', { path, flags: args[1] })
      const file = named(path)
      if (file) mark('turn-open', { file, flags: args[1] })
    },
    (e) => {
      if (named(path)) mark('turn-open-error', { file: named(path), code: e.code })
    },
  )
  return promise
}
fs.lstat = (...args) => {
  const path = String(args[0]),
    promise = nativeLstat(...args)
  void promise.then(
    (s) => {
      if (path === wallet) {
        const token = [s.dev, s.ino, s.mtimeMs, s.ctimeMs].join(':')
        if (rootStamps.get(phase) !== token) {
          rootStamps.set(phase, token)
          mark('root-stamp', { token, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs })
        }
      }
      const file = named(path)
      if (file) mark('turn-lstat', { file, size: s.size, nlink: s.nlink, isFile: s.isFile() })
    },
    (e) => {
      if (named(path)) mark('turn-lstat-error', { file: named(path), code: e.code })
    },
  )
  return promise
}
fs.unlink = (...args) => {
  const path = String(args[0]),
    promise = nativeUnlink(...args)
  if (path === join(wallet, '.wallet-write.lock'))
    void promise.then(
      () => mark('lock-unlinked', { path }),
      (e) => mark('lock-unlink-error', { code: e.code }),
    )
  return promise
}
fs.opendir = (...args) => {
  const path = String(args[0]),
    promise = nativeOpendir(...args)
  if (path === join(wallet, 'turns') || path.startsWith(join(wallet, 'turns') + '/'))
    void promise.then(
      () => mark('turn-dir-open', { path }),
      (e) => mark('turn-dir-error', { path, code: e.code }),
    )
  return promise
}
fs.readFile = (...args) => {
  const path = String(args[0])
  if (path.startsWith(wallet + '/.wallet-runtime-lease/')) {
    privateTrips++
    return Promise.reject(Error('private content forbidden'))
  }
  if (path.endsWith('/.git/config') && !path.startsWith(root + '/')) {
    outsideGitTrips++
    return Promise.reject(Error('outside synthetic git read'))
  }
  return nativeReadFile(...args)
}
syncBuiltinESMExports()
const load = (p) => import(repo + '/' + p),
  tracked = (p) => {
    work.push(p)
    void p.catch(() => {})
    return p
  }
const { CaptureEligibilityReader } = await load('src/capture/eligibility.ts')
const { captureAssociationRevision, inspectCaptureAssociations } = await load(
  'src/capture/associations.ts',
)
const { parseTurnPairFromBody } = await load('src/retrieval/loader.ts')
const { adapterWallet } = await load('test/helpers/recall-adapter-wallet.ts')
const { buildTurnFilePath, formatTurnPair } = await load('src/capture/turns.ts')
const { withWalletWriteLock } = await load('src/store/wallet-lock.ts')
const { factVersion } = await load('src/store/fact-repository.ts')
const { indexTurnPair, handelize } = await load('src/retrieval/indexer.ts')
const { createApiHandler } = await load('src/dashboard/api.ts')
const readers = new WeakMap()
let nextReader = 0,
  inventoryChanged = false,
  unknownPaths = []
const rawInspect = CaptureEligibilityReader.prototype.inspect
CaptureEligibilityReader.prototype.inspect = async function (...args) {
  let id = readers.get(this)
  if (id === undefined) {
    id = ++nextReader
    readers.set(this, id)
  }
  const body = args[0],
    path = args[2] ?? null,
    bodyHash = typeof body === 'string' ? sha(body) : null,
    turnId = typeof body === 'string' ? (body.match(/^id: (.+)$/m)?.[1] ?? null) : null
  mark('eligibility-call', { readerId: id, turnId, path, bodyHash })
  try {
    const value = await Reflect.apply(rawInspect, this, args)
    mark('eligibility-result', {
      readerId: id,
      turnId,
      path,
      bodyHash,
      status: value.status,
      reason: value.reason ?? null,
      policy: value.policy ?? null,
    })
    if (phase === 'uncertain-update' && value.status === 'legacy' && !inventoryChanged) {
      inventoryChanged = true
      await fs.mkdir(join(wallet, 'sources/capture-plans'), { recursive: true })
      await fs.writeFile(
        join(wallet, 'sources/capture-plans/unexpected.tmp'),
        'invalid inventory entry',
      )
      mark('actual-inventory-publication', {
        path: 'sources/capture-plans/unexpected.tmp',
        afterTurnId: turnId,
      })
    } else if (phase === 'uncertain-update' && value.status === 'unknown') unknownPaths.push(path)
    return value
  } catch (err) {
    mark('eligibility-error', { readerId: id, turnId, path, bodyHash, message: err.message })
    throw err
  }
}
async function serve() {
  const handler = createApiHandler(owned)
  const server = http.createServer((req, res) => {
    incoming.push(req)
    closeTasks.push(
      new Promise((resolve) =>
        req.once('close', () => {
          closed.incoming++
          resolve()
        }),
      ),
    )
    serverResponses.push(res)
    closeTasks.push(
      new Promise((resolve) =>
        res.once('close', () => {
          closed.serverResponses++
          resolve()
        }),
      ),
    )
    tracked(
      handler(req, res).catch((e) => {
        mark('handler-error', { message: e.message })
        res.destroy()
        throw e
      }),
    )
  })
  servers.push(server)
  closeTasks.push(
    new Promise((resolve) =>
      server.once('close', () => {
        closed.servers++
        resolve()
      }),
    ),
  )
  server.on('connection', (s) => {
    sockets.push(s)
    closeTasks.push(
      new Promise((resolve) =>
        s.once('close', () => {
          closed.sockets++
          resolve()
        }),
      ),
    )
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return 'http://127.0.0.1:' + server.address().port
}
async function request(url, body, label) {
  const bytes = JSON.stringify(body),
    answer = await new Promise((resolve, reject) => {
      const req = http.request(
        url,
        {
          method: 'POST',
          agent: false,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(bytes),
            'X-Dhakira-Client': 'hook',
          },
        },
        (res) => {
          responses.push(res)
          closeTasks.push(
            new Promise((resolve) =>
              res.once('close', () => {
                closed.responses++
                resolve()
              }),
            ),
          )
          const parts = []
          res.on('data', (b) => parts.push(b))
          res.on('error', reject)
          res.on('end', () =>
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(parts).toString(),
            }),
          )
        },
      )
      clients.push(req)
      closeTasks.push(
        new Promise((resolve) =>
          req.once('close', () => {
            closed.clients++
            resolve()
          }),
        ),
      )
      req.on('error', reject)
      req.setTimeout(8000, () => req.destroy(Error('request deadline')))
      req.end(bytes)
    })
  // A client can receive the bytes before the server releases its delivery lock.
  // The serial controls below need a stable root, not just a completed response.
  await Promise.all(work)
  const data = JSON.parse(answer.body)
  observations.push({
    kind: 'http',
    label,
    input: body,
    status: answer.status,
    headers: answer.headers,
    text: data.text,
    reason: data.reason,
    projectId: data.projectId,
    turnIds: data.receipt?.includedTurnIds,
    delivery: data.receipt?.delivery,
    ingest: data.ok === undefined ? undefined : data,
  })
  check(label + ' real HTTP framing', () => {
    assert.equal(answer.status, 200)
    assert.equal(answer.headers['content-type'], 'application/json')
    assert.equal(answer.headers['cache-control'], 'no-store')
    assert.equal(answer.headers['x-content-type-options'], 'nosniff')
    if (label !== 'actual association ingest')
      assert.equal(answer.headers['content-length'], String(Buffer.byteLength(answer.body)))
  })
  return data
}
// Reproduce the former HTTP race without depending on when the OS flushes a socket.
// Start with a real writer, then finish its release after the first root stat.
async function inspectDuringRelease(body, path) {
  const ready = Promise.withResolvers()
  const release = Promise.withResolvers()
  const writer = owned.runtime.run('independent:l1-overlap', () =>
    withWalletWriteLock(wallet, async () => {
      ready.resolve()
      await release.promise
    }),
  )
  const opendir = fs.opendir
  let crossed = false
  try {
    await Promise.race([ready.promise, writer])
    fs.opendir = async (...args) => {
      if (!crossed && String(args[0]) === wallet) {
        crossed = true
        release.resolve()
        await writer
      }
      return opendir(...args)
    }
    syncBuiltinESMExports()
    const verdict = await new CaptureEligibilityReader(wallet).inspect(body, 'turn', path)
    check('lock release during root inventory denies an unstable legacy read', () => {
      assert.equal(crossed, true)
      assert.ok(events.some((e) => e.phase === phase && e.kind === 'lock-unlinked'))
      assert.deepEqual(verdict, { status: 'unknown', reason: 'import_evidence_unavailable' })
    })
  } finally {
    fs.opendir = opendir
    syncBuiltinESMExports()
    release.resolve()
    await writer
  }
}
async function publicQuery(label, query, path) {
  const hits = await owned.store.searchLex(query, { collection: 'turns', limit: 16 }),
    doc = await owned.store.get(path)
  observations.push({
    kind: 'public-query',
    label,
    query,
    path,
    hits: hits.map((h) => ({
      filepath: h.filepath,
      bodyHash: typeof h.body === 'string' ? sha(h.body) : null,
    })),
    getError: 'error' in doc ? doc.error : null,
  })
  return { hits, doc }
}
async function seed(projectId, id) {
  const t = {
      ...owned.turn,
      id,
      sessionId: 'scope_session_' + id,
      projectId,
      userContent: 'quartzscope' + id.replace(/[^0-9]/g, '') + ' PostgreSQL project architecture',
      assistantContent: 'PostgreSQL HTTP_SCOPE_CANARY',
    },
    path = buildTurnFilePath(wallet, t),
    content = formatTurnPair(t)
  await fs.mkdir(dirname(path), { recursive: true })
  await fs.writeFile(path, content)
  phase = 'seed-' + id
  const revisionBefore = await captureAssociationRevision(wallet),
    update = await owned.store.update({ collections: ['turns'] }),
    revisionAfter = await captureAssociationRevision(wallet)
  observations.push({
    kind: 'seed',
    id,
    projectId,
    path,
    sourceHash: sha(content),
    revisionBefore,
    revisionAfter,
    update,
  })
  return { t, path, content }
}
async function uncertainCase() {
  const original = owned.turnPath,
    originalBody = await fs.readFile(original, 'utf8'),
    firstPath = handelize(relative(join(wallet, 'turns'), original))
  const other = {
    ...owned.turn,
    id: 'turn_scope_0',
    sessionId: 'scope_session_turn_scope_0',
    userContent: 'quartzscope0 PostgreSQL project architecture',
    assistantContent: 'PostgreSQL HTTP_SCOPE_CANARY',
  }
  const otherPath = buildTurnFilePath(wallet, other),
    otherBody = formatTurnPair(other),
    secondPath = handelize(relative(join(wallet, 'turns'), otherPath))
  await fs.writeFile(otherPath, otherBody)
  await indexTurnPair(owned.store, otherPath, otherBody, wallet)
  const before = [firstPath, secondPath].map((x) => ({
    path: x,
    hash: owned.store.internal.findActiveDocument('turns', x)?.hash,
  }))
  check('two actual public QMD active rows before inventory uncertainty', () => {
    assert.equal(before.length, 2)
    assert.ok(before.every((x) => x.hash))
    assert.equal(new Set(before.map((x) => x.path)).size, 2)
  })
  phase = 'uncertain-update'
  let updateResult = null,
    updateError = null
  try {
    updateResult = await owned.store.update({ collections: ['turns'] })
  } catch (err) {
    updateError = { name: err.name, code: err.code, stats: err.stats, message: err.message }
  }
  phase = 'uncertain-proof'
  const scanResults = events.filter(
      (x) => x.kind === 'eligibility-result' && x.phase === 'uncertain-update',
    ),
    unknown = scanResults.filter((x) => x.status === 'unknown')
  const after = before.map((x) => ({
    path: x.path,
    hash: owned.store.internal.findActiveDocument('turns', x.path)?.hash,
  }))
  observations.push({
    kind: 'inventory-uncertainty',
    before,
    after,
    updateResult,
    updateError,
    scanResults,
    unknownPaths,
    inventoryChanged,
  })
  check(
    'real publication between reader uses yields truthful incomplete update and preserves prior known row',
    () => {
      assert.equal(inventoryChanged, true)
      assert.ok(events.some((x) => x.kind === 'actual-inventory-publication'))
      assert.ok(scanResults.some((x) => x.status === 'legacy'))
      assert.ok(unknown.length > 0)
      assert.equal(updateResult, null)
      assert.equal(updateError?.code, 'TURN_RECONCILIATION_INCOMPLETE')
      assert.ok(updateError.stats.failed > 0)
      assert.equal(updateError.stats.removed, 0)
      assert.ok(
        unknownPaths.some((x) =>
          [relative(wallet, original), relative(wallet, otherPath)].includes(x),
        ),
      )
      assert.deepEqual(after, before)
    },
  )
  const newTurn = {
    ...owned.turn,
    id: 'turn_uncertain_new',
    sessionId: 'session_uncertain_new',
    userContent: 'uncertain capture source must not gain index authority',
  }
  const newPath = buildTurnFilePath(wallet, newTurn)
  await fs.writeFile(newPath, formatTurnPair(newTurn))
  const newDb = handelize(relative(join(wallet, 'turns'), newPath))
  phase = 'uncertain-rescan'
  let newError = null
  try {
    await owned.store.update({ collections: ['turns'] })
  } catch (e) {
    newError = { code: e.code, stats: e.stats }
  }
  const newVerdict = events.find(
    (x) =>
      x.kind === 'eligibility-result' &&
      x.phase === 'uncertain-rescan' &&
      x.path === relative(wallet, newPath),
  )
  observations.push({
    kind: 'new-unknown-source',
    path: relative(wallet, newPath),
    newVerdict,
    newError,
    active: owned.store.internal.findActiveDocument('turns', newDb),
  })
  check('fresh genuinely unknown source is not indexed or reported as completed', () => {
    assert.equal(newVerdict?.status, 'unknown')
    assert.equal(newError?.code, 'TURN_RECONCILIATION_INCOMPLETE')
    assert.ok(newError.stats.failed > 0)
    assert.equal(owned.store.internal.findActiveDocument('turns', newDb), null)
    assert.deepEqual(
      before.map((x) => ({
        path: x.path,
        hash: owned.store.internal.findActiveDocument('turns', x.path)?.hash,
      })),
      before,
    )
  })
  await fs.unlink(join(wallet, 'sources/capture-plans/unexpected.tmp'))
  const fresh = await new CaptureEligibilityReader(wallet).inspect(
    originalBody,
    'turn',
    relative(wallet, original),
  )
  const publicDoc = await owned.store.get('qmd://turns/' + firstPath)
  check('uncertain source was retained rather than restamped or removed', () => {
    assert.equal(fresh.status, 'legacy')
    assert.equal(publicDoc.error, undefined)
    assert.equal(owned.store.internal.findActiveDocument('turns', firstPath)?.hash, before[0].hash)
  })
}
async function retirementCase() {
  const original = owned.turnPath,
    first = handelize(relative(join(wallet, 'turns'), original))
  check('original is active before native unlink', () =>
    assert.ok(owned.store.internal.findActiveDocument('turns', first)),
  )
  await fs.unlink(original)
  const removed = await owned.store.update({ collections: ['turns'] })
  check('genuinely missing legacy source retires in healthy update', () => {
    assert.equal(removed.removed, 1)
    assert.equal(owned.store.internal.findActiveDocument('turns', first), null)
  })
  const malformedTurn = { ...owned.turn, id: 'turn_malformed', sessionId: 'session_malformed' },
    malformedPath = buildTurnFilePath(wallet, malformedTurn),
    validBody = formatTurnPair(malformedTurn),
    malformedDb = handelize(relative(join(wallet, 'turns'), malformedPath))
  await fs.writeFile(malformedPath, validBody)
  await indexTurnPair(owned.store, malformedPath, validBody, wallet)
  await fs.writeFile(
    malformedPath,
    validBody.replace(/^captureLedger:.*$/m, 'captureLedger: 0').replace(/^id:.*$/m, 'id: [bad]'),
  )
  const malformedUpdate = await owned.store.update({ collections: ['turns'] })
  check('malformed known invalid source is not reclassified unknown or indexed', () => {
    assert.equal(malformedUpdate.removed, 1)
    assert.equal(owned.store.internal.findActiveDocument('turns', malformedDb), null)
  })
  const enrolledTurn = { ...owned.turn, id: 'turn_unstamped', sessionId: 'session_unstamped' },
    enrolledPath = buildTurnFilePath(wallet, enrolledTurn),
    body = formatTurnPair(enrolledTurn),
    enrolledDb = handelize(relative(join(wallet, 'turns'), enrolledPath))
  await fs.writeFile(enrolledPath, body)
  await indexTurnPair(owned.store, enrolledPath, body, wallet)
  const { readOwnerPrivacy, previewOwnerPrivacy, commitOwnerPrivacy } = await load(
    'src/store/owner-privacy.ts',
  )
  const policy = await owned.runtime.run('enroll:preview', async () => {
    const current = await readOwnerPrivacy(owned.runtime)
    return previewOwnerPrivacy(owned.runtime, {
      expectedRevision: current.revision,
      change: { kind: 'exclude-project', projectId: 'explicit:unrelated' },
    })
  })
  const receipt = await owned.runtime.run('enroll:commit', () =>
    commitOwnerPrivacy(owned.runtime, {
      operationId: policy.operationId,
      previewDigest: policy.previewDigest,
      expectedRevision: policy.expectedRevision,
      confirmation: 'apply',
    }),
  )
  const status = await owned.runtime.run('enroll:status', () => readOwnerPrivacy(owned.runtime))
  await fs.unlink(enrolledPath)
  let err = null
  try {
    await owned.store.update({ collections: ['turns'] })
  } catch (e) {
    err = { code: e.code, stats: e.stats, message: e.message }
  }
  observations.push({
    kind: 'retirement-controls',
    removed,
    malformedUpdate,
    receipt,
    status: status.status,
    enrolledError: err,
    priorHash: owned.store.internal.findActiveDocument('turns', enrolledDb)?.hash,
  })
  check('enrolled absent-origin retirement stays held', () => {
    assert.equal(receipt.state, 'complete')
    assert.equal(status.status, 'enrolled')
    assert.equal(err?.code, 'TURN_RECONCILIATION_INCOMPLETE')
    assert.ok(err.stats.failed > 0)
    assert.equal(err.stats.removed, 0)
    assert.ok(owned.store.internal.findActiveDocument('turns', enrolledDb))
  })
}
async function safetyCase() {
  const safety = join(root, 'association-safety'),
    old = join(root, 'association-safety-original'),
    target = join(root, 'association-unsafe-target')
  const body = await fs.readFile(owned.turnPath, 'utf8'),
    rel = relative(wallet, owned.turnPath)
  await fs.mkdir(safety)
  const reader = new CaptureEligibilityReader(safety),
    before = await reader.inspect(body, 'turn', rel),
    revBefore = await captureAssociationRevision(safety)
  await fs.rename(safety, old)
  const missingRev = await captureAssociationRevision(safety),
    missingFresh = await new CaptureEligibilityReader(safety).inspect(body, 'turn', rel)
  check('actually missing wallet root does not authorize legacy', () => {
    assert.equal(missingRev, null)
    assert.equal(missingFresh.status, 'unknown')
  })
  await fs.mkdir(safety)
  const stale = await reader.inspect(body, 'turn', rel),
    revAfter = await captureAssociationRevision(safety),
    fresh = await new CaptureEligibilityReader(safety).inspect(body, 'turn', rel)
  check('actual root identity replacement invalidates negative inventory', () => {
    assert.equal(before.status, 'legacy')
    assert.notEqual(revBefore, revAfter)
    assert.equal(stale.status, 'unknown')
    assert.equal(fresh.status, 'legacy')
  })
  await fs.mkdir(target)
  await fs.symlink(target, join(safety, 'sources'))
  const unsafe = await new CaptureEligibilityReader(safety).inspect(body, 'turn', rel)
  check('unsafe symlinked association directory never permits legacy', () =>
    assert.equal(unsafe.status, 'unknown'),
  )
  await fs.unlink(join(safety, 'sources'))
  await fs.mkdir(join(safety, 'sources/capture-plans'), { recursive: true })
  const native = fs.opendir
  let injected = false
  fs.opendir = async (...args) => {
    if (!injected && String(args[0]) === join(safety, 'sources/capture-plans')) {
      injected = true
      await fs.rename(String(args[0]), String(args[0]) + '.moved')
    }
    return native(...args)
  }
  syncBuiltinESMExports()
  let io
  try {
    io = await inspectCaptureAssociations(safety)
  } finally {
    fs.opendir = native
    syncBuiltinESMExports()
    if (injected)
      await fs.rename(
        join(safety, 'sources/capture-plans.moved'),
        join(safety, 'sources/capture-plans'),
      )
  }
  check('actual directory change between lstat and opendir is incomplete', () => {
    assert.equal(injected, true)
    assert.equal(io.complete, false)
  })
  await fs.writeFile(
    join(safety, 'sources/capture-plans/event_' + sha('bounded') + '.json'),
    'invalid plan',
  )
  const limited = await inspectCaptureAssociations(safety, { entries: 0 }),
    denied = await new CaptureEligibilityReader(safety).inspect(body, 'turn', rel)
  observations.push({
    kind: 'association-safety',
    before,
    stale,
    fresh,
    unsafe,
    io: { complete: io.complete, limited: io.limited },
    limited: {
      complete: limited.complete,
      limited: limited.limited,
      scannedEntries: limited.scannedEntries,
    },
    denied,
  })
  check('bounded real inventory and malformed plan cannot grant legacy authority', () => {
    assert.equal(limited.complete, false)
    assert.equal(limited.limited, true)
    assert.equal(limited.scannedEntries, 0)
    assert.equal(denied.status, 'unknown')
  })
}
try {
  owned = await adapterWallet(
    wallet,
    'codex',
    'PostgreSQL HTTP_ALPHA_CANARY independent canonical text',
  )
  db = owned.store.internal.db
  llm = owned.store.internal.llm
  check('native public store and models absent', () => {
    assert.equal(db.open, true)
    assert.ok(['llama', 'embedModel', 'generateModel', 'rerankModel'].every((k) => llm[k] === null))
  })
  if (mode === 'selection') {
    const url = await serve()
    const originalPath = owned.turnPath,
      originalBody = await fs.readFile(originalPath, 'utf8'),
      originalRelative = relative(wallet, originalPath),
      originalVirtual = 'qmd://turns/' + handelize(relative(join(wallet, 'turns'), originalPath))
    check('real original parser positive', () =>
      assert.equal(parseTurnPairFromBody(originalBody)?.id, 'turn_adapter'),
    )
    phase = 'reader-noop-before'
    const reader = new CaptureEligibilityReader(wallet),
      revBefore = await captureAssociationRevision(wallet),
      first = await reader.inspect(originalBody, 'turn', originalRelative),
      invBefore = await inspectCaptureAssociations(wallet)
    phase = 'reader-noop-lock'
    await owned.runtime.run('independent:l1-noop-lock', () =>
      withWalletWriteLock(wallet, async () => {
        mark('noop-lock-callback')
      }),
    )
    phase = 'reader-noop-after'
    const revAfter = await captureAssociationRevision(wallet),
      second = await reader.inspect(originalBody, 'turn', originalRelative),
      fresh = await new CaptureEligibilityReader(wallet).inspect(
        originalBody,
        'turn',
        originalRelative,
      ),
      invAfter = await inspectCaptureAssociations(wallet)
    observations.push({
      kind: 'noop-lock-pair',
      revBefore,
      revAfter,
      first,
      second,
      fresh,
      invBefore: {
        revision: invBefore.revision,
        complete: invBefore.complete,
        members: invBefore.members,
      },
      invAfter: {
        revision: invAfter.revision,
        complete: invAfter.complete,
        members: invAfter.members,
      },
    })
    check('real no-op wallet lock leaves reused negative membership eligible', () => {
      assert.equal(first.status, 'legacy')
      assert.equal(revBefore, revAfter)
      assert.equal(second.status, 'legacy')
      assert.equal(fresh.status, 'legacy')
      assert.equal(invBefore.complete, true)
      assert.equal(invAfter.complete, true)
      assert.equal(invAfter.members, 0)
      assert.equal(invBefore.revision, invAfter.revision)
      assert.ok(events.some((e) => e.kind === 'lock-created' && e.phase === 'reader-noop-lock'))
      assert.ok(events.some((e) => e.kind === 'lock-unlinked' && e.phase === 'reader-noop-lock'))
    })
    phase = 'reader-during-release'
    await inspectDuringRelease(originalBody, originalRelative)
    phase = 'fresh-http'
    const initial = await request(
      url + '/api/recall',
      { query: 'independent', projectId: owned.projectId },
      'fresh absent-origin',
    )
    check('fresh original HTTP retrieval positive', () => {
      assert.ok(initial.text?.includes('HTTP_ALPHA_CANARY independent'))
      assert.ok(initial.receipt?.includedTurnIds?.includes('turn_adapter'))
    })
    await publicQuery('fresh original', 'independent', originalVirtual)
    const git = join(root, 'git-control'),
      folder = join(root, 'folder-control')
    await fs.mkdir(join(git, '.git'), { recursive: true })
    await fs.writeFile(
      join(git, '.git/config'),
      '[remote "origin"]\n url = git@example.test:Owner/Repo.git\n',
    )
    await fs.mkdir(join(folder, '.git'), { recursive: true })
    const specs = [
      'explicit:payments-app',
      'git:example.test/Owner/Repo',
      'git:example.test/owner/repo',
      'git:example.test/owner/repo',
      'folder:folder-control-' + factVersion(folder).slice(0, 12),
      'explicit:' + 'b'.repeat(503),
    ]
    let known, folderTurn
    for (let i = 0; i < specs.length; i++) {
      const x = await seed(specs[i], 'turn_scope_' + i)
      if (i === 3) known = x
      if (i === 4) {
        folderTurn = x
        phase = 'folder-at-index'
        const q = await publicQuery(
          'folder after update',
          'quartzscope4',
          'qmd://turns/' + handelize(relative(join(wallet, 'turns'), x.path)),
        )
        const result = await request(
          url + '/api/recall',
          { query: 'quartzscope4', tool: 'CODEX', sessionId: ' Native.Session:9 ', cwd: folder },
          'folder after update',
        )
        check('strict folder indexed canonical precondition', () => {
          assert.equal(q.hits.length, 1)
          assert.equal(q.doc.error, undefined)
          assert.ok(result.text?.includes('HTTP_SCOPE_CANARY'))
          assert.ok(result.receipt?.includedTurnIds?.includes('turn_scope_4'))
        })
      }
    }
    phase = 'late-queries'
    const ko = await publicQuery(
        'known after seeds',
        'quartzscope3',
        'qmd://turns/' + handelize(relative(join(wallet, 'turns'), known.path)),
      ),
      fo = await publicQuery(
        'folder after seeds',
        'quartzscope4',
        'qmd://turns/' + handelize(relative(join(wallet, 'turns'), folderTurn.path)),
      ),
      or = await publicQuery('original after seeds', 'independent', originalVirtual)
    const kr = await request(
      url + '/api/recall',
      {
        query: 'quartzscope3',
        tool: 'CODEX',
        sessionId: ' Native.Session:9 ',
        projectId: ' ',
        cwd: git,
      },
      'known after seeds',
    )
    const fr = await request(
      url + '/api/recall',
      { query: 'quartzscope4', tool: 'CODEX', sessionId: ' Native.Session:9 ', cwd: folder },
      'folder after seeds',
    )
    const lr = await request(
      url + '/api/recall',
      { query: 'independent', projectId: owned.projectId },
      'late absent-origin',
    )
    check('known project healthy canonical positive', () => {
      assert.equal(ko.hits.length, 1)
      assert.equal(ko.doc.error, undefined)
      assert.ok(kr.text?.includes('HTTP_SCOPE_CANARY'))
      assert.ok(kr.receipt?.includedTurnIds?.includes('turn_scope_3'))
    })
    check('strict folder late positive precondition', () => {
      assert.equal(fo.hits.length, 1)
      assert.equal(fo.doc.error, undefined)
      assert.ok(fr.text?.includes('HTTP_SCOPE_CANARY'))
      assert.ok(fr.receipt?.includedTurnIds?.includes('turn_scope_4'))
    })
    check('strict original late positive precondition', () => {
      assert.equal(or.hits.length, 1)
      assert.equal(or.doc.error, undefined)
      assert.ok(lr.text?.includes('HTTP_ALPHA_CANARY independent'))
      assert.ok(lr.receipt?.includedTurnIds?.includes('turn_adapter'))
    })
    phase = 'genuine-association-before'
    const associateReader = new CaptureEligibilityReader(wallet),
      primed = await associateReader.inspect(originalBody, 'turn', originalRelative),
      associationBefore = await captureAssociationRevision(wallet)
    phase = 'genuine-association-ingest'
    const ack = await request(
      url + '/api/ingest',
      {
        tool: 'codex',
        projectId: 'explicit:adapter',
        sessionId: 'l1-association-session',
        turnId: 'l1-association-turn',
        messages: [
          {
            role: 'user',
            content:
              'PostgreSQL architecture uses relational transactions in this independent synthetic example.',
          },
          {
            role: 'assistant',
            content: 'PostgreSQL transactions preserve this synthetic project invariant.',
          },
        ],
      },
      'actual association ingest',
    )
    check('real ingest capture committed', () => {
      assert.equal(ack.ok, true)
      assert.equal(ack.captured, true)
      assert.equal(ack.durable, true)
      assert.ok(ack.turnRefs?.length)
    })
    if (ack.turnRefs?.length) {
      const ref = ack.turnRefs[0],
        path = join(wallet, ref.path),
        source = await fs.readFile(path, 'utf8'),
        stripped = source.replace(/^captureLedger: 1\n/m, '').replace(/^eventId:.*\n/m, '')
      phase = 'genuine-association-after'
      const associationAfter = await captureAssociationRevision(wallet),
        stale = await associateReader.inspect(stripped, 'turn', ref.path),
        freshAssociated = await new CaptureEligibilityReader(wallet).inspect(
          stripped,
          'turn',
          ref.path,
        ),
        marked = await new CaptureEligibilityReader(wallet).inspect(source, 'turn', ref.path),
        beforeProof = primed.status
      observations.push({
        kind: 'genuine-association-control',
        ref: { id: ref.id, path: ref.path },
        sourceHash: sha(source),
        hasLedger: /^captureLedger: 1$/m.test(source),
        hasEvent: /^eventId: event_/m.test(source),
        primed: beforeProof,
        associationBefore,
        associationAfter,
        stale,
        freshAssociated,
        marked,
      })
      check(
        'genuine capture association denies stripped provenance while marked source stays committed',
        () => {
          assert.equal(beforeProof, 'legacy')
          assert.notEqual(associationBefore, associationAfter)
          assert.equal(stale.status, 'unknown')
          assert.equal(freshAssociated.status, 'ineligible')
          assert.equal(marked.status, 'committed')
        },
      )
      const eventId = source.match(/^eventId: (event_[a-f0-9]+)$/m)?.[1]
      if (!eventId) throw Error('missing committed event identity')
      const p = join(wallet, 'sources/capture-plans', eventId + '.json'),
        m = join(wallet, 'sources/captures', eventId + '.json')
      const prime = new CaptureEligibilityReader(wallet)
      const beforeReplace = await prime.inspect(originalBody, 'turn', originalRelative),
        planRev = await captureAssociationRevision(wallet)
      await fs.copyFile(p, p + '.atomic-temp')
      await fs.rename(p + '.atomic-temp', p)
      const afterPlanRev = await captureAssociationRevision(wallet),
        stalePlan = await prime.inspect(originalBody, 'turn', originalRelative),
        freshPlan = await new CaptureEligibilityReader(wallet).inspect(
          originalBody,
          'turn',
          originalRelative,
        )
      const primeMarker = new CaptureEligibilityReader(wallet)
      const beforeMarker = await primeMarker.inspect(originalBody, 'turn', originalRelative),
        markerRev = await captureAssociationRevision(wallet)
      await fs.copyFile(m, m + '.atomic-temp')
      await fs.rename(m + '.atomic-temp', m)
      const afterMarkerRev = await captureAssociationRevision(wallet),
        staleMarker = await primeMarker.inspect(originalBody, 'turn', originalRelative),
        freshMarker = await new CaptureEligibilityReader(wallet).inspect(
          originalBody,
          'turn',
          originalRelative,
        )
      observations.push({
        kind: 'plan-marker-atomic-replacements',
        planRev,
        afterPlanRev,
        markerRev,
        afterMarkerRev,
        beforeReplace,
        stalePlan,
        freshPlan,
        beforeMarker,
        staleMarker,
        freshMarker,
      })
      check(
        'real plan and marker atomic replacements invalidate only stale negative inventories',
        () => {
          assert.equal(beforeReplace.status, 'legacy')
          assert.notEqual(planRev, afterPlanRev)
          assert.equal(stalePlan.status, 'unknown')
          assert.equal(freshPlan.status, 'legacy')
          assert.equal(beforeMarker.status, 'legacy')
          assert.notEqual(markerRev, afterMarkerRev)
          assert.equal(staleMarker.status, 'unknown')
          assert.equal(freshMarker.status, 'legacy')
        },
      )
    }
    check('six unique source paths remain active with no silent retirements', () => {
      const seeds = observations.filter((x) => x.kind === 'seed')
      assert.equal(seeds.length, 6)
      assert.equal(new Set(seeds.map((x) => x.path)).size, 6)
      assert.ok(seeds.every((x) => x.update.removed === 0))
      assert.ok(
        owned.store.internal.findActiveDocument(
          'turns',
          handelize(relative(join(wallet, 'turns'), originalPath)),
        ),
      )
      for (const x of seeds)
        assert.ok(
          owned.store.internal.findActiveDocument(
            'turns',
            handelize(relative(join(wallet, 'turns'), x.path)),
          ),
        )
    })
    await Promise.all(work)
  } else if (mode === 'uncertain') {
    await uncertainCase()
  } else if (mode === 'retirement') {
    await retirementCase()
  } else if (mode === 'safety') {
    await safetyCase()
  } else throw Error('unknown fixture mode')
} catch (e) {
  error = { message: e.message, stack: e.stack }
} finally {
  try {
    for (const c of clients) if (!c.closed) c.destroy()
    for (const s of sockets) s.destroy()
    for (const server of servers)
      await new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())))
    await Promise.allSettled(work)
    if (owned) await owned.runtime.close()
  } catch (e) {
    cleanupError = { message: e.message, stack: e.stack }
  }
}
await Promise.all(closeTasks)
const nativeCloseCountsMatch =
  closed.servers === servers.length &&
  closed.sockets === sockets.length &&
  closed.clients === clients.length &&
  closed.responses === responses.length &&
  closed.incoming === incoming.length &&
  closed.serverResponses === serverResponses.length
const resources = {
  owners: owned ? 1 : 0,
  ownerClosed: owned?.runtime.status().phase === 'closed',
  publicDBs: db ? 1 : 0,
  dbClosed: db?.open === false,
  FDs: fds.length,
  openFDs: fds.filter((x) => x.fd !== -1).length,
  servers: servers.length,
  serversClosed: servers.every((x) => !x.listening),
  sockets: sockets.length,
  socketsClosed: sockets.every((x) => x.destroyed),
  clients: clients.length,
  clientsClosed: clients.every((x) => x.closed),
  responses: responses.length,
  responsesClosed: responses.every((x) => x.complete || x.destroyed),
  incoming: incoming.length,
  incomingClosed: incoming.every((x) => x.closed),
  serverResponses: serverResponses.length,
  serverResponsesClosed: serverResponses.every((x) => x.closed || x.destroyed),
  closed,
  nativeCloseCountsMatch,
  modelsAbsent:
    llm && ['llama', 'embedModel', 'generateModel', 'rerankModel'].every((x) => llm[x] === null),
  privateTrips,
  outsideGitTrips,
}
const result = { checks, events, observations, error, cleanupError, resources }
process.exitCode =
  error ||
  cleanupError ||
  checks.some((x) => !x.pass) ||
  !resources.ownerClosed ||
  !resources.dbClosed ||
  resources.openFDs ||
  !nativeCloseCountsMatch ||
  privateTrips ||
  outsideGitTrips
    ? 1
    : 0
if (process.send) {
  process.send(result)
  process.once('message', () => process.disconnect())
} else console.log(JSON.stringify(result))
