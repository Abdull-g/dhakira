import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { stopDaemon } from '../../src/control/client.ts'
import { startDaemonControl } from '../../src/control/server.ts'
import { createWalletStore } from '../../src/retrieval/store.ts'
import { inspectWalletRuntime, openWalletRuntime } from '../../src/store/wallet-runtime.ts'
vi.mock('@tobilu/qmd', () => ({
  createStore: vi.fn().mockRejectedValue(new Error('synthetic factory has no close handle')),
}))
it('retains the real store factory uncertainty resource after an authenticated owner-executed stop', async () => {
  const wallet = await mkdtemp(join(tmpdir(), 'control-factory-failed-'))
  const runtime = await openWalletRuntime(wallet, { mode: 'daemon' })
  const opened = await createWalletStore(wallet, { runtime })
  expect(opened.ok).toBe(false)
  const control = await startDaemonControl(runtime, { shutdown: () => runtime.close() })
  try {
    const state = await inspectWalletRuntime(wallet)
    if (!state.owner) throw new Error('expected retained owner')
    expect(await stopDaemon(wallet, state.owner)).toMatchObject({
      requested: 'accepted',
      state: 'unconfirmed',
      code: 'WALLET_RESOURCE_CLOSE_UNPROVEN',
    })
    expect((await inspectWalletRuntime(wallet)).status).toBe('live')
    expect(runtime.status().resources).toContain('qmd-initialization')
    await expect(openWalletRuntime(wallet)).rejects.toMatchObject({ code: 'WALLET_RUNTIME_BUSY' })
  } finally {
    await control.close()
    await runtime.close().catch(() => {})
    await rm(wallet, { recursive: true, force: true })
  }
})
