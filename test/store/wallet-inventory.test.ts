import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs, { type Dir, type Dirent } from 'node:fs'
import fsp, {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { classifyRuntimeControlPath } from '../../src/store/runtime-lease-namespace.js'
import {
  inventoryWalletMetadata,
  type WalletInventory,
  type WalletInventoryLimits,
} from '../../src/store/wallet-inventory.js'
import {
  classifyWalletInventoryPath,
  type WalletArtifact,
} from '../../src/store/wallet-inventory-paths.js'
import {
  openLeasedWalletRuntime,
  openWalletRuntime,
  type WalletRuntime,
} from '../../src/store/wallet-runtime.js'

let base: string
let wallet: string
let cleanupProven: boolean
const runtimes: WalletRuntime[] = []
const childExits: Promise<void>[] = []
const noncePath = () => join(wallet, '.wallet-runtime.lock')
const leasePath = () => join(wallet, '.wallet-runtime-lease', 'owner.sqlite')
const sentinel = 'SYNTHETIC-CONTENT-MUST-NOT-APPEAR-IN-INVENTORY'
beforeEach(async () => {
  cleanupProven = true
  base = await realpath(await mkdtemp(join(tmpdir(), 'wallet-inventory-')))
  wallet = join(base, 'wallet')
  await mkdir(wallet, { mode: 0o700 })
})
afterEach(async () => {
  vi.restoreAllMocks()
  syncBuiltinESMExports()
  // Retain the synthetic fixture on unconfirmed child/resource closure.
  await Promise.all(childExits.splice(0))
  for (const runtime of runtimes.splice(0)) await runtime.close({ timeoutMs: 3000 })
  if (!cleanupProven) throw new Error('synthetic-fixture-retained-unconfirmed-initialization')
  await rm(base, { recursive: true, force: true })
})
async function own(leased = false): Promise<WalletRuntime> {
  cleanupProven = false
  const runtime = await (leased ? openLeasedWalletRuntime(wallet) : openWalletRuntime(wallet))
  runtimes.push(runtime)
  cleanupProven = true
  return runtime
}
async function put(path: string, content = sentinel): Promise<void> {
  await mkdir(dirname(join(wallet, path)), { recursive: true })
  await writeFile(join(wallet, path), content, { mode: 0o600 })
}
async function scan(
  runtime: WalletRuntime,
  limits: Partial<WalletInventoryLimits> = {},
): Promise<WalletInventory> {
  syncBuiltinESMExports() // Apply fault/guard spies to production's builtin ESM bindings BEFORE invocation.
  return runtime.run('test:metadata-inventory', () => inventoryWalletMetadata(wallet, limits))
}
function neverReady(result: WalletInventory): void {
  expect(result.maintenanceReady).toBe(false)
  expect(result.contentValidation).toBe('not-performed')
  expect(result.coherence).toBe('not-established')
  expect(result.quiescence).toBe('not-established')
  expect(result.missingValidators.length).toBeGreaterThan(0)
  const json = JSON.stringify(result)
  expect(json).not.toContain(sentinel)
  expect(json).not.toContain(base)
  expect(Buffer.byteLength(json)).toBeLessThanOrEqual(
    6 * result.limits.maxTotalPathBytes + 512 * result.limits.maxResults + 8192,
  )
}
// Deny BEFORE execution: never raw-read a held inode to demonstrate lock loss.
function guardContentAndMutations(): string[] {
  const forbidden: string[] = []
  const deny = (name: string): never => {
    forbidden.push(name)
    throw new Error('forbidden-fixture-operation')
  }
  vi.spyOn(crypto, 'createHash').mockImplementation((() => deny('hash')) as never)
  const originalOpen = fsp.open.bind(fsp)
  vi.spyOn(fsp, 'open').mockImplementation(((path: unknown, ...args: unknown[]) => {
    // Existing authority assertion reads its own separate nonce, not inventory content.
    if (path !== noncePath() && path !== join(wallet, '.wallet-runtime.recovery')) deny('open')
    return Reflect.apply(originalOpen, fsp, [path, ...args])
  }) as typeof fsp.open)
  for (const method of [
    'readFile',
    'copyFile',
    'cp',
    'writeFile',
    'appendFile',
    'rename',
    'unlink',
    'rm',
    'mkdir',
    'rmdir',
    'link',
    'symlink',
    'truncate',
    'chmod',
  ] as const)
    vi.spyOn(fsp, method).mockImplementation((() => deny(method)) as never)
  for (const method of [
    'open',
    'openSync',
    'readFile',
    'readFileSync',
    'copyFile',
    'copyFileSync',
    'cp',
    'cpSync',
    'createReadStream',
    'createWriteStream',
    'writeFile',
    'writeFileSync',
    'appendFile',
    'appendFileSync',
    'rename',
    'renameSync',
    'unlink',
    'unlinkSync',
    'rm',
    'rmSync',
    'mkdir',
    'mkdirSync',
    'link',
    'linkSync',
    'symlink',
    'symlinkSync',
    'truncate',
    'truncateSync',
  ] as const)
    vi.spyOn(fs, method).mockImplementation((() => deny(method)) as never)
  const openDirectory = fsp.opendir.bind(fsp)
  vi.spyOn(fsp, 'opendir').mockImplementation((async (path: unknown, ...args: unknown[]) => {
    if (typeof path !== 'string') deny('opendir-path-type')
    const rel = relative(wallet, path as string)
    if (rel && classifyRuntimeControlPath(rel) !== 'ordinary') deny('opendir-control')
    return Reflect.apply(openDirectory, fsp, [path, ...args])
  }) as typeof fsp.opendir)
  syncBuiltinESMExports()
  return forbidden
}
function restore(): void {
  vi.restoreAllMocks()
  syncBuiltinESMExports()
}
const artifacts: Array<[string, WalletArtifact]> = [
  ['sources/capture-plans/event_fixture.json', 'capture-plan'],
  ['sources/captures/event_fixture.json', 'capture-marker'],
  ['turns/events/turn_fixture.md', 'turn'],
  ['turns/2026-10-08/user-records-1.md', 'turn'],
  ['turns/é/ذاكرة.md', 'turn'],
  ['conversations/events/conv_fixture.md', 'archive'],
  ['conversations/2026-10-08/legacy.md', 'archive'],
  ['memories/ذاكرة.md', 'fact'],
  ['.lifecycle/state.json', 'lifecycle-state'],
  ['.lifecycle/policy.json', 'policy'],
  ['.lifecycle/operations/op_fixture.json', 'lifecycle-operation'],
  ['.automatic-lineage/registry.json', 'lineage-registry'],
  ['.automatic-lineage/sources/fence.json', 'lineage-fence'],
  ['.extraction-journal/session.json', 'extraction-journal'],
  ['.extraction-state.json', 'extraction-state'],
  ['profile.md', 'profile'],
  ['projects/project-fixture.md', 'project-document'],
  ['config.yaml', 'sensitive-config'],
  ['.first-injection-done', 'advisory-state'],
  ['wallet.sqlite', 'derived-sqlite'],
  ['wallet.sqlite-wal', 'derived-sqlite'],
  ['wallet.sqlite-shm', 'derived-sqlite'],
  ['wallet.sqlite-journal', 'derived-sqlite'],
  ['.atomic-0123456789abcdef01234567', 'staging'],
  ['memories/.atomic-0123456789abcdef01234567', 'staging'],
  ['sources/capture-plans/.event_fixture.json.12345678-1234-1234-1234-123456789abc.tmp', 'staging'],
  ['turns/events/.turn_fixture.md.12345678-1234-1234-1234-123456789abc.tmp', 'staging'],
]
describe('wallet metadata inventory, not maintenance authority', () => {
  it.each(artifacts)('classifies %s as a path role only', (path, artifact) => {
    expect(classifyWalletInventoryPath(path)).toEqual({ artifact, expected: 'file' })
  })
  it('enumerates producer layouts without content, mutation, logs, or semantic claims', async () => {
    for (const [path] of artifacts) await put(path)
    const runtime = await own()
    const snapshot = () =>
      Promise.all(
        artifacts.map(async ([path]) => {
          const info = await lstat(join(wallet, path))
          return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs, info.nlink]
        }),
      )
    const before = await snapshot()
    const forbidden = guardContentAndMutations()
    const stderr = vi.spyOn(process.stderr, 'write')
    const stdout = vi.spyOn(process.stdout, 'write')
    const result = await scan(runtime)
    expect(forbidden).toEqual([])
    expect(stderr).not.toHaveBeenCalled()
    expect(stdout).not.toHaveBeenCalled()
    expect(result.status).toBe('complete')
    expect(result.enumeration).toBe('complete')
    expect(result.counts.regularFiles).toBe(artifacts.length)
    expect(
      result.entries
        .filter((e) => e.kind === 'file')
        .map((e) => [e.path, e.artifact])
        .sort(),
    ).toEqual([...artifacts].sort())
    neverReady(result) // All JSON/Markdown contents are deliberately INVALID.
    restore()
    expect(await snapshot()).toEqual(before)
  })
  it('does not acquire runtime outside activity or accept caller booleans', async () => {
    const directory = vi.spyOn(fsp, 'opendir')
    const result = await inventoryWalletMetadata(wallet)
    expect(result.status).toBe('unavailable')
    expect(result.entries).toEqual([])
    expect(result.enumeration).toBe('not-started')
    expect(directory).not.toHaveBeenCalled()
    expect(await fsp.readdir(wallet)).toEqual([])
    const forged = await inventoryWalletMetadata(wallet, {
      maintenanceReady: true,
      runtime: {},
    } as Partial<WalletInventoryLimits>)
    expect(forged.issues).toEqual(['invalid-limits'])
    neverReady(result)
    neverReady(forged)
  })
  it('rejects an owned runtime without activity and expired inherited callback', async () => {
    const runtime = await own()
    expect((await inventoryWalletMetadata(wallet)).status).toBe('unavailable')
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let late!: Promise<WalletInventory>
    await runtime.run('test:expired-parent', async () => {
      late = gate.then(() => inventoryWalletMetadata(wallet))
    })
    release()
    const result = await late
    expect(result.issues).toEqual(['activity-unavailable'])
    expect(result.entries).toEqual([])
    neverReady(result)
  })
  it('checks current canonical wallet identity, rejects another wallet, permits same alias', async () => {
    const runtime = await own()
    const other = join(base, 'other')
    await mkdir(other)
    const wrong = await runtime.run('test:wrong', () => inventoryWalletMetadata(other))
    expect(wrong.status).toBe('unavailable')
    expect(wrong.entries).toEqual([])
    const alias = join(base, 'alias')
    await symlink(wallet, alias)
    const matched = await runtime.run('test:canonical', () => inventoryWalletMetadata(alias))
    expect(matched.status).toBe('complete')
    neverReady(wrong)
    neverReady(matched)
  })
  it('an admitted scan during drain cannot imply idle or closed resources', async () => {
    const runtime = await own()
    let closed = false
    await runtime.run('test:resource', async () =>
      runtime.registerResource('synthetic', async () => {
        closed = true
        return 'closed'
      }),
    )
    const result = await runtime.run('test:drain', async () => {
      runtime.beginDrain()
      return inventoryWalletMetadata(wallet)
    })
    expect(closed).toBe(false)
    expect(result.status).toBe('complete')
    neverReady(result)
    await runtime.close()
    expect(closed).toBe(true)
  })
  it.each([
    '',
    'a\0b',
    'x'.repeat(4097),
  ])('reports unsupported root input without traversal', async (root) => {
    const runtime = await own()
    const result = await runtime.run('test:root', () => inventoryWalletMetadata(root))
    expect(result.status).toBe('unsupported')
    expect(result.enumeration).toBe('not-started')
    neverReady(result)
  })
  it('keeps all reserved control families opaque before metadata or descent', async () => {
    for (const path of [
      '.wallet-runtime-lease/owner.sqlite',
      '.wallet-runtime-lease.sqlite-wal',
      '.wallet-runtime-control.json',
      '.wallet-runtime-control.tmp/hidden',
      '.wallet-write.lock',
      '.wallet-write.recovery',
      '.pid',
    ])
      await put(path)
    const runtime = await own()
    const originalStat = fsp.lstat.bind(fsp)
    const touched: string[] = []
    vi.spyOn(fsp, 'lstat').mockImplementation((async (path: unknown, ...args: unknown[]) => {
      if (
        typeof path === 'string' &&
        path !== noncePath() &&
        path !== join(wallet, '.wallet-runtime.recovery')
      ) {
        const rel = relative(wallet, path)
        if (rel && classifyRuntimeControlPath(rel) === 'reserved') {
          touched.push(rel)
          throw new Error('no reserved metadata')
        }
      }
      return Reflect.apply(originalStat, fsp, [path, ...args])
    }) as typeof fsp.lstat)
    const forbidden = guardContentAndMutations()
    const result = await scan(runtime)
    expect(result.status).toBe('complete')
    expect(result.entries.every((e) => e.disposition === 'excluded-control')).toBe(true)
    expect(touched).toEqual([])
    expect(forbidden).toEqual([])
    neverReady(result)
  })
  it('invalid Unicode roots are unsupported, Unicode descendants remain inventoried', async () => {
    await put('ملاحظات/hidden.md')
    await put('memories/ذاكرة.md')
    const runtime = await own()
    const result = await scan(runtime)
    expect(result.status).toBe('unsupported')
    expect(result.enumeration).toBe('partial')
    expect(result.entries.find((e) => e.path === 'ملاحظات')).toMatchObject({
      artifact: 'unsupported-path',
      disposition: 'unsupported',
      kind: 'uninspected',
    })
    expect(result.entries.some((e) => e.path === 'ملاحظات/hidden.md')).toBe(false)
    expect(result.entries.find((e) => e.path === 'memories/ذاكرة.md')).toMatchObject({
      artifact: 'fact',
      disposition: 'metadata-only',
    })
    neverReady(result)
  })
  it('unknown diagnostics and cache directories remain explicit opaque blockers', async () => {
    for (const path of [
      'unknown/hidden.md',
      'debug/raw.json',
      'logs/raw.log',
      '.cache/cached.txt',
      'models/model.bin',
      'surprise.dat',
    ])
      await put(path)
    const runtime = await own()
    const result = await scan(runtime)
    expect(result.status).toBe('unsupported')
    expect(result.counts.unknownArtifacts).toBe(6)
    expect(result.entries.filter((e) => e.path.includes('/'))).toEqual([])
    expect(result.entries.find((e) => e.path === 'debug')?.artifact).toBe('diagnostic-unverified')
    expect(result.entries.find((e) => e.path === '.cache')?.artifact).toBe('cache-unverified')
    neverReady(result)
  })

  it('rejects symlinks, multiple-link files and special FIFOs before future content use', async () => {
    await put('memories/one.md')
    await link(join(wallet, 'memories/one.md'), join(wallet, 'memories/two.md'))
    await symlink(join(wallet, 'memories/one.md'), join(wallet, 'profile.md'))
    const outside = join(base, 'outside')
    await mkdir(outside)
    await writeFile(join(outside, 'hidden.md'), sentinel)
    await symlink(outside, join(wallet, 'turns'))
    const fifo = spawnSync('mkfifo', [join(wallet, 'config.yaml')], { stdio: 'ignore' })
    expect(fifo.status).toBe(0) // This child has exited; no FIFO descriptor opened.
    const runtime = await own()
    const forbidden = guardContentAndMutations()
    const result = await scan(runtime)
    expect(result.status).toBe('unsupported')
    expect(result.issues).toEqual(
      expect.arrayContaining(['symlink', 'multiple-links', 'special-file']),
    )
    expect(result.entries.some((e) => e.path === 'turns/hidden.md')).toBe(false)
    expect(
      result.entries
        .filter((e) =>
          ['memories/one.md', 'memories/two.md', 'profile.md', 'turns', 'config.yaml'].includes(
            e.path,
          ),
        )
        .every((e) => e.disposition === 'unsupported'),
    ).toBe(true)
    expect(forbidden).toEqual([])
    neverReady(result)
  })
  it('rejects directories in file slots and files in directory slots', async () => {
    await mkdir(join(wallet, 'profile.md'))
    await put('memories')
    const runtime = await own()
    const result = await scan(runtime)
    expect(result.issues).toContain('unexpected-kind')
    expect(result.status).toBe('unsupported')
    neverReady(result)
  })
  it.each([
    [{ maxEntries: 1 }, 'entry-limit'],
    [{ maxResults: 1 }, 'result-limit'],
    [{ maxDepth: 1 }, 'depth-limit'],
    [{ maxPathBytes: 2 }, 'path-limit'],
    [{ maxTotalPathBytes: 1 }, 'total-path-limit'],
  ] as const)('enforces finite bounds %j with truthful incomplete coverage', async (limits, issue) => {
    await put('memories/deep/fact.md')
    const runtime = await own()
    const result = await scan(runtime, limits)
    expect(result.status).toBe('limited')
    expect(result.issues).toContain(issue)
    expect(result.enumeration).toBe('partial')
    expect(result.counts.observedEntries).toBeLessThanOrEqual(result.limits.maxEntries)
    expect(result.entries.length).toBeLessThanOrEqual(result.limits.maxResults)
    expect(result.counts.reportedPathBytes).toBeLessThanOrEqual(result.limits.maxTotalPathBytes)
    neverReady(result)
  })
  it.each([
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    32769,
  ])('refuses invalid entry bound %s', async (maxEntries) => {
    const runtime = await own()
    const result = await scan(runtime, { maxEntries })
    expect(result.issues).toEqual(['invalid-limits'])
    expect(result.entries).toEqual([])
    neverReady(result)
  })
  it('bounds an endless directory stream and closes its real handle', async () => {
    const runtime = await own()
    const original = fsp.opendir.bind(fsp)
    let reads = 0
    let closed = false
    vi.spyOn(fsp, 'opendir').mockImplementation((async (path: unknown, ...args: unknown[]) => {
      const handle: Dir = await Reflect.apply(original, fsp, [path, ...args])
      const close = handle.close.bind(handle)
      vi.spyOn(handle, 'read').mockImplementation(
        (async () =>
          ({ name: '.wallet-runtime-control.' + ++reads }) as Dirent) as typeof handle.read,
      )
      vi.spyOn(handle, 'close').mockImplementation((async () => {
        await close()
        closed = true
      }) as typeof handle.close)
      return handle
    }) as typeof fsp.opendir)
    const result = await scan(runtime, { maxEntries: 7 })
    expect(reads).toBe(7)
    expect(closed).toBe(true)
    expect(result.status).toBe('limited')
    neverReady(result)
  })
  it.each([
    ['EACCES', 'permission-denied'],
    ['EIO', 'metadata-unavailable'],
    ['ENOENT', 'metadata-changed'],
  ])('maps %s metadata faults without leaking errors', async (code, issue) => {
    await put('memories/fact.md')
    const runtime = await own()
    const original = fsp.lstat.bind(fsp)
    vi.spyOn(fsp, 'lstat').mockImplementation((async (path: unknown, ...args: unknown[]) => {
      if (path === join(wallet, 'memories/fact.md'))
        throw Object.assign(new Error(sentinel + base), { code })
      return Reflect.apply(original, fsp, [path, ...args])
    }) as typeof fsp.lstat)
    const result = await scan(runtime)
    expect(result.status).toBe('partial')
    expect(result.issues).toContain(issue)
    neverReady(result)
  })
  it.each([
    'open',
    'read',
    'close',
  ])('reports directory %s faults and closes real handles where possible', async (point) => {
    const runtime = await own()
    const original = fsp.opendir.bind(fsp)
    let closed = false
    vi.spyOn(fsp, 'opendir').mockImplementation((async (path: unknown, ...args: unknown[]) => {
      if (point === 'open') throw new Error(sentinel)
      const handle: Dir = await Reflect.apply(original, fsp, [path, ...args])
      const close = handle.close.bind(handle)
      if (point === 'read')
        vi.spyOn(handle, 'read').mockImplementation((async () => {
          throw new Error(sentinel)
        }) as typeof handle.read)
      vi.spyOn(handle, 'close').mockImplementation((async () => {
        await close()
        closed = true
        if (point === 'close') throw new Error(sentinel)
      }) as typeof handle.close)
      return handle
    }) as typeof fsp.opendir)
    const result = await scan(runtime)
    expect(result.status).toBe('partial')
    expect(result.issues).toContain(
      point === 'close' ? 'directory-close-unconfirmed' : 'metadata-unavailable',
    )
    expect(closed).toBe(point !== 'open')
    neverReady(result)
  })
  it('detects file edits without containing directory mtime changes', async () => {
    await put('memories/fact.md')
    const runtime = await own()
    const original = fsp.opendir.bind(fsp)
    vi.spyOn(fsp, 'opendir').mockImplementation((async (path: unknown, ...args: unknown[]) => {
      const handle: Dir = await Reflect.apply(original, fsp, [path, ...args])
      if (path === join(wallet, 'memories')) {
        const close = handle.close.bind(handle)
        vi.spyOn(handle, 'close').mockImplementation((async () => {
          await close()
          await writeFile(join(wallet, 'memories/fact.md'), sentinel + '-changed')
        }) as typeof handle.close)
      }
      return handle
    }) as typeof fsp.opendir)
    const result = await scan(runtime)
    expect(result.status).toBe('partial')
    expect(result.issues).toContain('metadata-changed')
    expect(result.entries.find((e) => e.path === 'memories/fact.md')?.disposition).toBe(
      'unavailable',
    )
    neverReady(result)
  })
  it('detects a directory replaced with a symlink before descent', async () => {
    await put('memories/fact.md')
    const runtime = await own()
    const original = fsp.lstat.bind(fsp)
    const outside = join(base, 'moved')
    let swapped = false
    vi.spyOn(fsp, 'lstat').mockImplementation((async (path: unknown, ...args: unknown[]) => {
      const info = await Reflect.apply(original, fsp, [path, ...args])
      if (path === join(wallet, 'memories') && !swapped) {
        swapped = true
        await rename(join(wallet, 'memories'), outside)
        await symlink(outside, join(wallet, 'memories'))
      }
      return info
    }) as typeof fsp.lstat)
    const opened = vi.spyOn(fsp, 'opendir')
    const result = await scan(runtime)
    expect(result.status).toBe('partial')
    expect(result.issues).toContain('metadata-changed')
    expect(opened.mock.calls.some((args) => args[0] === join(wallet, 'memories'))).toBe(false)
    expect(result.entries.some((e) => e.path.endsWith('fact.md'))).toBe(false)
    neverReady(result)
  })
  it('detects a vanished file rather than silently completing', async () => {
    await put('memories/fact.md')
    const runtime = await own()
    const original = fsp.lstat.bind(fsp)
    let removed = false
    vi.spyOn(fsp, 'lstat').mockImplementation((async (path: unknown, ...args: unknown[]) => {
      const info = await Reflect.apply(original, fsp, [path, ...args])
      if (path === join(wallet, 'memories/fact.md') && !removed) {
        removed = true
        await fsp.unlink(path)
      }
      return info
    }) as typeof fsp.lstat)
    const result = await scan(runtime)
    expect(result.status).toBe('partial')
    expect(result.issues).toContain('metadata-changed')
    neverReady(result)
  })
})

