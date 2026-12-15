import { spawn } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const fixture = fileURLToPath(
  new URL('./project-document-privacy-preflight.fixture.mjs', import.meta.url),
)
type Reply = {
  mode: string
  checks: Array<{ name: string; pass: boolean; error?: string }>
  scenarioError: string | null
  cleanupError: string | null
  resources: {
    ownerPhase: string
    handles: number
    openFDs: number
    closeEvents: number
    openDirs: number
    privateTrips: number
  }
}

it.each([
  'shared-owner',
  'healthy',
  'missing-parent',
  'existing-file',
  'symlink',
  'non-directory',
  'namespace-cut',
  'write',
  'sync',
  'rename',
  'close',
  'guard-write',
  'parent-sync',
  'parent-close',
  'preflight-healthy',
  'preflight-pause',
  'preflight-drain',
  'preflight-failure',
  'paused-entry',
  'enrolled',
  'already-blocked',
  'entered-drain',
])('native project document privacy preflight: %s', async (mode) => {
  const root = await mkdtemp(
    join(process.env.DHAKIRA_DOCUMENT_SCRATCH ?? tmpdir(), 'document-' + mode + '-'),
  )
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
    XDG_CONFIG_DIRS: 'config-dirs',
    XDG_DATA_DIRS: 'data-dirs',
    TSX_CACHE_DIR: 'cache/tsx',
    npm_config_cache: 'cache/npm',
    HF_HOME: 'cache/hf',
    HF_HUB_CACHE: 'cache/hf/hub',
    TRANSFORMERS_CACHE: 'cache/transformers',
  }
  for (const [key, value] of Object.entries(isolated)) {
    isolated[key] = join(root, value)
    await mkdir(isolated[key], { recursive: true })
  }
  const networkLog = join(root, 'network-denials.jsonl')
  const args = [
    '--unhandled-rejections=strict',
    '--require',
    join(repo, 'test/helpers/offline-network.cjs'),
    '--import',
    join(repo, 'node_modules/tsx/dist/loader.mjs'),
    fixture,
    mode,
    join(root, 'wallet'),
  ]
  const child = spawn(process.execPath, args, {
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
      npm_config_offline: 'true',
      DHAKIRA_TEST_NETWORK_DENIAL_LOG: networkLog,
    },
  })
  let stdout = '',
    stderr = '',
    reply: Reply | undefined,
    spawnError: string | null = null
  let deadline = false
  child.stdout?.on('data', (value) => {
    stdout += String(value)
  })
  child.stderr?.on('data', (value) => {
    stderr += String(value)
  })
  child.once('message', (value) => {
    reply = value as Reply
  })
  child.once('error', (error) => {
    spawnError = String(error)
  })
  const timer = setTimeout(() => {
    deadline = true
    child.kill('SIGTERM')
  }, 45_000)
  const status = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.once('close', (code, signal) => resolve({ code, signal }))
    },
  )
  clearTimeout(timer)
  const networkBytes = await stat(networkLog).then(
    (value) => value.size,
    () => 0,
  )
  const r = reply?.resources
  const safe =
    r?.ownerPhase === 'closed' &&
    r.handles > 0 &&
    r.openFDs === 0 &&
    r.closeEvents === r.handles &&
    r.openDirs === 0 &&
    r.privateTrips === 0
  const pass =
    status.code === 0 &&
    status.signal === null &&
    !deadline &&
    !spawnError &&
    safe &&
    networkBytes === 0 &&
    reply?.scenarioError === null &&
    reply.cleanupError === null &&
    reply.checks.length > 0 &&
    reply.checks.every((x) => x.pass)
  const evidence = {
    mode,
    root,
    args,
    status,
    deadline,
    spawnError,
    stdout,
    stderr,
    networkBytes,
    reply,
    safe,
    pass,
    cleanup: false,
  }
  if (pass) {
    await rm(root, { recursive: true })
    evidence.cleanup = true
  }
  if (process.env.DHAKIRA_DOCUMENT_RESULTS)
    await appendFile(
      process.env.DHAKIRA_DOCUMENT_RESULTS,
      JSON.stringify(evidence) + String.fromCharCode(10),
    )
  expect(spawnError).toBeNull()
  expect(deadline).toBe(false)
  expect(reply?.scenarioError, stderr).toBeNull()
  expect(reply?.cleanupError).toBeNull()
  expect(
    reply?.checks.filter((x) => !x.pass),
    JSON.stringify(reply),
  ).toEqual([])
  expect(safe).toBe(true)
  expect(networkBytes).toBe(0)
  expect(status).toEqual({ code: 0, signal: null })
  expect(pass).toBe(true)
}, 60_000)
