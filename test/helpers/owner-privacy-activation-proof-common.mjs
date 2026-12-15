import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { join } from 'node:path'
import observer from './owner-privacy-activation-proof-resources.cjs'
export { assert, fs, join, observer }
export const { root, hooks, event } = observer
for (const name of [
  'store/owner-privacy.ts',
  'store/wallet-runtime.ts',
  'store/owner-privacy-mirror.ts',
  'config/defaults.ts',
  'retrieval/store.ts',
])
  observer.recordModule(
    new URL('../../src/' + name, import.meta.url).pathname,
    'explicit ESM import used by native fixture',
  )
export const core = await import('../../src/store/owner-privacy.ts')
export const runtime = await import('../../src/store/wallet-runtime.ts')
export const mirror = await import('../../src/store/owner-privacy-mirror.ts')
export const { getDefaults } = await import('../../src/config/defaults.ts')
export const { createWalletStore } = await import('../../src/retrieval/store.ts')
/** @typedef {import("../../src/store/wallet-runtime.ts").WalletRuntime} Owner */
/** @typedef {import("../../src/store/owner-privacy.ts").PrivacyPreview} Preview */
/** @typedef {import("../../src/store/owner-privacy.ts").PrivacyChange} Change */
/** @type {Array<{promise:Promise<void>,resolve:()=>void}>} */
export const releases = []
export function gate() {
  /** @type {(()=>void)|undefined} */ let resolve
  const promise = /** @type {Promise<void>} */ (
    new Promise((r) => {
      resolve = r
    })
  )
  const g = { promise, resolve: /** @type {()=>void} */ (/** @type {unknown} */ (resolve)) }
  releases.push(g)
  return g
}
/** @template T @param {Promise<T>} task @param {string} [label] @param {number} [ms] @returns {Promise<T>} */
export async function bounded(task, label = 'bounded task', ms = 5000) {
  let timer
  try {
    return await Promise.race([
      task,
      /** @type {Promise<never>} */ (
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error('UNEXPLAINED_DEADLINE ' + label)), ms)
        })
      ),
    ])
  } finally {
    clearTimeout(timer)
  }
}
/** @param {Preview} p @returns {import("../../src/store/owner-privacy.ts").PrivacyCommitRequest} */
export const commitRequest = (p) => ({
  operationId: p.operationId,
  previewDigest: p.previewDigest,
  expectedRevision: p.expectedRevision,
  confirmation: 'apply',
})
/** @param {Owner} owner @param {Change} change */
export async function preview(owner, change) {
  const s = await core.readOwnerPrivacy(owner)
  return core.previewOwnerPrivacy(owner, {
    expectedRevision: /** @type {string} */ (s.revision),
    change,
  })
}
/** @param {Owner} owner @param {boolean} enabled */
export async function set(owner, enabled) {
  const p = await preview(owner, { kind: 'set-paused', enabled })
  return core.commitOwnerPrivacy(owner, commitRequest(p))
}
/** @type {import("../../src/store/owner-privacy.ts").PrivacyAdmissionRequest} */
export const binding = {
  purpose: 'processing',
  scope: {
    projectId: 'explicit:proof',
    projectSource: 'explicit',
    tool: 'proof',
    nativeSessionId: 'synthetic',
  },
}
export async function fixture(label, paused = false, withStore = true) {
  const wallet = join(root, label)
  await fs.mkdir(wallet)
  await fs.writeFile(
    join(wallet, 'config.yaml'),
    '# synthetic preserved\nincognito: ' + paused + '\n',
  )
  const owner = await runtime.openWalletRuntime(wallet)
  observer.owners.add(owner)
  const config = getDefaults()
  config.walletDir = wallet
  config.retrieval.modelsResident = false
  config.extraction.model = ''
  config.extraction.apiKey = ''
  config.extraction.baseUrl = 'http://127.0.0.1:1'
  await owner.run('proof:binding', () => mirror.bindOwnerPrivacyMirror(config, owner))
  let store
  if (withStore) {
    const result = await createWalletStore(wallet, { runtime: owner, modelsResident: false })
    assert(result.ok, /** @type {{error?:{message:string}}} */ (result).error?.message)
    store = result.value
    observer.dbs.add(store.internal.db)
    assert.equal(
      /** @type {{llama:unknown}} */ (/** @type {unknown} */ (store.internal.llm)).llama,
      null,
    )
  }
  return { wallet, owner, config, store }
}
// Metadata-only bounded observer: root-settled events omit nested commit settlement.
export async function idle(owner) {
  const deadline = Date.now() + 5000
  while (owner.status().pending.length) {
    if (Date.now() >= deadline) throw Error('UNEXPLAINED_DEADLINE owner idle metadata')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  event('owner-idle-observed', { wallet: owner.walletDir })
}
export async function closed(f) {
  await bounded(f.owner.close(), 'owner actual close')
  assert.equal(f.owner.status().phase, 'closed')
  if (f.store)
    assert.equal(
      /** @type {{open:boolean}} */ (/** @type {unknown} */ (f.store.internal.db)).open,
      false,
    )
  event('owner-actual-closed', { wallet: f.wallet })
}
export function check(name, work) {
  work()
  event('check', { name })
  console.log('CHECK', name)
}
export async function settleObserver() {
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))
}
/** @param {(Error & {code?:string}) | null} [error] @param {Record<string,unknown>} [extra] */
export async function finish(error = null, extra = {}) {
  for (const g of releases) g.resolve()
  await settleObserver()
  const packet = observer.finish({
    error: error
      ? { name: error.name, message: error.message, stack: error.stack, code: error.code }
      : null,
    ...extra,
  })
  console.log(
    'PROOF_RESULT',
    JSON.stringify({
      error: packet.error,
      handles: packet.handles.length,
      openHandles: packet.handles.filter((h) => h.fd !== -1).length,
      owners: packet.owners,
      publicDB: packet.publicDB,
      checks: packet.events.filter((e) => e.kind === 'check').length,
    }),
  )
  if (error) process.exitCode = 1
  return packet
}
