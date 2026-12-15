// Verified deterministic project views; missing policy preserves legacy files for inspection.
import type { WalletConfig } from '../config/schema.js'
import { assertLegacyProcessing, withProcessingActivity } from '../store/automatic-privacy.js'
import { isVerifiedProject } from '../store/policy.js'
import { writeVerifiedDocument } from './manifest.js'
import {
  PROJECT_DOCUMENT_BATCH_SIZE,
  type ProjectDocumentBatch,
  type ProjectDocumentReceipt,
  projectDocumentReceipt,
  projectDocumentStats,
} from './project-receipt.js'

/**
 * One bounded, model-free page. Array/Set callers retain their stable input and
 * resubmit its suffix at nextInputOffset. One-shot iterators can be passed again:
 * no look-ahead consumes the next item and no return() closes the iterator.
 * Iterator coverage at an exact boundary is conservatively limited until resumed.
 * Retry failed projects separately; advancing a page does not certify its failures.
 */
export async function regenerateProjectDocs(
  walletDir: string,
  _config: WalletConfig['extraction'],
  touchedProjectIds: Iterable<string>,
): Promise<ProjectDocumentBatch> {
  const knownSize = Array.isArray(touchedProjectIds)
    ? touchedProjectIds.length
    : touchedProjectIds instanceof Set
      ? touchedProjectIds.size
      : null
  const iterator = touchedProjectIds[Symbol.iterator]()
  const seen = new Set<string>()
  const results: ProjectDocumentReceipt[] = []
  let consumedInputs = 0
  let exhausted = knownSize === 0
  while (consumedInputs < PROJECT_DOCUMENT_BATCH_SIZE && !exhausted) {
    const next = iterator.next()
    if (next.done) {
      exhausted = true
      break
    }
    consumedInputs++
    const id = next.value
    // Invalid/oversized scope does not count as verified, and is never hashed or
    // retained unboundedly in the dedup set. The caller already owns its input.
    if (typeof id === 'string' && id.length <= 512) {
      if (seen.has(id)) continue
      seen.add(id)
    }
    if (!isVerifiedProject(id)) {
      results.push(projectDocumentReceipt(id, 'not-applicable'))
      continue
    }
    try {
      const document = await withProcessingActivity(walletDir, async () => {
        assertLegacyProcessing()
        return writeVerifiedDocument(walletDir, 'project-brief', id)
      })
      results.push(
        projectDocumentReceipt(
          id,
          document.status === 'verified'
            ? document.text
              ? 'verified'
              : 'verified-empty'
            : document.status,
        ),
      )
    } catch (error) {
      results.push(projectDocumentReceipt(id, 'failed', error))
    }
  }
  exhausted ||= knownSize !== null && consumedInputs >= knownSize
  return {
    version: 1,
    status: exhausted ? projectDocumentStats(results).status : 'limited',
    consumedInputs,
    nextInputOffset: exhausted ? null : consumedInputs,
    results,
  }
}
