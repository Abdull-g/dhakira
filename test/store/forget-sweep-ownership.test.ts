import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildMemoryContent, writeMemoryFile } from '../../src/extraction/runner.js'
import type { MemoryRecord } from '../../src/extraction/types.js'
import { FactRepository } from '../../src/store/fact-repository.js'
import { ForgetSweepError, runForget } from '../../src/store/forget.js'
import {
  assertWalletWriteLock,
  inspectWalletWriteLock,
  isWalletWriteLockError,
  WALLET_WRITE_LOCK_FILE,
  WALLET_WRITE_RECOVERY_FILE,
  WalletWriteLockError,
  withWalletWriteLock,
} from '../../src/store/wallet-lock.js'

function record(id = 'mem_expired', overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id,
    text: 'Temporary synthetic fact.',
    category: 'CONTEXT',
    confidence: 'MEDIUM',
    salienceScore: 0.1,
    salienceTier: 'trivia',
    source: 'conv_fixture',
    projectId: 'tag:fixture',
    createdAt: new Date('2026-01-01'),
    validFrom: new Date('2026-01-01'),
    invalidatedAt: null,
    expiresAt: new Date('2026-01-02'),
    ...overrides,
  }
}
function backend() {
  return { update: vi.fn().mockResolvedValue(undefined) } as unknown as QMDStore
}
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
function probe(wallet: string): Promise<{ result: string; code?: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        fileURLToPath(new URL('./fixtures/wallet-lock-child.ts', import.meta.url)),
        'probe',
        wallet,
      ],
      {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: { ...process.env, DHAKIRA_E2E_MODELS: '0' },
      },
    )
    let reply: { result: string; code?: string } | undefined
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('Probe timed out'))
    }, 8000)
    child.once('message', (raw) => {
      reply = raw as typeof reply
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      if (code === 0 && reply) resolve(reply)
      else reject(new Error('Probe failed'))
    })
  })
}

let wallet: string
beforeEach(async () => {
  wallet = await mkdtemp(join(tmpdir(), 'forget-owned-'))
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(wallet, { recursive: true, force: true })
})

describe('forget whole-operation ownership', () => {
  it('returns typed BUSY and zero attempted effects when another operation owns the wallet', async () => {
    await writeMemoryFile(wallet, record())
    const original = await readFile(join(wallet, 'memories/mem_expired.md'), 'utf8')
    const entered = gate()
    const finish = gate()
    const owner = withWalletWriteLock(wallet, async () => {
      entered.resolve()
      await finish.promise
    })
    await entered.promise
    const store = backend()
    try {
      const result = await runForget(wallet, store)
      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(isWalletWriteLockError(result.error)).toBe(true)
      expect(result.error).toMatchObject({ code: 'WALLET_WRITE_BUSY' })
      expect(result.stats).toMatchObject({
        status: 'failed',
        scanned: 0,
        forgotten: 0,
        failed: 0,
        mutationAttempted: false,
        reindexAttempted: false,
      })
      expect(await readFile(join(wallet, 'memories/mem_expired.md'), 'utf8')).toBe(original)
      expect(store.update).not.toHaveBeenCalled()
    } finally {
      finish.resolve()
      await owner
    }
  })

  it('owns the lease through known stamps and awaited index refresh, excluding another process', async () => {
    await writeMemoryFile(wallet, record())
    const store = backend()
    const entered = gate()
    const finish = gate()
    vi.mocked(store.update).mockImplementation(async () => {
      await assertWalletWriteLock(wallet)
      entered.resolve()
      await finish.promise
    })
    const running = runForget(wallet, store)
    await entered.promise
    try {
      expect(
        (await new FactRepository(wallet).read('mem_expired'))?.metadata.forgottenAt,
      ).toBeTruthy()
      expect(await probe(wallet)).toMatchObject({ result: 'error', code: 'WALLET_WRITE_BUSY' })
      const competing = await runForget(wallet, backend())
      expect(!competing.ok && isWalletWriteLockError(competing.error)).toBe(true)
    } finally {
      finish.resolve()
    }
    const result = await running
    expect(result.ok && result.value).toMatchObject({
      status: 'complete',
      forgotten: 1,
      reindexed: true,
    })
    expect(await inspectWalletWriteLock(wallet)).toEqual({ status: 'unlocked' })
  }, 15000)

  it('reenters an existing owner lease down through the real stamp writer', async () => {
    await writeMemoryFile(wallet, record())
    const store = backend()
    vi.mocked(store.update).mockImplementation(async () => {
      await assertWalletWriteLock(wallet)
    })
    await withWalletWriteLock(wallet, async () => {
      const ownership = await inspectWalletWriteLock(wallet)
      const result = await runForget(wallet, store)
      expect(result.ok && result.value.forgotten).toBe(1)
      expect(await inspectWalletWriteLock(wallet)).toEqual(ownership)
      await assertWalletWriteLock(wallet)
    })
  })

  it('returns typed recovery-required without bypassing a recovery fence', async () => {
    await writeMemoryFile(wallet, record())
    await writeFile(join(wallet, WALLET_WRITE_RECOVERY_FILE), 'operator review required')
    const store = backend()
    const result = await runForget(wallet, store)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(isWalletWriteLockError(result.error)).toBe(true)
    expect(result.error).toMatchObject({ code: 'WALLET_WRITE_RECOVERY_REQUIRED' })
    expect(result.stats).toMatchObject({ scanned: 0, forgotten: 0, mutationAttempted: false })
    expect(store.update).not.toHaveBeenCalled()
  })

  it('returns known effects if lease release fails after successful writes and refresh', async () => {
    await writeMemoryFile(wallet, record())
    const store = backend()
    vi.mocked(store.update).mockImplementation(async () => {
      await writeFile(join(wallet, WALLET_WRITE_LOCK_FILE), 'unknown replacement owner')
    })
    const result = await runForget(wallet, store)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(isWalletWriteLockError(result.error)).toBe(true)
    expect(result.error).toMatchObject({ code: 'WALLET_WRITE_OWNERSHIP_LOST' })
    expect(result.stats).toMatchObject({
      status: 'partial',
      forgotten: 1,
      mutationAttempted: true,
      reindexAttempted: true,
      reindexed: true,
    })
  })
})

