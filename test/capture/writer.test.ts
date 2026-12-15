import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CapturedConversation } from '../../src/capture/types.ts'
import { buildFilePath, writeConversation } from '../../src/capture/writer.ts'
import { inspectWalletRuntime } from '../../src/store/wallet-runtime.ts'

vi.mock('../../src/capture/path-safety.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/capture/path-safety.ts')>()),
  publishCapture: vi.fn(async (_wallet: string, _path: string, content: string) => ({
    content,
    created: true,
  })),
}))
const captureMock = await import('../../src/capture/path-safety.ts')

let WALLET_DIR: string
beforeEach(async () => {
  WALLET_DIR = await mkdtemp(join(tmpdir(), 'capture-unit-'))
})
afterEach(async () => {
  expect((await inspectWalletRuntime(WALLET_DIR)).status).toBe('unlocked')
  await rm(WALLET_DIR, { recursive: true, force: true })
})

function makeConversation(overrides: Partial<CapturedConversation> = {}): CapturedConversation {
  return {
    id: 'conv_abc123',
    tool: 'cursor',
    provider: 'openai',
    model: 'gpt-4o',
    messages: [
      { role: 'user', content: 'Hello!' },
      { role: 'assistant', content: 'Hi there!' },
    ],
    // 2026-03-20 01:30 local — use a fixed UTC time; local offset affects expected path in real runs,
    // so we derive expected path from the same Date object to avoid timezone coupling.
    timestamp: new Date('2026-03-20T01:30:00.000Z'),
    tokenEstimate: 50,
    incognito: false,
    projectId: 'global',
    ...overrides,
  }
}

describe('buildFilePath', () => {
  it('should place the file inside conversations/{date}/', () => {
    const conv = makeConversation()
    const path = buildFilePath(WALLET_DIR, conv)
    expect(path).toContain(join(WALLET_DIR, 'conversations'))
  })

  it('should use the short last-6-chars of the id in the filename', () => {
    const conv = makeConversation({ id: 'conv_abc123' })
    const path = buildFilePath(WALLET_DIR, conv)
    expect(path).toContain('abc123')
  })

  it('should include the tool name in the filename', () => {
    const path = buildFilePath(WALLET_DIR, makeConversation({ tool: 'claude-code' }))
    expect(path).toContain('claude-code')
  })

  it('preserves the exact filename for a normal tool name', () => {
    const timestamp = new Date(2026, 7, 17, 7, 30)
    const path = buildFilePath(
      WALLET_DIR,
      makeConversation({ id: 'conv_abc123', tool: 'claude-code', timestamp }),
    )
    expect(basename(path)).toBe('claude-code-07h30m-abc123.md')
  })

  it('contains traversal attempts from the tool path component', () => {
    const path = buildFilePath(
      WALLET_DIR,
      makeConversation({ tool: '../../../../../../tmp/PWNED' }),
    )
    const rel = relative(resolve(WALLET_DIR), path)
    expect(rel).not.toBe('..')
    expect(rel).not.toMatch(/^\.\.[/\\]/)
    expect(basename(path)).toMatch(/^tmp-pwned-\d{2}h\d{2}m-abc123\.md$/)
  })

  it('falls back to unknown when the tool has no slug characters', () => {
    expect(basename(buildFilePath(WALLET_DIR, makeConversation({ tool: '../../..' })))).toMatch(
      /^unknown-\d{2}h\d{2}m-abc123\.md$/,
    )
  })

  it('should end with .md extension', () => {
    expect(buildFilePath(WALLET_DIR, makeConversation())).toMatch(/\.md$/)
  })

  it('should embed HHhMMm time in the filename', () => {
    // Use a fixed Date and derive expected time from the same Date to be timezone-agnostic
    const d = new Date('2026-03-20T01:30:00.000Z')
    const expectedTime = `${d.getHours().toString().padStart(2, '0')}h${d.getMinutes().toString().padStart(2, '0')}m`
    const path = buildFilePath(WALLET_DIR, makeConversation({ timestamp: d }))
    expect(path).toContain(expectedTime)
  })

  it('should expand a leading ~ in walletDir', () => {
    const path = buildFilePath('~/my-wallet', makeConversation())
    expect(path).not.toContain('~')
    expect(path).toContain('my-wallet')
  })

  it('should include the YYYY-MM-DD date directory derived from the timestamp', () => {
    const d = new Date('2026-03-20T01:30:00.000Z')
    const year = d.getFullYear()
    const month = (d.getMonth() + 1).toString().padStart(2, '0')
    const day = d.getDate().toString().padStart(2, '0')
    const expectedDate = `${year}-${month}-${day}`
    const path = buildFilePath(WALLET_DIR, makeConversation({ timestamp: d }))
    expect(path).toContain(expectedDate)
  })
})

