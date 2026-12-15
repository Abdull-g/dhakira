import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type CaptureLedgerEntry,
  type CapturePlan,
  type CapturePlanInput,
  commitCapturePlan,
  createCapturePlan,
  MAX_CAPTURE_OUTPUT_BYTES,
  openCaptureLedgerScan,
  prepareCapturePlan,
  readCapturePlan,
  readCommittedCapture,
} from '../../src/capture/commit.ts'
import type { Result } from '../../src/proxy/types.ts'
import { withWalletWriteLock } from '../../src/store/wallet-lock.ts'

// Instrument real filesystem calls, not an in-memory imitation of the ledger.
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return {
    ...actual,
    opendir: vi.fn(actual.opendir),
    open: vi.fn(actual.open),
    readdir: vi.fn(actual.readdir),
  }
})

const allow = { authorize: async (_plan: CapturePlan): Promise<void> => {} }
const hash = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')
const eventId = (seed: string): string => `event_${hash(seed)}`
const unwrap = <T>(result: Result<T>): T => {
  if (!result.ok) throw result.error
  return result.value
}
function expectError(result: Result<unknown>, code: string): void {
  expect(result.ok).toBe(false)
  if (!result.ok) {
    expect(result.error.message).toBe(code)
    expect(result.error).toMatchObject({ code })
    expect(result.error.cause).toBeUndefined()
  }
}

function input(seed = 'first'): CapturePlanInput {
  const event = eventId(seed)
  const archiveId = `conv_${hash(`archive:${seed}`).slice(0, 32)}`
  const turnId = `turn_${hash(`turn:${seed}`)}`
  const timestamp = '2026-10-07T03:00:00.000Z'
  // Synthetic, already-hygiened data: the low-level ledger is not a sanitizer.
  const body = 'We chose local storage because privacy matters.\nToken: [REDACTED]\n[code omitted]'
  const content = (id: string): string =>
    [
      '---',
      `id: ${id}`,
      'captureLedger: 1',
      `eventId: ${event}`,
      'tool: fixture',
      'projectId: explicit:ledger-test',
      `timestamp: ${timestamp}`,
      '---',
      '',
      body,
    ].join('\n')
  return {
    eventId: event,
    requestDigest: hash(`request:${seed}`),
    tool: 'fixture',
    projectId: 'explicit:ledger-test',
    timestamp,
    policyRevision: null,
    intent: { index: true, extract: true },
    outputs: [
      {
        kind: 'archive',
        id: archiveId,
        path: `conversations/events/${archiveId}.md`,
        content: content(archiveId),
      },
      {
        kind: 'turn',
        id: turnId,
        path: `turns/events/${turnId}.md`,
        content: content(turnId),
      },
    ],
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let done = (): void => {}
  const promise = new Promise<void>((resolve) => {
    done = resolve
  })
  return { promise, resolve: done }
}

let root: string
let wallet: string
const planFile = (event: string): string =>
  join(wallet, 'sources', 'capture-plans', `${event}.json`)
const markerFile = (event: string): string => join(wallet, 'sources', 'captures', `${event}.json`)

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'dhakira-ledger-'))
  wallet = join(root, 'wallet')
  vi.clearAllMocks()
})
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

async function scanAll(limit = 2): Promise<CaptureLedgerEntry[]> {
  const scanner = await openCaptureLedgerScan(wallet)
  const entries: CaptureLedgerEntry[] = []
  try {
    for (let count = 0; count < 1000; count++) {
      const page = await scanner.nextPage(limit)
      expect(page.scanned).toBeLessThanOrEqual(limit)
      expect(page.entries.length).toBeLessThanOrEqual(page.scanned)
      entries.push(...page.entries)
      if (page.done) return entries
    }
    throw new Error('Scanner failed to finish bounded fixture')
  } finally {
    await scanner.close()
  }
}

async function prepared(seed = 'first'): Promise<CapturePlan> {
  const plan = createCapturePlan(input(seed))
  return unwrap(await prepareCapturePlan(wallet, plan, allow)).plan
}

