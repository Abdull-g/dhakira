import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type TurnPair, writeTurnPairWithContent } from '../../src/capture/turns.js'
import { FactRepository, factVersion } from '../../src/store/fact-repository.js'
import {
  commitLifecycleMutation,
  inspectLifecycleRecord,
  listPendingLifecycleOperations,
  previewLifecycleMutation,
  readLifecycleOperation,
} from '../../src/store/lifecycle.js'
import type { LifecyclePreview } from '../../src/store/lifecycle-types.js'
import { initializeVerifiedPolicy } from '../../src/store/policy.js'
import * as atomic from '../../src/utils/atomic-file.js'

const execFileAsync = promisify(execFile)
const projectId = 'tag:operation-recovery'
let wallet: string
const turn: TurnPair = {
  id: 'turn_recovery',
  sessionId: 'session_recovery',
  tool: 'codex',
  projectId,
  timestamp: '2026-10-07T01:00:00.000Z',
  turnIndex: 0,
  contextFingerprint: 'default',
  userContent: 'Which database?',
  assistantContent: 'The historical choice was MongoDB.',
}
function required<T>(value: T | null | undefined): T {
  if (value === undefined || value === null) throw new Error('Missing fixture')
  return value
}
function planPath(id: string): string {
  return join(wallet, '.lifecycle/operations', `${id}.json`)
}
function confirmation(p: LifecyclePreview) {
  return {
    operationId: p.operationId,
    previewDigest: p.previewDigest,
    confirmation: 'apply' as const,
  }
}
async function preview(): Promise<LifecyclePreview> {
  const target = required(await inspectLifecycleRecord(wallet, { kind: 'turn', id: turn.id }))
  return previewLifecycleMutation(wallet, {
    kind: 'correct',
    projectId,
    target: target.ref,
    replacement: 'The current owner choice is PostgreSQL.',
  })
}
async function state(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(wallet, '.lifecycle/state.json'), 'utf8')) as Record<
    string,
    unknown
  >
}
async function pendingState(ids: string[]): Promise<void> {
  await atomic.atomicWriteContained(
    wallet,
    '.lifecycle/state.json',
    JSON.stringify({
      schemaVersion: 1,
      generation: 1,
      suppressedTurns: {},
      suppressedClaims: {},
      ownerClaims: {},
      pending: ids,
    }),
  )
}
function failStatePublication() {
  const original = atomic.atomicWriteContained
  return vi.spyOn(atomic, 'atomicWriteContained').mockImplementation(async (...args) => {
    if (args[1] === '.lifecycle/state.json') throw new Error('cut before pending publication')
    return original(...args)
  })
}
// New Node process and module instances: no in-memory plan/state can supply recovery.
async function reopened(
  p: LifecyclePreview,
  apply = false,
): Promise<{
  before: string[]
  status: string
  after: string[]
  committed?: { state: string; replacementId?: string }
}> {
  const script =
    'const l = await import("./src/store/lifecycle.ts");' +
    'const w = process.env.RECOVERY_FIXTURE; const input = JSON.parse(process.env.RECOVERY_INPUT);' +
    'const before = await l.listPendingLifecycleOperations(w);' +
    'const detail = await l.readLifecycleOperation(w, input.operationId);' +
    (apply
      ? 'const committed = await l.commitLifecycleMutation(w, input);'
      : 'const committed = undefined;') +
    'const after = await l.listPendingLifecycleOperations(w);' +
    'console.log(JSON.stringify({before,status:detail.status,after,committed}));'
  const out = await execFileAsync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', script],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        RECOVERY_FIXTURE: wallet,
        RECOVERY_INPUT: JSON.stringify(confirmation(p)),
      },
      timeout: 15_000,
      maxBuffer: 128 * 1024,
    },
  )
  return JSON.parse(out.stdout.trim()) as Awaited<ReturnType<typeof reopened>>
}
beforeEach(async () => {
  wallet = await mkdtemp(join(tmpdir(), 'dhakira-operation-recovery-'))
  await initializeVerifiedPolicy(wallet, { mode: 'same-project', acknowledgeLegacyOmission: true })
  expect((await writeTurnPairWithContent(turn, wallet)).ok).toBe(true)
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  await rm(wallet, { recursive: true, force: true })
})

