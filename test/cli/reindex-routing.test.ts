import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { recordTurn } from '../../src/capture/record.ts'
import { createWalletStore } from '../../src/retrieval/store.ts'
import { inspectWalletRuntime, openWalletRuntime } from '../../src/store/wallet-runtime.ts'

const runFile = promisify(execFile)
const root = resolve(import.meta.dirname, '../..')
let home: string, wallet: string
async function cli(command: string) {
  const env: NodeJS.ProcessEnv = {
    PATH: dirname(process.execPath),
    HOME: home,
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_CONFIG_HOME: join(home, '.config'),
    TMPDIR: home,
    CI: 'true',
    DHAKIRA_E2E_MODELS: '0',
    NODE_OPTIONS: '--require ' + join(root, 'test/helpers/offline-network.cjs'),
    DHAKIRA_TEST_NETWORK_DENIAL_LOG: join(home, 'denials.jsonl'),
  }
  try {
    return {
      code: 0,
      ...(await runFile(
        process.execPath,
        [
          '--import',
          join(root, 'node_modules/tsx/dist/loader.mjs'),
          join(root, 'src/cli.ts'),
          command,
        ],
        { cwd: home, env, timeout: 30000 },
      )),
    }
  } catch (error) {
    const e = error as Error & { code: number; stdout: string; stderr: string }
    return { code: e.code, stdout: e.stdout, stderr: e.stderr }
  }
}
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'reindex-router-'))
  wallet = join(home, '.dhakira')
  await mkdir(wallet)
  await writeFile(join(home, 'denials.jsonl'), '', { mode: 0o600 })
})
afterEach(async () => {
  expect(await readFile(join(home, 'denials.jsonl'), 'utf8')).toBe('')
  await rm(home, { recursive: true, force: true })
})
describe('actual isolated CLI reindex routing, no daemon or models', () => {
  it('advertises and routes reindex, repairs the real memories lexical collection, and still runs on a no-op', async () => {
    const help = await cli('help')
    expect(help.code).toBe(0)
    expect(help.stdout).toContain('reindex')
    await mkdir(join(wallet, 'memories'))
    await writeFile(
      join(wallet, 'memories/mem_router.md'),
      'Synthetic quasarswitch repair fixture\n',
    )
    const owner = await openWalletRuntime(wallet)
    try {
      const captured = await owner.run('synthetic-record', () =>
        recordTurn(wallet, 'Synthetic nebulaturnrepair captured fixture', {
          capture: { deferIndex: true },
        }),
      )
      expect(captured).toMatchObject({ ok: true, value: { indexed: false, durable: true } })
    } finally {
      await owner.close()
    }
    const first = await cli('reindex')
    expect(first, first.stderr).toMatchObject({
      code: 0,
      stdout: expect.stringContaining('Reindex complete (lexical only)'),
    })
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
    const opened = await createWalletStore(wallet, { modelsResident: false })
    if (!opened.ok) throw opened.error
    try {
      expect(await opened.value.searchLex('quasarswitch', { collection: 'memories' })).toHaveLength(
        1,
      )
      expect(
        await opened.value.searchLex('nebulaturnrepair', { collection: 'turns' }),
      ).toHaveLength(1)
    } finally {
      await opened.value.close()
    }
    const second = await cli('reindex')
    expect(second).toMatchObject({
      code: 0,
      stdout: expect.stringContaining('Update attempted: true'),
    })
    expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
  }, 60000)
  it('refuses a real live owner even without a daemon listener and never opens wallet.sqlite', async () => {
    const owner = await openWalletRuntime(wallet, { mode: 'daemon' })
    try {
      const result = await cli('reindex')
      expect(result.code).toBe(1)
      expect(result.stdout + result.stderr).toContain('WALLET_RUNTIME_BUSY')
      expect(result.stdout + result.stderr).not.toContain('Reindex complete')
      await expect(readFile(join(wallet, 'wallet.sqlite'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
      expect((await inspectWalletRuntime(wallet)).status).toBe('live')
    } finally {
      await owner.close()
    }
  }, 30000)
})
