import type { QMDStore } from '@tobilu/qmd'
import { afterEach, expect, it, vi } from 'vitest'

import { triggerTurnEmbedding } from '../../src/retrieval/embedder.ts'
import { reconcile } from '../../src/retrieval/indexer.ts'
import { OpaquePrivacyHeldError } from '../../src/store/owner-privacy.ts'

afterEach(() => vi.restoreAllMocks())

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20))
it.each([
  'embedder',
  'indexer',
] as const)('%s emits sanitized held status through the real stderr logger, without replay', async (route) => {
  const output: string[] = []
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    output.push(String(chunk))
    return true
  })
  const secret = '/private/wallet/query-token-canary'
  const held = new OpaquePrivacyHeldError('unproved-lifetime')
  held.message = secret
  const embed = vi
    .fn()
    .mockRejectedValueOnce(held)
    .mockResolvedValue({ docsProcessed: 1, chunksEmbedded: 1, errors: 0 })
  const store = {
    embed,
    update: vi.fn().mockResolvedValue({ needsEmbedding: 1 }),
  } as unknown as QMDStore
  if (route === 'embedder') triggerTurnEmbedding(store)
  else await reconcile(store)
  await flush()
  expect(output).toEqual([
    route === 'embedder'
      ? '[retrieval:embedder] warn: Optional embedding held by privacy policy {"state":"held-not-replayed"}\n'
      : '[retrieval:indexer] warn: Reconciliation optional work held by privacy policy {"state":"held-not-replayed"}\n',
  ])
  expect(output.join('')).not.toContain(secret)
  expect(embed).toHaveBeenCalledTimes(1)
  // A fresh explicit successful request is not a replay and emits no false held event.
  output.length = 0
  if (route === 'embedder') triggerTurnEmbedding(store)
  else await reconcile(store)
  await flush()
  expect(embed).toHaveBeenCalledTimes(2)
  expect(output).toEqual([])
})

it('retains genuine partial scan failure truth and never attempts embedding', async () => {
  const output: string[] = []
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    output.push(String(chunk))
    return true
  })
  const partial = Object.assign(new Error('/private/canonical-canary'), {
    code: 'TURN_RECONCILIATION_INCOMPLETE',
    stats: { failed: 1, indexed: 1 },
  })
  const embed = vi.fn()
  await reconcile({ update: vi.fn().mockRejectedValue(partial), embed } as unknown as QMDStore)
  expect(embed).not.toHaveBeenCalled()
  expect(output).toEqual([
    '[retrieval:indexer] error: Reconciliation failed {"failureClass":"RECONCILIATION_FAILED"}\n',
  ])
})
