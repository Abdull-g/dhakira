import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  config: vi.fn(),
  inspect: vi.fn(),
  spawn: vi.fn(),
  main: vi.fn(),
}))
vi.mock('../../src/config/loader.js', () => ({ loadConfig: mocks.config }))
vi.mock('../../src/index.js', () => ({ main: mocks.main }))
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }))
vi.mock('../../src/store/wallet-runtime.js', async (actual) => ({
  ...(await actual<typeof import('../../src/store/wallet-runtime.ts')>()),
  inspectWalletRuntime: mocks.inspect,
}))
const { commandStart, commandStop, commandStatus, commandReset } = await import('../../src/cli.ts')
const owner = {
  version: 1,
  token: 'a'.repeat(48),
  hostname: 'synthetic',
  pid: 812345,
  createdAt: '2026-10-07T00:00:00.000Z',
  runtimeMode: 'daemon',
}
const live = { status: 'live', owner }
const originalExitCode = process.exitCode
let walletDir: string
let kill: ReturnType<typeof vi.spyOn>

beforeEach(async () => {
  vi.clearAllMocks()
  process.exitCode = 0
  walletDir = await mkdtemp(join(tmpdir(), 'dhakira-cli-lifecycle-'))
  mocks.config.mockResolvedValue({ ok: true, value: { walletDir } })
  mocks.inspect.mockResolvedValue({ status: 'unlocked' })
  mocks.main.mockResolvedValue(undefined)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  // No real signal is ever sent by this suite, including liveness probes.
  kill = vi.spyOn(process, 'kill').mockReturnValue(true)
})
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  process.exitCode = originalExitCode
  await rm(walletDir, { recursive: true, force: true })
})

