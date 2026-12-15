import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { loadConfig } from '../../src/config/loader.js'
import {
  commitOwnerPrivacy,
  previewOwnerPrivacy,
  readOwnerPrivacy,
} from '../../src/store/owner-privacy.js'
import { inspectWalletRuntime, openWalletRuntime } from '../../src/store/wallet-runtime.js'

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})
const nativeFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
const handles: Awaited<ReturnType<typeof fs.open>>[] = []
let wallet: string
beforeEach(async () => {
  handles.length = 0
  vi.mocked(fs.open).mockImplementation(async (...args) => {
    const handle = await nativeFs.open(...args)
    handles.push(handle)
    return handle
  })
  wallet = await fs.mkdtemp(join(tmpdir(), 'privacy-loader-'))
})
afterEach(async () => {
  vi.restoreAllMocks()
  expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
  expect(handles.every((handle) => handle.fd === -1)).toBe(true)
  await fs.rm(wallet, { recursive: true, force: true })
})
it('missing and ordinary config do not enroll or rewrite pause', async () => {
  expect(await loadConfig(wallet)).toMatchObject({ ok: true, value: { incognito: false } })
  await expect(fs.lstat(join(wallet, 'config.yaml'))).rejects.toMatchObject({ code: 'ENOENT' })
  const text = '# untouched owner config\nincognito: false\n'
  await fs.writeFile(join(wallet, 'config.yaml'), text)
  expect(await loadConfig(wallet)).toMatchObject({
    ok: true,
    value: { ownerPrivacyStatus: 'legacy', incognito: false },
  })
  expect(await fs.readFile(join(wallet, 'config.yaml'), 'utf8')).toBe(text)
})
it('retains the real core-enrolled extension without treating the mirror as authority', async () => {
  const owner = await openWalletRuntime(wallet)
  try {
    await owner.run('fixture', async () => {
      const state = await readOwnerPrivacy(owner)
      const p = await previewOwnerPrivacy(owner, {
        expectedRevision: state.revision!,
        change: { kind: 'set-paused', enabled: true },
      })
      expect(
        await commitOwnerPrivacy(owner, {
          operationId: p.operationId,
          previewDigest: p.previewDigest,
          expectedRevision: p.expectedRevision,
          confirmation: 'apply',
        }),
      ).toMatchObject({ state: 'complete' })
    })
    const bytes = await fs.readFile(join(wallet, 'config.yaml'), 'utf8')
    expect(await loadConfig(wallet)).toMatchObject({
      ok: true,
      value: {
        incognito: true,
        ownerPrivacyStatus: 'enrolled',
        ownerPrivacy: { schemaVersion: 1 },
      },
    })
    expect(await fs.readFile(join(wallet, 'config.yaml'), 'utf8')).toBe(bytes)
  } finally {
    await owner.close()
  }
})
it.each([
  'null',
  '{schemaVersion: 2}',
  '{schemaVersion: 1, generation: false}',
])('preserves invalid extension %s as needs-review instead of dropping it', async (extension) => {
  await fs.writeFile(
    join(wallet, 'config.yaml'),
    'incognito: false\nownerPrivacy: ' + extension + '\n',
  )
  const loaded = await loadConfig(wallet)
  expect(loaded).toMatchObject({ ok: true, value: { ownerPrivacyStatus: 'needs-review' } })
  if (!loaded.ok) throw loaded.error
  expect(Object.hasOwn(loaded.value, 'ownerPrivacy')).toBe(true)
})
it('invalid pause scalar is review-needed, never a second durable pause flag', async () => {
  await fs.writeFile(join(wallet, 'config.yaml'), 'incognito: "false"\n')
  expect(await loadConfig(wallet)).toMatchObject({
    ok: true,
    value: { ownerPrivacyStatus: 'needs-review' },
  })
  expect(await fs.readFile(join(wallet, 'config.yaml'), 'utf8')).toBe('incognito: "false"\n')
})
it('duplicate YAML privacy keys are refused', async () => {
  await fs.writeFile(join(wallet, 'config.yaml'), 'incognito: true\nincognito: false\n')
  expect((await loadConfig(wallet)).ok).toBe(false)
})
it.each([
  'symlink',
  'hardlink',
  'oversized',
])('refuses %s config before opening its contents', async (mode) => {
  const target = join(wallet, 'config.yaml')
  if (mode === 'oversized') await fs.writeFile(target, Buffer.alloc(262145))
  else {
    const other = join(wallet, 'synthetic-config')
    await fs.writeFile(other, 'incognito: false\n')
    if (mode === 'symlink') await fs.symlink(other, target)
    else await fs.link(other, target)
  }
  vi.mocked(fs.open).mockClear()
  expect((await loadConfig(wallet)).ok).toBe(false)
  expect(fs.open).not.toHaveBeenCalled()
})
