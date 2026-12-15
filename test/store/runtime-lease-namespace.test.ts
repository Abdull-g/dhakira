import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsp, { lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  classifyRuntimeControlPath,
  RUNTIME_LEASE_DIRECTORY,
} from '../../src/store/runtime-lease-namespace.js'
import { openLeasedWalletRuntime } from '../../src/store/wallet-runtime.js'

afterEach(() => {
  vi.restoreAllMocks()
  syncBuiltinESMExports()
})
describe('metadata-only reserved control namespace classifier', () => {
  it.each([
    '.wallet-runtime-lease',
    '.wallet-runtime-lease/owner.sqlite',
    '.wallet-runtime-lease/owner.sqlite-journal',
    '.wallet-runtime-lease/owner.sqlite-wal',
    '.wallet-runtime-lease/owner.sqlite-shm',
    '.wallet-runtime-lease/unexpected/anything',
    '.wallet-runtime-lease.sqlite',
    '.wallet-runtime-lease.sqlite-journal',
    '.wallet-runtime-control.json',
    '.wallet-runtime-control.random.tmp',
    '.wallet-runtime.lock',
    '.wallet-runtime.recovery',
    '.wallet-write.lock',
    '.wallet-write.recovery',
    '.pid',
    '.WALLET-RUNTIME-LEASE/owner.sqlite',
  ])('excludes %s before any descriptor open', (path) => {
    expect(classifyRuntimeControlPath(path)).toBe('reserved')
  })
  it.each([
    '',
    '/absolute',
    '../outside',
    'a/../b',
    './ordinary',
    'a//b',
    'a/',
    'C:wallet',
    'a\\b',
    'a\0b',
  ])('rejects ambiguous %s paths rather than normalizing after open', (path) => {
    expect(classifyRuntimeControlPath(path)).toBe('invalid')
  })
  it.each([
    'memories/fact.md',
    'sources/capture-plans/id.json',
    'turns/date/turn.md',
    'memories/.wallet-runtime-lease.md',
  ])('does not call ordinary content %s safe for export', (path) => {
    // Ordinary != exportable. Parent still needs an allowlist, containment,
    // symlink/multilink rejection, policy and coherent journal validation.
    expect(classifyRuntimeControlPath(path)).toBe('ordinary')
  })

  it.each([
    '.wallet-runtime-lea\u017fe/owner.sqlite',
    '.wallet-runtime-\u00adlease/owner.sqlite',
    '.wallet-runtime-\u200blease/owner.sqlite',
    '.wallet-runtime-\u200clease/owner.sqlite',
    '.wallet-runtime-\u200dlease/owner.sqlite',
    '.wallet-runtime-\u034flease/owner.sqlite',
    '.wallet-runtime-\ufefflease/owner.sqlite',
    '.wallet-runtime-\ufe0flease/owner.sqlite',
  ])('rejects unsupported non-ASCII root spelling %s before descent', (path) => {
    expect(classifyRuntimeControlPath(path)).toBe('invalid')
  })

  it.each([
    'memories/ذاكرة.md',
    'turns/é/turn.md',
    'sources/ملاحظات.json',
  ])('preserves Unicode descendants under an ordinary ASCII root: %s', (path) => {
    expect(classifyRuntimeControlPath(path)).toBe('ordinary')
  })

  it('a real Unicode directory spelling cannot reach descriptor access through the scanner', async () => {
    const wallet = await realpath(await mkdtemp(join(tmpdir(), 'lease-alias-metadata-')))
    const alias = '.wallet-runtime-lea\u017fe'
    // Metadata-only fixture, deliberately NOT a held SQLite database. The
    // independent real-held-lease probe covers contention without raw opens.
    await mkdir(join(wallet, alias), { mode: 0o700 })
    const privatePath = join(wallet, alias, 'owner.sqlite')
    await writeFile(privatePath, 'synthetic private control sentinel', { mode: 0o600 })
    await mkdir(join(wallet, 'memories'))
    await writeFile(join(wallet, 'memories', 'ذاكرة.md'), 'ordinary synthetic content')
    const privateInfo = await lstat(privatePath)
    const forbidden: string[] = []
    const loaded: string[] = []
    const original = fsp.readFile.bind(fsp)
    vi.spyOn(fsp, 'readFile').mockImplementation((async (
      candidate: unknown,
      ...args: unknown[]
    ) => {
      if (typeof candidate !== 'string') throw new Error('Unexpected fixture path type')
      const info = await lstat(candidate)
      if (info.dev === privateInfo.dev && info.ino === privateInfo.ino) {
        forbidden.push(relative(wallet, candidate))
        // Fail BEFORE the real operation, never after opening a protected inode.
        throw new Error('Forbidden descriptor access to private control')
      }
      return Reflect.apply(original, fsp, [candidate, ...args])
    }) as typeof fsp.readFile)
    try {
      const canonicalInfo = await lstat(
        join(wallet, RUNTIME_LEASE_DIRECTORY, 'owner.sqlite'),
      ).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      // Some filesystems support this casefold alias, others do not. The policy
      // is conservative on both; actual same-inode equality is checked where present.
      if (canonicalInfo) {
        expect(canonicalInfo.dev).toBe(privateInfo.dev)
        expect(canonicalInfo.ino).toBe(privateInfo.ino)
      }
      async function scan(rel = ''): Promise<void> {
        for (const name of await readdir(join(wallet, rel))) {
          const candidate = rel ? rel + '/' + name : name
          if (classifyRuntimeControlPath(candidate) !== 'ordinary') continue
          const full = join(wallet, candidate)
          const info = await lstat(full)
          if (info.isSymbolicLink()) continue
          if (info.isDirectory()) await scan(candidate)
          else if (info.isFile() && info.nlink === 1) {
            try {
              await fsp.readFile(full, 'utf8')
              loaded.push(candidate)
            } catch {
              // The guard records a pre-open violation for the assertion below.
            }
          }
        }
      }
      await scan()
      expect(forbidden).toEqual([])
      expect(loaded).toEqual(['memories/ذاكرة.md'])
    } finally {
      vi.restoreAllMocks()
      await rm(wallet, { recursive: true, force: true })
    }
  })

  it('acquire/assert/release and a pre-open scanner never raw-open the SQLite inode or private children', async () => {
    const wallet = await realpath(await mkdtemp(join(tmpdir(), 'held-runtime-lease-no-open-')))
    const touched: string[] = []
    const check = (value: unknown) => {
      if (typeof value !== 'string') return
      const path = relative(wallet, value)
      if (path.startsWith(RUNTIME_LEASE_DIRECTORY + '/')) {
        touched.push(path)
        throw new Error('Forbidden ordinary descriptor operation on private lease inode')
      }
    }
    // POSIX any-fd-close hazard: throw BEFORE calling the real operation; do not
    // deliberately cancel an active lease to demonstrate a known VFS contract.
    const open = fsp.open.bind(fsp)
    const readFile = fsp.readFile.bind(fsp)
    const copyFile = fsp.copyFile.bind(fsp)
    const rename = fsp.rename.bind(fsp)
    const unlink = fsp.unlink.bind(fsp)
    const stream = fs.createReadStream.bind(fs)
    vi.spyOn(fsp, 'open').mockImplementation(((path: unknown, ...args: unknown[]) => {
      check(path)
      return Reflect.apply(open, fsp, [path, ...args])
    }) as typeof fsp.open)
    vi.spyOn(fsp, 'readFile').mockImplementation(((path: unknown, ...args: unknown[]) => {
      check(path)
      return Reflect.apply(readFile, fsp, [path, ...args])
    }) as typeof fsp.readFile)
    vi.spyOn(fsp, 'copyFile').mockImplementation(async (source, destination, mode) => {
      check(source)
      check(destination)
      return copyFile(source, destination, mode)
    })
    vi.spyOn(fsp, 'rename').mockImplementation(async (source, destination) => {
      check(source)
      check(destination)
      return rename(source, destination)
    })
    vi.spyOn(fsp, 'unlink').mockImplementation(async (path) => {
      check(path)
      return unlink(path)
    })
    vi.spyOn(fs, 'createReadStream').mockImplementation((path, options) => {
      check(path)
      return stream(path, options)
    })
    syncBuiltinESMExports()
    let runtime: Awaited<ReturnType<typeof openLeasedWalletRuntime>> | undefined
    try {
      runtime = await openLeasedWalletRuntime(wallet)
      await writeFile(join(wallet, 'synthetic-content.md'), 'one safe synthetic content item')
      const hashes: string[] = []
      for (const entry of await readdir(wallet)) {
        // Exclude BEFORE lstat descent, sniffing, readFile, hashing or copying.
        if (classifyRuntimeControlPath(entry) !== 'ordinary') continue
        const path = join(wallet, entry)
        const info = await lstat(path)
        if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) continue
        hashes.push(
          createHash('sha256')
            .update(await fsp.readFile(path))
            .digest('hex'),
        )
      }
      expect(hashes).toHaveLength(1)
      await runtime.assertOwned()
      await runtime.close()
      expect(await readdir(join(wallet, RUNTIME_LEASE_DIRECTORY))).toEqual(['owner.sqlite'])
      expect(touched).toEqual([])
    } finally {
      // Remove only an entirely settled synthetic test fixture, never as an
      // owner release action. Restoration occurs after actual owned close.
      await runtime?.close()
      vi.restoreAllMocks()
      syncBuiltinESMExports()
      await rm(wallet, { recursive: true, force: true })
    }
  })
})
