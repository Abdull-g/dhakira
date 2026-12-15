// Owned synthetic subprocess: actual SQLite contention, no raw descriptor access.
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const wallet = await realpath(process.argv[2])
const rel = relative(await realpath(tmpdir()), wallet)
if (
  !rel ||
  rel.startsWith('..') ||
  basename(wallet) !== 'wallet' ||
  !basename(dirname(wallet)).startsWith('wallet-inventory-')
)
  throw new Error('synthetic-wallet-required')
let database
let reply = { event: 'failed' }
try {
  database = new DatabaseSync(join(wallet, '.wallet-runtime-lease', 'owner.sqlite'), {
    timeout: 0,
    allowExtension: false,
  })
  database.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE')
  reply = { event: 'acquired' }
} catch (error) {
  reply = error?.errcode === 5 ? { event: 'busy', errcode: 5 } : { event: 'failed' }
} finally {
  if (database) {
    database.close()
  }
}
if (database && database.isOpen !== false) throw new Error('synthetic-close-unconfirmed')
process.send?.(reply)
process.disconnect?.()