describe('writeConversation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('should return ok: true with the file path on success', async () => {
    const result = await writeConversation(makeConversation(), WALLET_DIR)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value).toContain(WALLET_DIR)
    expect(result.value).toMatch(/\.md$/)
  })

  it('should use the contained exclusive publisher', async () => {
    await writeConversation(makeConversation(), WALLET_DIR)
    expect(captureMock.publishCapture).toHaveBeenCalledWith(
      WALLET_DIR,
      expect.any(String),
      expect.any(String),
      false,
    )
  })

  it('should publish with the correct path and bytes', async () => {
    const conv = makeConversation()
    const result = await writeConversation(conv, WALLET_DIR)
    if (!result.ok) return

    expect(captureMock.publishCapture).toHaveBeenCalledWith(
      WALLET_DIR,
      result.value,
      expect.any(String),
      false,
    )
  })

  it('should write content containing the conversation id in frontmatter', async () => {
    const conv = makeConversation({ id: 'conv_xyz999' })
    await writeConversation(conv, WALLET_DIR)

    const [, , content] = (captureMock.publishCapture as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, string, string]
    expect(content).toContain('id: conv_xyz999')
  })

  it('should write message content to the file', async () => {
    await writeConversation(makeConversation(), WALLET_DIR)

    const [, , content] = (captureMock.publishCapture as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, string, string]
    expect(content).toContain('## User')
    expect(content).toContain('Hello!')
    expect(content).toContain('## Assistant')
    expect(content).toContain('Hi there!')
  })

  it('keeps the original tool value in metadata while slugging only the path', async () => {
    const tool = '../../../../../../tmp/PWNED'
    const result = await writeConversation(makeConversation({ tool }), WALLET_DIR)
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const [, , content] = (captureMock.publishCapture as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, string, string]
    expect(basename(result.value)).toMatch(/^tmp-pwned-/)
    expect(content).toContain(`tool: ${tool}`)
  })

  it('should publish inside the expected parent directory', async () => {
    const conv = makeConversation()
    const result = await writeConversation(conv, WALLET_DIR)
    if (!result.ok) return

    const expectedDir = result.value.substring(0, result.value.lastIndexOf('/'))
    expect(captureMock.publishCapture).toHaveBeenCalledWith(
      WALLET_DIR,
      expect.stringContaining(expectedDir),
      expect.any(String),
      false,
    )
  })

  it('should return ok: false when directory preparation fails', async () => {
    vi.mocked(captureMock.publishCapture).mockRejectedValueOnce(new Error('Permission denied'))

    const result = await writeConversation(makeConversation(), WALLET_DIR)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.message).toBe('publication_unconfirmed')
  })

  it('should return ok: false when publication fails', async () => {
    vi.mocked(captureMock.publishCapture).mockRejectedValueOnce(new Error('Disk full'))

    const result = await writeConversation(makeConversation(), WALLET_DIR)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.message).toBe('publication_unconfirmed')
  })

  it('should never throw even when filesystem throws', async () => {
    vi.mocked(captureMock.publishCapture).mockRejectedValueOnce(new Error('Catastrophic failure'))
    await expect(writeConversation(makeConversation(), WALLET_DIR)).resolves.not.toThrow()
  })
})
