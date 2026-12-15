import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import {
  type CapturePlan,
  type CaptureReceipt,
  commitCapturePlan,
  createCapturePlan,
  prepareCapturePlan,
} from '../../../src/capture/commit.js'
import {
  admitCapturePrivacy,
  type CapturePrivacyContext,
  captureScope,
  observeCapturePrivacy,
} from '../../../src/capture/privacy.js'
import { recordContentDigest, recordTurn } from '../../../src/capture/record.js'
import { formatTurnPair, type TurnPair } from '../../../src/capture/turns.js'
import { getDefaults } from '../../../src/config/defaults.js'
import {
  type CommittedCaptureDiscovery,
  createCommittedCaptureDiscovery,
} from '../../../src/extraction/trigger.js'
import { handelize, indexTurnPair } from '../../../src/retrieval/indexer.js'
import { createWalletStore } from '../../../src/retrieval/store.js'
import {
  assertProcessingPrivacy,
  isProcessingHeld,
  ProcessingHeldError,
  processingSourceAllowed,
  withProcessingActivity,
} from '../../../src/store/automatic-privacy.js'
import {
  admitOwnerPrivacy,
  assertOwnerPrivacyTicket,
  commitOwnerPrivacy,
  OwnerPrivacyError,
  previewOwnerPrivacy,
  readOwnerPrivacy,
} from '../../../src/store/owner-privacy.js'
import { bindOwnerPrivacyMirror } from '../../../src/store/owner-privacy-mirror.js'
import type {
  PrivacyAdmissionRequest,
  PrivacyChange,
} from '../../../src/store/owner-privacy-types.js'
import { openWalletRuntime, type WalletRuntime } from '../../../src/store/wallet-runtime.js'

interface IO {
  path: string
  method: string
  stack: string
  fd: number
}
interface SQL {
  db: string
  sql: string
  changes: number
  rowid: string
  stack: string
}
interface NativeEvent {
  n: number
  kind: string
  [key: string]: unknown
}
interface Observer {
  root: string
  hooks: {
    afterIO?: (entry: IO) => Promise<void>
    afterSQL?: (entry: SQL) => void
    afterLookup?: (entry: { db: string; found: boolean; stack: string }) => void
  }
  events: NativeEvent[]
  event: (kind: string, extra?: Record<string, unknown>) => void
  recordModule: (path: string, kind: string) => void
  finish: (extra: Record<string, unknown>) => Promise<{
    handles: { fd: number; closeEvent: boolean }[]
    directories: { closed: boolean }[]
    publicDB: { open: boolean }[]
    timers: { type: string; destroyed: boolean; ref: boolean }[]
  }>
}
const observer = createRequire(import.meta.url)(
  '../../helpers/enrolled-discovery-index-observer.cjs',
) as Observer
const { root, hooks, event } = observer
const mode = process.argv[2]
const sha = (x: string) => createHash('sha256').update(x).digest('hex')
const checks: string[] = []
const check = (name: string, fn: () => void) => {
  fn()
  checks.push(name)
  event('check', { name })
}
const owners: Array<{
  wallet: string
  owner: WalletRuntime
  store: QMDStore
  identities: unknown[]
}> = []
const controllers: CommittedCaptureDiscovery[] = []
const releases: Array<() => void> = []
const observations: Record<string, unknown> = {}
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  releases.push(resolve)
  return { promise, resolve }
}
async function atBarrier(barrier: Promise<void>, task: Promise<unknown>) {
  await Promise.race([
    barrier,
    task.then(
      () => {
        throw Error('native boundary not reached')
      },
      (e) => {
        throw e
      },
    ),
  ])
}
const errorData = (e: unknown) =>
  e instanceof Error
    ? { name: e.name, message: e.message, code: Reflect.get(e, 'code'), stack: e.stack }
    : { thrown: String(e) }
for (const path of [
  'capture/commit.ts',
  'capture/privacy.ts',
  'capture/turns.ts',
  'capture/record.ts',
  'extraction/trigger.ts',
  'retrieval/indexer.ts',
  'retrieval/store.ts',
  'store/owner-privacy.ts',
  'store/automatic-privacy.ts',
  'store/wallet-runtime.ts',
  'store/owner-privacy-mirror.ts',
])
  observer.recordModule(
    new URL('../../../src/' + path, import.meta.url).pathname,
    'explicit actual ESM import',
  )

