import { link, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseDocument } from 'yaml'
import {
  admitOwnerPrivacy,
  assertOwnerPrivacyEffect,
  assertOwnerPrivacyTicket,
  commitOwnerPrivacy,
  previewOwnerPrivacy,
  readOwnerPrivacy,
  readOwnerPrivacyOperation,
  withOwnerPrivacyEffect,
} from '../../src/store/owner-privacy.js'
import type {
  OwnerPrivacyTicket,
  PrivacyChange,
  PrivacyPreview,
  PrivacyScope,
} from '../../src/store/owner-privacy-types.js'
import { openWalletRuntime, type WalletRuntime } from '../../src/store/wallet-runtime.js'

const scope: PrivacyScope = {
  projectId: 'explicit:alpha',
  projectSource: 'explicit',
  tool: 'codex',
  nativeSessionId: 's1',
}
const binding = { purpose: 'capture' as const, scope }
let wallet: string
let owner: WalletRuntime
function req(p: PrivacyPreview) {
  return {
    operationId: p.operationId,
    previewDigest: p.previewDigest,
    expectedRevision: p.expectedRevision,
    confirmation: 'apply' as const,
  }
}
async function preview(change: PrivacyChange) {
  return previewOwnerPrivacy(owner, {
    expectedRevision: (await readOwnerPrivacy(owner)).revision!,
    change,
  })
}
beforeEach(async () => {
  wallet = await mkdtemp(join(tmpdir(), 'owner-privacy-fs-'))
  owner = await openWalletRuntime(wallet)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await owner.close({ timeoutMs: 2000 })
  await rm(wallet, { recursive: true, force: true })
})
describe('actual privacy configuration and capabilities', () => {
  it('keeps fresh nonprivacy settings written between preview and commit', async () =>
    owner.run('test', async () => {
      await writeFile(join(wallet, 'config.yaml'), 'credential: old-synthetic\nincognito: false\n')
      const p = await preview({ kind: 'set-paused', enabled: true })
      const before = (await readOwnerPrivacy(owner)).revision
      await writeFile(
        join(wallet, 'config.yaml'),
        '# fresh unrelated comment\ncredential: new-synthetic\nincognito: false # pause comment\n',
      )
      expect((await readOwnerPrivacy(owner)).revision).toBe(before)
      expect(await commitOwnerPrivacy(owner, req(p))).toMatchObject({ state: 'complete' })
      const raw = await readFile(join(wallet, 'config.yaml'), 'utf8')
      expect(raw.includes('# fresh unrelated comment\ncredential: new-synthetic\n')).toBe(true)
      expect(raw.includes('incognito: true # pause comment')).toBe(true)
    }))
  it('never touches recall policy v1 bytes', async () =>
    owner.run('test', async () => {
      await mkdir(join(wallet, '.lifecycle'))
      const path = join(wallet, '.lifecycle', 'policy.json')
      const bytes = JSON.stringify({
        schemaVersion: 1,
        consent: 'same-project',
        legacyGlobal: 'inspect-only',
      })
      await writeFile(path, bytes)
      await commitOwnerPrivacy(owner, req(await preview({ kind: 'set-paused', enabled: true })))
      expect(await readFile(path, 'utf8')).toBe(bytes)
    }))
  it('freezes previews/input and rejects mismatched digests', async () =>
    owner.run('test', async () => {
      const change: PrivacyChange = { kind: 'exclude-project', projectId: 'a' }
      const p = await preview(change)
      change.projectId = 'b'
      expect(p.change).toEqual({ kind: 'exclude-project', projectId: 'a' })
      expect(Object.isFrozen(p)).toBe(true)
      expect(Object.isFrozen(p.change)).toBe(true)
      await expect(
        commitOwnerPrivacy(owner, { ...req(p), previewDigest: '0'.repeat(64) }),
      ).rejects.toMatchObject({ code: 'preview_mismatch' })
      expect((await readOwnerPrivacy(owner)).status).toBe('legacy')
    }))
  it('bounds previews at 64 and expires them at exactly five minutes', async () =>
    owner.run('test', async () => {
      const ps: PrivacyPreview[] = []
      const base = Date.now()
      vi.spyOn(Date, 'now').mockReturnValue(base)
      for (let i = 0; i < 64; i++) ps.push(await preview({ kind: 'set-paused', enabled: true }))
      await expect(preview({ kind: 'set-paused', enabled: true })).rejects.toMatchObject({
        code: 'preview_limit',
      })
      vi.mocked(Date.now).mockReturnValue(base + 300000)
      await expect(commitOwnerPrivacy(owner, req(ps[0]))).rejects.toMatchObject({
        code: 'preview_expired',
      })
      await expect(preview({ kind: 'set-paused', enabled: true })).resolves.toBeDefined()
    }))
  it('restart invalidates previews/tickets but reads bounded durable historical receipts', async () => {
    let p!: PrivacyPreview
    let completed!: PrivacyPreview
    let ticket!: OwnerPrivacyTicket
    await owner.run('before', async () => {
      ticket = await admitOwnerPrivacy(owner, binding)
      p = await preview({ kind: 'exclude-project', projectId: 'b' })
      completed = await preview({ kind: 'set-paused', enabled: true })
      await commitOwnerPrivacy(owner, req(completed))
    })
    await owner.close()
    owner = await openWalletRuntime(wallet)
    await owner.run('after', async () => {
      await expect(commitOwnerPrivacy(owner, req(p))).rejects.toMatchObject({
        code: 'operation_unknown',
      })
      expect(() => assertOwnerPrivacyTicket(owner, ticket, binding)).toThrow()
      expect((await readOwnerPrivacyOperation(owner, completed.operationId)).receipt).toMatchObject(
        { state: 'complete', durable: true },
      )
      expect(await commitOwnerPrivacy(owner, req(completed))).toMatchObject({ state: 'complete' })
      expect((await readOwnerPrivacy(owner)).paused).toBe(true)
    })
  })
  // 34 real sequential fsync/rename/readback commits: semantic proof, not a latency benchmark.
  it('retains exactly 32 receipts and treats evicted operations as unconfirmed after restart', async () => {
    let first!: PrivacyPreview
    await owner.run('mutate', async () => {
      for (let i = 0; i < 34; i++) {
        const p = await preview({ kind: 'set-paused', enabled: i % 2 === 0 })
        first ??= p
        expect((await commitOwnerPrivacy(owner, req(p))).state).toBe('complete')
      }
    })
    const doc = parseDocument(await readFile(join(wallet, 'config.yaml'), 'utf8')).toJS()
    expect(doc.ownerPrivacy.receipts).toHaveLength(32)
    await owner.close()
    owner = await openWalletRuntime(wallet)
    await owner.run('inspect', async () => {
      expect((await readOwnerPrivacyOperation(owner, first.operationId)).receipt).toMatchObject({
        state: 'unconfirmed',
        errorCode: 'operation_unknown',
      })
      await expect(commitOwnerPrivacy(owner, req(first))).rejects.toMatchObject({
        code: 'operation_unknown',
      })
    })
  }, 20_000)
  it('denies fake ticket and mismatched purpose/scope while retaining exact positive control', async () =>
    owner.run('test', async () => {
      const ticket = await admitOwnerPrivacy(owner, binding)
      expect(() => assertOwnerPrivacyTicket(owner, {} as never, binding)).toThrow()
      expect(() =>
        assertOwnerPrivacyTicket(owner, ticket, { ...binding, purpose: 'recall' }),
      ).toThrow()
      expect(() =>
        assertOwnerPrivacyTicket(owner, ticket, {
          ...binding,
          scope: { ...scope, nativeSessionId: 's2' },
        }),
      ).toThrow()
      let calls = 0
      await withOwnerPrivacyEffect(owner, ticket, binding, async (permit) => {
        await assertOwnerPrivacyEffect(owner, permit)
        calls++
      })
      expect(calls).toBe(1)
    }))
  it('rejects crosswallet owner and tickets', async () => {
    const otherPath = await mkdtemp(join(tmpdir(), 'owner-privacy-other-'))
    const other = await openWalletRuntime(otherPath)
    try {
      let t!: OwnerPrivacyTicket
      await owner.run('a', async () => {
        t = await admitOwnerPrivacy(owner, binding)
      })
      await other.run('b', async () => {
        await expect(readOwnerPrivacy(owner)).rejects.toMatchObject({ code: 'owner_required' })
        expect(() => assertOwnerPrivacyTicket(other, t, binding)).toThrow()
      })
    } finally {
      await other.close()
      await rm(otherPath, { recursive: true, force: true })
    }
  })
  it('expired inherited callbacks cannot regain admission', async () => {
    let resolve!: () => void
    const deferred = new Promise<void>((r) => {
      resolve = r
    })
    let later!: Promise<void>
    await owner.run('start', async () => {
      later = deferred.then(async () => {
        await expect(readOwnerPrivacy(owner)).rejects.toMatchObject({ code: 'owner_required' })
      })
    })
    resolve()
    await later
  })
  it.each(['symlink', 'hardlink'])('rejects %s config before opening it', async (kind) => {
    const other = join(wallet, 'unrelated')
    await writeFile(other, 'incognito: false\n')
    if (kind === 'symlink') await symlink(other, join(wallet, 'config.yaml'))
    else await link(other, join(wallet, 'config.yaml'))
    await owner.run('test', async () => {
      expect(await readOwnerPrivacy(owner)).toMatchObject({ status: 'needs-review' })
      await expect(admitOwnerPrivacy(owner, binding)).rejects.toMatchObject({
        code: 'config_unavailable',
      })
    })
  })
  it('bounds whole config at 256KiB and rejects malformed UTF8', async () => {
    await writeFile(join(wallet, 'config.yaml'), '#' + 'x'.repeat(256 * 1024))
    await owner.run('oversize', async () =>
      expect((await readOwnerPrivacy(owner)).status).toBe('needs-review'),
    )
    await writeFile(join(wallet, 'config.yaml'), Buffer.from([0xff, 0xfe]))
    await owner.run('utf8', async () =>
      expect((await readOwnerPrivacy(owner)).status).toBe('needs-review'),
    )
  })
  it('allows bounded benign aliases but rejects oversized/cyclic expansion and duplicate nested keys', async () => {
    for (const config of [
      'x: &a [a,b]\ny: *a\nincognito: false\n',
      'x: &a [*a]\n',
      'x: 1\ny: {a: 1, a: 2}\n',
    ]) {
      await writeFile(join(wallet, 'config.yaml'), config)
      await owner.run('inspect', async () =>
        expect((await readOwnerPrivacy(owner)).status).toBe(
          config.startsWith('x: &a [a,b]') ? 'legacy' : 'needs-review',
        ),
      )
    }
  })
})

