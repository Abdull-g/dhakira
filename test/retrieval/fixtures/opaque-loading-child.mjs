import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'

const [mode, wallet] = process.argv.slice(2)
const handles = [],
  releases = [],
  jobs = []
let owner,
  store,
  scenarioError = null,
  closeError = null,
  beforeRead,
  afterRead
const observations = { loaderCalls: 0, providerCalls: 0, bindingCalls: 0, splitReads: 0 }
const delay = (ms) => new Promise((r) => setTimeout(r, ms))
function gate() {
  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })
  releases.push(resolve)
  return { promise, resolve }
}
async function until(f) {
  for (let i = 0; i < 500; i++) {
    if (f()) return
    await delay(10)
  }
  throw Error('bounded native condition')
}
function track(p) {
  const result = p.then(
    (value) => ({ ok: true, value }),
    (e) => ({ ok: false, message: e.message, code: e.code, reason: e.reason }),
  )
  jobs.push(result)
  return result
}
const open = fs.open.bind(fs)
fs.open = async (path, ...args) => {
  assert.ok(!String(path).includes('.wallet-runtime-lease'), 'no private lease IO')
  const h = await open(path, ...args),
    entry = { h, path: String(path) }
  handles.push(entry)
  const read = h.read.bind(h)
  h.read = async (...a) => {
    await beforeRead?.(entry)
    const result = await read(...a)
    if (entry.path.endsWith('.gguf')) observations.splitReads++
    await afterRead?.(entry)
    return result
  }
  return h
}
syncBuiltinESMExports()
registerHooks({
  resolve(s, c, next) {
    if (s === 'node-llama-cpp')
      return {
        url: new URL('./opaque-loading-provider.mjs', import.meta.url).href,
        shortCircuit: true,
      }
    return next(s, c)
  },
})
globalThis.__opaqueLoading = {
  getLlama() {
    observations.providerCalls++
    throw Error('UNEXPECTED_PROVIDER')
  },
  resolveModelFile() {
    throw Error('UNEXPECTED_RESOLVE')
  },
}
const { openWalletRuntime } = await import('../../../src/store/wallet-runtime.ts')
const { createWalletStore, withStoreOpaqueActivity } = await import(
  '../../../src/retrieval/store.ts'
)
const O = await import('../../../src/store/owner-privacy.ts')
const req = (p) => ({
  operationId: p.operationId,
  expectedRevision: p.expectedRevision,
  previewDigest: p.previewDigest,
  confirmation: 'apply',
})
async function preview() {
  return owner.run('preview', async () =>
    O.previewOwnerPrivacy(owner, {
      expectedRevision: (await O.readOwnerPrivacy(owner)).revision,
      change: { kind: 'set-paused', enabled: true },
    }),
  )
}
const held = (e) => e.code === 'OPAQUE_PRIVACY_HELD' && e.reason === 'unproved-lifetime'
function seed() {
  const body = 'Quartz synthetic native loader source',
    now = new Date().toISOString(),
    hash = createHash('sha256').update(body).digest('hex')
  store.internal.insertContent(hash, body, now)
  store.internal.insertDocument('memories', 'quartz.md', 'Quartz', hash, now, now)
}
try {
  await fs.mkdir(wallet)
  await fs.writeFile(join(wallet, 'config.yaml'), 'incognito: false\n')
  owner = await openWalletRuntime(wallet)
  assert.equal(owner.ownershipCapability().mode, 'file-nonce-only')
  const opened = await createWalletStore(wallet, { runtime: owner, modelsResident: false })
  assert.equal(opened.ok, true)
  store = opened.value
  if (mode.startsWith('split-')) {
    const first = join(wallet, 'synthetic-00001-of-00002.gguf'),
      second = join(wallet, 'synthetic-00002-of-00002.gguf')
    const valid = Buffer.alloc(32)
    valid.write('GGUF')
    valid.writeUInt32LE(3, 4)
    await fs.writeFile(first, mode.endsWith('reject') ? Buffer.from('BAD!') : valid)
    await fs.writeFile(second, Buffer.from('BAD!'))
    const entered = gate(),
      release = gate()
    beforeRead = async (e) => {
      if (e.path === first) await entered.promise
      if (e.path === second) {
        entered.resolve()
        await release.promise
      }
    }
    const { Llama } = await import('../../../node_modules/node-llama-cpp/dist/bindings/Llama.js')
    const fake = {
      gpu: false,
      cpuMathCores: 8,
      supportsMmap: false,
      _memoryLock: {},
      _ensureNotDisposed() {},
      _backendDisposeGuard: {
        createPreventDisposalHandle() {
          return { dispose() {} }
        },
      },
      _bindings: new Proxy(
        {},
        {
          get() {
            observations.bindingCalls++
            throw Error('FORBIDDEN_NATIVE_BINDING')
          },
        },
      ),
      loadModel(options) {
        observations.loaderCalls++
        return Llama.prototype.loadModel.call(this, options)
      },
      async dispose() {},
    }
    globalThis.__opaqueLoading.getLlama = async () => {
      observations.providerCalls++
      return fake
    }
    globalThis.__opaqueLoading.resolveModelFile = async () => first
    if (mode.includes('-vendor-')) {
      // Raw installed-loader hazard/control: NOT an owned privacy-safe path.
      const work = track(fake.loadModel({ modelPath: first }))
      let outer
      void work.then((v) => {
        outer = v
      })
      await entered.promise
      assert.ok(handles.some((e) => e.path === second && e.h.fd !== -1))
      if (mode.endsWith('reject')) {
        await until(() => outer !== undefined)
        assert.equal(outer.ok, false)
        assert.match(outer.message, /Invalid GGUF magic/)
      } else {
        await delay(50)
        assert.equal(outer, undefined, 'healthy first sibling must leave outer genuinely pending')
      }
      observations.siblingOpenBeforeRelease = true
      observations.outerSettledBeforeRelease = outer !== undefined
      const before = observations.splitReads
      release.resolve()
      assert.equal((await work).ok, false)
      await until(() => handles.filter((e) => e.path.endsWith('.gguf')).every((e) => e.h.fd === -1))
      assert.ok(observations.splitReads > before, 'actual late native read, not a promise flag')
      observations.lateNativeRead = true
      assert.equal(observations.loaderCalls, 1)
    } else {
      if (mode.includes('-public-')) seed()
      const p = await preview()
      const invoke = mode.includes('-public-')
        ? () => store.embed()
        : () => store.internal.llm.ensureEmbedModel()
      await assert.rejects(invoke(), held)
      assert.equal(observations.providerCalls, 0)
      assert.equal(observations.loaderCalls, 0)
      assert.equal(observations.splitReads, 0)
      assert.equal(handles.filter((e) => e.path.endsWith('.gguf')).length, 0)
      const receipt = await owner.run('commit', () => O.commitOwnerPrivacy(owner, req(p)))
      assert.equal(receipt.state, 'complete')
      assert.equal(receipt.durable, true)
      observations.heldBeforeLoader = true
    }
  } else if (mode === 'representative-guards') {
    let rawCalls = 0
    const llm = store.internal.llm
    for (const key of [
      'ensureLlama',
      'resolveModel',
      'ensureEmbedModel',
      'ensureEmbedContexts',
      'ensureEmbedContext',
      'ensureGenerateModel',
      'ensureRerankModel',
      'ensureRerankContexts',
      'embed',
      'embedBatch',
      'generate',
      'tokenize',
      'countTokens',
      'detokenize',
      'expandQuery',
      'rerank',
      'modelExists',
      'getDeviceInfo',
      'computeParallelism',
      'threadsPerContext',
    ]) {
      // Exercise the real installed method first, then a raw-this replacement.
      await assert.rejects(llm[key]('canary', []), held)
      // A replacement that would re-enter through raw this is still not authority.
      llm[key] = async function () {
        rawCalls++
        return this.ensureEmbedModel()
      }
      await assert.rejects(llm[key]('canary', []), held)
    }
    assert.equal(rawCalls, 0)
    seed()
    let count = 0
    for (const call of [
      () => store.embed(),
      () => store.embed({ force: true }),
      () => store.search({ query: 'quartz' }),
      () => store.searchVector('quartz'),
      () => store.expandQuery('quartz'),
      () => store.internal.searchVec('quartz'),
      () => store.internal.expandQuery('quartz'),
      () => store.internal.rerank('quartz', []),
    ]) {
      await assert.rejects(call(), held)
      count++
    }
    assert.equal(observations.providerCalls, 0)
    assert.equal((await store.searchLex('quartz')).length, 1)
    observations.heldRoutes = count + 20
    observations.realAndReplacementModelGuards = 40
  } else if (mode === 'empty-lexical') {
    assert.deepEqual(await store.embed(), {
      docsProcessed: 0,
      chunksEmbedded: 0,
      errors: 0,
      durationMs: 0,
    })
    await assert.rejects(store.embed({ force: true }), held)
    await fs.writeFile(join(wallet, 'memories', 'healthy.md'), '# Quartz\nHealthy lexical source.')
    assert.equal((await store.update({ collections: ['memories'] })).indexed, 1)
    assert.equal((await store.searchLex('quartz')).length, 1)
    assert.equal(observations.providerCalls, 0)
    observations.lexicalProgress = true
  } else if (mode === 'entered-drain' || mode === 'entered-retained') {
    const entered = gate(),
      release = gate(),
      p = await preview()
    const work = track(
      withStoreOpaqueActivity(store, 'registered-source-native', async () => {
        const h = await fs.open(join(wallet, 'source-owned.bin'), 'wx')
        try {
          await h.writeFile('synthetic owned bytes')
          await h.sync()
          entered.resolve()
          await release.promise
          store.internal.setCachedResult('source-owned', 'settled')
        } finally {
          await h.close()
        }
      }),
    )
    await entered.promise
    const noChange = await owner.run('no-op control', async () => {
      const n = await O.previewOwnerPrivacy(owner, {
        expectedRevision: p.expectedRevision,
        change: { kind: 'set-paused', enabled: false },
      })
      return O.commitOwnerPrivacy(owner, req(n), { timeoutMs: 200 })
    })
    assert.equal(noChange.state, 'complete')
    assert.equal(noChange.changed, false)
    assert.equal(noChange.toRevision, p.expectedRevision)
    assert.ok(handles.some((e) => e.path.endsWith('source-owned.bin') && e.h.fd !== -1))
    observations.noopWhileNativePending = true
    const receipt = await owner.run('commit', () =>
      O.commitOwnerPrivacy(owner, req(p), { timeoutMs: 30 }),
    )
    assert.equal(receipt.state, 'pending')
    assert.equal(receipt.durable, false)
    assert.equal(store.internal.getCachedResult('source-owned'), null)
    release.resolve()
    assert.equal((await work).ok, true)
    assert.equal(store.internal.getCachedResult('source-owned'), 'settled')
    assert.equal(
      (await owner.run('commit', () => O.commitOwnerPrivacy(owner, req(p)))).state,
      'complete',
    )
    observations.enteredDrained = true
    if (mode === 'entered-retained') {
      // Actual native FD held by a deterministic disposal stand-in. QMD's real
      // dispose resolves/clears its fields, but cannot prove this FD closed.
      const h = await fs.open(join(wallet, 'native-retained.bin'), 'wx')
      await h.writeFile('native-retention-control')
      store.internal.llm.llama = {
        async dispose() {
          observations.disposalResolved = true
        },
      }
      observations.retainedFD = h.fd
    }
  } else throw Error('unknown mode')
  assert.equal(observations.bindingCalls, 0)
} catch (e) {
  scenarioError = { message: e.message, stack: e.stack }
} finally {
  for (const release of releases) release()
  await Promise.all(jobs)
  beforeRead = undefined
  afterRead = undefined
  await until(() =>
    handles.filter((e) => e.path.endsWith('.gguf')).every((e) => e.h.fd === -1),
  ).catch((e) => {
    scenarioError ??= { message: e.message }
  })
  try {
    await owner?.close({ timeoutMs: 3000 })
  } catch (e) {
    closeError = { code: e.code, message: e.message }
  }
}
const result = {
  mode,
  scenarioError,
  closeError,
  observations,
  handles: handles.length,
  openHandles: handles.filter((e) => e.h.fd !== -1).map((e) => ({ path: e.path, fd: e.h.fd })),
  ownerPhase: owner?.status().phase,
  databaseClosed: store ? !store.internal.db.open : null,
}
process.send(result)
await new Promise((r) => process.once('message', r))
process.disconnect()
// Explicit owning-process exit closes the deliberately retained native descriptor.
process.exit(scenarioError ? 1 : 0)
