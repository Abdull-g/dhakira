import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Importing/collecting this file only registers cases. Native work is child-only.
const repo = fileURLToPath(new URL('../../', import.meta.url))
const modes = [
  'early',
  'chunked',
  'timeout',
  'abort',
  'closed-race',
  'keepalive',
  'caller',
] as const

describe('response-safe native request-body disposal', () => {
  it.each(modes)('closes discarded requests without losing responses: %s', async (mode) => {
    const retained = process.env.REQUEST_BODY_LIFECYCLE_PROOF_ROOT
    const parent = retained ?? (await mkdtemp(join(tmpdir(), 'request-body-lifecycle-')))
    const runs = join(parent, 'privacy-owner-activation-proof-completion-checks', 'runs')
    await mkdir(runs, { recursive: true })
    const root = await mkdtemp(join(runs, mode + '-'))
    const env: NodeJS.ProcessEnv = {
      PATH: dirname(process.execPath) + ':/usr/bin:/bin',
      HOME: join(root, 'home'),
      TMPDIR: join(root, 'tmp'),
      TMP: join(root, 'tmp'),
      TEMP: join(root, 'tmp'),
      XDG_CONFIG_HOME: join(root, 'xdg-config'),
      XDG_CACHE_HOME: join(root, 'xdg-cache'),
      XDG_DATA_HOME: join(root, 'xdg-data'),
      XDG_STATE_HOME: join(root, 'xdg-state'),
      XDG_RUNTIME_DIR: join(root, 'xdg-runtime'),
      TSX_DISABLE_CACHE: '1',
      NO_COLOR: '1',
      PROOF_ROOT: root,
    }
    for (const key of [
      'HOME',
      'TMPDIR',
      'XDG_CONFIG_HOME',
      'XDG_CACHE_HOME',
      'XDG_DATA_HOME',
      'XDG_STATE_HOME',
      'XDG_RUNTIME_DIR',
    ]) {
      const directory = env[key]
      assert(directory)
      await mkdir(directory, { recursive: true })
    }
    const args = [
      '--import',
      join(repo, 'node_modules/tsx/dist/loader.mjs'),
      join(repo, 'test/fixtures/request-body-lifecycle-child.mts'),
      mode,
    ]
    const bindings: Record<string, string> = {}
    for (const file of [
      process.execPath,
      'src/dashboard/request-body.ts',
      'src/dashboard/lifecycle-api.ts',
      'test/dashboard/request-body-lifecycle.test.ts',
      'test/fixtures/request-body-lifecycle-child.mts',
      'test/helpers/owner-privacy-activation-proof-resources.cjs',
      'node_modules/tsx/dist/loader.mjs',
    ]) {
      const absolute = file === process.execPath ? file : join(repo, file)
      const bytes = await readFile(absolute)
      bindings[absolute] = createHash('sha256').update(bytes).digest('hex')
      if (file.startsWith('test/') || file.startsWith('src/')) {
        const dest = join(root, 'preimages', file)
        await mkdir(dirname(dest), { recursive: true })
        await writeFile(dest, bytes, { flag: 'wx' })
      }
    }
    await writeFile(
      join(root, 'prelaunch.json'),
      JSON.stringify({ executable: process.execPath, args, env, bindings }),
      { flag: 'wx' },
    )
    let stdout = '',
      stderr = ''
    const child = spawn(process.execPath, args, {
      cwd: repo,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout.on('data', (value: Buffer) => {
      stdout += value.toString()
    })
    child.stderr.on('data', (value: Buffer) => {
      stderr += value.toString()
    })
    let timer: NodeJS.Timeout | undefined
    let deadline = false
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.once('error', reject)
        child.once('close', (code, signal) => {
          clearTimeout(timer)
          resolve({ code, signal })
        })
        timer = setTimeout(() => {
          deadline = true
          child.kill('SIGTERM')
        }, 30_000)
      },
    )
    let pidAbsent = false
    try {
      assert(child.pid)
      process.kill(child.pid, 0)
    } catch (error) {
      pidAbsent = (error as NodeJS.ErrnoException).code === 'ESRCH'
    }
    await writeFile(join(root, 'child.stdout'), stdout)
    await writeFile(join(root, 'child.stderr'), stderr)
    await writeFile(
      join(root, 'child-exit.json'),
      JSON.stringify({
        ...exit,
        deadline,
        pid: child.pid,
        pidAbsent,
        closeObserved: true,
        executable: process.execPath,
        args,
        env,
      }),
    )
    expect(
      { ...exit, deadline, pidAbsent },
      root + String.fromCharCode(10) + stderr + stdout,
    ).toEqual({ code: 0, signal: null, deadline: false, pidAbsent: true })
    const result = JSON.parse(await readFile(join(root, 'result.json'), 'utf8')) as { ok: boolean }
    expect(result.ok, root).toBe(true)
    // Failed roots are always retained. Proof runs explicitly retain green roots too.
    if (!retained) await rm(parent, { recursive: true })
  }, 35_000)
})
