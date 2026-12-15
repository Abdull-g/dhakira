import type { FileHandle } from 'node:fs/promises'
import * as fs from 'node:fs/promises'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, request, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { getDefaults } from '../../src/config/defaults.js'
import { handleOwnerPrivacyApi } from '../../src/dashboard/owner-privacy-api.js'
import { bindOwnerPrivacyMirror } from '../../src/store/owner-privacy-mirror.js'
import { gate, proveClosed, waitForPrivacyIdle } from '../helpers/owner-privacy-activation.js'

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})
const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')

import * as core from '../../src/store/owner-privacy.js'
import { openWalletRuntime } from '../../src/store/wallet-runtime.js'

it('M01/M02 deny-only reader seeds without enrollment and stays owner-bound', async () => {
  const wallet = await realpath(await mkdtemp(join(tmpdir(), 'owner-privacy-mirror-')))
  await writeFile(join(wallet, 'config.yaml'), 'incognito: false')
  const owner = await openWalletRuntime(wallet)
  let reader: () => boolean = () => true
  try {
    const create = Reflect.get(core, 'createOwnerPrivacyIncognitoReader') as (
      runtime: typeof owner,
    ) => () => boolean
    expect(typeof create).toBe('function')
    expect(() => create(owner)).toThrow()
    await owner.run('startup', async () => {
      reader = create(owner)
      expect(reader()).toBe(true)
      await core.readOwnerPrivacy(owner)
      expect(reader()).toBe(false)
      expect(await readFile(join(wallet, 'config.yaml'), 'utf8')).toBe('incognito: false')
    })
    const before = owner.status()
    for (let i = 0; i < 100; i++) expect(reader()).toBe(false)
    expect(owner.status()).toEqual(before)
    owner.beginDrain()
    expect(reader()).toBe(true)
  } finally {
    await owner.close({ timeoutMs: 2000 })
    expect(reader()).toBe(true)
    console.log('C1_MIRROR_OWNER', owner.status())
    await rm(wallet, { recursive: true, force: true })
  }
})

async function fixture(
  work: (context: {
    wallet: string
    owner: Awaited<ReturnType<typeof openWalletRuntime>>
    config: ReturnType<typeof getDefaults>
    handles: FileHandle[]
  }) => Promise<void>,
) {
  const wallet = await realpath(await mkdtemp(join(tmpdir(), 'owner-privacy-mirror-fault-')))
  await actual.writeFile(join(wallet, 'config.yaml'), 'incognito: false')
  const handles: FileHandle[] = []
  vi.mocked(fs.open).mockImplementation(async (...args) => {
    const handle = await actual.open(...args)
    handles.push(handle)
    return handle
  })
  const owner = await openWalletRuntime(wallet)
  const config = getDefaults()
  config.walletDir = wallet
  try {
    await owner.run('startup:mirror', () => bindOwnerPrivacyMirror(config, owner))
    await work({ wallet, owner, config, handles })
  } finally {
    await owner.close({ timeoutMs: 3000 })
    await proveClosed(handles, 'mirror')
    vi.mocked(fs.open).mockImplementation(actual.open)
    await rm(wallet, { recursive: true, force: true })
  }
}
async function change(owner: Awaited<ReturnType<typeof openWalletRuntime>>, enabled: boolean) {
  const before = await core.readOwnerPrivacy(owner)
  const p = await core.previewOwnerPrivacy(owner, {
    expectedRevision: before.revision!,
    change: { kind: 'set-paused', enabled },
  })
  return core.commitOwnerPrivacy(owner, {
    operationId: p.operationId,
    previewDigest: p.previewDigest,
    expectedRevision: p.expectedRevision,
    confirmation: 'apply',
  })
}
it('M04/M05/M06 exact no-op, direct ABA, historical snapshot cannot unpause live getter', async () =>
  fixture(async ({ owner, config, wallet }) => {
    await owner.run('timeline', async () => {
      const before = await core.readOwnerPrivacy(owner)
      const copied = { ...config }
      expect(copied.incognito).toBe(false)
      expect(await change(owner, false)).toMatchObject({
        changed: false,
        toRevision: before.revision,
      })
      expect(await actual.readFile(join(wallet, 'config.yaml'), 'utf8')).toBe('incognito: false')
      const p = await core.previewOwnerPrivacy(owner, {
        expectedRevision: before.revision!,
        change: { kind: 'set-paused', enabled: true },
      })
      const task = core.commitOwnerPrivacy(owner, {
        operationId: p.operationId,
        previewDigest: p.previewDigest,
        expectedRevision: p.expectedRevision,
        confirmation: 'apply',
      })
      expect(config.incognito).toBe(true)
      expect(copied.incognito).toBe(false)
      expect(before.paused).toBe(false)
      await task
      const pausedBytes = await actual.readFile(join(wallet, 'config.yaml'), 'utf8')
      expect((await change(owner, true)).changed).toBe(false)
      expect(await actual.readFile(join(wallet, 'config.yaml'), 'utf8')).toBe(pausedBytes)
      await change(owner, false)
      expect(config.incognito).toBe(false)
      expect((await core.readOwnerPrivacy(owner)).revision).not.toBe(before.revision)
      expect((await core.readOwnerPrivacyOperation(owner, p.operationId)).historical).toBe(true)
      expect(config.incognito).toBe(false)
      expect(() => {
        config.incognito = true
      }).toThrow()
      expect(Object.getOwnPropertyDescriptor(config, 'incognito')).toMatchObject({
        enumerable: true,
        configurable: false,
        set: undefined,
      })
      await bindOwnerPrivacyMirror(config, owner)
    })
  }))
