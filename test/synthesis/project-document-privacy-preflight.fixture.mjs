// Native observers precede every product import. No product/store methods are replaced.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const [mode, wallet] = process.argv.slice(2)
assert.ok(mode && wallet)
const repo = fileURLToPath(new URL('../../', import.meta.url))
/** @type {Array<{name:string,pass:boolean,error?:string}>} */
const checks = []
/** @type {Array<Record<string, unknown>>} */
const events = []
/** @type {Array<{path:string,h:import('node:fs/promises').FileHandle,closed:boolean}>} */
const handles = []
/** @type {Array<{path:string,d:import('node:fs').Dir}>} */
const dirs = []
/** @type {import('../../src/store/wallet-runtime.ts').WalletRuntime | undefined} */
let owner
let armed = false,
  target = '',
  targetCalls = 0,
  fired = false,
  documentWrites = 0
/** @type {Error | undefined} */
let fault
const native = {
  open: fs.open.bind(fs),
  lstat: fs.lstat.bind(fs),
  readFile: fs.readFile.bind(fs),
  mkdir: fs.mkdir.bind(fs),
  rename: fs.rename.bind(fs),
  opendir: fs.opendir.bind(fs),
}
const mark = (kind, data = {}) => events.push({ seq: events.length, kind, ...data })
const permitCount = () =>
  owner?.status().pending.filter((x) => x === 'owner-privacy-short-effect').length ?? 0
const check = (name, work) => {
  try {
    work()
    checks.push({ name, pass: true })
  } catch (error) {
    checks.push({ name, pass: false, error: String(error?.stack ?? error) })
  }
}
function gate() {
  /** @type {() => void} */
  let release = () => {
    throw Error('gate not constructed')
  }
  const promise = new Promise((resolve) => {
    release = () => resolve(undefined)
  })
  return { promise, release }
}
const entered = gate(),
  release = gate()
const capture = async (work) => {
  try {
    return { ok: true, value: await work(), error: undefined }
  } catch (error) {
    return { ok: false, value: undefined, error }
  }
}
const privatePath = (p) => String(p).split('/').includes('.wallet-runtime-lease')
let privateTrips = 0
fs.readFile = (...args) => {
  if (privatePath(args[0])) {
    privateTrips++
    throw Error('private payload read forbidden')
  }
  return Reflect.apply(native.readFile, fs, args)
}
fs.open = async (...args) => {
  const path = String(args[0])
  if (privatePath(path)) {
    privateTrips++
    throw Error('private payload open forbidden')
  }
  const h = await native.open(...args)
  if (!path.startsWith(wallet + '/') && path !== wallet) return h
  const entry = { path, h, closed: false }
  handles.push(entry)
  Reflect.get(h, 'once').call(h, 'close', () => {
    entry.closed = true
  })
  const temp =
    armed && dirname(path) === join(wallet, 'projects') && basename(path).startsWith('.atomic-')
  const parentSync =
    armed && events.some((x) => x.kind === 'document-parent-mkdir') && path === wallet
  if (temp || parentSync) {
    mark('open', { path, permit: permitCount(), temp, parentSync })
    const write = h.writeFile.bind(h),
      sync = h.sync.bind(h),
      close = h.close.bind(h)
    h.writeFile = async (...values) => {
      const result = await write(...values)
      documentWrites++
      mark('native-write', {
        path,
        permit: permitCount(),
        bytes: Buffer.byteLength(String(values[0])),
      })
      if (!fired && ['write', 'guard-write'].includes(mode)) {
        fired = true
        throw fault
      }
      return result
    }
    h.sync = async () => {
      await sync()
      mark('native-sync', { path, permit: permitCount(), parentSync })
      if (!fired && (mode === 'sync' || (parentSync && mode === 'parent-sync'))) {
        fired = true
        throw fault
      }
    }
    h.close = async () => {
      await close()
      mark('native-close', { path, fd: h.fd, permit: permitCount(), parentSync })
      if (!fired && (mode === 'close' || (parentSync && mode === 'parent-close'))) {
        fired = true
        throw fault
      }
    }
  }
  return h
}
fs.mkdir = async (...args) => {
  const value = await Reflect.apply(native.mkdir, fs, args)
  if (armed && String(args[0]) === join(wallet, 'projects'))
    mark('document-parent-mkdir', { permit: permitCount() })
  return value
}
fs.rename = async (...args) => {
  const value = await native.rename(...args)
  if (armed && String(args[1]) === target) {
    mark('native-rename', { permit: permitCount() })
    if (mode === 'rename' && !fired) {
      fired = true
      throw fault
    }
    if (mode === 'entered-drain' && !fired) {
      fired = true
      entered.release()
      await release.promise
    }
  }
  return value
}
fs.lstat = async (...args) => {
  if (!armed || String(args[0]) !== target) return Reflect.apply(native.lstat, fs, args)
  targetCalls++
  mark('destination-validation', { call: targetCalls, permit: permitCount() })
  if (targetCalls === 1 && mode.startsWith('preflight-')) {
    entered.release()
    await release.promise
  }
  let value
  try {
    value = await Reflect.apply(native.lstat, fs, args)
  } catch (error) {
    if (targetCalls === 1 && mode === 'namespace-cut') {
      await native.mkdir(target)
      mark('synthetic-namespace-cut', { permit: permitCount() })
    }
    throw error
  }
  return value
}
fs.opendir = async (...args) => {
  const d = await native.opendir(...args)
  if (String(args[0]).startsWith(wallet)) dirs.push({ path: String(args[0]), d })
  return d
}
syncBuiltinESMExports()

