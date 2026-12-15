import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
const fixture = fileURLToPath(new URL('../helpers/owner-c2-native.fixture.mjs', import.meta.url))
const loader = fileURLToPath(new URL('../../node_modules/tsx/dist/loader.mjs', import.meta.url))
for (const mode of ['N1', 'N2', 'N3', 'N4']) {
  it(mode + ' exact finite native owner adapter contract', async () => {
    const proof = process.env.C2_NATIVE_PROOF ?? join(tmpdir(), 'c2-native-proof')
    await mkdir(proof, { recursive: true })
    const started = Date.now()
    const result = await new Promise<{ code: number | null; signal: string | null; timedOut: boolean; stdout: string; stderr: string; pid?: number }>((resolve, reject) => {
      const observerArgs = process.env.C2_OBSERVER ? ['--require', process.env.C2_OBSERVER] : []
      const child = spawn(process.execPath, [...observerArgs, '--import', loader, fixture, mode], {
        env: { ...process.env, C2_CHILD_NAME: mode }, stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = '', stderr = '', timedOut = false
      const deadline = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, 90000)
      child.stdout.on('data', b => { stdout += b }); child.stderr.on('data', b => { stderr += b })
      child.once('error', error => { clearTimeout(deadline); reject(error) })
      child.once('close', (code, signal) => { clearTimeout(deadline); resolve({ code, signal, timedOut, stdout, stderr, pid: child.pid }) })
    })
    await writeFile(join(proof, mode + '.json'), JSON.stringify({ ...result, durationMs: Date.now() - started }), { flag: 'wx' })
    expect(result.timedOut, result.stderr).toBe(false)
    expect(result.signal, result.stderr).toBeNull()
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('"ok":true')
  }, 120000)
}
