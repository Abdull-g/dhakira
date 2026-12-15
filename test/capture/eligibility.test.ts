// Real synthetic ledger/files only; no network, models, provider or wallet configuration.
import { createHash } from 'node:crypto'
import type { Dir } from 'node:fs'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CAPTURE_ASSOCIATION_LIMITS,
  inspectCaptureAssociations,
} from '../../src/capture/associations.js'
import {
  type CapturePlan,
  commitCapturePlan,
  createCapturePlan,
  prepareCapturePlan,
  readCapturePlan,
} from '../../src/capture/commit.js'
import { CaptureEligibilityReader } from '../../src/capture/eligibility.js'
import { formatTurnPair } from '../../src/capture/turns.js'
import { committedTurnBody } from '../../src/retrieval/loader.js'

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, opendir: vi.fn(actual.opendir) }
})
const realFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const event = (seed: string) => 'event_' + hash(seed)
const authorize = async () => {}
let wallet: string
beforeEach(async () => {
  wallet = await fs.mkdtemp(join(tmpdir(), 'capture-eligibility-'))
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.mocked(fs.opendir).mockImplementation(realFs.opendir)
  await fs.rm(wallet, { recursive: true, force: true })
})
async function write(path: string, body: string) {
  await fs.mkdir(dirname(join(wallet, path)), { recursive: true })
  await fs.writeFile(join(wallet, path), body)
}
function plan(seed = 'one', extract = false): CapturePlan {
  const eventId = event(seed),
    turnId = 'turn_' + hash(seed),
    archiveId = 'conv_' + hash(seed)
  const timestamp = '2026-10-07T00:00:00.000Z',
    projectId = 'explicit:synthetic'
  return createCapturePlan({
    eventId,
    requestDigest: hash('request:' + seed),
    tool: 'codex',
    timestamp,
    projectId,
    policyRevision: null,
    intent: { index: true, extract },
    outputs: [
      {
        kind: 'archive',
        id: archiveId,
        path: 'conversations/events/' + archiveId + '.md',
        content: [
          '---',
          'id: ' + archiveId,
          'captureLedger: 1',
          'eventId: ' + eventId,
          'tool: codex',
          'timestamp: ' + timestamp,
          'projectId: ' + projectId,
          '---',
          '## User',
          'Synthetic PostgreSQL rationale.',
          '## Assistant',
          'Transactions.',
          '',
        ].join('\n'),
      },
      {
        kind: 'turn',
        id: turnId,
        path: 'turns/events/' + turnId + '.md',
        content: formatTurnPair({
          id: turnId,
          eventId,
          captureLedger: 1,
          sessionId: 'synthetic',
          tool: 'codex',
          timestamp,
          turnIndex: 0,
          contextFingerprint: 'default',
          projectId,
          userContent: 'Synthetic PostgreSQL rationale.',
          assistantContent: 'Transactions.',
        }),
      },
    ],
  })
}
async function prepare(value: CapturePlan) {
  const result = await prepareCapturePlan(wallet, value, { authorize })
  if (!result.ok) throw result.error
}
async function commit(value: CapturePlan) {
  await prepare(value)
  const result = await commitCapturePlan(wallet, value, { authorize })
  if (!result.ok) throw result.error
}
function strip(body: string, substitute = false) {
  return body
    .replace(/^captureLedger: 1\n/m, '')
    .replace(/^eventId:.*\n/m, substitute ? 'eventId: ' + event('nonexistent') + '\n' : '')
}
function legacy() {
  return strip(plan('genuine-legacy').outputs[1].content)
}
const status = async (body: string, kind: 'turn' | 'archive' = 'turn', path?: string) =>
  (await new CaptureEligibilityReader(wallet).inspect(body, kind, path)).status

