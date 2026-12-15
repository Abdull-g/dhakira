import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Verified-policy migration: salience/confidence are not disclosure permission.
// Legacy files remain readable, but no unapproved global model prompt is constructed.
vi.mock('../../src/extraction/extract.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/extraction/extract.js')>()
  return {
    ...actual,
    callExtractionLLM: vi.fn(),
    extractContent: vi.fn(),
  }
})

import { callExtractionLLM, extractContent } from '../../src/extraction/extract.js'
import { regenerateProfile } from '../../src/extraction/profile-gen.js'
import { initializeVerifiedPolicy } from '../../src/store/policy.js'
import { currentWalletRuntime, withWalletActivity } from '../../src/store/wallet-runtime.js'
import { loadVerifiedDocument } from '../../src/synthesis/manifest.js'

const CONFIG = {
  model: 'gpt-4o',
  apiKey: 'test-key',
  baseUrl: 'https://api.openai.com/v1',
}

/** A HIGH-confidence memory file; `forgottenAt` optionally stamped (T06 soft-forget). */
function memoryFile(id: string, body: string, forgottenAt?: string): string {
  const lines = [
    '---',
    `id: ${id}`,
    'category: IDENTITY',
    'confidence: HIGH',
    'salienceScore: 0.9',
    'salienceTier: standard',
    `source: conv_${id}`,
    'createdAt: 2026-01-01T00:00:00.000Z',
    'validFrom: 2026-01-01T00:00:00.000Z',
    'invalidatedAt: null',
    'expiresAt: null',
  ]
  if (forgottenAt) lines.push(`forgottenAt: ${forgottenAt}`)
  lines.push('---', '', body)
  return lines.join('\n')
}

describe('regenerateProfile — soft-forgotten memories are excluded (T06 read-path)', () => {
  let walletDir: string
  let memoriesDir: string

  beforeEach(async () => {
    vi.clearAllMocks()
    walletDir = await mkdtemp(join(tmpdir(), 'profile-gen-forget-'))
    memoriesDir = join(walletDir, 'memories')
    await mkdir(memoriesDir, { recursive: true })
    await initializeVerifiedPolicy(walletDir, {
      mode: 'same-project',
      acknowledgeLegacyOmission: true,
    })
    vi.mocked(callExtractionLLM).mockResolvedValue({ ok: true, value: {} as never })
    vi.mocked(extractContent).mockReturnValue({ ok: true, value: 'PROFILE' })
  })

  afterEach(async () => {
    await rm(walletDir, { recursive: true, force: true })
  })

  it('neither forgotten nor unapproved active HIGH facts enter global context', async () => {
    await writeFile(join(memoriesDir, 'active.md'), memoryFile('active', 'ACTIVE-BODY'), 'utf8')
    await writeFile(
      join(memoriesDir, 'forgotten.md'),
      memoryFile('forgotten', 'FORGOTTEN-BODY', '2026-06-03T00:00:00.000Z'),
      'utf8',
    )

    const result = await regenerateProfile(walletDir, CONFIG)
    expect(result.ok).toBe(true)

    expect(callExtractionLLM).not.toHaveBeenCalled()
    // Standalone generation has closed; canonical readback needs its own live owner.
    const reader = await withWalletActivity(walletDir, 'test:profile-readback', async () => {
      expect(await loadVerifiedDocument(walletDir, 'profile', 'global')).toMatchObject({
        status: 'verified',
        text: null,
        sourceRefs: [],
      })
      return currentWalletRuntime()
    })
    expect(reader?.status().phase).toBe('closed')
    // Durable bytes do not grant ownerless recall authority.
    expect(await loadVerifiedDocument(walletDir, 'profile', 'global')).toMatchObject({
      status: 'unavailable',
      text: null,
      sourceRefs: [],
    })
  })
})
