import { AsyncResource } from 'node:async_hooks'
import {
  assert,
  fs,
  join,
  observer,
  root,
  hooks,
  event,
  core,
  runtime,
  mirror,
  getDefaults,
  fixture,
  closed,
  preview,
  set,
  commitRequest,
  binding,
  gate,
  bounded,
  check,
  finish,
  idle,
} from '../helpers/owner-privacy-activation-proof-common.mjs'
const mode = process.argv[2]
let f,
  error = null,
  expectedCloseFailure = false
const cleanup = []
try {
  f = await fixture(mode, mode.startsWith('publication-'))
  if (mode === 'descriptors-expired') {
    const before = await fs.readFile(join(f.wallet, 'config.yaml'), 'utf8')
    const variants = {
      absent: null,
      nonconfigurable: { value: false, configurable: false, enumerable: true, writable: true },
      accessor: {
        get() {
          throw Error('descriptor getter must not run')
        },
        configurable: true,
        enumerable: true,
      },
      nonboolean: { value: 'false', configurable: true, enumerable: true, writable: true },
      nonenumerable: { value: false, configurable: true, enumerable: false, writable: true },
      nonwritable: { value: false, configurable: true, enumerable: true, writable: false },
    }
    await f.owner.run('proof:descriptors', async () => {
      for (const [name, d] of Object.entries(variants)) {
        const config = getDefaults()
        config.walletDir = f.wallet
        delete (/** @type {Partial<typeof config>} */ (config).incognito)
        if (d) Object.defineProperty(config, 'incognito', d)
        await assert.rejects(
          mirror.bindOwnerPrivacyMirror(config, f.owner),
          (e) => /** @type {NodeJS.ErrnoException} */ (e).code === 'config_unavailable',
        )
        check('M02 descriptor ' + name, () =>
          assert.equal(mirror.isOwnerPrivacyMirrorBound(config, f.owner), false),
        )
      }
      const descriptor = Object.getOwnPropertyDescriptor(f.config, 'incognito')
      await mirror.bindOwnerPrivacyMirror(f.config, f.owner)
      check('M02 idempotence preserves exact getter', () =>
        assert.equal(
          /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(f.config, 'incognito'))
            .get,
          /** @type {PropertyDescriptor} */ (descriptor).get,
        ),
      )
    })
    /** @type {AsyncResource|undefined} */ let expired /** @type {()=>boolean} */
    let reader
    await f.owner.run('proof:expired-origin', async () => {
      expired = new AsyncResource('proof:expired-owner-frame')
      reader = core.createOwnerPrivacyIncognitoReader(f.owner)
    })
    try {
      check('M02 expired frame factory refuses', () =>
        assert.throws(
          () =>
            /** @type {AsyncResource} */ (/** @type {unknown} */ (expired)).runInAsyncScope(() =>
              core.createOwnerPrivacyIncognitoReader(f.owner),
            ),
          (e) => /** @type {NodeJS.ErrnoException} */ (e).code === 'owner_required',
        ),
      )
      await assert.rejects(
        /** @type {AsyncResource} */ (/** @type {unknown} */ (expired)).runInAsyncScope(() =>
          mirror.bindOwnerPrivacyMirror({ ...getDefaults(), walletDir: f.wallet }, f.owner),
        ),
        (e) =>
          /** @type {NodeJS.ErrnoException} */ (e).code === 'WALLET_RUNTIME_CONTEXT_EXPIRED' ||
          /** @type {NodeJS.ErrnoException} */ (e).code === 'owner_required',
      )
      check('M02 expired context cannot bind', () => assert.equal(f.config.incognito, false))
    } finally {
      ;(/** @type {AsyncResource} */ (/** @type {unknown} */ (expired))).emitDestroy()
    }
    const n = observer.handles.length,
      t = f.owner.status()
    for (let i = 0; i < 100; i++)
      assert.equal(/** @type {()=>boolean} */ (/** @type {unknown} */ (reader))(), false)
    check('M02 repeated getter creates no handles or tasks', () => {
      assert.equal(observer.handles.length, n)
      assert.deepEqual(f.owner.status(), t)
    })
    check('M02 no config rewrite or enrollment', () =>
      assert.equal(before, '# synthetic preserved\nincognito: false\n'),
    )
    assert.equal(await fs.readFile(join(f.wallet, 'config.yaml'), 'utf8'), before)
    await closed(f)
    check('M02 closed reader denies', () =>
      assert.equal(/** @type {()=>boolean} */ (/** @type {unknown} */ (reader))(), true),
    )
    const next = await runtime.openWalletRuntime(f.wallet)
    observer.owners.add(next)
    try {
      await next.run('proof:successor', async () => {
        await assert.rejects(
          mirror.bindOwnerPrivacyMirror(f.config, next),
          (e) => /** @type {NodeJS.ErrnoException} */ (e).code === 'owner_required',
        )
        const other = { ...getDefaults(), walletDir: f.wallet }
        await mirror.bindOwnerPrivacyMirror(other, next)
        check('M02 successor healthy fresh object; old stays denied', () => {
          assert.equal(other.incognito, false)
          assert.equal(/** @type {()=>boolean} */ (/** @type {unknown} */ (reader))(), true)
        })
      })
    } finally {
      await next.close()
    }
  } else if (mode === 'opaque-pending-restart') {
    const entered = gate(),
      release = gate()
    let handle
    const native = f.owner.run('proof:opaque-native', () =>
      core.withOwnerPrivacyOpaque(f.owner, async () => {
        handle = await fs.open(join(f.wallet, 'opaque-effect.txt'), 'wx')
        try {
          await handle.writeFile('entered native work')
          await handle.sync()
          entered.resolve()
          await release.promise
          core.assertOwnerPrivacyOpaque(f.owner)
          await handle.writeFile(' then actually settled')
          await handle.sync()
        } finally {
          await handle.close()
        }
      }),
    )
    cleanup.push(native)
    void native.catch(() => {})
    await bounded(entered.promise, 'opaque entered')
    const p = await f.owner.run('proof:pause-preview', () =>
      preview(f.owner, { kind: 'set-paused', enabled: true }),
    )
    const r = await f.owner.run('proof:pause-pending', () =>
      core.commitOwnerPrivacy(f.owner, commitRequest(p), { timeoutMs: 10 }),
    )
    check('M03 actual entered opaque work retains pending changed control', () => {
      assert.equal(r.state, 'pending')
      assert.equal(r.durable, false)
      assert.notEqual(handle.fd, -1)
      assert.equal(f.config.incognito, true)
    })
    release.resolve()
    await native
    await idle(f.owner)
    await f.owner.run('proof:inspect-settlement', async () => {
      const result = await core.readOwnerPrivacyOperation(f.owner, p.operationId)
      check('M03 opaque effect settled before complete receipt', () => {
        assert.equal(result.receipt.state, 'complete')
        assert.equal(handle.fd, -1)
        assert.equal(result.current.paused, true)
      })
    })
    let noop, changed
    await f.owner.run('proof:resume', async () => {
      const result = await set(f.owner, false)
      assert.equal(result.state, 'complete')
      changed = result
      noop = await preview(f.owner, { kind: 'set-paused', enabled: false })
      assert.equal((await core.commitOwnerPrivacy(f.owner, commitRequest(noop))).changed, false)
      await assert.rejects(
        core.withOwnerPrivacyOpaque(f.owner, async () => {
          throw Error('must not enter enrolled opaque')
        }),
        (e) => /** @type {Error & {reason:string}} */ (e).reason === 'enrolled',
      )
    })
    const bytes = await fs.readFile(join(f.wallet, 'config.yaml'), 'utf8')
    await closed(f)
    const successor = await runtime.openWalletRuntime(f.wallet)
    observer.owners.add(successor)
    try {
      await successor.run('proof:restart', async () => {
        const config = { ...getDefaults(), walletDir: f.wallet }
        await mirror.bindOwnerPrivacyMirror(config, successor)
        const op = await core.readOwnerPrivacyOperation(successor, p.operationId)
        check('M04 restart historical durable receipt not current authority', () => {
          assert.equal(op.historical, true)
          assert.equal(op.receipt.state, 'complete')
          assert.equal(op.current.revision, changed.toRevision)
          assert.equal(config.incognito, false)
        })
        const unknown = await core.readOwnerPrivacyOperation(successor, noop.operationId)
        assert.equal(unknown.receipt.state, 'unconfirmed')
        assert.equal(unknown.receipt.errorCode, 'operation_unknown')
        assert.equal(unknown.receipt.durable, false)
        await assert.rejects(
          core.commitOwnerPrivacy(successor, commitRequest(noop)),
          (e) => /** @type {NodeJS.ErrnoException} */ (e).code === 'operation_unknown',
        )
        check('M04 restart nonpersisted no-op unknown without reapply', () =>
          assert.equal(config.incognito, false),
        )
      })
      assert.equal(await fs.readFile(join(f.wallet, 'config.yaml'), 'utf8'), bytes)
    } finally {
      await successor.close()
    }
    event('limitation', {
      name: 'opaque-resume',
      reason:
        'Fresh opaque root requires legacy unpaused at owner-privacy.ts1125-1140; changed resume requires paused true. Enrollment forbids subsequent opaque roots. Legitimate pending opaque pause + real readback-held resume are complementary, not an invented supported pending-resume feature.',
    })
  } else if (mode === 'restart-unknown') {
    let pause, noop, current
    await f.owner.run('proof:restart-setup', async () => {
      pause = await preview(f.owner, { kind: 'set-paused', enabled: true })
      assert.equal((await core.commitOwnerPrivacy(f.owner, commitRequest(pause))).state, 'complete')
      current = await set(f.owner, false)
      noop = await preview(f.owner, { kind: 'set-paused', enabled: false })
      assert.equal((await core.commitOwnerPrivacy(f.owner, commitRequest(noop))).changed, false)
    })
    const bytes = await fs.readFile(join(f.wallet, 'config.yaml'), 'utf8')
    await closed(f)
    const successor = await runtime.openWalletRuntime(f.wallet)
    observer.owners.add(successor)
    try {
      await successor.run('proof:restart-unknown', async () => {
        const config = { ...getDefaults(), walletDir: f.wallet }
        await mirror.bindOwnerPrivacyMirror(config, successor)
        const historical = await core.readOwnerPrivacyOperation(successor, pause.operationId)
        check('M04 historical receipt separate from resumed successor', () => {
          assert.equal(historical.historical, true)
          assert.equal(historical.receipt.state, 'complete')
          assert.equal(historical.current.revision, current.toRevision)
          assert.equal(config.incognito, false)
        })
        const unknown = await core.readOwnerPrivacyOperation(successor, noop.operationId)
        check('M04 restarted no-op returns explicit unknown receipt', () => {
          assert.equal(unknown.receipt.state, 'unconfirmed')
          assert.equal(unknown.receipt.errorCode, 'operation_unknown')
          assert.equal(unknown.receipt.durable, false)
          assert.equal(unknown.historical, true)
        })
        await assert.rejects(
          core.commitOwnerPrivacy(successor, commitRequest(noop)),
          (e) => /** @type {NodeJS.ErrnoException} */ (e).code === 'operation_unknown',
        )
        assert.equal(await fs.readFile(join(f.wallet, 'config.yaml'), 'utf8'), bytes)
        check('M04 unknown no-op cannot reapply or rewrite', () =>
          assert.equal(config.incognito, false),
        )
      })
    } finally {
      await successor.close()
    }
  } else if (mode.startsWith('publication-')) {
    const kind = mode.slice('publication-'.length)
    let hit = false,
      renamed = false
    hooks.afterRename = async (from, to) => {
      if (String(to) === join(f.wallet, 'config.yaml')) {
        renamed = true
        if (kind === 'rename' && !hit) {
          hit = true
          throw Error('proof: after native rename')
        }
      }
    }
    hooks.afterWrite = async (rec) => {
      if (kind === 'tempwrite' && !hit && rec.path.includes('/.owner-privacy-')) {
        hit = true
        throw Error('proof: after native temporary write')
      }
    }
    hooks.afterRead = async (rec) => {
      if (kind === 'readback' && !hit && renamed && rec.path === join(f.wallet, 'config.yaml')) {
        hit = true
        throw Error('proof: after native readback')
      }
    }
    hooks.afterClose = async (rec) => {
      if (kind === 'close' && !hit && renamed && rec.path.includes('/.owner-privacy-')) {
        hit = true
        throw Error('proof: after actual native close')
      }
    }
    const p = await f.owner.run('proof:resume-preview', () =>
      preview(f.owner, { kind: 'set-paused', enabled: false }),
    )
    const result = await f.owner.run('proof:resume-publish', () =>
      core.commitOwnerPrivacy(f.owner, commitRequest(p)),
    )
    const bytes = await fs.readFile(join(f.wallet, 'config.yaml'), 'utf8')
    if (kind === 'healthy')
      check('M07 native publication healthy control', () => {
        assert.equal(result.state, 'complete')
        assert.equal(result.durable, true)
        assert.equal(f.config.incognito, false)
        assert.equal(renamed, true)
      })
    else {
      check('M07 ' + kind + ' honest publication uncertainty', () => {
        assert(hit)
        assert.equal(result.state, 'unconfirmed')
        assert.equal(result.durable, false)
        assert.equal(result.changed, null)
        assert.equal(f.config.incognito, true)
        assert.equal(bytes.includes('incognito: false'), kind !== 'tempwrite')
      })
      const now = await f.owner.run('proof:good-read-after-fault', () =>
        core.readOwnerPrivacy(f.owner),
      )
      check('M07 ' + kind + ' later good read never reopens', () => {
        assert.equal(now.paused, kind === 'tempwrite')
        assert.equal(f.config.incognito, true)
        assert.notEqual(now.effective.capture, 'allowed')
      })
    }
    if (kind === 'close') {
      expectedCloseFailure = true
      await assert.rejects(
        f.owner.close(),
        (e) => /** @type {NodeJS.ErrnoException} */ (e).code === 'WALLET_RESOURCE_CLOSE_UNPROVEN',
      )
      check('M07 close-fault resource unproven not fake owner release', () => {
        assert.equal(f.owner.status().phase, 'draining')
        assert(observer.handles.every((h) => h.h.fd === -1))
        assert.equal(f.store.internal.db.open, false)
      })
    }
  } else if (mode === 'failure-held-close-commit') {
    const p = await f.owner.run('proof:preview-before-overlap', () =>
      preview(f.owner, { kind: 'set-paused', enabled: true }),
    )
    const nativeRead = gate(),
      failRead = gate(),
      held = gate(),
      release = gate(),
      admitted = gate()
    let target,
      armed = true,
      commitSettled = false
    hooks.onOpen = (rec) => {
      if (armed && rec.path === join(f.wallet, 'config.yaml')) {
        armed = false
        target = rec
      }
    }
    hooks.afterRead = async (rec) => {
      if (rec === target) {
        nativeRead.resolve()
        await failRead.promise
        throw Error('proof: native read failure before cleanup')
      }
    }
    hooks.beforeClose = async (rec) => {
      if (rec === target) {
        held.resolve()
        await release.promise
      }
    }
    const reading = f.owner.run('proof:failing-concurrent-inspection', () =>
      core.readOwnerPrivacy(f.owner),
    )
    cleanup.push(reading)
    await bounded(nativeRead.promise, 'entered native read')
    const committing = f.owner.run('proof:concurrent-commit-before-failure', () => {
      const actual = core.commitOwnerPrivacy(f.owner, commitRequest(p))
      admitted.resolve()
      return actual
    })
    cleanup.push(committing)
    void committing.then(() => {
      commitSettled = true
    })
    // The real synchronous commit invocation owns admission, with no second commit or poll.
    await bounded(admitted.promise, 'concurrent admission')
    failRead.resolve()
    await bounded(held.promise, 'failed close entered')
    check('M08 getter invalidated before native cleanup', () => {
      assert.equal(f.config.incognito, true)
      assert.notEqual(target.h.fd, -1)
      assert.equal(commitSettled, false)
    })
    release.resolve()
    const failure = await reading
    assert.equal(failure.status, 'needs-review')
    const result = await committing
    check('M08 admitted concurrent commit completion cannot reopen failure', () => {
      assert.equal(result.state, 'unconfirmed')
      assert.equal(result.durable, false)
      assert.equal(f.config.incognito, true)
    })
    await f.owner.run('proof:later-readable', () => core.readOwnerPrivacy(f.owner))
    check('M08 settled cleanup stays denied', () => {
      assert.equal(target.h.fd, -1)
      assert.equal(f.config.incognito, true)
    })
  } else if (mode === 'close-deadline') {
    await f.owner.run('proof:pause', () => set(f.owner, true))
    const held = gate(),
      release = gate()
    let target,
      renamed = false
    hooks.afterRename = (from, to) => {
      if (String(to) === join(f.wallet, 'config.yaml')) renamed = true
    }
    hooks.onOpen = (rec) => {
      if (renamed && !target && rec.path === join(f.wallet, 'config.yaml')) target = rec
    }
    hooks.beforeClose = async (rec) => {
      if (rec === target) {
        held.resolve()
        await release.promise
      }
    }
    const p = await f.owner.run('proof:resume-preview', () =>
      preview(f.owner, { kind: 'set-paused', enabled: false }),
    )
    const committing = f.owner.run('proof:entered-resume', () =>
      core.commitOwnerPrivacy(f.owner, commitRequest(p)),
    )
    cleanup.push(committing)
    await bounded(held.promise, 'resume readback close')
    await assert.rejects(
      f.owner.close({ timeoutMs: 10 }),
      (e) => /** @type {NodeJS.ErrnoException} */ (e).code === 'WALLET_DRAIN_PENDING',
    )
    check('M09 explicit close deadline is pending not cancellation', () => {
      assert.equal(f.owner.status().phase, 'draining')
      assert.notEqual(target.h.fd, -1)
      assert.equal(f.store.internal.db.open, true)
      assert.equal(f.config.incognito, true)
      assert(f.owner.status().pending.includes('owner-privacy-commit'))
    })
    await assert.rejects(f.owner.run('proof:new-intent', () => set(f.owner, true)))
    release.resolve()
    const result = await committing
    check('M09 entered receipt honest during drain', () => {
      assert.equal(result.state, 'complete')
      assert.equal(result.durable, true)
      assert.equal(f.config.incognito, true)
    })
    await closed(f)
    check('M09 genuine settlement after pending deadline', () => assert.equal(target.h.fd, -1))
  } else throw Error('unknown mode ' + mode)
} catch (e) {
  error = e
  event('strict-failure', { mode, message: e.message, code: e.code, stack: e.stack })
} finally {
  for (const g of (await import('../helpers/owner-privacy-activation-proof-common.mjs')).releases)
    g.resolve()
  await Promise.allSettled(cleanup)
  for (const key of Object.keys(hooks)) delete hooks[key]
  if (f && !expectedCloseFailure && f.owner.status().phase !== 'closed') {
    try {
      await closed(f)
    } catch (e) {
      error ??= e
      event('cleanup-error', { code: e.code, message: e.message })
    }
  }
}
await finish(error, { mode, expectedCloseFailure, rootRetained: true })