describe('pure frozen capture plans', () => {
  it('preserves valid offset timestamps but rejects rolled calendar dates', () => {
    const candidate = input()
    candidate.timestamp = '2026-10-07T03:00:00+03:00'
    candidate.outputs = candidate.outputs.map((output) => ({
      ...output,
      content: output.content.replace('2026-10-07T03:00:00.000Z', candidate.timestamp),
    }))
    expect(createCapturePlan(candidate).timestamp).toBe(candidate.timestamp)
    for (const timestamp of [
      '2026-02-31T03:00:00.000Z',
      '2026-10-07T24:00:00.000Z',
      '0001-01-01T00:00:00Z',
    ]) {
      expect(() => createCapturePlan({ ...input(), timestamp })).toThrow('capture_invalid_plan')
    }
  })

  it('accepts 32-hex event identity and rejects lone-surrogate retained content', () => {
    const candidate = input()
    const firstId = candidate.eventId
    candidate.eventId = `event_${hash('short').slice(0, 32)}`
    candidate.outputs = candidate.outputs.map((output) => ({
      ...output,
      content: output.content.replace(firstId, candidate.eventId),
    }))
    expect(createCapturePlan(candidate).eventId).toBe(candidate.eventId)
    candidate.outputs[0].content += '\ud800'
    expect(() => createCapturePlan(candidate)).toThrow('capture_invalid_plan')
  })

  it('hashes UTF-8 outputs, preserves supplied provenance and invents none', () => {
    const candidate = input()
    candidate.outputs[1].content += '\nلماذا اخترنا التخزين المحلي؟ 🧠'
    const plan = createCapturePlan(candidate)
    expect(plan.schemaVersion).toBe(1)
    expect(plan).not.toHaveProperty('sourceSessionId')
    expect(plan).not.toHaveProperty('sourceTurnId')
    expect(plan).not.toHaveProperty('sourceEventId')
    for (const output of plan.outputs) {
      expect(output.sha256).toBe(hash(output.content))
      expect(output.bytes).toBe(Buffer.byteLength(output.content, 'utf8'))
      expect(Object.isFrozen(output)).toBe(true)
    }
    expect(Object.isFrozen(plan)).toBe(true)
    expect(Object.isFrozen(plan.outputs)).toBe(true)
    expect(Object.isFrozen(plan.intent)).toBe(true)
    const saved = plan.outputs[0].content
    candidate.outputs[0].content += '\ncaller mutation'
    expect(plan.outputs[0].content).toBe(saved)
    const provenance = {
      sourceSessionId: 'session.1',
      sourceTurnId: 'native:turn-2',
      sourceEventId: 'evt_3',
    }
    const withProvenance = input()
    withProvenance.outputs = withProvenance.outputs.map((output) => ({
      ...output,
      content: output.content.replace(
        '---\n',
        '---\n' +
          Object.entries(provenance)
            .map(([key, value]) => key + ': ' + value + '\n')
            .join(''),
      ),
    }))
    expect(createCapturePlan({ ...withProvenance, ...provenance })).toMatchObject(provenance)
  })

  it('accepts exactly 4 MiB retained UTF-8 and rejects even one additional byte', () => {
    const candidate = input()
    candidate.outputs = [candidate.outputs[0]]
    const output = candidate.outputs[0]
    const remaining = MAX_CAPTURE_OUTPUT_BYTES - Buffer.byteLength(output.content)
    output.content += 'x'.repeat(remaining)
    expect(createCapturePlan(candidate).outputs[0].bytes).toBe(MAX_CAPTURE_OUTPUT_BYTES)
    output.content += 'x'
    expect(() => createCapturePlan(candidate)).toThrow('capture_invalid_plan')
    output.content = input().outputs[0].content + '🧠'.repeat(MAX_CAPTURE_OUTPUT_BYTES / 4)
    expect(() => createCapturePlan(candidate)).toThrow('capture_invalid_plan')
  })

  it('bounds the sum across files and caps file count at 256', () => {
    const candidate = input()
    candidate.outputs[0].content += 'x'.repeat(MAX_CAPTURE_OUTPUT_BYTES / 2)
    candidate.outputs[1].content += 'x'.repeat(MAX_CAPTURE_OUTPUT_BYTES / 2)
    expect(() => createCapturePlan(candidate)).toThrow('capture_invalid_plan')
    const many = input()
    many.outputs = Array.from({ length: 256 }, (_, index) => {
      const original = input(String(index)).outputs[1]
      return {
        ...original,
        content: original.content.replace(eventId(String(index)), many.eventId),
      }
    })
    expect(createCapturePlan(many).outputs).toHaveLength(256)
    many.outputs.push(input('extra').outputs[1])
    expect(() => createCapturePlan(many)).toThrow('capture_invalid_plan')
  })

  it.each([
    '../outside.md',
    '/turns/events/turn_bad.md',
    'turns/../events/a.md',
    'turns\\events\\a.md',
    'turns/events/%2e%2e.md',
    'turns/events/a.md\n',
  ])('rejects noncanonical output path %j', (path) => {
    const candidate = input()
    candidate.outputs[1].path = path
    expect(() => createCapturePlan(candidate)).toThrow('capture_invalid_plan')
  })

  it('rejects duplicate IDs, mismatched kind/path/id and noncanonical hashes/identities', () => {
    const candidate = input()
    candidate.outputs.push(candidate.outputs[0])
    expect(() => createCapturePlan(candidate)).toThrow('capture_invalid_plan')
    for (const changes of [
      { eventId: '../escape' },
      { eventId: `${eventId('first')}\n` },
      { requestDigest: `${hash('x')}\n` },
      { requestDigest: 'not-sha256' },
      { tool: 'fixture\n' },
      { projectId: '../escape' },
      { sourceSessionId: '../escape' },
      { timestamp: 'invalid-date' },
      { policyRevision: 'revision\nraw' },
    ])
      expect(() => createCapturePlan({ ...input(), ...changes })).toThrow('capture_invalid_plan')
    const wrongKind = input()
    wrongKind.outputs[1].kind = 'archive'
    expect(() => createCapturePlan(wrongKind)).toThrow('capture_invalid_plan')
    const newlineId = input()
    newlineId.outputs[1].id += '\n'
    newlineId.outputs[1].path = `turns/events/${newlineId.outputs[1].id}.md`
    expect(() => createCapturePlan(newlineId)).toThrow('capture_invalid_plan')
  })

  it.each([
    'missing',
    'duplicate',
    'wrong-event',
    'wrong-id',
    'string-version',
    'body-only',
  ])('requires unambiguous ledger frontmatter: %s', (mode) => {
    const candidate = input()
    let content = candidate.outputs[0].content
    if (mode === 'missing') content = content.replace('captureLedger: 1\n', '')
    if (mode === 'duplicate')
      content = content.replace('captureLedger: 1', 'captureLedger: 1\n"captureLedger": 1')
    if (mode === 'wrong-event') content = content.replace(candidate.eventId, eventId('wrong'))
    if (mode === 'wrong-id')
      content = content.replace(candidate.outputs[0].id, `conv_${hash('wrong')}`)
    if (mode === 'string-version')
      content = content.replace('captureLedger: 1', 'captureLedger: "1"')
    if (mode === 'body-only')
      content = `${content.replace('captureLedger: 1\n', '')}\ncaptureLedger: 1`
    candidate.outputs[0].content = content
    expect(() => createCapturePlan(candidate)).toThrow('capture_invalid_plan')
  })

  it('accepts archive-only events and turn-only owner records', async () => {
    for (const kind of ['archive', 'turn'] as const) {
      const candidate = input(kind)
      candidate.outputs = candidate.outputs.filter((output) => output.kind === kind)
      const plan = createCapturePlan(candidate)
      unwrap(await prepareCapturePlan(wallet, plan, allow))
      expect(unwrap(await commitCapturePlan(wallet, plan, allow)).durable).toBe(true)
    }
  })
})

