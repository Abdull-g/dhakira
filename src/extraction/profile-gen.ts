// No silent global promotion. Global sharing requires a later explicit owner policy.
import type { WalletConfig } from '../config/schema.js'
import {
  assertLegacyProcessing,
  isProcessingHeld,
  withProcessingActivity,
} from '../store/automatic-privacy.js'
import { writeVerifiedDocument } from '../synthesis/manifest.js'

type Result<T> = import('../proxy/types.js').Result<T>

/** Missing policy leaves existing historical profile files untouched; no model calls. */
export async function regenerateProfile(
  walletDir: string,
  _config: WalletConfig['extraction'],
): Promise<Result<string>> {
  try {
    const result = await withProcessingActivity(walletDir, async () => {
      assertLegacyProcessing()
      return writeVerifiedDocument(walletDir, 'profile', 'global')
    })
    return { ok: true, value: result.text ?? '' }
  } catch (error) {
    return {
      ok: false,
      error: isProcessingHeld(error) ? error : new Error('Verified profile generation failed'),
    }
  }
}