describe('durable operation inventory across publication cut points', () => {
  it('discovers an applying plan before pending-state publication and replays the same ID in a fresh process', async () => {
    const p = await preview()
    const spy = failStatePublication()
    const partial = await commitLifecycleMutation(wallet, confirmation(p))
    expect(partial.state).toBe('partial')
    spy.mockRestore()
    expect(JSON.parse(await readFile(planPath(p.operationId), 'utf8')).status).toBe('applying')
    await expect(readFile(join(wallet, '.lifecycle/state.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(await listPendingLifecycleOperations(wallet)).toEqual([p.operationId])
    const detail = await readLifecycleOperation(wallet, p.operationId)
    expect(Object.keys(detail).sort()).toEqual(['preview', 'receipt', 'status'])
    expect(detail).toMatchObject({
      status: 'applying',
      receipt: { state: 'partial', durable: false, suppressedTurnIds: [] },
    })
    const result = await reopened(p, true)
    expect(result.before).toEqual([p.operationId])
    expect(result.after).toEqual([])
    expect(result.committed?.state).toBe('complete')
    expect(await readdir(join(wallet, 'memories'))).toEqual([
      `${result.committed?.replacementId}.md`,
    ])
    expect((await commitLifecycleMutation(wallet, confirmation(p))).replacementId).toBe(
      result.committed?.replacementId,
    )
  }, 20_000)

  it('surfaces write-then-throw applying publication even when POST never returned a partial receipt', async () => {
    const p = await preview()
    const original = atomic.atomicWriteContained
    const spy = vi.spyOn(atomic, 'atomicWriteContained').mockImplementation(async (...args) => {
      await original(...args)
      if (args[1].endsWith(`${p.operationId}.json`) && JSON.parse(args[2]).status === 'applying')
        throw new Error('cut after applying publication')
    })
    await expect(commitLifecycleMutation(wallet, confirmation(p))).rejects.toThrow(
      'cut after applying publication',
    )
    spy.mockRestore()
    expect((await reopened(p)).before).toEqual([p.operationId])
    expect(
      (await readLifecycleOperation(wallet, p.operationId)).receipt?.suppressedTurnIds,
    ).toEqual([])
    expect((await commitLifecycleMutation(wallet, confirmation(p))).state).toBe('complete')
  }, 20_000)

  it('still lists applying after canonical completion clears pending but final plan publication fails', async () => {
    const p = await preview()
    const original = atomic.atomicWriteContained
    const spy = vi.spyOn(atomic, 'atomicWriteContained').mockImplementation(async (...args) => {
      if (args[1].endsWith(`${p.operationId}.json`) && JSON.parse(args[2]).status === 'complete')
        throw new Error('cut before completion receipt')
      return original(...args)
    })
    const partial = await commitLifecycleMutation(wallet, confirmation(p))
    spy.mockRestore()
    expect(partial.state).toBe('partial')
    expect((await state()).pending).toEqual([])
    expect(await listPendingLifecycleOperations(wallet)).toEqual([p.operationId])
    const before = await readFile(
      join(wallet, 'memories', `${required(partial.replacementId)}.md`),
      'utf8',
    )
    expect((await reopened(p, true)).committed?.state).toBe('complete')
    expect(
      await readFile(join(wallet, 'memories', `${required(partial.replacementId)}.md`), 'utf8'),
    ).toBe(before)
    expect(await listPendingLifecycleOperations(wallet)).toEqual([])
    expect((await readLifecycleOperation(wallet, p.operationId)).status).toBe('complete')
  }, 20_000)

  it('does not allow another draft or prepared confirmation to step over an unregistered applying plan', async () => {
    const first = await preview()
    const second = await preview()
    const spy = failStatePublication()
    await commitLifecycleMutation(wallet, confirmation(first))
    spy.mockRestore()
    await expect(preview()).rejects.toMatchObject({ code: 'operation_pending' })
    await expect(commitLifecycleMutation(wallet, confirmation(second))).rejects.toMatchObject({
      code: 'operation_pending',
    })
  })
})

describe('uncertain recovery metadata is not silently healthy', () => {
  it('retains a missing-plan pending ID, deduplicates it and reports not-found without clearing state', async () => {
    const id = `op_${'a'.repeat(32)}`
    await pendingState([id, id])
    expect(await listPendingLifecycleOperations(wallet)).toEqual([id])
    await expect(readLifecycleOperation(wallet, id)).rejects.toMatchObject({
      code: 'operation_not_found',
    })
    expect((await state()).pending).toEqual([id, id])
  })

  it('lists a corrupt named plan for inspection but never manufactures preview/receipt or applies it', async () => {
    const p = await preview()
    await writeFile(planPath(p.operationId), '{')
    expect(await listPendingLifecycleOperations(wallet)).toEqual([p.operationId])
    await expect(readLifecycleOperation(wallet, p.operationId)).rejects.toMatchObject({
      code: 'invalid_operation',
    })
    await expect(commitLifecycleMutation(wallet, confirmation(p))).rejects.toMatchObject({
      code: 'invalid_operation',
    })
    await expect(preview()).rejects.toMatchObject({ code: 'operation_pending' })
  })

  it('keeps prepared and expired drafts out of recovery inventory with a null receipt', async () => {
    const p = await preview()
    expect(await listPendingLifecycleOperations(wallet)).toEqual([])
    expect(await readLifecycleOperation(wallet, p.operationId)).toMatchObject({
      status: 'prepared',
      receipt: null,
    })
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.parse(p.expiresAt) + 1)
    expect(await listPendingLifecycleOperations(wallet)).toEqual([])
    expect((await readLifecycleOperation(wallet, p.operationId)).receipt).toBeNull()
    await expect(commitLifecycleMutation(wallet, confirmation(p))).rejects.toMatchObject({
      code: 'preview_expired',
    })
  })
})

function rehashPlan(plan: Record<string, unknown>): void {
  const p = plan.preview as Record<string, unknown>
  const { previewDigest: _digest, ...rest } = p
  p.previewDigest = factVersion(
    JSON.stringify({
      preview: rest,
      targetPath: plan.targetPath,
      sources: plan.sources,
      policyRevision: plan.policyRevision,
      stateRevision: plan.stateRevision,
      createdAt: plan.createdAt,
    }),
  )
}
async function changePlan(
  p: LifecyclePreview,
  change: (plan: Record<string, unknown>) => void,
): Promise<void> {
  const plan = JSON.parse(await readFile(planPath(p.operationId), 'utf8')) as Record<
    string,
    unknown
  >
  change(plan)
  rehashPlan(plan)
  await writeFile(planPath(p.operationId), JSON.stringify(plan))
}

describe('operation envelopes and inventory boundaries', () => {
  it.each([
    'sources',
    'warnings',
    'createdAt',
    'policyRevision',
    'targetPath',
    'completion',
  ])('rejects malformed %s even if a file checksum was recomputed', async (field) => {
    const p = await preview()
    await changePlan(p, (plan) => {
      const pv = plan.preview as Record<string, unknown>
      switch (field) {
        case 'sources':
          pv.sourceTurns = []
          break
        case 'warnings':
          pv.warnings = 'not an array'
          break
        case 'createdAt':
          delete plan.createdAt
          break
        case 'policyRevision':
          plan.policyRevision = 'not a revision'
          break
        case 'targetPath':
          plan.targetPath = '../outside.md'
          break
        default:
          plan.status = 'complete' // a completion marker without its required receipt
      }
    })
    expect(await listPendingLifecycleOperations(wallet)).toEqual([p.operationId])
    await expect(readLifecycleOperation(wallet, p.operationId)).rejects.toMatchObject({
      code: 'invalid_operation',
    })
  })

  it.each([
    'prepared',
    'complete',
  ] as const)('reports contradictory pending state for a %s plan without clearing it', async (status) => {
    const p = await preview()
    if (status === 'complete') await commitLifecycleMutation(wallet, confirmation(p))
    await pendingState([p.operationId])
    const before = await readFile(join(wallet, '.lifecycle/state.json'), 'utf8')
    expect(await listPendingLifecycleOperations(wallet)).toEqual([p.operationId])
    await expect(readLifecycleOperation(wallet, p.operationId)).rejects.toMatchObject({
      code: 'operation_state_conflict',
    })
    await expect(commitLifecycleMutation(wallet, confirmation(p))).rejects.toMatchObject({
      code: 'operation_state_conflict',
    })
    expect(await readFile(join(wallet, '.lifecycle/state.json'), 'utf8')).toBe(before)
  })

  it('reports unsafe structure and does not follow symlinked operation directories', async () => {
    const other = join(wallet, 'untargeted')
    await mkdir(other)
    await symlink(other, join(wallet, '.lifecycle/operations'))
    await expect(listPendingLifecycleOperations(wallet)).rejects.toMatchObject({
      code: 'invalid_operation_inventory',
    })
    expect(await readdir(other)).toEqual([])
  })

  it('ignores only known atomic temporary names and fails explicitly for unknown inventory entries', async () => {
    const directory = join(wallet, '.lifecycle/operations')
    await mkdir(directory)
    await writeFile(join(directory, `.atomic-${'a'.repeat(24)}`), 'unpublished scratch')
    expect(await listPendingLifecycleOperations(wallet)).toEqual([])
    await writeFile(join(directory, 'not-an-operation.json'), '{}')
    await expect(listPendingLifecycleOperations(wallet)).rejects.toMatchObject({
      code: 'invalid_operation_inventory',
    })
    expect((await readdir(directory)).length).toBe(2)
  })

  it('keeps an oversized named plan discoverable without reading its full content or applying it', async () => {
    const p = await preview()
    await writeFile(planPath(p.operationId), 'x'.repeat(128 * 1024 + 1))
    expect(await listPendingLifecycleOperations(wallet)).toEqual([p.operationId])
    await expect(readLifecycleOperation(wallet, p.operationId)).rejects.toMatchObject({
      code: 'record_too_large',
    })
  })

  it('rejects an over-capacity directory before reporting a partial/empty inventory', async () => {
    const directory = join(wallet, '.lifecycle/operations')
    await mkdir(directory)
    for (let offset = 0; offset < 1025; offset += 64) {
      await Promise.all(
        Array.from({ length: Math.min(64, 1025 - offset) }, (_, i) => {
          const id = `op_${(i + offset).toString(16).padStart(32, '0')}`
          return writeFile(planPath(id), '{}')
        }),
      )
    }
    await expect(listPendingLifecycleOperations(wallet)).rejects.toMatchObject({
      code: 'operation_inventory_capacity',
    })
    await expect(preview()).rejects.toMatchObject({ code: 'operation_inventory_capacity' })
  }, 20_000)

  it('enforces an aggregate read budget instead of silently omitting plans beyond it', async () => {
    await mkdir(join(wallet, '.lifecycle/operations'))
    await Promise.all(
      Array.from({ length: 33 }, (_, i) =>
        writeFile(planPath(`op_${i.toString(16).padStart(32, '0')}`), 'x'.repeat(128 * 1024)),
      ),
    )
    await expect(listPendingLifecycleOperations(wallet)).rejects.toMatchObject({
      code: 'operation_inventory_capacity',
    })
  }, 20_000)

  it('keeps a replacement-first partial apply pending across restart without duplicating the canonical replacement', async () => {
    const repo = new FactRepository(wallet)
    await repo.create(
      'mem_prior',
      `---\nid: mem_prior\nprojectId: ${projectId}\nsalienceTier: standard\n---\n\nPrior decision.\n`,
    )
    const prior = required(await inspectLifecycleRecord(wallet, { kind: 'claim', id: 'mem_prior' }))
    const source = required(await inspectLifecycleRecord(wallet, { kind: 'turn', id: turn.id }))
    const p = await previewLifecycleMutation(wallet, {
      kind: 'correct',
      projectId,
      target: prior.ref,
      sourceTurns: [source.ref],
      replacement: 'PostgreSQL is now owner-confirmed.',
    })
    const original = atomic.atomicWriteContained
    const spy = vi.spyOn(atomic, 'atomicWriteContained').mockImplementation(async (...args) => {
      if (args[1] === 'memories/mem_prior.md') throw new Error('retirement publication failed')
      return original(...args)
    })
    const partial = await commitLifecycleMutation(wallet, confirmation(p))
    spy.mockRestore()
    expect(partial).toMatchObject({
      state: 'partial',
      durable: false,
      suppressedTurnIds: [turn.id],
    })
    expect(await repo.read(required(partial.replacementId))).not.toBeNull()
    const before = await readFile(
      join(wallet, 'memories', `${required(partial.replacementId)}.md`),
      'utf8',
    )
    expect((await reopened(p, true)).committed?.state).toBe('complete')
    expect(
      await readFile(join(wallet, 'memories', `${required(partial.replacementId)}.md`), 'utf8'),
    ).toBe(before)
    expect((await readdir(join(wallet, 'memories'))).length).toBe(2)
    expect(await listPendingLifecycleOperations(wallet)).toEqual([])
  }, 20_000)
})

it('does not list or replay a complete plan again after completion publication succeeded but the caller saw an error', async () => {
  const p = await preview()
  const original = atomic.atomicWriteContained
  const spy = vi.spyOn(atomic, 'atomicWriteContained').mockImplementation(async (...args) => {
    await original(...args)
    if (args[1].endsWith(`${p.operationId}.json`) && JSON.parse(args[2]).status === 'complete')
      throw new Error('cut after completion publication')
  })
  const reported = await commitLifecycleMutation(wallet, confirmation(p))
  spy.mockRestore()
  expect(reported.state).toBe('partial')
  const before = await readFile(join(wallet, '.lifecycle/state.json'), 'utf8')
  const result = await reopened(p, true)
  expect(result).toMatchObject({
    before: [],
    status: 'complete',
    after: [],
    committed: { state: 'complete' },
  })
  expect(await readFile(join(wallet, '.lifecycle/state.json'), 'utf8')).toBe(before)
}, 20_000)

it('keeps a symlinked canonical plan ID visible but never follows it to manufacture a receipt', async () => {
  const p = await preview()
  const outside = join(wallet, 'not-an-operation.txt')
  const raw = await readFile(planPath(p.operationId), 'utf8')
  await writeFile(outside, raw)
  await rm(planPath(p.operationId))
  await symlink(outside, planPath(p.operationId))
  expect(await listPendingLifecycleOperations(wallet)).toEqual([p.operationId])
  await expect(readLifecycleOperation(wallet, p.operationId)).rejects.toMatchObject({
    code: 'operation_unreadable',
  })
  expect(await readFile(outside, 'utf8')).toBe(raw)
})

it('never clears an uncertain writer lock to inspect or recover owner operations', async () => {
  const p = await preview()
  const lock = join(wallet, '.wallet-write.lock')
  await writeFile(lock, '{}')
  await expect(listPendingLifecycleOperations(wallet)).rejects.toMatchObject({
    code: 'WALLET_WRITE_RECOVERY_REQUIRED',
  })
  await expect(readLifecycleOperation(wallet, p.operationId)).rejects.toMatchObject({
    code: 'WALLET_WRITE_RECOVERY_REQUIRED',
  })
  expect(await readFile(lock, 'utf8')).toBe('{}')
})

it('reserves directory capacity for a new preview, counting ignored temporary entries too', async () => {
  const directory = join(wallet, '.lifecycle/operations')
  await mkdir(directory)
  for (let offset = 0; offset < 1024; offset += 64) {
    await Promise.all(
      Array.from({ length: 64 }, (_, i) =>
        writeFile(join(directory, `.atomic-${(i + offset).toString(16).padStart(24, '0')}`), ''),
      ),
    )
  }
  expect(await listPendingLifecycleOperations(wallet)).toEqual([])
  await expect(preview()).rejects.toMatchObject({ code: 'operation_inventory_capacity' })
  expect((await readdir(directory)).length).toBe(1024)
}, 20_000)

it('surfaces a missing plan still referenced by suppression controls even after pending was cleared', async () => {
  const p = await preview()
  await commitLifecycleMutation(wallet, confirmation(p))
  expect((await state()).pending).toEqual([])
  await rm(planPath(p.operationId))
  const before = await readFile(join(wallet, '.lifecycle/state.json'), 'utf8')
  expect(await listPendingLifecycleOperations(wallet)).toEqual([p.operationId])
  await expect(readLifecycleOperation(wallet, p.operationId)).rejects.toMatchObject({
    code: 'operation_not_found',
  })
  expect(await readFile(join(wallet, '.lifecycle/state.json'), 'utf8')).toBe(before)
})

it('keeps known-ID explicit replay available when the global operation catalog exceeds capacity', async () => {
  const p = await preview()
  const spy = failStatePublication()
  await commitLifecycleMutation(wallet, confirmation(p))
  spy.mockRestore()
  const directory = join(wallet, '.lifecycle/operations')
  for (let offset = 0; offset < 1024; offset += 64) {
    await Promise.all(
      Array.from({ length: 64 }, (_, i) =>
        writeFile(join(directory, `.atomic-${(i + offset).toString(16).padStart(24, '0')}`), ''),
      ),
    )
  }
  await expect(listPendingLifecycleOperations(wallet)).rejects.toMatchObject({
    code: 'operation_inventory_capacity',
  })
  expect((await readLifecycleOperation(wallet, p.operationId)).status).toBe('applying')
  expect((await commitLifecycleMutation(wallet, confirmation(p))).state).toBe('complete')
  expect((await readLifecycleOperation(wallet, p.operationId)).status).toBe('complete')
  expect((await readdir(join(wallet, 'memories'))).length).toBe(1)
}, 20_000)

it('returns sorted unique uncertain IDs without inventing missing plans', async () => {
  const a = `op_${'a'.repeat(32)}`
  const b = `op_${'b'.repeat(32)}`
  await pendingState([b, a, b])
  expect(await listPendingLifecycleOperations(wallet)).toEqual([a, b])
  await expect(readdir(join(wallet, '.lifecycle/operations'))).rejects.toMatchObject({
    code: 'ENOENT',
  })
})

it('refuses corrupt canonical state instead of resetting it to an empty recovery list', async () => {
  const p = await preview()
  await writeFile(join(wallet, '.lifecycle/state.json'), '{}')
  await expect(listPendingLifecycleOperations(wallet)).rejects.toMatchObject({
    code: 'invalid_lifecycle_state',
  })
  await expect(readLifecycleOperation(wallet, p.operationId)).rejects.toMatchObject({
    code: 'invalid_lifecycle_state',
  })
  expect(await readFile(join(wallet, '.lifecycle/state.json'), 'utf8')).toBe('{}')
})

interface StateFixture {
  schemaVersion: 1
  generation: number
  suppressedTurns: Record<string, { projectId: string; operationId: string }>
  suppressedClaims: Record<string, { projectId: string; operationId: string }>
  ownerClaims: Record<string, { projectId: string }>
  pending: string[]
}
const stateBytes = (value: StateFixture): number =>
  Buffer.byteLength(JSON.stringify(value, null, 2))
async function crowdedStateFixture(
  finalOnly: boolean,
): Promise<{ plan: LifecyclePreview; original: string }> {
  const complete = await preview()
  await commitLifecycleMutation(wallet, confirmation(complete))
  const nextTurn = { ...turn, id: 'turn_capacity', sessionId: 'session_capacity' }
  expect((await writeTurnPairWithContent(nextTurn, wallet)).ok).toBe(true)
  const target = required(await inspectLifecycleRecord(wallet, { kind: 'turn', id: nextTurn.id }))
  const value = (await state()) as unknown as StateFixture
  // Structurally valid retained controls, all referencing an existing complete plan.
  // Variable length project identifiers expose byte pressure independently of count caps.
  for (let i = 0; i < 460; i++)
    value.suppressedClaims[`mem_capacity_${i}`] = {
      projectId: 'p',
      operationId: complete.operationId,
    }
  const simulatedPending = structuredClone(value)
  const operationId = `op_${'f'.repeat(32)}`
  simulatedPending.generation++
  simulatedPending.pending.push(operationId)
  simulatedPending.suppressedTurns[nextTurn.id] = { projectId, operationId }
  const pendingGrowth = stateBytes(simulatedPending) - stateBytes(value)
  const goal = 256 * 1024 - (finalOnly ? pendingGrowth : 1)
  let remaining = goal - stateBytes(value)
  for (const control of Object.values(value.suppressedClaims)) {
    const extra = Math.min(511, remaining)
    control.projectId += 'x'.repeat(extra)
    remaining -= extra
  }
  expect(remaining).toBe(0)
  expect(stateBytes(value)).toBe(goal)
  const original = JSON.stringify(value, null, 2)
  await writeFile(join(wallet, '.lifecycle/state.json'), original)
  const plan = await previewLifecycleMutation(wallet, {
    kind: 'correct',
    projectId,
    target: target.ref,
    replacement: 'Capacity fixture owner correction.',
  })
  return { plan, original }
}

it.each([
  false,
  true,
])('rejects unreadable %s state growth BEFORE persisting applying or any canonical effect', async (finalOnly) => {
  const { plan, original } = await crowdedStateFixture(finalOnly)
  await expect(commitLifecycleMutation(wallet, confirmation(plan))).rejects.toMatchObject({
    code: 'lifecycle_capacity',
  })
  expect(await readFile(join(wallet, '.lifecycle/state.json'), 'utf8')).toBe(original)
  expect(JSON.parse(await readFile(planPath(plan.operationId), 'utf8')).status).toBe('prepared')
  expect((await readLifecycleOperation(wallet, plan.operationId)).receipt).toBeNull()
  expect((await readdir(join(wallet, 'memories'))).length).toBe(1)
}, 15_000)

it('treats missing canonical state beside a completed plan as recovery uncertainty, never a fresh empty wallet', async () => {
  const p = await preview()
  await commitLifecycleMutation(wallet, confirmation(p))
  await rm(join(wallet, '.lifecycle/state.json'))
  expect(await listPendingLifecycleOperations(wallet)).toEqual([p.operationId])
  await expect(readLifecycleOperation(wallet, p.operationId)).rejects.toMatchObject({
    code: 'operation_state_missing',
  })
  await expect(commitLifecycleMutation(wallet, confirmation(p))).rejects.toMatchObject({
    code: 'operation_state_missing',
  })
  await expect(preview()).rejects.toMatchObject({ code: 'operation_pending' })
  await expect(readFile(join(wallet, '.lifecycle/state.json'))).rejects.toMatchObject({
    code: 'ENOENT',
  })
})

it('replays a registered replacement without charging another owner-claim slot at capacity', async () => {
  const p = await preview()
  const original = atomic.atomicWriteContained
  const spy = vi.spyOn(atomic, 'atomicWriteContained').mockImplementation(async (...args) => {
    if (args[1].endsWith(`${p.operationId}.json`) && JSON.parse(args[2]).status === 'complete')
      throw new Error('completion publication failed')
    return original(...args)
  })
  const partial = await commitLifecycleMutation(wallet, confirmation(p))
  spy.mockRestore()
  const value = (await state()) as unknown as StateFixture
  expect(Object.keys(value.ownerClaims)).toEqual([partial.replacementId])
  for (let i = 0; i < 127; i++)
    value.ownerClaims[`mem_capacity_${i}`] = { projectId: `tag:capacity-${i}` }
  await writeFile(join(wallet, '.lifecycle/state.json'), JSON.stringify(value, null, 2))
  expect((await commitLifecycleMutation(wallet, confirmation(p))).state).toBe('complete')
  expect(Object.keys((await state()).ownerClaims as Record<string, unknown>)).toHaveLength(128)
  expect((await readdir(join(wallet, 'memories'))).length).toBe(1)
})

it('does not treat a draft that depended on lost canonical state as an ordinary fresh-wallet draft', async () => {
  const first = await preview()
  const completed = await commitLifecycleMutation(wallet, confirmation(first))
  const target = required(
    await inspectLifecycleRecord(wallet, { kind: 'claim', id: required(completed.replacementId) }),
  )
  const draft = await previewLifecycleMutation(wallet, {
    kind: 'correct',
    projectId,
    target: target.ref,
    replacement: 'A second owner draft.',
  })
  await rm(join(wallet, '.lifecycle/state.json'))
  expect(await listPendingLifecycleOperations(wallet)).toEqual(
    [first.operationId, draft.operationId].sort(),
  )
  await expect(readLifecycleOperation(wallet, draft.operationId)).rejects.toMatchObject({
    code: 'operation_state_missing',
  })
  await expect(readFile(join(wallet, '.lifecycle/state.json'))).rejects.toMatchObject({
    code: 'ENOENT',
  })
})

it('rejects an overflowing generation before an otherwise valid state becomes unreadable', async () => {
  await pendingState([])
  const value = await state()
  value.generation = Number.MAX_SAFE_INTEGER
  const original = JSON.stringify(value, null, 2)
  await writeFile(join(wallet, '.lifecycle/state.json'), original)
  const p = await preview()
  await expect(commitLifecycleMutation(wallet, confirmation(p))).rejects.toMatchObject({
    code: 'lifecycle_capacity',
  })
  expect(await readFile(join(wallet, '.lifecycle/state.json'), 'utf8')).toBe(original)
  expect((await readLifecycleOperation(wallet, p.operationId)).status).toBe('prepared')
})
