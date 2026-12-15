import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'

const [mode, wallet] = process.argv.slice(2)
const labels = new AsyncLocalStorage(),
  handles = [],
  gates = [],
  tasks = [],
  owners = []
let owner,
  error = null,
  tripwires = 0,
  entries = 0,
  observed = {}
const nativeOpen = fs.open.bind(fs),
  nativeStat = fs.lstat.bind(fs)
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
const p = await import('../../../src/store/owner-privacy.ts')
function gate() {
  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })
  const g = { promise, resolve }
  gates.push(g)
  return g
}
function task(t) {
  tasks.push(t)
  void t.catch(() => {})
  return t
}
async function prompt(t) {
  let timer
  try {
    return await Promise.race([
      t,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('prompt deadline')), 1800)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
const req = (v) => ({
  operationId: v.operationId,
  previewDigest: v.previewDigest,
  expectedRevision: v.expectedRevision,
  confirmation: 'apply',
})
async function preview(enabled) {
  const s = await p.readOwnerPrivacy(owner)
  return p.previewOwnerPrivacy(owner, {
    expectedRevision: s.revision,
    change: { kind: 'set-paused', enabled },
  })
}
const binding = {
  purpose: 'processing',
  scope: {
    projectId: 'explicit:opaque',
    projectSource: 'explicit',
    tool: 'codex',
    nativeSessionId: 'native',
  },
}
async function nativeWrite() {
  const h = await fs.open(join(wallet, 'actual-effect.txt'), 'w')
  try {
    await h.writeFile('actual settled work')
    await h.sync()
  } finally {
    await h.close()
  }
}
try {
  await fs.writeFile(join(wallet, 'config.yaml'), 'incognito: false\n')
  owner = await openWalletRuntime(wallet)
  owners.push(owner)
  if (mode === 'queued-cutoff') {
    await owner.run('root', async () => {
      const v = await preview(true),
        t = await p.admitOwnerPrivacy(owner, binding),
        entered = gate(),
        release = gate()
      const owned = owner.assertOwned.bind(owner)
      owner.assertOwned = async () => {
        await owned()
        if (labels.getStore() === 'queue') {
          entered.resolve()
          await release.promise
        }
      }
      const job = task(
        labels.run('queue', () =>
          p.withOwnerPrivacyOpaque(owner, async () => {
            entries++
            return 1
          }),
        ),
      )
      await entered.promise
      const pending = await p.commitOwnerPrivacy(owner, req(v), { timeoutMs: 20 })
      assert.equal(pending.state, 'pending')
      assert.equal(pending.durable, false)
      assert.throws(() => p.assertOwnerPrivacyTicket(owner, t, binding))
      const now = await prompt(p.readOwnerPrivacy(owner))
      assert.equal(now.barrier, 'pending')
      assert.equal(now.revision, v.expectedRevision)
      release.resolve()
      await assert.rejects(job)
      assert.equal(entries, 0)
      assert.equal((await p.commitOwnerPrivacy(owner, req(v))).state, 'complete')
      observed = { pending: pending.state, entries, inspection: now.barrier }
    })
  } else if (mode === 'nested-return' || mode === 'nested-reject') {
    const entered = gate(),
      inspect = gate(),
      inspected = gate(),
      release = gate()
    let v, child
    const outer = task(
      owner.run('opaque caller', () =>
        p.withOwnerPrivacyOpaque(owner, async () => {
          child = task(
            p.withOwnerPrivacyOpaque(owner, async () => {
              entries++
              entered.resolve()
              await inspect.promise
              const now = await prompt(p.readOwnerPrivacy(owner)),
                op = await prompt(p.readOwnerPrivacyOperation(owner, v.operationId))
              assert.equal(now.barrier, 'pending')
              assert.equal(now.revision, v.expectedRevision)
              assert.equal(op.receipt.durable, false)
              inspected.resolve()
              await release.promise
              await nativeWrite()
            }),
          )
          if (mode === 'nested-reject') throw Error('outer early reject')
          return 'observer returned'
        }),
      ),
    )
    if (mode === 'nested-reject') await assert.rejects(outer, /outer early reject/)
    else assert.equal(await outer, 'observer returned')
    await entered.promise
    v = await owner.run('control preview', () => preview(true))
    const pending = await owner.run('control commit', () =>
      p.commitOwnerPrivacy(owner, req(v), { timeoutMs: 20 }),
    )
    assert.equal(pending.state, 'pending')
    inspect.resolve()
    await prompt(inspected.promise)
    const same = await owner.run('same id', () =>
      p.commitOwnerPrivacy(owner, req(v), { timeoutMs: 20 }),
    )
    assert.equal(same.state, 'pending')
    assert.equal(await fs.readFile(join(wallet, 'config.yaml'), 'utf8'), 'incognito: false\n')
    release.resolve()
    await child
    const final = await owner.run('finish', () => p.commitOwnerPrivacy(owner, req(v)))
    assert.equal(final.state, 'complete')
    assert.equal(
      await fs.readFile(join(wallet, 'actual-effect.txt'), 'utf8'),
      'actual settled work',
    )
    observed = {
      outer: mode,
      inspection: 'responsive pending',
      pending: pending.state,
      final: final.state,
    }
  } else if (mode === 'reentrant-noop') {
    let v
    await owner.run('opaque caller', () =>
      p.withOwnerPrivacyOpaque(owner, async () => {
        const before = await p.readOwnerPrivacy(owner),
          t = await p.admitOwnerPrivacy(owner, binding)
        v = await preview(true)
        await assert.rejects(
          prompt(p.commitOwnerPrivacy(owner, req(v))),
          (e) => e.reason === 'reentrant-change',
        )
        assert.equal((await p.readOwnerPrivacy(owner)).barrier, 'open')
        p.assertOwnerPrivacyTicket(owner, t, binding)
        const noop = await preview(false),
          r = await prompt(p.commitOwnerPrivacy(owner, req(noop)))
        assert.equal(r.changed, false)
        assert.equal(r.toRevision, before.revision)
        p.assertOwnerPrivacyTicket(owner, t, binding)
      }),
    )
    assert.equal(
      (await owner.run('separate control', () => p.commitOwnerPrivacy(owner, req(v)))).state,
      'complete',
    )
  } else if (mode === 'fact-lock' || mode === 'noop-opaque') {
    const entered = gate(),
      release = gate()
    const { withWalletWriteLock } = await import('../../../src/store/wallet-lock.ts')
    const root = task(
      owner.run('opaque fact caller', () =>
        withWalletWriteLock(wallet, () =>
          p.withOwnerPrivacyOpaque(owner, async () => {
            entered.resolve()
            await release.promise
            await nativeWrite()
          }),
        ),
      ),
    )
    await entered.promise
    const v = await owner.run('control preview', () => preview(mode === 'fact-lock'))
    const r = await owner.run('control', () =>
      prompt(p.commitOwnerPrivacy(owner, req(v), mode === 'fact-lock' ? { timeoutMs: 50 } : {})),
    )
    assert.equal(r.state, mode === 'fact-lock' ? 'pending' : 'complete')
    assert.equal(r.changed, mode === 'fact-lock')
    release.resolve()
    await root
    assert.equal(
      (await owner.run('settle', () => p.commitOwnerPrivacy(owner, req(v)))).state,
      'complete',
    )
  } else if (mode === 'noop-unrelated') {
    const entered = gate(),
      release = gate()
    task(
      owner.run('not privacy work', async () => {
        entered.resolve()
        await release.promise
      }),
    )
    await entered.promise
    await owner.run('control', async () => {
      const v = await preview(false)
      const r = await prompt(p.commitOwnerPrivacy(owner, req(v)))
      assert.equal(r.changed, false)
      assert.equal(r.state, 'complete')
    })
    release.resolve()
  } else if (mode === 'owner-drain') {
    const entered = gate(),
      release = gate()
    const root = task(
      owner.run('retained parent', async () => {
        await p.readOwnerPrivacy(owner)
        entered.resolve()
        await release.promise
        await assert.rejects(
          p.withOwnerPrivacyOpaque(owner, async () => {
            entries++
          }),
          (e) => e.reason === 'owner-draining',
        )
      }),
    )
    await entered.promise
    await assert.rejects(owner.close({ timeoutMs: 10 }), (e) => e.code === 'WALLET_DRAIN_PENDING')
    release.resolve()
    await root
    assert.equal(entries, 0)
  } else if (mode === 'cross-expired-enrolled') {
    await fs.mkdir(join(wallet, 'second'))
    const second = await openWalletRuntime(join(wallet, 'second'))
    owners.push(second)
    const fire = gate(),
      expired = gate()
    let stale
    await owner.run('parent', async () => {
      await p.withOwnerPrivacyOpaque(owner, async () => {
        await assert.rejects(
          p.withOwnerPrivacyOpaque(second, async () => {
            entries++
          }),
        )
        stale = task(
          (async () => {
            await fire.promise
            await assert.rejects(
              p.withOwnerPrivacyOpaque(owner, async () => {
                entries++
              }),
            )
            expired.resolve()
          })(),
        )
      })
      fire.resolve()
      await expired.promise
      await stale
      const v = await preview(true)
      await p.commitOwnerPrivacy(owner, req(v))
      const resume = await preview(false)
      await p.commitOwnerPrivacy(owner, req(resume))
      await assert.rejects(
        p.withOwnerPrivacyOpaque(owner, async () => {
          entries++
        }),
        (e) => e.reason === 'enrolled',
      )
      assert.equal(entries, 0)
    })
  } else throw Error('unknown mode')
} catch (e) {
  error = { name: e.name, message: e.message, stack: e.stack }
} finally {
  for (const g of gates) g.resolve()
  await Promise.allSettled(tasks)
  for (const o of owners.reverse())
    try {
      await o.close()
    } catch (e) {
      observed.closeCode = e.code
    }
}
const report = {
  mode,
  ok: !error,
  error,
  observed,
  entries,
  tripwires,
  handleCount: handles.length,
  openHandles: handles.filter((h) => h.fd !== -1).length,
  owners: owners.length,
  closedOwners: owners.filter((o) => o.status().phase === 'closed').length,
}
process.send(report)
process.once('message', () => process.exit(0))