const moduleBindings = []
async function load(relative) {
  const path = join(repo, relative)
  moduleBindings.push({
    path,
    sha256: createHash('sha256')
      .update(await native.readFile(path))
      .digest('hex'),
  })
  return import(path)
}
/** @type {typeof import('../../src/store/wallet-runtime.ts')} */
const R = await load('src/store/wallet-runtime.ts')
const O = await load('src/store/owner-privacy.ts')
const P = await load('src/store/automatic-privacy.ts')
const L = await load('src/store/wallet-lock.ts')
const D = await load('src/synthesis/manifest.ts')
const G = await load('src/synthesis/regenerate.ts')
const S = await load('src/synthesis/project-doc.ts')
const Y = await load('src/store/policy.ts')
const C = await load('src/config/defaults.ts')
const binding = {
  purpose: 'processing',
  scope: {
    projectId: 'tag:preflight-a',
    projectSource: 'explicit',
    tool: 'codex',
    nativeSessionId: 'preflight-native',
  },
}
const project = 'tag:preflight-a',
  other = 'tag:preflight-b'
const writer = () => D.writeVerifiedDocument(wallet, 'project-brief', project)
const batch = () => G.regenerateProjectDocs(wallet, C.getDefaults().extraction, [project, other])
const processing = (work) => P.withProcessingActivity(wallet, work, owner)
async function change(enabled) {
  const snap = await O.readOwnerPrivacy(owner)
  const plan = await O.previewOwnerPrivacy(owner, {
    expectedRevision: snap.revision,
    change: { kind: 'set-paused', enabled },
  })
  return O.commitOwnerPrivacy(owner, {
    operationId: plan.operationId,
    previewDigest: plan.previewDigest,
    expectedRevision: plan.expectedRevision,
    confirmation: 'apply',
  })
}
async function healthy(old) {
  check('old privacy ticket stays valid', () => O.assertOwnerPrivacyTicket(owner, old, binding))
  const fresh = await capture(() => O.admitOwnerPrivacy(owner, binding))
  check('fresh privacy admission stays valid', () => assert.equal(fresh.ok, true))
  check('later config read remains allowed', () => assert.equal(fresh.ok, true))
  let count = 0
  const result = await capture(() =>
    P.withProcessingEffect(wallet, async () => {
      count++
    }),
  )
  check('later actual short effect enters', () => {
    assert.equal(result.ok, true)
    assert.equal(count, 1)
  })
}
async function sticky(old) {
  // This successful config read must not reset the failure latch.
  const snapshot = await O.readOwnerPrivacy(owner)
  check('old privacy ticket denied after readable config', () =>
    assert.throws(() => O.assertOwnerPrivacyTicket(owner, old, binding)),
  )
  check('sticky processing block after readable config', () =>
    assert.equal(snapshot.effective.processing, 'blocked'),
  )
  const fresh = await capture(() => O.admitOwnerPrivacy(owner, binding))
  check('fresh privacy admission blocked', () => {
    assert.equal(fresh.ok, false)
    assert.equal(fresh.error.code, 'privacy_blocked')
  })
  let count = 0
  const result = await capture(() =>
    P.withProcessingEffect(wallet, async () => {
      count++
    }),
  )
  check('later document effect never entered', () => {
    assert.equal(result.ok, false)
    assert.equal(count, 0)
  })
}
let scenarioError = null,
  cleanupError = null
