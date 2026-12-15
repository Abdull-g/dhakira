import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import * as api from '../../src/store/wallet-runtime.js'

const roots: string[] = []
async function wallet() {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'offline-clean-')))
  roots.push(root)
  return root
}
afterEach(async () => {
  for (const root of roots.splice(0)) {
    // A failed test must not erase retained owner artifacts/handles.
    try {
      await fs.lstat(join(root, '.wallet-runtime.lock'))
      continue
    } catch {}
    await fs.rm(root, { recursive: true, force: true })
  }
})
describe('fixed offline check', () => {
  it('completes a fresh strict composition without returning authority or paths', async () => {
    const root = await wallet()
    const result = await api.checkWalletOffline(root)
    expect(result).toMatchObject({
      outcome: 'checked',
      release: 'complete',
      authority: 'none',
      maintenanceReady: false,
      semanticComplete: false,
    })
    expect(result.preflight?.semanticComplete).toBe(false)
    expect(JSON.stringify(result)).not.toContain(root)
    const ordinary = await api.openWalletRuntime(root)
    expect(ordinary.ownershipCapability().mode).toBe('file-nonce-only')
    await ordinary.close()
  })
  it.each([
    0,
    -1,
    1.5,
    300001,
    NaN,
  ])('rejects invalid wait %s before creating a root', async (waitMs) => {
    const parent = await wallet()
    const root = join(parent, 'not-created')
    expect(await api.checkWalletOffline(root, { waitMs })).toMatchObject({
      outcome: 'blocked',
      code: 'invalid-input',
      release: 'not-attempted',
    })
    await expect(fs.lstat(root)).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('rejects arbitrary callback, runtime, closer and origin flags before I/O', async () => {
    const parent = await wallet()
    for (const extra of [
      { work() {} },
      { runtime: {} },
      { close: async () => 'closed' },
      { nativeNeverLoaded: true },
      { context: {} },
    ]) {
      const root = join(parent, 'not-created')
      expect(await api.checkWalletOffline(root, extra as never)).toMatchObject({
        code: 'invalid-input',
      })
      await expect(fs.lstat(root)).rejects.toMatchObject({ code: 'ENOENT' })
    }
  })
  it('rejects invalid semantic limits before acquisition', async () => {
    const root = join(await wallet(), 'not-created')
    expect(await api.checkWalletOffline(root, { limits: { maxWork: 0 } })).toMatchObject({
      code: 'invalid-input',
    })
    await expect(fs.lstat(root)).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('cannot convert ordinary, fake-close, cross-wallet, or expired activity', async () => {
    const root = await wallet()
    const other = await wallet()
    const runtime = await api.openWalletRuntime(root)
    let later!: () => Promise<unknown>
    let trigger!: () => void
    const gate = new Promise<void>((resolve) => {
      trigger = resolve
    })
    await runtime.run('ordinary', async () => {
      runtime.registerResource('fake', async () => 'closed')
      expect(await api.checkWalletOffline(root)).toMatchObject({ code: 'context-denied' })
      expect(await api.checkWalletOffline(other)).toMatchObject({ code: 'context-denied' })
      const task = gate.then(() => api.checkWalletOffline(other))
      later = () => task
    })
    trigger()
    expect(await later()).toMatchObject({ code: 'context-denied' })
    await runtime.close()
    expect(await api.checkWalletOffline(root)).toMatchObject({ outcome: 'checked' })
  })
  it('clean contention does not taint a later fresh attempt', async () => {
    const root = await wallet()
    const runtime = await api.openWalletRuntime(root)
    expect(await api.checkWalletOffline(root)).toMatchObject({
      outcome: 'blocked',
      code: 'owner-unavailable',
    })
    await runtime.close()
    expect(await api.checkWalletOffline(root)).toMatchObject({ outcome: 'checked' })
  })
})

it('clean SQLite contender refusal closes only this acquisition and does not retain a false fault', async () => {
  const root = await wallet()
  const bootstrap = await api.openLeasedWalletRuntime(root)
  await bootstrap.close()
  const database = new DatabaseSync(join(root, '.wallet-runtime-lease', 'owner.sqlite'), {
    timeout: 0,
    allowExtension: false,
  })
  try {
    database.exec('BEGIN EXCLUSIVE')
    expect(await api.checkWalletOffline(root)).toMatchObject({
      code: 'owner-unavailable',
      release: 'complete',
    })
    await expect(fs.lstat(join(root, '.wallet-runtime.lock'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  } finally {
    database.close()
  }
  expect(database.isOpen).toBe(false)
  expect(await api.checkWalletOffline(root)).toMatchObject({
    outcome: 'checked',
    release: 'complete',
  })
})