it('M08 actual read failure invalidates getter before held native close; good read cannot reopen', async () =>
  fixture(async ({ owner, config, wallet, handles }) => {
    const failed = gate(),
      release = gate()
    let armed = true
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      const h = await actual.open(...args)
      handles.push(h)
      if (String(args[0]) === join(wallet, 'config.yaml') && armed) {
        armed = false
        const read = h.read.bind(h),
          close = h.close.bind(h)
        h.read = (async (...params: Parameters<typeof h.read>) => {
          await read(...params)
          throw new Error('synthetic native read failure')
        }) as typeof h.read
        h.close = async () => {
          failed.resolve()
          await release.promise
          await close()
        }
      }
      return h
    })
    const reading = owner.run('failed-read', () => core.readOwnerPrivacy(owner))
    try {
      await failed.promise
      expect(config.incognito).toBe(true)
      expect(handles.some((h) => h.fd !== -1)).toBe(true)
      await owner.run('healthy-inspection', async () => {
        expect((await core.readOwnerPrivacy(owner)).paused).toBe(false)
      })
      expect(config.incognito).toBe(true)
    } finally {
      release.resolve()
      await reading
    }
  }))
it('M07 native directory-sync failure after rename keeps durable false/receipt uncertain/deny sticky', async () =>
  fixture(async ({ owner, config, wallet, handles }) => {
    await owner.run('pause', () => change(owner, true))
    let armed = true
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      const h = await actual.open(...args)
      handles.push(h)
      if (String(args[0]) === wallet && armed) {
        armed = false
        const sync = h.sync.bind(h)
        h.sync = async () => {
          await sync()
          throw new Error('synthetic directory sync uncertainty')
        }
      }
      return h
    })
    await owner.run('resume-fault', async () => {
      expect(await change(owner, false)).toMatchObject({ state: 'unconfirmed', durable: false })
      expect(await actual.readFile(join(wallet, 'config.yaml'), 'utf8')).toContain(
        'incognito: false',
      )
      expect((await core.readOwnerPrivacy(owner)).paused).toBe(false)
      expect(config.incognito).toBe(true)
    })
  }))
it('M01/M02 same-object binding refuses descriptors, foreign wallet and closed successor', async () =>
  fixture(async ({ owner, config, wallet }) => {
    const frozen = getDefaults()
    frozen.walletDir = wallet
    Object.freeze(frozen)
    await owner.run('invalid-descriptors', async () => {
      await expect(bindOwnerPrivacyMirror(frozen, owner)).rejects.toMatchObject({
        code: 'config_unavailable',
      })
      const wrong = getDefaults()
      wrong.walletDir = wallet + '/other'
      await expect(bindOwnerPrivacyMirror(wrong, owner)).rejects.toMatchObject({
        code: 'owner_required',
      })
    })
    await owner.close()
    expect(config.incognito).toBe(true)
    const successor = await openWalletRuntime(wallet)
    try {
      await successor.run('successor', async () => {
        await expect(bindOwnerPrivacyMirror(config, successor)).rejects.toMatchObject({
          code: 'owner_required',
        })
        expect(config.incognito).toBe(true)
      })
    } finally {
      await successor.close()
    }
  }))