describe('engine capture no-downgrade policy', () => {
  it.each([
    false,
    true,
  ])('preserves immediate committed source eligibility (extract=%s)', async (extract) => {
    const value = plan('one', extract)
    await commit(value)
    const turn = value.outputs[1]
    expect(await committedTurnBody(wallet, turn.content, turn.path)).toBe(true)
    expect(await status(turn.content)).toBe('committed')
    await expect(fs.stat(join(wallet, '.extraction-journal'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })
  it.each([
    'turn',
    'archive',
  ] as const)('reverse-associates %s by ID OR path, never by a guessed event', async (kind) => {
    const value = plan()
    await commit(value)
    const output = value.outputs.find((o) => o.kind === kind)!
    const stripped = strip(output.content)
    expect(await status(stripped, kind)).toBe('ineligible')
    expect(await status(strip(output.content, true), kind)).toBe('ineligible')
    expect(await status(stripped, kind, kind + '/copied.md')).toBe('ineligible')
    expect(
      await status(
        stripped.replace('id: ' + output.id, 'id: synthetic_unrelated'),
        kind,
        output.path,
      ),
    ).toBe('ineligible')
    expect(await status('no header at all', kind, output.path)).toBe('ineligible')
    expect(await fs.readFile(join(wallet, output.path), 'utf8')).toBe(output.content)
  })
  it('does not accept a copied marked source, wrong kind, foreign event or mismatched ID', async () => {
    const value = plan()
    await commit(value)
    const turn = value.outputs[1]
    expect(await status(turn.content, 'turn', 'turns/copied.md')).toBe('ineligible')
    expect(await status(turn.content, 'archive', turn.path)).toBe('ineligible')
    expect(await status(turn.content.replace(value.eventId, event('other')))).toBe('ineligible')
    expect(await status(turn.content.replace('id: ' + turn.id, 'id: turn_' + hash('other')))).toBe(
      'ineligible',
    )
  })
  it.each([
    '../turns/legacy.md',
    '/turns/legacy.md',
    'turns/../legacy.md',
    'turns//legacy.md',
    'turns/./legacy.md',
    'conversations/legacy.md',
  ])('rejects noncanonical relative turn path %s even for legacy', async (path) => {
    expect(await status(legacy(), 'turn', path)).toBe('ineligible')
  })

  it('pending plan membership is enough to forbid legacy, not enough to permit recall', async () => {
    const value = plan()
    await prepare(value)
    await write(value.outputs[1].path, value.outputs[1].content)
    expect(await status(value.outputs[1].content)).toBe('ineligible')
    expect(await status(strip(value.outputs[1].content))).toBe('ineligible')
    expect((await inspectCaptureAssociations(wallet)).complete).toBe(true)
  })
  it.each([
    'missing',
    'corrupt',
    'symlink',
  ] as const)('a %s plan cannot prove a stripped source is legacy', async (failure) => {
    const value = plan()
    await commit(value)
    const path = join(wallet, 'sources/capture-plans/' + value.eventId + '.json')
    if (failure === 'corrupt') await fs.writeFile(path, '{ synthetic broken plan')
    else {
      await fs.rm(path)
      if (failure === 'symlink') await fs.symlink(join(wallet, value.outputs[0].path), path)
    }
    for (const output of value.outputs) {
      await write(output.path, strip(output.content))
      expect(await status(strip(output.content), output.kind, output.path)).toBe('unknown')
      expect(await fs.readFile(join(wallet, output.path), 'utf8')).toBe(strip(output.content))
    }
    expect((await inspectCaptureAssociations(wallet)).complete).toBe(false)
  })
  it('does not invent refs from an invalid plan, and blocks unrelated legacy while leaving proved sources usable', async () => {
    const value = plan()
    await commit(value)
    const forged = JSON.parse(JSON.stringify(plan('forged')))
    forged.outputs[0].sha256 = '0'.repeat(64)
    await write('sources/capture-plans/' + forged.eventId + '.json', JSON.stringify(forged) + '\n')
    const inventory = await inspectCaptureAssociations(wallet)
    expect(inventory.complete).toBe(false)
    expect(inventory.ids.has(forged.outputs[0].id)).toBe(false)
    expect(await status(legacy())).toBe('unknown')
    expect(await status(value.outputs[1].content)).toBe('committed')
  })
  it('re-verifies changed or removed sibling bytes even on the same reader', async () => {
    const value = plan()
    await commit(value)
    const reader = new CaptureEligibilityReader(wallet)
    expect((await reader.inspect(value.outputs[1].content, 'turn')).status).toBe('committed')
    await write(value.outputs[0].path, 'synthetic changed sibling')
    expect((await reader.inspect(value.outputs[1].content, 'turn')).status).toBe('ineligible')
    await fs.rm(join(wallet, value.outputs[0].path))
    expect((await reader.inspect(value.outputs[1].content, 'turn')).status).toBe('ineligible')
  })
  it('makes genuine pre-ledger compatibility explicit without claiming a receipt', async () => {
    expect(await new CaptureEligibilityReader(wallet).inspect(legacy(), 'turn')).toEqual({
      status: 'legacy',
      policy: 'bounded-negative-inventory',
    })
    const preLedgerEvent = plan('unpublished').outputs[1].content.replace(
      /^captureLedger: 1\n/m,
      '',
    )
    expect(await committedTurnBody(wallet, preLedgerEvent)).toBe(true)
    expect(await new CaptureEligibilityReader(undefined).inspect(legacy(), 'turn')).toEqual({
      status: 'legacy',
      policy: 'unowned-compatibility',
    })
    expect(await committedTurnBody(undefined, plan().outputs[1].content)).toBe(false)
  })
  it('never caches absence across calls/wallets, and invalidates a reused negative scan on publication', async () => {
    const value = plan()
    const stripped = strip(value.outputs[1].content)
    const reused = new CaptureEligibilityReader(wallet)
    expect((await reused.inspect(stripped, 'turn')).status).toBe('legacy')
    await commit(value)
    expect((await reused.inspect(stripped, 'turn')).status).toBe('unknown')
    expect(await status(stripped)).toBe('ineligible')
    const other = await fs.mkdtemp(join(tmpdir(), 'capture-other-'))
    try {
      expect(await committedTurnBody(other, stripped)).toBe(true)
    } finally {
      await fs.rm(other, { recursive: true, force: true })
    }
  })
  it.each([
    'id: [bad]',
    'captureLedger: 0',
    'eventId: [bad]',
    'eventId: invalid',
  ])('fails closed on malformed metadata %s', async (extra) => {
    const raw = legacy().replace('---\n', '---\n' + extra + '\n')
    expect(await status(raw)).toBe('ineligible')
  })
})

describe('bounded association inventory', () => {
  it('stays complete at exact entry/member/byte limits and unknown below any bound', async () => {
    const value = plan()
    await commit(value)
    const planBytes = Buffer.byteLength(JSON.stringify(value) + '\n')
    const exact = await inspectCaptureAssociations(wallet, { entries: 2, members: 2, planBytes })
    expect(exact).toMatchObject({
      complete: true,
      limited: false,
      scannedEntries: 2,
      members: 2,
      planBytes,
    })
    for (const limits of [{ entries: 1 }, { members: 1 }, { planBytes: planBytes - 1 }]) {
      const limited = await inspectCaptureAssociations(wallet, limits)
      expect(limited).toMatchObject({ complete: false, limited: true })
      expect(limited.scannedEntries).toBeLessThanOrEqual(limits.entries ?? 1024)
      expect(limited.members).toBeLessThanOrEqual(limits.members ?? 4096)
      expect(limited.planBytes).toBeLessThanOrEqual(
        limits.planBytes ?? CAPTURE_ASSOCIATION_LIMITS.planBytes,
      )
    }
  })
  it('counts duplicate declarations rather than unique IDs against the member limit', async () => {
    const value = plan()
    await prepare(value)
    // Another validated plan can declare the same output ID/path with its own
    // event bytes. Neither plan alone is publication proof.
    const other = plan('other')
    const repeated = createCapturePlan({
      ...other,
      outputs: value.outputs.map((o) => ({
        kind: o.kind,
        id: o.id,
        path: o.path,
        content: o.content.replaceAll(value.eventId, other.eventId),
      })),
    })
    await prepare(repeated)
    const inventory = await inspectCaptureAssociations(wallet, { members: 3 })
    expect(inventory).toMatchObject({ complete: false, limited: true, members: 3 })
    expect(inventory.ids.size).toBe(2)
  })
  it('reserves bytes even for invalid plans and enforces the low-level preallocation bound', async () => {
    const value = plan()
    await prepare(value)
    const bytes = Buffer.byteLength(JSON.stringify(value) + '\n')
    const tooSmall = await readCapturePlan(wallet, value.eventId, bytes - 1)
    expect(tooSmall).toMatchObject({ ok: false, error: { code: 'capture_file_too_large' } })
    expect(await readCapturePlan(wallet, value.eventId, bytes)).toMatchObject({ ok: true })
    await write('sources/capture-plans/' + value.eventId + '.json', 'INVALID')
    expect(await inspectCaptureAssociations(wallet)).toMatchObject({
      complete: false,
      planBytes: 7,
    })
  })
  it('does not allocate an oversized sparse plan or infer membership from its filename', async () => {
    const value = plan()
    await prepare(value)
    const path = join(wallet, 'sources/capture-plans/' + value.eventId + '.json')
    await fs.truncate(path, CAPTURE_ASSOCIATION_LIMITS.planBytes + 1)
    const inventory = await inspectCaptureAssociations(wallet)
    expect(inventory).toMatchObject({ complete: false, limited: true, planBytes: 0, members: 0 })
    expect(await status(legacy())).toBe('unknown')
  })
  it('rejects unsafe directories and unexpected/orphan entries rather than inventing legacy proof', async () => {
    await fs.mkdir(join(wallet, 'elsewhere'))
    await fs.symlink(join(wallet, 'elsewhere'), join(wallet, 'sources'))
    expect((await inspectCaptureAssociations(wallet)).complete).toBe(false)
    expect(await status(legacy())).toBe('unknown')
    await fs.rm(join(wallet, 'sources'))
    await write('sources/captures/' + event('orphan') + '.json', '{}')
    expect(await status(legacy())).toBe('unknown')
    await write('sources/capture-plans/unexpected.tmp', '{}')
    expect((await inspectCaptureAssociations(wallet)).complete).toBe(false)
  })
  it.each([
    'EACCES',
    'EIO',
    'ENOENT',
  ])('never calls an observed-but-unreadable inventory absent (%s)', async (code) => {
    await fs.mkdir(join(wallet, 'sources', 'capture-plans'), { recursive: true })
    vi.mocked(fs.opendir).mockRejectedValueOnce(
      Object.assign(new Error('SYNTHETIC_PRIVATE_ERROR'), { code }),
    )
    const result = await new CaptureEligibilityReader(wallet).inspect(legacy(), 'turn')
    expect(result).toEqual({ status: 'unknown', reason: 'capture_association_unavailable' })
    expect(JSON.stringify(result)).not.toContain('SYNTHETIC_PRIVATE_ERROR')
  })

  it('closes directory handles on a bounded early exit', async () => {
    await prepare(plan())
    let opened: Dir | undefined
    vi.mocked(fs.opendir).mockImplementationOnce(async (...args) => {
      opened = await realFs.opendir(...args)
      return opened
    })
    expect(await inspectCaptureAssociations(wallet, { entries: 0 })).toMatchObject({
      complete: false,
      limited: true,
    })
    expect(opened).toBeDefined()
    await expect(opened!.read()).rejects.toMatchObject({ code: 'ERR_DIR_CLOSED' })
  })

  it.each([
    'entries',
    'members',
    'planBytes',
  ] as const)('cannot raise or invalidate the %s cap', async (key) => {
    for (const value of [-1, 0.5, Number.NaN, CAPTURE_ASSOCIATION_LIMITS[key] + 1])
      await expect(inspectCaptureAssociations(wallet, { [key]: value })).rejects.toThrow(
        'invalid_capture_association_limit',
      )
  })
})
