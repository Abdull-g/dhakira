import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { stopDaemon } from '../../src/control/client.ts'
import { CONTROL_FILE } from '../../src/control/protocol.ts'
import { inspectWalletRuntime } from '../../src/store/wallet-runtime.ts'

async function launch(wallet: string): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(new URL('./fixtures/owner-child.ts', import.meta.url)),
      wallet,
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, DHAKIRA_E2E_MODELS: '0' },
    },
  )
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('synthetic child startup timeout')), 10_000)
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error('synthetic child exited early: ' + code))
    })
    child.once('message', () => {
      clearTimeout(timer)
      resolve()
    })
  })
  return child
}
async function cleanup(child: ChildProcess | undefined): Promise<void> {
  // Only this fixture's own synthetic child is eligible for failed-test cleanup.
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit')
    child.kill('SIGTERM')
    await exited
  }
}
it('has the owning process execute shutdown, close its resource and exit without any external signal', async () => {
  const wallet = await mkdtemp(join(tmpdir(), 'owner-exec-'))
  let child: ChildProcess | undefined
  try {
    child = await launch(wallet)
    const exited = once(child, 'exit')
    const state = await inspectWalletRuntime(wallet)
    expect(state.owner?.pid).toBe(child.pid)
    if (!state.owner) throw new Error('expected synthetic owner')
    expect(await stopDaemon(wallet, state.owner)).toMatchObject({
      state: 'closed',
      requested: 'accepted',
    })
    expect(await readFile(join(wallet, 'closed-by-owner'), 'utf8')).toBe(String(child.pid))
    const [code, signal] = await exited
    expect(code).toBe(0)
    expect(signal).toBe(null)
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
  } finally {
    await cleanup(child)
    await rm(wallet, { recursive: true, force: true })
  }
}, 20_000)

it('a recycled PID and stale endpoint cannot stop the unrelated live generation or wallet', async () => {
  const other = await mkdtemp(join(tmpdir(), 'owner-other-'))
  const stale = await mkdtemp(join(tmpdir(), 'owner-reused-pid-'))
  let child: ChildProcess | undefined
  try {
    child = await launch(other)
    const owner = {
      version: 1 as const,
      token: randomBytes(24).toString('hex'),
      hostname: hostname(),
      pid: child.pid!,
      createdAt: new Date().toISOString(),
      runtimeMode: 'daemon' as const,
    }
    await writeFile(join(stale, '.wallet-runtime.lock'), JSON.stringify(owner), { mode: 0o600 })
    await writeFile(join(stale, '.pid'), String(child.pid))
    const copied = JSON.parse(await readFile(join(other, CONTROL_FILE), 'utf8'))
    // The fixture even forges matching local discovery metadata; actual endpoint
    // must still reject both the wrong wallet and the unknown generation MAC.
    const { createHash } = await import('node:crypto')
    const { realpath } = await import('node:fs/promises')
    copied.wallet = await realpath(stale)
    copied.generation = createHash('sha256').update(owner.token).digest('hex')
    await writeFile(join(stale, CONTROL_FILE), JSON.stringify(copied), { mode: 0o600 })
    expect((await inspectWalletRuntime(stale)).status).toBe('live')
    await expect(stopDaemon(stale, owner)).rejects.toMatchObject({
      code: 'DAEMON_CONTROL_UNCONFIRMED',
    })
    expect(child.exitCode).toBe(null)
    await expect(readFile(join(other, 'closed-by-owner'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(stale, '.pid'), 'utf8')).toBe(String(child.pid))
    const real = await inspectWalletRuntime(other)
    if (!real.owner) throw new Error('expected real synthetic owner')
    const exited = once(child, 'exit')
    expect((await stopDaemon(other, real.owner)).state).toBe('closed')
    expect(await exited).toEqual([0, null])
  } finally {
    await cleanup(child)
    await rm(other, { recursive: true, force: true })
    await rm(stale, { recursive: true, force: true })
  }
}, 20_000)

async function cli(
  home: string,
  action: 'status' | 'stop',
): Promise<{ code: number | null; output: string }> {
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(new URL('./fixtures/cli-child.ts', import.meta.url)),
      home,
      action,
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, HOME: home, DHAKIRA_E2E_MODELS: '0' },
    },
  )
  let output = ''
  child.stdout.on('data', (chunk) => {
    output += String(chunk)
  })
  child.stderr.on('data', (chunk) => {
    output += String(chunk)
  })
  const timer = setTimeout(() => {
    child.kill('SIGTERM')
  }, 10_000)
  try {
    const [code, signal] = await once(child, 'exit')
    expect(signal).toBe(null)
    return { code, output }
  } finally {
    clearTimeout(timer)
    await cleanup(child)
  }
}
it('routes real isolated CLI status/stop processes through local discovery and owner-executed shutdown', async () => {
  const home = await mkdtemp(join(tmpdir(), 'control-cli-home-'))
  const wallet = join(home, '.dhakira')
  let owner: ChildProcess | undefined
  try {
    owner = await launch(wallet)
    const state = await inspectWalletRuntime(wallet)
    if (!state.owner) throw new Error('expected synthetic owner')
    const status = await cli(home, 'status')
    expect(status.code).toBe(0)
    expect(status.output).toContain('verified owner accepting work')
    expect(status.output).not.toContain(state.owner.token)
    const exited = once(owner, 'exit')
    const stop = await cli(home, 'stop')
    expect(stop.code).toBe(0)
    expect(stop.output).toContain('Shutdown requested from the verified owner')
    expect(stop.output).toContain(
      'Runtime owner released for the verified generation after registered drain/resource closure',
    )
    expect(stop.output).not.toContain(state.owner.token)
    expect(await exited).toEqual([0, null])
    expect(await readFile(join(wallet, 'closed-by-owner'), 'utf8')).toBe(String(owner.pid))
    // A later CLI cannot substitute a stale sidecar or missing PID for proof.
    const absent = await cli(home, 'stop')
    expect(absent.code).toBe(1)
    expect(absent.output).toContain('Closure and process exit remain unconfirmed')
  } finally {
    await cleanup(owner)
    await rm(home, { recursive: true, force: true })
  }
}, 30_000)
