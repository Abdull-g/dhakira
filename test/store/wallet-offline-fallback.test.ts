import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('../../src/store/runtime-lease-sqlite.js', () => ({
  runtimeLeaseDriver: async () => ({ available: false, reason: 'sqlite-unavailable' }),
}))

import { checkWalletOffline, openWalletRuntime } from '../../src/store/wallet-runtime.js'

let root: string | undefined
afterEach(async () => {
  vi.restoreAllMocks()
  syncBuiltinESMExports()
  if (root) await fs.rm(root, { recursive: true, force: true })
})
it('strict unavailable-driver fallback scans no content and releases clean controls', async () => {
  root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'offline-fallback-')))
  await fs.mkdir(join(root, 'memories'))
  await fs.writeFile(join(root, 'memories', 'mem_x.md'), 'SECRET')
  const open = vi.spyOn(fs, 'open')
  const dirs = vi.spyOn(fs, 'opendir')
  syncBuiltinESMExports()
  expect(await checkWalletOffline(root)).toMatchObject({
    outcome: 'blocked',
    code: 'unsupported-runtime-lease',
    release: 'complete',
    authority: 'none',
  })
  expect(dirs).not.toHaveBeenCalled()
  expect(open.mock.calls.some(([path]) => String(path).endsWith('.md'))).toBe(false)
  const ordinary = await openWalletRuntime(root)
  expect(ordinary.ownershipCapability().mode).toBe('file-nonce-only')
  await ordinary.close()
})
