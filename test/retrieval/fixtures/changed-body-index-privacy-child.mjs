import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = dirname(fileURLToPath(new URL('../../../package.json', import.meta.url))),
  mode = process.argv[2],
  wallet = process.argv[3],
  root = dirname(wallet)
const sha = (x) => createHash('sha256').update(x).digest('hex'),
  checks = [],
  events = [],
  observations = [],
  moduleBindings = []
const native = Object.fromEntries(
  ['open', 'readFile', 'lstat', 'opendir'].map((k) => [k, fs[k].bind(fs)]),
)
const mark = (kind, data = {}) => events.push({ seq: events.length, kind, ...data })
function serializeError(e, depth = 0) {
  if (e == null) return null
  if (depth > 4) return { truncated: true }
  if (typeof e !== 'object') return { thrown: e }
  const own = {}
  for (const k of Object.getOwnPropertyNames(e)) {
    if (['stack', 'message', 'cause', 'stats'].includes(k)) continue
    const v = e[k]
    if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) own[k] = v
  }
  return {
    name: e.name ?? null,
    constructor: e.constructor?.name ?? null,
    code: e.code ?? null,
    message: e.message ?? null,
    stats: e.stats ?? null,
    stack: e.stack ?? null,
    cause: Object.hasOwn(e, 'cause') ? serializeError(e.cause, depth + 1) : null,
    causePresent: Object.hasOwn(e, 'cause'),
    own,
  }
}
const check = (name, fn) => {
  try {
    fn()
    checks.push({ name, pass: true })
  } catch (e) {
    checks.push({
      name,
      pass: false,
      error: serializeError(e),
      actual: e.actual,
      expected: e.expected,
    })
  }
}
async function load(p) {
  const path = join(repo, p),
    bytes = await native.readFile(path)
  moduleBindings.push({ path, sha256: sha(bytes), kind: 'explicit import' })
  return import(path)
}
const fds = [],
  dirs = [],
  owners = []
let privateTrips = 0,
  outsideGitTrips = 0,
  fdCloseEvents = 0
