// Actual SQLite VFS contention; never raw-open/read/hash the private inode.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const wallet = process.argv[2]
const originalOpen = fs.open.bind(fs)
let attempts = 0
fs.open = async (...args) => {
  if (String(args[0]) === join(wallet, 'config.yaml')) {
    attempts++
    throw new Error('test boundary forbids raw private alias opening')
  }
  return originalOpen(...args)
}
syncBuiltinESMExports()
const { openLeasedWalletRuntime } = await import('../../../src/store/wallet-runtime.ts')
const { readOwnerPrivacy } = await import('../../../src/store/owner-privacy.ts')
const owner = await openLeasedWalletRuntime(wallet)
const anchor = join(wallet, '.wallet-runtime-lease', 'owner.sqlite')
function held() {
  const db = new DatabaseSync(anchor, { timeout: 0 })
  try {
    assert.throws(() => db.exec('BEGIN EXCLUSIVE'))
    return true
  } finally {
    db.close()
  }
}
const before = held()
await owner.run('alias-inspection', async () => {
  await fs.link(anchor, join(wallet, 'config.yaml'))
  const alias = await fs.lstat(join(wallet, 'config.yaml')),
    source = await fs.lstat(anchor)
  assert.equal(alias.ino, source.ino)
  assert.equal(alias.dev, source.dev)
  assert.equal(alias.nlink, 2)
  assert.equal((await readOwnerPrivacy(owner)).status, 'needs-review')
})
assert.equal(attempts, 0)
const after = held()
// Restore only synthetic link metadata before normal owner's verified close.
await fs.unlink(join(wallet, 'config.yaml'))
await owner.close()
process.send?.({ before, after, attempts, closed: owner.status().phase === 'closed' })
process.on('message', (message) => {
  if (message === 'exit') process.exit(0)
})