interface Probe {
  event: 'busy' | 'acquired' | 'failed'
  errcode?: number
}
async function probeSqlite(): Promise<Probe> {
  const child: ChildProcess = spawn(
    process.execPath,
    [
      fileURLToPath(new URL('./fixtures/wallet-inventory-sqlite-probe.mjs', import.meta.url)),
      wallet,
    ],
    {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...process.env, DHAKIRA_E2E_MODELS: '0' },
    },
  )
  let reply: Probe | undefined
  child.on('message', (value) => {
    reply = value as Probe
  })
  const exited = new Promise<void>((resolve, reject) => {
    child.once('error', () => reject(new Error('synthetic-probe-start-failed')))
    child.once('close', (code) =>
      code === 0 ? resolve() : reject(new Error('synthetic-probe-failed')),
    )
  })
  childExits.push(exited)
  // Signal only this owned child; confirmed close before cleanup, never a PID lookup.
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
  try {
    await exited
  } finally {
    clearTimeout(timer)
  }
  if (!reply) throw new Error('synthetic-probe-no-reply')
  return reply
}
describe('actual held SQLite lease remains held through metadata inventory', () => {
  it('independent SQLite stays busy before/after guarded scan, acquires after close', async () => {
    await put('memories/ذاكرة.md')
    const runtime = await own(true)
    expect(runtime.ownershipCapability().mode).toBe('sqlite-writer-and-file-nonce')
    const before = await lstat(leasePath())
    expect(await probeSqlite()).toEqual({ event: 'busy', errcode: 5 })
    const forbidden = guardContentAndMutations()
    const result = await scan(runtime)
    expect(result.status).toBe('complete')
    expect(forbidden).toEqual([])
    expect(result.entries.some((e) => e.path.includes('owner.sqlite'))).toBe(false)
    neverReady(result)
    restore()
    expect(await probeSqlite()).toEqual({ event: 'busy', errcode: 5 })
    await runtime.assertOwned()
    const after = await lstat(leasePath())
    expect([after.dev, after.ino, after.size, after.mtimeMs]).toEqual([
      before.dev,
      before.ino,
      before.size,
      before.mtimeMs,
    ])
    await runtime.close()
    expect(await probeSqlite()).toEqual({ event: 'acquired' })
  }, 20000)
  it('real Unicode lease alias is unsupported before descent or raw access', async () => {
    const alias = '.wallet-runtime-lea\u017fe'
    const aliasDirectory = join(wallet, alias)
    const aliasFile = join(aliasDirectory, 'owner.sqlite')
    await mkdir(aliasDirectory, { mode: 0o700 })
    // Bootstrap only, SQLite owns its descriptors and closes BEFORE runtime opens.
    cleanupProven = false
    const db = new DatabaseSync(aliasFile)
    try {
      db.exec(
        'PRAGMA application_id=1145588785; PRAGMA user_version=1; CREATE TABLE runtime_lease_format (version INTEGER PRIMARY KEY CHECK (version = 1)); INSERT INTO runtime_lease_format VALUES (1)',
      )
    } finally {
      db.close()
    }
    expect(db.isOpen).toBe(false)
    cleanupProven = true
    await chmod(aliasFile, 0o600)
    const runtime = await own(true)
    const aliasInfo = await lstat(aliasFile)
    const canonicalInfo = await lstat(leasePath())
    // Non-alias filesystems still deny this unsupported root and independently
    // guard the canonical lease. Same inode is asserted wherever aliasing exists.
    if (
      (await fsp.readdir(wallet)).filter(
        (name) => name === alias || name === '.wallet-runtime-lease',
      ).length === 1
    )
      expect([aliasInfo.dev, aliasInfo.ino]).toEqual([canonicalInfo.dev, canonicalInfo.ino])
    expect(await probeSqlite()).toEqual({ event: 'busy', errcode: 5 })
    const forbidden = guardContentAndMutations()
    const original = fsp.lstat.bind(fsp)
    let aliasMetadata = 0
    vi.spyOn(fsp, 'lstat').mockImplementation((async (path: unknown, ...args: unknown[]) => {
      if (
        typeof path === 'string' &&
        (path === aliasDirectory || path.startsWith(aliasDirectory + '/'))
      ) {
        aliasMetadata++
        throw new Error('unsupported alias must be denied before metadata')
      }
      return Reflect.apply(original, fsp, [path, ...args])
    }) as typeof fsp.lstat)
    const result = await scan(runtime)
    expect(result.status).toBe('unsupported')
    expect(result.issues).toContain('unsupported-path')
    expect(result.entries.some((e) => e.path.includes('owner.sqlite'))).toBe(false)
    expect(aliasMetadata).toBe(0)
    expect(forbidden).toEqual([])
    neverReady(result)
    restore()
    expect(await probeSqlite()).toEqual({ event: 'busy', errcode: 5 })
    await runtime.close()
    expect(await probeSqlite()).toEqual({ event: 'acquired' })
  }, 20000)
})

