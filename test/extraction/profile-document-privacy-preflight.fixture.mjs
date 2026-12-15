// Native observers install before application imports; owner/store objects stay unchanged.
import assert from 'node:assert/strict'
import { createHook } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { basename, dirname, join } from 'node:path'

const [mode, wallet] = process.argv.slice(2)
assert.ok(mode && wallet)
/** @type {Array<{name:string,pass:boolean,error?:string}>} */
const checks = []
/** @type {Array<Record<string, any>>} */
const events = []
/** @type {Array<{path:string,h:import('node:fs/promises').FileHandle,closed:boolean}>} */
const handles = []
/** @type {Array<{path:string,d:import('node:fs').Dir}>} */
const dirs = []
/** @type {Map<number,{id:number,resource:any,destroyed:boolean,production:boolean}>} */
const timers = new Map()
/** @type {import('../../src/store/wallet-runtime.ts').WalletRuntime | undefined} */
let owner
let armed = false,
  fired = false,
  metadataCalls = 0,
  privateTrips = 0
const target = join(wallet, 'profile.md')
const raw = {
  open: fs.open.bind(fs),
  lstat: fs.lstat.bind(fs),
  rename: fs.rename.bind(fs),
  readFile: fs.readFile.bind(fs),
  opendir: fs.opendir.bind(fs),
}
const event = (type, data = {}) => events.push({ sequence: events.length, type, ...data })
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
const capture = async (work) => {
  try {
    return { ok: true, value: await work(), error: undefined }
  } catch (error) {
    return { ok: false, value: undefined, error }
  }
}
function barrier() {
  /** @type {() => void} */
  let release = () => {
    throw Error('unconstructed barrier')
  }
  const promise = new Promise((resolve) => {
    release = () => resolve(undefined)
  })
  return { promise, release }
}
const reached = barrier(),
  resume = barrier()