describe('CLI runtime lifecycle routing', () => {
  it('does not silently select the default wallet after configuration failure', async () => {
    mocks.config.mockResolvedValue({ ok: false, error: new Error('synthetic-config-invalid') })
    await expect(commandStart([])).rejects.toThrow('synthetic-config-invalid')
    await expect(commandStop()).rejects.toThrow('synthetic-config-invalid')
    await expect(commandReset()).rejects.toThrow('synthetic-config-invalid')
    expect(mocks.inspect).not.toHaveBeenCalled()
    expect(mocks.main).not.toHaveBeenCalled()
    expect(kill).not.toHaveBeenCalled()
  })

  it('starts a foreground child despite an advisory PID pointing to itself', async () => {
    await writeFile(join(walletDir, '.pid'), String(process.pid))
    await commandStart([])
    expect(mocks.main).toHaveBeenCalledTimes(1)
    expect(kill).not.toHaveBeenCalled()
  })

  it('background start reuses its installed launcher without writing a misleading PID or readiness receipt', async () => {
    const child = Object.assign(new EventEmitter(), { pid: 823456, unref: vi.fn() })
    mocks.spawn.mockImplementation(() => {
      queueMicrotask(() => child.emit('spawn'))
      return child
    })
    await commandStart(['-d'])
    expect(mocks.spawn).toHaveBeenCalledWith(
      process.execPath,
      [...process.execArgv, process.argv[1], 'start'],
      { detached: true, stdio: 'ignore' },
    )
    expect(child.unref).toHaveBeenCalledTimes(1)
    await expect(readFile(join(walletDir, '.pid'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Readiness is unconfirmed'))
    expect(mocks.main).not.toHaveBeenCalled()
  })

  it('reports spawn failure instead of claiming background readiness', async () => {
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() })
    mocks.spawn.mockImplementation(() => {
      queueMicrotask(() => child.emit('error', new Error('spawn-failed')))
      return child
    })
    await expect(commandStart(['-d'])).rejects.toThrow('spawn-failed')
    expect(console.log).not.toHaveBeenCalledWith(
      expect.stringContaining('Background start requested'),
    )
  })

  it.each([{ args: [] }, { args: ['-d'] }])('refuses a live owner before launching $args', async ({
    args,
  }) => {
    mocks.inspect.mockResolvedValue(live)
    await expect(commandStart(args)).rejects.toMatchObject({ code: 'WALLET_RUNTIME_BUSY' })
    expect(mocks.main).not.toHaveBeenCalled()
    expect(mocks.spawn).not.toHaveBeenCalled()
  })

  it('does not signal or remove an advisory PID without a runtime owner', async () => {
    await writeFile(join(walletDir, '.pid'), String(owner.pid))
    await commandStop()
    expect(kill).not.toHaveBeenCalled()
    expect(await readFile(join(walletDir, '.pid'), 'utf8')).toBe(String(owner.pid))
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('No runtime owner'))
  })

  it('does not signal a standalone runtime without a matching daemon hint', async () => {
    mocks.inspect.mockResolvedValue(live)
    await expect(commandStop()).rejects.toMatchObject({ code: 'WALLET_RUNTIME_BUSY' })
    expect(kill).not.toHaveBeenCalled()
  })

  it('does not signal an owner that changed before the stop request', async () => {
    await writeFile(join(walletDir, '.pid'), String(owner.pid))
    mocks.inspect
      .mockResolvedValueOnce(live)
      .mockResolvedValueOnce({ status: 'live', owner: { ...owner, token: 'b'.repeat(48) } })
    await expect(commandStop()).rejects.toMatchObject({ code: 'WALLET_RUNTIME_BUSY' })
    expect(kill).not.toHaveBeenCalled()
  })

  it('does not signal from matching daemon metadata because a recycled PID is not a live-instance proof', async () => {
    await writeFile(join(walletDir, '.pid'), String(owner.pid))
    mocks.inspect.mockResolvedValue(live)
    await expect(commandStop()).rejects.toMatchObject({
      code: 'WALLET_RUNTIME_BUSY',
      reason: expect.stringContaining('verified-shutdown-transport-required'),
    })
    expect(kill).not.toHaveBeenCalled()
    expect(mocks.inspect).toHaveBeenCalledOnce()
    expect(await readFile(join(walletDir, '.pid'), 'utf8')).toBe(String(owner.pid))
  })

  it('does not signal a standalone owner even when an old PID breadcrumb matches', async () => {
    await writeFile(join(walletDir, '.pid'), String(owner.pid))
    mocks.inspect.mockResolvedValue({
      status: 'live',
      owner: { ...owner, runtimeMode: 'standalone' },
    })
    await expect(commandStop()).rejects.toMatchObject({ code: 'WALLET_RUNTIME_BUSY' })
    expect(kill).not.toHaveBeenCalled()
  })

  it('never reports a shutdown request or drain completion when no verified transport exists', async () => {
    await writeFile(join(walletDir, '.pid'), String(owner.pid))
    mocks.inspect.mockResolvedValue(live)
    await expect(commandStop()).rejects.toMatchObject({ code: 'WALLET_RUNTIME_BUSY' })
    expect(kill).not.toHaveBeenCalled()
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('Shutdown requested'))
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('Runtime owner released'))
  })

  it('reports recovery without signalling when a prior owner is already dead', async () => {
    mocks.inspect.mockResolvedValue({ status: 'dead', owner })
    await expect(commandStop()).rejects.toMatchObject({ code: 'WALLET_RUNTIME_RECOVERY_REQUIRED' })
    expect(kill).not.toHaveBeenCalled()
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('Runtime owner released'))
  })

  it.each([
    'dead',
    'unknown',
    'recovery',
  ])('does not stop or reset an uncertain owner (%s)', async (status) => {
    mocks.inspect.mockResolvedValue({ status, owner })
    await expect(commandStop()).rejects.toMatchObject({ code: 'WALLET_RUNTIME_RECOVERY_REQUIRED' })
    await expect(commandReset()).rejects.toMatchObject({ code: 'WALLET_RUNTIME_RECOVERY_REQUIRED' })
    expect(kill).not.toHaveBeenCalled()
  })

  it('reset refuses a live owner and never signals or deletes managed data or its anchor', async () => {
    await writeFile(join(walletDir, 'source.md'), 'synthetic source')
    await writeFile(join(walletDir, '.wallet-runtime.lock'), 'synthetic anchor')
    mocks.inspect.mockResolvedValue(live)
    await expect(commandReset()).rejects.toMatchObject({ code: 'WALLET_RUNTIME_BUSY' })
    expect(kill).not.toHaveBeenCalled()
    expect(await readFile(join(walletDir, 'source.md'), 'utf8')).toBe('synthetic source')
    expect(await readFile(join(walletDir, '.wallet-runtime.lock'), 'utf8')).toBe('synthetic anchor')
  })

  it('reset is explicitly unavailable offline rather than claiming unsafe erasure', async () => {
    await writeFile(join(walletDir, 'source.md'), 'synthetic source')
    await commandReset()
    expect(process.exitCode).toBe(1)
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Reset unavailable'))
    expect(await readFile(join(walletDir, 'source.md'), 'utf8')).toBe('synthetic source')
    expect(kill).not.toHaveBeenCalled()
  })

  it('status distinguishes live ownership from readiness and drain state', async () => {
    mocks.inspect.mockResolvedValue(live)
    await commandStatus()
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining('readiness/drain state unverified'),
    )
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('localhost:4100'))
    expect(kill).not.toHaveBeenCalled()
  })

  it('status ignores stale advisory PID and reports an unreleased dead owner', async () => {
    await writeFile(join(walletDir, '.pid'), String(owner.pid))
    mocks.inspect.mockResolvedValue({ status: 'dead', owner })
    await commandStatus()
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining('WALLET_RUNTIME_RECOVERY_REQUIRED (dead)'),
    )
    expect(kill).not.toHaveBeenCalled()
  })
})
