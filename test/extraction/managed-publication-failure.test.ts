import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { withProcessingActivity, withProcessingEffect } from '../../src/store/automatic-privacy.js'
import {
  admitOwnerPrivacy,
  assertOwnerPrivacyTicket,
  type PrivacyAdmissionRequest,
  readOwnerPrivacy,
} from '../../src/store/owner-privacy.js'
import { openWalletRuntime, type WalletRuntime } from '../../src/store/wallet-runtime.js'

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})
const native = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
let wallet: string, owner: WalletRuntime
const handles: Awaited<ReturnType<typeof fs.open>>[] = []
const releases: Array<() => void> = []
const jobs: Promise<unknown>[] = []
const binding: PrivacyAdmissionRequest = {
  purpose: 'processing',
  scope: {
    projectId: 'explicit:processing-failure',
    projectSource: 'explicit',
    tool: 'codex',
    nativeSessionId: 'native-failure-control',
  },
}
beforeEach(async () => {
  vi.clearAllMocks()
  handles.length = 0
  vi.mocked(fs.open).mockImplementation(async (...args) => {
    const h = await native.open(...args)
    handles.push(h)
    return h
  })
  wallet = await fs.mkdtemp(join(tmpdir(), 'processing-publication-'))
  await fs.writeFile(join(wallet, 'config.yaml'), 'incognito: false\n')
  owner = await openWalletRuntime(wallet)
})
afterEach(async () => {
  for (const release of releases.splice(0)) release()
  await Promise.allSettled(jobs.splice(0))
  await owner.close({ timeoutMs: 2000 })
  expect(owner.status().phase).toBe('closed')
  expect(handles.every((h) => h.fd === -1)).toBe(true)
  vi.restoreAllMocks()
  await fs.rm(wallet, { recursive: true, force: true })
})
it.each([
  'write',
  'sync',
  'rename',
  'close',
] as const)('native %s rejection after its effect revokes old and fresh processing authority', async (fault) => {
  await withProcessingActivity(
    wallet,
    async () => {
      const old = await admitOwnerPrivacy(owner, binding)
      const failure = new Error('synthetic post-native publication rejection')
      const first = join(wallet, 'effect.tmp'),
        last = join(wallet, 'effect.txt')
      await expect(
        withProcessingEffect(wallet, async () => {
          const h = await fs.open(first, 'wx', 0o600)
          if (fault === 'write') {
            const real = h.writeFile.bind(h)
            vi.spyOn(h, 'writeFile').mockImplementation(async (data, options) => {
              await real(data, options)
              throw failure
            })
          }
          if (fault === 'sync') {
            const real = h.sync.bind(h)
            vi.spyOn(h, 'sync').mockImplementation(async () => {
              await real()
              throw failure
            })
          }
          if (fault === 'close') {
            const real = h.close.bind(h)
            vi.spyOn(h, 'close').mockImplementation(async () => {
              await real()
              throw failure
            })
          }
          try {
            await h.writeFile('actual synthetic publication', 'utf8')
            await h.sync()
          } finally {
            await h.close()
          }
          if (fault === 'rename') {
            vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args) => {
              await native.rename(...args)
              throw failure
            })
            await fs.rename(first, last)
          }
        }),
      ).rejects.toBe(failure)
      // The native effect happened; no rollback or successful acknowledgement is claimed.
      expect(await fs.readFile(fault === 'rename' ? last : first, 'utf8')).toBe(
        'actual synthetic publication',
      )
      expect(() => assertOwnerPrivacyTicket(owner, old, binding)).toThrow()
      await expect(admitOwnerPrivacy(owner, binding)).rejects.toMatchObject({
        code: 'privacy_blocked',
      })
      expect((await readOwnerPrivacy(owner)).effective.processing).toBe('blocked')
      let laterEffect = 0
      await expect(
        withProcessingEffect(wallet, async () => {
          laterEffect++
        }),
      ).rejects.toThrow()
      expect(laterEffect).toBe(0)
    },
    owner,
  )
})
it('healthy native publication preserves old and fresh tickets', async () => {
  await withProcessingActivity(
    wallet,
    async () => {
      const old = await admitOwnerPrivacy(owner, binding)
      await withProcessingEffect(wallet, async () => {
        const h = await fs.open(join(wallet, 'healthy.txt'), 'wx', 0o600)
        try {
          await h.writeFile('healthy')
          await h.sync()
        } finally {
          await h.close()
        }
      })
      expect(() => assertOwnerPrivacyTicket(owner, old, binding)).not.toThrow()
      await expect(admitOwnerPrivacy(owner, binding)).resolves.toBeDefined()
      expect((await readOwnerPrivacy(owner)).effective.processing).toBe('allowed')
    },
    owner,
  )
})
it('a typed zero-content-effect validation result does not poison permission', async () => {
  await withProcessingActivity(
    wallet,
    async () => {
      const old = await admitOwnerPrivacy(owner, binding)
      const result = await withProcessingEffect(wallet, async () => ({
        ok: false,
        code: 'validation-only',
      }))
      expect(result).toEqual({ ok: false, code: 'validation-only' })
      expect(() => assertOwnerPrivacyTicket(owner, old, binding)).not.toThrow()
      await expect(admitOwnerPrivacy(owner, binding)).resolves.toBeDefined()
      await expect(fs.stat(join(wallet, 'effect.tmp'))).rejects.toMatchObject({ code: 'ENOENT' })
    },
    owner,
  )
})

it('config failure revokes processing while its actual native close is still pending', async () => {
  await withProcessingActivity(
    wallet,
    async () => {
      const old = await admitOwnerPrivacy(owner, binding)
      let entered!: () => void, release!: () => void
      const closing = new Promise<void>((resolve) => {
        entered = resolve
      })
      const released = new Promise<void>((resolve) => {
        release = resolve
      })
      releases.push(release)
      let armed = true,
        held: Awaited<ReturnType<typeof fs.open>> | undefined
      vi.mocked(fs.open).mockImplementation(async (...args) => {
        const h = await native.open(...args)
        handles.push(h)
        if (armed && String(args[0]) === join(wallet, 'config.yaml')) {
          armed = false
          held = h
          const read = h.read,
            close = h.close.bind(h)
          vi.spyOn(h, 'read').mockImplementation(async (...readArgs) => {
            await Reflect.apply(read, h, readArgs)
            throw new Error('synthetic known config read failure')
          })
          vi.spyOn(h, 'close').mockImplementation(async () => {
            entered()
            await released
            await close()
          })
        }
        return h
      })
      const pending = withProcessingEffect(wallet, () => readOwnerPrivacy(owner))
      jobs.push(pending)
      let settled = false
      void pending.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        },
      )
      await closing
      expect(held?.fd).toBeGreaterThanOrEqual(0)
      expect(settled).toBe(false)
      expect(() => assertOwnerPrivacyTicket(owner, old, binding)).toThrow()
      await expect(admitOwnerPrivacy(owner, binding)).rejects.toMatchObject({
        code: 'privacy_blocked',
      })
      release()
      await expect(pending).rejects.toThrow()
      expect(held?.fd).toBe(-1)
      expect((await readOwnerPrivacy(owner)).effective.processing).toBe('blocked')
      await expect(admitOwnerPrivacy(owner, binding)).rejects.toMatchObject({
        code: 'privacy_blocked',
      })
    },
    owner,
  )
})
