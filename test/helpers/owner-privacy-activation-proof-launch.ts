import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  contained,
  environment,
  hash,
  launch as launchR1,
  repo,
} from './enrolled-discovery-index-support.js'

// Collection imports Node/launcher code only. Synthetic roots are made inside each test.
export const cases = [
  ['descriptors-expired', 'store'],
  ['opaque-pending-restart', 'store'],
  ['restart-unknown', 'store'],
  ['publication-healthy', 'store'],
  ['publication-tempwrite', 'store'],
  ['publication-rename', 'store'],
  ['publication-readback', 'store'],
  ['publication-close', 'store'],
  ['failure-held-close-commit', 'store'],
  ['close-deadline', 'store'],
  ['startup-failure', 'main'],
  ['main-chain', 'main'],
  ['main-legacy-control', 'control'],
  ['keyboard-reorder', 'ui'],
  ['direct-modern-alias-overlap', 'cli'],
  ['observer-disconnect', 'cli'],
  ['cli-roundtrip', 'cli'],
  ['cli-unconfirmed', 'cli'],
] as const
export type Mode = (typeof cases)[number][0]
const paths = {
  store: 'test/store/owner-privacy-activation-proof.fixture.mjs',
  main: 'test/dashboard/owner-privacy-activation-proof-main.fixture.mjs',
  control: 'test/dashboard/owner-privacy-activation-proof-discovery-control.fixture.mjs',
  ui: 'test/dashboard/owner-privacy-activation-proof-ui.fixture.mjs',
  cli: 'test/cli/owner-privacy-activation-proof.fixture.mjs',
} as const
const inputs = [
  ...Object.values(paths),
  'test/helpers/owner-privacy-activation-proof-common.mjs',
  'test/helpers/owner-privacy-activation-proof-resources.cjs',
  'test/fixtures/owner-privacy-activation-proof-cli.mjs',
  'test/helpers/owner-privacy-activation-proof-launch.ts',
  'test/store/owner-privacy-activation-proof.test.ts',
  'test/helpers/enrolled-discovery-index-support.ts',
  'test/helpers/enrolled-discovery-index-observer.cjs',
  'src/store/owner-privacy.ts',
  'src/store/owner-privacy-mirror.ts',
  'src/store/wallet-runtime.ts',
  'src/dashboard/owner-privacy-api.ts',
  'src/dashboard/owner-privacy-set.ts',
  'src/cli-owner.ts',
  'src/cli-owner-privacy.ts',
  'src/index.ts',
  'src/extraction/trigger.ts',
  'src/retrieval/indexer.ts',
]
export async function launch(mode: Mode) {
  const entry = cases.find(([name]) => name === mode)
  assert(entry, 'registered finite mode')
  const parent = realpathSync(process.env.C1_PROOF_ROOT ?? tmpdir())
  contained(parent)
  const base = mkdtempSync(join(parent, 'c1-native-'))
  contained(base)
  // The two changed R1 filename literals are exercised, not a copied alternate route.
  if (mode === 'main-chain' || mode === 'main-legacy-control')
    return launchR1(base, 'registered', mode, true)
  const root = join(base, 'compat/privacy-owner-activation-proof-completion-checks/runs', mode)
  assert(!existsSync(root))
  mkdirSync(root, { recursive: true })
  contained(root)
  assert(root.startsWith(base + '/'))
  const env = environment(root)
  env.PROOF_SUPPLEMENT = '1'
  const bindings: Record<string, string> = {}
  for (const file of inputs) {
    const src = join(repo, file),
      dst = join(root, 'preimages', file)
    mkdirSync(dirname(dst), { recursive: true })
    copyFileSync(src, dst, constants.COPYFILE_EXCL)
    bindings[src] = hash(src)
    assert.equal(hash(dst), bindings[src])
  }
  const args = [
    '--require',
    join(repo, 'test/helpers/enrolled-discovery-index-observer.cjs'),
    '--require',
    join(repo, 'test/helpers/owner-privacy-activation-proof-resources.cjs'),
    '--import',
    join(repo, 'node_modules/tsx/dist/loader.mjs'),
    join(repo, paths[entry[1]]),
    mode,
  ]
  const save = (name: string, data: unknown) =>
    writeFileSync(join(root, name), JSON.stringify(data, null, 2) + String.fromCharCode(10), {
      flag: 'wx',
    })
  save('launch.json', {
    command: process.execPath,
    args,
    env,
    cwd: repo,
    bindings,
    at: new Date().toISOString(),
    root,
    versions: process.versions,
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
    childCloseObserved: true,
    parentLogFDsClosed: true,
    at: new Date().toISOString(),
  })
  for (const [file, h] of Object.entries(bindings)) assert.equal(hash(file), h)
  assert.equal(result.signal, null, 'natural exit required; failure root retained')
  assert.equal(
    result.code,
    0,
    root + ': ' + readFileSync(join(root, 'stderr.log'), 'utf8').slice(-3000),
  )
  assert(existsSync(join(root, 'resources.json')), 'owner/transport packet')
  assert(
    existsSync(join(root, 'native-resources.json')),
    'supplemental actual native closure packet',
  )
  return { root, ...result }
}
