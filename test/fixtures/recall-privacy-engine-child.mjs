// Actual owned runtime/public QMD DB/canonical files. No models or transport claims.
import assert from 'node:assert/strict'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { dirname, join } from 'node:path'

const [mode, wallet] = process.argv.slice(2)
const native = {
  open: fs.open.bind(fs),
  lstat: fs.lstat.bind(fs),
  unlink: fs.unlink.bind(fs),
  rename: fs.rename.bind(fs),
}
const handles = [],
  gates = [],
  tasks = []
const stats = { searches: 0, submits: 0, nativeReadFaults: 0, privateTrips: 0 }
let owner,
  store,
  database,
  llmHandle,
  otherOwner,
  holdPath,
  holdRelease = false,
  configFault = false,
  holdRename = false,
  holdBeforeSearch = false
let holdConfigCleanup = false,
  searchGate = false,
  searchDone = false
let observed = {},
  scenarioError = null,
  closeError = null
function gate() {
  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })
  const g = { promise, resolve }
  gates.push(g)
  return g
}
const reached = gate(),
  release = gate()
function task(p) {
  tasks.push(p)
  void p.catch(() => {})
  return p
}
async function prompt(p) {
  let timer
  try {
    return await Promise.race([
      p,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('fixture boundary deadline')), 5000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
fs.open = async (...args) => {
  const path = String(args[0]),
    local = path === wallet || path.startsWith(`${wallet}/`)
  if (local) {
    if (path.includes('/.wallet-runtime-lease/')) {
      stats.privateTrips++
      throw new Error('private namespace content forbidden')
    }
    const [a, b] = await Promise.all([
      native.lstat(path).catch(() => null),
      native.lstat(join(wallet, '.wallet-runtime-lease/owner.sqlite')).catch(() => null),
    ])
    if (a && b && a.dev === b.dev && a.ino === b.ino) {
      stats.privateTrips++
      throw new Error('private inode alias content forbidden')
    }
  }
  const h = await native.open(...args)
  if (!local) return h
  handles.push(h)
  const close = h.close.bind(h),
    read = h.read.bind(h)
  let failed = false
  h.read = async (...values) => {
    const result = await read(...values)
    if (configFault && path === join(wallet, 'config.yaml')) {
      configFault = false
      failed = true
      stats.nativeReadFaults++
      throw new Error('native config read failed after bytes')
    }
    return result
  }
  h.close = async () => {
    if ((path === holdPath && (searchDone || holdBeforeSearch)) || (failed && holdConfigCleanup)) {
      holdPath = undefined
      reached.resolve()
      await release.promise
    }
    return close()
  }
  return h
}
fs.unlink = async (...args) => {
  const result = await native.unlink(...args)
  if (holdRelease && String(args[0]) === join(wallet, '.wallet-write.lock') && searchDone) {
    holdRelease = false
    reached.resolve()
    await release.promise
  }
  return result
}
fs.rename = async (...args) => {
  if (holdRename && String(args[1]) === join(wallet, 'config.yaml')) {
    holdRename = false
    reached.resolve()
    await release.promise
  }
  return native.rename(...args)
}
syncBuiltinESMExports()
const { stringify, parse } = await import('yaml')
const { getDefaults } = await import('../../src/config/defaults.ts')
const { openWalletRuntime, currentWalletRuntime } = await import(
  '../../src/store/wallet-runtime.ts'
)
const { createWalletStore } = await import('../../src/retrieval/store.ts')
const { searchTurns } = await import('../../src/retrieval/search.ts')
const { recallOnce, takePreparedRecall, withValidatedRecallDelivery } = await import(
  '../../src/recall.ts'
)
const { preparePrivacyDelivery, selectPrivacyDelivery, recallPrivacyState } = await import(
  '../../src/injection/privacy.ts'
)
const { initializeVerifiedPolicy } = await import('../../src/store/policy.ts')
const { inspectWalletWriteLock, withWalletWriteLock } = await import(
  '../../src/store/wallet-lock.ts'
)
const { inspectLifecycleRecord, previewLifecycleMutation, commitLifecycleMutation } = await import(
  '../../src/store/lifecycle.ts'
)
const { readOwnerPrivacy, previewOwnerPrivacy, commitOwnerPrivacy } = await import(
  '../../src/store/owner-privacy.ts'
)
const { loadVerifiedDocument, writeVerifiedDocument } = await import(
  '../../src/synthesis/manifest.ts'
)
const { projectDocPath } = await import('../../src/synthesis/project-doc.ts')
const { buildTurnFilePath, formatTurnPair } = await import('../../src/capture/turns.ts')
const { FactRepository, factVersion } = await import('../../src/store/fact-repository.ts')
const config = getDefaults()
config.walletDir = wallet
config.incognito = false
config.injection.minRelevanceScore = 0
config.injection.maxTokens = 4000
const projectId = 'explicit:recall-engine'
const input = {
  query: 'PostgreSQL',
  projectId,
  projectSource: 'explicit',
  tool: 'codex',
  nativeSessionId: 'native-engine-session',
}
const turn = {
  id: 'turn_engine',
  sessionId: 'session_engine',
  tool: 'codex',
  projectId,
  timestamp: new Date().toISOString(),
  turnIndex: 0,
  contextFingerprint: 'synthetic',
  userContent: 'PostgreSQL historical database design',
  assistantContent: 'PostgreSQL historical response CANARY_HISTORY',
}
const ownerTurn = {
  ...turn,
  id: 'turn_engine_owner',
  sessionId: 'session_engine_owner',
  // Eligibility is independent of the inferred source, relevance is not global.
  userContent:
    mode === 'unrelated-owner'
      ? 'SQLite owner source design'
      : 'Should we keep PostgreSQL or switch to SQLite?',
  assistantContent: 'SQLite independent CANARY_OWNER_SOURCE',
}
let claimId, claimPath, capture, inferredDeadline
let inferredProofPaths = []
const run = (fn) => owner.run('fixture:engine', fn)
async function change(change) {
  return run(async () => {
    const s = await readOwnerPrivacy(owner)
    const p = await previewOwnerPrivacy(owner, { expectedRevision: s.revision, change })
    const r = await commitOwnerPrivacy(owner, {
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
const resume = () => change({ kind: 'set-paused', enabled: false })
async function recall(extra = {}, deps = {}) {
  return recallOnce({ store, config, ...deps }, { ...input, ...extra })
}
function empty(result) {
  assert.equal(result.text, null)
  assert.equal(result.turnCount, 0)
  assert.deepEqual(result.turns, [])
  assert.equal(takePreparedRecall(result), undefined)
  assert.ok(!result.receipt?.outputHash)
  assert.ok(!result.receipt?.includedTurnIds.length)
}
function prepared(result) {
  assert.ok(result.text, 'healthy canonical result')
  assert.equal(result.receipt.outputHash, factVersion(result.text))
  assert.match(result.receipt.privacyRevision, /^prv_[a-f0-9]{64}$/)
  assert.notEqual(result.receipt.privacyRevision, result.receipt.policyRevision)
  const h = takePreparedRecall(result)
  assert.ok(h)
  return h
}
async function send(handle, cut) {
  let bytes
  const result = await withValidatedRecallDelivery(handle, (result, context) => {
    stats.submits++
    const raw = Buffer.from('RAW_ONLY'),
      proposed = Buffer.from(result.text)
    const cap = preparePrivacyDelivery(context, raw, proposed)
    if (cut) cut()
    bytes = selectPrivacyDelivery(cap, raw, proposed)
    return { response: Promise.resolve({ text: bytes.toString(), receipt: result.receipt }) }
  })
  return result ? await result.response : undefined
}
async function makeClaim() {
  const path = buildTurnFilePath(wallet, ownerTurn)
  await fs.mkdir(dirname(path), { recursive: true })
  await fs.writeFile(path, formatTurnPair(ownerTurn))
  return run(async () => {
    const detail = await inspectLifecycleRecord(wallet, { kind: 'turn', id: ownerTurn.id })
    assert.ok(detail)
    const p = await previewLifecycleMutation(wallet, {
      kind: 'correct',
      projectId,
      target: detail.ref,
      replacement: 'SQLite independent current CANARY_OWNER',
    })
    const r = await commitLifecycleMutation(wallet, {
      operationId: p.operationId,
      previewDigest: p.previewDigest,
      confirmation: 'apply',
    })
    assert.ok(r.replacementId)
    claimId = r.replacementId
    claimPath = join(wallet, 'memories', `${claimId}.md`)
    return claimId
  })
}
async function writeClaimExpiry(deadline) {
  const raw = await fs.readFile(claimPath, 'utf8'),
    m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  const fm = parse(m[1])
  fm.salienceTier = 'trivia'
  fm.expiresAt = new Date(deadline).toISOString()
  await run(() =>
    withWalletWriteLock(wallet, () =>
      fs.writeFile(claimPath, `---\n${stringify(fm)}---${raw.slice(m[0].length)}`),
    ),
  )
}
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
function setClock(now) {
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [now]))
    }
    static now() {
      return now
    }
  }
}
async function setup() {
  await fs.mkdir(wallet, { recursive: true })
  await fs.writeFile(join(wallet, 'config.yaml'), 'incognito: false\n')
  owner = await openWalletRuntime(wallet)
  const made = await createWalletStore(wallet, { runtime: owner, modelsResident: false })
  assert.equal(made.ok, true)
  store = made.value
  database = store.internal.db
  const llm = store.internal.llm
  llmHandle = llm
  observed.modelsInitiallyAbsent = ['llama', 'embedModel', 'generateModel', 'rerankModel'].every(
    (k) => llm[k] === null,
  )
  await run(() =>
    initializeVerifiedPolicy(wallet, { mode: 'same-project', acknowledgeLegacyOmission: true }),
  )
  if (mode !== 'empty') {
    const path = buildTurnFilePath(wallet, turn)
    await fs.mkdir(dirname(path), { recursive: true })
    await fs.writeFile(path, formatTurnPair(turn))
    await store.update({ collections: ['turns'] })
  }
  const actual = store.searchLex.bind(store)
  store.searchLex = async (...args) => {
    stats.searches++
    const result = await actual(...args)
    searchDone = true
    if (searchGate) {
      searchGate = false
      reached.resolve()
      await release.promise
    }
    return result
  }
}
try {
  await setup()
  if (mode === 'ownerless') {
    let ownerlessSearches = 0
    empty(
      await recall(
        {},
        {
          store: {
            searchLex: () => {
              ownerlessSearches++
              throw new Error('ownerless search called')
            },
          },
        },
      ),
    )
    assert.equal(owner.status().phase, 'open')
    assert.equal(ownerlessSearches, 0)
  } else if (mode === 'empty') {
    empty(await recall())
    // Existing retrieval performs its BM25 fallback again on an empty candidate list.
    // This is one engine search, not an engine source-expiry retry.
    assert.equal(stats.searches, 2)
  } else if (mode === 'invalid-scope') {
    empty(await recall({ tool: 'bad tool', nativeSessionId: 'bad / session' }))
    assert.equal(stats.searches, 0)
  } else if (mode === 'invalid-query') {
    empty(await recall({ query: '   ' }))
    assert.equal(stats.searches, 0)
  } else if (mode === 'proxy-session') {
    empty(await recall({ normalized: { messages: [] }, nativeSessionId: 'generated-not-native' }))
    assert.equal(stats.searches, 0)
  } else if (mode === 'paused') {
    await pause()
    empty(await recall())
    assert.equal(stats.searches, 0)
    const local = await searchTurns(store, {
      query: 'PostgreSQL',
      projectId,
      scopeMode: 'only',
      minScore: 0,
    })
    assert.equal(local.ok, true)
    assert.ok(local.value.length)
    assert.equal(takePreparedRecall(local), undefined)
  } else if (mode === 'pending-admission') {
    holdRename = true
    const committing = task(pause())
    await prompt(reached.promise)
    empty(await recall())
    assert.equal(stats.searches, 0)
    release.resolve()
    await committing
    await resume()
    assert.ok(await send(prepared(await recall())))
  } else if (mode === 'admission-pending') {
    const p = await run(async () => {
      const current = await readOwnerPrivacy(owner)
      return previewOwnerPrivacy(owner, {
        expectedRevision: current.revision,
        change: { kind: 'set-paused', enabled: true },
      })
    })
    holdPath = join(wallet, 'config.yaml')
    holdBeforeSearch = true
    const pending = task(recall())
    await prompt(reached.promise)
    const committed = await run(() =>
      commitOwnerPrivacy(
        owner,
        {
          operationId: p.operationId,
          previewDigest: p.previewDigest,
          expectedRevision: p.expectedRevision,
          confirmation: 'apply',
        },
        { timeoutMs: 0 },
      ),
    )
    assert.equal(committed.state, 'pending')
    release.resolve()
    empty(await pending)
    await owner.idle()
    assert.equal(stats.searches, 0)
    await resume()
    assert.ok(await send(prepared(await recall())))
  } else if (mode === 'manifest-context-forgery') {
    await makeClaim()
    await run(() => writeVerifiedDocument(wallet, 'project-brief', projectId))
    assert.equal(
      (await run(() => loadVerifiedDocument(wallet, 'project-brief', projectId, undefined, {})))
        .text,
      null,
    )
    const { admitRecallPrivacy } = await import('../../src/injection/privacy.ts')
    await run(async () => {
      const ctx = await admitRecallPrivacy(owner, {
        projectId: 'explicit:other',
        projectSource: 'explicit',
        tool: null,
        nativeSessionId: null,
      })
      assert.equal(
        (await loadVerifiedDocument(wallet, 'project-brief', projectId, undefined, ctx)).text,
        null,
      )
    })
    assert.equal(
      (await run(() => loadVerifiedDocument(wallet, 'project-brief', projectId))).status,
      'verified',
    )
  } else if (mode === 'malformed') {
    await fs.writeFile(join(wallet, 'config.yaml'), 'incognito: [invalid\n')
    empty(await recall())
    assert.equal(stats.searches, 0)
  } else if (mode === 'config-failure-cleanup') {
    const old = prepared(await recall())
    const before = stats.searches
    configFault = true
    holdConfigCleanup = true
    const pending = task(recall())
    await prompt(reached.promise)
    assert.equal(await send(old), undefined)
    assert.equal(stats.searches, before)
    release.resolve()
    empty(await pending)
    assert.equal(stats.nativeReadFaults, 1)
    empty(await recall())
    assert.equal(stats.searches, before)
  } else if (
    ['search-aba', 'canonical-aba', 'manifest-aba', 'release-aba', 'search-drain'].includes(mode)
  ) {
    if (mode === 'manifest-aba') {
      await makeClaim()
      await run(() => writeVerifiedDocument(wallet, 'project-brief', projectId))
      holdPath = projectDocPath(wallet, projectId)
    }
    if (mode === 'canonical-aba') holdPath = buildTurnFilePath(wallet, turn)
    if (mode === 'release-aba') holdRelease = true
    if (mode === 'search-aba' || mode === 'search-drain') searchGate = true
    const pending = task(recall())
    await prompt(reached.promise)
    if (mode === 'search-drain') owner.beginDrain()
    else {
      await pause()
      await resume()
    }
    release.resolve()
    empty(await pending)
    if (mode !== 'search-drain') {
      const fresh = await send(prepared(await recall()))
      assert.ok(fresh.text.includes('PostgreSQL'))
    }
  } else if (mode === 'historical-exclusion') {
    await completedCapture()
    await change({ kind: 'exclude-project', projectId })
    const result = await recall()
    assert.ok(result.text.includes('CANARY_COMPLETED_HISTORY'))
    assert.ok((await send(prepared(result))).text.includes('CANARY_COMPLETED_HISTORY'))
  } else if (
    [
      'derived-enrollment',
      'derived-current-forgery',
      'derived-unstamped',
      'derived-stale',
      'direct-write-held',
    ].includes(mode)
  ) {
    await makeClaim()
    await run(() => writeVerifiedDocument(wallet, 'project-brief', projectId))
    const path = projectDocPath(wallet, projectId),
      original = await fs.readFile(path, 'utf8')
    assert.match(original, /privacyRevision: prv_/)
    if (mode === 'derived-unstamped') {
      await fs.writeFile(path, original.replace(/^ {2}privacyRevision:.*\n/m, ''))
      const legacy = await run(() => loadVerifiedDocument(wallet, 'project-brief', projectId))
      assert.equal(legacy.status, 'verified')
      assert.ok(legacy.text)
    }
    await change({ kind: 'exclude-project', projectId: 'explicit:other' })
    if (mode === 'derived-stale') {
      await pause()
      await resume()
    }
    if (mode === 'derived-current-forgery') {
      const revision = (await run(() => readOwnerPrivacy(owner))).revision
      await fs.writeFile(
        path,
        original.replace(/privacyRevision: prv_[a-f0-9]+/, `privacyRevision: ${revision}`),
      )
    }
    const before = await fs.readFile(path, 'utf8')
    const loaded = await run(() => loadVerifiedDocument(wallet, 'project-brief', projectId))
    assert.equal(loaded.text, null)
    assert.equal(await fs.readFile(path, 'utf8'), before)
    await assert.rejects(
      run(() => writeVerifiedDocument(wallet, 'project-brief', projectId, `prv_${'0'.repeat(64)}`)),
    )
    assert.equal(await fs.readFile(path, 'utf8'), before)
    const result = await recall()
    assert.ok(result.text.includes('CANARY_OWNER'))
    assert.equal(result.receipt.derived.project, 'stale')
    assert.ok(await send(prepared(result)))
  } else if (mode === 'unrelated-owner') {
    await makeClaim()
    await inferredSource()
    const result = await recall()
    assert.ok(result.text.includes('CANARY_COMPLETED_HISTORY'))
    assert.ok(!result.text.includes('CANARY_OWNER'))
    assert.deepEqual(result.receipt.includedClaimIds, [])
    const handle = prepared(result)
    setClock(inferredDeadline + 1)
    assert.equal(await send(handle), undefined)
  } else if (mode === 'old-pending') {
    await makeClaim()
    await inferredSource(true)
    const pendingBytes = await Promise.all(
      inferredProofPaths.map((path) => fs.readFile(join(wallet, path), 'utf8')),
    )
    await change({ kind: 'exclude-project', projectId: 'explicit:other' })
    const result = await recall()
    assert.ok(result.text.includes('CANARY_OWNER'))
    assert.ok(!result.text.includes('CANARY_COMPLETED_HISTORY'))
    assert.equal(result.turnCount, 0)
    assert.ok(await send(prepared(result)))
    assert.deepEqual(
      await Promise.all(inferredProofPaths.map((path) => fs.readFile(join(wallet, path), 'utf8'))),
      pendingBytes,
    )
  } else if (
    ['owner-fallback', 'fallback-revoked', 'fallback-source-change', 'fallback-release'].includes(
      mode,
    )
  ) {
    await makeClaim()
    await inferredSource()
    if (mode === 'fallback-release') {
      holdRelease = true
      const pending = task(recall())
      await prompt(reached.promise)
      setClock(inferredDeadline + 1)
      release.resolve()
      const result = await pending
      assert.equal(result.receipt.fallback, 'source-expired-owner-only')
      assert.equal(result.turnCount, 0)
      assert.ok(result.text.includes('CANARY_OWNER'))
      assert.ok(!result.text.includes('CANARY_COMPLETED_HISTORY'))
      assert.ok(await send(prepared(result)))
    } else {
      const result = await recall()
      assert.ok(result.text.includes('CANARY_COMPLETED_HISTORY'))
      const handle = prepared(result),
        searches = stats.searches
      if (mode === 'fallback-revoked') {
        await pause()
        await resume()
      }
      if (mode === 'fallback-source-change')
        await run(() =>
          withWalletWriteLock(wallet, () =>
            fs.writeFile(
              buildTurnFilePath(wallet, ownerTurn),
              formatTurnPair({
                ...ownerTurn,
                assistantContent: 'changed canonical selected source',
              }),
            ),
          ),
        )
      setClock(inferredDeadline + 1)
      const sent = await send(handle)
      assert.equal(stats.searches, searches)
      if (mode === 'owner-fallback') {
        assert.ok(sent.text.includes('CANARY_OWNER'))
        assert.ok(!sent.text.includes('CANARY_COMPLETED_HISTORY'))
        assert.equal(sent.receipt.fallback, 'source-expired-owner-only')
        assert.deepEqual(sent.receipt.includedTurnIds, [])
        assert.deepEqual(sent.receipt.includedClaimIds, [claimId])
      } else assert.equal(sent, undefined)
    }
  } else if (mode === 'scope-observation') {
    let reads = 0
    const scope = {
      projectId,
      projectSource: 'folder',
      tool: 'cursor',
      get nativeSessionId() {
        return ++reads === 1 ? null : 'generated-not-native'
      },
    }
    const result = await recall(
      { projectId: undefined, normalized: { messages: [] }, nativeSessionId: null },
      { resolveScope: async () => scope },
    )
    await withValidatedRecallDelivery(prepared(result), (r, context) => {
      assert.equal(
        recallPrivacyState(context).scope.nativeSessionId,
        null,
        'proxy admission must bind the once-observed null native session',
      )
      return { response: Promise.resolve(r.text) }
    })
    assert.equal(reads, 1, 'scope values observed once before validation/admission')
  } else if (mode === 'scope-resolution') {
    let resolutions = 0
    const scope = { projectId, projectSource: 'folder', tool: 'cursor', nativeSessionId: null }
    const result = await recall(
      { projectId: undefined, normalized: { messages: [] }, nativeSessionId: null },
      {
        resolveScope: async () => {
          resolutions++
          return scope
        },
      },
    )
    const handle = prepared(result)
    scope.projectId = 'explicit:changed'
    await withValidatedRecallDelivery(handle, (r, ctx) => {
      assert.deepEqual(recallPrivacyState(ctx).scope, {
        projectId,
        projectSource: 'folder',
        tool: 'cursor',
        nativeSessionId: null,
      })
      return { response: Promise.resolve(r.text) }
    })
    assert.equal(resolutions, 1)
  } else if (mode === 'wrapped-owner') {
    const wrapped = new Proxy(store, {})
    assert.ok(await send(prepared(await recall({}, { store: wrapped, runtime: owner }))))
  } else if (mode === 'cross-owner') {
    const second = `${wallet}-other`
    await fs.mkdir(second)
    await fs.writeFile(join(second, 'config.yaml'), 'incognito: false\n')
    otherOwner = await openWalletRuntime(second)
    empty(await recall({}, { runtime: otherOwner }))
    const handle = prepared(await recall())
    assert.equal(await otherOwner.run('cross-owner', () => send(handle)), undefined)
  } else if (mode === 'handles') {
    const result = await recall()
    assert.equal(takePreparedRecall({ ...result }), undefined)
    assert.equal(takePreparedRecall(JSON.parse(JSON.stringify(result))), undefined)
    assert.throws(() => {
      result.text = 'forged'
    })
    assert.throws(() => result.receipt.includedTurnIds.push('forged'))
    assert.throws(() => {
      result.turns[0].turnPair.assistantContent = 'forged'
    })
    const handle = prepared(result)
    assert.equal(takePreparedRecall(result), undefined)
    assert.equal(await send({ ...handle }), undefined)
    assert.equal(await send({}), undefined)
    assert.ok(await send(handle))
    assert.equal(await send(handle), undefined)
    assert.ok(await send(prepared(await recall())))
  } else if (mode === 'delayed-byte-cap') {
    const handle = prepared(await recall())
    let cap, ctx
    const raw = Buffer.from('RAW'),
      proposed = Buffer.from('MEMORY')
    await withValidatedRecallDelivery(handle, (_result, context) => {
      ctx = context
      cap = preparePrivacyDelivery(context, raw, proposed)
      return { response: Promise.resolve() }
    })
    await run(async () => {
      assert.equal(selectPrivacyDelivery(cap, raw, proposed).toString(), 'RAW')
      assert.equal(preparePrivacyDelivery(ctx, raw, proposed), undefined)
    })
  } else if (
    [
      'response-early-native',
      'response-early-handled-control',
      'response-after-handoff-control',
      'response-early-subclass',
    ].includes(mode)
  ) {
    const handle = prepared(await recall())
    const sink = await fs.open(join(wallet, 'response-handoff-sink'), 'wx')
    const rejected = gate()
    const early = mode !== 'response-after-handoff-control'
    let rejectResponse,
      nativeError,
      unhandled = 0,
      thenReads = 0,
      pending
    class DeferredResponse extends Promise {
      // biome-ignore lint/suspicious/noThenProperty: response-accessor boundary regression
      get then() {
        thenReads++
        assert.equal(fsSync.existsSync(join(wallet, '.wallet-write.lock')), false)
        assert.equal(currentWalletRuntime(), undefined)
        return super.then
      }
    }
    const Response = mode === 'response-early-subclass' ? DeferredResponse : Promise
    const response = new Response((_, reject) => {
      rejectResponse = reject
    })
    const observe = (promise) => {
      void Promise.prototype.then.call(
        promise,
        () => undefined,
        () => undefined,
      )
    }
    const onUnhandled = (error, promise) => {
      unhandled++
      observed.unhandledSameResponse = promise === response
      observed.unhandledCode = error.code
      // Preserve the failed assertion while permitting deterministic fixture cleanup.
      observe(promise)
    }
    const trigger = () =>
      task(
        native.lstat(join(wallet, 'absent-native-response')).then(
          () => {
            rejectResponse(new Error('Missing native response fixture unexpectedly exists'))
            rejected.resolve()
          },
          (error) => {
            nativeError = error
            rejectResponse(error)
            rejected.resolve()
          },
        ),
      )
    process.on('unhandledRejection', onUnhandled)
    if (mode === 'response-early-handled-control') observe(response)
    try {
      holdRelease = early
      pending = task(
        withValidatedRecallDelivery(handle, (result, context) => {
          stats.submits++
          const raw = Buffer.from('RAW_ONLY'),
            proposed = Buffer.from(result.text)
          const cap = preparePrivacyDelivery(context, raw, proposed)
          const bytes = selectPrivacyDelivery(cap, raw, proposed)
          assert.equal(bytes.toString(), result.text)
          assert.equal(fsSync.writeSync(sink.fd, bytes), bytes.length)
          if (early) trigger()
          return { response }
        }),
      )
      let box, deliveredError
      if (early) {
        await prompt(reached.promise)
        await prompt(rejected.promise)
        await new Promise((resolve) => setImmediate(resolve))
        observed.unhandledBeforeHandoff = unhandled
        assert.equal(thenReads, 0, 'response then getter must not run while handing off')
        release.resolve()
        box = await prompt(pending)
        assert.ok(box)
        try {
          await box.response
          assert.fail('native response must reject')
        } catch (error) {
          deliveredError = error
        }
      } else {
        box = await prompt(pending)
        assert.ok(box, 'handoff must not await the response')
        const handled = box.response.then(
          () => assert.fail('native response must reject'),
          (error) => error,
        )
        trigger()
        deliveredError = await prompt(handled)
      }
      assert.equal(
        box.response,
        response,
        'keep the original promise, not a swallowed-error replacement',
      )
      assert.equal(deliveredError, nativeError)
      assert.equal(deliveredError.code, 'ENOENT')
      assert.equal(stats.submits, 1)
      assert.equal((await inspectWalletWriteLock(wallet)).status, 'unlocked')
      await new Promise((resolve) => setImmediate(resolve))
      observed.responseOwnership = { unhandled, code: deliveredError.code, thenReads, early }
      assert.equal(unhandled, 0, 'native response rejected unhandled before box handoff')
      assert.equal(thenReads, mode === 'response-early-subclass' ? 1 : 0)
      assert.equal(
        await withValidatedRecallDelivery(handle, () => {
          throw new Error('duplicate submission')
        }),
        undefined,
      )
    } finally {
      release.resolve()
      observe(response)
      rejectResponse(new Error('response fixture cleanup'))
      if (pending) await Promise.allSettled([pending])
      process.removeListener('unhandledRejection', onUnhandled)
      await sink.close()
    }
  } else if (mode === 'boxed-response-lease') {
    const response = gate(),
      handle = prepared(await recall())
    let thenReads = 0
    const box = await prompt(
      withValidatedRecallDelivery(handle, (r, ctx) => {
        assert.ok(fsSync.existsSync(join(wallet, '.wallet-write.lock')))
        const raw = Buffer.from('RAW'),
          proposed = Buffer.from(r.text)
        const cap = preparePrivacyDelivery(ctx, raw, proposed)
        assert.equal(selectPrivacyDelivery(cap, raw, proposed).toString(), r.text)
        return {
          response: response.promise,
          // biome-ignore lint/suspicious/noThenProperty: deliberate hostile thenable regression control
          get then() {
            thenReads++
            throw new Error('must not assimilate callback then')
          },
        }
      }),
    )
    assert.equal(thenReads, 0)
    assert.equal((await inspectWalletWriteLock(wallet)).status, 'unlocked')
    await run(() =>
      withWalletWriteLock(wallet, async () => {
        observed.writerAfterSubmission = true
      }),
    )
    response.resolve('response')
    assert.equal(await box.response, 'response')
  } else if (mode === 'final-lease' || mode === 'final-await-drain') {
    const handle = prepared(await recall())
    holdPath = buildTurnFilePath(wallet, turn)
    const sending = task(send(handle))
    await prompt(reached.promise)
    await assert.rejects(
      withWalletWriteLock(wallet, async () => {
        throw new Error('writer must not enter')
      }),
      (e) => e.code === 'WALLET_WRITE_BUSY',
    )
    if (mode === 'final-await-drain') owner.beginDrain()
    release.resolve()
    const sent = await sending
    if (mode === 'final-await-drain') assert.equal(sent, undefined)
    else assert.ok(sent)
  } else if (
    [
      'source-change',
      'policy-change',
      'claim-retired',
      'owner-expired',
      'deadline-at-select',
      'derived-change',
      'final-aba',
      'final-drain',
    ].includes(mode)
  ) {
    if (['claim-retired', 'owner-expired', 'deadline-at-select', 'derived-change'].includes(mode))
      await makeClaim()
    const deadline = Date.now() + 60_000
    if (mode === 'owner-expired' || mode === 'deadline-at-select') await writeClaimExpiry(deadline)
    if (mode === 'derived-change')
      await run(() => writeVerifiedDocument(wallet, 'project-brief', projectId))
    const handle = prepared(await recall())
    if (mode === 'source-change')
      await run(() =>
        withWalletWriteLock(wallet, () =>
          fs.writeFile(
            buildTurnFilePath(wallet, turn),
            formatTurnPair({ ...turn, assistantContent: 'CHANGED' }),
          ),
        ),
      )
    if (mode === 'policy-change')
      await run(() =>
        withWalletWriteLock(wallet, () =>
          fs.writeFile(join(wallet, '.lifecycle/policy.json'), '{}'),
        ),
      )
    if (mode === 'claim-retired')
      await run(async () => {
        const detail = await inspectLifecycleRecord(wallet, { kind: 'claim', id: claimId })
        const p = await previewLifecycleMutation(wallet, {
          kind: 'retire',
          projectId,
          target: detail.ref,
        })
        await commitLifecycleMutation(wallet, {
          operationId: p.operationId,
          previewDigest: p.previewDigest,
          confirmation: 'apply',
        })
      })
    if (mode === 'derived-change')
      await run(() =>
        withWalletWriteLock(wallet, async () => {
          const path = projectDocPath(wallet, projectId)
          await fs.writeFile(
            path,
            (await fs.readFile(path, 'utf8')).replace(
              /generatedAt:.*/,
              'generatedAt: altered-identity',
            ),
          )
        }),
      )
    if (mode === 'owner-expired') setClock(deadline + 1)
    if (mode === 'final-aba') {
      await pause()
      await resume()
    }
    if (mode === 'final-drain') owner.beginDrain()
    const sent = await send(
      handle,
      mode === 'deadline-at-select' ? () => setClock(deadline + 1) : undefined,
    )
    if (mode === 'deadline-at-select') assert.equal(sent.text, 'RAW_ONLY')
    else assert.equal(sent, undefined)
  } else if (mode === 'healthy') {
    const result = await recall()
    assert.ok(result.text.includes('CANARY_HISTORY'))
    const sent = await send(prepared(result))
    assert.equal(sent.text, result.text)
    assert.equal(stats.searches, 1)
  } else throw new Error(`Unknown scenario: ${mode}`)
} catch (error) {
  scenarioError = { message: error.message, stack: error.stack }
} finally {
  globalThis.Date = RealDate
  holdPath = undefined
  holdRelease = false
  configFault = false
  holdConfigCleanup = false
  holdRename = false
  for (const g of gates) g.resolve()
  await Promise.allSettled(tasks)
  for (const runtime of [otherOwner, owner])
    if (runtime)
      try {
        await runtime.close()
      } catch (error) {
        closeError = { message: error.message, code: error.code }
      }
}
observed.modelsFinallyAbsent =
  !!llmHandle &&
  [
    'llama',
    'embedModel',
    'generateModel',
    'rerankModel',
    'embedModelLoadPromise',
    'generateModelLoadPromise',
    'rerankModelLoadPromise',
    'embedContextsCreatePromise',
  ].every((k) => llmHandle[k] === null)
const reply = {
  mode,
  scenarioError,
  closeError,
  ...stats,
  observed,
  handles: handles.length,
  openHandles: handles.filter((h) => h.fd !== -1).length,
  ownerPhase: owner?.status().phase,
  otherOwnerPhase: otherOwner?.status().phase,
  databaseClosed: database?.open === false,
}
process.send?.(reply)
process.on('message', (m) => {
  if (m === 'exit') process.exit(scenarioError || closeError ? 1 : 0)
})
