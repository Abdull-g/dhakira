import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'

const [mode, wallet] = process.argv.slice(2)
const handles = [],
  jobs = [],
  releases = [],
  restores = []
const observations = {}
let hook = {},
  owner,
  store,
  scenarioError = null,
  closeError = null
const native = { open: fs.open, rename: fs.rename, link: fs.link, realpath: fs.realpath }
function protect(path) {
  assert.ok(!String(path).includes('.wallet-runtime-lease'), 'private namespace forbidden')
}
fs.open = async (path, ...args) => {
  protect(path)
  const h = await native.open(path, ...args)
  const entry = { path: String(path), h }
  handles.push(entry)
  for (const method of ['read', 'readFile', 'write', 'writeFile', 'sync', 'close']) {
    const original = h[method].bind(h)
    h[method] = async (...a) => {
      await hook.before?.(method, entry)
      const value = await original(...a)
      await hook.after?.(method, entry)
      return value
    }
  }
  return h
}
for (const name of ['rename', 'link'])
  fs[name] = async (a, b) => {
    protect(a)
    protect(b)
    const result = await native[name](a, b)
    await hook[name]?.(String(a), String(b))
    return result
  }
fs.realpath = async (...args) => {
  const value = await native.realpath(...args)
  await hook.realpath?.(String(args[0]))
  return value
}
syncBuiltinESMExports()
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'node-llama-cpp')
      return {
        url: new URL('./automatic-privacy-owner-close-provider.mjs', import.meta.url).href,
        shortCircuit: true,
      }
    return next(specifier, context)
  },
})
const imp = (name) => import(new URL('../../../src/' + name + '.ts', import.meta.url))
const P = await imp('store/automatic-privacy'),
  O = await imp('store/owner-privacy')
const R = await imp('store/wallet-runtime'),
  W = await imp('store/wallet-lock')
const H = await imp('harness/harness'),
  E = await imp('extraction/runner')
const S = await imp('extraction/session-reconstructor'),
  C = await imp('capture/commit')
const CP = await imp('capture/privacy'),
  F = await imp('store/fact-repository')
const Q = await imp('retrieval/store'),
  D = await imp('config/defaults')
const X = await imp('extraction/external-extractor'),
  LC = await imp('extraction/local-extractor')
