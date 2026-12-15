import { spawn } from 'node:child_process'
import { appendFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

interface Reply {
  mode: string
  ok: boolean
  fixtureError?: { code: string; message: string }
  checks: Array<{ label: string; pass: boolean }>
  handleCount: number
  openHandles: number
  injected: number
  nativeFailures: number
}
async function scenario(mode: string): Promise<Reply> {
  const wallet = await mkdtemp(join(tmpdir(), 'privacy-observation-'))
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(new URL('./fixtures/owner-privacy-observation-child.mjs', import.meta.url)),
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
        () => reject(new Error('Owned observation fixture deadline: ' + stderr)),
        15000,
      )
      child.once('message', (message) => resolve(message as Reply))
      child.once('error', reject)
      child.once('exit', () => reject(new Error('Early observation fixture exit: ' + stderr)))
    })
    clearTimeout(timer)
    child.send('exit')
    expect(await exited).toEqual({ code: 0, signal: null })
    expect(closed).toBe(true)
    return result
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited
    // Closure uncertainty is released only by this observed process exit, never by a DTO.
    if (closed) {
      await rm(wallet, { recursive: true, force: true })
      if (result && process.env.DHAKIRA_OBSERVATION_RESULTS)
        await appendFile(
          process.env.DHAKIRA_OBSERVATION_RESULTS,
          JSON.stringify({ ...result, processExitedBeforeCleanup: true, cleanedAfterExit: true }) +
            '\n',
        )
    }
  }
}
describe('own config readers coordinate with durable privacy publication', () => {
  it.each([
    'healthy',
    'prior-before-io',
    'prior-open',
    'prior-read',
    'prior-close',
    'during-rename',
    'after-rename',
    'effect-drain',
    'noop',
    'historical-during-gate',
    'read-failure-drain',
    'read-failure-close-pending',
    'read-close-failure',
    'noop-read-failure',
    'rename-after-failure',
    'owner-loss',
    'lifetime-drain',
  ])('%s', async (mode) => {
    const r = await scenario(mode)
    expect(r.fixtureError, JSON.stringify(r)).toBeUndefined()
    expect(
      r.checks.filter((c) => !c.pass),
      JSON.stringify(r),
    ).toEqual([])
    expect(r.ok).toBe(true)
    expect(r.handleCount).toBeGreaterThan(0)
    expect(r.nativeFailures).toBe(0)
    expect(r.injected).toBe(
      mode.startsWith('read-') ||
        mode === 'noop-read-failure' ||
        mode === 'rename-after-failure' ||
        mode === 'owner-loss'
        ? 1
        : 0,
    )
    expect(r.openHandles).toBe(mode === 'read-close-failure' || mode === 'owner-loss' ? 1 : 0)
  }, 20000)
})
