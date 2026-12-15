// The wallet lock is a file in the root. Even a read-only snapshot can
// invalidate a capture's import evidence by creating or removing that file.
// This is only scheduling: no ticket, lease or admission is transferred.
import { WalletWriteLockError, withWalletWriteLock } from './wallet-lock.js'
import type { WalletRuntime } from './wallet-runtime.js'

// Bound the number of retained inputs while another capture owns this root.
const MAX_CAPTURES = 8
const captures = new WeakMap<WalletRuntime, { size: number; tail?: Promise<boolean> }>()
const leases = new WeakMap<WalletRuntime, Promise<boolean>>()
// Bound retention behind a stalled lease. Expiry refuses the handoff; it
// never cancels an owner or gives permission to enter a still-held lease.
const MAX_HANDOFF_MS = 1000

/** Reserve before the first root observation, never before input validation. */
export function reserveIngest(owner: WalletRuntime | undefined) {
  if (!owner) return
  const lane = captures.get(owner) ?? { size: 0, tail: leases.get(owner) }
  if (lane.size >= MAX_CAPTURES)
    throw new WalletWriteLockError('WALLET_WRITE_BUSY', 'capture-capacity')
  const previous = lane.tail
  let finish!: () => void
  const done = new Promise<void>((resolve) => {
    finish = resolve
  })
  // A refused queued request must not let its successor overtake the first.
  lane.tail = previous
    ? Promise.all([previous, done]).then(([safe]) => safe)
    : done.then(() => true)
  lane.size++
  captures.set(owner, lane)
  return {
    previous,
    release() {
      finish()
      if (--lane.size === 0) captures.delete(owner)
    },
  }
}

/** Only the short recall or deferred index lease. A new lookup yields an
 * empty result; discovery uses its existing busy-owner retry after a save.
 * Never hold this around a search, ledger scan, model call or response I/O. */
export async function withYieldingWalletLock<T>(
  owner: WalletRuntime,
  walletDir: string,
  work: () => Promise<T>,
): Promise<T> {
  if (captures.has(owner) || leases.has(owner))
    throw new WalletWriteLockError('WALLET_WRITE_BUSY', 'capture-or-lease-active')
  let finish!: (released: boolean) => void
  leases.set(
    owner,
    new Promise<boolean>((resolve) => {
      finish = resolve
    }),
  )
  const limit = setTimeout(() => finish(false), MAX_HANDOFF_MS)
  let released = false
  try {
    // A callback error is not a failed lease release. Keep the two outcomes
    // separate so only confirmed cleanup can wake a waiting capture.
    const result = await withWalletWriteLock(walletDir, async () => {
      try {
        return { ok: true as const, value: await work() }
      } catch (error) {
        return { ok: false as const, error }
      }
    })
    released = true
    if (!result.ok) throw result.error
    return result.value
  } finally {
    clearTimeout(limit)
    leases.delete(owner)
    finish(released)
  }
}
