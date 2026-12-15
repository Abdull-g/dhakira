// Fire-and-forget trigger for QMD vector embedding generation
import type { QMDStore } from '@tobilu/qmd'

import { OpaquePrivacyHeldError, OwnerPrivacyError } from '../store/owner-privacy.js'
import { createLogger } from '../utils/logger.js'
import { withStoreOpaqueActivity } from './store.js'

/**
 * Trigger vector embedding generation for all collections that need it.
 * Returns immediately — the work happens in the background.
 *
 * Call this after writing new turn pair files so QMD can embed them
 * asynchronously without blocking the response stream.
 */
export function triggerTurnEmbedding(store: QMDStore): void {
  const logger = createLogger('retrieval:embedder')

  withStoreOpaqueActivity(store, 'index:embed', () => store.embed())
    .then((result) => {
      logger.info('Embedding generation complete', {
        docsProcessed: result.docsProcessed,
        chunksEmbedded: result.chunksEmbedded,
        errors: result.errors,
      })
    })
    .catch((err: unknown) => {
      if (err instanceof OpaquePrivacyHeldError || err instanceof OwnerPrivacyError) {
        logger.warn('Optional embedding held by privacy policy', { state: 'held-not-replayed' })
        return
      }
      logger.error('Embedding generation failed', { failureClass: 'EMBEDDING_FAILED' })
    })
}
