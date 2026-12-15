import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

interface Reply {
  mode: string
  state: string
  barrier: string
  renameCalls: number
  closeCalls: number
  maxRead: number
  reads: number
  closed: boolean
  contenderBlocked: boolean
  openHandles: number
  resources: string[]
  pending: number
}
async function scenario(mode: string): Promise<Reply> {
  const wallet = await mkdtemp(join(tmpdir(), 'owner-privacy-child-'))
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(new URL('./fixtures/owner-privacy-fault-child.mjs', import.meta.url)),
      mode,
      wallet,
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env, DHAKIRA_E2E_MODELS: '0' },
    },
  )
  let stderr = ''
  child.stderr?.on('data', (chunk) => {
    stderr += String(chunk)
  })
  let exitObserved = false
  const exited = new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => {
      exitObserved = true
      if (code === 0 || signal === 'SIGKILL') resolve()
      else reject(new Error('Synthetic fixture failed ' + code + ': ' + stderr))
    })
  })
  void exited.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const reply = await new Promise<Reply>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Synthetic fixture deadline: ' + stderr)), 15000)
      child.once('message', (raw) => resolve(raw as Reply))
      child.once('error', reject)
      child.once('exit', () => reject(new Error('Early fixture exit: ' + stderr)))
    })
    clearTimeout(timer)
    child.send('exit')
    await exited
    expect(exitObserved).toBe(true)
    return reply
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    try {
      await exited
    } finally {
      // NEVER delete fixture files until the real owned process has exited.
      if (exitObserved) await rm(wallet, { recursive: true, force: true })
    }
  }
}
describe('real child config publication faults and retained resources', () => {
  it.each([
    'rename-pre',
    'rename-post',
    'sync-temp-pre',
    'sync-temp-post',
    'sync-dir-pre',
    'sync-dir-post',
    'readback',
    'read-zero',
    'write-zero',
  ])('%s stays unconfirmed despite later reads; no automatic retry', async (mode) => {
    const r = await scenario(mode)
    expect(r.state).toBe('unconfirmed')
    expect(r.closed).toBe(true)
    expect(r.openHandles).toBe(0)
    expect(r.maxRead).toBeLessThanOrEqual(256 * 1024 + 1)
    expect(r.renameCalls).toBeLessThanOrEqual(1)
  }, 20000)
  it.each([
    'close-pre',
    'close-post',
    'close-pending',
    'close-noeffect',
    'open-post',
  ])('%s retains runtime resource blocker until actual child exit', async (mode) => {
    const r = await scenario(mode)
    expect(r.closed).toBe(false)
    expect(r.contenderBlocked).toBe(true)
    expect(r.resources).toContain('owner-privacy-config-handles')
    if (mode.startsWith('close-')) expect(r.closeCalls).toBe(1)
    if (mode === 'close-post') expect(r.openHandles).toBe(0)
    else expect(r.openHandles).toBeGreaterThan(0)
    if (mode === 'close-pending') {
      expect(r.state).toBe('pending')
      expect(r.pending).toBeGreaterThan(0)
    } else expect(r.state).toBe('unconfirmed')
  }, 20000)
})

it('never raw-opens a held private SQLite inode through a config hardlink', async () => {
  const wallet = await mkdtemp(join(tmpdir(), 'owner-privacy-private-'))
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(new URL('./fixtures/owner-privacy-private-child.mjs', import.meta.url)),
      wallet,
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env, DHAKIRA_E2E_MODELS: '0' },
    },
  )
  let stderr = ''
  child.stderr?.on('data', (b) => {
    stderr += String(b)
  })
  let exitObserved = false
  const exited = new Promise<void>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code, signal) => {
      exitObserved = true
      if (code === 0 || signal === 'SIGKILL') resolve()
      else reject(new Error('private fixture failed ' + stderr))
    })
  })
  void exited.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await new Promise<unknown>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('private fixture deadline ' + stderr)), 10000)
      child.once('message', resolve)
      child.once('exit', () => reject(new Error('early private exit ' + stderr)))
    })
    expect(result).toEqual({ before: true, after: true, attempts: 0, closed: true })
    child.send('exit')
    await exited
    expect(exitObserved).toBe(true)
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    try {
      await exited
    } finally {
      if (exitObserved) await rm(wallet, { recursive: true, force: true })
    }
  }
}, 15000)

it('uncertain runtime and actual descriptor survive dropped caller references and GC', async () => {
  const wallet = await mkdtemp(join(tmpdir(), 'owner-privacy-retain-'))
  const child = spawn(
    process.execPath,
    [
      '--expose-gc',
      '--import',
      'tsx',
      fileURLToPath(new URL('./fixtures/owner-privacy-retention-child.mjs', import.meta.url)),
      wallet,
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env, DHAKIRA_E2E_MODELS: '0' },
    },
  )
  let stderr = ''
  child.stderr?.on('data', (b) => {
    stderr += String(b)
  })
  let exitObserved = false
  const exited = new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => {
      exitObserved = true
      if (code === 0 || signal === 'SIGKILL') resolve()
      else reject(new Error('retention fixture failed ' + stderr))
    })
  })
  void exited.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await new Promise<unknown>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('retention fixture deadline ' + stderr)), 10000)
      child.once('message', resolve)
      child.once('exit', () => reject(new Error('early retention exit ' + stderr)))
    })
    expect(result).toEqual({
      ownerRetained: true,
      handleRetained: true,
      descriptorOpen: true,
      closeCalls: 1,
    })
    child.send('exit')
    await exited
    expect(exitObserved).toBe(true)
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    try {
      await exited
    } finally {
      if (exitObserved) await rm(wallet, { recursive: true, force: true })
    }
  }
}, 15000)
