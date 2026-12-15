import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const execFileAsync = promisify(execFile)

describe('symlinked CLI entrypoint', () => {
  let tempDir: string
  let cliSymlink: string

  beforeAll(async () => {
    await execFileAsync('npm', ['run', 'build'])

    tempDir = await mkdtemp(join(tmpdir(), 'dhakira-cli-'))
    cliSymlink = join(tempDir, 'dhakira')
    await symlink(join(process.cwd(), 'dist/cli.js'), cliSymlink)
    // `npm run build` (tsc + asset copy) takes ~15 s alone and can exceed 30 s
    // when the whole suite runs in parallel — that made this test flaky.
  }, 120_000)

  afterAll(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('reports the version of the installed package without a wallet or project', async () => {
    const pkg = JSON.parse(await readFile(join(process.cwd(), 'package.json'), 'utf8'))
    const env = { ...process.env, HOME: tempDir }
    for (const flag of ['--version', '-V']) {
      const { stdout } = await execFileAsync(process.execPath, [cliSymlink, flag], {
        cwd: tempDir,
        env,
      })
      expect(stdout.trim()).toBe(pkg.version)
    }
    expect(await readdir(tempDir)).toEqual(['dhakira'])
  })

  it('rejects an unsupported connection without changing the home directory', async () => {
    await expect(
      execFileAsync(process.execPath, [cliSymlink, 'connect', 'cursor'], {
        cwd: tempDir,
        env: { ...process.env, HOME: tempDir },
      }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/not supported|unknown tool/i),
    })
    expect(await readdir(tempDir)).toEqual(['dhakira'])
  })

  it('does not silently write default settings for clients using custom homes', async () => {
    for (const [tool, variable] of [
      ['claude-code', 'CLAUDE_CONFIG_DIR'],
      ['codex', 'CODEX_HOME'],
    ]) {
      for (const action of ['connect', 'disconnect']) {
        await expect(
          execFileAsync(process.execPath, [cliSymlink, action, tool], {
            cwd: tempDir,
            env: { ...process.env, HOME: tempDir, [variable]: join(tempDir, 'custom') },
          }),
        ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(variable) })
      }
    }
    expect(await readdir(tempDir)).toEqual(['dhakira'])
  })

  it('will not connect from a transient package executable', async () => {
    const home = join(tempDir, '_npx')
    await mkdir(home)
    const transient = join(home, 'dhakira')
    await symlink(join(process.cwd(), 'dist/cli.js'), transient)
    await expect(
      execFileAsync(process.execPath, [transient, 'connect', 'codex'], {
        cwd: home,
        env: { ...process.env, HOME: home, CODEX_HOME: '' },
      }),
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('temporary npx') })
    await expect(
      execFileAsync(process.execPath, [transient, 'init'], {
        cwd: home,
        timeout: 5000,
        env: { ...process.env, HOME: home },
      }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('https://github.com/Abdull-g/dhakira#install'),
    })
    expect(await readdir(home)).toEqual(['dhakira'])
  })

  it('refuses to initialize over an existing wallet without changing it', async () => {
    const home = await mkdtemp(join(tempDir, 'existing-'))
    const wallet = join(home, '.dhakira')
    await mkdir(wallet)
    await writeFile(join(wallet, 'config.yaml'), 'fixture: true\n')
    await expect(
      execFileAsync(process.execPath, [cliSymlink, 'init'], {
        cwd: home,
        env: { ...process.env, HOME: home },
      }),
    ).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('No changes made') })
    expect(await readdir(wallet)).toEqual(['config.yaml'])
    expect(await readFile(join(wallet, 'config.yaml'), 'utf8')).toBe('fixture: true\n')
  })

  it('runs commands when invoked through an npm-style symlink', async () => {
    const { stdout } = await execFileAsync(process.execPath, [cliSymlink, 'help'])

    expect(stdout).toContain('dhakira')
    expect(stdout).toContain('Usage:')
    expect(stdout).toContain('Commands:')

    await expect(
      execFileAsync(process.execPath, [cliSymlink, '__nonsense_command_xyz']),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('Unknown command'),
    })
  })
})
