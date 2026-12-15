// SQL-only approved contender. Never fs.open/read/hash/copy the private inode.

import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'

let database
let result = 'unexpected'
try {
  database = new DatabaseSync(join(workerData, '.wallet-runtime-lease', 'owner.sqlite'), {
    timeout: 0,
    allowExtension: false,
  })
  database.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE')
  database.exec('ROLLBACK')
  result = 'free'
} catch (error) {
  if (typeof error.errcode === 'number' && (error.errcode & 255) === 5) result = 'busy'
} finally {
  database?.close()
}
parentPort.postMessage({ result, closed: !database || database.isOpen === false })