const held = mode.startsWith('held-')
const hook = createHook({
  init(id, type, _trigger, resource) {
    if (type === 'Timeout')
      timers.set(id, {
        id,
        resource,
        destroyed: false,
        production: new Error().stack?.includes('/src/') ?? false,
      })
  },
  destroy(id) {
    const timer = timers.get(id)
    if (timer) timer.destroyed = true
  },
}).enable()
const protect = (path) => {
  if (
    String(path)
      .split('/')
      .some((n) =>
        n
          .normalize('NFKC')
          .toLowerCase()
          // biome-ignore lint/suspicious/noMisleadingCharacterClass: These format codepoints are intentionally matched independently.
          .replace(/[\u00ad\u034f\u200b-\u200d\ufeff\ufe0f]/g, '')
          .startsWith('.wallet-runtime-lease'),
      )
  ) {
    privateTrips++
    throw Error('private lease payload forbidden')
  }
}
fs.readFile = (...args) => {
  protect(args[0])
  return Reflect.apply(raw.readFile, fs, args)
}
fs.open = async (...args) => {
  protect(args[0])
  const h = await raw.open(...args),
    path = String(args[0])
  if (!path.startsWith(wallet + '/') && path !== wallet) return h
  const rec = { path, h, closed: false }
  handles.push(rec)
  Reflect.get(h, 'once').call(h, 'close', () => {
    rec.closed = true
  })
  if (armed && dirname(path) === wallet && basename(path).startsWith('.atomic-')) {
    event('profile-temp-open', { path, permit: permitCount() })
    const write = h.writeFile.bind(h)
    h.writeFile = async (...values) => {
      const result = await write(...values)
      event('profile-native-write', {
        bytes: Buffer.byteLength(String(values[0])),
        sha256: createHash('sha256').update(String(values[0])).digest('hex'),
        permit: permitCount(),
      })
      return result
    }
  }
  return h
}
fs.opendir = async (...args) => {
  protect(args[0])
  const d = await raw.opendir(...args)
  if (String(args[0]).startsWith(wallet)) dirs.push({ path: String(args[0]), d })
  return d
}
fs.lstat = async (...args) => {
  if (armed && String(args[0]) === target) {
    metadataCalls++
    event('profile-metadata', { call: metadataCalls, permit: permitCount() })
    if (metadataCalls === 1 && held) {
      const result = await capture(() => Reflect.apply(raw.lstat, fs, args))
      event('held-native-metadata-result', {
        ok: result.ok,
        code: result.error?.code ?? null,
        permit: permitCount(),
      })
      reached.release()
      await resume.promise
      if (!result.ok) throw result.error
      return result.value
    }
  }
  return Reflect.apply(raw.lstat, fs, args)
}
/** @type {Error | undefined} */
let fault
fs.rename = async (...args) => {
  const result = await raw.rename(...args)
  if (armed && String(args[1]) === target) {
    event('profile-native-rename', { permit: permitCount() })
    if (['guard-after-rename', 'native-error'].includes(mode) && !fired) {
      fired = true
      throw fault
    }
    if (mode === 'entered-drain' && !fired) {
      fired = true
      reached.release()
      await resume.promise
    }
  }
  return result
}
syncBuiltinESMExports()
const R = await import('../../src/store/wallet-runtime.ts')
const O = await import('../../src/store/owner-privacy.ts')
const P = await import('../../src/store/automatic-privacy.ts')
const L = await import('../../src/store/wallet-lock.ts')
const D = await import('../../src/synthesis/manifest.ts')
const G = await import('../../src/synthesis/regenerate.ts')
const F = await import('../../src/extraction/profile-gen.ts')
const Y = await import('../../src/store/policy.ts')
const C = await import('../../src/config/defaults.ts')
const project = 'tag:profile-preflight'
/** @type {import('../../src/store/owner-privacy.ts').PrivacyAdmissionRequest} */
const binding = {
  purpose: 'processing',
  scope: {
    projectId: project,
    projectSource: 'explicit',
    tool: 'codex',
    nativeSessionId: 'profile-native',
  },
}
function actualOwner() {
  assert.ok(owner)
  return owner
}
const profile = () => F.regenerateProfile(wallet, C.getDefaults().extraction)
async function allowed(old) {
  check('old ticket retains authority', () =>
    O.assertOwnerPrivacyTicket(actualOwner(), old, binding),
  )
  const fresh = await capture(() => O.admitOwnerPrivacy(actualOwner(), binding))
  check('fresh ticket retains authority', () => assert.equal(fresh.ok, true))
  const snapshot = await O.readOwnerPrivacy(actualOwner())
  check('same owner remains effectively allowed', () =>
    assert.equal(snapshot.effective.processing, 'allowed'),
  )
}
async function blocked(old) {
  const snapshot = await O.readOwnerPrivacy(actualOwner())
  check('readable config cannot clear sticky failure', () =>
    assert.equal(snapshot.effective.processing, 'blocked'),
  )
  check('old ticket remains denied', () =>
    assert.throws(() => O.assertOwnerPrivacyTicket(actualOwner(), old, binding)),
  )
  const fresh = await capture(() => O.admitOwnerPrivacy(actualOwner(), binding))
  check('fresh ticket remains denied', () => {
    assert.equal(fresh.ok, false)
    assert.equal(fresh.error.code, 'privacy_blocked')
  })
  let calls = 0
  const next = await capture(() =>
    P.withProcessingEffect(wallet, async () => {
      calls++
    }),
  )
  check('later effect never enters', () => {
    assert.equal(next.ok, false)
    assert.equal(calls, 0)
  })
}
async function change(enabled) {
  const current = actualOwner(),
    snap = await O.readOwnerPrivacy(current)
  assert.ok(snap.revision)
  const plan = await O.previewOwnerPrivacy(current, {
    expectedRevision: snap.revision,
    change: { kind: 'set-paused', enabled },
  })
  return O.commitOwnerPrivacy(current, {
    operationId: plan.operationId,
    previewDigest: plan.previewDigest,
    expectedRevision: plan.expectedRevision,
    confirmation: 'apply',
  })
}
/** @type {Promise<unknown> | undefined} */
let closing, cutoff
let scenarioError = null,
  cleanupError = null