async function fixture(label: string, paused = false) {
  const wallet = join(root, label)
  await fs.mkdir(wallet)
  await fs.writeFile(join(wallet, 'config.yaml'), 'incognito: ' + paused + '\n')
  const owner = await openWalletRuntime(wallet)
  const config = getDefaults()
  config.walletDir = wallet
  config.retrieval.modelsResident = false
  config.extraction.model = ''
  config.extraction.apiKey = ''
  config.extraction.baseUrl = 'http://127.0.0.1:1'
  await owner.run('proof:mirror', () => bindOwnerPrivacyMirror(config, owner))
  const opened = await createWalletStore(wallet, { runtime: owner, modelsResident: false })
  assert(opened.ok, opened.ok ? '' : opened.error.message)
  const store = opened.value,
    internal = store.internal
  owners.push({
    wallet,
    owner,
    store,
    identities: [
      owner.run,
      owner.close,
      owner.assertOwned,
      store.update,
      internal,
      internal.insertContent,
      internal.insertDocument,
      internal.updateDocument,
      internal.findActiveDocument,
    ],
  })
  check('native owner/store with models absent ' + label, () => {
    const llm = internal.llm as unknown as Record<string, unknown>
    for (const k of ['llama', 'embedModel', 'generateModel', 'rerankModel'])
      assert.equal(llm[k], null)
  })
  return { wallet, owner, store, config }
}
type Fixture = Awaited<ReturnType<typeof fixture>>
async function change(f: Fixture, change: PrivacyChange) {
  return f.owner.run('proof:policy', async () => {
    const s = await readOwnerPrivacy(f.owner)
    assert(s.revision)
    const p = await previewOwnerPrivacy(f.owner, { expectedRevision: s.revision, change })
    const result = await commitOwnerPrivacy(f.owner, {
      operationId: p.operationId,
      previewDigest: p.previewDigest,
      expectedRevision: p.expectedRevision,
      confirmation: 'apply',
    })
    assert.equal(result.state, 'complete')
    return result
  })
}
async function revision(f: Fixture) {
  return f.owner.run('proof:revision', async () => {
    const r = (await readOwnerPrivacy(f.owner)).revision
    assert(r)
    return r
  })
}
async function enroll(f: Fixture) {
  await change(f, { kind: 'set-paused', enabled: true })
  await change(f, { kind: 'set-paused', enabled: false })
}
interface PlanOptions {
  revision?: string | null
  count?: number
  index?: boolean
  project?: string
  session?: string
}
async function make(f: Fixture, seed: string, opts: PlanOptions = {}): Promise<CapturePlan> {
  const eventId = 'event_' + sha(seed),
    projectId = opts.project ?? 'explicit:allowed',
    sourceSessionId = opts.session ?? 'native-allowed',
    tool = 'proof',
    timestamp = '2026-10-10T09:00:00.000Z'
  const outputs = Array.from({ length: opts.count ?? 1 }, (_, i) => {
    const id = 'turn_' + sha(seed + ':' + i)
    const pair: TurnPair = {
      id,
      eventId,
      captureLedger: 1,
      projectId,
      sourceSessionId,
      tool,
      timestamp,
      sessionId: 'internal-session-not-native',
      turnIndex: i,
      contextFingerprint: 'default',
      userContent: 'PostgreSQL transaction invariants ' + seed + ' ' + i,
      assistantContent: 'NATIVE_INDEX_CANARY_' + seed + '_' + i,
    }
    return {
      kind: 'turn' as const,
      id,
      path: 'turns/events/' + id + '.md',
      content: formatTurnPair(pair),
    }
  })
  return createCapturePlan({
    eventId,
    requestDigest: sha('request:' + seed),
    projectId,
    sourceSessionId,
    tool,
    timestamp,
    policyRevision: opts.revision === undefined ? await revision(f) : opts.revision,
    intent: { index: opts.index ?? true, extract: false },
    outputs,
  })
}
const authorize = async () => {}
async function commit(f: Fixture, plan: CapturePlan): Promise<CaptureReceipt> {
  return f.owner.run('proof:public-capture', async () => {
    const prepared = await prepareCapturePlan(f.wallet, plan, { authorize })
    assert(prepared.ok, prepared.ok ? '' : prepared.error.message)
    const result = await commitCapturePlan(f.wallet, plan, { authorize })
    assert(result.ok, result.ok ? '' : result.error.message)
    return result.value
  })
}
async function capture(f: Fixture, seed: string, opts: PlanOptions = {}) {
  return commit(f, await make(f, seed, opts))
}
function hint(plan: CapturePlan): CaptureReceipt {
  return {
    eventId: plan.eventId,
    planHash: sha(JSON.stringify(plan) + '\n'),
    plan,
    durable: true,
    duplicate: false,
  }
}
async function preseed(
  f: Fixture,
  plan: CapturePlan,
  state: 'committed' | 'pending' | 'corrupt' = 'committed',
) {
  // Explicit adversarial ledger seed, NOT an authorized public capture/restamp.
  event('synthetic-adversarial-preseed', {
    eventId: plan.eventId,
    revision: plan.policyRevision,
    project: plan.projectId,
    nativeSession: plan.sourceSessionId,
    state,
  })
  for (const d of ['sources/capture-plans', 'sources/captures', 'turns/events'])
    await fs.mkdir(join(f.wallet, d), { recursive: true })
  const bytes = JSON.stringify(plan) + '\n'
  await fs.writeFile(join(f.wallet, 'sources/capture-plans', plan.eventId + '.json'), bytes)
  for (const o of plan.outputs) await fs.writeFile(join(f.wallet, o.path), o.content)
  if (state !== 'pending')
    await fs.writeFile(
      join(f.wallet, 'sources/captures', plan.eventId + '.json'),
      JSON.stringify({
        schemaVersion: 1,
        eventId: plan.eventId,
        planHash: state === 'corrupt' ? '0'.repeat(64) : sha(bytes),
        outputs: plan.outputs.map(({ kind, id, path, sha256, bytes }) => ({
          kind,
          id,
          path,
          sha256,
          bytes,
        })),
      }) + '\n',
    )
  return hint(plan)
}
async function evidence(f: Fixture, receipts: CaptureReceipt[]) {
  const result: Record<string, string> = {}
  for (const r of receipts)
    for (const name of [
      'sources/capture-plans/' + r.eventId + '.json',
      'sources/captures/' + r.eventId + '.json',
      ...r.plan.outputs.map((o) => o.path),
    ]) {
      try {
        result[name] = sha(await fs.readFile(join(f.wallet, name), 'utf8'))
      } catch (e) {
        assert.equal((e as NodeJS.ErrnoException).code, 'ENOENT')
        result[name] = 'ABSENT'
      }
    }
  return result
}
const sql = (f: Fixture) =>
  observer.events.filter(
    (e) => e.kind === 'native-index-sql' && e.db === join(f.wallet, 'wallet.sqlite'),
  )
