import { spawn } from 'node:child_process'
import { appendFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

interface Reply {
  mode: string
  error: { name: string; message: string } | null
  requests: number
  checked: number
  handleCount: number
  openHandles: number
  runtimePhase: string
  sockets: number
  tripwires: number
}
async function scenario(mode: string): Promise<void> {
  const wallet = await mkdtemp(join(tmpdir(), 'privacy-delivery-'))
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(new URL('./fixtures/stream-privacy-child.mjs', import.meta.url)),
      mode,
      wallet,
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env, DHAKIRA_E2E_MODELS: '0' },
    },
  )
  let stderr = '',
    closed = false,
    result: Reply | undefined
  child.stderr?.on('data', (chunk) => {
    stderr += String(chunk)
  })
  const exit = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => {
      closed = true
      resolve({ code, signal })
    })
  })
  void exit.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    result = await new Promise<Reply>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Owned delivery deadline: ' + stderr)), 15000)
      child.once('message', (message) => resolve(message as Reply))
      child.once('error', reject)
      child.once('exit', () => reject(new Error('Early delivery exit: ' + stderr)))
    })
    clearTimeout(timer)
    child.send('exit')
    const ended = await exit
    expect(result.error, JSON.stringify(result)).toBeNull()
    expect(ended).toEqual({ code: 0, signal: null })
    expect(result.handleCount).toBeGreaterThan(0)
    expect(result.openHandles).toBe(0)
    expect(result.runtimePhase).toBe('closed')
    expect(result.sockets).toBe(0)
    expect(result.tripwires).toBe(0)
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    const ended = await exit
    // Actual owned child close is the cleanup authority, even on failed assertions.
    if (closed) await rm(wallet, { recursive: true, force: true })
    if (process.env.DHAKIRA_DELIVERY_RESULTS)
      await appendFile(
        process.env.DHAKIRA_DELIVERY_RESULTS,
        JSON.stringify({
          ...result,
          wallet,
          exit: ended,
          processExitedBeforeCleanup: closed,
          cleaned: closed,
        }) + '\n',
      )
  }
}
describe('prepared privacy delivery at the native request body cut', () => {
  it.each([
    'healthy',
    'expect-current',
    'expect-paused',
    'expect-legacy',
    'expect-factory-cut',
    'expect-end-getter-cut',
    'end-getter-throws',
    'end-call-throws',
    'pause',
    'aba',
    'factory-cut',
    'header-getter-cut',
    'end-getter-cut',
    'factory-tamper',
    'prepare-paused',
    'prepare-closed',
    'prepare-cross-owner',
    'prepare-stale',
    'prepare-aba',
    'closed',
    'outside-activity',
    'stale-activity',
    'cross-owner',
    'forged',
    'cloned',
    'reuse',
    'proposed-tamper',
    'raw-tamper',
    'mismatched-request',
    'empty-original',
    'no-guard',
    'framing',
    'body-getter',
    'scope-copy',
    'context-clone',
    'context-forge',
    'context-reuse',
    'malformed',
    'null-guard',
    'buffer-valueof',
  ])('%s', scenario, 20000)
})