it('equivalent JSON field order keeps the same ticket binding', async () =>
  owner.run('test', async () => {
    const ticket = await admitOwnerPrivacy(owner, binding)
    expect(() =>
      assertOwnerPrivacyTicket(owner, ticket, {
        scope: {
          nativeSessionId: scope.nativeSessionId,
          tool: scope.tool,
          projectSource: scope.projectSource,
          projectId: scope.projectId,
        },
        purpose: 'capture',
      }),
    ).not.toThrow()
  }))
it('accepts exactly bounded whole config and rejects oversized raw extension whitespace', async () => {
  await writeFile(join(wallet, 'config.yaml'), '#' + 'x'.repeat(256 * 1024 - 2) + '\n')
  await owner.run('bounded', async () =>
    expect((await readOwnerPrivacy(owner)).status).toBe('legacy'),
  )
  const extension =
    '{schemaVersion: 1, generation: "' +
    '1'.repeat(32) +
    '", captureExclusions: {projects: [], sessions: []}, receipts: []}'
  await writeFile(
    join(wallet, 'config.yaml'),
    'ownerPrivacy: {' + ' '.repeat(65536) + extension.slice(1) + '\n',
  )
  await owner.run('extension', async () =>
    expect((await readOwnerPrivacy(owner)).status).toBe('needs-review'),
  )
})
it('has an exact 32 alias-reference budget', async () => {
  for (const n of [32, 33]) {
    await writeFile(
      join(wallet, 'config.yaml'),
      'x: &a value\ny: [' + Array.from({ length: n }, () => '*a').join(',') + ']\n',
    )
    await owner.run('alias-bound', async () =>
      expect((await readOwnerPrivacy(owner)).status).toBe(n === 32 ? 'legacy' : 'needs-review'),
    )
  }
})
it.each([
  '{ credential: "synthetic-flow", incognito: false }\n',
  '---\ncredential: synthetic-end\nincognito: false\n...\n',
])('preserves unrelated YAML with root flow or document terminator', async (config) => {
  await writeFile(join(wallet, 'config.yaml'), config)
  await owner.run('test', async () => {
    expect(
      (await commitOwnerPrivacy(owner, req(await preview({ kind: 'set-paused', enabled: true }))))
        .state,
    ).toBe('complete')
    const raw = await readFile(join(wallet, 'config.yaml'), 'utf8')
    expect(parseDocument(raw).toJS().credential).toBe(parseDocument(config).toJS().credential)
  })
})

