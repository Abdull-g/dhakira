import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDefaults } from '../../src/config/defaults.js'
import { factVersion } from '../../src/store/fact-repository.js'
import { initializeVerifiedPolicy } from '../../src/store/policy.js'
import { WalletWriteLockError } from '../../src/store/wallet-lock.js'
import { currentWalletRuntime, withWalletActivity } from '../../src/store/wallet-runtime.js'
import { loadVerifiedDocument, writeVerifiedDocument } from '../../src/synthesis/manifest.js'
import { projectDocPath } from '../../src/synthesis/project-doc.js'
import { regenerateProjectDocs } from '../../src/synthesis/regenerate.js'

vi.mock('../../src/synthesis/manifest.js', async (original) => {
  const actual = await original<typeof import('../../src/synthesis/manifest.js')>()
  return { ...actual, writeVerifiedDocument: vi.fn(actual.writeVerifiedDocument) }
})
const actual = await vi.importActual<typeof import('../../src/synthesis/manifest.js')>(
  '../../src/synthesis/manifest.js',
)
const config = getDefaults().extraction
const A = 'folder:/SYNTHETIC_PRIVATE_PROJECT/A'
const B = 'tag:b'
let wallet: string
beforeEach(async () => {
  wallet = await mkdtemp(join(tmpdir(), 'project-receipts-'))
  vi.mocked(writeVerifiedDocument).mockReset().mockImplementation(actual.writeVerifiedDocument)
})
afterEach(async () => {
  await rm(wallet, { recursive: true, force: true })
})
async function ready() {
  await initializeVerifiedPolicy(wallet, { mode: 'same-project', acknowledgeLegacyOmission: true })
}

