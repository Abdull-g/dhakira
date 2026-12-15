import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'

const [mode, wallet] = process.argv.slice(2)
const path = join(wallet, 'config.yaml')
const nativeOpen = fs.open.bind(fs)
const handles = []
let fault = null
let injected = 0
let owner
const code = (e) => e?.code ?? e?.name ?? 'unknown'
const gate = () => {
  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })
  return { promise, resolve }
}
let nativeReadEntered
let nativeReadRelease
let closeEntered
let closeRelease
let deferClose = false
fs.open = async (...args) => {
  const file = await nativeOpen(...args)
  if (String(args[0]) !== path) return file
  handles.push(file)
  const read = file.read.bind(file)
  const close = file.close.bind(file)
  file.close = async () => {
    if (deferClose) {
      deferClose = false
      closeEntered.resolve()
      await closeRelease.promise
    }
    await close()
  }
  file.read = async (...values) => {
    if (fault === 'read-pending') {
      fault = null
      injected++
      nativeReadEntered.resolve()
      await nativeReadRelease.promise
    }
    const result = await read(...values)
    if (fault === 'read-after') {
      fault = null
      injected++
      throw new Error('PRIVATE synthetic after-native-read detail')
    }
    return result
  }
  if (fault === 'open-after') {
    fault = null
    injected++
    throw new Error('PRIVATE synthetic after-native-open detail')
  }
  return file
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
  withOwnerPrivacyEffect,
  assertOwnerPrivacyEffect,
} = await import('../../../src/store/owner-privacy.ts')
const binding = {
  purpose: 'capture',
  scope: {
    projectId: 'explicit:latch',
    projectSource: 'explicit',
    tool: 'codex',
    nativeSessionId: 'native-one',
  },
}
const unknownRequest = (revision) => ({
  operationId: 'pop_' + 'f'.repeat(32),
  previewDigest: 'e'.repeat(64),
  expectedRevision: revision,
  confirmation: 'apply',
})
const previewRequest = (revision) => ({
  expectedRevision: revision,
  change: { kind: 'set-paused', enabled: true },
})
const asCommit = (p) => ({
  operationId: p.operationId,
  previewDigest: p.previewDigest,
  expectedRevision: p.expectedRevision,
  confirmation: 'apply',
})
async function rejection(work) {
  try {
    await work()
    return 'allowed'
  } catch (e) {
    return code(e)
  }
}
function ticketCode(ticket) {
  try {
    assertOwnerPrivacyTicket(owner, ticket, binding)
    return 'allowed'
  } catch (e) {
    return code(e)
  }
}
async function laterChecks(ticket, out) {
  out.oldTicket = ticketCode(ticket)
  out.oldEffectRan = false
  out.oldEffect = await rejection(() =>
    withOwnerPrivacyEffect(owner, ticket, binding, async (permit) => {
      await assertOwnerPrivacyEffect(owner, permit)
      out.oldEffectRan = true
    }),
  )
  out.after = await readOwnerPrivacy(owner)
  out.freshEffectRan = false
  out.freshAdmission = await rejection(async () => {
    const fresh = await admitOwnerPrivacy(owner, binding)
    await withOwnerPrivacyEffect(owner, fresh, binding, async (permit) => {
      await assertOwnerPrivacyEffect(owner, permit)
      out.freshEffectRan = true
    })
  })
}
const out = { mode }
try {
  await fs.writeFile(path, 'incognito: false\n# preserve known policy bytes\n')
  owner = await openWalletRuntime(wallet)
  await owner.run(mode, async () => {
    const ticket = await admitOwnerPrivacy(owner, binding)
    const revision = (await readOwnerPrivacy(owner)).revision
    if (mode === 'control') {
      await laterChecks(ticket, out)
      return
    }
    if (mode === 'read-failure-close-pending') {
      closeEntered = gate()
      closeRelease = gate()
      deferClose = true
      fault = 'read-after'
      const pending = rejection(() => admitOwnerPrivacy(owner, binding))
      await closeEntered.promise
      out.ticketWhileClosePending = ticketCode(ticket)
      out.handlesWhileClosePending = handles.filter((file) => file.fd >= 0).length
      out.effectWhileClosePending = false
      await rejection(() =>
        withOwnerPrivacyEffect(owner, ticket, binding, async (permit) => {
          await assertOwnerPrivacyEffect(owner, permit)
          out.effectWhileClosePending = true
        }),
      )
      closeRelease.resolve()
      out.failedCall = await pending
    } else if (mode === 'entered-effect') {
      const entered = gate(),
        release = gate()
      const effect = withOwnerPrivacyEffect(owner, ticket, binding, async (permit) => {
        await assertOwnerPrivacyEffect(owner, permit)
        entered.resolve()
        await release.promise
        out.enteredPermit = await rejection(() => assertOwnerPrivacyEffect(owner, permit))
      })
      await entered.promise
      fault = 'read-after'
      out.failedCall = await rejection(() => admitOwnerPrivacy(owner, binding))
      release.resolve()
      await effect
    } else if (mode === 'commit-during-read-failure') {
      const p = await previewOwnerPrivacy(owner, previewRequest(revision))
      const entered = gate(),
        release = gate()
      const effect = withOwnerPrivacyEffect(owner, ticket, binding, async (permit) => {
        await assertOwnerPrivacyEffect(owner, permit)
        entered.resolve()
        await release.promise
      })
      await entered.promise
      const commit = commitOwnerPrivacy(owner, asCommit(p), { timeoutMs: 3000 })
      fault = 'read-after'
      out.failedSnapshot = await readOwnerPrivacy(owner)
      release.resolve()
      await effect
      out.commit = await commit
    } else if (mode === 'admission-in-flight') {
      nativeReadEntered = gate()
      nativeReadRelease = gate()
      fault = 'read-pending'
      const pending = rejection(() => admitOwnerPrivacy(owner, binding))
      await nativeReadEntered.promise
      fault = 'read-after'
      out.failedCall = await rejection(() => previewOwnerPrivacy(owner, previewRequest(revision)))
      nativeReadRelease.resolve()
      out.inFlightAdmission = await pending
    } else {
      fault = mode === 'open-after' ? 'open-after' : 'read-after'
      if (mode === 'admission-read')
        out.failedCall = await rejection(() => admitOwnerPrivacy(owner, binding))
      else if (mode === 'preview-read')
        out.failedCall = await rejection(() => previewOwnerPrivacy(owner, previewRequest(revision)))
      else if (mode === 'replay-read')
        out.failedCall = await rejection(() => commitOwnerPrivacy(owner, unknownRequest(revision)))
      else if (mode === 'operation-read')
        out.failedOperation = await readOwnerPrivacyOperation(
          owner,
          unknownRequest(revision).operationId,
        )
      else out.failedSnapshot = await readOwnerPrivacy(owner)
    }
    await laterChecks(ticket, out)
  })
  out.close = await rejection(() => owner.close({ timeoutMs: 1500 }))
  out.openHandles = handles.filter((h) => h.fd >= 0).length
  if (out.close !== 'allowed') {
    out.contender = await rejection(async () => {
      const contender = await openWalletRuntime(wallet)
      await contender.close()
    })
  }
  out.injected = injected
  out.handleCount = handles.length
  out.rawConfig = await fs.readFile(path, 'utf8')
} catch (e) {
  out.fixtureError = code(e)
  out.injected = injected
}
process.send?.(out)
// Parent observes this actual process close before deleting its own synthetic wallet.
process.once('message', (value) => {
  if (value === 'exit') process.exit(0)
})
