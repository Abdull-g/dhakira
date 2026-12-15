import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  admitOwnerPrivacy,
  assertOwnerPrivacyTicket,
  commitOwnerPrivacy,
  previewOwnerPrivacy,
  readOwnerPrivacy,
  readOwnerPrivacyOperation,
  withOwnerPrivacyEffect,
} from '../../src/store/owner-privacy.js'
import type { PrivacyChange, PrivacyScope } from '../../src/store/owner-privacy-types.js'
import { withWalletWriteLock } from '../../src/store/wallet-lock.js'
import { openWalletRuntime, type WalletRuntime } from '../../src/store/wallet-runtime.js'

const scope: PrivacyScope = {
  projectId: 'explicit:alpha',
  projectSource: 'explicit',
  tool: 'claude-code',
  nativeSessionId: 'session-1',
}
let wallet: string
let owner: WalletRuntime
const finishers: Array<() => void> = []
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  finishers.push(resolve)
  return { promise, resolve }
}
async function preview(change: PrivacyChange) {
  const state = await readOwnerPrivacy(owner)
  return previewOwnerPrivacy(owner, { expectedRevision: state.revision!, change })
}
async function change(change: PrivacyChange) {
  const p = await preview(change)
  return commitOwnerPrivacy(owner, {
    operationId: p.operationId,
    previewDigest: p.previewDigest,
    expectedRevision: p.expectedRevision,
    confirmation: 'apply',
  })
}
beforeEach(async () => {
  wallet = await mkdtemp(join(tmpdir(), 'owner-privacy-'))
  owner = await openWalletRuntime(wallet)
})
afterEach(async () => {
  for (const end of finishers.splice(0)) end()
  await owner.close({ timeoutMs: 2000 })
  await rm(wallet, { recursive: true, force: true })
})
describe('owner privacy bounded core', () => {
  it('reads missing legacy defaults without enrollment or config creation', async () =>
    owner.run('test', async () => {
      expect(await readOwnerPrivacy(owner)).toMatchObject({
        status: 'legacy',
        paused: false,
        coverage: 'enrolled-core-effects-only',
      })
      await expect(readFile(join(wallet, 'config.yaml'))).rejects.toMatchObject({ code: 'ENOENT' })
    }))
  it('preserves unrelated YAML bytes, comments and secret values without returning them', async () => {
    const other = `# keep comment
credential: "synthetic-secret-NOT-OUTPUT" # stable
recall: { legacy: true }
`
    await writeFile(join(wallet, 'config.yaml'), other)
    await owner.run('test', async () => {
      const receipt = await change({ kind: 'set-paused', enabled: true })
      expect(receipt).toMatchObject({ state: 'complete', durable: true, changed: true })
      expect((await readFile(join(wallet, 'config.yaml'), 'utf8')).startsWith(other)).toBe(true)
      expect(JSON.stringify(receipt).includes('synthetic-secret')).toBe(false)
      expect(await readOwnerPrivacy(owner)).toMatchObject({ paused: true, status: 'enrolled' })
    })
  })
  it('leaves no-op generation and config untouched', async () =>
    owner.run('test', async () => {
      const before = await readOwnerPrivacy(owner)
      expect(await change({ kind: 'set-paused', enabled: false })).toMatchObject({
        state: 'complete',
        changed: false,
        toRevision: before.revision,
      })
      await expect(readFile(join(wallet, 'config.yaml'))).rejects.toMatchObject({ code: 'ENOENT' })
    }))
  it('idempotent operation proof is historical, never current-policy authority', async () =>
    owner.run('test', async () => {
      const p = await preview({ kind: 'set-paused', enabled: true })
      const req = {
        operationId: p.operationId,
        previewDigest: p.previewDigest,
        expectedRevision: p.expectedRevision,
        confirmation: 'apply' as const,
      }
      const first = await commitOwnerPrivacy(owner, req)
      await change({ kind: 'set-paused', enabled: false })
      expect(await commitOwnerPrivacy(owner, req)).toEqual(first)
      const inspect = await readOwnerPrivacyOperation(owner, p.operationId)
      expect(inspect.historical).toBe(true)
      expect(inspect.current.paused).toBe(false)
      expect(inspect.receipt.toRevision).toBe(first.toRevision)
    }))
  it('rejects stale concurrent previews', async () =>
    owner.run('test', async () => {
      const a = await preview({ kind: 'set-paused', enabled: true })
      const b = await preview({ kind: 'exclude-project', projectId: scope.projectId! })
      await commitOwnerPrivacy(owner, { ...a, confirmation: 'apply' } as never).catch(() => {})
      await change({ kind: 'set-paused', enabled: true })
      await expect(
        commitOwnerPrivacy(owner, {
          operationId: b.operationId,
          previewDigest: b.previewDigest,
          expectedRevision: b.expectedRevision,
          confirmation: 'apply',
        }),
      ).rejects.toMatchObject({ code: 'stale_revision' })
    }))
  it('pause/resume prevents ABA and old ticket revival', async () =>
    owner.run('test', async () => {
      const binding = { purpose: 'capture' as const, scope }
      const ticket = await admitOwnerPrivacy(owner, binding)
      const before = (await readOwnerPrivacy(owner)).revision
      await change({ kind: 'set-paused', enabled: true })
      await change({ kind: 'set-paused', enabled: false })
      expect((await readOwnerPrivacy(owner)).revision).not.toBe(before)
      expect(() => assertOwnerPrivacyTicket(owner, ticket, binding)).toThrow()
      await expect(admitOwnerPrivacy(owner, binding)).resolves.toBeDefined()
    }))
  it('finishes pause while an unrelated fact-lock/model wait is held', async () => {
    const model = gate()
    const entered = gate()
    const job = owner.run('deferred-model', () =>
      withWalletWriteLock(wallet, async () => {
        entered.resolve()
        await model.promise
      }),
    )
    await entered.promise
    await owner.run('privacy', async () => {
      expect(await change({ kind: 'set-paused', enabled: true })).toMatchObject({
        state: 'complete',
      })
    })
    model.resolve()
    await job
  })
  it('stops new permits synchronously, waits entered short effects, and deadlines do not unregister', async () =>
    owner.run('test', async () => {
      const binding = { purpose: 'capture' as const, scope }
      const ticket = await admitOwnerPrivacy(owner, binding)
      const effect = gate()
      const entered = gate()
      const work = withOwnerPrivacyEffect(owner, ticket, binding, async () => {
        entered.resolve()
        await effect.promise
      })
      await entered.promise
      const p = await preview({ kind: 'set-paused', enabled: true })
      const commit = commitOwnerPrivacy(
        owner,
        {
          operationId: p.operationId,
          previewDigest: p.previewDigest,
          expectedRevision: p.expectedRevision,
          confirmation: 'apply',
        },
        { timeoutMs: 5 },
      )
      expect(() => assertOwnerPrivacyTicket(owner, ticket, binding)).toThrow()
      expect(await commit).toMatchObject({ state: 'pending', durable: false })
      expect((await readOwnerPrivacyOperation(owner, p.operationId)).receipt.state).toBe('pending')
      effect.resolve()
      await work
      // Inspection does not replay; join the same registered mutation via idempotent commit.
      expect(
        await commitOwnerPrivacy(owner, {
          operationId: p.operationId,
          previewDigest: p.previewDigest,
          expectedRevision: p.expectedRevision,
          confirmation: 'apply',
        }),
      ).toMatchObject({ state: 'complete' })
      expect(() => assertOwnerPrivacyTicket(owner, ticket, binding)).toThrow()
    }))
  it('requires exact one-record acknowledgment while paused and does not grant automatic work', async () =>
    owner.run('test', async () => {
      await change({ kind: 'set-paused', enabled: true })
      const revision = (await readOwnerPrivacy(owner)).revision!
      const record = { eventId: 'record_1', normalizedContentDigest: 'a'.repeat(64) }
      const binding = { purpose: 'record' as const, scope, record }
      await expect(admitOwnerPrivacy(owner, binding)).rejects.toMatchObject({
        code: 'record_ack_required',
      })
      const acknowledgment = {
        kind: 'record-while-paused' as const,
        privacyRevision: revision,
        ...record,
      }
      await expect(admitOwnerPrivacy(owner, { ...binding, acknowledgment })).resolves.toBeDefined()
      await expect(
        admitOwnerPrivacy(owner, {
          ...binding,
          record: { ...record, eventId: 'record_2' },
          acknowledgment,
        }),
      ).rejects.toMatchObject({ code: 'record_ack_required' })
      await expect(
        admitOwnerPrivacy(owner, { ...binding, purpose: 'processing', acknowledgment }),
      ).rejects.toThrow()
    }))
  it('exact exclusions deny unknown/fingerprint origins when rules could match, not unrelated tools', async () =>
    owner.run('test', async () => {
      await change({
        kind: 'exclude-session',
        projectId: scope.projectId!,
        tool: scope.tool!,
        sessionId: scope.nativeSessionId!,
      })
      await expect(admitOwnerPrivacy(owner, { purpose: 'capture', scope })).rejects.toMatchObject({
        code: 'excluded',
      })
      await expect(
        admitOwnerPrivacy(owner, {
          purpose: 'capture',
          scope: { ...scope, nativeSessionId: null },
        }),
      ).rejects.toMatchObject({ code: 'scope_unavailable' })
      await expect(
        admitOwnerPrivacy(owner, {
          purpose: 'capture',
          scope: { ...scope, projectSource: 'fingerprint' },
        }),
      ).rejects.toMatchObject({ code: 'scope_unavailable' })
      await expect(
        admitOwnerPrivacy(owner, {
          purpose: 'capture',
          scope: { ...scope, tool: 'codex', nativeSessionId: null },
        }),
      ).resolves.toBeDefined()
      await expect(admitOwnerPrivacy(owner, { purpose: 'recall', scope })).resolves.toBeDefined()
    }))
  it.each([
    `incognito: false
incognito: true
`,
    `ownerPrivacy: {schemaVersion: 99}
`,
    `incognito: maybe
`,
    `x: &x [*x]
`,
  ])('malformed config fails automatic decisions closed but inspection returns content-free state', async (config) => {
    await writeFile(join(wallet, 'config.yaml'), config)
    await owner.run('test', async () => {
      expect(await readOwnerPrivacy(owner)).toMatchObject({
        status: 'needs-review',
        revision: null,
      })
      await expect(admitOwnerPrivacy(owner, { purpose: 'capture', scope })).rejects.toMatchObject({
        code: 'config_unavailable',
      })
    })
  })
  it('fake owners and owners outside live activity fail', async () => {
    await expect(readOwnerPrivacy(owner)).rejects.toMatchObject({ code: 'owner_required' })
    await owner.run('test', async () => {
      await expect(
        readOwnerPrivacy({
          walletDir: wallet,
          assertOwned: async () => {},
          assertCurrentActivity: () => {},
        } as never),
      ).rejects.toMatchObject({ code: 'owner_required' })
    })
  })
  it('unknown operation inspection never retries a mutation', async () =>
    owner.run('test', async () => {
      expect(
        (await readOwnerPrivacyOperation(owner, 'pop_' + '0'.repeat(32))).receipt,
      ).toMatchObject({ state: 'unconfirmed', errorCode: 'operation_unknown' })
      expect((await readOwnerPrivacy(owner)).status).toBe('legacy')
    }))
})