const binding = {
  purpose: 'processing',
  scope: {
    projectId: 'explicit:alpha',
    projectSource: 'explicit',
    tool: 'claude-code',
    nativeSessionId: 'session-A',
  },
}
function gate() {
  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })
  releases.push(resolve)
  return { promise, resolve }
}
function track(promise) {
  const settled = promise.then(
    (value) => ({ ok: true, value }),
    (e) => ({ ok: false, error: e }),
  )
  jobs.push(settled)
  return settled
}
async function bounded(promise) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('fixture gate deadline')), 12000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
const hash = (text) => createHash('sha256').update(text).digest('hex')
const run = (work) => owner.run('owner-close-regression', work)
const processing = (work) => P.withProcessingActivity(wallet, work, owner)
async function change(change) {
  return run(async () => {
    const current = await O.readOwnerPrivacy(owner)
    const preview = await O.previewOwnerPrivacy(owner, {
      expectedRevision: current.revision,
      change,
    })
    return O.commitOwnerPrivacy(owner, {
      operationId: preview.operationId,
      previewDigest: preview.previewDigest,
      expectedRevision: preview.expectedRevision,
      confirmation: 'apply',
    })
  })
}
async function enroll() {
  assert.equal(
    (await change({ kind: 'exclude-project', projectId: 'explicit:excluded' })).state,
    'complete',
  )
}
async function cutoff(kind) {
  if (kind === 'pause')
    assert.equal((await change({ kind: 'set-paused', enabled: true })).state, 'complete')
  else if (kind === 'config-failure') {
    await fs.writeFile(join(wallet, 'config.yaml'), 'incognito: [\n')
    assert.notEqual((await run(() => O.readOwnerPrivacy(owner))).effective.processing, 'allowed')
  } else if (kind === 'drain') owner.beginDrain()
  else if (kind === 'shutdown') track(owner.createShutdownRequest(() => owner.close())())
  else track(owner.close())
  if (!['pause', 'config-failure'].includes(kind)) assert.equal(owner.status().phase, 'draining')
}
async function capture() {
  return run(async () => {
    const id = 'conv_' + hash(mode).slice(0, 32),
      eventId = 'event_' + hash(mode)
    const raw = [
      '---',
      'id: ' + id,
      'tool: claude-code',
      'provider: hook',
      'model: synthetic',
      'timestamp: 2026-10-09T00:00:00.000Z',
      'projectId: explicit:alpha',
      'sessionId: session-A',
      'sourceSessionId: session-A',
      'incognito: false',
      'captureLedger: 1',
      'eventId: ' + eventId,
      '---',
      ...Array.from(
        { length: 2 },
        () =>
          '## User\nSynthetic project decision: PostgreSQL for durable events.\n\n## Assistant\nRecord the decision and its synthetic reasoning.\n',
      ),
    ].join('\n')
    const snapshot = await CP.observeCapturePrivacy(wallet)
    const plan = C.createCapturePlan({
      schemaVersion: 1,
      eventId,
      requestDigest: hash('request-' + mode),
      tool: 'claude-code',
      projectId: 'explicit:alpha',
      timestamp: '2026-10-09T00:00:00.000Z',
      sourceSessionId: 'session-A',
      policyRevision: snapshot.revision,
      intent: { index: false, extract: true },
      outputs: [{ kind: 'archive', id, path: 'conversations/events/' + id + '.md', content: raw }],
    })
    const privacy = await CP.admitCapturePrivacy(wallet, CP.captureScope(plan), { snapshot })
    const prepared = await C.prepareCapturePlan(wallet, plan, {
      authorize: async () => {},
      privacy,
    })
    assert.equal(prepared.ok, true)
    const committed = await C.commitCapturePlan(wallet, prepared.value.plan, {
      authorize: async () => {},
      privacy,
    })
    assert.equal(committed.ok, true)
    return { id, raw, path: join(wallet, 'conversations/events/' + id + '.md') }
  })
}
async function stamp() {
  return (await run(() => S.reconstructSessions(wallet)))[0].processingPrivacy
}
async function journals() {
  try {
    return await Promise.all(
      (await fs.readdir(join(wallet, '.extraction-journal')))
        .filter((name) => name.endsWith('.json'))
        .map(async (name) =>
          JSON.parse(await fs.readFile(join(wallet, '.extraction-journal', name), 'utf8')),
        ),
    )
  } catch (e) {
    if (e.code === 'ENOENT') return []
    throw e
  }
}
async function newStore() {
  const result = await Q.createWalletStore(wallet, { runtime: owner, modelsResident: false })
  assert.equal(result.ok, true)
  store = result.value
}
function response(prompt) {
  if (prompt.startsWith('You are an AI memory extraction'))
    return {
      facts: [
        { text: 'Synthetic PostgreSQL durable choice', category: 'CONTEXT', confidence: 'HIGH' },
      ],
      summary_update: 'CURRENT SYNTHETIC SUMMARY',
    }
  return { score: 0.7, tier: 'standard', reason: 'synthetic' }
}
async function harnessScenario() {
  const kind = mode.slice('harness-'.length)
  const healthy = ['healthy', 'nonwallet'].includes(kind)
  if (kind !== 'nonwallet') {
    await enroll()
    await capture()
  }
  const source = kind !== 'nonwallet' ? await stamp() : undefined
  const entered = gate(),
    release = gate()
  let calls = 0,
    floors = 0
  const harness = new H.ModelHarness({
    generate: async () => {
      calls++
      entered.resolve()
      if (!healthy) await release.promise
      return { text: 'invalid-json', constrained: true }
    },
    supportsConstraint: () => true,
  })
  const work = () =>
    harness.run(
      {
        name: 'owner-close',
        schema: { jsonSchema: {}, validate: () => null },
        floor: () => {
          floors++
          return 'synthetic floor'
        },
      },
      'synthetic',
    )
  const pending = track(
    kind === 'nonwallet'
      ? work()
      : processing(() =>
          P.withProcessingSources(wallet, source, () => W.withWalletWriteLock(wallet, work)),
        ),
  )
  if (!healthy) {
    await bounded(entered.promise)
    await cutoff(kind)
    release.resolve()
  }
  const result = await bounded(pending)
  Object.assign(observations, { calls, floors, result })
  assert.equal(result.ok, healthy)
  assert.equal(calls, healthy ? 2 : 1)
  assert.equal(floors, healthy ? 1 : 0)
}
async function runnerScenario() {
  const kind = mode.slice('runner-'.length)
  await newStore()
  if (!['legacy', 'optional-close'].includes(kind)) await enroll()
  const source = await capture()
  const entered = gate(),
    release = gate()
  const isEntered = kind.startsWith('entered-') || kind === 'optional-close',
    healthy = ['healthy', 'legacy'].includes(kind)
  let calls = 0,
    hit = false
  X.ExternalLLMExtractor.prototype.extract = async (messages) => {
    const prompt = messages.map((x) => x.content).join('\n')
    calls++
    if (!healthy && !isEntered && calls === 1) {
      entered.resolve()
      await release.promise
    }
    return {
      ok: true,
      value: { choices: [{ message: { content: JSON.stringify(response(prompt)) } }] },
    }
  }
  if (isEntered) {
    const intercept = async (_, path) => {
      if (hit) return
      let matches = kind === 'entered-canonical' && path.includes('/memories/')
      if (path.includes('/.extraction-journal/')) {
        const j = JSON.parse(await fs.readFile(path, 'utf8'))
        matches ||= kind === 'entered-ack' && j.actions?.[0]?.applied && !j.completedAt
        matches ||= kind === 'entered-completion' && !!j.completedAt
        matches ||= kind === 'optional-close' && !!j.derivedFollowUp?.baseRefreshedAt
      }
      matches ||= kind === 'entered-checkpoint' && path.endsWith('/.extraction-state.json')
      if (matches) {
        hit = true
        entered.resolve()
        await release.promise
      }
    }
    hook = { link: intercept, rename: intercept }
  }
  const config = {
    ...D.getDefaults().extraction,
    apiKey: 'synthetic-key',
    baseUrl: 'http://127.0.0.1:1',
    model: 'synthetic',
    consolidate: false,
  }
  const pending = track(E.runExtraction(wallet, store, config))
  if (!healthy) {
    await bounded(entered.promise)
    await cutoff(kind === 'pause' ? 'pause' : 'close')
    release.resolve()
  }
  const result = await bounded(pending)
  hook = {}
  const rows = await new F.FactRepository(wallet).list(),
    js = await journals(),
    state = await E.readExtractionState(wallet)
  Object.assign(observations, {
    result,
    calls,
    hit,
    facts: rows.map((r) => ({ id: r.id, active: r.active })),
    journals: js,
    state,
  })
  assert.equal(
    await fs.readFile(source.path, 'utf8'),
    source.raw,
    'source bytes must not be restamped',
  )
  if (healthy) {
    assert.equal(result.ok && result.value.ok, true)
    assert.equal(rows.length, 1)
    assert.ok(js[0].completedAt)
    assert.equal(js[0].actions[0].applied, true)
    assert.ok(
      (kind === 'legacy' ? state : state.processingCurrent).processedConversationIds.includes(
        source.id,
      ),
    )
  } else if (kind === 'optional-close') {
    assert.equal(hit, true)
    assert.equal(
      result.ok && result.value.ok,
      true,
      'completed canonical receipt must survive optional cutoff',
    )
    assert.equal(result.value.value.conversationsProcessed, 1)
    assert.equal(result.value.value.memoriesCreated, 1)
    assert.equal(result.value.value.processingHeld, 'privacy-unavailable')
    assert.equal(result.value.value.derivedRefreshPending, true)
    assert.equal(result.value.value.forget, undefined)
    assert.equal(rows.length, 1)
    assert.ok(js[0].completedAt)
    assert.ok(state.processedConversationIds.includes(source.id))
  } else if (!isEntered) {
    assert.equal(calls, 1, 'no new salience call after drain')
    assert.equal(result.ok && result.value.ok, false)
    assert.equal(rows.length, 0)
    assert.equal(js.length, 0)
    assert.equal(state.processingCurrent, undefined)
  } else {
    assert.equal(hit, true)
    assert.equal(rows.length, 1)
    assert.equal(js.length, 1)
    assert.equal(js[0].actions[0].applied, kind !== 'entered-canonical')
    assert.equal(!!js[0].completedAt, ['entered-completion', 'entered-checkpoint'].includes(kind))
    if (kind === 'entered-checkpoint')
      assert.ok(state.processingCurrent.processedConversationIds.includes(source.id))
    else assert.equal(state.processingCurrent, undefined, 'no new checkpoint after drain')
  }
}
async function localScenario() {
  const parts = mode.split('-'),
    stage = parts[1],
    kind = parts[2] ?? 'healthy'
  await enroll()
  await capture()
  const source = await stamp(),
    entered = gate(),
    release = gate(),
    calls = {}
  const step = async (name, value) => {
    calls[name] = (calls[name] ?? 0) + 1
    if (name === stage) {
      entered.resolve()
      await release.promise
    }
    return value
  }
  const context = {
    contextSize: 4096,
    getSequence: () => ({}),
    dispose: () => step('contextDispose'),
  }
  const model = {
    createContext: () => step('createContext', context),
    dispose: () => step('modelDispose'),
  }
  const llama = {
    gpu: true,
    loadModel: () => step('loadModel', model),
    createGrammarForJsonSchema: () => step('grammar', {}),
    dispose: () => step('llamaDispose'),
  }
  globalThis.__ownerCloseProvider = {
    getLlama: () => step('getLlama', llama),
    resolveModelFile: () => step('resolveModelFile', 'synthetic-model'),
    session: () => {
      calls.session = (calls.session ?? 0) + 1
    },
    prompt: () => step('prompt', '{"value":"synthetic"}'),
  }
  const extractor = new LC.LocalLLMExtractor({ inactivityTimeoutMs: 0 })
  try {
    const pending = track(
      processing(() =>
        P.withProcessingSources(wallet, source, () =>
          extractor.generate('synthetic', { jsonSchema: { type: 'object' } }),
        ),
      ),
    )
    if (kind !== 'healthy') {
      await bounded(entered.promise)
      await cutoff(kind)
      release.resolve()
    }
    const result = await bounded(pending)
    Object.assign(observations, { calls, result })
    assert.equal(result.ok, kind === 'healthy')
    if (stage === 'getLlama') assert.equal(calls.resolveModelFile, undefined)
    if (stage === 'resolveModelFile') assert.equal(calls.loadModel, undefined)
    if (stage === 'loadModel') assert.equal(calls.createContext, undefined)
    if (stage === 'grammar') {
      assert.equal(calls.prompt, undefined)
      assert.equal(calls.contextDispose, 1)
    }
    if (stage === 'createContext') {
      assert.equal(calls.prompt, undefined)
      assert.equal(calls.contextDispose, 1)
    }
    if (stage === 'prompt' || kind === 'healthy') assert.equal(calls.contextDispose, 1)
    if (kind === 'healthy') {
      assert.equal(calls.prompt, 1)
      assert.equal(calls.grammar, 1)
    }
  } finally {
    release.resolve()
    await Promise.all(jobs)
    await extractor.dispose()
  }
}

