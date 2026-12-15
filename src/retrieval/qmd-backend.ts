// QMD adapter for the RetrievalBackend seam.
// ALL @tobilu/qmd imports and ALL store.internal.* access are confined to THIS file.
import type { QMDStore } from '@tobilu/qmd'
import { OpaquePrivacyHeldError, OwnerPrivacyError } from '../store/owner-privacy.js'
import type { RawCandidate, RetrievalBackend, RetrievalBackendSearchOptions } from './backend.js'
import { getStoreRuntime, withStoreOpaqueActivity } from './store.js'

// Re-exported so callers (e.g. search.ts) can reference the QMDStore type without
// importing @tobilu/qmd directly — QMD coupling stays confined to this file.
export type { QMDStore }

/**
 * Adapts a QMDStore to the RetrievalBackend interface.
 * READ methods are thin wrappers over the calls previously made directly in search.ts,
 * preserving the exact same mapping and body-resolution behavior.
 */
export class QMDBackend implements RetrievalBackend {
  constructor(
    private readonly store: QMDStore,
    // This adapter is per search. Both held-model and deadline fallbacks use
    // the same lexical plan, but hybrid input always stays untouched.
    private readonly lexicalQuery?: string,
  ) {}

  async search(opts: RetrievalBackendSearchOptions): Promise<RawCandidate[]> {
    let hybridResults: Awaited<ReturnType<QMDStore['search']>>
    try {
      hybridResults = await withStoreOpaqueActivity(this.store, 'backend:search', () =>
        this.store.search({
          query: opts.query,
          collection: opts.collection,
          limit: opts.limit,
        }),
      )
    } catch (error) {
      // Local lexical inspection is not automatic recall/delivery permission.
      // Only an actual owned store has the canonical body filter below it.
      if (
        getStoreRuntime(this.store) &&
        ((error instanceof OpaquePrivacyHeldError &&
          ['enrolled', 'unproved-lifetime'].includes(error.reason)) ||
          (error instanceof OwnerPrivacyError &&
            ['paused', 'privacy_pending', 'privacy_blocked', 'config_unavailable'].includes(
              error.code,
            )))
      )
        return this.searchLex(opts.query, opts)
      throw error
    }
    // QMD's search() returns HybridQueryResult[] where .body is ALWAYS present.
    return hybridResults.map((r) => ({
      score: r.score,
      body: r.body,
      file: r.file,
      source: 'hybrid' as const,
    }))
  }

  async searchLex(
    query: string,
    opts: { collection: string; limit: number },
  ): Promise<RawCandidate[]> {
    const lexResults = await this.store.searchLex(this.lexicalQuery ?? query, {
      collection: opts.collection,
      limit: opts.limit,
    })
    // searchLex() returns SearchResult[] where .body is OPTIONAL — resolve it exactly
    // as the former resolveBody(store, r, false) lexical branch did.
    return Promise.all(
      lexResults.map(async (r) => {
        const fp = r.filepath ?? ((r as Record<string, unknown>).file as string) ?? ''
        const body =
          r.body !== undefined && r.body !== null
            ? r.body
            : ((await this.store.getDocumentBody(fp)) ?? '')
        return { score: r.score, body, file: fp, source: 'lex' as const }
      }),
    )
  }

  async getDocumentBody(filepath: string): Promise<string | null> {
    return this.store.getDocumentBody(filepath)
  }

  async close(): Promise<void> {
    return this.store.close()
  }
}