it('concurrent commits reserve the privacy lane before first await and stale intent never reapplies', async () =>
  owner.run('test', async () => {
    const a = await preview({ kind: 'set-paused', enabled: true })
    const b = await preview({ kind: 'exclude-project', projectId: 'explicit:beta' })
    const req = (p: typeof a) => ({
      operationId: p.operationId,
      previewDigest: p.previewDigest,
      expectedRevision: p.expectedRevision,
      confirmation: 'apply' as const,
    })
    const first = commitOwnerPrivacy(owner, req(a))
    await expect(commitOwnerPrivacy(owner, req(b))).rejects.toMatchObject({
      code: 'privacy_pending',
    })
    expect((await first).state).toBe('complete')
    await expect(commitOwnerPrivacy(owner, req(b))).rejects.toMatchObject({
      code: 'stale_revision',
    })
    expect((await readOwnerPrivacy(owner)).captureExclusions.projects).toEqual([])
  }))
it('no-op does not revoke tickets, rotate or wait on entered effects', async () =>
  owner.run('test', async () => {
    const binding = { purpose: 'capture' as const, scope }
    const ticket = await admitOwnerPrivacy(owner, binding)
    const entered = gate(),
      done = gate()
    const effect = withOwnerPrivacyEffect(owner, ticket, binding, async () => {
      entered.resolve()
      await done.promise
    })
    await entered.promise
    expect(await change({ kind: 'set-paused', enabled: false })).toMatchObject({
      state: 'complete',
      changed: false,
    })
    expect(() => assertOwnerPrivacyTicket(owner, ticket, binding)).not.toThrow()
    done.resolve()
    await effect
  }))