describe('bounded content-free document receipts', () => {
  it('confirms actual verified-empty files, deduplicates and does not call global a verified document', async () => {
    await ready()
    const receipt = await regenerateProjectDocs(wallet, config, ['global', A, B, A])
    expect(receipt).toMatchObject({
      version: 1,
      status: 'complete',
      consumedInputs: 4,
      nextInputOffset: null,
      results: [
        {
          projectKey: factVersion('global'),
          status: 'not-applicable',
          diagnosticCode: 'PROJECT_DOC_SCOPE_NOT_APPLICABLE',
        },
        { projectKey: factVersion(A), status: 'verified-empty' },
        { projectKey: factVersion(B), status: 'verified-empty' },
      ],
    })
    expect(writeVerifiedDocument).toHaveBeenCalledTimes(2)
    const reader = await withWalletActivity(wallet, 'test:project-receipts-readback', async () => {
      for (const project of [A, B]) {
        expect(await loadVerifiedDocument(wallet, 'project-brief', project)).toMatchObject({
          status: 'verified',
          text: null,
        })
        expect(await readFile(projectDocPath(wallet, project), 'utf8')).toContain('dhakiraDerived:')
      }
      return currentWalletRuntime()
    })
    expect(reader?.status().phase).toBe('closed')
    expect(await loadVerifiedDocument(wallet, 'project-brief', A)).toMatchObject({
      status: 'unavailable',
      text: null,
      sourceRefs: [],
    })
    expect(JSON.stringify(receipt)).not.toContain('SYNTHETIC_PRIVATE_PROJECT')
    expect(JSON.stringify(receipt)).not.toContain('sourceRefs')
    expect(JSON.stringify(receipt)).not.toContain('text')
  })
  it('preserves legacy content when policy is missing and reports pending, not successful empty', async () => {
    const path = projectDocPath(wallet, A)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, 'PRIVATE_LEGACY_TEXT')
    const receipt = await regenerateProjectDocs(wallet, config, [A])
    expect(receipt).toMatchObject({
      status: 'failed',
      results: [
        { status: 'policy-needs-review', diagnosticCode: 'PROJECT_DOC_POLICY_NEEDS_REVIEW' },
      ],
    })
    expect(await readFile(path, 'utf8')).toBe('PRIVATE_LEGACY_TEXT')
    expect(JSON.stringify(receipt)).not.toContain('PRIVATE_LEGACY_TEXT')
  })
  it('retains per-project success across an actual target-path failure and retries only the failed project', async () => {
    await ready()
    await mkdir(projectDocPath(wallet, A), { recursive: true })
    const first = await regenerateProjectDocs(wallet, config, [A, B])
    expect(first).toMatchObject({
      status: 'partial',
      results: [
        { status: 'failed', diagnosticCode: 'PROJECT_DOC_REFRESH_FAILED' },
        { status: 'verified-empty' },
      ],
    })
    const before = await readFile(projectDocPath(wallet, B), 'utf8')
    await rm(projectDocPath(wallet, A), { recursive: true })
    expect(await regenerateProjectDocs(wallet, config, [A])).toMatchObject({
      status: 'complete',
      results: [{ status: 'verified-empty' }],
    })
    expect(await readFile(projectDocPath(wallet, B), 'utf8')).toBe(before)
    expect(writeVerifiedDocument).toHaveBeenCalledTimes(3)
  })
  it.each([
    'missing',
    'unmanifested',
    'stale',
    'unavailable',
  ] as const)('uses actual %s status rather than resolved promise as proof', async (status) => {
    vi.mocked(writeVerifiedDocument).mockResolvedValue({ status, text: null, sourceRefs: [] })
    expect(await regenerateProjectDocs(wallet, config, [A])).toMatchObject({
      status: 'failed',
      results: [{ status }],
    })
  })
  it('retains verified nonempty proof but not text or source refs', async () => {
    vi.mocked(writeVerifiedDocument).mockResolvedValue({
      status: 'verified',
      text: 'PRIVATE_OWNER_STATEMENT',
      sourceRefs: [{ kind: 'claim', id: 'PRIVATE_SOURCE_ID', revision: 'a'.repeat(64) }],
    })
    const result = await regenerateProjectDocs(wallet, config, [A])
    expect(result).toMatchObject({ status: 'complete', results: [{ status: 'verified' }] })
    expect(JSON.stringify(result)).not.toContain('PRIVATE_OWNER_STATEMENT')
    expect(JSON.stringify(result)).not.toContain('PRIVATE_SOURCE_ID')
  })
  it('keeps allowlisted ownership codes but never raw diagnostic fields or stringification', async () => {
    vi.mocked(writeVerifiedDocument).mockRejectedValueOnce(
      new WalletWriteLockError('WALLET_WRITE_OWNERSHIP_LOST', 'PRIVATE_ERROR'),
    )
    const first = await regenerateProjectDocs(wallet, config, [A])
    expect(first).toMatchObject({
      results: [{ status: 'failed', diagnosticCode: 'WALLET_WRITE_OWNERSHIP_LOST' }],
    })
    const stringifyError = vi.fn(() => 'PRIVATE_ERROR')
    vi.mocked(writeVerifiedDocument).mockRejectedValueOnce({
      code: 'PRIVATE_ERROR',
      message: 'PRIVATE_ERROR',
      toString: stringifyError,
    })
    const second = await regenerateProjectDocs(wallet, config, [A])
    expect(second).toMatchObject({
      results: [{ status: 'failed', diagnosticCode: 'PROJECT_DOC_REFRESH_FAILED' }],
    })
    expect(JSON.stringify([first, second])).not.toContain('PRIVATE_ERROR')
    expect(stringifyError).not.toHaveBeenCalled()
  })
  it('bounds actual input/work/output and provides a progressing continuation for stable input', async () => {
    await ready()
    const projects = Array.from({ length: 19 }, (_, i) => 'tag:bounded-' + i)
    const first = await regenerateProjectDocs(wallet, config, projects)
    expect(first).toMatchObject({ status: 'limited', consumedInputs: 16, nextInputOffset: 16 })
    expect(first.results).toHaveLength(16)
    expect(writeVerifiedDocument).toHaveBeenCalledTimes(16)
    const next = await regenerateProjectDocs(wallet, config, projects.slice(first.nextInputOffset!))
    expect(next).toMatchObject({ status: 'complete', consumedInputs: 3, nextInputOffset: null })
    expect(next.results).toHaveLength(3)
    expect(writeVerifiedDocument).toHaveBeenCalledTimes(19)
    const reader = await withWalletActivity(
      wallet,
      'test:project-receipts-page-readback',
      async () => {
        for (const project of projects)
          expect((await loadVerifiedDocument(wallet, 'project-brief', project)).status).toBe(
            'verified',
          )
        return currentWalletRuntime()
      },
    )
    expect(reader?.status().phase).toBe('closed')
  }, 30_000)
  it('bounds duplicate-heavy iterators without closing or losing the resumable iterator', async () => {
    await ready()
    let reads = 0
    const iterator = (function* () {
      for (let i = 0; i < 20; i++) {
        reads++
        yield A
      }
      yield B
    })()
    const first = await regenerateProjectDocs(wallet, config, iterator)
    expect(first).toMatchObject({ status: 'limited', consumedInputs: 16, nextInputOffset: 16 })
    expect(reads).toBe(16)
    const next = await regenerateProjectDocs(wallet, config, iterator)
    expect(next).toMatchObject({ status: 'complete', nextInputOffset: null })
    expect(next.results.map((r) => r.projectKey)).toContain(factVersion(B))
  })
})

it.each([
  '',
  ' global ',
  'invalid\nscope',
  'x'.repeat(513),
])('does not treat invalid or unknown scope as a verified document', async (scope) => {
  const result = await regenerateProjectDocs(wallet, config, [scope])
  expect(result).toMatchObject({
    status: 'complete',
    results: [{ status: 'not-applicable', diagnosticCode: 'PROJECT_DOC_SCOPE_NOT_APPLICABLE' }],
  })
  expect(writeVerifiedDocument).not.toHaveBeenCalled()
  expect(JSON.stringify(result)).not.toContain(scope.length > 512 ? scope : 'invalid\nscope')
})
