import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

interface Reply {
  event: string
  ok: boolean
  error?: string
  mode?: string
  phase?: string
  maxEntries?: number
  inventory?: string
  maintenanceReady?: boolean
  result?: {
    outcome: string
    release: string
    authority: string
    maintenanceReady: boolean
    semanticComplete: boolean
  }
  actionEntries?: number
  closeCode?: string
  externalSettledEarly?: boolean
  controlAccepted?: boolean
  controlClosed?: boolean
  controlCode?: string
  nativeStarts?: number
}
async function run(scenario: string): Promise<Reply> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'offline-regression-')))
  await mkdir(join(root, 'memories'))
  await writeFile(
    join(root, 'memories', 'one.md'),
    '---\nid: one\ntype: fact\n---\n\nSynthetic fact',
  )
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(new URL('./fixtures/wallet-offline-regression-child.mjs', import.meta.url)),
      scenario,
      root,
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env, DHAKIRA_E2E_MODELS: '0' },
    },
  )
  let stderr = ''
  child.stderr?.on('data', (chunk) => {
    stderr = (stderr + String(chunk)).slice(-4096)
  })
  const exit = new Promise<void>((resolve) => child.once('close', () => resolve()))
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await new Promise<Reply>((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('Owned regression child timed out: ' + stderr)),
        15000,
      )
      child.on('message', (value) => {
        if ((value as Reply).event === 'result') resolve(value as Reply)
      })
      child.once('error', reject)
      child.once('exit', () => reject(new Error('Child exited before report: ' + stderr)))
    })
    expect(result.ok, result.error ?? stderr).toBe(true)
    return result
  } finally {
    if (timer) clearTimeout(timer)
    if (child.connected) child.send('exit')
    const kill = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }, 3000)
    await exit
    clearTimeout(kill)
    // Includes red assertions: never delete the synthetic wallet before real exit.
    await rm(root, { recursive: true, force: true })
  }
}

describe('fresh native entry and private-frame regressions', () => {
  it.each([
    'store/wallet-inventory',
    'store/wallet-runtime',
    'store/wallet-preflight',
    'store/wallet-preflight-reader',
    'store/wallet-lock',
    'store/runtime-lease',
    'capture/commit',
    'store/lifecycle',
  ])('ordinary entry %s initializes independently', async (entry) => {
    expect(await run('import:' + entry)).toMatchObject({
      ok: true,
      mode: 'file-nonce-only',
      phase: 'closed',
      maxEntries: 4096,
      inventory: 'complete',
      maintenanceReady: false,
    })
  }, 20000)

  it('rejects a matching private-action self-close instead of joining its own completion', async () => {
    const result = await run('action-self-close')
    expect(result.closeCode).toBe('WALLET_RUNTIME_CONTEXT_EXPIRED')
    expect(result.actionEntries).toBe(1)
    expect(result.result).toMatchObject({
      outcome: 'checked',
      release: 'complete',
      authority: 'none',
      maintenanceReady: false,
      semanticComplete: false,
    })
  }, 20000)

  it('still joins a competing external close during the private action', async () => {
    const result = await run('external-close-join')
    expect(result.externalSettledEarly).toBe(false)
    expect(result.actionEntries).toBe(1)
    expect(result.result).toMatchObject({
      outcome: 'checked',
      release: 'complete',
      authority: 'none',
    })
  }, 20000)

  it('denies expired preparation control opens before the native factory starts', async () => {
    const result = await run('expired-control')
    expect(result.controlAccepted).toBe(false)
    expect(result.controlClosed).toBe(false)
    expect(result.controlCode).toBe('WALLET_RUNTIME_CONTEXT_EXPIRED')
    expect(result.nativeStarts).toBe(0)
    expect(result.actionEntries).toBe(1)
    expect(result.result).toMatchObject({
      outcome: 'checked',
      release: 'complete',
      authority: 'none',
      maintenanceReady: false,
      semanticComplete: false,
    })
  }, 20000)
})
