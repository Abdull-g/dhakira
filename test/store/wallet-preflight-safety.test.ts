import { spawn } from 'node:child_process'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { preflightWallet, WALLET_PREFLIGHT_LIMITS } from '../../src/store/wallet-preflight.js'
import { PreflightReader } from '../../src/store/wallet-preflight-reader.js'
import {
  openLeasedWalletRuntime,
  openWalletRuntime,
  type WalletRuntime,
} from '../../src/store/wallet-runtime.js'

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return {
    ...actual,
    open: vi.fn(actual.open),
    opendir: vi.fn(actual.opendir),
    lstat: vi.fn(actual.lstat),
  }
})
const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
let base: string
let wallet: string
let runtime: WalletRuntime | undefined
const privateText = 'PRIVATE-content-error-injection-path-provider-key'
const fact = '---\nid: one\n---\n' + privateText
beforeEach(async () => {
  vi.mocked(fs.open).mockImplementation(actual.open)
  vi.mocked(fs.opendir).mockImplementation(actual.opendir)
  vi.mocked(fs.lstat).mockImplementation(actual.lstat)
  base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'wallet-inventory-preflight-')))
  wallet = join(base, 'wallet')
  await fs.mkdir(wallet)
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.mocked(fs.open).mockImplementation(actual.open)
  vi.mocked(fs.opendir).mockImplementation(actual.opendir)
  vi.mocked(fs.lstat).mockImplementation(actual.lstat)
  await runtime?.close({ timeoutMs: 3000 })
  runtime = undefined
  await fs.rm(base, { recursive: true, force: true })
})
async function put(path = 'memories/one.md', raw = fact): Promise<void> {
  await fs.mkdir(dirname(join(wallet, path)), { recursive: true })
  await fs.writeFile(join(wallet, path), raw)
}
async function own(leased = false) {
  runtime = await (leased ? openLeasedWalletRuntime(wallet) : openWalletRuntime(wallet))
  return runtime
}
async function scan(options?: Parameters<typeof preflightWallet>[1]) {
  const owner = runtime ?? (await own())
  const result = await owner.run('preflight', () => preflightWallet(wallet, options))
  const raw = JSON.stringify(result)
  expect(raw).not.toContain(privateText)
  expect(raw).not.toContain(wallet)
  expect(result.semanticComplete).toBe(false)
  expect(result.maintenanceReady).toBe(false)
  return result
}
async function probe(): Promise<unknown> {
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL('./fixtures/wallet-inventory-sqlite-probe.mjs', import.meta.url)),
      wallet,
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: process.env },
  )
  let reply: unknown
  child.on('message', (value) => {
    reply = value
  })
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code) =>
        code === 0 ? resolve() : reject(new Error('owned-fixture-probe-failed')),
      )
    })
  } finally {
    clearTimeout(timer)
  }
  return reply
}

