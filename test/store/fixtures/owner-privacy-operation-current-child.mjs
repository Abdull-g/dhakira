import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'

const [mode, wallet] = process.argv.slice(2)
const configPath = join(wallet, 'config.yaml')
const native = { open: fs.open.bind(fs), lstat: fs.lstat.bind(fs), rename: fs.rename.bind(fs) }
const labels = new AsyncLocalStorage()
const handles = [],
  gates = [],
  tasks = []
const stats = { lookupOpens: 0, injected: 0, renames: 0, tripwires: 0, nativeErrors: 0 }
let owner,
  fault = false,
  holdCleanup = false,
  holdLookup = 0,
  holdRename = false
let observed = {},
  error = null
function gate() {
  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })
  const g = { promise, resolve }
  gates.push(g)
  return g
}
const cleanupEntered = gate(),
  cleanupRelease = gate(),
  lookupEntered = gate(),
  lookupRelease = gate()
const renameEntered = gate(),
  renameRelease = gate()
async function prompt(p) {
  let timer
  try {
    return await Promise.race([
      p,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('prompt deadline')), 1500)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
function task(p) {
  tasks.push(p)
  void p.catch(() => {})
  return p
}
const label = (name, fn) => labels.run(name, fn)
fs.open = async (...args) => {
  const path = String(args[0])
  const local = path === wallet || path.startsWith(wallet + '/')
  if (local) {
    // BEFORE native open: namespace and metadata-only private inode alias tripwire.
    if (path.includes('/.wallet-runtime-lease/')) {
      stats.tripwires++
      throw new Error('private namespace')
    }
    const [a, b] = await Promise.all([
      native.lstat(path).catch(() => null),
      native.lstat(join(wallet, '.wallet-runtime-lease/owner.sqlite')).catch(() => null),
    ])
    if (a && b && a.dev === b.dev && a.ino === b.ino) {
      stats.tripwires++
      throw new Error('private inode alias')
    }
  }
  let h
  try {
    h = await native.open(...args)
  } catch (e) {
    if (local) stats.nativeErrors++
    throw e
  }
  if (!local) return h
  handles.push(h)
  if (path !== configPath) return h
  const lookup = labels.getStore() === 'lookup'
  const ordinal = lookup ? ++stats.lookupOpens : 0
  const read = h.read.bind(h),
    close = h.close.bind(h)
  let failed = false
  h.read = async (...values) => {
    const result = await read(...values)
    if (lookup && ordinal === (mode === 'first-read-failure' ? 1 : 2) && fault) {
      fault = false
      failed = true
      stats.injected++
      throw new Error('second lookup read failed after native read')
    }
    return result
  }
  h.close = async () => {
    if (failed && holdCleanup) {
      cleanupEntered.resolve()
      await cleanupRelease.promise
    }
    if (lookup && ordinal === holdLookup) {
      lookupEntered.resolve()
      await lookupRelease.promise
    }
    await close()
  }
  return h
}
fs.rename = async (...args) => {
  if (String(args[1]) !== configPath) return native.rename(...args)
  if (holdRename) {
    renameEntered.resolve()
    await renameRelease.promise
  }
  const result = await native.rename(...args)
  stats.renames++
  return result
}
syncBuiltinESMExports()
const { openWalletRuntime } = await import('../../../src/store/wallet-runtime.ts')
const {
  readOwnerPrivacy,
  previewOwnerPrivacy,
  commitOwnerPrivacy,
  readOwnerPrivacyOperation,
  admitOwnerPrivacy,
  assertOwnerPrivacyTicket,
} = await import('../../../src/store/owner-privacy.ts')
const binding = {
  purpose: 'capture',
  scope: {
    projectId: 'explicit:current',
    projectSource: 'explicit',
    tool: 'codex',
    nativeSessionId: 'current-native',
  },
}
const unknown = 'pop_' + '0'.repeat(32)
const req = (p) => ({
  operationId: p.operationId,
  previewDigest: p.previewDigest,
  expectedRevision: p.expectedRevision,
  confirmation: 'apply',
})
async function prep(enabled) {
  const s = await readOwnerPrivacy(owner)
  return previewOwnerPrivacy(owner, {
    expectedRevision: s.revision,
    change: { kind: 'set-paused', enabled },
  })
}
async function denied(p) {
  await assert.rejects(p, (e) => e.code === 'privacy_blocked' || e.code === 'config_unavailable')
}
async function pending(id) {
  const opens = stats.lookupOpens
  const op = await prompt(label('lookup', () => readOwnerPrivacyOperation(owner, id)))
  assert.equal(op.current.barrier, 'pending')
  assert.equal(op.current.revision, null)
  assert.equal(op.current.paused, null)
  assert.equal(op.current.errorCode, 'privacy_pending')
  assert.deepEqual(op.current.effective, {
    capture: 'unavailable',
    recall: 'unavailable',
    processing: 'unavailable',
  })
  assert.equal(stats.lookupOpens, opens, 'prompt gated lookup does no config I/O')
  return op
}
try {
  await fs.writeFile(configPath, 'incognito: false\n# synthetic current coherence\n')
  owner = await openWalletRuntime(wallet)
  let historical
  if (mode.startsWith('historical')) {
    await owner.run('seed history', async () => {
      const p = await prep(true)
      historical = req(p)
      assert.equal((await commitOwnerPrivacy(owner, historical)).state, 'complete')
    })
    await owner.close()
    owner = await openWalletRuntime(wallet)
  }
  await owner.run(mode, async () => {
    if (
      mode === 'first-read-failure' ||
      mode === 'second-read-control' ||
      mode === 'second-read-failure' ||
      mode === 'second-read-cleanup'
    ) {
      const ticket = await admitOwnerPrivacy(owner, binding)
      fault = mode !== 'second-read-control'
      holdCleanup = mode === 'second-read-cleanup'
      const reading = task(label('lookup', () => readOwnerPrivacyOperation(owner, unknown)))
      if (holdCleanup) {
        await prompt(cleanupEntered.promise)
        assert.ok(handles.some((h) => h.fd >= 0))
        assert.throws(() => assertOwnerPrivacyTicket(owner, ticket, binding))
        await denied(admitOwnerPrivacy(owner, binding))
        const during = await prompt(readOwnerPrivacy(owner))
        assert.equal(during.barrier, 'blocked')
        observed.revokedBeforeCleanup = true
        cleanupRelease.resolve()
      }
      const op = await reading
      assert.equal(stats.lookupOpens, 2)
      assert.equal(op.receipt.state, 'unconfirmed')
      assert.equal(op.receipt.errorCode, 'operation_unknown')
      assert.equal(op.receipt.durable, false)
      const actual = await readOwnerPrivacy(owner)
      observed = { ...observed, returned: op, actual }
      if (mode === 'second-read-control') {
        assert.equal(stats.injected, 0)
        assertOwnerPrivacyTicket(owner, ticket, binding)
        assert.equal(op.current.barrier, 'open')
        assert.equal(op.current.effective.capture, 'allowed')
        assert.equal(actual.effective.capture, 'allowed')
        await admitOwnerPrivacy(owner, binding)
      } else {
        assert.equal(stats.injected, 1)
        assert.throws(() => assertOwnerPrivacyTicket(owner, ticket, binding))
        assert.equal(actual.barrier, 'blocked')
        await denied(admitOwnerPrivacy(owner, binding))
        assert.equal(
          op.current.barrier,
          'blocked',
          'second lookup failure must not return old open current',
        )
        const boundary = mode === 'first-read-failure' ? 'unavailable' : 'blocked'
        assert.deepEqual(op.current.effective, {
          capture: boundary,
          recall: boundary,
          processing: boundary,
        })
        if (mode === 'first-read-failure') {
          assert.equal(op.current.status, 'needs-review')
          assert.equal(op.current.revision, null)
        }
      }
      assert.equal(stats.renames, 0)
    } else if (mode === 'live-noop-current') {
      const ticket = await admitOwnerPrivacy(owner, binding),
        p = await prep(false)
      const before = await native.lstat(configPath),
        r = await commitOwnerPrivacy(owner, req(p))
      const op = await label('lookup', () => readOwnerPrivacyOperation(owner, p.operationId))
      assert.equal(stats.lookupOpens, 1)
      assert.equal(r.changed, false)
      assert.equal(r.fromRevision, r.toRevision)
      assert.deepEqual(op.receipt, r)
      assert.equal(op.historical, false)
      assert.equal(op.current.effective.capture, 'allowed')
      assertOwnerPrivacyTicket(owner, ticket, binding)
      assert.equal((await native.lstat(configPath)).ino, before.ino)
      assert.equal(stats.renames, 0)
      observed = { receipt: r, current: op.current }
    } else if (mode === 'live-receipt-current' || mode === 'historical-current') {
      let past = historical
      if (!past) {
        const p = await prep(true)
        past = req(p)
        assert.equal((await commitOwnerPrivacy(owner, past)).state, 'complete')
      }
      const p = await prep(false)
      assert.equal((await commitOwnerPrivacy(owner, req(p))).state, 'complete')
      const op = await label('lookup', () => readOwnerPrivacyOperation(owner, past.operationId))
      assert.equal(op.receipt.state, 'complete')
      assert.equal(op.receipt.durable, true)
      assert.equal(op.historical, true)
      assert.equal(op.current.paused, false)
      assert.equal(op.current.effective.capture, 'allowed')
      assert.equal(
        op.receipt.effective.capture,
        mode === 'historical-current' ? 'unavailable' : 'blocked',
      )
      assert.equal(stats.lookupOpens, mode === 'historical-current' ? 2 : 1)
      const renames = stats.renames
      assert.equal((await commitOwnerPrivacy(owner, past)).state, 'complete')
      assert.equal(stats.renames, renames)
      observed = { returned: op }
    } else {
      const enabled = !historical,
        p = await prep(enabled)
      const id = historical?.operationId ?? unknown
      holdLookup = mode === 'gate-after-first-read' ? 1 : 2
      holdRename = true
      const reading = task(label('lookup', () => readOwnerPrivacyOperation(owner, id)))
      await prompt(lookupEntered.promise)
      const publishing = task(label('writer', () => commitOwnerPrivacy(owner, req(p))))
      // Wait only for the writer's prompt pending observation, never queue inspection behind it.
      let gated
      for (let n = 0; n < 100; n++) {
        gated = await readOwnerPrivacy(owner)
        if (gated.revision === null) break
        await new Promise(setImmediate)
      }
      assert.equal(gated.errorCode, 'privacy_pending')
      assert.equal(stats.renames, historical ? 1 : 0)
      assert.equal((await pending(p.operationId)).receipt.state, 'pending')
      assert.equal((await pending(id)).receipt.state, 'unconfirmed')
      lookupRelease.resolve()
      const op = await prompt(reading)
      observed = { returnedDuringGate: op }
      assert.equal(op.current.barrier, 'pending')
      assert.equal(op.current.revision, null)
      assert.equal(op.current.errorCode, 'privacy_pending')
      assert.equal(op.current.effective.capture, 'unavailable')
      await prompt(renameEntered.promise)
      renameRelease.resolve()
      assert.equal((await publishing).state, 'complete')
      const current = await readOwnerPrivacyOperation(owner, p.operationId)
      assert.equal(current.current.paused, enabled)
      assert.equal(current.current.barrier, 'open')
      const past = await readOwnerPrivacyOperation(owner, id)
      assert.equal(past.receipt.state, historical ? 'complete' : 'unconfirmed')
      assert.equal(stats.renames, historical ? 2 : 1)
    }
  })
} catch (e) {
  error = { name: e.name, message: e.message, stack: String(e.stack) }
} finally {
  for (const g of gates) g.resolve()
  try {
    await prompt(Promise.allSettled(tasks))
    if (owner && owner.status().phase !== 'closed') await owner.close({ timeoutMs: 2000 })
  } catch (e) {
    error ??= { name: e.name, message: e.message }
    observed.cleanupError = e.message
  }
}
const openHandles = handles.filter((h) => h.fd >= 0).length
const reply = {
  mode,
  ok: !error,
  error,
  observed,
  stats,
  handleCount: handles.length,
  openHandles,
  runtimePhase: owner?.status().phase,
}
process.send(reply)
process.on('message', (m) => {
  if (m === 'exit') process.exit(0)
})