describe('exclusive first-plan and completion publication', () => {
  it('publishes only a private plan until commit; then records exact refs and plan-file hash', async () => {
    const plan = await prepared()
    expect(unwrap(await readCommittedCapture(wallet, plan.eventId))).toBeNull()
    await expect(fs.stat(join(wallet, plan.outputs[0].path))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    const result = unwrap(await commitCapturePlan(wallet, plan, allow))
    expect(result).toMatchObject({ durable: true, duplicate: false, eventId: plan.eventId, plan })
    expect(result.planHash).toBe(hash(await fs.readFile(planFile(plan.eventId))))
    const marker = JSON.parse(await fs.readFile(markerFile(plan.eventId), 'utf8'))
    expect(marker).toEqual({
      schemaVersion: 1,
      eventId: plan.eventId,
      planHash: result.planHash,
      outputs: plan.outputs.map(({ kind, id, path, sha256, bytes }) => ({
        kind,
        id,
        path,
        sha256,
        bytes,
      })),
    })
    for (const path of [
      planFile(plan.eventId),
      markerFile(plan.eventId),
      ...plan.outputs.map((output) => join(wallet, output.path)),
    ]) {
      expect((await fs.stat(path)).mode & 0o777).toBe(0o600)
    }
    expect(unwrap(await readCommittedCapture(wallet, plan.eventId))).toMatchObject({
      ...result,
      duplicate: true,
    })
    expect(await fs.readdir(join(wallet, 'sources', 'capture-plans'))).toEqual([
      `${plan.eventId}.json`,
    ])
    expect(await fs.readdir(join(wallet, 'sources', 'captures'))).toEqual([`${plan.eventId}.json`])
  })

  it('same digest replays frozen first bytes, scope, policy, intent and timestamp, authorizing the existing plan', async () => {
    const first = await prepared()
    const proposed = input()
    proposed.timestamp = '2026-10-08T04:00:00.000Z'
    proposed.policyRevision = 'new-parser-policy'
    proposed.projectId = 'explicit:changed'
    proposed.intent = { index: false, extract: false }
    proposed.outputs = proposed.outputs.map((output) => ({
      ...output,
      content: output.content
        .replace('privacy matters', 'different parser decisions')
        .replace(first.timestamp, proposed.timestamp)
        .replace('projectId: ' + first.projectId, 'projectId: ' + proposed.projectId),
    }))
    const authorizations: CapturePlan[] = []
    const retry = unwrap(
      await prepareCapturePlan(wallet, createCapturePlan(proposed), {
        authorize: async (plan) => {
          authorizations.push(plan)
        },
      }),
    )
    expect(retry).toEqual({ plan: first, created: false })
    expect(authorizations).toEqual([first])
    expect(
      unwrap(await commitCapturePlan(wallet, createCapturePlan(proposed), allow)).plan,
    ).toEqual(first)
    expect(await fs.readFile(join(wallet, first.outputs[0].path), 'utf8')).toBe(
      first.outputs[0].content,
    )
  })

  it('rejects the same event with a changed request digest without overwriting anything', async () => {
    const first = await prepared()
    const bytes = await fs.readFile(planFile(first.eventId))
    const changed = { ...first, requestDigest: hash('different request') }
    expectError(await prepareCapturePlan(wallet, changed, allow), 'capture_identity_conflict')
    expectError(await commitCapturePlan(wallet, changed, allow), 'capture_identity_conflict')
    expect(await fs.readFile(planFile(first.eventId))).toEqual(bytes)
    expect(unwrap(await readCommittedCapture(wallet, first.eventId))).toBeNull()
  })

  it('concurrent different proposals choose one complete plan and one completion marker', async () => {
    const candidates = Array.from({ length: 12 }, (_, index) => {
      const candidate = input()
      candidate.policyRevision = `parser-${index}`
      candidate.outputs[0].content += `\nparser version ${index}`
      return createCapturePlan(candidate)
    })
    const plans = (
      await Promise.all(candidates.map((plan) => prepareCapturePlan(wallet, plan, allow)))
    ).map(unwrap)
    expect(plans.filter((result) => result.created)).toHaveLength(1)
    const first = plans.find((result) => result.created)?.plan
    if (!first) throw new Error('missing first synthetic plan')
    for (const saved of plans) expect(saved.plan).toEqual(first)
    const receipts = (
      await Promise.all(candidates.map((plan) => commitCapturePlan(wallet, plan, allow)))
    ).map(unwrap)
    expect(receipts.filter((result) => !result.duplicate)).toHaveLength(1)
    expect(receipts.every((result) => result.planHash === receipts[0].planHash)).toBe(true)
    for (const output of first.outputs)
      expect(await fs.readFile(join(wallet, output.path), 'utf8')).toBe(output.content)
  })

  it('independent Node contenders respect runtime ownership and an explicit later retry preserves identity', async () => {
    const moduleUrl = pathToFileURL(resolve('src/capture/commit.ts')).href
    const script = [
      `import { prepareCapturePlan, commitCapturePlan } from ${JSON.stringify(moduleUrl)}`,
      'let data = ""; for await (const chunk of process.stdin) data += chunk;',
      'const plan = JSON.parse(data); const wallet = process.argv[1];',
      'const auth = { authorize: async () => {} };',
      'const prepared = await prepareCapturePlan(wallet, plan, auth);',
      'if (!prepared.ok) { console.log(JSON.stringify({ denied: true, code: prepared.error.message })); } else {',
      'const committed = await commitCapturePlan(wallet, prepared.value.plan, auth);',
      'if (!committed.ok) { console.log(JSON.stringify({ denied: true, created: prepared.value.created, code: committed.error.message })); } else {',
      'console.log(JSON.stringify({ created: prepared.value.created, duplicate: committed.value.duplicate, hash: committed.value.planHash })); }}',
    ].join('\n')
    const run = (
      index: number,
    ): Promise<{
      denied?: boolean
      code?: string
      created?: boolean
      duplicate?: boolean
      hash?: string
    }> =>
      new Promise((resolve, reject) => {
        const candidate = input()
        candidate.outputs[0].content += `\nprocess parser ${index}`
        const child = spawn(
          process.execPath,
          ['--import', 'tsx', '--input-type=module', '-e', script, wallet],
          {
            cwd: process.cwd(),
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, DHAKIRA_E2E_MODELS: '0' },
          },
        )
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (chunk) => {
          stdout += chunk
        })
        child.stderr.on('data', (chunk) => {
          stderr += chunk
        })
        child.once('error', reject)
        child.once('close', (code) => {
          if (code !== 0) reject(new Error(`Synthetic child failed: ${stderr}`))
          else {
            try {
              resolve(JSON.parse(stdout))
            } catch (error) {
              reject(error)
            }
          }
        })
        child.stdin.end(JSON.stringify(createCapturePlan(candidate)))
      })
    const results = await Promise.all([run(0), run(1), run(2), run(3)])
    expect(results.filter((result) => result.created)).toHaveLength(1)
    for (const result of results)
      if (result.denied) expect(result.code).toBe('capture_authorization_denied')
    // Every child has actually exited before this explicit, legacy-only retry.
    const retry = await run(4)
    expect(retry.denied).toBeUndefined()
    expect(
      new Set([...results, retry].flatMap((result) => (result.hash ? [result.hash] : []))).size,
    ).toBe(1)
    expect(
      [...results, retry].filter((result) => !result.denied && result.duplicate === false),
    ).toHaveLength(1)
    expect(unwrap(await readCommittedCapture(wallet, eventId('first')))?.durable).toBe(true)
  }, 20000)

  it('does not enter a publication permit while the real fact writer lock is held', async () => {
    await fs.mkdir(wallet)
    const entered = deferred()
    const release = deferred()
    const held = withWalletWriteLock(wallet, async () => {
      entered.resolve()
      await release.promise
    })
    await entered.promise
    try {
      const plan = createCapturePlan(input())
      expectError(await prepareCapturePlan(wallet, plan, allow), 'capture_io_failed')
      expect(unwrap(await readCapturePlan(wallet, plan.eventId))).toBeNull()
      await expect(fs.stat(join(wallet, '.wallet-write.lock'))).resolves.toBeDefined()
    } finally {
      release.resolve()
      await held
    }
  })
})

