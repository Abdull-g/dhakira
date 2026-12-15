import { spawn } from 'node:child_process'
import { appendFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

interface Reply {
  mode: string
  ok: boolean
  error: unknown
  handleCount: number
  openHandles: number
  owners: number
  closedOwners: number
  tripwires: number
}
it.each([
  'queued-cutoff',
  'nested-return',
  'nested-reject',
  'reentrant-noop',
  'noop-unrelated',
  'noop-opaque',
  'fact-lock',
  'owner-drain',
  'cross-expired-enrolled',
])('opaque core actual lifetime: %s', async (mode) => {
  const wallet = await mkdtemp(join(tmpdir(), 'opaque-core-'))
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(new URL('./fixtures/owner-privacy-opaque-child.mjs', import.meta.url)),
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
  child.stderr?.on('data', (c) => {
    stderr += String(c)
  })
  const exit = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  void exit.catch(() => {})
  try {
    reply = await new Promise<Reply>((resolve, reject) => {
      timer = setTimeout(() => reject(Error('core fixture deadline: ' + stderr)), 15000)
      child.once('message', (r) => resolve(r as Reply))
      child.once('error', reject)
      child.once('exit', () => reject(Error('early fixture exit: ' + stderr)))
    })
    clearTimeout(timer)
    child.send('exit')
    expect(await exit).toEqual({ code: 0, signal: null })
    expect(reply.error, JSON.stringify(reply)).toBeNull()
    expect(reply.ok).toBe(true)
    expect(reply.openHandles).toBe(0)
    expect(reply.handleCount).toBeGreaterThan(0)
    expect(reply.closedOwners).toBe(reply.owners)
    expect(reply.tripwires).toBe(0)
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    const closed = await exit
    if (reply?.openHandles === 0 && reply.closedOwners === reply.owners && closed.code === 0)
      await rm(wallet, { recursive: true, force: true })
    if (process.env.DHAKIRA_OPAQUE_RESULTS)
      await appendFile(
        process.env.DHAKIRA_OPAQUE_RESULTS,
        JSON.stringify({ ...reply, wallet, exit: closed, processExitedBeforeCleanup: true }) + '\n',
      )
  }
}, 20000)