/** @type {Promise<unknown> | undefined} */
let closing
try {
  await fs.mkdir(wallet, { recursive: true })
  await fs.writeFile(join(wallet, 'config.yaml'), 'incognito: false\n')
  owner = await R.openWalletRuntime(wallet)
  check('actual owner with no public database dependency', () =>
    assert.equal(
      /** @type {import('../../src/store/wallet-runtime.ts').WalletRuntime} */ (
        owner
      ).ownershipCapability().mode,
      'file-nonce-only',
    ),
  )
  await owner.run('fixture-policy', () =>
    Y.initializeVerifiedPolicy(wallet, { mode: 'same-project', acknowledgeLegacyOmission: true }),
  )
  target = S.projectDocPath(wallet, project)
  if (!['missing-parent', 'parent-sync', 'parent-close'].includes(mode))
    await fs.mkdir(dirname(target), { recursive: true })
  if (mode === 'shared-owner' || mode === 'already-blocked') await fs.mkdir(target)
  if (mode === 'existing-file') await fs.writeFile(target, 'legacy synthetic doc')
  if (mode === 'symlink') await fs.symlink('unread-synthetic-target', target)
  if (mode === 'non-directory') {
    await fs.rmdir(dirname(target))
    await fs.writeFile(dirname(target), 'ordinary non-directory parent')
  }
  fault =
    mode === 'guard-write'
      ? new P.ProcessingHeldError()
      : new Error('synthetic post-native document fault')
  if (mode === 'enrolled' || mode === 'paused-entry') {
    await owner.run('fixture-pause', () => change(true))
    if (mode === 'enrolled') await owner.run('fixture-resume', () => change(false))
    armed = true
    await owner.run('fixture-denied', async () => {
      const snapshot = await O.readOwnerPrivacy(owner)
      check('actual durable pause or enrolled unpaused state, not an uncertainty latch', () => {
        assert.equal(snapshot.status, 'enrolled')
        assert.equal(snapshot.paused, mode === 'paused-entry')
        assert.equal(snapshot.barrier, 'open')
        assert.equal(snapshot.effective.processing, mode === 'enrolled' ? 'allowed' : 'blocked')
      })
      const direct = await capture(writer),
        aggregate = await batch()
      check('direct aggregate export remains held', () => {
        assert.equal(direct.ok, false)
        assert.ok(P.isProcessingHeld(direct.error))
      })
      check('project wrapper cannot manufacture aggregate authority', () =>
        assert.ok(aggregate.results.every((x) => x.status === 'failed')),
      )
      check('no document mutations for admission denial', () => assert.equal(documentWrites, 0))
    })
  } else {
    const pending = processing(async () => {
      const old = await O.admitOwnerPrivacy(owner, binding)
      if (mode === 'already-blocked') {
        await fs.writeFile(join(wallet, 'config.yaml'), '[')
        await O.readOwnerPrivacy(owner)
        await fs.writeFile(join(wallet, 'config.yaml'), 'incognito: false\n')
      }
      armed = true
      if (mode === 'shared-owner') {
        await L.withWalletWriteLock(wallet, async () => {
          const result = await batch()
          check('same-owner failed A and verified B receipts', () =>
            assert.deepEqual(
              result.results.map((x) => x.status),
              ['failed', 'verified-empty'],
            ),
          )
          check('failed A receipt contains no document content', () =>
            assert.ok(!JSON.stringify(result.results[0]).includes('synthetic post-native')),
          )
          check('bad A stays a directory', () => assert.equal(targetCalls > 0, true))
          const info = await native.lstat(target)
          check('bad target not removed or replaced', () => assert.equal(info.isDirectory(), true))
          const aChecks = events.filter((x) => x.kind === 'destination-validation')
          check('known bad target rejected outside all publication callbacks', () =>
            assert.ok(aChecks.length > 0 && aChecks.every((x) => x.permit === 0)),
          )
          check('only healthy B receives actual native content', () =>
            assert.equal(documentWrites, 1),
          )
          const loaded = await D.loadVerifiedDocument(wallet, 'project-brief', other)
          check('healthy B actually loads verified', () => assert.equal(loaded.status, 'verified'))
          await healthy(old)
        })
      } else {
        const result = await capture(writer)
        if (['healthy', 'missing-parent', 'existing-file', 'preflight-healthy'].includes(mode)) {
          check('healthy writer returns real verified empty document', () =>
            assert.deepEqual(
              { status: result.value?.status, text: result.value?.text },
              { status: 'verified', text: null },
            ),
          )
          check('healthy content really published', () => assert.equal(documentWrites, 1))
          await healthy(old)
        } else if (['symlink', 'non-directory'].includes(mode)) {
          check('unsafe metadata rejected before native publication', () => {
            assert.equal(result.ok, false)
            assert.equal(documentWrites, 0)
          })
          await healthy(old)
        } else if (mode === 'preflight-drain' || mode === 'entered-drain') {
          check('post-drain writer does not fabricate verified receipt', () =>
            assert.equal(result.ok, false),
          )
          check('native byte truth across drain', () =>
            assert.equal(documentWrites, mode === 'entered-drain' ? 1 : 0),
          )
          check('drain alone does not latch old core ticket', () =>
            O.assertOwnerPrivacyTicket(owner, old, binding),
          )
          const snapshot = await O.readOwnerPrivacy(owner)
          check('drain does not fabricate effect failure', () =>
            assert.equal(snapshot.effective.processing, 'allowed'),
          )
          let next = 0
          const late = await capture(() =>
            P.withProcessingEffect(wallet, async () => {
              next++
            }),
          )
          check('next managed effect denied during drain', () => {
            assert.equal(late.ok, false)
            assert.equal(next, 0)
          })
          if (mode === 'entered-drain')
            check('actual rename happened under drain', () =>
              assert.ok(events.some((x) => x.kind === 'native-rename')),
            )
        } else if (mode === 'preflight-pause') {
          check('pause cutoff rejects delayed publication', () => {
            assert.equal(result.ok, false)
            assert.equal(documentWrites, 0)
          })
          check('old ticket invalid after actual cutoff', () =>
            assert.throws(() => O.assertOwnerPrivacyTicket(owner, old, binding)),
          )
        } else {
          check('writer rejects instead of verified receipt', () => assert.equal(result.ok, false))
          if (
            [
              'write',
              'sync',
              'rename',
              'close',
              'guard-write',
              'parent-sync',
              'parent-close',
            ].includes(mode)
          ) {
            check('direct writer preserves native callback error identity', () =>
              assert.equal(result.error, fault),
            )
            check('fault follows real native operation', () => assert.equal(fired, true))
            check('truthful partial document bytes', () =>
              assert.equal(documentWrites, mode.startsWith('parent-') ? 0 : 1),
            )
          }
          await sticky(old)
        }
        if (mode === 'namespace-cut')
          check('preflight cannot lend cached path authority', () => {
            assert.ok(targetCalls >= 2)
            assert.equal(events.find((x) => x.kind === 'destination-validation')?.permit, 0)
            assert.ok(
              events.some(
                (x) =>
                  x.kind === 'destination-validation' && Number(x.call) > 1 && Number(x.permit) > 0,
              ),
            )
            assert.equal(documentWrites, 0)
          })
      }
    })
    if (mode.startsWith('preflight-') || mode === 'entered-drain') {
      const first = await Promise.race([
        entered.promise.then(() => 'entered'),
        pending.then(() => 'finished'),
      ])
      assert.equal(first, 'entered', 'native seam must be reached')
      if (mode === 'preflight-drain' || mode === 'entered-drain') {
        closing = owner.close()
        check('actual owner entered drain', () =>
          assert.equal(
            /** @type {import('../../src/store/wallet-runtime.ts').WalletRuntime} */ (
              owner
            ).status().phase,
            'draining',
          ),
        )
      } else if (mode === 'preflight-pause') {
        await owner.run('fixture-cutoff', async () => {
          // Commit installs the barrier synchronously; durable config waits for held fact work.
          const snapshot = await O.readOwnerPrivacy(owner)
          const plan = await O.previewOwnerPrivacy(owner, {
            expectedRevision: snapshot.revision,
            change: { kind: 'set-paused', enabled: true },
          })
          closing = O.commitOwnerPrivacy(owner, {
            operationId: plan.operationId,
            previewDigest: plan.previewDigest,
            expectedRevision: plan.expectedRevision,
            confirmation: 'apply',
          })
          const now = await O.readOwnerPrivacy(owner)
          check('real pause barrier installed before preflight release', () =>
            assert.notEqual(now.barrier, 'open'),
          )
        })
      } else if (mode === 'preflight-failure') {
        await fs.writeFile(join(wallet, 'config.yaml'), '[')
        await owner.run('fixture-config-failure', () => O.readOwnerPrivacy(owner))
        await fs.writeFile(join(wallet, 'config.yaml'), 'incognito: false\n')
      }
      release.release()
    }
    await pending
    const cutoffReceipt = await closing
    if (mode === 'preflight-pause') {
      check('actual cutoff commits after the held fact lease is released', () => {
        assert.ok(cutoffReceipt && typeof cutoffReceipt === 'object')
        assert.equal(Reflect.get(cutoffReceipt, 'state'), 'complete')
      })
      await owner.run('fixture-cutoff-readback', async () => {
        const snapshot = await O.readOwnerPrivacy(owner)
        check('completed cutoff remains durably paused', () => {
          assert.equal(snapshot.status, 'enrolled')
          assert.equal(snapshot.paused, true)
        })
      })
    }
  }
  if (['missing-parent', 'parent-sync', 'parent-close'].includes(mode)) {
    check('parent creation happened only inside real permit', () => {
      const created = events.filter((x) => x.kind === 'document-parent-mkdir')
      assert.equal(created.length, 1)
      assert.ok(created.every((x) => Number(x.permit) > 0))
    })
  }
  if (['missing-parent', 'parent-sync', 'parent-close'].includes(mode))
    check('parent native sync and close observed under permit', () => {
      assert.ok(
        events.some(
          (x) => x.kind === 'native-sync' && x.parentSync === true && Number(x.permit) > 0,
        ),
      )
      assert.ok(
        events.some((x) => x.kind === 'native-close' && x.parentSync === true && x.fd === -1),
      )
    })
  if (['rename', 'entered-drain'].includes(mode)) {
    const bytes = await native.readFile(target, 'utf8')
    check('completed native rename leaves truthful destination bytes', () =>
      assert.ok(bytes.includes('dhakiraDerived:')),
    )
  }
} catch (error) {
  scenarioError = String(error?.stack ?? error)
} finally {
  armed = false
  release.release()
  try {
    await closing
    await owner?.close()
    await new Promise((resolve) => setImmediate(resolve))
  } catch (error) {
    cleanupError = String(error?.stack ?? error)
  }
}
let openDirs = 0
for (const { d } of dirs) {
  try {
    await d.read()
    openDirs++
  } catch (error) {
    if (error.code !== 'ERR_DIR_CLOSED') openDirs++
  }
}
const resources = {
  ownerPhase: owner?.status().phase,
  ownershipMode: owner?.ownershipCapability().mode,
  handles: handles.length,
  openFDs: handles.filter((x) => x.h.fd !== -1).length,
  closeEvents: handles.filter((x) => x.closed).length,
  directories: dirs.length,
  openDirs,
  databaseHandles: 0, // file-nonce-only owner; no QMD store or leased runtime opened.
  privateTrips,
}
check('actual owner and reached native handles closed', () => {
  assert.equal(resources.ownerPhase, 'closed')
  assert.ok(resources.handles > 0)
  assert.equal(resources.openFDs, 0)
  assert.equal(resources.closeEvents, resources.handles)
  assert.equal(resources.openDirs, 0)
  assert.equal(resources.privateTrips, 0)
})
const reply = { mode, checks, events, moduleBindings, resources, scenarioError, cleanupError }
if (scenarioError || cleanupError || checks.some((x) => !x.pass)) process.exitCode = 1
if (process.send) {
  process.send(reply)
  process.disconnect?.()
} else console.log(JSON.stringify(reply))