async function consolidationScenario() {
  await newStore()
  const CO = await imp('store/consolidate')
  for (const [id, text] of [
    ['mem_a1', 'Synthetic duplicate alpha'],
    ['mem_a2', 'Synthetic duplicate alpha'],
    ['mem_b1', 'Synthetic duplicate beta'],
    ['mem_b2', 'Synthetic duplicate beta'],
  ]) {
    const content = E.buildMemoryContent({
      id,
      text,
      category: 'CONTEXT',
      confidence: 'HIGH',
      salienceScore: 0.7,
      salienceTier: 'standard',
      source: 'synthetic',
      projectId: 'explicit:alpha',
      createdAt: new Date('2026-10-08'),
      validFrom: new Date('2026-10-08'),
      invalidatedAt: null,
      expiresAt: null,
    })
    await run(() => new F.FactRepository(wallet).create(id, content))
  }
  const memories = await CO.loadActiveMemories(wallet)
  const decisions = ['a', 'b'].map((key) => {
    const cluster = memories.filter((m) => m.id.startsWith('mem_' + key))
    return {
      cluster,
      decision: { action: 'MERGE', text: cluster[0].body, category: cluster[0].category },
    }
  })
  const entered = gate(),
    release = gate()
  let hit = false,
    updates = 0
  hook.rename = async (_, path) => {
    if (!hit && path.endsWith('/memories/mem_a1.md')) {
      hit = true
      entered.resolve()
      await release.promise
    }
  }
  const countedStore = new Proxy(store, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver)
      if (key === 'update')
        return (...args) => {
          updates++
          return value(...args)
        }
      return value
    },
  })
  const pending = track(
    run(() =>
      CO.applyConsolidation(
        wallet,
        countedStore,
        decisions,
        new H.ModelHarness({
          generate: async () => {
            throw new Error('unexpected model')
          },
          supportsConstraint: () => false,
        }),
      ),
    ),
  )
  await bounded(entered.promise)
  await cutoff('close')
  release.resolve()
  const result = await bounded(pending)
  hook = {}
  const rows = await new F.FactRepository(wallet).list()
  Object.assign(observations, {
    result,
    updates,
    hit,
    facts: rows.map((r) => ({ id: r.id, active: r.active })),
  })
  assert.equal(result.ok, true)
  const stats = result.value
  assert.equal(stats.replacementsPersisted, 1)
  assert.ok(stats.sourcesSuperseded >= 1, 'entered canonical retirements remain reported')
  assert.equal(stats.heldClusters, 1)
  assert.equal(stats.processingHeld, 'privacy-unavailable')
  assert.equal(stats.reindexNeeded, true)
  assert.equal(stats.reindexAttempted, false)
  assert.equal(updates, 0)
  assert.equal(
    rows.filter((r) => r.id.startsWith('mem_b')).every((r) => r.active),
    true,
  )
}