try {
  await fs.mkdir(wallet, { recursive: true })
  await fs.writeFile(join(wallet, 'config.yaml'), 'incognito: false\n')
  owner = await R.openWalletRuntime(wallet)
  check('real file-nonce owner', () =>
    assert.equal(actualOwner().ownershipCapability().mode, 'file-nonce-only'),
  )
  if (mode !== 'missing-policy')
    await owner.run('profile:policy', () =>
      Y.initializeVerifiedPolicy(wallet, { mode: 'same-project', acknowledgeLegacyOmission: true }),
    )
  if (mode === 'shared-invalid') await fs.mkdir(target)
  if (['healthy-existing', 'missing-policy'].includes(mode))
    await fs.writeFile(target, 'HISTORICAL_PRIVATE_PROFILE_CANARY')
  fault =
    mode === 'guard-after-rename'
      ? new P.ProcessingHeldError()
      : new Error('native secret failure must not escape')
  if (mode === 'enrolled') {
    await owner.run('profile:pause', () => change(true))
    await owner.run('profile:resume', () => change(false))
    await owner.run('profile:enrolled', async () => {
      const snap = await O.readOwnerPrivacy(actualOwner())
      check('genuinely enrolled unpaused and not latched', () => {
        assert.equal(snap.status, 'enrolled')
        assert.equal(snap.paused, false)
        assert.equal(snap.barrier, 'open')
        assert.equal(snap.effective.processing, 'allowed')
      })
      armed = true
      const result = await profile()
      check('aggregate profile stays held after real enrollment', () => {
        assert.equal(result.ok, false)
        assert.ok(!result.ok && P.isProcessingHeld(result.error))
      })
      check('enrolled hold precedes validation and writes', () => {
        assert.equal(metadataCalls, 0)
        assert.equal(events.length, 0)
      })
    })
  } else {
    const task = P.withProcessingActivity(
      wallet,
      async () =>
        L.withWalletWriteLock(wallet, async () => {
          const old = await O.admitOwnerPrivacy(actualOwner(), binding)
          armed = true
          const result = await profile()
          event('public-profile-result', {
            ok: result.ok,
            error: result.ok ? null : result.error.message,
            held: !result.ok && P.isProcessingHeld(result.error),
            sameFault: !result.ok && result.error === fault,
          })
          const writes = events.filter((e) => e.type === 'profile-native-write')
          if (mode === 'shared-invalid') {
            check('invalid profile keeps sanitized public failure contract', () => {
              assert.equal(result.ok, false)
              assert.equal(!result.ok && result.error.message, 'Verified profile generation failed')
            })
            check('invalid profile performs zero temp opens and native writes', () => {
              assert.equal(events.filter((e) => e.type === 'profile-temp-open').length, 0)
              assert.equal(writes.length, 0)
            })
            check('invalid profile validation holds no publication permit', () => {
              const metadata = events.filter((e) => e.type === 'profile-metadata')
              assert.ok(metadata.length > 0)
              assert.ok(metadata.every((e) => e.permit === 0))
            })
            const info = await raw.lstat(target)
            check('invalid target is still the original directory', () =>
              assert.ok(info.isDirectory()),
            )
            await allowed(old)
            // Keep the same real owner, processing frame AND fact lease for the next project.
            const next = await G.regenerateProjectDocs(wallet, C.getDefaults().extraction, [
              project,
            ])
            check('next real project succeeds under same owner and fact lease', () =>
              assert.deepEqual(
                next.results.map((x) => x.status),
                ['verified-empty'],
              ),
            )
            const loaded = await capture(() =>
              D.loadVerifiedDocument(wallet, 'project-brief', project),
            )
            check('next project has actual verified readback', () => {
              assert.equal(loaded.ok, true)
              assert.equal(loaded.value?.status, 'verified')
            })
          } else if (['healthy-absent', 'healthy-existing', 'held-healthy'].includes(mode)) {
            check('healthy real profile returns empty public value', () =>
              assert.deepEqual(result, { ok: true, value: '' }),
            )
            check('one real profile write uses exactly one publication permit', () => {
              assert.equal(writes.length, 1)
              assert.equal(writes[0].permit, 1)
            })
            const bytes = await raw.readFile(target, 'utf8'),
              doc = await D.loadVerifiedDocument(wallet, 'profile', 'global')
            check('manifest exists without global disclosure', () => {
              assert.ok(bytes.includes('dhakiraDerived:'))
              assert.ok(!bytes.includes('HISTORICAL_PRIVATE_PROFILE_CANARY'))
              assert.deepEqual(doc.sourceRefs, [])
              assert.equal(doc.status, 'verified')
              assert.equal(doc.text, null)
            })
            await allowed(old)
          } else if (mode === 'missing-policy') {
            check(
              'missing-policy historical omission is public empty success, not verified output',
              () => assert.deepEqual(result, { ok: true, value: '' }),
            )
            const bytes = await raw.readFile(target, 'utf8'),
              doc = await D.loadVerifiedDocument(wallet, 'profile', 'global')
            check('historical bytes unchanged and never disclosed', () => {
              assert.equal(bytes, 'HISTORICAL_PRIVATE_PROFILE_CANARY')
              assert.equal(doc.status, 'policy-needs-review')
              assert.equal(doc.text, null)
              assert.equal(writes.length, 0)
              assert.equal(metadataCalls, 0)
            })
            await allowed(old)
          } else if (['guard-after-rename', 'native-error'].includes(mode)) {
            check('fault follows native bytes and real rename', () => {
              assert.equal(fired, true)
              assert.equal(writes.length, 1)
              assert.ok(events.some((e) => e.type === 'profile-native-rename'))
            })
            check('public held-versus-sanitized error contract unchanged', () => {
              assert.equal(result.ok, false)
              if (!result.ok) {
                if (mode === 'guard-after-rename') {
                  assert.equal(result.error, fault)
                  assert.ok(P.isProcessingHeld(result.error))
                } else {
                  assert.notEqual(result.error, fault)
                  assert.equal(result.error.message, 'Verified profile generation failed')
                  assert.equal(P.isProcessingHeld(result.error), false)
                }
              }
            })
            const bytes = await raw.readFile(target, 'utf8')
            check('truthful native bytes retained after rejected receipt', () =>
              assert.ok(bytes.includes('dhakiraDerived:')),
            )
            await blocked(old)
          } else if (mode === 'held-failure') {
            check('real privacy failure denies held continuation without writing', () => {
              assert.equal(result.ok, false)
              assert.equal(writes.length, 0)
            })
            await blocked(old)
          } else if (mode === 'held-pause') {
            check('actual pause blocks held continuation', () => {
              assert.equal(result.ok, false)
              assert.equal(writes.length, 0)
              assert.throws(() => O.assertOwnerPrivacyTicket(actualOwner(), old, binding))
            })
          } else if (['held-drain', 'entered-drain'].includes(mode)) {
            check('drain never fabricates public profile success', () =>
              assert.equal(result.ok, false),
            )
            check('entered-versus-unentered truthful byte accounting', () =>
              assert.equal(writes.length, mode === 'entered-drain' ? 1 : 0),
            )
            check('drain alone does not poison core ticket', () =>
              O.assertOwnerPrivacyTicket(actualOwner(), old, binding),
            )
            const snap = await O.readOwnerPrivacy(actualOwner())
            check('core privacy remains allowed during owner drain', () =>
              assert.equal(snap.effective.processing, 'allowed'),
            )
            let count = 0
            const next = await capture(() =>
              P.withProcessingEffect(wallet, async () => {
                count++
              }),
            )
            check('no late managed effect during drain', () => {
              assert.equal(next.ok, false)
              assert.equal(count, 0)
            })
            if (mode === 'entered-drain') {
              const bytes = await raw.readFile(target, 'utf8')
              check('successfully renamed bytes survive drain honestly', () =>
                assert.ok(bytes.includes('dhakiraDerived:')),
              )
            }
          } else throw Error('unknown profile scenario ' + mode)
        }),
      owner,
    )
    if (held || mode === 'entered-drain') {
      assert.equal(
        await Promise.race([reached.promise.then(() => true), task.then(() => false)]),
        true,
        'real native seam reached',
      )
      check('held seam uses correct permit boundary', () =>
        assert.equal(events.at(-1)?.permit, mode === 'entered-drain' ? 1 : 0),
      )
      if (mode === 'held-drain' || mode === 'entered-drain') {
        closing = owner.close()
        check('actual owner is draining', () =>
          assert.equal(actualOwner().status().phase, 'draining'),
        )
      }
      if (mode === 'held-failure') {
        await fs.writeFile(join(wallet, 'config.yaml'), '[')
        await owner.run('profile:failure', () => O.readOwnerPrivacy(actualOwner()))
        await fs.writeFile(join(wallet, 'config.yaml'), 'incognito: false\n')
      }
      if (mode === 'held-pause')
        await owner.run('profile:cutoff', async () => {
          const current = actualOwner(),
            snap = await O.readOwnerPrivacy(current)
          assert.ok(snap.revision)
          const plan = await O.previewOwnerPrivacy(current, {
            expectedRevision: snap.revision,
            change: { kind: 'set-paused', enabled: true },
          })
          cutoff = O.commitOwnerPrivacy(current, {
            operationId: plan.operationId,
            previewDigest: plan.previewDigest,
            expectedRevision: plan.expectedRevision,
            confirmation: 'apply',
          })
          const now = await O.readOwnerPrivacy(current)
          check('actual cutoff barrier precedes metadata release', () =>
            assert.notEqual(now.barrier, 'open'),
          )
        })
      resume.release()
    }
    await task
    await closing
    if (cutoff) {
      const receipt = await cutoff
      check('real pause commits after lease release', () => {
        assert.ok(receipt && typeof receipt === 'object')
        assert.equal(Reflect.get(receipt, 'state'), 'complete')
      })
      await owner.run('profile:pause-readback', async () => {
        const snap = await O.readOwnerPrivacy(actualOwner())
        check('durable pause readback is enrolled and paused', () => {
          assert.equal(snap.status, 'enrolled')
          assert.equal(snap.paused, true)
        })
      })
    }
  }
} catch (error) {
  scenarioError = String(error?.stack ?? error)
} finally {
  armed = false
  resume.release()
  try {
    await cutoff
    await closing
    await owner?.close()
    await new Promise(setImmediate)
    await new Promise(setImmediate)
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
hook.disable()
const resources = {
  ownerPhase: owner?.status().phase ?? 'absent',
  ownerMode: owner?.ownershipCapability().mode ?? 'absent',
  handles: handles.length,
  openFDs: handles.filter((x) => x.h.fd !== -1).length,
  closeEvents: handles.filter((x) => x.closed).length,
  files: handles.map((x) => ({ path: x.path, fd: x.h.fd, closeObserved: x.closed })),
  directories: dirs.length,
  openDirs,
  privateTrips,
  timers: [...timers.values()].map(({ resource, ...row }) => ({
    ...row,
    nativeDestroyed: resource._destroyed === true,
  })),
  publicDBs: 0,
}
check('actual owner and every observed native resource settle before cleanup', () => {
  assert.equal(resources.ownerPhase, 'closed')
  assert.equal(resources.ownerMode, 'file-nonce-only')
  assert.ok(handles.length > 0)
  assert.equal(resources.openFDs, 0)
  assert.equal(resources.closeEvents, handles.length)
  assert.equal(openDirs, 0)
  assert.equal(privateTrips, 0)
  assert.ok(resources.timers.every((t) => t.destroyed))
})
const reply = {
  mode,
  checks,
  events,
  resources,
  scenarioError,
  cleanupError,
  limits:
    'Actual unchanged file-nonce owner and native handles. No public DB constructed. Dir and timer proof only when reached; no private lease payload read.',
}
if (process.send) process.send(reply)
console.log(JSON.stringify(reply))
if (scenarioError || cleanupError || checks.some((c) => !c.pass)) process.exitCode = 1
