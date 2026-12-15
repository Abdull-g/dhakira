import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

interface Reply {
  mode: string
  fixtureError?: string
  failedCall?: string
  failedSnapshot?: { status: string }
  failedOperation?: { current: { status: string } }
  oldTicket: string
  oldEffect: string
  oldEffectRan: boolean
  after: { barrier: string; paused: boolean; effective: { capture: string } }
  freshAdmission: string
  freshEffectRan: boolean
  enteredPermit?: string
  ticketWhileClosePending?: string
  handlesWhileClosePending?: number
  effectWhileClosePending?: boolean
  inFlightAdmission?: string
  commit?: { state: string; durable: boolean }
  close: string
  contender?: string
  openHandles: number
  handleCount: number
  injected: number
  rawConfig: string
}
async function scenario(mode: string): Promise<Reply> {
  const wallet = await mkdtemp(join(tmpdir(), 'privacy-admission-latch-'))
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(new URL('./fixtures/owner-privacy-admission-fault-child.mjs', import.meta.url)),
      mode,
      wallet,
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env, DHAKIRA_E2E_MODELS: '0' },
    },
  )
  let stderr = ''
  child.stderr?.on('data', (value) => {
    stderr += String(value)
  })
  let closed = false
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => {
      closed = true
      resolve({ code, signal })
    })
  })
  void exited.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await new Promise<Reply>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Owned fixture deadline: ' + stderr)), 15000)
      child.once('message', (message) => resolve(message as Reply))
      child.once('error', reject)
      child.once('exit', () => reject(new Error('Early owned fixture exit: ' + stderr)))
    })
    clearTimeout(timer)
    child.send('exit')
    expect(await exited).toEqual({ code: 0, signal: null })
    expect(closed).toBe(true)
    expect(result.fixtureError).toBeUndefined()
    expect(result.handleCount).toBeGreaterThan(0)
    return result
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    try {
      await exited
    } finally {
      if (closed) await rm(wallet, { recursive: true, force: true })
    }
  }
}
const original = 'incognito: false\n# preserve known policy bytes\n'
describe('sticky config-read failure across privacy entry points', () => {
  it.each([
    'admission-read',
    'preview-read',
    'inspection-read',
    'operation-read',
    'replay-read',
    'open-after',
    'entered-effect',
    'commit-during-read-failure',
    'admission-in-flight',
    'read-failure-close-pending',
  ])('%s revokes old and fresh automatic effects after later successful reads', async (mode) => {
    const r = await scenario(mode)
    expect(r.injected).toBe(mode === 'admission-in-flight' ? 2 : 1)
    if (r.failedCall) expect(r.failedCall).toBe('config_unavailable')
    if (r.failedSnapshot) expect(r.failedSnapshot.status).toBe('needs-review')
    if (r.failedOperation) expect(r.failedOperation.current.status).toBe('needs-review')
    expect(r.oldTicket).toBe('ticket_invalid')
    expect(r.oldEffectRan).toBe(false)
    expect(r.freshEffectRan).toBe(false)
    expect(r.after.barrier).toBe('blocked')
    expect(r.after.paused).toBe(false)
    expect(r.after.effective.capture).toBe('blocked')
    expect(r.freshAdmission).toBe('privacy_blocked')
    expect(r.rawConfig).toBe(original)
    if (mode === 'read-failure-close-pending') {
      expect(r.handlesWhileClosePending).toBe(1)
      expect(r.ticketWhileClosePending).toBe('ticket_invalid')
      expect(r.effectWhileClosePending).toBe(false)
    }
    if (mode === 'entered-effect') expect(r.enteredPermit).toBe('effect_invalid')
    if (mode === 'admission-in-flight') expect(r.inFlightAdmission).toBe('privacy_blocked')
    if (mode === 'commit-during-read-failure')
      expect(r.commit).toMatchObject({ state: 'unconfirmed', durable: false })
    if (mode === 'open-after') {
      expect(r.close).toBe('WALLET_RESOURCE_CLOSE_UNPROVEN')
      expect(r.openHandles).toBe(1)
      expect(r.contender).toBe('WALLET_RUNTIME_BUSY')
    } else {
      expect(r.close).toBe('allowed')
      expect(r.openHandles).toBe(0)
    }
  }, 20000)
  it('retains old and new admission for a fault-free inspection', async () => {
    const r = await scenario('control')
    expect(r.injected).toBe(0)
    expect(r.oldTicket).toBe('allowed')
    expect(r.oldEffectRan).toBe(true)
    expect(r.freshEffectRan).toBe(true)
    expect(r.after.barrier).toBe('open')
    expect(r.after.effective.capture).toBe('allowed')
    expect(r.close).toBe('allowed')
    expect(r.openHandles).toBe(0)
    expect(r.rawConfig).toBe(original)
  }, 20000)
})