function wrapOwnedAt(target, entered, release) {
  const original = owner.assertOwned.bind(owner)
  let calls = 0
  owner.assertOwned = async () => {
    await original()
    calls++
    if (calls === target) {
      entered.resolve()
      await release.promise
    }
  }
  restores.push(() => {
    owner.assertOwned = original
  })
  return () => calls
}
async function assertCoreUnpoisoned(old) {
  // Retained runtime activity is intentional. Processing admission is narrower.
  O.assertOwnerPrivacyTicket(owner, old, binding)
  assert.equal((await O.readOwnerPrivacy(owner)).effective.processing, 'allowed')
  await O.admitOwnerPrivacy(owner, binding)
}
async function admissionScenario() {
  const entered = gate(),
    release = gate()
  let callbacks = 0
  if (mode === 'root-admission-await') {
    // Cut while an actual config FileHandle read is completing, before frame creation.
    let hit = false
    hook.after = async (method, entry) => {
      if (!hit && method === 'read' && entry.path === join(wallet, 'config.yaml')) {
        hit = true
        entered.resolve()
        await release.promise
      }
    }
    const pending = track(
      processing(async () => {
        callbacks++
      }),
    )
    await bounded(entered.promise)
    await cutoff('close')
    release.resolve()
    const result = await bounded(pending)
    Object.assign(observations, { callbacks, result, hit })
    assert.equal(result.ok, false)
    assert.equal(callbacks, 0)
    return
  }
  if (mode === 'fresh-frame-drain') {
    await run(async () => {
      owner.beginDrain()
      await assert.rejects(
        () =>
          processing(async () => {
            callbacks++
          }),
        P.ProcessingHeldError,
      )
    })
    assert.equal(callbacks, 0)
    return
  }
  if (mode === 'expired-frame') {
    let late
    await processing(async () => {
      late = track(release.promise.then(() => P.assertProcessingPrivacy(true)))
    })
    release.resolve()
    const result = await late
    assert.equal(result.ok, false)
    assert.ok(result.error instanceof P.ProcessingHeldError)
    return
  }
  const sourceMode = mode.startsWith('sources-')
  if (sourceMode) {
    await enroll()
    await capture()
  }
  const source = sourceMode ? await stamp() : undefined
  const pending = track(
    processing(async () => {
      const old = await O.admitOwnerPrivacy(owner, binding)
      if (mode === 'nested-drain') {
        owner.beginDrain()
        await assert.rejects(
          () =>
            processing(async () => {
              callbacks++
            }),
          P.ProcessingHeldError,
        )
        await assertCoreUnpoisoned(old)
        return
      }
      if (mode === 'effect-queued-lock') {
        await W.withWalletWriteLock(wallet, async () => {
          const blockerEntered = gate()
          const blocker = track(
            W.withWalletWriteLock(wallet, async () => {
              blockerEntered.resolve()
              await release.promise
            }),
          )
          await blockerEntered.promise
          const original = owner.assertWallet.bind(owner)
          owner.assertWallet = async (...args) => {
            await original(...args)
            // The next native realpath is this request's fact-lock walletRoot. Its
            // resolved microtasks reserve the queued sibling before setImmediate.
            hook.realpath = async (path) => {
              if (path !== wallet) return
              hook.realpath = undefined
              observations.queueRootValidated = true
              setImmediate(entered.resolve)
            }
          }
          restores.push(() => {
            owner.assertWallet = original
          })
          const effect = track(
            P.withProcessingEffect(wallet, async () => {
              callbacks++
            }),
          )
          await bounded(effect)
          await blocker
          assert.equal((await effect).ok, false)
        })
      } else {
        const target = mode === 'effect-permit-await' ? 3 : 1
        let calls
        if (mode === 'sources-final-admission') {
          let closes = 0
          hook.after = async (method, entry) => {
            if (
              method === 'close' &&
              entry.path === join(wallet, 'config.yaml') &&
              ++closes === 2
            ) {
              observations.finalSourceAdmission = true
              entered.resolve()
              await release.promise
            }
          }
        } else calls = wrapOwnedAt(target, entered, release)
        const result = await track(
          sourceMode
            ? P.withProcessingSources(wallet, source, async () => {
                callbacks++
              })
            : mode === 'nested-wallet-await'
              ? processing(async () => {
                  callbacks++
                })
              : P.withProcessingEffect(wallet, async () => {
                  callbacks++
                }),
        )
        observations.ownedCallsAtDenial = calls?.()
        observations.result = result
        assert.equal(result.ok, false)
        assert.ok(result.error instanceof P.ProcessingHeldError)
      }
      assert.equal(callbacks, 0)
      await assertCoreUnpoisoned(old)
      observations.coreUnpoisoned = true
    }),
  )
  if (mode !== 'nested-drain') {
    await bounded(entered.promise)
    await cutoff('close')
    release.resolve()
  }
  const result = await bounded(pending)
  Object.assign(observations, { callbacks, outer: result })
  assert.equal(result.ok, true, result.error?.stack)
}
async function enteredEffectScenario() {
  const entered = gate(),
    release = gate()
  const failure = new Error('synthetic failure after real native publication')
  const path = join(wallet, 'entered.txt')
  const pending = track(
    processing(async () => {
      const old = await O.admitOwnerPrivacy(owner, binding)
      if (mode === 'effect-validation') {
        const result = await P.withProcessingEffect(wallet, async () => ({
          ok: false,
          code: 'validation-only',
        }))
        assert.deepEqual(result, { ok: false, code: 'validation-only' })
        await assertCoreUnpoisoned(old)
        return
      }
      const result = await track(
        P.withProcessingEffect(wallet, async () => {
          const h = await fs.open(path, 'wx', 0o600)
          try {
            await h.writeFile('actual entered native bytes')
            await h.sync()
            entered.resolve()
            await release.promise
            if (mode === 'effect-entered-failure') throw failure
            return { published: true, bytes: 27 }
          } finally {
            await h.close()
          }
        }),
      )
      observations.result = result
      assert.equal(await fs.readFile(path, 'utf8'), 'actual entered native bytes')
      if (mode === 'effect-entered-failure') {
        assert.equal(result.error, failure, 'preserve original error after sticky latch')
        assert.throws(() => O.assertOwnerPrivacyTicket(owner, old, binding))
        await assert.rejects(() => O.admitOwnerPrivacy(owner, binding))
        assert.notEqual((await O.readOwnerPrivacy(owner)).effective.processing, 'allowed')
      } else {
        assert.deepEqual(
          result,
          { ok: true, value: { published: true, bytes: 27 } },
          'entered receipt must survive owner drain',
        )
        await assertCoreUnpoisoned(old)
      }
      let later = 0
      await assert.rejects(() =>
        P.withProcessingEffect(wallet, async () => {
          later++
        }),
      )
      assert.equal(later, 0)
    }),
  )
  if (mode !== 'effect-validation') {
    await bounded(entered.promise)
    const closing = track(owner.close())
    let closed = false
    void closing.then(() => {
      closed = true
    })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(closed, false, 'owner must drain entered native resource')
    release.resolve()
  }
  const result = await bounded(pending)
  assert.equal(result.ok, true, result.error?.stack)
}

