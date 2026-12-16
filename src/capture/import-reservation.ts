// Deny-only capture entry, read-span and short publisher checks. Never grants permission.
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Stats } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { join, parse } from 'node:path'
import { WalletImportReader } from '../store/wallet-import-reader.js'
import { currentWalletRuntime, type WalletRuntime } from '../store/wallet-runtime.js'
import { captureWalletRoot } from './path-safety.js'
import { withCaptureActivity } from './privacy.js'

type Denial = 'capture_authorization_denied' | 'capture_identity_conflict'
interface Identity {
  eventId: string
  requestDigest: string
}
interface Scope {
  root: string
  identity: Identity
  reader: WalletImportReader
  active: boolean
  failed?: Denial
  rootIdentity?: string
  runtime?: WalletRuntime
}
const scopes = new AsyncLocalStorage<Scope>()
const denials = new WeakMap<Error, Denial>()
function deny(scope?: Scope, code: Denial = 'capture_authorization_denied'): never {
  if (scope) {
    scope.failed ??= code
    code = scope.failed
  }
  const error = Object.assign(new Error(code), { code })
  denials.set(error, code)
  throw error
}
/** Only module-minted bounded errors, never arbitrary caller error.code. */
export function captureImportDenial(error: unknown): Denial | undefined {
  return error instanceof Error ? denials.get(error) : undefined
}
function rootIdentity(stat: Stats, scope?: Scope): string {
  if (!stat.isDirectory() || stat.isSymbolicLink()) deny(scope)
  return JSON.stringify([stat.dev, stat.ino, stat.mode])
}
function stamp(stat: Stats): string {
  return JSON.stringify([
    stat.dev,
    stat.ino,
    stat.mode,
    stat.nlink,
    stat.size,
    stat.mtimeMs,
    stat.ctimeMs,
  ])
}
function live(scope: Scope): void {
  if (!scope.active || scope.failed) deny(scope)
  if (scope.runtime) {
    try {
      if (currentWalletRuntime() !== scope.runtime) deny(scope)
      scope.runtime.assertCurrentActivity()
    } catch {
      deny(scope)
    }
  }
}
function current(): Scope {
  const scope = scopes.getStore()
  if (!scope) deny()
  live(scope)
  return scope
}
/** Complete safe ancestry; a missing suffix is only an initialization candidate. */
async function preflightRoot(root: string): Promise<Stats | undefined> {
  const base = parse(root).root,
    parts = root.slice(base.length).split('/').filter(Boolean)
  if (root.length > 4096 || parts.length > 128) deny()
  let path = base,
    last: Stats | undefined
  for (const part of ['', ...parts]) {
    path = join(path, part)
    try {
      last = await lstat(path)
      rootIdentity(last)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }
  return last
}
async function observe(scope: Scope): Promise<string> {
  try {
    live(scope)
    if (scope.runtime) await scope.runtime.assertWallet(scope.root)
    const before = await lstat(scope.root),
      identity = rootIdentity(before, scope)
    if (scope.rootIdentity !== identity) deny(scope)
    const result = await scope.reader.inspect()
    if (result.status === 'imported-held') {
      const matches = result.catalog.captureBindings.filter(
        (c) => c.eventId === scope.identity.eventId,
      )
      deny(
        scope,
        matches.length > 1 ||
          (matches.length === 1 && matches[0].requestDigest !== scope.identity.requestDigest)
          ? 'capture_identity_conflict'
          : 'capture_authorization_denied',
      )
    }
    if (result.status !== 'absent') deny(scope)
    if (scope.runtime) await scope.runtime.assertWallet(scope.root)
    const after = await lstat(scope.root)
    if (rootIdentity(after, scope) !== identity || stamp(before) !== stamp(after)) deny(scope)
    live(scope)
    return result.revision
  } catch (error) {
    deny(scope, captureImportDenial(error))
  }
}
/** Fresh absence after known owned stages; never compares revisions across writes. */
export async function checkCaptureImportReservation(): Promise<void> {
  await observe(current())
}
/** Bind after the fact lock changes the wallet root, outside the short permit.
 * This is an observation protocol for cooperating writers, not an atomic OS
 * exclusion against path replacement between a check and a filesystem call. */
export async function bindCapturePublication() {
  const scope = current()
  const inventory = async () => {
    try {
      if (current() !== scope) deny(scope)
      const cut = await scope.reader.nativeRootInventory()
      if (rootIdentity(cut.root, scope) !== scope.rootIdentity) deny(scope)
      live(scope)
      return cut
    } catch {
      return deny(scope)
    }
  }
  let previous = await inventory()
  return {
    async refresh(created?: string): Promise<void> {
      const next = await inventory()
      // Only a successful top-level mkdir may explain a root inventory change.
      // Descendant writes, temp files and links must leave the root untouched.
      if (created !== undefined) {
        if (
          !['sources', 'turns', 'conversations'].includes(created) ||
          previous.names.includes(created)
        )
          deny(scope)
        const expected = [...previous.names, created].sort()
        if (JSON.stringify(next.names) !== JSON.stringify(expected)) deny(scope)
      } else if (
        stamp(next.root) !== stamp(previous.root) ||
        JSON.stringify(next.names) !== JSON.stringify(previous.names)
      )
        deny(scope)
      previous = next
    },
    // The permit's asynchronous ownership assertion can itself race a change.
    async confirm(): Promise<void> {
      try {
        const now = await lstat(scope.root)
        if (current() !== scope || stamp(now) !== stamp(previous.root)) deny(scope)
      } catch {
        deny(scope)
      }
    },
  }
}
/** Only read-only/build/authorize work; NEVER publications, indexing or owner acquisition. */
export async function withCaptureImportRead<T>(work: () => Promise<T>): Promise<T> {
  const scope = current(),
    before = await observe(scope)
  const value = await work()
  if (before !== (await observe(scope))) deny(scope)
  return value
}
/** Real runtime ownership and privacy remain mandatory; this scope only adds refusals. */
export async function withCaptureImportReservation<T>(
  walletDir: string,
  identity: Identity,
  work: () => Promise<T>,
  runtime?: WalletRuntime,
  beforeInspection?: () => Promise<void>,
): Promise<T> {
  const inherited = scopes.getStore()
  const root = captureWalletRoot(walletDir)
  const bound = { eventId: identity.eventId, requestDigest: identity.requestDigest }
  if (
    !/^event_(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(bound.eventId) ||
    !/^[a-f0-9]{64}$/.test(bound.requestDigest)
  )
    deny(inherited)
  if (inherited) {
    live(inherited)
    if (
      inherited.root !== root ||
      inherited.identity.eventId !== bound.eventId ||
      inherited.identity.requestDigest !== bound.requestDigest ||
      (runtime !== undefined && runtime !== inherited.runtime)
    )
      deny(inherited)
    await observe(inherited)
    const value = await work()
    await observe(inherited)
    return value
  }
  const scope: Scope = {
    root,
    identity: bound,
    reader: new WalletImportReader(root),
    active: true,
  }
  try {
    const initial = await preflightRoot(root)
    const alreadyOwned = runtime ?? currentWalletRuntime()
    if (initial) {
      scope.rootIdentity = rootIdentity(initial, scope)
      if (alreadyOwned && beforeInspection) {
        // An earlier capture or recall can still be changing this root.
        // Latch visible imports now, never an absence verdict. Pin the same
        // root and use this same sticky reader for the stable inspection below.
        try {
          await scope.reader.noteQueuedImport()
          await withCaptureActivity(root, 'capture:wait-turn', beforeInspection, alreadyOwned)
        } catch {
          deny(scope)
        }
      }
      if (alreadyOwned) await observe(scope)
    } else if (alreadyOwned) deny(scope)
    return await scopes.run(scope, () =>
      withCaptureActivity(
        root,
        'capture:import-reservation',
        async () => {
          try {
            scope.runtime = currentWalletRuntime()
            if (!scope.runtime) deny(scope)
            const now = rootIdentity(await lstat(root), scope)
            if (scope.rootIdentity !== undefined && scope.rootIdentity !== now) deny(scope)
            scope.rootIdentity = now
          } catch (error) {
            deny(scope, captureImportDenial(error))
          }
          await observe(scope)
          const value = await work()
          await observe(scope)
          return value
        },
        runtime,
        {
          async queued() {
            if (!initial) return
            try {
              await scope.reader.noteQueuedImport()
            } catch {
              deny(scope)
            }
          },
          async beforeOwner() {
            // Standalone only: the predecessor has actually closed. Never hold
            // an owner while checking an existing root for imported history.
            const next = await preflightRoot(root)
            if (!next) {
              if (initial) deny(scope)
              return
            }
            const identity = rootIdentity(next, scope)
            if (initial && identity !== scope.rootIdentity) deny(scope)
            scope.rootIdentity = identity
            await observe(scope)
          },
        },
      ),
    )
  } finally {
    scope.active = false
  }
}
