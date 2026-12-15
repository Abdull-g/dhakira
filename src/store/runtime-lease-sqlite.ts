// Lazy built-in only. Do not import QMD's private/transitive SQLite, add flags,
// or infer runtime API availability from the newer installed @types/node.
import { isBuiltin } from 'node:module'

export interface LeaseDatabase {
  readonly isOpen: boolean
  readonly isTransaction: boolean
  exec(sql: string): void
  prepare(sql: string): {
    get(): Record<string, unknown> | undefined
    all(): Record<string, unknown>[]
  }
  close(): void
}
export type LeaseDatabaseConstructor = new (
  path: string,
  options: { timeout: number; allowExtension: boolean },
) => LeaseDatabase
export type LeaseDriver =
  | { available: true; Database: LeaseDatabaseConstructor }
  | { available: false; reason: 'sqlite-unavailable' | 'sqlite-api-unavailable' }

let capability: Promise<LeaseDriver> | undefined
export function runtimeLeaseDriver(): Promise<LeaseDriver> {
  capability ??= detect()
  return capability
}
async function detect(): Promise<LeaseDriver> {
  if (!isBuiltin('node:sqlite')) return { available: false, reason: 'sqlite-unavailable' }
  let Database: LeaseDatabaseConstructor
  try {
    const module = await import('node:sqlite')
    Database = module.DatabaseSync as unknown as LeaseDatabaseConstructor
  } catch {
    return { available: false, reason: 'sqlite-unavailable' }
  }
  // Node22.0 lacks the module; 22.5-12 needs a flag we never set; 22.13-15
  // lacks isTransaction. Probe an isolated memory DB, never the wallet inode.
  let probe: LeaseDatabase | undefined
  try {
    probe = new Database(':memory:', { timeout: 0, allowExtension: false })
    if (
      probe.isOpen !== true ||
      probe.isTransaction !== false ||
      typeof probe.prepare !== 'function' ||
      typeof probe.exec !== 'function' ||
      typeof probe.close !== 'function'
    )
      throw new Error('api')
    const statement = probe.prepare('SELECT 1 AS ready')
    if (statement.get()?.ready !== 1 || statement.all()[0]?.ready !== 1)
      throw new Error('statement-api')
    probe.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE')
    if ((probe.isTransaction as boolean) !== true) throw new Error('transaction-api')
    probe.exec('ROLLBACK')
    probe.close()
    if ((probe.isOpen as boolean) !== false) throw new Error('close-api')
    return { available: true, Database }
  } catch {
    // This DB contains no wallet data, has no filesystem lock and no users.
    try {
      probe?.close()
    } catch {
      /* unavailable, never stronger capability */
    }
    return { available: false, reason: 'sqlite-api-unavailable' }
  }
}