it('one-record acknowledgment rejects changed content or revision; permits exact lexical registration only', async () =>
  owner.run('test', async () => {
    await change({ kind: 'set-paused', enabled: true })
    const privacyRevision = (await readOwnerPrivacy(owner)).revision!
    const record = { eventId: 'one-record', normalizedContentDigest: 'b'.repeat(64) }
    const acknowledgment = { kind: 'record-while-paused' as const, privacyRevision, ...record }
    const input = { purpose: 'record' as const, scope, record, acknowledgment }
    const ticket = await admitOwnerPrivacy(owner, input)
    await expect(admitOwnerPrivacy(owner, input)).resolves.toBeDefined()
    expect(() =>
      assertOwnerPrivacyTicket(owner, ticket, {
        ...input,
        record: { ...record, normalizedContentDigest: 'c'.repeat(64) },
      }),
    ).toThrow()
    await expect(
      admitOwnerPrivacy(owner, {
        ...input,
        record: { ...record, normalizedContentDigest: 'c'.repeat(64) },
      }),
    ).rejects.toMatchObject({ code: 'record_ack_required' })
    await expect(
      admitOwnerPrivacy(owner, {
        ...input,
        acknowledgment: { ...acknowledgment, privacyRevision: 'prv_' + '0'.repeat(64) },
      }),
    ).rejects.toMatchObject({ code: 'record_ack_required' })
    await expect(
      admitOwnerPrivacy(owner, { ...input, purpose: 'record-index' }),
    ).resolves.toBeDefined()
    expect(() =>
      assertOwnerPrivacyTicket(owner, ticket, { ...input, purpose: 'record-index' }),
    ).toThrow()
    expect((await readOwnerPrivacy(owner)).paused).toBe(true)
  }))