const privatePath = (p) => String(p).split('/').includes('.wallet-runtime-lease')
fs.open = async (...args) => {
  const path = String(args[0])
  if (privatePath(path)) {
    privateTrips++
    throw Error('private content forbidden')
  }
  const h = await native.open(...args)
  if (path.startsWith(root + '/')) {
    fds.push({ path, h })
    h.once('close', () => {
      fdCloseEvents++
      mark('file-close', { path, fd: h.fd })
    })
    mark('file-open', { path, fd: h.fd, flags: args[1] })
  }
  return h
}
fs.readFile = (...args) => {
  const path = String(args[0])
  if (privatePath(path)) {
    privateTrips++
    return Promise.reject(Error('private content forbidden'))
  }
  if (path.endsWith('/.git/config') && !path.startsWith(root + '/')) {
    outsideGitTrips++
    return Promise.reject(Error('outside synthetic git read'))
  }
  return native.readFile(...args)
}
fs.opendir = async (...args) => {
  const d = await native.opendir(...args)
  if (String(args[0]).startsWith(root + '/')) {
    dirs.push({ path: String(args[0]), d })
    mark('directory-open', { path: String(args[0]) })
  }
  return d
}
syncBuiltinESMExports()
function own(value) {
  const { store, runtime } = value,
    internal = store.internal,
    db = internal.db,
    llm = internal.llm
  const identities = {
    update: store.update,
    internal,
    rawClose: Object.getOwnPropertyDescriptor(store, 'close')?.value,
    run: runtime.run,
    close: runtime.close,
    insertContent: internal.insertContent,
    insertDocument: internal.insertDocument,
    updateDocument: internal.updateDocument,
    findActiveDocument: internal.findActiveDocument,
  }
  owners.push({ value, db, llm, identities })
  check('actual public store open and all models absent', () => {
    assert.equal(db.open, true)
    assert.ok(['llama', 'embedModel', 'generateModel', 'rerankModel'].every((k) => llm[k] === null))
  })
  return value
}
async function finish(error = null, extra = {}) {
  let cleanupError = null
  try {
    for (const o of owners) {
      const { store, runtime } = o.value
      await runtime.close()
      mark('actual-owner-close-resolved', { phase: runtime.status().phase, dbOpen: o.db.open })
      check('returned owner/store/internal methods remain untouched', () => {
        assert.equal(store.update, o.identities.update)
        assert.equal(store.internal, o.identities.internal)
        assert.equal(Object.getOwnPropertyDescriptor(store, 'close')?.value, o.identities.rawClose)
        assert.equal(runtime.run, o.identities.run)
        assert.equal(runtime.close, o.identities.close)
        for (const k of ['insertContent', 'insertDocument', 'updateDocument', 'findActiveDocument'])
          assert.equal(store.internal[k], o.identities[k])
      })
    }
  } catch (e) {
    cleanupError = serializeError(e)
  }
  let openDirs = 0
  for (const { d, path } of dirs) {
    try {
      await d.read()
      openDirs++
      mark('directory-not-closed', { path })
    } catch (e) {
      if (e.code !== 'ERR_DIR_CLOSED') {
        openDirs++
        mark('directory-close-unproved', { path, code: e.code })
      } else mark('directory-closed-proved', { path, code: e.code })
    }
  }
  const resources = {
    owners: owners.length,
    ownerClosed:
      owners.length > 0 && owners.every((o) => o.value.runtime.status().phase === 'closed'),
    publicDBs: owners.length,
    dbClosed: owners.length > 0 && owners.every((o) => o.db.open === false),
    FDs: fds.length,
    FDcloseEvents: fdCloseEvents,
    openFDs: fds.filter((o) => o.h.fd !== -1).length,
    directories: dirs.length,
    openDirs,
    servers: 0,
    serversClosed: true,
    sockets: 0,
    socketsClosed: true,
    clients: 0,
    clientsClosed: true,
    responses: 0,
    responsesClosed: true,
    incoming: 0,
    incomingClosed: true,
    serverResponses: 0,
    serverResponsesClosed: true,
    nativeCloseCountsMatch: fdCloseEvents === fds.length,
    modelsAbsent: owners.every((o) =>
      ['llama', 'embedModel', 'generateModel', 'rerankModel'].every((k) => o.llm[k] === null),
    ),
    privateTrips,
    outsideGitTrips,
  }
  const require = createRequire(import.meta.url),
    loadedCJS = Object.keys(require.cache).filter((p) => p.startsWith(repo + '/'))
  process.exitCode =
    error ||
    cleanupError ||
    checks.some((x) => !x.pass) ||
    !resources.ownerClosed ||
    !resources.dbClosed ||
    resources.openFDs ||
    openDirs ||
    !resources.nativeCloseCountsMatch ||
    privateTrips ||
    outsideGitTrips
      ? 1
      : 0
  mark('resource-proof-before-exit', { exitCode: process.exitCode })
  const result = {
    checks,
    events,
    observations,
    error: serializeError(error),
    cleanupError,
    resources,
    loadedCJS,
    moduleBindings,
    ...extra,
  }
  if (process.send) {
    process.send(result)
    process.once('message', () => process.disconnect())
  } else console.log(JSON.stringify(result))
}

// The diagnostic's exact helper arguments and archived 307-byte body. Only the
// timestamp changes; the actual helper-created path is never relocated.
const archivedB =
  '---\nid: turn_adapter\nsessionId: session_adapter\ntool: codex\ntimestamp: 2026-10-09T23:58:53.905Z\nturnIndex: 0\ncontextFingerprint: synthetic\nprojectId: explicit:adapter\n---\n\n## User\nPostgreSQL coding preferences static language TypeScript\n\n## Assistant\nPostgreSQL HTTP_ALPHA_CANARY independent canonical text\n'
const archivedHash = '7c9e8379f009093e6941608fe35e668cca7d78ba482d16439b8dfbaebc858a12'
const { adapterWallet } = await load('test/helpers/recall-adapter-wallet.ts')
const { indexTurnPair, handelize } = await load('src/retrieval/indexer.ts')
const { CaptureEligibilityReader } = await load('src/capture/eligibility.ts')
const { parseTurnPairFromBody } = await load('src/retrieval/loader.ts')
const { captureScope, observeCapturePrivacy, admitCapturePrivacy, assertCapturePrivacy } =
  await load('src/capture/privacy.ts')
