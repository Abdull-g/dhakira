import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
export const modes = [
  'positive',
  'selection',
  'exclusions',
  'pause',
  'aba',
  'lock-pause',
  'last-await-drain',
  'entered-drain',
  'native-fault',
  'entry-controls',
] as const
export const sourceFiles = ['src/extraction/trigger.ts', 'src/index.ts', 'src/retrieval/indexer.ts']
export const fixtureFiles = [
  'test/extraction/enrolled-discovery-index.test.ts',
  'test/extraction/fixtures/enrolled-discovery-index-child.ts',
  'test/helpers/enrolled-discovery-index-observer.cjs',
  'test/helpers/enrolled-discovery-index-support.ts',
]
export const hash = (file: string): string =>
  createHash('sha256').update(readFileSync(file)).digest('hex')
export function contained(root: string): void {
  assert.equal(realpathSync(root), root, 'no aliased launch root')
  let current = root
  while (current !== dirname(current)) {
    assert(!lstatSync(current).isSymbolicLink(), 'no parent alias')
    current = dirname(current)
  }
}
export function environment(root: string): NodeJS.ProcessEnv {
  contained(root)
  for (const name of ['home', 'tmp', 'config', 'cache', 'data', 'state', 'runtime'])
    mkdirSync(join(root, name))
  return {
    PATH: dirname(process.execPath) + ':/usr/bin:/bin',
    HOME: join(root, 'home'),
    TMPDIR: join(root, 'tmp'),
    TMP: join(root, 'tmp'),
    TEMP: join(root, 'tmp'),
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_CACHE_HOME: join(root, 'cache'),
    XDG_DATA_HOME: join(root, 'data'),
    XDG_STATE_HOME: join(root, 'state'),
    XDG_RUNTIME_DIR: join(root, 'runtime'),
    TSX_DISABLE_CACHE: '1',
    DHAKIRA_E2E_MODELS: '0',
    HF_HUB_OFFLINE: '1',
    TRANSFORMERS_OFFLINE: '1',
    NODE_ENV: 'test',
    PROOF_ROOT: root,
    NO_COLOR: '1',
  }
}
export async function launch(base: string, stage: string, mode: string, original = false) {
  assert(/^[a-z0-9-]+$/.test(stage))
  assert(/^[a-z0-9-]+$/.test(mode))
  contained(base)
  const root = join(
    base,
    original ? 'compat/privacy-owner-activation-proof-completion-checks/runs' : 'runs',
    stage + '-' + mode,
  )
  assert(!existsSync(root), 'never reuse prior roots')
  mkdirSync(root, { recursive: true })
  contained(root)
  assert(root.startsWith(base + '/'))
  const env = environment(root)
  const originalFile =
    mode === 'main-chain'
      ? 'test/dashboard/owner-privacy-activation-proof-main.fixture.mjs'
      : 'test/dashboard/owner-privacy-activation-proof-discovery-control.fixture.mjs'
  const file = original
    ? originalFile
    : 'test/extraction/fixtures/enrolled-discovery-index-child.ts'
  const sources = [
    ...sourceFiles,
    ...fixtureFiles,
    file,
    ...(original
      ? [
          'test/helpers/owner-privacy-activation-proof-resources.cjs',
          'test/helpers/owner-privacy-activation-proof-common.mjs',
        ]
      : []),
  ]
  const bindings: Record<string, string> = {}
  for (const relative of new Set(sources)) {
    const src = join(repo, relative),
      dst = join(root, 'preimages', relative)
    mkdirSync(dirname(dst), { recursive: true })
    copyFileSync(src, dst, constants.COPYFILE_EXCL)
    bindings[src] = hash(src)
    assert.equal(hash(dst), bindings[src])
  }
  const args = ['--require', join(repo, 'test/helpers/enrolled-discovery-index-observer.cjs')]
  if (original) {
    args.push('--require', join(repo, 'test/helpers/owner-privacy-activation-proof-resources.cjs'))
    env.PROOF_SUPPLEMENT = '1'
  }
  args.push('--import', join(repo, 'node_modules/tsx/dist/loader.mjs'), join(repo, file), mode)
  const save = (name: string, value: unknown) =>
    writeFileSync(join(root, name), JSON.stringify(value, null, 2) + String.fromCharCode(10), {
      flag: 'wx',
    })
  save('launch.json', {
    command: process.execPath,
    args,
    cwd: repo,
    env,
    bindings,
    root,
    original,
    at: new Date().toISOString(),
  })
  const out = openSync(join(root, 'stdout.log'), 'wx'),
    err = openSync(join(root, 'stderr.log'), 'wx')
  const child = spawn(process.execPath, args, { cwd: repo, env, stdio: ['ignore', out, err] })
  closeSync(out)
  closeSync(err)
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ code, signal }))
    },
  )
  save('exit.json', {
    ...result,
    pid: child.pid,
    at: new Date().toISOString(),
    childCloseObserved: true,
    parentLogFDsClosed: true,
  })
  for (const [f, h] of Object.entries(bindings))
    assert.equal(hash(f), h, 'input changed during launch')
  const resources = existsSync(join(root, 'native-resources.json'))
    ? (JSON.parse(readFileSync(join(root, 'native-resources.json'), 'utf8')) as Record<
        string,
        unknown
      >)
    : undefined
  assert.equal(result.signal, null, 'natural child exit required')
  assert.equal(
    result.code,
    0,
    'strict native failure retained at ' +
      root +
      ': ' +
      readFileSync(join(root, 'stderr.log'), 'utf8').slice(-3000),
  )
  assert(resources, 'native closure packet required')
  return { root, ...result, resources }
}
