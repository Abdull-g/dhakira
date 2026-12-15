import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { basename, join } from 'node:path'

const wallet = process.argv[2]
const original = fs.open.bind(fs)
let armed = false,
  closeCalls = 0
let weakHandle
fs.open = async (...args) => {
  const fd = await original(...args)
  if (armed && basename(String(args[0])).startsWith('.owner-privacy-')) {
    weakHandle = new WeakRef(fd)
    fd.close = async () => {
      closeCalls++
      throw new Error('synthetic uncertain close')
    }
  }
  return fd
}
syncBuiltinESMExports()
const { openWalletRuntime } = await import('../../../src/store/wallet-runtime.ts')
const { readOwnerPrivacy, previewOwnerPrivacy, commitOwnerPrivacy } = await import(
  '../../../src/store/owner-privacy.ts'
)
async function acquireAndDrop() {
  const owner = await openWalletRuntime(wallet)
  const weak = new WeakRef(owner)
  await owner.run('uncertain', async () => {
    const s = await readOwnerPrivacy(owner)
    const p = await previewOwnerPrivacy(owner, {
      expectedRevision: s.revision,
      change: { kind: 'set-paused', enabled: true },
    })
    armed = true
    const r = await commitOwnerPrivacy(owner, {
      operationId: p.operationId,
      previewDigest: p.previewDigest,
      expectedRevision: p.expectedRevision,
      confirmation: 'apply',
    })
    assert.equal(r.state, 'unconfirmed')
  })
  await assert.rejects(owner.close())
  return weak
}
const weakOwner = await acquireAndDrop()
assert.equal(typeof global.gc, 'function')
for (let i = 0; i < 8; i++) {
  await new Promise(setImmediate)
  global.gc()
}
await new Promise(setImmediate)
assert.ok(weakOwner.deref(), 'service must strongly retain an uncertain owner')
assert.ok(weakHandle?.deref(), 'actual uncertain FileHandle must remain strongly held')
assert.ok(weakHandle.deref().fd >= 0)
assert.equal(closeCalls, 1)
await assert.rejects(openWalletRuntime(wallet))
process.send?.({ ownerRetained: true, handleRetained: true, descriptorOpen: true, closeCalls })
// Neither retry closer nor delete wallet before actual OS process exit.
process.on('message', (message) => {
  if (message === 'exit') process.exit(0)
})