it('failed entered effect remains conservatively blocked and returns no raw callback error', async () =>
  owner.run('test', async () => {
    const binding = { purpose: 'capture' as const, scope }
    const ticket = await admitOwnerPrivacy(owner, binding)
    await expect(
      withOwnerPrivacyEffect(owner, ticket, binding, async () => {
        throw new Error('synthetic-private-error-body')
      }),
    ).rejects.toMatchObject({ code: 'publication_unconfirmed', message: 'publication_unconfirmed' })
    expect((await readOwnerPrivacy(owner)).barrier).toBe('blocked')
    await expect(admitOwnerPrivacy(owner, binding)).rejects.toMatchObject({
      code: 'privacy_blocked',
    })
  }))

it('observer expiry does not drop actual mutation/effect tasks or release runtime ownership', async () => {
  const binding = { purpose: 'capture' as const, scope }
  const ticket = await owner.run('admit', () => admitOwnerPrivacy(owner, binding))
  const entered = gate(),
    release = gate()
  const effect = owner.run('actual-short-effect', () =>
    withOwnerPrivacyEffect(owner, ticket, binding, async () => {
      entered.resolve()
      await release.promise
    }),
  )
  await entered.promise
  const pending = await owner.run('timed-observer', async () => {
    const p = await preview({ kind: 'set-paused', enabled: true })
    return commitOwnerPrivacy(
      owner,
      {
        operationId: p.operationId,
        previewDigest: p.previewDigest,
        expectedRevision: p.expectedRevision,
        confirmation: 'apply',
      },
      { timeoutMs: 5 },
    )
  })
  expect(pending.state).toBe('pending')
  expect(owner.status().pending).toContain('owner-privacy-commit')
  await expect(owner.close({ timeoutMs: 5 })).rejects.toMatchObject({
    code: 'WALLET_DRAIN_PENDING',
  })
  expect(owner.status().phase).toBe('draining')
  release.resolve()
  await effect
  await owner.close({ timeoutMs: 2000 })
  expect(owner.status().phase).toBe('closed')
  expect((await readFile(join(wallet, 'config.yaml'), 'utf8')).includes('incognito: true')).toBe(
    true,
  )
})
