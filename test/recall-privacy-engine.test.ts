import { spawn } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

interface Reply {
  mode: string
  scenarioError: { message: string; stack?: string } | null
  closeError: { message: string; code?: string } | null
  handles: number
  openHandles: number
  ownerPhase: string
  otherOwnerPhase?: string
  databaseClosed: boolean
  privateTrips: number
  observed: { modelsInitiallyAbsent: boolean; modelsFinallyAbsent: boolean }
}
async function scenario(mode: string): Promise<Reply> {
  const root = await mkdtemp(join(tmpdir(), 'recall-engine-'))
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
      [
        'response-early-native',
        'response-early-handled-control',
        'response-after-handoff-control',
        'response-early-subclass',
      ].includes(mode)
        ? '--unhandled-rejections=throw' // These cases record unhandled events as strict test failures.
        : '--unhandled-rejections=strict',
      '--require',
      fileURLToPath(new URL('./helpers/offline-network.cjs', import.meta.url)),
      '--import',
      'tsx',
      fileURLToPath(new URL('./fixtures/recall-privacy-engine-child.mjs', import.meta.url)),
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
      result.databaseClosed
    if (cleanup) await rm(root, { recursive: true, force: true })
    if (process.env.DHAKIRA_RECALL_ENGINE_RESULTS)
      await appendFile(
        process.env.DHAKIRA_RECALL_ENGINE_RESULTS,
        `${JSON.stringify({
          ...result,
          cut: process.env.DHAKIRA_RECALL_ENGINE_RUN ?? null,
          root,
          pid: child.pid,
          exit,
          closed,
          pidAbsent,
          cleanup,
        })}\n`,
      )
    expect(pidAbsent).toBe(true)
  }
}
it.each([
  'healthy',
  'empty',
  'ownerless',
  'wrapped-owner',
  'cross-owner',
  'invalid-query',
  'invalid-scope',
  'proxy-session',
  'scope-resolution',
  'scope-observation',
  'pending-admission',
  'admission-pending',
  'manifest-context-forgery',
  'paused',
  'malformed',
  'config-failure-cleanup',
  'search-aba',
  'canonical-aba',
  'manifest-aba',
  'release-aba',
  'search-drain',
  'historical-exclusion',
  'derived-enrollment',
  'derived-current-forgery',
  'derived-unstamped',
  'derived-stale',
  'direct-write-held',
  'old-pending',
  'unrelated-owner',
  'owner-fallback',
  'fallback-release',
  'fallback-revoked',
  'fallback-source-change',
  'source-change',
  'policy-change',
  'claim-retired',
  'owner-expired',
  'deadline-at-select',
  'derived-change',
  'final-aba',
  'final-drain',
  'handles',
  'delayed-byte-cap',
  'boxed-response-lease',
  'response-early-native',
  'response-early-handled-control',
  'response-after-handoff-control',
  'response-early-subclass',
  'final-lease',
  'final-await-drain',
])('native owned recall privacy: %s', async (mode) => {
  const result = await scenario(mode)
  expect(result.ownerPhase).toBe('closed')
  expect(result.openHandles).toBe(0)
  expect(result.databaseClosed).toBe(true)
  expect(result.privateTrips).toBe(0)
  expect(result.observed.modelsFinallyAbsent).toBe(true)
  expect(result.observed.modelsInitiallyAbsent).toBe(true)
}, 40000)