function dbState(f: Fixture) {
  const db = f.store.internal.db
  return {
    docs: db
      .prepare(
        'SELECT id,collection,path,hash,active,created_at,modified_at FROM documents ORDER BY id',
      )
      .all(),
    content: db.prepare('SELECT hash,doc FROM content ORDER BY hash').all(),
    fts: db.prepare('SELECT rowid,filepath,body FROM documents_fts ORDER BY rowid').all(),
  }
}
function verifyRows(f: Fixture, receipts: CaptureReceipt[]) {
  const state = dbState(f)
  const outputs = receipts.flatMap((r) => r.plan.outputs)
  assert.equal(state.docs.length, outputs.length)
  for (const o of outputs) {
    const row = f.store.internal.db
      .prepare('SELECT id,hash,active FROM documents WHERE collection=? AND path=?')
      .get('turns', handelize(o.path.slice('turns/'.length))) as {
      id: number
      hash: string
      active: number
    }
    assert(row)
    assert.equal(row.hash, o.sha256)
    assert.equal(row.active, 1)
    const body = f.store.internal.db
      .prepare('SELECT doc FROM content WHERE hash=?')
      .get(o.sha256) as { doc: string }
    assert.equal(body.doc, o.content)
    const fts = f.store.internal.db
      .prepare('SELECT body FROM documents_fts WHERE rowid=?')
      .get(row.id) as { body: string }
    assert.equal(fts.body, o.content)
  }
  return state
}
async function direct(f: Fixture, r: CaptureReceipt) {
  return withProcessingActivity(
    f.wallet,
    async () => {
      assert(await processingSourceAllowed(f.wallet, r))
      assertProcessingPrivacy()
      for (const o of r.plan.outputs)
        await indexTurnPair(f.store, join(f.wallet, o.path), o.content, f.wallet, {
          processing: true,
        })
    },
    f.owner,
  )
}
function discovery(f: Fixture) {
  const d = createCommittedCaptureDiscovery(f.wallet, f.store, f.config, {
    runJob: (work) => f.owner.run('proof:discovery', work),
    indexCapture: async (r) => {
      event('actual-discovery-callback', { eventId: r.eventId })
      for (const o of r.plan.outputs)
        if (o.kind === 'turn')
          await indexTurnPair(f.store, join(f.wallet, o.path), o.content, f.wallet, {
            processing: true,
          })
    },
  })
  controllers.push(d)
  return d
}
async function positive() {
  const f = await fixture('positive')
  await enroll(f)
  const r = await capture(f, 'multi-index-only', { count: 2 })
  const before = await evidence(f, [r])
  const d = discovery(f)
  d.notify(r)
  await d.settled()
  const first = verifyRows(f, [r])
  const mutations = sql(f).length
  check('P2 every turn current revision index-only without archive', () => {
    assert.equal(first.docs.length, 2)
    assert.equal(r.plan.intent.extract, false)
    assert.equal(mutations, 4)
  })
  d.notify(r)
  d.notify(r)
  d.resume()
  await d.settled()
  await direct(f, r)
  check('P2 duplicate hints scan and direct noop have zero SQL and stable row/body/FTS', () => {
    assert.deepEqual(dbState(f), first)
    assert.equal(sql(f).length, mutations)
  })
  assert.deepEqual(await evidence(f, [r]), before)
  const files = await fs.readdir(f.wallet)
  const archives = await fs.readdir(join(f.wallet, 'conversations'))
  check('P2 no archive/extraction checkpoint', () => {
    assert(!files.includes('.extraction-state.json'))
    assert.deepEqual(archives, [])
    assert(r.plan.outputs.every((o) => o.kind === 'turn'))
  })
  observations.state = first
  const race = await capture(f, 'postlock-noop'),
    entered = gate(),
    release = gate(),
    secondLookup = gate()
  let held = false
  hooks.afterIO = async (e) => {
    if (
      !held &&
      e.method === 'close' &&
      e.path === join(f.wallet, '.wallet-runtime.lock') &&
      e.stack.includes('assertOwnerPrivacyEffect')
    ) {
      held = true
      event('postlock-noop-first-permit-held', { ...e })
      entered.resolve()
      await release.promise
    }
  }
  const firstTask = direct(f, race)
  await atBarrier(entered.promise, firstTask)
  hooks.afterLookup = (e) => {
    if (e.db === join(f.wallet, 'wallet.sqlite') && !e.found) secondLookup.resolve()
  }
  const secondTask = direct(f, race)
  await atBarrier(secondLookup.promise, secondTask)
  delete hooks.afterLookup
  release.resolve()
  await Promise.all([firstTask, secondTask])
  delete hooks.afterIO
  verifyRows(f, [r, race])
  check('P2 postlock equal-hash noop admitted without a second mutation', () => {
    assert(held)
    assert.equal(sql(f).length, mutations + 2)
    const lookups = observer.events.filter(
      (e) => e.kind === 'native-index-lookup' && e.db === join(f.wallet, 'wallet.sqlite'),
    )
    assert(lookups.some((e) => e.found === true && String(e.stack).includes('capture/privacy.ts')))
  })
}
async function selection() {
  const f = await fixture('selection')
  const staticOld = await capture(f, 'static-old', { revision: 'static-policy' })
  await enroll(f)
  const old = await capture(f, 'old-prv')
  await enroll(f)
  const pendingPlan = await make(f, 'pending')
  await f.owner.run('proof:prepare-only', async () => {
    const p = await prepareCapturePlan(f.wallet, pendingPlan, { authorize })
    assert(p.ok)
  })
  const pending = hint(pendingPlan),
    corrupt = await preseed(f, await make(f, 'corrupt'), 'corrupt')
  const noIndex = await capture(f, 'index-false', { index: false }),
    allowed = await capture(f, 'valid-sibling')
  const forged = hint(await make(f, 'forged-only'))
  const all = [staticOld, old, pending, corrupt, noIndex, allowed, forged],
    before = await evidence(f, all)
  const d = discovery(f)
  for (const r of all) d.notify(r)
  d.resume()
  await d.settled()
  verifyRows(f, [allowed])
  assert.deepEqual(await evidence(f, all), before)
  check('N1 static old-prv pending corrupt forged and index:false held with valid sibling', () => {
    assert.equal(sql(f).length, 2)
    assert.notEqual(old.plan.policyRevision, allowed.plan.policyRevision)
  })
  observations.before = before
  observations.state = dbState(f)
}
async function exclusions() {
  const f = await fixture('exclusions')
  await enroll(f)
  await change(f, { kind: 'exclude-project', projectId: 'explicit:denied' })
  await change(f, {
    kind: 'exclude-session',
    projectId: 'explicit:allowed',
    tool: 'proof',
    sessionId: 'native-denied',
  })
  const denied: CaptureReceipt[] = []
  for (const [seed, opts] of [
    ['project', { project: 'explicit:denied' }],
    ['native-session', { session: 'native-denied' }],
    ['unknown', { project: 'global' }],
    ['fingerprint', { project: 'fp:0123456789ab' }],
  ] as const)
    denied.push(await preseed(f, await make(f, seed, opts)))
  const allowed = await capture(f, 'allowed-exact-session'),
    before = await evidence(f, [...denied, allowed]),
    current = await revision(f)
  check(
    'N2 denied seeds have CURRENT revision and native tuple distinct from internal session',
    () => {
      for (const r of denied) assert.equal(r.plan.policyRevision, current)
      assert(denied[1].plan.outputs[0].content.includes('internal-session-not-native'))
    },
  )
  const d = discovery(f)
  for (const r of [...denied, allowed]) d.notify(r)
  await d.settled()
  verifyRows(f, [allowed])
  assert.deepEqual(await evidence(f, [...denied, allowed]), before)
  check('N2 current exclusion/unknown/fingerprint denial and allowed control', () =>
    assert.equal(sql(f).length, 2),
  )
  const g = await fixture('global-no-exclusions')
  await enroll(g)
  const global = await capture(g, 'global-positive', { project: 'global' })
  await direct(g, global)
  verifyRows(g, [global])
  check('N2 global source without exclusions allowed', () => assert.equal(sql(g).length, 2))
}
async function pauseABA() {
  const f = await fixture(mode)
  await enroll(f)
  const r = await capture(f, mode)
  const before = await evidence(f, [r]),
    entered = gate(),
    release = gate()
  let hit = false
  hooks.afterIO = async (e) => {
    if (
      !hit &&
      (mode === 'lock-pause'
        ? e.method === 'sync' && e.path === join(f.wallet, '.wallet-write.lock')
        : e.method === 'read' && e.path === join(f.wallet, r.plan.outputs[0].path))
    ) {
      hit = true
      event('pause-await-cut', { ...e })
      entered.resolve()
      await release.promise
    }
  }
  const task = direct(f, r)
  const settled = task.then(
    () => ({ ok: true as const }),
    (error) => ({ ok: false as const, error }),
  )
  await atBarrier(entered.promise, task)
  await change(f, { kind: 'set-paused', enabled: true })
  if (mode === 'aba') await change(f, { kind: 'set-paused', enabled: false })
  release.resolve()
  const result = await settled
  delete hooks.afterIO
  check('N3 native preparation pause/ABA holds before target SQL', () => {
    assert(hit)
    assert(!result.ok)
    assert(isProcessingHeld(result.error))
    assert.equal(sql(f).length, 0)
    assert.equal(dbState(f).docs.length, 0)
  })
  assert.deepEqual(await evidence(f, [r]), before)
  if (mode !== 'aba') await change(f, { kind: 'set-paused', enabled: false })
  const fresh = await capture(f, mode + '-fresh')
  await direct(f, fresh)
  verifyRows(f, [fresh])
  check('N3 genuinely fresh revision control', () =>
    assert.notEqual(fresh.plan.policyRevision, r.plan.policyRevision),
  )
  observations.denial = result.ok ? null : errorData(result.error)
}
const binding: PrivacyAdmissionRequest = {
  purpose: 'processing',
  scope: {
    projectId: 'explicit:allowed',
    projectSource: 'explicit',
    tool: 'proof',
    nativeSessionId: 'native-allowed',
  },
}
async function drain() {
  const f = await fixture(mode)
  await enroll(f)
  const r = await capture(f, mode, { count: 2 }),
    before = await evidence(f, [r])
  const entered = gate(),
    release = gate()
  let hit = false,
    firstFulfilled = false,
    closeSettled = false
  const restrictive = { processing: true } as NonNullable<Parameters<typeof indexTurnPair>[4]>
  let supplied!: CapturePrivacyContext
  hooks.afterIO = async (e) => {
    if (
      !hit &&
      e.path === join(f.wallet, '.wallet-runtime.lock') &&
      e.method === 'close' &&
      e.stack.includes('assertOwnerPrivacyEffect') &&
      (mode === 'last-await-drain' ? sql(f).length === 0 : sql(f).length === 2)
    ) {
      hit = true
      if (mode === 'last-await-drain') {
        Reflect.set(restrictive, 'processing', false)
        Reflect.set(restrictive, 'privacy', supplied)
        event('caller-options-mutated-after-admission')
      }
      event('last-ownership-await-cut', { ...e, sqlCount: sql(f).length })
      entered.resolve()
      await release.promise
    }
  }
  const task = withProcessingActivity(
    f.wallet,
    async () => {
      const old = await admitOwnerPrivacy(f.owner, binding)
      const o = r.plan.outputs[0]
      supplied = await admitCapturePrivacy(f.wallet, captureScope(r.plan))
      if (mode === 'last-await-drain')
        await assert.rejects(
          indexTurnPair(f.store, join(f.wallet, o.path), o.content, f.wallet, restrictive),
          ProcessingHeldError,
        )
      else {
        await indexTurnPair(f.store, join(f.wallet, o.path), o.content, f.wallet, {
          processing: true,
        })
        firstFulfilled = true
        event('first-index-fulfilled')
        const next = r.plan.outputs[1]
        await assert.rejects(
          indexTurnPair(f.store, join(f.wallet, next.path), next.content, f.wallet, {
            processing: true,
          }),
          ProcessingHeldError,
        )
      }
      assertOwnerPrivacyTicket(f.owner, old, binding)
      const state = await readOwnerPrivacy(f.owner)
      assert.equal(state.barrier, 'open')
      assert.equal(state.effective.processing, 'allowed')
      await admitOwnerPrivacy(f.owner, binding)
      assert.throws(() => assertProcessingPrivacy(), ProcessingHeldError)
      check(
        'generic entered ticket/inspection/fresh admission healthy during real managed drain',
        () => {
          assert.equal(f.owner.status().phase, 'draining')
          assert.equal(closeSettled, false)
        },
      )
      const actual = dbState(f)
      observations.stateBeforeClose = actual
      check('native rows and FTS before actual resource close', () => {
        if (mode === 'last-await-drain') {
          assert.equal(actual.docs.length, 0)
          assert.equal(actual.content.length, 0)
          assert.equal(actual.fts.length, 0)
        } else {
          verifyRows(f, [{ ...r, plan: { ...r.plan, outputs: [r.plan.outputs[0]] } }])
          assert.equal(actual.content.length, 1)
        }
      })
    },
    f.owner,
  )
  const settled = task.then(
    () => ({ ok: true as const }),
    (error) => ({ ok: false as const, error }),
  )
  await atBarrier(entered.promise, task)
  const close = f.owner.close().then(() => {
    closeSettled = true
  })
  assert.equal(f.owner.status().phase, 'draining')
  assert.equal(closeSettled, false)
  event('real-owner-drain-started')
  release.resolve()
  const result = await settled
  delete hooks.afterIO
  // Actual public rows are observed before owner resources close, inside the live task.
  await close
  assert(result.ok, result.ok ? '' : JSON.stringify(errorData(result.error)))
  check(
    mode === 'last-await-drain'
      ? 'N4 last preSQL await zero native SQL/no false latch'
      : 'P3/N5 entered first fulfills across drain; next turn no effect',
    () => {
      assert(hit)
      assert.equal(sql(f).length, mode === 'last-await-drain' ? 0 : 2)
      assert.equal(firstFulfilled, mode === 'entered-drain')
      assert.equal(f.owner.status().phase, 'closed')
      assert.equal(Reflect.get(f.store.internal.db, 'open'), false)
    },
  )
  assert.deepEqual(await evidence(f, [r]), before)
  observations.firstFulfilled = firstFulfilled
}
async function nativeFault() {
  const f = await fixture('native-fault')
  await enroll(f)
  const r = await capture(f, 'fault')
  let hit = false
  await withProcessingActivity(
    f.wallet,
    async () => {
      const old = await admitOwnerPrivacy(f.owner, binding)
      hooks.afterSQL = (e) => {
        if (!hit && e.db === join(f.wallet, 'wallet.sqlite') && /INTO content\b/i.test(e.sql)) {
          hit = true
          event('injected-after-real-content-effect', { ...e })
          throw Error('NATIVE_EFFECT_THEN_FAULT')
        }
      }
      const o = r.plan.outputs[0]
      await assert.rejects(
        indexTurnPair(f.store, join(f.wallet, o.path), o.content, f.wallet, { processing: true }),
        (e) => e instanceof OwnerPrivacyError && e.code === 'publication_unconfirmed',
      )
      delete hooks.afterSQL
      const state = dbState(f)
      observations.partial = state
      check('N6 real native effect preserved as partial content/no document/FTS', () => {
        assert(hit)
        assert.equal(sql(f).length, 1)
        assert.equal(state.content.length, 1)
        assert.equal(state.docs.length, 0)
        assert.equal(state.fts.length, 0)
      })
      assert.throws(() => assertOwnerPrivacyTicket(f.owner, old, binding), OwnerPrivacyError)
      assert.equal((await readOwnerPrivacy(f.owner)).barrier, 'blocked')
      await assert.rejects(admitOwnerPrivacy(f.owner, binding), OwnerPrivacyError)
      check('N6 sticky old/fresh denial after readable inspection', () =>
        assert.equal(sql(f).length, 1),
      )
    },
    f.owner,
  )
  const healthy = await fixture('native-healthy')
  await enroll(healthy)
  const control = await capture(healthy, 'fault-control')
  await direct(healthy, control)
  verifyRows(healthy, [control])
  check('N6 same native path healthy control', () => assert.equal(sql(healthy).length, 2))
}
async function entryControls() {
  const f = await fixture('entry')
  await enroll(f)
  const r = await capture(f, 'entry'),
    o = r.plan.outputs[0]
  const call = () =>
    indexTurnPair(f.store, join(f.wallet, o.path), o.content, f.wallet, { processing: true })
  await assert.rejects(call(), ProcessingHeldError)
  await f.owner.run('proof:no-private-frame', () => assert.rejects(call(), ProcessingHeldError))
  let late!: Promise<void>
  const release = gate()
  await withProcessingActivity(
    f.wallet,
    async () => {
      late = release.promise.then(call)
      late.catch(() => {})
    },
    f.owner,
  )
  release.resolve()
  await assert.rejects(late, ProcessingHeldError)
  const other = await fixture('wrong-owner')
  await enroll(other)
  await withProcessingActivity(other.wallet, () => assert.rejects(call()), other.owner)
  let privacy!: CapturePrivacyContext
  await f.owner.run('proof:capture-context', async () => {
    privacy = await admitCapturePrivacy(f.wallet, captureScope(r.plan))
  })
  await withProcessingActivity(
    f.wallet,
    async () => {
      // Runtime adversarial combined options intentionally test the discriminated API.
      const combined = { processing: true, privacy } as unknown as Parameters<
        typeof indexTurnPair
      >[4]
      await assert.rejects(
        indexTurnPair(f.store, join(f.wallet, o.path), o.content, f.wallet, combined),
        ProcessingHeldError,
      )
    },
    f.owner,
  )
  check('P4 no/expired/wrong-owner frame and combined privacy deny without SQL', () =>
    assert.equal(sql(f).length, 0),
  )
  await indexTurnPair(f.store, join(f.wallet, o.path), o.content, f.wallet)
  const first = verifyRows(f, [r])
  await indexTurnPair(f.store, join(f.wallet, o.path), o.content, f.wallet)
  check('P4 unflagged direct create/noop needs no processing frame', () => {
    assert.equal(sql(f).length, 2)
    assert.deepEqual(dbState(f), first)
  })
  await change(f, { kind: 'set-paused', enabled: true })
  const content = 'Explicit private user record preserves PostgreSQL invariants.',
    eventId = 'event_' + sha('paused-record'),
    current = await revision(f)
  const acknowledgment = {
    kind: 'record-while-paused' as const,
    eventId,
    normalizedContentDigest: recordContentDigest(content),
    privacyRevision: current,
  }
  const bad = await recordTurn(f.wallet, content, {
    store: f.store,
    eventId,
    privacyAcknowledgment: { ...acknowledgment, normalizedContentDigest: sha('wrong') },
  })
  assert.equal(bad.ok, false)
  const record = await recordTurn(f.wallet, content, {
    store: f.store,
    eventId,
    privacyAcknowledgment: acknowledgment,
  })
  assert(record.ok, record.ok ? '' : record.error.message)
  assert.equal(record.value.indexed, true)
  check('P4 paused explicit record exact acknowledgment retains lexical permission', () => {
    assert.equal(record.value.followUp.index, 'complete')
    assert.equal(record.value.followUp.extraction, 'not-required')
  })
  await f.owner.run('proof:record-context-denial', async () => {
    const snapshot = await observeCapturePrivacy(f.wallet)
    const recordPrivacy = await admitCapturePrivacy(
      f.wallet,
      captureScope({ projectId: 'global', tool: 'user-recorded' }),
      {
        snapshot,
        purpose: 'record',
        record: { eventId, normalizedContentDigest: recordContentDigest(content) },
        recordInput: content,
        acknowledgment,
      },
    )
    const count = sql(f).length
    const combined = { processing: true, privacy: recordPrivacy } as unknown as Parameters<
      typeof indexTurnPair
    >[4]
    await assert.rejects(
      indexTurnPair(f.store, join(f.wallet, o.path), o.content, f.wallet, combined),
      ProcessingHeldError,
    )
    check('P4 processing restriction cannot borrow actual paused-record capability', () =>
      assert.equal(sql(f).length, count),
    )
  })
}
let failure: unknown
try {
  if (mode === 'positive') await positive()
  else if (mode === 'selection') await selection()
  else if (mode === 'exclusions') await exclusions()
  else if (mode === 'pause' || mode === 'aba' || mode === 'lock-pause') await pauseABA()
  else if (mode === 'last-await-drain' || mode === 'entered-drain') await drain()
  else if (mode === 'native-fault') await nativeFault()
  else if (mode === 'entry-controls') await entryControls()
  else throw Error('unknown finite mode ' + mode)
} catch (e) {
  failure = e
  event('strict-failure', errorData(e))
  console.error(e)
} finally {
  delete hooks.afterIO
  delete hooks.afterSQL
  delete hooks.afterLookup
  for (const release of releases) release()
  for (const d of controllers) {
    d.stopScheduling()
    await d.settled()
  }
  for (const { owner, store, identities } of owners) {
    await owner.close()
    assert.deepEqual(
      [
        owner.run,
        owner.close,
        owner.assertOwned,
        store.update,
        store.internal,
        store.internal.insertContent,
        store.internal.insertDocument,
        store.internal.updateDocument,
        store.internal.findActiveDocument,
      ],
      identities,
    )
    assert.equal(owner.status().phase, 'closed')
    assert.equal(Reflect.get(store.internal.db, 'open'), false)
  }
}
await new Promise<void>((r) => setImmediate(r))
await new Promise<void>((r) => setImmediate(r))
const packet = await observer.finish({
  mode,
  error: failure ? errorData(failure) : null,
  checks,
  observations,
  owners: owners.map(({ wallet, owner }) => ({ wallet, ...owner.status() })),
  rootsRetained: true,
})
assert(packet.handles.every((h) => h.fd === -1 && h.closeEvent))
assert(packet.directories.every((d) => d.closed))
assert(packet.publicDB.every((d) => !d.open))
console.log(
  'NATIVE_RESULT',
  JSON.stringify({
    mode,
    checks: checks.length,
    error: failure ? errorData(failure) : null,
    handles: packet.handles.length,
    directories: packet.directories.length,
  }),
)
if (failure) process.exitCode = 1
