import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect } from 'vitest'
import { type CaptureReceipt, readCommittedCapture } from '../../src/capture/commit.js'
import type { WalletConfig } from '../../src/config/schema.js'
import { createCaptureConversation } from '../../src/index.js'
import type { CaptureIntegration } from '../../src/ingest.js'
import type { NormalizedRequest } from '../../src/proxy/types.js'
import { handelize, hashContent } from '../../src/retrieval/indexer.js'
import { createWalletStore, getStoreRuntime } from '../../src/retrieval/store.js'
import { inspectWalletRuntime } from '../../src/store/wallet-runtime.js'

/** Actual installed SQLite/FTS and public owner factory; never loads a model. */
export async function openCaptureWiringFixture() {
  const walletDir = await mkdtemp(join(tmpdir(), 'capture-wiring-'))
  const opened = await createWalletStore(walletDir, { modelsResident: false })
  if (!opened.ok) throw opened.error // Unknown factory disposal must not authorize cleanup.
  const store = opened.value
  const runtime = getStoreRuntime(store)
  if (!runtime) throw new Error('Owned capture fixture requires a runtime')
  return {
    walletDir,
    store,
    runtime,
    async capture(
      config: WalletConfig,
      requests: Array<{ normalized: NormalizedRequest; responseBody: Buffer }>,
      options: Pick<CaptureIntegration, 'afterOutput' | 'deferIndex'> = {},
    ): Promise<CaptureReceipt[]> {
      expect(requests.length).toBeGreaterThan(0)
      expect(runtime.status().pending).toEqual([])
      const receipts: CaptureReceipt[] = []
      let finish!: () => void
      const settled = new Promise<void>((resolve) => {
        finish = resolve
      })
      // Production's void callback reserves a real owner task synchronously. Await
      // its settlement, not the first visible output (which can predate its marker).
      const unsubscribe = runtime.onRootSettled((kind) => {
        if (kind === 'capture:proxy' && !runtime.status().pending.includes(kind)) finish()
      })
      try {
        const capture = createCaptureConversation(config, store, {
          ...options,
          // Observe durable receipts without starting model-backed enrichment.
          onCommitted: (receipt) => {
            receipts.push(receipt)
          },
        })
        for (const request of requests) capture(request.normalized, request.responseBody)
        await settled
        expect(runtime.status().pending).toEqual([])
        return receipts
      } finally {
        unsubscribe()
      }
    },
    async verifyReceipts(receipts: CaptureReceipt[]): Promise<string[]> {
      const paths: string[] = []
      for (const receipt of receipts) {
        expect(receipt.durable).toBe(true)
        const reread = await readCommittedCapture(walletDir, receipt.eventId)
        expect(reread.ok).toBe(true)
        if (!reread.ok || !reread.value) throw new Error('Capture completion is not readable')
        expect(reread.value.plan).toEqual(receipt.plan)
        for (const output of receipt.plan.outputs) {
          expect(await readFile(join(walletDir, output.path), 'utf8')).toBe(output.content)
          if (output.kind !== 'turn') continue
          const path = handelize(output.path.slice('turns/'.length))
          const indexed = store.internal.findActiveDocument('turns', path)
          expect(indexed?.hash).toBe(await hashContent(output.content))
          expect(await store.getDocumentBody(`qmd://turns/${path}`)).toBe(output.content)
          paths.push(output.path)
        }
      }
      expect(store.internal.getActiveDocumentPaths('turns')).toHaveLength(paths.length)
      return paths.sort()
    },
    async close(): Promise<void> {
      await store.close()
      expect(runtime.status()).toMatchObject({ phase: 'closed', pending: [] })
      expect((await inspectWalletRuntime(walletDir)).status).toBe('unlocked')
      // No finally-based cleanup: unconfirmed closure leaves the synthetic fixture.
      await rm(walletDir, { recursive: true, force: true })
    },
  }
}