describe('crash cuts, corruption and current authorization', () => {
  it('denies completed replay under current policy rather than treating a marker as authorization', async () => {
    const plan = await prepared()
    unwrap(await commitCapturePlan(wallet, plan, allow))
    const original = await fs.readFile(markerFile(plan.eventId))
    const deny = {
      authorize: async (): Promise<void> => {
        throw new Error('paused now')
      },
    }
    expectError(await prepareCapturePlan(wallet, plan, deny), 'capture_authorization_denied')
    expectError(await commitCapturePlan(wallet, plan, deny), 'capture_authorization_denied')
    expect(await fs.readFile(markerFile(plan.eventId))).toEqual(original)
  })

  it.each([
    0, 1,
  ])('resumes the frozen archive -> turn -> marker plan after output %i', async (cut) => {
    const plan = await prepared()
    expectError(
      await commitCapturePlan(wallet, plan, {
        ...allow,
        afterOutput: async (index) => {
          if (index === cut) throw new Error('simulated interruption with private detail')
        },
      }),
      'capture_interrupted',
    )
    expect(unwrap(await readCommittedCapture(wallet, plan.eventId))).toBeNull()
    await expect(fs.stat(markerFile(plan.eventId))).rejects.toMatchObject({ code: 'ENOENT' })
    for (let index = 0; index <= cut; index++) {
      expect(await fs.readFile(join(wallet, plan.outputs[index].path), 'utf8')).toBe(
        plan.outputs[index].content,
      )
    }
    const callerMutated = JSON.parse(JSON.stringify(plan)) as CapturePlan
    callerMutated.outputs[0].content = 'not authoritative; never publish this'
    callerMutated.outputs[1].path = '../outside.md'
    const resumed = unwrap(await commitCapturePlan(wallet, callerMutated, allow))
    expect(resumed).toMatchObject({ durable: true, duplicate: false, plan })
    const marker = await fs.readFile(markerFile(plan.eventId))
    expect(unwrap(await commitCapturePlan(wallet, plan, allow)).duplicate).toBe(true)
    expect(await fs.readFile(markerFile(plan.eventId))).toEqual(marker)
    expect((await scanAll()).map((entry) => entry.status)).toEqual(['committed'])
  })

  it('denied first authorization retains no bytes and missing authorization never defaults open', async () => {
    const plan = createCapturePlan(input())
    const deny = {
      authorize: async (): Promise<void> => {
        throw new Error('synthetic private diagnostic')
      },
    }
    expectError(await prepareCapturePlan(wallet, plan, deny), 'capture_authorization_denied')
    expectError(
      await prepareCapturePlan(wallet, plan, undefined as never),
      'capture_authorization_denied',
    )
    expect(await fs.readdir(wallet)).toEqual([])
    expectError(await commitCapturePlan(wallet, plan, allow), 'capture_plan_missing')
  })

  it('authorizes a saved replay and does not resurrect erased output from an old pending plan', async () => {
    const plan = await prepared()
    unwrap(await readCapturePlan(wallet, plan.eventId))
    expectError(
      await commitCapturePlan(wallet, plan, {
        ...allow,
        afterOutput: async () => {
          throw new Error('cut')
        },
      }),
      'capture_interrupted',
    )
    await fs.unlink(join(wallet, plan.outputs[0].path))
    const deny = {
      authorize: async (): Promise<void> => {
        throw new Error('erasure suppression')
      },
    }
    expectError(await prepareCapturePlan(wallet, plan, deny), 'capture_authorization_denied')
    expectError(await commitCapturePlan(wallet, plan, deny), 'capture_authorization_denied')
    expect(unwrap(await readCommittedCapture(wallet, plan.eventId))).toBeNull()
    expect((await scanAll()).map((entry) => entry.status)).toEqual(['pending'])
    await expect(fs.stat(join(wallet, plan.outputs[0].path))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await expect(fs.stat(join(wallet, plan.outputs[1].path))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await expect(fs.stat(markerFile(plan.eventId))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each([
    0, 1,
  ])('rechecks current authorization after output %i and before completion', async (cut) => {
    const plan = await prepared()
    let permitted = true
    expectError(
      await commitCapturePlan(wallet, plan, {
        authorize: async () => {
          if (!permitted) throw new Error('policy changed')
        },
        afterOutput: async (index) => {
          if (index === cut) permitted = false
        },
      }),
      'capture_authorization_denied',
    )
    expect(unwrap(await readCommittedCapture(wallet, plan.eventId))).toBeNull()
    await expect(fs.stat(markerFile(plan.eventId))).rejects.toMatchObject({ code: 'ENOENT' })
    if (cut === 0)
      await expect(fs.stat(join(wallet, plan.outputs[1].path))).rejects.toMatchObject({
        code: 'ENOENT',
      })
  })

  it('rejects tampered output before marker publication, and does not overwrite it on repair', async () => {
    const plan = await prepared()
    expectError(
      await commitCapturePlan(wallet, plan, {
        ...allow,
        afterOutput: async (index) => {
          if (index === 1) await fs.writeFile(join(wallet, plan.outputs[0].path), 'tampered')
        },
      }),
      'capture_output_mismatch',
    )
    expectError(await readCommittedCapture(wallet, plan.eventId), 'capture_output_mismatch')
    expectError(await commitCapturePlan(wallet, plan, allow), 'capture_output_mismatch')
    expect(await fs.readFile(join(wallet, plan.outputs[0].path), 'utf8')).toBe('tampered')
    expect(await scanAll()).toEqual([
      { status: 'corrupt', eventId: plan.eventId, reason: 'capture_output_mismatch' },
    ])
    await expect(fs.stat(markerFile(plan.eventId))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('completion reads verify each hash and refuse missing output without recreating it', async () => {
    const plan = await prepared()
    unwrap(await commitCapturePlan(wallet, plan, allow))
    await fs.writeFile(
      join(wallet, plan.outputs[1].path),
      plan.outputs[1].content.replace('privacy', 'pirvacy'),
    )
    expectError(await readCommittedCapture(wallet, plan.eventId), 'capture_output_mismatch')
    await fs.unlink(join(wallet, plan.outputs[1].path))
    expectError(await readCommittedCapture(wallet, plan.eventId), 'capture_output_missing')
    expectError(await commitCapturePlan(wallet, plan, allow), 'capture_output_missing')
    await expect(fs.stat(join(wallet, plan.outputs[1].path))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it.each([
    'json',
    'plan-hash',
    'output-ref',
    'extra-content',
    'duplicate-key',
  ])('refuses corrupt completion marker: %s', async (mode) => {
    const plan = await prepared()
    unwrap(await commitCapturePlan(wallet, plan, allow))
    const original = await fs.readFile(markerFile(plan.eventId), 'utf8')
    const marker = JSON.parse(original)
    if (mode === 'plan-hash') marker.planHash = hash('wrong')
    if (mode === 'output-ref') marker.outputs[0].bytes++
    if (mode === 'extra-content') marker.content = 'unreviewed historical payload'
    let modified = `${JSON.stringify(marker)}\n`
    if (mode === 'json') modified = '{synthetic private diagnostic'
    if (mode === 'duplicate-key') modified = original.replace('{', '{"schemaVersion":0,')
    await fs.writeFile(markerFile(plan.eventId), modified)
    expectError(await readCommittedCapture(wallet, plan.eventId), 'capture_marker_corrupt')
    expectError(await commitCapturePlan(wallet, plan, allow), 'capture_marker_corrupt')
    expect(await fs.readFile(markerFile(plan.eventId), 'utf8')).toBe(modified)
  })

  it('corrupt saved content/hash, schema, event filename, duplicate JSON keys and unknown retained fields fail closed', async () => {
    const plan = await prepared()
    const original = await fs.readFile(planFile(plan.eventId), 'utf8')
    const variants: string[] = []
    const wrongHash = JSON.parse(original)
    wrongHash.outputs[0].sha256 = hash('bad')
    variants.push(`${JSON.stringify(wrongHash)}\n`)
    variants.push(original.replace('"schemaVersion":1', '"schemaVersion":2'))
    variants.push(original.replace(plan.eventId, eventId('wrong')))
    variants.push(original.replace('{', '{"tool":"synthetic unreviewed bytes",'))
    variants.push(original.replace('{', '{"rawPayload":"synthetic unreviewed bytes",'))
    for (const variant of variants) {
      await fs.writeFile(planFile(plan.eventId), variant)
      expectError(await readCapturePlan(wallet, plan.eventId), 'capture_plan_corrupt')
      expectError(await readCommittedCapture(wallet, plan.eventId), 'capture_plan_corrupt')
      expectError(await prepareCapturePlan(wallet, plan, allow), 'capture_plan_corrupt')
    }
  })
})

describe('bounded nofollow reads and live ledger scanner', () => {
  it('bounds retained page content independently of the 128-entry maximum', async () => {
    for (let index = 0; index < 3; index++) {
      const candidate = input(`large-${index}`)
      candidate.outputs = [candidate.outputs[0]]
      const output = candidate.outputs[0]
      output.content += 'x'.repeat(MAX_CAPTURE_OUTPUT_BYTES - Buffer.byteLength(output.content))
      unwrap(await prepareCapturePlan(wallet, createCapturePlan(candidate), allow))
    }
    const scanner = await openCaptureLedgerScan(wallet)
    try {
      const first = await scanner.nextPage(128)
      expect(first.scanned).toBe(2)
      expect(first.entries).toHaveLength(2)
      expect(first.done).toBe(false)
      const last = await scanner.nextPage(128)
      expect(last.scanned).toBe(1)
      expect(last.done).toBe(true)
      expect(first.entries.concat(last.entries).every((entry) => entry.status === 'pending')).toBe(
        true,
      )
    } finally {
      await scanner.close()
    }
  })

  it('missing ledger reads and scans never create storage or auto-repair', async () => {
    expect(unwrap(await readCapturePlan(wallet, eventId('absent')))).toBeNull()
    expect(unwrap(await readCommittedCapture(wallet, eventId('absent')))).toBeNull()
    expect(await scanAll()).toEqual([])
    expect(await fs.readdir(root)).toEqual([])
  })

  it('includes pending, committed, malformed plans, orphan markers and leftover sensitive temps', async () => {
    const first = await prepared('committed')
    unwrap(await commitCapturePlan(wallet, first, allow))
    const pending = await prepared('pending')
    const broken = eventId('broken')
    const orphan = eventId('orphan')
    await fs.writeFile(planFile(broken), 'bad json with synthetic private detail')
    await fs.writeFile(join(dirname(planFile(broken)), 'not-a-canonical-event.json'), '{}')
    await fs.writeFile(
      join(dirname(planFile(broken)), '.sensitive-crash.tmp'),
      'synthetic retained staging',
    )
    await fs.writeFile(markerFile(orphan), '{}')
    await fs.writeFile(join(dirname(markerFile(orphan)), 'unexpected.json'), '{}')
    const entries = await scanAll(1)
    expect(entries).toHaveLength(7)
    expect(entries.find((entry) => entry.eventId === first.eventId)?.status).toBe('committed')
    expect(entries.find((entry) => entry.eventId === pending.eventId)?.status).toBe('pending')
    expect(entries).toContainEqual({
      status: 'corrupt',
      eventId: broken,
      reason: 'capture_plan_corrupt',
    })
    expect(entries).toContainEqual({
      status: 'corrupt',
      eventId: orphan,
      reason: 'capture_orphan_marker',
    })
    expectError(await readCommittedCapture(wallet, orphan), 'capture_orphan_marker')
    expect(entries.filter((entry) => entry.eventId.startsWith('invalid_'))).toHaveLength(3)
    expect(JSON.stringify(entries.filter((entry) => entry.status === 'corrupt'))).not.toContain(
      'synthetic',
    )
  })

  it('caps work per page with a live opendir cursor and never calls readdir', async () => {
    const plan = await prepared()
    // Larger than one maximum page, without reading or materializing a list in the scanner.
    await Promise.all(
      Array.from({ length: 139 }, (_, index) =>
        fs.writeFile(join(dirname(planFile(plan.eventId)), `bad-${index}.json`), '{}'),
      ),
    )
    vi.mocked(fs.readdir).mockClear()
    vi.mocked(fs.open).mockClear()
    vi.mocked(fs.opendir).mockClear()
    const scanner = await openCaptureLedgerScan(wallet)
    expect(fs.opendir).toHaveBeenCalledWith(dirname(planFile(plan.eventId)), { bufferSize: 1 })
    expect(fs.open).not.toHaveBeenCalled()
    let count = 0
    try {
      for (let pages = 0; pages < 200; pages++) {
        const page = await scanner.nextPage(1)
        expect(page.scanned).toBeLessThanOrEqual(1)
        count += page.entries.length
        if (page.done) break
      }
      expect(count).toBe(140)
      expect(fs.readdir).not.toHaveBeenCalled()
      // Only the canonical plan is read. Invalid names do not cause content reads.
      expect(fs.open).toHaveBeenCalledTimes(1)
      expect(fs.open).toHaveBeenCalledWith(planFile(plan.eventId), expect.any(Number))
      const flags = vi.mocked(fs.open).mock.calls[0][1] as number
      expect(flags & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW)
    } finally {
      await scanner.close()
    }
  })

  it('rejects invalid limits, concurrent calls and early-close-as-completion', async () => {
    await prepared()
    const scanner = await openCaptureLedgerScan(wallet)
    for (const limit of [0, -1, 129, Infinity, 1.5]) {
      await expect(scanner.nextPage(limit)).rejects.toThrow('capture_scan_invalid_limit')
    }
    const first = scanner.nextPage(1)
    await expect(scanner.nextPage(1)).rejects.toThrow('capture_scan_busy')
    expect((await first).done).toBe(false)
    await scanner.close()
    await scanner.close()
    await expect(scanner.nextPage(1)).rejects.toThrow('capture_scan_closed')
  })

  it.each([
    'root',
    'sources',
    'plans',
    'plan-file',
    'output',
    'marker',
  ])('rejects symlink escape at %s', async (where) => {
    const outside = join(root, 'outside')
    await fs.mkdir(outside)
    const target = join(outside, 'untouched')
    await fs.writeFile(target, 'synthetic outside bytes')
    const plan = createCapturePlan(input())
    const planLinks: Record<string, string> = {
      root: wallet,
      sources: join(wallet, 'sources'),
      plans: join(wallet, 'sources', 'capture-plans'),
      'plan-file': planFile(plan.eventId),
    }
    if (planLinks[where]) {
      await fs.mkdir(dirname(planLinks[where]), { recursive: true })
      await fs.symlink(where === 'plan-file' ? target : outside, planLinks[where])
    }
    if (['root', 'sources', 'plans', 'plan-file'].includes(where)) {
      expectError(await readCapturePlan(wallet, plan.eventId), 'capture_unsafe_path')
      // A root denial is at reservation entry, before ownership or authorization.
      // Descendants still reach the ledger's no-follow check; reads report unsafe paths.
      if (where === 'root') {
        const authorize = vi.fn(allow.authorize)
        expectError(
          await prepareCapturePlan(wallet, plan, { authorize }),
          'capture_authorization_denied',
        )
        expectError(
          await commitCapturePlan(wallet, plan, { authorize }),
          'capture_authorization_denied',
        )
        expect(authorize).not.toHaveBeenCalled()
        expect((await fs.lstat(wallet)).isSymbolicLink()).toBe(true)
      } else expectError(await prepareCapturePlan(wallet, plan, allow), 'capture_unsafe_path')
      if (where !== 'plan-file')
        await expect(openCaptureLedgerScan(wallet)).rejects.toThrow('capture_unsafe_path')
      else
        expect((await scanAll())[0]).toMatchObject({
          status: 'corrupt',
          reason: 'capture_unsafe_path',
        })
    } else {
      unwrap(await prepareCapturePlan(wallet, plan, allow))
      const path =
        where === 'output' ? join(wallet, plan.outputs[0].path) : markerFile(plan.eventId)
      await fs.mkdir(dirname(path), { recursive: true })
      await fs.symlink(target, path)
      expectError(await commitCapturePlan(wallet, plan, allow), 'capture_unsafe_path')
      expectError(await readCommittedCapture(wallet, plan.eventId), 'capture_unsafe_path')
      expect((await scanAll())[0]).toMatchObject({
        status: 'corrupt',
        reason: 'capture_unsafe_path',
      })
    }
    expect(await fs.readFile(target, 'utf8')).toBe('synthetic outside bytes')
    expect(await fs.readdir(outside)).toEqual(['untouched'])
  })

  it.each([
    'plan',
    'marker',
    'output',
  ])('rejects oversized %s before opening or allocating its content', async (where) => {
    const plan = createCapturePlan(input())
    if (where !== 'plan') unwrap(await prepareCapturePlan(wallet, plan, allow))
    const path =
      where === 'plan'
        ? planFile(plan.eventId)
        : where === 'marker'
          ? markerFile(plan.eventId)
          : join(wallet, plan.outputs[0].path)
    await fs.mkdir(dirname(path), { recursive: true })
    const handle = await fs.open(path, 'w')
    await handle.truncate(64 * 1024 * 1024)
    await handle.close()
    vi.mocked(fs.open).mockClear()
    const result =
      where === 'plan'
        ? await readCapturePlan(wallet, plan.eventId)
        : await readCommittedCapture(wallet, plan.eventId)
    expectError(result, 'capture_file_too_large')
    expect(vi.mocked(fs.open).mock.calls.some((call) => call[0] === path)).toBe(false)
    expect((await scanAll())[0]).toMatchObject({
      status: 'corrupt',
      reason: 'capture_file_too_large',
    })
  })
})
