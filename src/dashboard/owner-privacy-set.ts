// The HTTP observer may end; this one registered explicit-set task may not.
import type { ServerResponse } from 'node:http'
import {
  commitOwnerPrivacy,
  OwnerPrivacyError,
  type PrivacyReceipt,
  previewOwnerPrivacy,
  readOwnerPrivacy,
} from '../store/owner-privacy.js'
import { currentWalletRuntime, type WalletRuntime } from '../store/wallet-runtime.js'

const active = new WeakSet<WalletRuntime>()
function openOwner(owner: WalletRuntime): void {
  if (currentWalletRuntime() !== owner || owner.status().phase !== 'open')
    throw new OwnerPrivacyError('owner_required')
  owner.assertCurrentActivity()
}
export type PrivacySetObservation =
  | { receipt: PrivacyReceipt }
  | { unconfirmed: true; operationId?: string }
export function observeOwnerPrivacySet(
  owner: WalletRuntime,
  enabled: boolean,
  res: ServerResponse,
  timeoutMs = 2000,
): Promise<PrivacySetObservation> {
  openOwner(owner)
  if (res.destroyed) throw new OwnerPrivacyError('owner_required')
  if (active.has(owner)) throw new OwnerPrivacyError('privacy_pending')
  active.add(owner)
  let operationId: string | undefined
  let entered = false
  const actual = owner.run('owner-privacy:legacy-set', async () => {
    entered = true
    try {
      openOwner(owner)
      const current = await readOwnerPrivacy(owner)
      openOwner(owner)
      if (!current.revision) throw new OwnerPrivacyError('config_unavailable')
      const preview = await previewOwnerPrivacy(owner, {
        expectedRevision: current.revision,
        change: { kind: 'set-paused', enabled },
      })
      operationId = preview.operationId
      openOwner(owner)
      return await commitOwnerPrivacy(owner, {
        operationId,
        previewDigest: preview.previewDigest,
        expectedRevision: preview.expectedRevision,
        confirmation: 'apply',
      })
    } finally {
      active.delete(owner)
    }
  })
  // run() can reject ownership admission before invoking its callback.
  void actual.catch(() => {
    if (!entered) active.delete(owner)
  })
  // Both branches installed immediately: a disconnected observer owns no rejection.
  return new Promise((resolve, reject) => {
    let done = false
    const finish = (value?: PrivacySetObservation, error?: unknown) => {
      if (done) return
      done = true
      clearTimeout(timer)
      res.off('close', disconnect)
      if (error) reject(error)
      else resolve(value ?? ambiguous())
    }
    const ambiguous = (): PrivacySetObservation => ({
      unconfirmed: true,
      ...(operationId ? { operationId } : {}),
    })
    const disconnect = () => finish(ambiguous())
    const timer = setTimeout(() => finish(ambiguous()), timeoutMs)
    res.once('close', disconnect)
    actual.then(
      (receipt) => finish({ receipt }),
      (error) => finish(undefined, error),
    )
    if (res.destroyed) disconnect()
  })
}
