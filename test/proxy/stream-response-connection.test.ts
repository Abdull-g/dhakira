import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

interface Reply {
  mode: string
  error: { message: string; stack?: string } | null
  cleanupError: { message: string } | null
  resources: {
    closed: boolean
    owners: number
    ownerPhase: string | null
    publicDBs: number
    publicDBsClosed: boolean
    fileHandles: number
    openHandles: number
    privateTrips: number
    modelsAbsent: boolean
    servers: number
    sockets: number
    requests: number
    incoming: number
    responses: number
    serverResponses: number
    agentSockets: number
    timers: number
  }
}

async function scenario(mode: string) {
  const root = await mkdtemp(join(tmpdir(), 'response-connection-'))
  const dirs: Record<string, string> = {}
  for (const key of ['home', 'tmp', 'config', 'data', 'state', 'cache', 'runtime', 'models']) {
    dirs[key] = join(root, key)
    await mkdir(dirs[key])
  }
  const fixture = fileURLToPath(
    new URL('./fixtures/stream-response-connection-child.mjs', import.meta.url),
  )
  const fixtureHash = createHash('sha256').update(readFileSync(fixture)).digest('hex')
  const streamHash = createHash('sha256')
    .update(readFileSync(fileURLToPath(new URL('../../src/proxy/stream.ts', import.meta.url))))
    .digest('hex')
  const args = [
    '--unhandled-rejections=strict',
    '--require',
    fileURLToPath(new URL('../helpers/offline-network.cjs', import.meta.url)),
    ...(process.env.DHAKIRA_RESPONSE_LOADER
      ? ['--import', process.env.DHAKIRA_RESPONSE_LOADER]
      : []),
    '--import',
    'tsx',
    fixture,
    mode,
    join(root, 'wallet'),
  ]
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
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
      TSX_DISABLE_CACHE: '1',
      TSX_CACHE_DIR: join(dirs.cache, 'tsx'),
      npm_config_cache: join(dirs.cache, 'npm'),
      HF_HOME: dirs.models,
      HF_HUB_OFFLINE: '1',
      TRANSFORMERS_OFFLINE: '1',
      DHAKIRA_E2E_MODELS: '0',
      DHAKIRA_TEST_MODELS: '0',
      QMD_TEST_MODELS: '0',
      DHAKIRA_MODELS_RESIDENT: '0',
      DHAKIRA_RESPONSE_DEPS: process.env.DHAKIRA_RESPONSE_DEPS,
      DHAKIRA_TEST_NETWORK_DENIAL_LOG: process.env.DHAKIRA_TEST_NETWORK_DENIAL_LOG,
    },
  })
  let result: Reply | undefined
  let stdout = '',
    stderr = '',
    timedOut = false
  child.stdout?.on('data', (data) => {
    stdout += String(data)
  })
  child.stderr?.on('data', (data) => {
    stderr += String(data)
  })
  child.on('message', (message) => {
    result = message as Reply
  })
  const timer = setTimeout(() => {
    timedOut = true
    child.kill('SIGKILL')
  }, 30000)
  const exit = await new Promise<{ code: number | null; signal: string | null }>(
    (resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ code, signal }))
    },
  ).finally(() => clearTimeout(timer))
  let pidAbsent = false
  try {
    if (child.pid !== undefined) process.kill(child.pid, 0)
  } catch (error) {
    pidAbsent = (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
  const cleanup =
    pidAbsent &&
    !timedOut &&
    exit.code === 0 &&
    result?.error === null &&
    result.cleanupError === null &&
    result.resources.closed
  // Only actual child close/PID absence plus explicit resource closure permits cleanup.
  // Preserve all counterexample roots, even if their resources closed successfully.
  if (cleanup) await rm(root, { recursive: true, force: true })
  if (process.env.DHAKIRA_RESPONSE_RESULTS)
    await appendFile(
      process.env.DHAKIRA_RESPONSE_RESULTS,
      JSON.stringify({
        mode,
        node: process.version,
        args,
        fixtureHash,
        streamHash,
        root,
        pid: child.pid,
        exit,
        pidAbsent,
        timedOut,
        cleanup,
        stdout,
        stderr,
        result,
      }) + '\n',
    )
  expect(timedOut).toBe(false)
  expect(pidAbsent).toBe(true)
  expect(result?.error, JSON.stringify(result)).toBeNull()
  expect(result?.cleanupError, stderr).toBeNull()
  expect(exit).toEqual({ code: 0, signal: null })
  expect(result?.resources.closed).toBe(true)
  expect(result?.resources.openHandles).toBe(0)
  expect(result?.resources.privateTrips).toBe(0)
  expect(result?.resources.modelsAbsent).toBe(true)
  expect(result?.resources.agentSockets).toBe(0)
  expect(result?.resources.timers).toBe(0)
}

it.each([
  'close-default-agent',
  'persistent-reuse',
  'upstream-close',
  'absent-connection',
  'nominated-headers',
  'nominated-length',
  'incremental-sse',
  'gzip-capture',
  'binary-body',
  'owner-source-change',
])('native response connection contract: %s', scenario, 40000)