it.each(['timeout', 'disconnect', 'drain'] as const)(
  'M03/M09/M11 resume held at real readback close: %s',
  async (mode) =>
    fixture(async ({ wallet, owner, config, handles }) => {
      await owner.run('pause', () => change(owner, true))
      const entered = gate(),
        release = gate()
      let armed = true,
        response: ServerResponse | undefined,
        closed = 0
      const tasks: Promise<unknown>[] = []
      let server: Server | undefined
      vi.mocked(fs.open).mockImplementation(async (...args) => {
        const h = await actual.open(...args)
        handles.push(h)
        // Observe only public config bytes, never runtime private lease contents.
        if (
          String(args[0]) === join(wallet, 'config.yaml') &&
          armed &&
          (await actual.readFile(join(wallet, 'config.yaml'), 'utf8')).includes('incognito: false')
        ) {
          armed = false
          const close = h.close.bind(h)
          h.close = async () => {
            entered.resolve()
            await release.promise
            await close()
          }
        }
        return h
      })
      let client: ReturnType<typeof request> | undefined
      try {
        server = createServer((req, res) => {
          response = res
          res.once('close', () => closed++)
          const t = owner.run('http:resume', async () => {
            await handleOwnerPrivacyApi(req, res, owner, { observerTimeoutMs: 100 })
          })
          tasks.push(t)
          void t.catch(() => {
            if (!res.destroyed) {
              res.writeHead(503)
              res.end('{}')
            }
          })
        })
        await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
        const port = (server.address() as { port: number }).port
        const observation = new Promise<{ status: number; body: Record<string, unknown> } | null>(
          (resolve, reject) => {
            client = request(
              {
                host: '127.0.0.1',
                port,
                path: '/api/incognito',
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'X-Dhakira-Client': 'cli',
                  Connection: 'close',
                },
              },
              (res) => {
                let text = ''
                res.on('data', (b) => (text += b))
                res.once('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text) }))
              },
            )
            client.once('error', (error) => (mode === 'disconnect' ? resolve(null) : reject(error)))
            client.end(JSON.stringify({ enabled: false }))
          },
        )
        await entered.promise
        expect(config.incognito).toBe(true)
        expect(await actual.readFile(join(wallet, 'config.yaml'), 'utf8')).toContain(
          'incognito: false',
        )
        if (mode === 'disconnect') client!.destroy()
        const observed = await observation
        if (observed) {
          expect(observed.status).toBe(503)
          expect(observed.body.code).toBe('publication_unconfirmed')
          expect(observed.body).not.toHaveProperty('state')
        }
        await Promise.all(tasks)
        expect(owner.status().pending).toContain('owner-privacy:legacy-set')
        expect(response!.listenerCount('close')).toBe(0)
        if (mode === 'drain') owner.beginDrain()
        release.resolve()
        await waitForPrivacyIdle(owner)
        expect(config.incognito).toBe(mode === 'drain')
        expect(armed).toBe(false)
      } finally {
        release.resolve()
        client?.destroy()
        await Promise.allSettled(tasks)
        if (server?.listening) await new Promise<void>((resolve) => server!.close(() => resolve()))
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(closed).toBe(1)
        console.log(
          'C1_RESUME_OBSERVER',
          JSON.stringify({
            mode,
            responseClosed: closed,
            tasks: tasks.length,
            serverClosed: !server?.listening,
          }),
        )
      }
    }),
  15000,
)

