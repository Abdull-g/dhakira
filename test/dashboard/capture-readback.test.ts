// Real files, real ledger and loopback HTTP; no provider/model or real wallet.
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  truncate,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type CapturePlan,
  commitCapturePlan,
  createCapturePlan,
  prepareCapturePlan,
} from '../../src/capture/commit.ts'
import { formatConversation } from '../../src/capture/formatter.ts'
import { formatTurnPair, type TurnPair } from '../../src/capture/turns.ts'
import { getDefaults } from '../../src/config/defaults.ts'
import { createApiHandler } from '../../src/dashboard/api.ts'
import {
  CAPTURE_READBACK_LIMITS,
  type InspectedTurn,
  inspectDashboardTurns,
} from '../../src/dashboard/capture-readback.ts'
import { CAPTURE_WITNESS_LIMITS } from '../../src/dashboard/capture-readback-inventory.ts'

let walletDir: string
let outside: string
let server: Server
let baseUrl: string
const authorize = async (): Promise<void> => {}
const timestamp = '2026-10-07T00:00:00.000Z'
async function request(path: string) {
  const response = await fetch(baseUrl + path)
  return { status: response.status, headers: response.headers, body: await response.json() }
}
async function put(path: string, content: string | Buffer): Promise<void> {
  await mkdir(dirname(join(walletDir, path)), { recursive: true })
  await writeFile(join(walletDir, path), content)
}
function turn(overrides: Partial<TurnPair> = {}): TurnPair {
  return {
    id: 'turn_' + randomBytes(16).toString('hex'),
    sessionId: 'engine-session',
    tool: 'codex',
    timestamp,
    turnIndex: 0,
    contextFingerprint: 'default',
    projectId: 'explicit:shop',
    userContent: 'Synthetic decision: keep PostgreSQL for durable order transactions.',
    assistantContent: 'The relational constraints preserve order consistency.',
    ...overrides,
  }
}
function plan(overrides: Partial<TurnPair> = {}): CapturePlan {
  const eventId = 'event_' + randomBytes(16).toString('hex')
  const pair = turn({ eventId, captureLedger: 1, sessionId: eventId, ...overrides })
  const archiveId = 'conv_' + randomBytes(16).toString('hex')
  const archive = formatConversation({
    id: archiveId,
    eventId,
    captureLedger: 1,
    tool: pair.tool,
    projectId: pair.projectId,
    timestamp: new Date(pair.timestamp),
    sessionId: pair.sessionId,
    provider: 'openai',
    model: 'synthetic-no-model',
    tokenEstimate: 20,
    incognito: false,
    sourceSessionId: pair.sourceSessionId,
    sourceTurnId: pair.sourceTurnId,
    sourceEventId: pair.sourceEventId,
    messages: [
      { role: 'user', content: pair.userContent },
      { role: 'assistant', content: pair.assistantContent },
    ],
  })
  return createCapturePlan({
    eventId,
    requestDigest: createHash('sha256').update(eventId).digest('hex'),
    tool: pair.tool,
    projectId: pair.projectId,
    timestamp: pair.timestamp,
    sourceSessionId: pair.sourceSessionId,
    sourceTurnId: pair.sourceTurnId,
    sourceEventId: pair.sourceEventId,
    policyRevision: null,
    intent: { index: true, extract: true },
    outputs: [
      {
        kind: 'turn',
        id: pair.id,
        path: 'turns/events/' + pair.id + '.md',
        content: formatTurnPair(pair),
      },
      {
        kind: 'archive',
        id: archiveId,
        path: 'conversations/events/' + archiveId + '.md',
        content: archive,
      },
    ],
  })
}
async function publish(value: CapturePlan, partial = false): Promise<void> {
  const prepared = await prepareCapturePlan(walletDir, value, { authorize })
  expect(prepared.ok).toBe(true)
  const committed = await commitCapturePlan(walletDir, value, {
    authorize,
    ...(partial
      ? {
          afterOutput: async () => {
            throw new Error('synthetic-cut')
          },
        }
      : {}),
  })
  expect(committed.ok).toBe(!partial)
}
async function assertState(
  value: CapturePlan,
  state: InspectedTurn['capture']['state'],
): Promise<void> {
  const list = await request('/api/turns')
  expect(list.status).toBe(200)
  const row = (list.body as InspectedTurn[]).find((t) => t.id === value.outputs[0].id)
  expect(row?.capture.state).toBe(state)
  const single = await request('/api/turns/' + value.outputs[0].id)
  expect(single.status).toBe(200)
  expect(single.body).toEqual(row)
  expect(single.body.capture).not.toHaveProperty('error')
}
beforeEach(async () => {
  walletDir = await mkdtemp(join(tmpdir(), 'dhakira-capture-readback-'))
  outside = await mkdtemp(join(tmpdir(), 'dhakira-readback-outside-'))
  const config = getDefaults()
  config.walletDir = walletDir
  const handler = createApiHandler({ config, store: {} as QMDStore })
  server = createServer((req, res) => {
    void handler(req, res).catch(() => {
      res.writeHead(500)
      res.end('{}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No loopback address')
  baseUrl = 'http://127.0.0.1:' + address.port
})
afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await rm(walletDir, { recursive: true, force: true })
  await rm(outside, { recursive: true, force: true })
})

describe('capture-aware dashboard owner readback over HTTP', () => {
  it('shows conventional complete captures and counts native sessions across events, namespaced by tool', async () => {
    const a = plan({ sourceSessionId: 'native-shared', sourceTurnId: 'native-turn-a' })
    const b = plan({ sourceSessionId: 'native-shared', sourceTurnId: 'native-turn-b' })
    const other = plan({ tool: 'claude-code', sourceSessionId: 'native-shared' })
    const recorded = plan({ tool: 'user-recorded', userRecorded: true, sessionId: 'user-records' })
    for (const value of [a, b, other, recorded]) await publish(value)
    await assertState(a, 'verified_complete')
    const status = (await request('/api/status')).body
    expect(status).toMatchObject({
      turnCount: 4,
      sessionCount: 3,
      userRecordsCount: 1,
      retainedTurnCount: 4,
      lastCaptureAt: timestamp,
      captureCounts: { verified_complete: 4, pending: 0, corrupt: 0, legacy_unknown: 0 },
      captureInspection: { complete: true, skippedEntries: 0, limited: false },
    })
    expect((await request('/api/turns')).headers.get('X-Dhakira-Capture-Inspection')).toBe(
      'complete',
    )
  })

  it('does not merge native and engine identity namespaces or mistake a session name for an explicit record', async () => {
    const named = plan({ sessionId: 'user-records', tool: 'codex' })
    const native = plan({ sourceSessionId: 'user-records', tool: 'codex' })
    await publish(named)
    await publish(native)
    expect((await request('/api/status')).body).toMatchObject({
      turnCount: 2,
      sessionCount: 2,
      userRecordsCount: 0,
    })
  })

  it('retains actual half-published output as pending, never counts it, and does not repair on inspection', async () => {
    const value = plan({ timestamp: '2026-10-08T00:00:00.000Z', userRecorded: true })
    await publish(value, true)
    await assertState(value, 'pending')
    expect((await request('/api/status')).body).toMatchObject({
      turnCount: 0,
      sessionCount: 0,
      userRecordsCount: 0,
      lastCaptureAt: null,
      retainedTurnCount: 1,
      captureCounts: { verified_complete: 0, pending: 1 },
    })
    await expect(
      readFile(join(walletDir, 'sources/captures/' + value.eventId + '.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(walletDir, value.outputs[1].path))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await publish(value)
    await assertState(value, 'verified_complete')
    expect((await request('/api/status')).body.turnCount).toBe(1)
  })

  it.each([
    'turn',
    'archive',
  ])('requires exact %s bytes, not just a completion marker', async (kind) => {
    const value = plan()
    await publish(value)
    const output = value.outputs.find((o) => o.kind === kind)!
    await put(output.path, output.content.replace('PostgreSQL', 'MongoDB___'))
    await assertState(value, 'corrupt')
    expect((await request('/api/status')).body).toMatchObject({
      turnCount: 0,
      retainedTurnCount: 1,
      captureCounts: { corrupt: 1 },
    })
  })

  it('requires every declared output even when the inspected turn is unchanged', async () => {
    const value = plan()
    await publish(value)
    await unlink(join(walletDir, value.outputs[1].path))
    await assertState(value, 'corrupt')
    expect((await request('/api/status')).body.turnCount).toBe(0)
  })

  it('does not accept changed bytes in a pending plan', async () => {
    const value = plan()
    await publish(value, true)
    await put(value.outputs[0].path, value.outputs[0].content + '\nchanged')
    await assertState(value, 'corrupt')
    expect((await request('/api/status')).body.captureCounts).toMatchObject({
      pending: 0,
      corrupt: 1,
    })
  })

  it.each([
    false,
    true,
  ])('does not downgrade a %s partial event after stripping captureLedger', async (partial) => {
    const value = plan()
    await publish(value, partial)
    await put(value.outputs[0].path, value.outputs[0].content.replace('captureLedger: 1\n', ''))
    await assertState(value, 'corrupt')
    expect((await request('/api/status')).body).toMatchObject({
      turnCount: 0,
      captureCounts: { corrupt: 1, legacy_unknown: 0 },
    })
  })

  it('treats removed completion as pending, and an orphan marker as corrupt even without the metadata flag', async () => {
    const value = plan()
    await publish(value)
    const markerPath = 'sources/captures/' + value.eventId + '.json'
    const marker = await readFile(join(walletDir, markerPath))
    await unlink(join(walletDir, markerPath))
    await assertState(value, 'pending')
    await put(markerPath, marker)
    await unlink(join(walletDir, 'sources/capture-plans/' + value.eventId + '.json'))
    await put(value.outputs[0].path, value.outputs[0].content.replace('captureLedger: 1\n', ''))
    await assertState(value, 'corrupt')
  })

  it('does not trust a new-format metadata flag without any ledger evidence', async () => {
    const value = plan()
    await put(value.outputs[0].path, value.outputs[0].content)
    await assertState(value, 'corrupt')
    expect((await request('/api/status')).body.turnCount).toBe(0)
  })

  it.each([
    'removed',
    'substituted',
  ])('does not downgrade known output when event identity is %s along with its ledger marker', async (identity) => {
    const value = plan()
    await publish(value)
    const body = value.outputs[0].content
      .replace('captureLedger: 1\n', '')
      .replace(
        /^eventId:.*\n/m,
        identity === 'removed' ? '' : 'eventId: event_' + 'f'.repeat(32) + '\n',
      )
    await put(value.outputs[0].path, body)
    await assertState(value, 'corrupt')
    expect((await request('/api/status')).body).toMatchObject({
      turnCount: 0,
      captureCounts: { corrupt: 1, legacy_unknown: 0 },
    })
  })

  it('does not accept an eventless ledger marker as verified or legacy', async () => {
    const value = plan()
    await publish(value)
    await put(value.outputs[0].path, value.outputs[0].content.replace(/^eventId:.*\n/m, ''))
    await assertState(value, 'corrupt')
    expect((await request('/api/status')).body.captureCounts).toMatchObject({
      verified_complete: 0,
      corrupt: 1,
      legacy_unknown: 0,
    })
  })

  it('keeps legacy files with or without pre-ledger event IDs unknown and inspectable', async () => {
    const legacy = turn({ id: 'turn_legacy', sessionId: 'old-session', projectId: 'global' })
    const earlierEvent = turn({ eventId: 'event_' + 'a'.repeat(32) })
    await put('turns/2026-01-01/old-0.md', formatTurnPair(legacy))
    await put('turns/events/' + earlierEvent.id + '.md', formatTurnPair(earlierEvent))
    const list = (await request('/api/turns')).body as InspectedTurn[]
    expect(list).toHaveLength(2)
    expect(list.every((row) => row.capture.state === 'legacy_unknown')).toBe(true)
    expect(list.find((row) => row.id === legacy.id)).not.toHaveProperty('eventId')
    expect((await request('/api/turns/' + legacy.id)).body.capture.state).toBe('legacy_unknown')
    expect((await request('/api/status')).body).toMatchObject({
      turnCount: 0,
      sessionCount: 0,
      lastCaptureAt: null,
      retainedTurnCount: 2,
      captureCounts: { legacy_unknown: 2 },
    })
  })

  it('uses reverse path witnesses even when the retained body ID was changed too', async () => {
    const value = plan()
    await publish(value)
    const replacementId = 'turn_' + 'd'.repeat(32)
    await put(
      value.outputs[0].path,
      value.outputs[0].content
        .replace('captureLedger: 1\n', '')
        .replace(/^eventId:.*\n/m, '')
        .replace('id: ' + value.outputs[0].id, 'id: ' + replacementId),
    )
    expect((await request('/api/turns/' + replacementId)).body.capture.state).toBe('corrupt')
    expect((await request('/api/status')).body.turnCount).toBe(0)
  })

  it('retains unresolved legacy candidates as unverified when an orphan marker makes the reverse inventory incomplete', async () => {
    const healthy = plan()
    await publish(healthy)
    const legacy = turn({ id: 'turn_unknown_origin' })
    await put('turns/legacy.md', formatTurnPair(legacy))
    await put(
      'sources/captures/event_' + 'f'.repeat(32) + '.json',
      '{broken PRIVATE_MARKER_SENTINEL',
    )
    await assertState(healthy, 'verified_complete')
    expect((await request('/api/turns/' + legacy.id)).body.capture).toEqual({
      state: 'unverified',
      code: 'capture_evidence_unavailable',
    })
    expect((await request('/api/status')).body).toMatchObject({
      turnCount: 1,
      retainedTurnCount: 2,
      captureCounts: { unverified: 1, legacy_unknown: 0 },
      captureInspection: { complete: false },
    })
  })

  it('keeps legacy origin unknown rather than inferred after reverse inventory entry bounds', async () => {
    const legacy = turn({ id: 'turn_bounded_origin' })
    await put('turns/legacy.md', formatTurnPair(legacy))
    for (let start = 0; start <= CAPTURE_WITNESS_LIMITS.entries; start += 32) {
      await Promise.all(
        Array.from(
          { length: Math.min(32, CAPTURE_WITNESS_LIMITS.entries + 1 - start) },
          (_, offset) => put('sources/capture-plans/invalid-' + (start + offset) + '.json', '{}'),
        ),
      )
    }
    const result = await request('/api/turns')
    expect(result.body[0].capture.state).toBe('unverified')
    expect(result.headers.get('X-Dhakira-Capture-Limited')).toBe('true')
    expect((await request('/api/status')).body).toMatchObject({
      turnCount: 0,
      captureInspection: { ledgerScannedEntries: CAPTURE_WITNESS_LIMITS.entries, limited: true },
    })
  }, 20_000)

  it('bounds serialized reverse plan work without hiding unrelated verified sources', async () => {
    const healthy = plan()
    await publish(healthy)
    await put('turns/legacy.md', formatTurnPair(turn({ id: 'turn_bounded_plan' })))
    const large = 'sources/capture-plans/event_' + 'e'.repeat(32) + '.json'
    await put(large, '{}')
    await truncate(join(walletDir, large), CAPTURE_WITNESS_LIMITS.planBytes + 1)
    const result = (await request('/api/status')).body
    expect(result).toMatchObject({
      turnCount: 1,
      retainedTurnCount: 2,
      captureCounts: { unverified: 1 },
      captureInspection: { complete: false, limited: true },
    })
  })

  it('sorts retained source timestamps chronologically instead of lexicographic offset order', async () => {
    const older = turn({ id: 'turn_offset_old' })
    const newer = turn({ id: 'turn_offset_new' })
    await put('turns/old.md', formatTurnPair(older).replace(timestamp, '2026-10-07T03:00:00+03:00'))
    await put('turns/new.md', formatTurnPair(newer).replace(timestamp, '2026-10-07T01:00:00Z'))
    expect((await request('/api/turns')).body.map((row: InspectedTurn) => row.id)).toEqual([
      newer.id,
      older.id,
    ])
  })

  it('requires exact declared output path and rejects ambiguous duplicate-ID inspection', async () => {
    const value = plan()
    await publish(value)
    await put('turns/copied.md', value.outputs[0].content)
    const rows = (await request('/api/turns')).body as InspectedTurn[]
    expect(rows.map((row) => row.capture.state).sort()).toEqual(['corrupt', 'verified_complete'])
    expect(await request('/api/turns/' + value.outputs[0].id)).toMatchObject({
      status: 409,
      body: { code: 'turn_identity_ambiguous' },
    })
    expect((await request('/api/status')).body).toMatchObject({
      turnCount: 1,
      retainedTurnCount: 2,
      captureCounts: { corrupt: 1 },
    })
    await unlink(join(walletDir, value.outputs[0].path))
    await assertState(value, 'corrupt')
    expect((await request('/api/status')).body.turnCount).toBe(0)
  })

  it('isolates malformed and corrupt records without diagnostic content/path/error echo', async () => {
    const healthy = plan()
    const corrupt = plan()
    await publish(healthy)
    await publish(corrupt)
    const sensitive = 'SYNTHETIC_PRIVATE_SENTINEL'
    await put('sources/capture-plans/' + corrupt.eventId + '.json', '{ "token": "' + sensitive)
    await put('turns/malformed-' + sensitive + '.md', '---\nid: [broken,\n---\n' + sensitive)
    await assertState(healthy, 'verified_complete')
    await assertState(corrupt, 'corrupt')
    const list = await request('/api/turns')
    expect(list.headers.get('X-Dhakira-Capture-Inspection')).toBe('partial')
    expect(JSON.stringify(list.body)).not.toContain(sensitive)
    const status = (await request('/api/status')).body
    expect(status).toMatchObject({
      turnCount: 1,
      retainedTurnCount: 2,
      captureCounts: { corrupt: 1 },
      captureInspection: { complete: false, skippedEntries: 1 },
    })
    expect(JSON.stringify(status.captureInspection)).not.toContain(sensitive)
    expect(JSON.stringify(status.captureInspection)).not.toContain(walletDir)
    expect(await request('/api/turns/turn_missing')).toMatchObject({
      status: 503,
      body: { code: 'turn_inspection_incomplete' },
    })
  })

  it.each([
    'unsafe-output-path',
    'oversized-marker',
  ])('isolates %s ledger evidence and keeps safe diagnostics bounded', async (damage) => {
    const healthy = plan()
    const damaged = plan()
    await publish(healthy)
    await publish(damaged)
    if (damage === 'unsafe-output-path') {
      const altered = JSON.parse(JSON.stringify(damaged))
      altered.outputs[1].path = '../../SYNTHETIC_PRIVATE_PATH'
      await put(
        'sources/capture-plans/' + damaged.eventId + '.json',
        JSON.stringify(altered) + '\n',
      )
    } else {
      await put(
        'sources/captures/' + damaged.eventId + '.json',
        'PRIVATE_MARKER_SENTINEL'.repeat(20_000),
      )
    }
    await assertState(healthy, 'verified_complete')
    await assertState(damaged, 'corrupt')
    const rows = (await request('/api/turns')).body as InspectedTurn[]
    expect(JSON.stringify(rows.map((row) => row.capture))).not.toMatch(
      /SYNTHETIC_PRIVATE_PATH|PRIVATE_MARKER_SENTINEL/,
    )
    expect(JSON.stringify(rows.map((row) => row.capture)).length).toBeLessThan(200)
    expect((await request('/api/status')).body.turnCount).toBe(1)
  })

  it('labels unreadable ledger evidence unavailable rather than asserting byte corruption', async () => {
    const value = plan()
    await publish(value)
    const path = join(walletDir, 'sources/capture-plans/' + value.eventId + '.json')
    await chmod(path, 0o000)
    try {
      await assertState(value, 'unverified')
      expect((await request('/api/status')).body).toMatchObject({
        turnCount: 0,
        captureCounts: { unverified: 1, corrupt: 0 },
        captureInspection: { complete: false },
      })
    } finally {
      await chmod(path, 0o600)
    }
  })

  it('never follows source, directory or ledger symlinks, while healthy siblings remain visible', async () => {
    const healthy = plan()
    const corrupt = plan()
    await publish(healthy)
    await publish(corrupt)
    await writeFile(
      join(outside, 'outside.md'),
      formatTurnPair(turn({ userContent: 'PRIVATE_OUTSIDE_SENTINEL' })),
    )
    await symlink(join(outside, 'outside.md'), join(walletDir, 'turns/linked.md'))
    await symlink(outside, join(walletDir, 'turns/linked-dir'))
    const ledger = join(walletDir, 'sources/capture-plans/' + corrupt.eventId + '.json')
    await unlink(ledger)
    await symlink(join(outside, 'outside.md'), ledger)
    await assertState(healthy, 'verified_complete')
    await assertState(corrupt, 'corrupt')
    const list = await request('/api/turns')
    expect(JSON.stringify(list.body)).not.toContain('PRIVATE_OUTSIDE_SENTINEL')
    expect((await request('/api/status')).body).toMatchObject({
      turnCount: 1,
      captureInspection: { complete: false, skippedEntries: 2 },
    })
  })

  it('does not follow a symlinked turns root or wallet root', async () => {
    await writeFile(
      join(outside, 'private.md'),
      formatTurnPair(turn({ userContent: 'PRIVATE_ROOT_SENTINEL' })),
    )
    await symlink(outside, join(walletDir, 'turns'))
    const list = await request('/api/turns')
    expect(list.body).toEqual([])
    expect(list.headers.get('X-Dhakira-Capture-Inspection')).toBe('partial')
    await symlink(outside, join(walletDir, 'root-link'))
    expect(await inspectDashboardTurns(join(walletDir, 'root-link'))).toMatchObject({
      turns: [],
      captureInspection: { complete: false },
    })
  })

  it('skips nonregular, invalid-UTF8 and oversized sources without blocking healthy files', async () => {
    const healthy = plan()
    await publish(healthy)
    await put('turns/oversized.md', Buffer.alloc(CAPTURE_READBACK_LIMITS.fileBytes + 1, 65))
    await put('turns/invalid-utf8.md', Buffer.from([0xff, 0xfe]))
    await promisify(execFile)('mkfifo', [join(walletDir, 'turns/fifo.md')])
    await assertState(healthy, 'verified_complete')
    expect((await request('/api/status')).body).toMatchObject({
      turnCount: 1,
      retainedTurnCount: 1,
      captureInspection: { complete: false, limited: true, skippedEntries: 3 },
    })
  })

  it('bounds traversal depth and reports incomplete coverage rather than a false total', async () => {
    const healthy = plan()
    await publish(healthy)
    await put(
      'turns/' + 'nested/'.repeat(CAPTURE_READBACK_LIMITS.depth + 1) + 'hidden.md',
      formatTurnPair(turn()),
    )
    await assertState(healthy, 'verified_complete')
    expect((await request('/api/status')).body).toMatchObject({
      turnCount: 1,
      captureInspection: { complete: false, limited: true },
    })
  })

  it('bounds directory entry work, including non-Markdown files', async () => {
    await mkdir(join(walletDir, 'turns'))
    for (let start = 0; start < CAPTURE_READBACK_LIMITS.entries + 1; start += 128) {
      await Promise.all(
        Array.from({ length: Math.min(128, CAPTURE_READBACK_LIMITS.entries + 1 - start) }, (_, i) =>
          writeFile(join(walletDir, 'turns/entry-' + (start + i)), ''),
        ),
      )
    }
    const list = await request('/api/turns')
    expect(list.body).toEqual([])
    expect(list.headers.get('X-Dhakira-Capture-Limited')).toBe('true')
    expect((await request('/api/status')).body.captureInspection).toMatchObject({
      complete: false,
      limited: true,
      scannedEntries: CAPTURE_READBACK_LIMITS.entries,
    })
  }, 20_000)

  it('bounds aggregate retained bytes without claiming skipped sources are complete', async () => {
    for (let i = 0; i < 5; i++) {
      const content = formatTurnPair(
        turn({ userContent: 'x'.repeat(CAPTURE_READBACK_LIMITS.fileBytes - 1000) }),
      )
      await put('turns/large-' + i + '.md', content)
    }
    const status = (await request('/api/status')).body
    expect(status.turnCount).toBe(0)
    expect(status.retainedTurnCount).toBeLessThan(5)
    expect(status.captureInspection).toMatchObject({ complete: false, limited: true })
  }, 20_000)

  it('bounds distinct ledger probes and reports the omitted sources rather than false verification', async () => {
    for (let start = 0; start <= CAPTURE_READBACK_LIMITS.events; start += 32) {
      await Promise.all(
        Array.from(
          { length: Math.min(32, CAPTURE_READBACK_LIMITS.events + 1 - start) },
          (_, offset) => {
            const index = start + offset
            const pair = turn({ eventId: 'event_' + index.toString(16).padStart(32, '0') })
            return put('turns/events/' + pair.id + '.md', formatTurnPair(pair))
          },
        ),
      )
    }
    const response = await request('/api/turns')
    expect(response.body).toHaveLength(CAPTURE_READBACK_LIMITS.events)
    expect(response.headers.get('X-Dhakira-Capture-Limited')).toBe('true')
    expect((await request('/api/status')).body).toMatchObject({
      turnCount: 0,
      captureInspection: { complete: false, limited: true },
    })
  }, 20_000)

  it('does not describe an unavailable wallet as a completely inspected empty wallet', async () => {
    expect(await inspectDashboardTurns(join(walletDir, 'missing-wallet'))).toMatchObject({
      turns: [],
      captureInspection: { complete: false },
    })
  })

  it('reports empty known turns without inventing archive-only capture counts', async () => {
    const original = plan()
    const archiveOnly = createCapturePlan({
      ...original,
      outputs: original.outputs
        .filter((o) => o.kind === 'archive')
        .map(({ kind, id, path, content }) => ({ kind, id, path, content })),
    })
    await publish(archiveOnly)
    expect((await request('/api/turns')).body).toEqual([])
    expect((await request('/api/status')).body).toMatchObject({
      turnCount: 0,
      retainedTurnCount: 0,
      lastCaptureAt: null,
      captureInspection: { complete: true },
    })
    expect((await request('/api/turns/turn_missing')).status).toBe(404)
  })
})
