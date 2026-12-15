import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

interface Reply {
  metadata?: {
    requests: number
    requestsClosed: boolean
    responses: number
    responsesClosed: boolean
    clientResponses: number
    clientResponsesClosed: boolean
  }
  mode: string
  scenarioError: { message: string; stack?: string } | null
  closeError: { message: string; code?: string } | null
  handles: number
  openHandles: number
  ownerPhase: string
  otherOwnerPhase?: string
  databaseClosed: boolean
  privateTrips: number
  modelsInitiallyAbsent: boolean
  modelsFinallyAbsent: boolean
  serversClosed: boolean
  socketsClosed: boolean
  clientsClosed: boolean
  responsesClosed: boolean
}
async function scenario(mode: string): Promise<Reply> {
  const root = await mkdtemp(join(tmpdir(), 'recall-adapter-'))
  const dirs = Object.fromEntries(
    await Promise.all(
      ['home', 'tmp', 'config', 'data', 'state', 'cache', 'runtime'].map(async (key) => {
        const path = join(root, key)
        await mkdir(path)
        return [key, path]
      }),
    ),
  )
  const fixturePath =
    process.env.DHAKIRA_ADAPTER_FIXTURE ||
    fileURLToPath(new URL('./fixtures/recall-adapters-child.mjs', import.meta.url))
  const fixtureHash = createHash('sha256').update(readFileSync(fixturePath)).digest('hex')
  const launchedAt = new Date().toISOString()
  const child = spawn(
    process.execPath,
    [
      '--unhandled-rejections=strict',
      '--require',
      fileURLToPath(new URL('./helpers/offline-network.cjs', import.meta.url)),
      '--import',
      'tsx',
      fixturePath,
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
        TSX_DISABLE_CACHE: '1',
        npm_config_cache: join(dirs.cache, 'npm'),
        HF_HOME: join(dirs.cache, 'hf'),
        HF_HUB_OFFLINE: '1',
        TRANSFORMERS_OFFLINE: '1',
        DHAKIRA_E2E_MODELS: '0',
        DHAKIRA_TEST_MODELS: '0',
        QMD_TEST_MODELS: '0',
        DHAKIRA_MODELS_RESIDENT: '0',
        DHAKIRA_TEST_NETWORK_DENIAL_LOG: process.env.DHAKIRA_TEST_NETWORK_DENIAL_LOG,
      },
    },
  )
  let stderr = '',
    closed = false,
    result: Reply | undefined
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
  try {
    result = await new Promise<Reply>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Owned recall fixture timeout: ${stderr}`)), 30000)
      child.once('message', (message) => resolve(message as Reply))
      child.once('error', reject)
      child.once('exit', () => reject(new Error(`Early fixture exit: ${stderr}`)))
    })
    clearTimeout(timer)
    child.send('exit')
    const exit = await exited
    expect(result.scenarioError, JSON.stringify(result.scenarioError)).toBeNull()
    expect(result.closeError).toBeNull()
    expect(exit).toEqual({ code: 0, signal: null })
    return result
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    const exit = await exited
    let pidAbsent = false
    try {
      if (child.pid !== undefined) process.kill(child.pid, 0)
    } catch (error) {
      pidAbsent = (error as NodeJS.ErrnoException).code === 'ESRCH'
    }
    const cleanup =
      closed &&
      pidAbsent &&
      result?.ownerPhase === 'closed' &&
      result.openHandles === 0 &&
      !result.scenarioError &&
      !result.closeError &&
      result.databaseClosed &&
      result.serversClosed &&
      result.socketsClosed &&
      result.clientsClosed &&
      result.responsesClosed
    if (cleanup) await rm(root, { recursive: true, force: true })
    if (process.env.DHAKIRA_RECALL_ADAPTER_RESULTS)
      await appendFile(
        process.env.DHAKIRA_RECALL_ADAPTER_RESULTS,
        `${JSON.stringify({
          ...result,
          cut: process.env.DHAKIRA_RECALL_ADAPTER_RUN ?? null,
          mode,
          fixturePath,
          fixtureHash,
          launchedAt,
          root,
          pid: child.pid,
          exit,
          closed,
          pidAbsent,
          cleanup,
          stderr,
        })}\n`,
      )
    expect(pidAbsent).toBe(true)
  }
}
it.each([
  'openai',
  'anthropic-string',
  'anthropic-array',
  'proxy-null',
  'proxy-invalid',
  'proxy-preparation-error',
  'proxy-pause',
  'proxy-source-change',
  'proxy-deadline',
  'proxy-drain',
  'proxy-response-error',
  'proxy-pending',
  'api-healthy',
  'api-paused',
  'api-session-historical',
  'api-session-positive',
  'api-source-change',
  'api-drain',
  'api-final-cut',
  'api-response-error',
  'hook-healthy',
  'hook-denied',
  'proxy-fallback',
  'api-fallback',
  'proxy-final-drain',
  'proxy-final-deadline',
  'api-final-deadline',
  'api-disconnect',
  'api-invalid-metadata',
  'api-config-fault',
])('native production recall adapter: %s', async (mode) => {
  const result = await scenario(mode)
  expect(result.ownerPhase).toBe('closed')
  expect(result.openHandles).toBe(0)
  expect(result.databaseClosed).toBe(true)
  expect(result.privateTrips).toBe(0)
  expect(result.modelsInitiallyAbsent).toBe(true)
  expect(result.modelsFinallyAbsent).toBe(true)
  expect(result.serversClosed).toBe(true)
  expect(result.socketsClosed).toBe(true)
  expect(result.clientsClosed).toBe(true)
  expect(result.responsesClosed).toBe(true)
}, 40000)

it.each([
  'metadata-tool-codex',
  'metadata-tool-uppercase',
  'metadata-tool-dot',
  'metadata-tool-65',
  'metadata-tool-128',
  'metadata-tool-padding',
  'metadata-project-git',
  'metadata-project-c1',
  'metadata-project-line',
])('native HTTP metadata contract: %s', async (mode) => {
  const result = await scenario(mode)
  expect(result.ownerPhase).toBe('closed')
  expect(result.openHandles).toBe(0)
  expect(result.databaseClosed).toBe(true)
  expect(result.privateTrips).toBe(0)
  expect(result.modelsInitiallyAbsent).toBe(true)
  expect(result.modelsFinallyAbsent).toBe(true)
  expect(result.serversClosed).toBe(true)
  expect(result.socketsClosed).toBe(true)
  expect(result.clientsClosed).toBe(true)
  expect(result.responsesClosed).toBe(true)
  expect(result.metadata?.requests).toBeGreaterThanOrEqual(3)
  expect(result.metadata?.requestsClosed).toBe(true)
  expect(result.metadata?.responses).toBe(result.metadata?.requests)
  expect(result.metadata?.responsesClosed).toBe(true)
  expect(result.metadata?.clientResponses).toBe(result.metadata?.requests)
  expect(result.metadata?.clientResponsesClosed).toBe(true)
}, 40000)