it('M10 actual owner assertion loss remains denied after breadcrumb restoration', async () =>
  fixture(async ({ owner, config, wallet }) => {
    const lock = join(wallet, '.wallet-runtime.lock')
    const bytes = await actual.readFile(lock)
    await actual.writeFile(lock, 'invalid synthetic owner record')
    await expect(owner.assertOwned()).rejects.toBeDefined()
    expect(config.incognito).toBe(true)
    expect(owner.status().phase).toBe('draining')
    await actual.writeFile(lock, bytes)
    await owner.assertOwned()
    expect(config.incognito).toBe(true)
    expect(owner.status().phase).toBe('draining')
  }))
it('M04 pending exact no-op lane does not falsely deny while held at native config close', async () =>
  fixture(async ({ owner, config, wallet, handles }) => {
    const held = gate(),
      release = gate()
    await owner.run('noop', async () => {
      const before = await core.readOwnerPrivacy(owner)
      const preview = await core.previewOwnerPrivacy(owner, {
        expectedRevision: before.revision!,
        change: { kind: 'set-paused', enabled: false },
      })
      let armed = true
      vi.mocked(fs.open).mockImplementation(async (...args) => {
        const h = await actual.open(...args)
        handles.push(h)
        if (String(args[0]) === join(wallet, 'config.yaml') && armed) {
          armed = false
          const close = h.close.bind(h)
          h.close = async () => {
            held.resolve()
            await release.promise
            await close()
          }
        }
        return h
      })
      const task = core.commitOwnerPrivacy(owner, {
        operationId: preview.operationId,
        previewDigest: preview.previewDigest,
        expectedRevision: preview.expectedRevision,
        confirmation: 'apply',
      })
      try {
        await held.promise
        expect(config.incognito).toBe(false)
      } finally {
        release.resolve()
        expect(await task).toMatchObject({
          changed: false,
          state: 'complete',
          toRevision: before.revision,
        })
      }
      expect(await actual.readFile(join(wallet, 'config.yaml'), 'utf8')).toBe('incognito: false')
    })
  }))
it('M05 two independent bound owners never couple their early-denial state', async () =>
  fixture(async ({ owner, config }) => {
    const wallet = await realpath(await mkdtemp(join(tmpdir(), 'owner-privacy-mirror-second-')))
    const second = await openWalletRuntime(wallet),
      other = getDefaults()
    other.walletDir = wallet
    try {
      await second.run('startup', () => bindOwnerPrivacyMirror(other, second))
      expect(other.incognito).toBe(false)
      await owner.run('first-pause', () => change(owner, true))
      expect(config.incognito).toBe(true)
      expect(other.incognito).toBe(false)
      await second.run('second-pause', () => change(second, true))
      await owner.run('first-resume', () => change(owner, false))
      expect(config.incognito).toBe(false)
      expect(other.incognito).toBe(true)
    } finally {
      await second.close()
      await rm(wallet, { recursive: true, force: true })
    }
  }))

it('M09 new alias intent after held current-read rechecks actual draining phase without publication', async () =>
  fixture(async ({ owner, config, wallet, handles }) => {
    const hold = gate(),
      release = gate()
    let armed = true
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      const h = await actual.open(...args)
      handles.push(h)
      if (String(args[0]) === join(wallet, 'config.yaml') && armed) {
        armed = false
        const close = h.close.bind(h)
        h.close = async () => {
          hold.resolve()
          await release.promise
          await close()
        }
      }
      return h
    })
    const server = createServer((req, res) => {
      void owner.run('http:drain-before-commit', async () => {
        await handleOwnerPrivacyApi(req, res, owner, { observerTimeoutMs: 100 })
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const result = new Promise<number>((resolve, reject) => {
      const client = request(
        {
          host: '127.0.0.1',
          port,
          path: '/api/incognito',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Dhakira-Client': 'dashboard',
            Connection: 'close',
          },
        },
        (res) => {
          res.resume()
          res.once('end', () => resolve(res.statusCode!))
        },
      )
      client.once('error', reject)
      client.end(JSON.stringify({ enabled: true }))
    })
    try {
      await hold.promise
      owner.beginDrain()
      expect(config.incognito).toBe(true)
      release.resolve()
      expect(await result).toBe(503)
      await waitForPrivacyIdle(owner)
      expect(await actual.readFile(join(wallet, 'config.yaml'), 'utf8')).toBe('incognito: false')
    } finally {
      release.resolve()
      await result
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }))
