import { spawn } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const childFile = fileURLToPath(
  new URL('./fixtures/changed-body-index-privacy-child.mjs', import.meta.url),
)
const offline = join(repo, 'test/helpers/offline-network.cjs')
const loader = join(repo, 'node_modules/tsx/dist/loader.mjs')
type NativeReply = {
  checks: Array<{ name: string; pass: boolean; message?: string }>
  error: { message: string } | null
  cleanupError: { message: string } | null
  resources: {
    owners: number
    ownerClosed: boolean
    publicDBs: number
    dbClosed: boolean
    FDs: number
    directories: number
    openDirs: number
    openFDs: number
    servers: number
    serversClosed: boolean
    sockets: number
    socketsClosed: boolean
    clients: number
    clientsClosed: boolean
    responses: number
    responsesClosed: boolean
    incoming: number
    incomingClosed: boolean
    serverResponses: number
    serverResponsesClosed: boolean
    nativeCloseCountsMatch: boolean
    modelsAbsent: boolean
    privateTrips: number
    outsideGitTrips: number
  }
  observations: unknown[]
  events: unknown[]
}

it.each([
  'store-update',
  'direct-export',
  'retirement',
  'eligibility',
  'privacy',
] as const)('actual owner/public QMD changed-body indexing: %s', async (mode) => {
  const scratch = process.env.DHAKIRA_CHANGED_BODY_SCRATCH ?? tmpdir()
  await mkdir(scratch, { recursive: true })
  const root = await mkdtemp(join(scratch, 'changed-body-' + mode + '-'))
  const isolated: Record<string, string> = {
    HOME: 'home',
    TMPDIR: 'tmp',
    TMP: 'tmp',
    TEMP: 'tmp',
    XDG_CONFIG_HOME: 'config',
    XDG_DATA_HOME: 'data',
    XDG_STATE_HOME: 'state',
    XDG_CACHE_HOME: 'cache',
    XDG_RUNTIME_DIR: 'runtime',
    TSX_CACHE_DIR: 'cache/tsx',
    npm_config_cache: 'cache/npm',
    HF_HOME: 'cache/hf',
  }
  for (const [key, dir] of Object.entries(isolated)) {
    isolated[key] = join(root, dir)
    await mkdir(isolated[key], { recursive: true })
  }
  await mkdir(join(root, '.git'))
  const networkLog = join(root, 'network-denials.jsonl')
  const argv = [
    '--unhandled-rejections=strict',
    '--require',
    offline,
    '--import',
    loader,
    childFile,
    mode,
    join(root, 'wallet'),
  ]
  const child = spawn(process.execPath, argv, {
    cwd: repo,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      PATH: dirname(process.execPath) + ':/usr/bin:/bin',
      ...isolated,
      TSX_DISABLE_CACHE: '1',
      HF_HUB_OFFLINE: '1',
      TRANSFORMERS_OFFLINE: '1',
      DHAKIRA_E2E_MODELS: '0',
      DHAKIRA_TEST_MODELS: '0',
      QMD_TEST_MODELS: '0',
      DHAKIRA_MODELS_RESIDENT: '0',
      DHAKIRA_TEST_NETWORK_DENIAL_LOG: networkLog,
    },
  })
  let stdout = '',
    stderr = '',
    reply: NativeReply | undefined
  child.stdout?.on('data', (x) => {
    stdout += String(x)
  })
  child.stderr?.on('data', (x) => {
    stderr += String(x)
  })
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ code, signal }))
    },
  )
  void exit.catch(() => {})
  let timeout: ReturnType<typeof setTimeout> | undefined
  let messageError: string | null = null
  try {
    reply = await new Promise<NativeReply>((resolve, reject) => {
      timeout = setTimeout(
        () => reject(new Error('native child observer deadline; root retained')),
        90_000,
      )
      child.once('message', (value) => resolve(value as NativeReply))
      child.once('error', reject)
      child.once('exit', () => reject(new Error('child exited without close proof: ' + stderr)))
    })
    child.send('exit')
  } catch (error) {
    messageError = String(error)
    if (child.connected) child.disconnect()
  } finally {
    clearTimeout(timeout)
  }
  const status = await exit
  let pidAbsent = false
  if (child.pid !== undefined) {
    try {
      process.kill(child.pid, 0)
    } catch (error) {
      pidAbsent = (error as NodeJS.ErrnoException).code === 'ESRCH'
    }
  }
  const networkBytes = await stat(networkLog).then(
    (x) => x.size,
    () => 0,
  )
  const resources = reply?.resources
  const safe = Boolean(
    resources?.owners === 1 &&
      resources.ownerClosed &&
      resources.publicDBs === 1 &&
      resources.dbClosed &&
      resources.FDs > 0 &&
      resources.openFDs === 0 &&
      resources.openDirs === 0 &&
      resources.serversClosed &&
      resources.socketsClosed &&
      resources.clientsClosed &&
      resources.responsesClosed &&
      resources.incomingClosed &&
      resources.serverResponsesClosed &&
      resources.nativeCloseCountsMatch &&
      resources.modelsAbsent &&
      resources.privateTrips === 0 &&
      resources.outsideGitTrips === 0,
  )
  const pass =
    status.code === 0 &&
    status.signal === null &&
    pidAbsent &&
    safe &&
    networkBytes === 0 &&
    !messageError &&
    !reply?.error &&
    !reply?.cleanupError &&
    reply?.checks.every((x) => x.pass) === true
  const evidence = {
    mode,
    root,
    argv,
    pid: child.pid,
    status,
    pidAbsent,
    messageError,
    stdout,
    stderr,
    networkBytes,
    reply,
    safe,
    pass,
    cleanup: false,
  }
  // Every red is retained. A root is removed only after real child exit and resource proof.
  if (pass) {
    await rm(root, { recursive: true })
    evidence.cleanup = true
  }
  if (process.env.DHAKIRA_CHANGED_BODY_RESULTS)
    await appendFile(process.env.DHAKIRA_CHANGED_BODY_RESULTS, JSON.stringify(evidence) + '\n')
  expect(messageError).toBeNull()
  expect(status).toEqual({ code: 0, signal: null })
  expect(pidAbsent).toBe(true)
  expect(networkBytes).toBe(0)
  expect(reply?.error).toBeNull()
  expect(reply?.cleanupError).toBeNull()
  expect(safe).toBe(true)
  expect(
    reply?.checks.filter((x) => !x.pass),
    JSON.stringify(reply?.checks),
  ).toEqual([])
  expect(pass).toBe(true)
}, 120_000)
