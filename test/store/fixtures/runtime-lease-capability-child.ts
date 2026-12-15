// Fresh Node process, synthetic wallet only. Parent awaits process close before
// removing the fixture; any assertion/close uncertainty must remain a failure.
import assert from 'node:assert/strict'
import { readdir, realpath } from 'node:fs/promises'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join, relative } from 'node:path'
import { RUNTIME_LEASE_DIRECTORY } from '../../../src/store/runtime-lease-namespace.js'

const [mode, directory] = process.argv.slice(2)
assert(mode && directory)
assert(
  [
    'absent-builtin',
    'import-unavailable',
    'missing-export',
    'missing-isTransaction',
    'native',
  ].includes(mode),
)
const fixture = await realpath(directory)
const fromTemp = relative(await realpath(tmpdir()), fixture)
assert(fromTemp && !fromTemp.startsWith('..'))
assert(basename(fixture).startsWith('held-runtime-capability-'))
const wallet = join(fixture, 'wallet')
if (mode !== 'native')
  register(new URL('./runtime-lease-capability-loader.mjs', import.meta.url), {
    parentURL: import.meta.url,
    data: { mode },
  })

// Check the injected module namespace itself, not just the fallback receipt.
if (mode === 'missing-export') assert.deepEqual(Object.keys(await import('node:sqlite')), [])
if (mode === 'missing-isTransaction') {
  const { DatabaseSync } = await import('node:sqlite')
  const probe = new DatabaseSync(':memory:')
  assert.equal(probe.isTransaction, undefined)
  probe.close()
  assert.equal(probe.isOpen, false)
}
const { runtimeLeaseDriver } = await import('../../../src/store/runtime-lease-sqlite.js')
const { openLeasedWalletRuntime, openWalletRuntime, inspectWalletRuntime } = await import(
  '../../../src/store/wallet-runtime.js'
)
const driver = await runtimeLeaseDriver()
assert.equal(await runtimeLeaseDriver(), driver)
const reason =
  mode === 'absent-builtin' || mode === 'import-unavailable'
    ? 'sqlite-unavailable'
    : 'sqlite-api-unavailable'
if (mode === 'native') assert.equal(driver.available, true)
else assert.deepEqual(driver, { available: false, reason })
if (mode === 'absent-builtin')
  assert.equal(Reflect.get(globalThis, Symbol.for('dhakira-test:lease-isBuiltin')), 'node:sqlite')

const runtime = await openLeasedWalletRuntime(wallet)
const capability = runtime.ownershipCapability()
try {
  assert.deepEqual(
    capability,
    mode === 'native'
      ? { mode: 'sqlite-writer-and-file-nonce', maintenance: false }
      : { mode: 'file-nonce-only', maintenance: false, reason },
  )
  if (mode !== 'native') assert.deepEqual(await readdir(wallet), ['.wallet-runtime.lock'])
  assert.equal((await inspectWalletRuntime(wallet)).status, 'live')
  await assert.rejects(openWalletRuntime(wallet), { code: 'WALLET_RUNTIME_BUSY' })
  await runtime.run('conservative-activity', async () => {
    runtime.assertCurrentActivity()
    await runtime.assertOwned()
  })
} finally {
  await runtime.close()
}
assert.equal(runtime.status().phase, 'closed')
assert.equal((await inspectWalletRuntime(wallet)).status, 'unlocked')
assert.deepEqual(await readdir(wallet), mode === 'native' ? [RUNTIME_LEASE_DIRECTORY] : [])
process.stdout.write(
  `${JSON.stringify({ mode, capability, closed: true, namespaceAbsent: mode !== 'native' })}\n`,
)
