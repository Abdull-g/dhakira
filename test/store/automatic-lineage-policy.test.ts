import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('../../src/utils/atomic-file.js', async (original) => {
  const actual = await original<typeof import('../../src/utils/atomic-file.js')>()
  return { ...actual, atomicWriteContained: vi.fn(actual.atomicWriteContained) }
})

import { AUTOMATIC_REGISTRY_PATH } from '../../src/store/automatic-lineage-registry.js'
import { initializeVerifiedPolicy, readVerifiedPolicy } from '../../src/store/policy.js'
import { atomicWriteContained } from '../../src/utils/atomic-file.js'

const io = await vi.importActual<typeof import('../../src/utils/atomic-file.js')>(
  '../../src/utils/atomic-file.js',
)
const policyPath = '.lifecycle/policy.json'
const consent = { mode: 'same-project', acknowledgeLegacyOmission: true } as const
let wallet: string
async function read(path: string) {
  return readFile(join(wallet, path), 'utf8')
}
async function put(path: string, body: string) {
  await mkdir(dirname(join(wallet, path)), { recursive: true })
  await writeFile(join(wallet, path), body)
}
beforeEach(async () => {
  wallet = await mkdtemp(join(tmpdir(), 'dhakira-lineage-policy-'))
  vi.mocked(atomicWriteContained).mockImplementation(io.atomicWriteContained)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(wallet, { recursive: true, force: true })
})
it('requires explicit existing owner policy acknowledgment before any bootstrap write', async () => {
  await expect(
    initializeVerifiedPolicy(wallet, { ...consent, acknowledgeLegacyOmission: false } as never),
  ).rejects.toMatchObject({ code: 'owner_acknowledgment_required' })
  await expect(read(AUTOMATIC_REGISTRY_PATH)).rejects.toMatchObject({ code: 'ENOENT' })
})
it('creates root before the new explicit policy marker and declares historical coverage unknown', async () => {
  const paths: string[] = []
  vi.mocked(atomicWriteContained).mockImplementation(async (root, path, raw, options) => {
    paths.push(path)
    return io.atomicWriteContained(root, path, raw, options)
  })
  const policy = await initializeVerifiedPolicy(wallet, consent)
  expect(policy).toMatchObject({ status: 'ready', policy: { automaticLineage: 'registry-v1' } })
  expect(JSON.parse(await read(AUTOMATIC_REGISTRY_PATH))).toEqual({
    schemaVersion: 1,
    legacyCoverage: 'unknown',
    entries: {},
  })
  expect(paths).toEqual([AUTOMATIC_REGISTRY_PATH, policyPath])
})
it('retries a root-first interrupted setup without resetting the canonical root', async () => {
  vi.mocked(atomicWriteContained).mockImplementation(async (root, path, raw, options) => {
    if (path === policyPath) throw new Error('synthetic policy publication fault')
    return io.atomicWriteContained(root, path, raw, options)
  })
  await expect(initializeVerifiedPolicy(wallet, consent)).rejects.toThrow(
    'synthetic policy publication fault',
  )
  const root = await read(AUTOMATIC_REGISTRY_PATH)
  expect(await readVerifiedPolicy(wallet)).toMatchObject({
    status: 'needs-review',
    reason: 'missing',
  })
  vi.mocked(atomicWriteContained).mockImplementation(io.atomicWriteContained)
  expect((await initializeVerifiedPolicy(wallet, consent)).status).toBe('ready')
  expect(await read(AUTOMATIC_REGISTRY_PATH)).toBe(root)
})
it('does not silently migrate a previously ready policy', async () => {
  const raw = JSON.stringify({
    schemaVersion: 1,
    mode: 'same-project',
    legacyGlobal: 'inspect-only',
    initializedAt: '2026-01-01T00:00:00Z',
  })
  await put(policyPath, raw)
  expect(await initializeVerifiedPolicy(wallet, consent)).toMatchObject({ status: 'ready' })
  expect(await read(policyPath)).toBe(raw)
  await expect(read(AUTOMATIC_REGISTRY_PATH)).rejects.toMatchObject({ code: 'ENOENT' })
})
it('does not replace a corrupt root during setup', async () => {
  await put(AUTOMATIC_REGISTRY_PATH, '{corrupt canonical root')
  await expect(initializeVerifiedPolicy(wallet, consent)).rejects.toThrow()
  expect(await read(AUTOMATIC_REGISTRY_PATH)).toBe('{corrupt canonical root')
  await expect(read(policyPath)).rejects.toMatchObject({ code: 'ENOENT' })
})
it('rejects unknown automatic policy versions rather than silently disabling dependency checks', async () => {
  await put(
    policyPath,
    JSON.stringify({
      schemaVersion: 1,
      mode: 'same-project',
      legacyGlobal: 'inspect-only',
      automaticLineage: 'registry-v0',
      initializedAt: '2026-01-01T00:00:00Z',
    }),
  )
  expect(await readVerifiedPolicy(wallet)).toMatchObject({
    status: 'needs-review',
    reason: 'invalid',
  })
})
