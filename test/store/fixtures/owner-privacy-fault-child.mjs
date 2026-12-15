// Synthetic owned process only. Patches real Node fs methods, never the service API.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { basename, join } from 'node:path'

const [mode, wallet] = process.argv.slice(2)
const originalOpen = fs.open.bind(fs),
  originalRename = fs.rename.bind(fs)
let armed = false,
  renamed = false,
  triggered = false,
  closeCalls = 0,
  renameCalls = 0,
  reads = 0,
  maxRead = 0
const held = []
let enteredClose
const closeEntered = new Promise((resolve) => {
  enteredClose = resolve
})
const error = () => new Error('synthetic fault: never return this raw text')
fs.rename = async (...args) => {
  if (armed && String(args[1]) === join(wallet, 'config.yaml')) {
    renameCalls++
    if (mode === 'rename-pre') {
      triggered = true
      throw error()
    }
    await originalRename(...args)
    renamed = true
    if (mode === 'rename-post') {
      triggered = true
      throw error()
    }
    return
  }
  return originalRename(...args)
}
fs.open = async (...args) => {
  const h = await originalOpen(...args)
  const path = String(args[0]),
    base = basename(path)
  if (
    path === join(wallet, 'config.yaml') ||
    base.startsWith('.owner-privacy-') ||
    path === wallet
  ) {
    held.push(h)
    const close = h.close.bind(h),
      sync = h.sync.bind(h),
      read = h.read.bind(h),
      write = h.write.bind(h)
    h.close = async () => {
      if (armed && base.startsWith('.owner-privacy-') && mode.startsWith('close-')) {
        closeCalls++
        triggered = true
        if (mode === 'close-pre') throw error()
        if (mode === 'close-noeffect') return
        if (mode === 'close-pending') {
          enteredClose()
          return new Promise(() => {})
        }
        await close()
        throw error()
      }
      return close()
    }
    h.sync = async () => {
      if (
        armed &&
        ((base.startsWith('.owner-privacy-') && mode.startsWith('sync-temp')) ||
          (path === wallet && mode.startsWith('sync-dir')))
      ) {
        triggered = true
        if (mode.endsWith('post')) await sync()
        throw error()
      }
      return sync()
    }
    h.read = async (...readArgs) => {
      if (path === join(wallet, 'config.yaml')) {
        reads++
        maxRead = Math.max(maxRead, readArgs[2] ?? 0)
      }
      if (armed && renamed && path === join(wallet, 'config.yaml') && mode === 'readback') {
        triggered = true
        throw error()
      }
      if (armed && path === join(wallet, 'config.yaml') && mode === 'read-zero') {
        triggered = true
        return { bytesRead: 0, buffer: readArgs[0] }
      }
      return read(...readArgs)
    }
    h.write = async (...writeArgs) => {
      if (armed && base.startsWith('.owner-privacy-') && mode === 'write-zero') {
        triggered = true
        return { bytesWritten: 0, buffer: writeArgs[0] }
      }
      return write(...writeArgs)
    }
    if (armed && base.startsWith('.owner-privacy-') && mode === 'open-post') {
      triggered = true
      throw error()
    }
  }
  return h
}
syncBuiltinESMExports()
const { openWalletRuntime } = await import('../../../src/store/wallet-runtime.ts')
const {
  readOwnerPrivacy,
  previewOwnerPrivacy,
  commitOwnerPrivacy,
  readOwnerPrivacyOperation,
  admitOwnerPrivacy,
} = await import('../../../src/store/owner-privacy.ts')
await fs.writeFile(join(wallet, 'config.yaml'), '# synthetic only\nincognito: false\n')
const owner = await openWalletRuntime(wallet)
let result
await owner.run('synthetic-fault', async () => {
  const before = await readOwnerPrivacy(owner)
  const p = await previewOwnerPrivacy(owner, {
    expectedRevision: before.revision,
    change: { kind: 'set-paused', enabled: true },
  })
  armed = true
  const request = {
    operationId: p.operationId,
    previewDigest: p.previewDigest,
    expectedRevision: p.expectedRevision,
    confirmation: 'apply',
  }
  const actual = commitOwnerPrivacy(owner, request)
  if (mode === 'close-pending') await closeEntered
  const r =
    mode === 'close-pending'
      ? await commitOwnerPrivacy(owner, request, { timeoutMs: 5 })
      : await actual
  assert.equal(triggered, true)
  assert.equal(r.state, mode === 'close-pending' ? 'pending' : 'unconfirmed')
  assert.equal(r.durable, false)
  assert.equal(r.toRevision, null)
  assert.equal(JSON.stringify(r).includes('synthetic fault'), false)
  if (!mode.startsWith('close-')) armed = false
  const inspection = await readOwnerPrivacyOperation(owner, p.operationId)
  assert.equal(inspection.receipt.state, r.state)
  await assert.rejects(
    admitOwnerPrivacy(owner, {
      purpose: 'capture',
      scope: {
        projectId: 'explicit:p',
        projectSource: 'explicit',
        tool: 't',
        nativeSessionId: 's',
      },
    }),
  )
  result = {
    mode,
    state: r.state,
    barrier: inspection.current.barrier,
    renameCalls,
    closeCalls,
    maxRead,
    reads,
  }
})
const blocker = [
  'close-pre',
  'close-post',
  'close-pending',
  'close-noeffect',
  'open-post',
].includes(mode)
let closed = false
try {
  await owner.close(blocker ? { timeoutMs: 60 } : {})
  closed = true
} catch {}
const firstCloseCalls = closeCalls
try {
  await owner.close({ timeoutMs: 30 })
} catch {}
assert.equal(closeCalls, firstCloseCalls, 'uncertain close must never be retried')
assert.equal(closed, !blocker)
let contenderBlocked = false
if (blocker) {
  try {
    const other = await openWalletRuntime(wallet)
    await other.close()
  } catch {
    contenderBlocked = true
  }
  assert.equal(contenderBlocked, true)
}
const openHandles = held.filter((h) => h.fd !== -1).length
if (
  mode === 'close-pre' ||
  mode === 'close-pending' ||
  mode === 'close-noeffect' ||
  mode === 'open-post'
)
  assert.ok(openHandles > 0)
if (mode === 'close-post') assert.equal(openHandles, 0)
result = {
  ...result,
  closed,
  contenderBlocked,
  openHandles,
  resources: owner.status().resources,
  pending: owner.status().pending.length,
  closeCalls,
}
process.send?.(result)
// Actual resource uncertainty remains held until the parent requests PROCESS EXIT.
process.on('message', (message) => {
  if (message === 'exit') process.exit(0)
})