const { planConversationCapture } = await load('src/capture/publication.ts')
const { prepareCapturePlan, commitCapturePlan } = await load('src/capture/commit.ts')
const { assertWalletRuntimeActivity } = await load('src/store/wallet-runtime.ts')
const canonical = (path) => handelize(relative(join(wallet, 'turns'), path))
const virtual = (path) => 'qmd://turns/' + canonical(path)
async function capture(fn) {
  try {
    return { value: (await fn()) ?? null, error: null }
  } catch (e) {
    return { value: null, error: serializeError(e) }
  }
}
async function state(o, label, path, query) {
  const rows = await o.runtime.run('regression:public-index-read', async () => {
    const db = o.store.internal.db
    return {
      documents: db
        .prepare(
          'SELECT id, collection, path, title, hash, created_at, modified_at, active FROM documents ORDER BY id',
        )
        .all(),
      content: db.prepare('SELECT hash, doc FROM content ORDER BY hash').all(),
      fts: db
        .prepare('SELECT rowid, filepath, title, body FROM documents_fts ORDER BY rowid')
        .all(),
    }
  })
  const result = {
    label,
    rows,
    get: await capture(() => o.store.get(virtual(path), { includeBody: true })),
    lexical: await capture(() => o.store.searchLex(query, { collection: 'turns', limit: 16 })),
  }
  observations.push({ kind: 'state', ...result })
  return result
}
function exact(label, s, path, body, original) {
  const hash = sha(body),
    dbPath = canonical(path)
  check(label + ' one active canonical row with exact hash', () => {
    assert.equal(s.rows.documents.length, 1)
    assert.equal(s.rows.documents[0].path, dbPath)
    assert.equal(s.rows.documents[0].collection, 'turns')
    assert.equal(s.rows.documents[0].hash, hash)
    assert.equal(s.rows.documents[0].active, 1)
  })
  if (original)
    check(label + ' preserves id and created_at', () => {
      assert.equal(s.rows.documents[0].id, original.id)
      assert.equal(s.rows.documents[0].created_at, original.created_at)
    })
  check(label + ' content-addressed bytes exact', () =>
    assert.equal(s.rows.content.find((x) => x.hash === hash)?.doc, body),
  )
  check(label + ' public get exact body', () => {
    assert.equal(s.get.error, null)
    assert.equal(s.get.value.body, body)
  })
  check(label + ' FTS exact canonical row and body', () => {
    assert.equal(s.rows.fts.length, 1)
    assert.equal(s.rows.fts[0].rowid, s.rows.documents[0].id)
    assert.equal(s.rows.fts[0].filepath, 'turns/' + dbPath)
    assert.equal(s.rows.fts[0].body, body)
  })
  check(label + ' public lexical exact canonical identity hash and bytes', () => {
    assert.equal(s.lexical.error, null)
    assert.deepEqual(
      s.lexical.value.map(({ filepath, hash, body, source, collectionName }) => ({
        filepath,
        hash,
        body,
        source,
        collectionName,
      })),
      [{ filepath: virtual(path), hash, body, source: 'fts', collectionName: 'turns' }],
    )
  })
}
function stats(label, value, expected) {
  check(label + ' exact native reconciliation statistics', () =>
    assert.deepEqual(value, {
      collections: 1,
      ...expected,
      needsEmbedding: expected.removed ? 0 : 1,
    }),
  )
}
async function healthy(o, label, body) {
  const result = await capture(() =>
    o.runtime.run('regression:admission', async () => {
      const snapshot = await observeCapturePrivacy(wallet)
      const context = await admitCapturePrivacy(wallet, captureScope(parseTurnPairFromBody(body)), {
        snapshot,
      })
      assertCapturePrivacy(context)
      return { status: snapshot.status, barrier: snapshot.barrier, admitted: true }
    }),
  )
  observations.push({ kind: 'privacy-admission', label, ...result })
  check(label + ' fresh genuine privacy admission remains healthy', () => {
    assert.equal(result.error, null)
    assert.deepEqual(result.value, { status: 'legacy', barrier: 'open', admitted: true })
  })
}
async function invoke(o, path, body) {
  return capture(() =>
    mode === 'direct-export'
      ? indexTurnPair(o.store, path, body, wallet)
      : o.store.update({ collections: ['turns'] }),
  )
}
async function replace(o, label, path, body, query, original) {
  await fs.writeFile(path, body)
  const operation = await invoke(o, path, body)
  observations.push({ kind: 'operation', label, ...operation })
  // Desired success executes BEFORE optional privacy inspection, even on red.
  check('STRICT ' + label + ' operation succeeds', () => assert.equal(operation.error, null))
  if (mode === 'store-update')
    stats(label, operation.value, { indexed: 0, updated: 1, unchanged: 0, removed: 0 })
  const after = await state(o, label, path, query)
  exact('STRICT ' + label, after, path, body, original)
  if (operation.error) {
    // Read-only truth of partial publication and latch; no later writes or retry.
    const privacy = await capture(() =>
      o.runtime.run('regression:failed-observation', () => observeCapturePrivacy(wallet)),
    )
    observations.push({
      kind: 'failed-generation',
      operation,
      privacy,
      sourceHash: sha(await fs.readFile(path)),
    })
    return false
  }
  await healthy(o, label, body)
  return true
}
async function replacement(o, a, initial) {
  const path = o.turnPath,
    original = initial.rows.documents[0]
  const same = await invoke(o, path, a)
  observations.push({ kind: 'operation', label: 'same-body A', ...same })
  check('same-body A operation succeeds', () => assert.equal(same.error, null))
  if (mode === 'store-update')
    stats('same-body A', same.value, { indexed: 0, updated: 0, unchanged: 1, removed: 0 })
  const noOp = await state(o, 'same-body A', path, 'independent')
  exact('same-body A', noOp, path, a, original)
  check('same-body A does not modify row or content', () =>
    assert.deepEqual(noOp.rows, initial.rows),
  )
  const before = await fs.lstat(path)
  check('archived B exact bytes and timestamp-only transition', () => {
    assert.equal(Buffer.byteLength(archivedB), 307)
    assert.equal(sha(archivedB), archivedHash)
    assert.notEqual(a, archivedB)
    assert.equal(a.replace(/^timestamp:.*$/m, 'timestamp: 2026-10-09T23:58:53.905Z'), archivedB)
  })
  const replaced = await replace(
    o,
    'timestamp-only A to B',
    path,
    archivedB,
    'independent',
    original,
  )
  const after = await fs.lstat(path)
  check('A to B preserves actual source path inode and safe type', () => {
    assert.equal(before.ino, after.ino)
    assert.equal(before.dev, after.dev)
    assert.equal(after.nlink, 1)
    assert.equal(after.isFile(), true)
    assert.equal(after.isSymbolicLink(), false)
  })
  if (!replaced) return
  const distinct = archivedB.replace(
    'PostgreSQL HTTP_ALPHA_CANARY independent canonical text',
    'mangoquartz cobaltlemur revised canonical body',
  )
  if (!(await replace(o, 'distinct body terms', path, distinct, 'cobaltlemur', original))) return
  const oldHits = await o.store.searchLex('independent', { collection: 'turns' })
  check('distinct replacement removes old lexical term', () => assert.deepEqual(oldHits, []))
  const beforeAgain = await state(o, 'distinct before idempotence', path, 'cobaltlemur')
  const again = await invoke(o, path, distinct)
  observations.push({ kind: 'operation', label: 'distinct idempotent', ...again })
  check('distinct body idempotent positive succeeds', () => assert.equal(again.error, null))
  if (mode === 'store-update')
    stats('distinct idempotent', again.value, { indexed: 0, updated: 0, unchanged: 1, removed: 0 })
  const final = await state(o, 'distinct idempotent', path, 'cobaltlemur')
  exact('distinct idempotent', final, path, distinct, original)
  check('distinct no-op changes neither row nor content', () =>
    assert.deepEqual(final.rows, beforeAgain.rows),
  )
  await healthy(o, 'final idempotent', distinct)
}
async function retirement(o, initial) {
  const path = o.turnPath,
    original = initial.rows.documents[0]
  await fs.unlink(path)
  const removed = await o.store.update({ collections: ['turns'] })
  observations.push({
    kind: 'operation',
    label: 'actual missing-source retirement',
    value: removed,
  })
  stats('missing source', removed, { indexed: 0, updated: 0, unchanged: 0, removed: 1 })
  const inactive = await state(o, 'retired', path, 'independent')
  check('actual retirement retains one inactive identity and clears FTS', () => {
    assert.deepEqual(inactive.rows.documents, [{ ...original, active: 0 }])
    assert.deepEqual(inactive.rows.fts, [])
    assert.deepEqual(inactive.lexical.value, [])
  })
  const body = archivedB.replace('independent', 'reactivationneedle')
  await fs.writeFile(path, body)
  const activated = await o.store.update({ collections: ['turns'] })
  observations.push({
    kind: 'operation',
    label: 'same-path changed-body reactivation',
    value: activated,
  })
  stats('inactive reactivation', activated, { indexed: 1, updated: 0, unchanged: 0, removed: 0 })
  const active = await state(o, 'reactivated', path, 'reactivationneedle')
  exact('reactivated', active, path, body, original)
  const unchanged = await o.store.update({ collections: ['turns'] })
  stats('reactivation no-op', unchanged, { indexed: 0, updated: 0, unchanged: 1, removed: 0 })
  const final = await state(o, 'reactivation no-op', path, 'reactivationneedle')
  check('reactivation equal-hash row and content unchanged', () =>
    assert.deepEqual(final.rows, active.rows),
  )
  await healthy(o, 'reactivated', body)
}
function plan(index) {
  const hex = index.toString(16).padStart(32, '0'),
    eventId = 'event_' + hex,
    timestamp = new Date('2026-01-01T00:00:00.000Z')
  const user = 'PostgreSQL capture control',
    assistant = 'PostgreSQL genuine committed neighbor ' + index
  return planConversationCapture(
    wallet,
    {
      id: 'conv_' + hex,
      eventId,
      timestamp,
      tool: 'codex',
      provider: 'hook',
      model: 'model-off',
      projectId: 'explicit:adapter',
      incognito: false,
      tokenEstimate: 30,
      messages: [
        { role: 'user', content: user },
        { role: 'assistant', content: assistant },
      ],
    },
    [
      {
        id: 'turn_' + hex,
        eventId,
        timestamp: timestamp.toISOString(),
        tool: 'codex',
        sessionId: 'neighbor',
        turnIndex: 0,
        contextFingerprint: 'synthetic',
        projectId: 'explicit:adapter',
        userContent: user,
        assistantContent: assistant,
      },
    ],
    { requestDigest: sha(String(index)), policyRevision: 'capture-hygiene-v1' },
  )
}
async function commit(o, p) {
  return o.runtime.run('regression:real-capture', async () => {
    const authorization = { authorize: async () => assertWalletRuntimeActivity(wallet) }
    const prepared = await prepareCapturePlan(wallet, p, authorization)
    if (!prepared.ok) throw prepared.error
    const result = await commitCapturePlan(wallet, prepared.value.plan, authorization)
    if (!result.ok) throw result.error
    return result.value
  })
}
async function eligibilityControl(o, a, initial) {
  const valid = plan(2)
  await commit(o, valid)
  const turn = valid.outputs.find((x) => x.kind === 'turn'),
    path = join(wallet, turn.path)
  const stripped = turn.content.replace(/^captureLedger: 1\n/m, '')
  // A real saved plan/marker witnesses the ID/path; no forged permit or restamp.
  const denied = await capture(() => indexTurnPair(o.store, path, stripped, wallet))
  observations.push({ kind: 'genuine-associated-denial', ...denied })
  check('associated but unstamped direct input denied', () =>
    assert.equal(denied.error?.message, 'capture_not_committed'),
  )
  const unchangedSource = await fs.readFile(path, 'utf8')
  check('denial leaves canonical source untouched', () =>
    assert.equal(unchangedSource, turn.content),
  )
  await fs.writeFile(o.turnPath, archivedB)
  await fs.writeFile(
    join(wallet, 'sources/capture-plans', 'event_' + 'f'.repeat(32) + '.json'),
    '{}',
  )
  const classification = await new CaptureEligibilityReader(wallet).inspect(
    archivedB,
    'turn',
    relative(wallet, o.turnPath),
  )
  check('actual corrupt inventory makes legacy changed body UNKNOWN', () =>
    assert.equal(classification.status, 'unknown'),
  )
  const update = await capture(() => o.store.update({ collections: ['turns'] }))
  observations.push({ kind: 'unknown-reconciliation', ...update })
  check('UNKNOWN update reports precise incomplete partial statistics', () => {
    assert.equal(update.error?.code, 'TURN_RECONCILIATION_INCOMPLETE')
    assert.deepEqual(update.error?.stats, {
      indexed: 1,
      updated: 0,
      unchanged: 0,
      removed: 0,
      failed: 1,
    })
  })
  const s = await state(o, 'UNKNOWN retained with committed positive', o.turnPath, 'PostgreSQL')
  check('UNKNOWN retains original canonical row identity and hash', () =>
    assert.deepEqual(
      s.rows.documents.find((x) => x.path === canonical(o.turnPath)),
      initial.rows.documents[0],
    ),
  )
  check('UNKNOWN new bytes not inserted', () =>
    assert.equal(
      s.rows.content.some((x) => x.hash === archivedHash),
      false,
    ),
  )
  check('UNKNOWN retained FTS remains A, not authority for recall', () =>
    assert.equal(s.rows.fts.find((x) => x.filepath === 'turns/' + canonical(o.turnPath)).body, a),
  )
  check('public lexical returns only exact committed neighbor, excludes retained UNKNOWN', () => {
    assert.equal(s.lexical.error, null)
    assert.deepEqual(
      s.lexical.value.map(({ filepath, hash, body, source, collectionName }) => ({
        filepath,
        hash,
        body,
        source,
        collectionName,
      })),
      [
        {
          filepath: virtual(path),
          hash: turn.sha256,
          body: turn.content,
          source: 'fts',
          collectionName: 'turns',
        },
      ],
    )
  })
  const direct = await capture(() => indexTurnPair(o.store, o.turnPath, archivedB, wallet))
  check('UNKNOWN direct changed body denied before native effects', () =>
    assert.equal(direct.error?.message, 'capture_not_committed'),
  )
  const sources = await Promise.all([fs.readFile(o.turnPath, 'utf8'), fs.readFile(path, 'utf8')])
  check('synthetic sources remain exact after denial', () =>
    assert.deepEqual(sources, [archivedB, turn.content]),
  )
  await healthy(o, 'UNKNOWN is not an effect-failure latch', a)
}
async function privacy(o, a, initial) {
  await fs.writeFile(o.turnPath, archivedB)
  await fs.writeFile(join(wallet, 'config.yaml'), 'incognito: true\n')
  const denied = await capture(() => indexTurnPair(o.store, o.turnPath, archivedB, wallet))
  observations.push({ kind: 'actual-incognito-denial', ...denied })
  check('real loaded incognito denies changed-body direct index', () => assert.ok(denied.error))
  const s = await state(o, 'privacy denied', o.turnPath, 'independent')
  check('privacy denial has no public database effect', () =>
    assert.deepEqual(s.rows, initial.rows),
  )
  const source = await fs.readFile(o.turnPath, 'utf8')
  check('privacy denial leaves source B exact', () => {
    assert.notEqual(a, archivedB)
    assert.equal(source, archivedB)
  })
}
let failure = null
try {
  assert.ok(
    ['store-update', 'direct-export', 'retirement', 'eligibility', 'privacy'].includes(mode),
  )
  const o = own(
    await adapterWallet(wallet, 'codex', 'PostgreSQL HTTP_ALPHA_CANARY independent canonical text'),
  )
  const a = await fs.readFile(o.turnPath, 'utf8')
  const eligibility = await new CaptureEligibilityReader(wallet).inspect(
    a,
    'turn',
    relative(wallet, o.turnPath),
  )
  check('initial actual helper source is legacy eligible', () =>
    assert.equal(eligibility.status, 'legacy'),
  )
  const initial = await state(o, 'initial A', o.turnPath, 'independent')
  exact('initial A', initial, o.turnPath, a)
  await healthy(o, 'initial A', a)
  if (mode === 'retirement') await retirement(o, initial)
  else if (mode === 'eligibility') await eligibilityControl(o, a, initial)
  else if (mode === 'privacy') await privacy(o, a, initial)
  else await replacement(o, a, initial)
} catch (e) {
  failure = e
}
await finish(failure, { mode })
