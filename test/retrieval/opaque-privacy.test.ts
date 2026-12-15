import { spawn } from 'node:child_process'
import { appendFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

interface Reply {
  mode: string
  ok: boolean
  scenarioError: { name: string; message: string } | null
  closeError: { code: string; message: string } | null
  handleCount: number
  openHandles: number
  runtimePhase: string
  dbClosed: boolean
  tripwires: number
}
it.each([
  'cache',
  'search-deadline',
  'nested-reject',
  'vector-retry',
  'global-tokenizer',
  'held-lexical',
  'healthy-update',
  'store-queued',
  'unproved-rerank',
  'empty-embed',
])('actual owned opaque QMD: %s', async (mode) => {
  const wallet = await mkdtemp(join(tmpdir(), 'opaque-qmd-'))
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(new URL('./fixtures/opaque-privacy-child.mjs', import.meta.url)),
      mode,
      wallet,
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env, DHAKIRA_E2E_MODELS: '0' },
    },
  )
  let stderr = '',
    timer: ReturnType<typeof setTimeout> | undefined,
    reply: Reply | undefined
  child.stderr?.on('data', (chunk) => {
    stderr += String(chunk)
  })
  const exit = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  void exit.catch(() => {})
  try {
    reply = await new Promise<Reply>((resolve, reject) => {
      timer = setTimeout(() => reject(Error('native fixture deadline: ' + stderr)), 15000)
      child.once('message', (r) => resolve(r as Reply))
      child.once('error', reject)
      child.once('exit', () => reject(Error('early exit: ' + stderr)))
    })
    clearTimeout(timer)
    child.send('exit')
    expect(await exit).toEqual({ code: 0, signal: null })
    expect(reply.scenarioError, JSON.stringify(reply)).toBeNull()
    expect(reply.ok).toBe(true)
    expect(reply.tripwires).toBe(0)
    expect(reply.handleCount).toBeGreaterThan(0)
    expect(reply.openHandles).toBe(0)
    expect(reply.dbClosed).toBe(true)
    // All actual owned model entries are held; standalone deterministic vendor
    // controls above never construct a native model. One exact close contract.
    expect(reply.closeError, JSON.stringify(reply)).toBeNull()
    expect(reply.runtimePhase).toBe('closed')
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    const closed = await exit
    let pidAbsent = false
    try {
      process.kill(child.pid!, 0)
    } catch (error) {
      pidAbsent = (error as NodeJS.ErrnoException).code === 'ESRCH'
    }
    expect(pidAbsent).toBe(true)
    // Actual owning-process exit closes any conservatively retained native resources.
    if (reply?.dbClosed && closed.code === 0 && pidAbsent)
      await rm(wallet, { recursive: true, force: true })
    if (process.env.DHAKIRA_OPAQUE_RESULTS)
      await appendFile(
        process.env.DHAKIRA_OPAQUE_RESULTS,
        JSON.stringify({
          ...reply,
          wallet,
          pid: child.pid,
          exit: closed,
          pidAbsent,
          processExitedBeforeCleanup: true,
        }) + '\n',
      )
  }
}, 20000)
