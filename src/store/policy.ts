// No policy is not consent. Initialization is an explicit local owner operation.
import { stat } from 'node:fs/promises'
import { atomicWriteContained, containedPath, readContainedText } from '../utils/atomic-file.js'
import { initializeAutomaticLineage } from './automatic-lineage-registry.js'
import { parseVerifiedPolicyText } from './canonical-record-codecs.js'
import { LifecycleError, type PolicyState, type VerifiedPolicy } from './lifecycle-types.js'
import { withWalletWriteLock } from './wallet-lock.js'

export { isVerifiedProject } from './canonical-record-codecs.js'

const POLICY_PATH = '.lifecycle/policy.json'

export async function readVerifiedPolicy(walletDir: string): Promise<PolicyState> {
  try {
    const path = await containedPath(walletDir, POLICY_PATH)
    const size = await stat(path)
    if (size.size > 4096) return { status: 'needs-review', revision: null, reason: 'invalid' }
    const raw = await readContainedText(walletDir, POLICY_PATH)
    if (raw === null) return { status: 'needs-review', revision: null, reason: 'missing' }
    return parseVerifiedPolicyText(raw)
  } catch (error) {
    return {
      status: 'needs-review',
      revision: null,
      reason: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'invalid',
    }
  }
}

export async function initializeVerifiedPolicy(
  walletDir: string,
  input: { mode: 'same-project'; acknowledgeLegacyOmission: true },
): Promise<PolicyState> {
  if (input?.mode !== 'same-project' || input.acknowledgeLegacyOmission !== true) {
    throw new LifecycleError('owner_acknowledgment_required')
  }
  return withWalletWriteLock(walletDir, async () => {
    const current = await readVerifiedPolicy(walletDir)
    if (current.status === 'ready') return current
    if (current.reason !== 'missing') throw new LifecycleError('invalid_policy')
    // Explicit first policy setup only. Existing policies above remain byte-identical.
    // Root-first interruption is safe: no policy enables managed reads until it exists.
    await initializeAutomaticLineage(walletDir, { acknowledgeUnmanagedHistory: true })
    const policy: VerifiedPolicy = {
      automaticLineage: 'registry-v1',
      schemaVersion: 1,
      mode: 'same-project',
      legacyGlobal: 'inspect-only',
      initializedAt: new Date().toISOString(),
    }
    await atomicWriteContained(walletDir, POLICY_PATH, JSON.stringify(policy, null, 2), {
      exclusive: true,
    })
    return readVerifiedPolicy(walletDir)
  })
}
