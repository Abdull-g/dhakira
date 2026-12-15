// Internal composition only. A bound boolean removes early denial, never grants authority.
import { resolve } from 'node:path'
import type { WalletConfig } from '../config/schema.js'
import {
  createOwnerPrivacyIncognitoReader,
  OwnerPrivacyError,
  readOwnerPrivacy,
} from './owner-privacy.js'
import { currentWalletRuntime, type WalletRuntime } from './wallet-runtime.js'

const bindings = new WeakMap<WalletConfig, { owner: WalletRuntime; seeded: Promise<void> }>()
export function isOwnerPrivacyMirrorBound(
  config: WalletConfig,
  owner: WalletRuntime | undefined,
): boolean {
  return owner !== undefined && bindings.get(config)?.owner === owner
}
export async function bindOwnerPrivacyMirror(
  config: WalletConfig,
  owner: WalletRuntime,
): Promise<void> {
  if (
    currentWalletRuntime() !== owner ||
    owner.status().phase !== 'open' ||
    resolve(config.walletDir) !== owner.walletDir
  )
    throw new OwnerPrivacyError('owner_required')
  owner.assertCurrentActivity()
  const previous = bindings.get(config)
  if (previous) {
    if (previous.owner !== owner) throw new OwnerPrivacyError('owner_required')
    return previous.seeded
  }
  const descriptor = Object.getOwnPropertyDescriptor(config, 'incognito')
  if (
    !descriptor ||
    !Object.hasOwn(descriptor, 'value') ||
    typeof descriptor.value !== 'boolean' ||
    !descriptor.configurable ||
    !descriptor.enumerable ||
    !descriptor.writable
  )
    throw new OwnerPrivacyError('config_unavailable')
  const get = createOwnerPrivacyIncognitoReader(owner)
  Object.defineProperty(config, 'incognito', { get, enumerable: true, configurable: false })
  const seeded = readOwnerPrivacy(owner).then(() => {})
  bindings.set(config, { owner, seeded })
  await seeded
}