describe('independent content safety, finite work and actual closure', () => {
  it('repeated inspections retain at most one runtime resource registration', async () => {
    await own()
    for (let i = 0; i < 4; i++) await scan()
    expect(
      runtime?.status().resources.filter((name) => name === 'wallet-preflight-files'),
    ).toHaveLength(1)
  })
  it.each([
    '.wallet-runtime-lease/owner.sqlite',
    '.WALLET-RUNTIME-LEASE/owner.sqlite',
    '.wallet-runtime-lea\u017fe/owner.sqlite',
    '.wallet-runtime.lock',
    'config.yaml',
    'memories/../config.yaml',
    '/memories/one.md',
    'memories\\one.md',
  ])('denies %s before candidate metadata/open', async (path) => {
    const owner = await own()
    const candidateMetadata: string[] = []
    await owner.run('reject-reader-path', async () => {
      const reader = new PreflightReader(owner, WALLET_PREFLIGHT_LIMITS)
      vi.mocked(fs.lstat).mockImplementation(async (...args) => {
        candidateMetadata.push(String(args[0]))
        throw new Error('denied-before-fs')
      })
      await expect(reader.read(path)).rejects.toMatchObject({ code: 'content-path-denied' })
    })
    expect(candidateMetadata).toEqual([])
  })
  it.each([
    'symlink',
    'multiple-links',
    'directory',
  ])('independently denies %s even without trusting inventory', async (kind) => {
    await put()
    const owner = await own()
    const path = join(wallet, 'memories/alias.md')
    if (kind === 'symlink') await fs.symlink(join(wallet, 'memories/one.md'), path)
    else if (kind === 'multiple-links') await fs.link(join(wallet, 'memories/one.md'), path)
    else await fs.mkdir(path)
    const opened: string[] = []
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      opened.push(String(args[0]))
      return actual.open(...args)
    })
    await owner.run('independent-reader', async () => {
      const reader = new PreflightReader(owner, WALLET_PREFLIGHT_LIMITS)
      await expect(reader.read('memories/alias.md')).rejects.toMatchObject({
        code: 'content-path-denied',
      })
    })
    expect(opened).not.toContain(path)
  })
  it.each([
    'open',
    'read',
    'fstat',
    'encoding',
  ])('sanitizes %s faults and actually closes any owned descriptor', async (cut) => {
    await put()
    await own()
    let closed = 0
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      if (args[0] !== join(wallet, 'memories/one.md')) return actual.open(...args)
      if (cut === 'open') throw new Error(privateText)
      const handle = await actual.open(...args)
      const close = handle.close.bind(handle)
      vi.spyOn(handle, 'close').mockImplementation(async () => {
        await close()
        closed++
      })
      vi.spyOn(handle, 'readFile').mockImplementation(async () => {
        throw new Error('unbounded-reader-called')
      })
      if (cut === 'read') vi.spyOn(handle, 'read').mockRejectedValue(new Error(privateText))
      if (cut === 'fstat') vi.spyOn(handle, 'stat').mockRejectedValue(new Error(privateText))
      if (cut === 'encoding') {
        const read = handle.read.bind(handle)
        vi.spyOn(handle, 'read').mockImplementation((async (
          ...params: Parameters<typeof handle.read>
        ) => {
          const result = await read(...params)
          if (result.bytesRead) (result.buffer as Buffer)[0] = 0xff
          return result
        }) as typeof handle.read)
      }
      return handle
    })
    const result = await scan()
    expect(result.diagnostics).toContain(
      cut === 'encoding' ? 'content-encoding-invalid' : 'content-unavailable',
    )
    expect(closed).toBe(cut === 'open' ? 0 : 1)
    expect(result.resources).toBe('closed')
    expect(result.categories.facts.unvalidated).toBe(1)
  })
  it('retains a failed close and denies runtime release until actual close succeeds', async () => {
    await put()
    const owner = await own()
    let release = () => {}
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    let attempts = 0
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      const handle = await actual.open(...args)
      if (args[0] === join(wallet, 'memories/one.md')) {
        const close = handle.close.bind(handle)
        vi.spyOn(handle, 'close').mockImplementation(async () => {
          attempts++
          if (attempts === 1) throw new Error(privateText)
          await wait
          await close()
        })
      }
      return handle
    })
    try {
      const result = await scan()
      expect(result.diagnostics).toContain('file-close-unconfirmed')
      expect(result.resources).toBe('unconfirmed')
      await expect(owner.close({ timeoutMs: 20 })).rejects.toMatchObject({
        code: 'WALLET_DRAIN_PENDING',
      })
      expect(owner.status().phase).toBe('draining')
      expect(attempts).toBe(2)
      release()
      await owner.close()
      expect(owner.status().phase).toBe('closed')
      expect(result.resources).toBe('unconfirmed') // historical uncertainty is not erased
    } finally {
      release()
    }
  })
  it.each([
    'ordinary',
    'metadata-limit',
    'unknown',
    'staging',
    'invalid-limits',
    'activity-denial',
  ])('retained content close uncertainty survives %s', async (cut) => {
    await put()
    const owner = await own()
    let blocked = true
    const handles: Array<Awaited<ReturnType<typeof actual.open>>> = []
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      const handle = await actual.open(...args)
      if (args[0] === join(wallet, 'memories/one.md')) {
        handles.push(handle)
        const close = handle.close.bind(handle)
        vi.spyOn(handle, 'close').mockImplementation(async () => {
          if (blocked) throw new Error(privateText)
          await close()
        })
      }
      return handle
    })
    try {
      expect((await scan()).resources).toBe('unconfirmed')
      expect(handles).toHaveLength(1)
      expect((await handles[0].stat()).isFile()).toBe(true)
      if (cut === 'unknown') await put('unexpected.bin')
      if (cut === 'staging') await put('.atomic-' + 'a'.repeat(24))
      if (cut === 'activity-denial')
        vi.spyOn(owner, 'assertWallet').mockRejectedValueOnce(new Error(privateText))
      const options =
        cut === 'metadata-limit'
          ? { maxEntries: 1 }
          : cut === 'invalid-limits'
            ? { maxEntries: 0 }
            : undefined
      const later = await scan(options)
      expect(later.resources).toBe('unconfirmed')
      expect(later.diagnostics).toContain('file-close-unconfirmed')
      expect(later.counts.contentReads).toBe(0)
      expect(handles).toHaveLength(1) // no new content descriptor was opened
      expect((await handles[0].stat()).isFile()).toBe(true) // retained, not merely a flag
    } finally {
      blocked = false
      await owner.close()
    }
  })
  it('reports metadata directory-close uncertainty without opening content', async () => {
    await put()
    await own()
    const retained: Array<() => Promise<void>> = []
    vi.mocked(fs.opendir).mockImplementation(async (...args) => {
      const directory = await actual.opendir(...args)
      const close = directory.close.bind(directory)
      retained.push(() => close())
      vi.spyOn(directory, 'close').mockRejectedValue(new Error(privateText))
      return directory
    })
    try {
      const result = await scan()
      expect(result.resources).toBe('unconfirmed')
      expect(result.diagnostics).toContain('directory-close-unconfirmed')
      expect(result.counts.contentReads).toBe(0)
    } finally {
      for (const close of retained) await close()
    }
    vi.mocked(fs.opendir).mockImplementation(actual.opendir)
    const later = await scan()
    expect(later.resources).toBe('unconfirmed')
    expect(later.counts.contentReads).toBe(0)
    expect(later.diagnostics).toContain('directory-close-unconfirmed')
  })
  it('bounds a growing descriptor read and detects changed size without readFile', async () => {
    await put()
    await own()
    let requested = 0
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      const handle = await actual.open(...args)
      if (args[0] === join(wallet, 'memories/one.md')) {
        vi.spyOn(handle, 'readFile').mockRejectedValue(new Error('never-readFile'))
        vi.spyOn(handle, 'read').mockImplementation((async (
          buffer: Buffer,
          offset: number,
          length: number,
        ) => {
          requested += length
          buffer.fill(97, offset, offset + length)
          return { bytesRead: length, buffer }
        }) as typeof handle.read)
      }
      return handle
    })
    const result = await scan()
    expect(requested).toBe(Buffer.byteLength(fact) + 1)
    expect(result.diagnostics).toContain('content-changed')
  })
  it('caps repeated short reads by work, not only by final file bytes', async () => {
    await put('memories/one.md', fact + 'a'.repeat(1024))
    const owner = await own()
    let reads = 0
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      const handle = await actual.open(...args)
      if (args[0] === join(wallet, 'memories/one.md')) {
        vi.spyOn(handle, 'read').mockImplementation((async (buffer: Buffer, offset: number) => {
          reads++
          buffer[offset] = 97
          return { bytesRead: 1, buffer }
        }) as typeof handle.read)
      }
      return handle
    })
    const result = await owner.run('bounded-short-reads', () =>
      preflightWallet(wallet, { maxWork: 64 }),
    )
    expect(result.diagnostics).toContain('work-limit')
    expect(reads).toBeGreaterThan(0)
    expect(reads).toBeLessThan(64)
    expect(result.counts.work).toBe(64)
    expect(result.resources).toBe('closed')
  })
  it('keeps the real held lease busy while refusing private inode and credential opens', async () => {
    await put()
    await put('config.yaml', privateText)
    const owner = await own(true)
    expect(await probe()).toEqual({ event: 'busy', errcode: 5 })
    const forbidden: string[] = []
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      const path = String(args[0])
      if (path.includes('.wallet-runtime-lease') || path.endsWith('/config.yaml')) {
        forbidden.push(path)
        throw new Error('intercepted-before-private-open')
      }
      return actual.open(...args)
    })
    const result = await scan()
    expect(result.categories.facts.checked).toBe(1)
    expect(forbidden).toEqual([])
    expect(await probe()).toEqual({ event: 'busy', errcode: 5 })
    await owner.close()
    expect(await probe()).toEqual({ event: 'acquired' })
  }, 20000)
})