it('fake and expired effect permits cannot be reused', async () =>
  owner.run('test', async () => {
    const ticket = await admitOwnerPrivacy(owner, binding)
    let held: Parameters<typeof assertOwnerPrivacyEffect>[1] | undefined
    await withOwnerPrivacyEffect(owner, ticket, binding, async (permit) => {
      held = permit
      await assertOwnerPrivacyEffect(owner, permit)
    })
    if (!held) throw new Error('permit missing')
    await expect(assertOwnerPrivacyEffect(owner, held)).rejects.toMatchObject({
      code: 'effect_invalid',
    })
    await expect(assertOwnerPrivacyEffect(owner, {} as never)).rejects.toMatchObject({
      code: 'effect_invalid',
    })
  }))
it('malformed owner previews expose fixed error codes rather than raw YAML values', async () => {
  await writeFile(join(wallet, 'config.yaml'), 'incognito: synthetic-invalid-secret-value\n')
  await owner.run('test', async () => {
    await expect(
      previewOwnerPrivacy(owner, {
        expectedRevision: 'prv_' + '0'.repeat(64),
        change: { kind: 'set-paused', enabled: true },
      }),
    ).rejects.toMatchObject({ code: 'config_unavailable', message: 'config_unavailable' })
  })
})

it('actual ownership failure stays sticky after the same owner record is restored', async () =>
  owner.run('test', async () => {
    await readOwnerPrivacy(owner)
    const active = join(wallet, '.wallet-runtime.lock'),
      aside = join(wallet, '.synthetic-owner-aside')
    await rename(active, aside)
    try {
      expect((await readOwnerPrivacy(owner)).status).toBe('needs-review')
    } finally {
      await rename(aside, active)
    }
    expect((await readOwnerPrivacy(owner)).barrier).toBe('blocked')
    await expect(admitOwnerPrivacy(owner, binding)).rejects.toMatchObject({
      code: 'privacy_blocked',
    })
  }))
