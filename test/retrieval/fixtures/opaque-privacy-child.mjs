import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { register, syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'

register('./opaque-privacy-loader.mjs', import.meta.url)
const [mode, wallet] = process.argv.slice(2)
const handles = [],
  tasks = [],
  gates = []
const nativeOpen = fs.open.bind(fs),
  nativeStat = fs.lstat.bind(fs)
let tripwires = 0,
  models = 0,
  owner,
  store,
  scenarioError = null,
  closeError = null
let observed = {}
const globalModel = {
  globalGets: 0,
  globalTokens: 0,
  globalEmbeds: 0,
  tokenize: async () => [1, 2],
  embed: async () => {
    throw Error('unexpected global embed')
  },
}
globalThis[Symbol.for('dhakira.opaque.offline')] = globalModel
function gate() {
  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })
  const g = { promise, resolve }
  gates.push(g)
  return g
}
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
        timer = setTimeout(() => reject(Error('prompt deadline')), 1800)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
fs.open = async (...args) => {
  const path = String(args[0]),
    local = path === wallet || path.startsWith(wallet + '/')
  if (local) {
    if (path.includes('/.wallet-runtime-lease/')) {
      tripwires++
      throw Error('private namespace')
    }
    const [a, b] = await Promise.all([
      nativeStat(path).catch(() => null),
      nativeStat(join(wallet, '.wallet-runtime-lease/owner.sqlite')).catch(() => null),
    ])
    if (a && b && a.dev === b.dev && a.ino === b.ino) {
      tripwires++
      throw Error('private alias')
    }
  }
  const h = await nativeOpen(...args)
  if (local) handles.push(h)
  return h
}
syncBuiltinESMExports()
const { openWalletRuntime } = await import('../../../src/store/wallet-runtime.ts')
const { createWalletStore, withStoreOpaqueActivity } = await import(
  '../../../src/retrieval/store.ts'
)
const privacy = await import('../../../src/store/owner-privacy.ts')
const req = (p) => ({
  operationId: p.operationId,
  previewDigest: p.previewDigest,
  expectedRevision: p.expectedRevision,
  confirmation: 'apply',
})
async function preview(change = { kind: 'set-paused', enabled: true }) {
  const s = await privacy.readOwnerPrivacy(owner)
  return privacy.previewOwnerPrivacy(owner, { expectedRevision: s.revision, change })
}
async function change(c) {
  return owner.run('control', async () => privacy.commitOwnerPrivacy(owner, req(await preview(c))))
}
function seed() {
  const body = 'Quartz opaque tokenizer and vector source.',
    hash = createHash('sha256').update(body).digest('hex'),
    now = new Date().toISOString()
  store.internal.insertContent(hash, body, now)
  store.internal.insertDocument('memories', 'opaque.md', 'Opaque', hash, now, now)
}
try {
  await fs.writeFile(join(wallet, 'config.yaml'), 'incognito: false\n# synthetic opaque vendor\n')
  owner = await openWalletRuntime(wallet)
  const result = await createWalletStore(wallet, { runtime: owner })
  assert.equal(result.ok, true)
  store = result.value
  if (mode === 'store-queued') {
    const labels = new AsyncLocalStorage(),
      entered = gate(),
      release = gate()
    const p = await owner.run('preview', () => preview())
    const owned = owner.assertOwned.bind(owner)
    owner.assertOwned = async () => {
      await owned()
      if (labels.getStore() === 'queued') {
        entered.resolve()
        await release.promise
      }
    }
    store.internal.llm.expandQuery = async () => {
      models++
      return []
    }
    const job = task(labels.run('queued', () => store.expandQuery('must not enter')))
    await entered.promise
    const pending = await owner.run('control', () =>
      privacy.commitOwnerPrivacy(owner, req(p), { timeoutMs: 30 }),
    )
    assert.equal(pending.state, 'pending')
    const now = await owner.run('inspection', () => privacy.readOwnerPrivacy(owner))
    assert.equal(now.barrier, 'pending')
    assert.equal(now.revision, p.expectedRevision)
    release.resolve()
    await assert.rejects(job)
    assert.equal(
      (await owner.run('settle', () => privacy.commitOwnerPrivacy(owner, req(p)))).state,
      'complete',
    )
    assert.equal(models, 0)
    observed = { pending: pending.state, models }
  } else if (mode === 'unproved-rerank') {
    // Exercise the installed method with deterministic provider contexts, not models.
    const { LlamaCpp } = await import('../../../node_modules/@tobilu/qmd/dist/llm.js')
    const raw = new LlamaCpp(),
      entered = gate(),
      release = gate()
    raw._ciMode = false
    let childSettled = false,
      calls = 0
    raw.ensureRerankContexts = async () => [
      {
        rankAll: async () => {
          calls++
          throw Error('first native rank rejected')
        },
      },
      {
        rankAll: async (_q, rows) => {
          calls++
          entered.resolve()
          await release.promise
          childSettled = true
          return rows.map(() => 0.5)
        },
      },
    ]
    raw.ensureRerankModel = async () => ({ tokenize: () => [1], detokenize: () => '' })
    const rows = Array.from({ length: 21 }, (_, i) => ({
      file: String(i),
      text: 'unique document ' + i,
    }))
    const outer = task(raw.rerank('query', rows))
    await entered.promise
    await assert.rejects(outer, /first native rank rejected/)
    assert.equal(childSettled, false)
    assert.equal(calls, 2)
    release.resolve()
    await new Promise((r) => setImmediate(r))
    assert.equal(childSettled, true)
    await raw.dispose() // Only empty model fields; no native construction occurred.
    store.internal.llm.rerank = async () => {
      models++
      return { results: [] }
    }
    await assert.rejects(
      store.internal.llm.rerank('query', rows),
      (e) => e.reason === 'unproved-lifetime',
    )
    assert.equal(models, 0)
    observed = {
      vendorOuterRejectedWithLiveSibling: true,
      siblingSettled: childSettled,
      heldBeforeEntry: true,
    }
  } else if (mode === 'held-lexical') {
    for (const key of [
      'expandQuery',
      'embed',
      'embedBatch',
      'rerank',
      'ensureLlama',
      'ensureGenerateModel',
      'tokenize',
    ])
      store.internal.llm[key] = async () => {
        models++
        throw Error('real models forbidden')
      }
    await change({ kind: 'exclude-project', projectId: 'explicit:other' })
    const { getDefaults } = await import('../../../src/config/defaults.ts'),
      { ingestTrace } = await import('../../../src/ingest.ts')
    const capture = await ingestTrace(
      { store, config: { ...getDefaults(), walletDir: wallet }, capture: { deferIndex: true } },
      {
        tool: 'codex',
        projectId: 'opaque-project',
        sessionId: 'native-session',
        eventId: 'fresh-opaque',
        messages: [
          {
            role: 'user',
            content:
              'We chose PostgreSQL because JSONB and partial indexes fit the service requirements.',
          },
          {
            role: 'assistant',
            content:
              'Use PostgreSQL JSONB attributes and partial indexes for active rows in this service.',
          },
        ],
      },
    )
    assert.equal(capture.captured, true)
    let rawUpdates = 0
    const clear = store.internal.clearCache
    store.internal.clearCache = (...args) => {
      rawUpdates++
      return clear(...args)
    }
    const lexical = await store.update({ collections: ['turns'] })
    assert.equal(lexical.indexed, 1)
    assert.equal(rawUpdates, 0)
    assert.equal((await store.searchLex('PostgreSQL', { collection: 'turns' })).length, 1)
    const { QMDBackend } = await import('../../../src/retrieval/qmd-backend.ts')
    const backend = new QMDBackend(store)
    const hits = await backend.search({ query: 'PostgreSQL', collection: 'turns', limit: 5 })
    assert.equal(hits.length, 1)
    assert.equal(hits[0].source, 'lex')
    const { searchTurns } = await import('../../../src/retrieval/search.ts')
    const recalled = await searchTurns(store, {
      query: 'PostgreSQL',
      projectId: 'explicit:opaque-project',
      scopeMode: 'only',
      minScore: 0,
    })
    assert.equal(recalled.ok, true)
    assert.equal(recalled.value.length, 1)
    const wrongScope = await searchTurns(store, {
      query: 'PostgreSQL',
      projectId: 'explicit:elsewhere',
      scopeMode: 'only',
      minScore: 0,
    })
    assert.equal(wrongScope.ok, true)
    assert.equal(wrongScope.value.length, 0)
    const held = (e) => e.code === 'OPAQUE_PRIVACY_HELD' && e.reason === 'enrolled'
    for (const invoke of [
      () => store.embed(),
      () => store.search({ query: 'PostgreSQL' }),
      () => store.searchVector('PostgreSQL'),
      () => store.expandQuery('PostgreSQL'),
      () => store.update(),
      () => store.update({ collections: ['memories'] }),
      () => store.internal.llm.expandQuery('warmup'),
      () => store.internal.llm.embed('warmup'),
      () => store.internal.llm.rerank('warmup', []),
      () => store.internal.llm.ensureGenerateModel(),
      () => store.internal.searchVec('x'),
    ])
      await assert.rejects(invoke(), held)
    assert.throws(
      () => store.internal.setCachedResult('raw', 'unproved'),
      (e) => e.code === 'OPAQUE_PRIVACY_HELD',
    )
    assert.throws(
      () => store.internal.clearAllEmbeddings(),
      (e) => e.code === 'OPAQUE_PRIVACY_HELD',
    )
    await owner.run('fake guard', () =>
      assert.rejects(
        withStoreOpaqueActivity({}, 'fake', async () => {
          models++
        }),
        (e) => e.reason === 'context',
      ),
    )
    let pure = 0
    await withStoreOpaqueActivity({}, 'pure injection', async () => {
      pure++
    })
    assert.equal(pure, 1)
    const { reconcile, startReconciliation } = await import('../../../src/retrieval/indexer.ts'),
      { triggerTurnEmbedding } = await import('../../../src/retrieval/embedder.ts')
    await reconcile(store)
    const tick = gate(),
      activePaths = store.internal.getActiveDocumentPaths
    let scans = 0
    store.internal.getActiveDocumentPaths = (...args) => {
      if (++scans >= 2) tick.resolve()
      return activePaths(...args)
    }
    const scheduler = await owner.run('startup scheduler', async () =>
      startReconciliation(store, 30),
    )
    try {
      await prompt(tick.promise)
    } finally {
      scheduler.stopScheduling()
      await scheduler.settled()
    }
    assert.ok(scans >= 2, 'fresh ticks after startup frame expires still use canonical scan')
    triggerTurnEmbedding(store)
    await change({ kind: 'set-paused', enabled: true })
    assert.equal(
      (await backend.search({ query: 'PostgreSQL', collection: 'turns', limit: 5 }))[0].source,
      'lex',
    )
    assert.equal(models, 0)
    assert.equal(globalModel.globalGets, 0)
    assert.equal(rawUpdates, 0)
    observed = {
      lexicalIndexed: lexical.indexed,
      rawUpdates,
      heldModels: models,
      ownerLexical: true,
    }
  } else if (mode === 'empty-embed') {
    const r = await store.embed()
    assert.equal(r.docsProcessed, 0)
    assert.equal(globalModel.globalGets, 0)
    observed = { docsProcessed: r.docsProcessed, noGlobalEntry: true }
  } else if (mode === 'healthy-update') {
    await fs.writeFile(
      join(wallet, 'memories', 'healthy.md'),
      '# Quartz\nHealthy legacy opaque update source.',
    )
    const r = await store.update({ collections: ['memories'] })
    assert.equal(r.indexed, 1)
    assert.equal((await store.searchLex('Quartz', { collection: 'memories' })).length, 1)
    assert.equal(models, 0)
    assert.equal(globalModel.globalGets, 0)
    observed = { indexed: r.indexed }
  } else {
    const entered = gate(),
      release = gate(),
      inspect = gate(),
      inspected = gate()
    // Optional owned routes now stop before loader entry. Keep the installed
    // vendor's deterministic, NONNATIVE cache/batch progress controls separately:
    // they are registered source-owned work, not proof of supported model entry.
    const vendor = await import('../../../node_modules/@tobilu/qmd/dist/store.js')
    const deterministicLlm = {}
    const expand = (query) =>
      withStoreOpaqueActivity(store, 'nonnative-vendor-control', () =>
        vendor.expandQuery(query, undefined, store.internal.db, undefined, deterministicLlm),
      )
    let p,
      job,
      nested,
      batches = 0
    async function inspectPending() {
      await inspect.promise
      const now = await prompt(privacy.readOwnerPrivacy(owner)),
        op = await prompt(privacy.readOwnerPrivacyOperation(owner, p.operationId))
      assert.equal(now.barrier, 'pending')
      assert.equal(now.revision, p.expectedRevision)
      assert.equal(op.receipt.durable, false)
      await assert.rejects(
        prompt(privacy.commitOwnerPrivacy(owner, req(p))),
        (e) => e.reason === 'reentrant-change',
      )
      observed.inspection = 'responsive-pending'
      inspected.resolve()
    }
    if (mode === 'cache' || mode === 'nested-reject' || mode === 'search-deadline') {
      await assert.rejects(
        store.expandQuery('opaque source query'),
        (e) => e.reason === 'unproved-lifetime',
      )
      deterministicLlm.expandQuery = async (query) => {
        models++
        if (mode === 'nested-reject' && query === 'opaque source query') {
          nested = task(expand('nested actual vendor query'))
          throw Error('outer early reject')
        }
        entered.resolve()
        await inspectPending()
        await release.promise
        return [{ type: 'lex', text: 'opaque expansion' }]
      }
      if (mode === 'search-deadline') {
        const { searchTurns } = await import('../../../src/retrieval/search.ts')
        job = task(expand('opaque source query'))
        // Real search now falls back before model entry; separate registered
        // nonnative work must still drain after that observer has returned.
        const observer = await searchTurns(store, {
          query: 'opaque source query',
          hybridDeadlineMs: 10,
        })
        assert.equal(observer.ok, true)
        observed.searchObserverReturned = true
      } else job = task(expand('opaque source query'))
      if (mode === 'nested-reject') await assert.rejects(job, /outer early reject/)
    } else if (mode === 'vector-retry' || mode === 'global-tokenizer') {
      seed()
      await assert.rejects(store.embed(), (e) => e.reason === 'unproved-lifetime')
      assert.equal(globalModel.globalGets, 0)
      assert.equal(models, 0)
      // Vendor insertEmbedding is lexical and bypasses this property. Assert native rows, not this fake fence.
      store.internal.insertEmbedding = () => {
        throw Error('property is not the vendor lexical insert')
      }
      if (mode === 'global-tokenizer')
        globalModel.tokenize = async () => {
          entered.resolve()
          await release.promise
          throw Error('tokenizer observer failed after entry')
        }
      deterministicLlm.embed = async () => {
        models++
        return { embedding: [0.25, 0.75] }
      }
      deterministicLlm.embedBatch = async () => {
        models++
        batches++
        entered.resolve()
        await inspectPending()
        await release.promise
        throw Error('batch fallback requested')
      }
      job = task(
        withStoreOpaqueActivity(store, 'nonnative-vendor-control', () =>
          vendor.generateEmbeddings({ ...store.internal, llm: deterministicLlm }),
        ),
      )
    } else throw Error('unknown mode')
    await prompt(entered.promise)
    p = await owner.run('independent control preview', () => preview())
    const pending = await owner.run('independent control', () =>
      privacy.commitOwnerPrivacy(owner, req(p), { timeoutMs: 750 }),
    )
    observed.beforeRelease = pending
    observed.cacheBefore = store.internal.db.prepare('SELECT count(*) AS n FROM llm_cache').get().n
    observed.vectorsBefore = store.internal.db
      .prepare('SELECT count(*) AS n FROM content_vectors')
      .get().n
    if (mode !== 'global-tokenizer') {
      inspect.resolve()
      await prompt(inspected.promise)
    }
    release.resolve()
    if (mode === 'global-tokenizer') await assert.rejects(job, /tokenizer observer failed/)
    else if (mode === 'nested-reject') await nested
    else await job
    const final = await owner.run('settle operation', () =>
      privacy.commitOwnerPrivacy(owner, req(p)),
    )
    observed.final = final
    observed.cacheAfter = store.internal.db.prepare('SELECT count(*) AS n FROM llm_cache').get().n
    observed.vectorsAfter = store.internal.db
      .prepare('SELECT count(*) AS n FROM content_vectors')
      .get().n
    assert.equal(
      pending.state,
      'pending',
      'changed barrier must wait for actual vendor post-await writes',
    )
    assert.equal(pending.durable, false)
    assert.equal(final.state, 'complete')
    if (mode === 'cache' || mode === 'nested-reject' || mode === 'search-deadline') {
      assert.equal(observed.cacheBefore, 0)
      assert.equal(observed.cacheAfter, 1)
    }
    if (mode === 'vector-retry') {
      assert.equal(observed.vectorsBefore, 0)
      assert.equal(observed.vectorsAfter, 1)
      assert.equal(batches, 1)
      assert.equal(models, 3)
      assert.equal(globalModel.globalTokens, 1)
    }
    if (mode === 'global-tokenizer') {
      assert.equal(models, 0)
      assert.equal(globalModel.globalTokens, 1)
      assert.equal(observed.vectorsAfter, 0)
    }
  }
} catch (e) {
  scenarioError = { name: e.name, message: e.message, stack: e.stack }
} finally {
  for (const g of gates) g.resolve()
  await Promise.allSettled(tasks)
  if (owner)
    try {
      await owner.close()
    } catch (e) {
      closeError = { code: e.code, message: e.message }
    }
}
const report = {
  mode,
  ok: !scenarioError,
  scenarioError,
  closeError,
  observed,
  models,
  global: {
    gets: globalModel.globalGets,
    tokens: globalModel.globalTokens,
    embeds: globalModel.globalEmbeds,
  },
  tripwires,
  handleCount: handles.length,
  openHandles: handles.filter((h) => h.fd !== -1).length,
  runtimePhase: owner?.status().phase,
  dbClosed: store?.internal.db.open === false,
}
if (process.send) {
  process.send(report)
  process.once('message', () => process.exit(0))
} else {
  console.log(JSON.stringify(report))
  process.exitCode = scenarioError ? 1 : 0
}
