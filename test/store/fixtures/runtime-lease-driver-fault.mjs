import { DatabaseSync } from 'node:sqlite'

const mode = process.argv[2]
let closeAttempts = 0
export const getCloseAttempts = () => closeAttempts
class Database extends DatabaseSync {
  /** @param {string} sql */
  exec(sql) {
    const value = super.exec(sql)
    if (sql === 'BEGIN EXCLUSIVE') {
      if (mode === 'sqlite-transaction-missing') super.exec('ROLLBACK')
      if (mode === 'sqlite-startup-close-throw')
        throw new Error('synthetic acquired-transaction failure')
    }
    return value
  }
  close() {
    closeAttempts++
    if (mode === 'sqlite-close-throw' || mode === 'sqlite-startup-close-throw')
      throw new Error('synthetic close uncertainty')
    if (mode === 'sqlite-close-noop') return
    const value = super.close()
    if (mode === 'sqlite-close-after-throw') throw new Error('synthetic post-close uncertainty')
    return value
  }
}
export async function runtimeLeaseDriver() {
  return { available: true, Database }
}