describe('inventory authority and final coverage checks', () => {
  it('final real owner-guard failure returns unavailable, never a complete inventory', async () => {
    await put('memories/fact.md')
    const runtime = await own()
    const originalOpen = fsp.open.bind(fsp)
    const originalDirectory = fsp.opendir.bind(fsp)
    let armed = false
    vi.spyOn(fsp, 'opendir').mockImplementation((async (path: unknown, ...args: unknown[]) => {
      armed = true
      return Reflect.apply(originalDirectory, fsp, [path, ...args])
    }) as typeof fsp.opendir)
    vi.spyOn(fsp, 'open').mockImplementation((async (path: unknown, ...args: unknown[]) => {
      if (armed && path === noncePath()) throw new Error(sentinel)
      return Reflect.apply(originalOpen, fsp, [path, ...args])
    }) as typeof fsp.open)
    const result = await scan(runtime)
    expect(armed).toBe(true)
    expect(result.status).toBe('unavailable')
    expect(result.issues).toContain('activity-unavailable')
    expect(runtime.status().phase).toBe('draining')
    neverReady(result)
    // Only failure injection affected the guard; restore before actual close.
    restore()
    await runtime.close()
  })
  it('rejects a repeated directory entry rather than reporting duplicate complete coverage', async () => {
    const runtime = await own()
    const original = fsp.opendir.bind(fsp)
    let reads = 0
    vi.spyOn(fsp, 'opendir').mockImplementation((async (path: unknown, ...args: unknown[]) => {
      const handle: Dir = await Reflect.apply(original, fsp, [path, ...args])
      vi.spyOn(handle, 'read').mockImplementation((async () => {
        reads++
        return { name: '.wallet-runtime-control.same' } as Dirent
      }) as typeof handle.read)
      return handle
    }) as typeof fsp.opendir)
    const result = await scan(runtime)
    expect(reads).toBe(2)
    expect(result.entries).toHaveLength(1)
    expect(result.status).toBe('partial')
    expect(result.issues).toContain('metadata-changed')
    neverReady(result)
  })
  it('root metadata cannot silently turn a non-directory into an empty complete wallet', async () => {
    await put('profile.md')
    const runtime = await own()
    const original = fsp.lstat.bind(fsp)
    const fileInfo = await lstat(join(wallet, 'profile.md'))
    vi.spyOn(fsp, 'lstat').mockImplementation((async (path: unknown, ...args: unknown[]) => {
      if (path === wallet) return fileInfo
      return Reflect.apply(original, fsp, [path, ...args])
    }) as typeof fsp.lstat)
    const result = await scan(runtime)
    expect(result.status).toBe('unsupported')
    expect(result.enumeration).toBe('not-started')
    expect(result.issues).toContain('unsupported-root')
    neverReady(result)
  })
  it('intercepts a deliberate guard self-check before the real operation, then scans safely', async () => {
    const runtime = await own(true)
    const forbidden = guardContentAndMutations()
    // The guard throws synchronously BEFORE calling fs; this is not a raw read
    // and cannot close a descriptor or demonstrate/reproduce lock loss.
    expect(() => fsp.readFile(leasePath())).toThrow('forbidden-fixture-operation')
    expect(() => fsp.open(leasePath(), 'r')).toThrow('forbidden-fixture-operation')
    expect(() => crypto.createHash('sha256')).toThrow('forbidden-fixture-operation')
    expect(forbidden).toEqual(['readFile', 'open', 'hash'])
    forbidden.length = 0
    const result = await scan(runtime)
    expect(result.status).toBe('complete')
    expect(forbidden).toEqual([])
    neverReady(result)
    restore()
    expect(await probeSqlite()).toEqual({ event: 'busy', errcode: 5 })
    await runtime.close()
    expect(await probeSqlite()).toEqual({ event: 'acquired' })
  }, 20000)
})
