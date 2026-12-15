import { spawn } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

interface Reply {
  mode: string
  scenarioError: { message: string; stack?: string } | null
  closeError: { code: string; message: string } | null
  handles: number
  openHandles: { path: string; fd: number }[]
  ownerPhase: string
  databaseClosed: boolean | null
  observations: Record<string, unknown>
}
async function scenario(mode: string): Promise<Reply> {
  const root = await mkdtemp(join(tmpdir(), 'opaque-loading-'))
  const dirs = Object.fromEntries(
    await Promise.all(
      ['home', 'tmp', 'config', 'data', 'state', 'cache', 'runtime'].map(async (key) => {
        const path = join(root, key)
        await mkdir(path)
        return [key, path]
      }),
    ),
  )
  const child = spawn(
    process.execPath,
    [
      '--unhandled-rejections=strict',
      '--require',
      fileURLToPath(new URL('../helpers/offline-network.cjs', import.meta.url)),
      '--import',
      'tsx',
      fileURLToPath(new URL('./fixtures/opaque-loading-child.mjs', import.meta.url)),
      mode,
      join(root, 'wallet'),
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: {
        PATH: process.env.PATH,
        HOME: dirs.home,
        TMPDIR: dirs.tmp,
        TMP: dirs.tmp,
        TEMP: dirs.tmp,
        XDG_CONFIG_HOME: dirs.config,
        XDG_DATA_HOME: dirs.data,
        XDG_STATE_HOME: dirs.state,
        XDG_CACHE_HOME: dirs.cache,
        XDG_RUNTIME_DIR: dirs.runtime,
        TSX_CACHE_DIR: join(dirs.cache, 'tsx'),
        DHAKIRA_E2E_MODELS: '0',
        DHAKIRA_TEST_MODELS: '0',
        QMD_TEST_MODELS: '0',
        DHAKIRA_MODELS_RESIDENT: '0',
        HF_HUB_OFFLINE: '1',
        DHAKIRA_TEST_NETWORK_DENIAL_LOG: process.env.DHAKIRA_TEST_NETWORK_DENIAL_LOG,
      },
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
  let result: Reply | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    result = await new Promise<Reply>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Owned fixture deadline: ' + stderr)), 25000)
      child.once('message', (message) => resolve(message as Reply))
      child.once('error', reject)
      child.once('exit', () => reject(new Error('Early fixture exit: ' + stderr)))
    })
    clearTimeout(timer)
    child.send('exit')
    expect(await exited).toEqual({ code: 0, signal: null })
    return result
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    const exit = await exited
    let pidAbsent = false
    try {
      process.kill(child.pid!, 0)
    } catch (error) {
      pidAbsent = (error as NodeJS.ErrnoException).code === 'ESRCH'
    }
    const cleanup = closed && pidAbsent && result?.databaseClosed === true
    expect(pidAbsent).toBe(true)
    if (cleanup) await rm(root, { recursive: true, force: true })
    if (process.env.DHAKIRA_OPAQUE_LOADING_RESULTS)
      await appendFile(
        process.env.DHAKIRA_OPAQUE_LOADING_RESULTS,
        JSON.stringify({ ...result, root, pid: child.pid, exit, closed, pidAbsent, cleanup }) +
          '\n',
      )
  }
}

it.each([
  'split-vendor-reject',
  'split-vendor-control',
  'split-direct-reject',
  'split-direct-control',
  'split-public-reject',
  'split-public-control',
  'representative-guards',
  'empty-lexical',
  'entered-drain',
  'entered-retained',
])('%s', async (mode) => {
  const result = await scenario(mode)
  expect(result.scenarioError, JSON.stringify(result)).toBeNull()
  expect(result.handles).toBeGreaterThan(0)
  expect(result.databaseClosed).toBe(true)
  if (mode === 'entered-retained') {
    expect(result.ownerPhase).toBe('draining')
    expect(result.closeError?.code).toBe('WALLET_RESOURCE_CLOSE_UNPROVEN')
    expect(result.openHandles).toHaveLength(1)
    expect(result.openHandles[0]?.fd).toBe(result.observations.retainedFD)
    expect(result.observations.disposalResolved).toBe(true)
  } else {
    expect(result.ownerPhase).toBe('closed')
    expect(result.closeError).toBeNull()
    expect(result.openHandles).toHaveLength(0)
  }
}, 30000)
