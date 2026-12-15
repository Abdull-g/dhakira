import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// These are isolated module/API absence injections on the installed Node, NOT a
// claim of running a lowest-version executable. Vitest builtin mocks can leak
// the real DatabaseSync export; fresh Node loader hooks enforce the boundary.
const childPath = fileURLToPath(
  new URL('./fixtures/runtime-lease-capability-child.ts', import.meta.url),
)
const offlineGuard = fileURLToPath(new URL('../helpers/offline-network.cjs', import.meta.url))

async function probe(mode: string) {
  const fixture = await mkdtemp(join(tmpdir(), 'held-runtime-capability-'))
  const home = join(fixture, 'home')
  const config = join(fixture, 'config')
  const cache = join(fixture, 'cache')
  await Promise.all([home, config, cache].map((path) => mkdir(path)))
  const child = spawn(
    process.execPath,
    ['--require', offlineGuard, '--import', 'tsx', childPath, mode, fixture],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        DHAKIRA_E2E_MODELS: '0',
        HOME: home,
        XDG_CONFIG_HOME: config,
        XDG_CACHE_HOME: cache,
      },
    },
  )
  let stdout = ''
  let stderr = ''
  let spawnError: Error | undefined
  let timedOut = false
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk)
  })
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk)
  })
  child.once('error', (error) => {
    spawnError = error
  })
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  const timer = setTimeout(() => {
    timedOut = true
    // Only this owned synthetic child. Killing is a failed test, never a
    // successful closure receipt or permission to recover a live owner.
    child.kill('SIGKILL')
  }, 12_000)
  const outcome = await closed
  clearTimeout(timer)
  try {
    expect(spawnError, stderr).toBeUndefined()
    expect(timedOut, stderr).toBe(false)
    expect(outcome, stderr).toEqual({ code: 0, signal: null })
    const receipt = JSON.parse(stdout)
    expect(receipt).toMatchObject({ mode, closed: true })
    if (mode !== 'native') {
      expect(receipt).toMatchObject({
        capability: {
          mode: 'file-nonce-only',
          maintenance: false,
          reason: expect.stringMatching(/^sqlite-(api-)?unavailable$/),
        },
        namespaceAbsent: true,
      })
      expect(await readdir(join(fixture, 'wallet'))).toEqual([])
    } else {
      expect(receipt.capability).toEqual({
        mode: 'sqlite-writer-and-file-nonce',
        maintenance: false,
      })
      expect(receipt.namespaceAbsent).toBe(false)
    }
  } finally {
    // Process close was observed BEFORE cleanup, even on a fixture failure. No
    // private lease inode is opened/read/copied/unlinked while its child is live.
    await rm(fixture, { recursive: true, force: true })
  }
}

describe('lowest-capability conservative runtime lane', () => {
  it.each([
    'absent-builtin',
    'import-unavailable',
    'missing-export',
    'missing-isTransaction',
  ])('%s stays file-only and never creates a lease namespace', async (mode) => {
    await probe(mode)
  }, 20_000)

  it('uses the real installed driver only when its runtime API is available', async () => {
    await probe('native')
  }, 20_000)
})
