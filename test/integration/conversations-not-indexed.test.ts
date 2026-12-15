import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { describe, expect, it, vi } from 'vitest'
import { searchTurns } from '../../src/retrieval/search.js'
import { createWalletStore, getStoreRuntime } from '../../src/retrieval/store.js'
import { inspectWalletRuntime, openWalletRuntime } from '../../src/store/wallet-runtime.js'

describe('conversations collection is not indexed', () => {
  it('searchTurns does not surface content from conversations/*.md', async () => {
    // Single alphanumeric tokens work with QMD's real FTS query sanitizer;
    // underscore sentinels in the old substring fake did not test lexical recall.
    const marker = 'DHAKIRAPHASE9MARKERA1B2C3'
    const control = 'PHASE9TURNCONTROL'
    const walletDir = await mkdtemp(join(tmpdir(), 'dhakira-phase9-'))
    const conversationsDir = join(walletDir, 'conversations', '2026-05-02')
    const turnsDir = join(walletDir, 'turns', '2026-05-02')
    let store: QMDStore | undefined
    try {
      await mkdir(conversationsDir, { recursive: true })
      await mkdir(turnsDir, { recursive: true })

      const conversationFile = join(conversationsDir, 'Claude Code-23h32m-raw.md')
      const archive = `# Raw Conversation\n\nProvider system prompt with ${marker} that must not be indexed.\n`
      await writeFile(conversationFile, archive, 'utf8')

      const turnFile = join(turnsDir, 'conv_phase9-0.md')
      // QMD normalizes underscores to hyphens in its virtual document paths.
      const turnSource = 'qmd://turns/2026-05-02/conv-phase9-0.md'
      const turn = [
        '---',
        'id: turn_phase9_001',
        'sessionId: conv_phase9',
        'tool: claude-code',
        'timestamp: 2026-05-02T20:32:00Z',
        'turnIndex: 0',
        '---',
        '',
        '## User',
        'How should phase nine prove indexed turns still work?',
        '',
        '## Assistant',
        `The ${control} text should be found from the turns collection.`,
        '',
      ].join('\n')
      await writeFile(turnFile, turn, 'utf8')

      // Real installed QMD + SQLite and owned update/reconciliation. Unproved
      // hybrid lifetime is held before entry; native lexical fallback stays real.
      const storeResult = await createWalletStore(walletDir, { modelsResident: false })
      if (!storeResult.ok) throw storeResult.error
      store = storeResult.value
      const runtime = getStoreRuntime(store)
      if (!runtime) throw new Error('Expected owned store')
      expect((await inspectWalletRuntime(walletDir)).status).toBe('live')
      await expect(openWalletRuntime(walletDir)).rejects.toMatchObject({
        code: 'WALLET_RUNTIME_BUSY',
      })
      expect(await store.searchLex(control, { collection: 'turns' })).toEqual([])

      const refreshed = await store.update()
      expect(refreshed.indexed).toBe(1)
      expect((await store.listCollections()).map(({ name }) => name).sort()).toEqual([
        'memories',
        'turns',
      ])
      expect(store.internal.getActiveDocumentPaths('turns')).toEqual([
        '2026-05-02/conv-phase9-0.md',
      ])
      expect(store.internal.getActiveDocumentPaths('conversations')).toEqual([])

      const markerResults = await searchTurns(store, { query: marker, minScore: 0 })
      if (!markerResults.ok) throw markerResults.error
      expect(markerResults.value.every((result) => result.source !== conversationFile)).toBe(true)
      expect(markerResults.value).toHaveLength(0)

      // All registered collections, not only searchTurns' turns filter: raw
      // archives must never enter the real index at all. No model API is called.
      const qmdResults = await store.searchLex(marker, { limit: 10 })
      expect(qmdResults.every((result) => result.filepath !== conversationFile)).toBe(true)
      expect(qmdResults).toHaveLength(0)

      const turnResults = await searchTurns(store, { query: control, minScore: 0 })
      if (!turnResults.ok) throw turnResults.error
      expect(turnResults.value).toHaveLength(1)
      expect(turnResults.value[0]?.source).toBe(turnSource)
      expect(turnResults.value[0]?.turnPair.id).toBe('turn_phase9_001')
      expect(turnResults.value[0]?.turnPair.assistantContent).toContain(control)
      expect(await store.searchLex(control, { collection: 'turns' })).toHaveLength(1)
      await expect(store.search({ query: control, collection: 'turns' })).rejects.toMatchObject({
        code: 'OPAQUE_PRIVACY_HELD',
        reason: 'unproved-lifetime',
      })
      expect(await store.searchLex(control, { collection: 'turns' })).toHaveLength(1)
      expect((await store.update()).indexed).toBe(0)
      expect(await store.searchLex(marker)).toEqual([])
      expect(await readFile(conversationFile, 'utf8')).toBe(archive)
      expect(await readFile(turnFile, 'utf8')).toBe(turn)
      expect(runtime.status().phase).toBe('open')
    } finally {
      vi.restoreAllMocks()
      // Do not catch closure failure or delete an uncertain factory's owner.
      // Successful model-off close proves DB closure and releases the nonce.
      await store?.close()
      if (store) expect(Reflect.get(store.internal.db, 'open')).toBe(false)
      expect((await inspectWalletRuntime(walletDir)).status).toBe('unlocked')
      await rm(walletDir, { recursive: true, force: true })
    }
  })
})
