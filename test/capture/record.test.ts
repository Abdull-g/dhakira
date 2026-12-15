import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { recordTurn } from '../../src/capture/record.ts'
import { buildTurnFilePath } from '../../src/capture/turns.ts'
import { parseTurnPairFromBody } from '../../src/retrieval/search.ts'
import { withWalletActivity } from '../../src/store/wallet-runtime.ts'

let walletDir: string

function makeStore(throwsOnInsert = false): QMDStore {
  return {
    internal: {
      findActiveDocument: vi.fn().mockReturnValue(null),
      insertContent: throwsOnInsert
        ? vi.fn(() => {
            throw new Error('index add failed')
          })
        : vi.fn(),
      insertDocument: vi.fn(),
    },
    update: vi.fn(),
    embed: vi.fn(),
    search: vi.fn(),
    searchLex: vi.fn(),
    searchVector: vi.fn(),
    expandQuery: vi.fn(),
    get: vi.fn(),
    getDocumentBody: vi.fn(),
    multiGet: vi.fn(),
    addCollection: vi.fn(),
    removeCollection: vi.fn(),
    renameCollection: vi.fn(),
    listCollections: vi.fn(),
    getDefaultCollectionNames: vi.fn(),
    addContext: vi.fn(),
    removeContext: vi.fn(),
    setGlobalContext: vi.fn(),
    getGlobalContext: vi.fn(),
    listContexts: vi.fn(),
    getStatus: vi.fn(),
    getIndexHealth: vi.fn(),
    close: vi.fn(),
    dbPath: join(walletDir, 'wallet.sqlite'),
  } as unknown as QMDStore
}

describe('recordTurn', () => {
  beforeEach(async () => {
    walletDir = await mkdtemp(join(tmpdir(), 'memory-wallet-record-'))
  })

  afterEach(async () => {
    await rm(walletDir, { recursive: true, force: true })
  })

  it('recordTurn writes a turn pair to disk', async () => {
    const result = await recordTurn(walletDir, 'I prefer TypeScript', { store: makeStore() })

    expect(result.ok).toBe(true)
    if (!result.ok) return

    const filePath = buildTurnFilePath(walletDir, result.value)
    await expect(access(filePath)).resolves.toBeUndefined()

    const body = await readFile(filePath, 'utf8')
    expect(body).toContain('userRecorded: true')
    expect(body).toContain('tool: user-recorded')
    expect(body).toContain('sessionId: user-records')
    expect(body).toContain('turnIndex: 0')
  })

  it('recordTurn redacts secrets before writing (audit D5 — this path used to bypass redaction)', async () => {
    const result = await recordTurn(
      walletDir,
      'my openai key is sk-aaaaaaaaaaaaaaaaaaaaaaaa and mail me at me@example.com',
      { store: makeStore() },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return

    expect(result.value.userContent).toBe('my openai key is [REDACTED] and mail me at [REDACTED]')
    const body = await readFile(buildTurnFilePath(walletDir, result.value), 'utf8')
    expect(body).not.toContain('sk-aaaaaaaaaaaaaaaaaaaaaaaa')
    expect(body).not.toContain('me@example.com')
    expect(body).toContain('[REDACTED]')
  })

  it('independent record events use local ordinals without scanning or reusing identities', async () => {
    const store = makeStore()
    const results = [
      await recordTurn(walletDir, 'Fact one', { store }),
      await recordTurn(walletDir, 'Fact two', { store }),
      await recordTurn(walletDir, 'Fact three', { store }),
    ]

    expect(results.every((result) => result.ok)).toBe(true)
    expect(results.map((result) => (result.ok ? result.value.turnIndex : null))).toEqual([0, 0, 0])
    expect(new Set(results.map((result) => result.ok && result.value.eventId)).size).toBe(3)
  })

  it('recordTurn rejects empty input', async () => {
    const empty = await recordTurn(walletDir, '', { store: makeStore() })
    const whitespace = await recordTurn(walletDir, '   ', { store: makeStore() })

    expect(empty.ok).toBe(false)
    expect(whitespace.ok).toBe(false)
    if (empty.ok || whitespace.ok) return
    expect(empty.error.message).toBe('recordTurn: empty input')
    expect(whitespace.error.message).toBe('recordTurn: empty input')
  })

  it('recordTurn rejects oversized input', async () => {
    const result = await recordTurn(walletDir, 'x'.repeat(10_001), { store: makeStore() })

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.message).toBe('recordTurn: input exceeds 10000 chars')
  })

  it('recordTurn returns ok even if indexing fails', async () => {
    const result = await recordTurn(walletDir, 'I use vitest', { store: makeStore(true) })

    expect(result.ok).toBe(true)
    if (!result.ok) return

    const filePath = buildTurnFilePath(walletDir, result.value)
    await expect(access(filePath)).resolves.toBeUndefined()
  })

  it('recordTurn round-trips userRecorded flag through search parser', async () => {
    const result = await recordTurn(walletDir, 'I prefer local-first tools', { store: makeStore() })

    expect(result.ok).toBe(true)
    if (!result.ok) return

    const body = await readFile(buildTurnFilePath(walletDir, result.value), 'utf8')
    const parsed = parseTurnPairFromBody(body)

    expect(parsed?.userRecorded).toBe(true)
  })

  it('parallel records keep every event even when display ordinals collide', async () => {
    const store = makeStore()
    const results = await withWalletActivity(walletDir, 'test:record-batch', () =>
      Promise.all(
        Array.from({ length: 16 }, (_, i) =>
          recordTurn(walletDir, `Independent fact number ${i}`, { store }),
        ),
      ),
    )
    expect(results.every((result) => result.ok)).toBe(true)
    const paths = results.flatMap((result) =>
      result.ok ? [buildTurnFilePath(walletDir, result.value)] : [],
    )
    expect(new Set(paths).size).toBe(16)
    expect(paths.every((path) => /^turn_[a-f0-9]{32}\.md$/.test(basename(path)))).toBe(true)
    const bodies = await Promise.all(paths.map((path) => readFile(path, 'utf8')))
    for (let i = 0; i < 16; i++) expect(bodies[i]).toContain(`Independent fact number ${i}`)
  }, 20000)

  it('a hole in legacy numbering cannot overwrite the surviving record', async () => {
    const first = await recordTurn(walletDir, 'first event', { store: makeStore() })
    if (!first.ok) throw first.error
    const dir = dirname(buildTurnFilePath(walletDir, first.value))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'user-records-0.md'), 'legacy zero')
    await writeFile(join(dir, 'user-records-2.md'), 'legacy survivor')
    await rm(join(dir, 'user-records-0.md'))
    const second = await recordTurn(walletDir, 'new event after hole', { store: makeStore() })
    expect(second.ok).toBe(true)
    expect(await readFile(join(dir, 'user-records-2.md'), 'utf8')).toBe('legacy survivor')
    if (second.ok)
      expect(buildTurnFilePath(walletDir, second.value)).not.toBe(join(dir, 'user-records-2.md'))
  })

  it('record core honors an explicit incognito policy without indexing or writing', async () => {
    const store = makeStore()
    const result = await recordTurn(walletDir, 'private fact', { store, incognito: true })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.message).toBe('incognito')
    expect(await readdir(walletDir)).toEqual([])
    expect(store.internal.insertContent).not.toHaveBeenCalled()
  })
})