describe('forget known-effect accounting and unchanged policy', () => {
  it.each([
    false,
    true,
  ])('reports stamp failure truthfully (after publication=%s)', async (afterPublication) => {
    await writeMemoryFile(wallet, record())
    const before = await readFile(join(wallet, 'memories/mem_expired.md'), 'utf8')
    const originalStamp = FactRepository.prototype.stamp
    vi.spyOn(FactRepository.prototype, 'stamp').mockImplementation(async function (...args) {
      if (afterPublication) await originalStamp.apply(this, args)
      throw new Error('PRIVATE_SOURCE /private/wallet synthetic-secret')
    })
    const store = backend()
    const result = await runForget(wallet, store)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toBeInstanceOf(ForgetSweepError)
    expect(result.error.message).toBe('Forget sweep incomplete')
    expect(result.stats).toMatchObject({
      scanned: 1,
      failed: 1,
      forgotten: afterPublication ? 1 : 0,
      status: afterPublication ? 'partial' : 'failed',
      mutationAttempted: true,
      reindexAttempted: true,
      reindexed: true,
    })
    expect(result.stats.byReason.expired).toBe(afterPublication ? 1 : 0)
    expect(store.update).toHaveBeenCalledOnce()
    const after = await readFile(join(wallet, 'memories/mem_expired.md'), 'utf8')
    if (!afterPublication) expect(after).toBe(before)
    else expect(after.split('\n---\n')[1]).toBe(before.split('\n---\n')[1])
  })

  it('counts successful writes around a failed record and retries only the remaining record', async () => {
    for (const id of ['mem_a', 'mem_b', 'mem_c']) await writeMemoryFile(wallet, record(id))
    const originalStamp = FactRepository.prototype.stamp
    const spy = vi
      .spyOn(FactRepository.prototype, 'stamp')
      .mockImplementation(async function (id, field) {
        if (id === 'mem_b') throw new Error('synthetic pre-publication failure')
        await originalStamp.call(this, id, field)
      })
    const store = backend()
    const result = await runForget(wallet, store)
    expect(!result.ok && result.stats).toMatchObject({
      status: 'partial',
      scanned: 3,
      forgotten: 2,
      failed: 1,
      reindexed: true,
    })
    spy.mockRestore()
    const retry = await runForget(wallet, backend())
    expect(retry.ok && retry.value).toMatchObject({
      status: 'complete',
      scanned: 3,
      forgotten: 1,
      failed: 0,
    })
  })

  it('does not report a fulfilled but ineffective stamp as a forgotten record', async () => {
    await writeMemoryFile(wallet, record())
    vi.spyOn(FactRepository.prototype, 'stamp').mockResolvedValue(undefined)
    const result = await runForget(wallet, backend())
    expect(!result.ok && result.stats).toMatchObject({
      status: 'failed',
      forgotten: 0,
      failed: 1,
      mutationAttempted: true,
      reindexed: true,
    })
    expect(
      (await new FactRepository(wallet).read('mem_expired'))?.metadata.forgottenAt,
    ).toBeUndefined()
  })

  it('separates successful stamps from failed index refresh', async () => {
    await writeMemoryFile(wallet, record())
    const store = backend()
    vi.mocked(store.update).mockRejectedValue(new Error('PRIVATE_INDEX_PATH synthetic-secret'))
    const result = await runForget(wallet, store)
    expect(!result.ok && result.stats).toMatchObject({
      status: 'partial',
      forgotten: 1,
      failed: 0,
      reindexAttempted: true,
      reindexed: false,
    })
    expect(!result.ok && result.error.message).toBe('Forget sweep incomplete')
  })

  it('keeps known stamps and the typed error without indexing under a lost lease', async () => {
    await writeMemoryFile(wallet, record())
    const originalStamp = FactRepository.prototype.stamp
    vi.spyOn(FactRepository.prototype, 'stamp').mockImplementation(async function (...args) {
      await originalStamp.apply(this, args)
      throw new WalletWriteLockError('WALLET_WRITE_OWNERSHIP_LOST', 'synthetic ownership loss')
    })
    const store = backend()
    const result = await runForget(wallet, store)
    expect(!result.ok && result.error).toMatchObject({ code: 'WALLET_WRITE_OWNERSHIP_LOST' })
    expect(!result.ok && result.stats).toMatchObject({
      status: 'partial',
      forgotten: 1,
      failed: 1,
      reindexAttempted: false,
    })
    expect(store.update).not.toHaveBeenCalled()
  })

  it('rejects a changed source version before attempting the stamp', async () => {
    await writeMemoryFile(wallet, record())
    const originalRead = FactRepository.prototype.read
    let reads = 0
    vi.spyOn(FactRepository.prototype, 'read').mockImplementation(async function (id) {
      const result = await originalRead.call(this, id)
      if (id === 'mem_expired' && ++reads === 1) {
        await writeFile(
          join(wallet, 'memories/mem_expired.md'),
          buildMemoryContent(record(id, { text: 'Changed after enumeration.' })),
        )
      }
      return result
    })
    const stamp = vi.spyOn(FactRepository.prototype, 'stamp')
    const store = backend()
    const result = await runForget(wallet, store)
    expect(!result.ok && result.stats).toMatchObject({
      status: 'failed',
      failed: 1,
      forgotten: 0,
      mutationAttempted: false,
      reindexAttempted: false,
    })
    expect(stamp).not.toHaveBeenCalled()
    expect(await readFile(join(wallet, 'memories/mem_expired.md'), 'utf8')).toContain(
      'Changed after enumeration.',
    )
  })

  it('returns an incomplete sweep for malformed records, while counting independent known writes', async () => {
    await writeMemoryFile(wallet, record())
    await writeFile(
      join(wallet, 'memories/mem_bad.md'),
      '---\nid: [PRIVATE_RECORD\n---\nsecret fixture',
    )
    const result = await runForget(wallet, backend())
    expect(!result.ok && result.stats).toMatchObject({
      status: 'partial',
      scanned: 1,
      forgotten: 1,
      failed: 1,
      reindexed: true,
    })
    expect(!result.ok && result.error.message).toBe('Forget sweep incomplete')
  })

  it('rejects an unsafe memories directory instead of calling it an empty success', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'forget-outside-'))
    try {
      const content = buildMemoryContent(record())
      await writeFile(join(outside, 'mem_expired.md'), content)
      await symlink(outside, join(wallet, 'memories'))
      const store = backend()
      const result = await runForget(wallet, store)
      expect(!result.ok && result.stats).toMatchObject({
        status: 'failed',
        scanned: 0,
        forgotten: 0,
        failed: 1,
        mutationAttempted: false,
      })
      expect(await readFile(join(outside, 'mem_expired.md'), 'utf8')).toBe(content)
      expect(store.update).not.toHaveBeenCalled()
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  it('preserves current standard owner claims without changing the retirement policy', async () => {
    const content = buildMemoryContent(record('mem_owner', { salienceTier: 'standard' })).replace(
      /^---\n/,
      '---\nauthority: owner-confirmed\nownerConfirmed: true\n',
    )
    await new FactRepository(wallet).create('mem_owner', content)
    const store = backend()
    const result = await runForget(wallet, store)
    expect(result.ok && result.value).toMatchObject({
      status: 'complete',
      forgotten: 0,
      failed: 0,
      mutationAttempted: false,
    })
    expect((await new FactRepository(wallet).read('mem_owner'))?.content).toBe(content)
    expect(store.update).not.toHaveBeenCalled()
  })
})