try {
  await fs.mkdir(wallet)
  await fs.writeFile(join(wallet, 'config.yaml'), 'incognito: false\n')
  owner = await R.openWalletRuntime(wallet)
  assert.equal(owner.ownershipCapability().mode, 'file-nonce-only')
  if (mode.startsWith('harness-')) await harnessScenario()
  else if (mode.startsWith('runner-')) await runnerScenario()
  else if (mode.startsWith('local-')) await localScenario()
  else if (mode === 'consolidation-entered-close') await consolidationScenario()
  else if (['effect-entered', 'effect-entered-failure', 'effect-validation'].includes(mode))
    await enteredEffectScenario()
  else await admissionScenario()
} catch (e) {
  scenarioError = { message: e.message, stack: e.stack }
} finally {
  hook = {}
  for (const release of releases) release()
  for (const restore of restores) restore()
  await Promise.all(jobs)
  try {
    await owner?.close({ timeoutMs: 3000 })
  } catch (e) {
    closeError = { code: e.code, message: e.message, stack: e.stack }
  }
}
process.send({
  mode,
  scenarioError,
  closeError,
  observations,
  handles: handles.length,
  openHandles: handles.filter((x) => x.h.fd !== -1).length,
  ownerPhase: owner?.status().phase,
  databaseClosed: store ? !store.internal.db.open : null,
})
await new Promise((resolve) => process.once('message', resolve))
process.disconnect()
