import { spawn } from 'node:child_process'
import { appendFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

interface Reply {
  mode: string
  ok: boolean
  error: { name: string; message: string } | null
  handleCount: number
  openHandles: number
  runtimePhase: string
  stats: { injected: number; tripwires: number; nativeErrors: number }
}
async function scenario(mode: string): Promise<Reply> {
  const wallet = await mkdtemp(join(tmpdir(), 'privacy-operation-current-'))
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(
        new URL('./fixtures/owner-privacy-operation-current-child.mjs', import.meta.url),
      ),
      mode,
      wallet,
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env, DHAKIRA_E2E_MODELS: '0' },
    },
  )
  let stderr = '',
    closed = false
  child.stderr?.on('data', (chunk) => {
    stderr += String(chunk)
  })
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => {
      closed = true
      resolve({ code, signal })
    })
  })
  void exited.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  let result: Reply | undefined
  try {
    result = await new Promise<Reply>((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('Owned current fixture deadline: ' + stderr)),
        15000,
      )
      child.once('message', (message) => resolve(message as Reply))
      child.once('error', reject)
      child.once('exit', () => reject(new Error('Early current fixture exit: ' + stderr)))
    })
    clearTimeout(timer)
    child.send('exit')
    expect(await exited).toEqual({ code: 0, signal: null })
    expect(closed).toBe(true)
    return result
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    const exit = await exited
    // Keep any uncertain fixture: require actual owner/handle closure AND child close.
    const cleanup = closed && result?.runtimePhase === 'closed' && result.openHandles === 0
    if (cleanup) await rm(wallet, { recursive: true, force: true })
    if (process.env.DHAKIRA_OPERATION_CURRENT_RESULTS)
      await appendFile(
        process.env.DHAKIRA_OPERATION_CURRENT_RESULTS,
        JSON.stringify({
          ...result,
          wallet,
          exit,
          processExitedBeforeCleanup: closed,
          cleanedAfterClosure: cleanup,
        }) + '\n',
      )
  }
}
describe('operation receipts return coherent current privacy boundaries', () => {
  it.each([
    'first-read-failure',
    'second-read-control',
    'second-read-failure',
    'second-read-cleanup',
    'live-noop-current',
    'live-receipt-current',
    'historical-current',
    'gate-after-first-read',
    'gate-during-second-read',
    'historical-gate-during-second-read',
  ])('%s', async (mode) => {
    const r = await scenario(mode)
    expect(r.error, JSON.stringify(r)).toBeNull()
    expect(r.ok).toBe(true)
    expect(r.handleCount).toBeGreaterThan(0)
    expect(r.openHandles).toBe(0)
    expect(r.runtimePhase).toBe('closed')
    expect(r.stats.tripwires).toBe(0)
    expect(r.stats.nativeErrors).toBe(0)
    expect(r.stats.injected).toBe(
      mode === 'first-read-failure' ||
        mode === 'second-read-failure' ||
        mode === 'second-read-cleanup'
        ? 1
        : 0,
    )
  }, 20000)
})
