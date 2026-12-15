import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  type CapturePlan,
  type CaptureReceipt,
  commitCapturePlan,
  createCapturePlan,
  prepareCapturePlan,
} from '../../src/capture/commit.js'
import {
  cleanSessionContent,
  hasSubstantiveContent,
  reconstructSessions,
} from '../../src/extraction/session-reconstructor.js'

const hash = (value: string): string => createHash('sha256').update(value).digest('hex')
const id = (prefix: 'event' | 'conv' | 'turn', value: string): string =>
  `${prefix}_${hash(`${prefix}:${value}`)}`

const authorize = async (): Promise<void> => {}

interface FixtureOptions {
  provider?: 'hook' | 'anthropic'
  pairs?: number
  turns?: number
  extract?: boolean
  sessionId?: string
  projectId?: string
  tool?: string
  timestamp?: string
}

function renderArchive(
  archiveId: string,
  eventId: string | undefined,
  options: FixtureOptions = {},
): string {
  const messages = Array.from({ length: options.pairs ?? 1 }, (_, index) =>
    [
      '## User',
      `Question ${index}: why use immutable source outputs for this project?`,
      '',
      '## Assistant',
      `Answer ${index}: because retries must preserve accepted bytes and reasoning.`,
    ].join('\n'),
  ).join('\n\n')
  return [
    '---',
    `id: ${archiveId}`,
    `tool: ${options.tool ?? 'claude-code'}`,
    `provider: ${options.provider ?? 'hook'}`,
    'model: test-model',
    `timestamp: ${options.timestamp ?? '2026-10-07T01:00:00.000Z'}`,
    'incognito: false',
    `projectId: ${options.projectId ?? 'explicit:synthetic'}`,
    `sessionId: ${options.sessionId ?? 'native-session'}`,
    ...(eventId
      ? [
          'captureLedger: 1',
          `eventId: ${eventId}`,
          `sourceSessionId: ${options.sessionId ?? 'native-session'}`,
        ]
      : []),
    '---',
    '',
    messages,
    '',
  ].join('\n')
}

function fixture(seed: string, options: FixtureOptions = {}): CapturePlan {
  const eventId = id('event', seed)
  const archiveId = id('conv', seed)
  const tool = options.tool ?? 'claude-code'
  const timestamp = options.timestamp ?? '2026-10-07T01:00:00.000Z'
  const projectId = options.projectId ?? 'explicit:synthetic'
  const outputs = [
    {
      kind: 'archive' as const,
      id: archiveId,
      path: `conversations/events/${archiveId}.md`,
      content: renderArchive(archiveId, eventId, options),
    },
    ...Array.from({ length: options.turns ?? 1 }, (_, index) => {
      // Deliberately unrelated to an archive-derived session/index naming rule.
      const turnId = id('turn', `published:${seed}:${index}`)
      return {
        kind: 'turn' as const,
        id: turnId,
        path: `turns/events/${turnId}.md`,
        content: [
          '---',
          `id: ${turnId}`,
          'captureLedger: 1',
          `eventId: ${eventId}`,
          `tool: ${tool}`,
          `timestamp: ${timestamp}`,
          `projectId: ${projectId}`,
          `sessionId: ${archiveId}`,
          `sourceSessionId: ${options.sessionId ?? 'native-session'}`,
          `turnIndex: ${index}`,
          '---',
          '',
          '## User',
          'Why do we preserve exact immutable capture outputs?',
          '',
          '## Assistant',
          'To make retries and source provenance independently verifiable.',
          '',
        ].join('\n'),
      }
    }),
  ]
  return createCapturePlan({
    schemaVersion: 1,
    eventId,
    requestDigest: hash(`request:${seed}`),
    tool,
    projectId,
    timestamp,
    sourceSessionId: options.sessionId ?? 'native-session',
    policyRevision: null,
    intent: { index: (options.turns ?? 1) > 0, extract: options.extract ?? true },
    outputs,
  })
}

describe('session reconstruction — committed capture sources', () => {
  let walletDir: string

  beforeEach(async () => {
    walletDir = await mkdtemp(join(tmpdir(), 'mw-committed-sessions-'))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(walletDir, { recursive: true, force: true })
  })

  async function writeRelative(path: string, content: string): Promise<void> {
    const target = join(walletDir, path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
  }

  async function prepare(plan: CapturePlan): Promise<CapturePlan> {
    const result = await prepareCapturePlan(walletDir, plan, { authorize })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('synthetic capture preparation failed')
    return result.value.plan
  }

  async function commit(plan: CapturePlan): Promise<CaptureReceipt> {
    const prepared = await prepare(plan)
    const result = await commitCapturePlan(walletDir, prepared, { authorize })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('synthetic capture commit failed')
    return result.value
  }

  function expectedSource(receipt: CaptureReceipt) {
    return {
      eventId: receipt.eventId,
      planHash: receipt.planHash,
      archiveId: receipt.plan.outputs.find((output) => output.kind === 'archive')?.id,
      turns: receipt.plan.outputs
        .filter((output) => output.kind === 'turn')
        .map(({ id: turnId, path, sha256 }) => ({ id: turnId, path, sha256 })),
    }
  }

  it('waits for turns AND completion after archive publication without crossing the hook group threshold', async () => {
    const first = await commit(fixture('first'))
    const pending = await prepare(fixture('second'))
    const archive = pending.outputs[0]
    const turn = pending.outputs[1]
    const interrupted = await commitCapturePlan(walletDir, pending, {
      authorize,
      afterOutput: async (index) => {
        if (index === 0) throw new Error('synthetic crash after archive')
      },
    })
    expect(interrupted.ok).toBe(false)
    expect(await readFile(join(walletDir, archive.path), 'utf8')).toBe(archive.content)
    await expect(readFile(join(walletDir, turn.path))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await reconstructSessions(walletDir)).toEqual([])

    // Even all output files without a completion marker are not a committed event.
    await writeRelative(turn.path, turn.content)
    expect(await reconstructSessions(walletDir)).toEqual([])
    const second = await commit(pending)
    const [session] = await reconstructSessions(walletDir)
    expect(session?.messageCount).toBe(4)
    expect(session?.provenanceStatus).toBe('committed')
    expect(session?.captureSources).toEqual(
      expect.arrayContaining([expectedSource(first), expectedSource(second)]),
    )
  })

  it.each([
    'archive',
    'turn',
  ] as const)('does not consume an event with a corrupt published %s', async (kind) => {
    await commit(fixture('first'))
    const receipt = await commit(fixture('corrupt'))
    const output = receipt.plan.outputs.find((candidate) => candidate.kind === kind)
    if (!output) throw new Error('Missing synthetic output')
    await writeRelative(output.path, output.content.replace('## User', '## User\nCHANGED'))
    expect(await reconstructSessions(walletDir)).toEqual([])
  })

  it('uses exact published turn IDs, relative paths and hashes, never inferred archive turn IDs', async () => {
    const receipt = await commit(fixture('exact-pair', { pairs: 2, turns: 2 }))
    const [session] = await reconstructSessions(walletDir)
    expect(session?.provenanceStatus).toBe('committed')
    expect(session?.captureSources).toEqual([expectedSource(receipt)])
    expect(session?.captureSources?.[0]?.turns).toHaveLength(2)
    for (const turn of session?.captureSources?.[0]?.turns ?? []) {
      const actual = await readFile(join(walletDir, turn.path), 'utf8')
      expect(hash(actual)).toBe(turn.sha256)
      expect(actual).toContain(`id: ${turn.id}`)
    }
    expect(hasSubstantiveContent(cleanSessionContent(session?.content ?? ''))).toBe(true)
    expect(
      await reconstructSessions(walletDir, { processedIds: new Set([receipt.plan.outputs[0].id]) }),
    ).toEqual([])
  })

  it.each([
    'removed',
    'substituted',
  ] as const)('cannot reconstruct declared archives as legacy with %s capture identity', async (identity) => {
    const receipt = await commit(fixture('downgrade', { pairs: 2 }))
    const archive = receipt.plan.outputs[0]
    const stripped = archive.content
      .replace(/^captureLedger: 1\n/m, '')
      .replace(
        /^eventId:.*\n/m,
        identity === 'removed' ? '' : 'eventId: event_' + 'f'.repeat(32) + '\n',
      )
    await writeRelative(archive.path, stripped)
    expect(await reconstructSessions(walletDir)).toEqual([])
    expect(await readFile(join(walletDir, archive.path), 'utf8')).toBe(stripped)
  })

  it('does not enroll stripped archive copies or an identity-changed original', async () => {
    const receipt = await commit(fixture('copies', { pairs: 2 }))
    const archive = receipt.plan.outputs[0]
    const stripped = archive.content
      .replace(/^captureLedger: 1\n/m, '')
      .replace(/^eventId:.*\n/m, '')
    await writeRelative('conversations/copied.md', stripped)
    const sessions = await reconstructSessions(walletDir)
    expect(sessions).toHaveLength(1)
    expect(sessions[0].captureSources).toEqual([expectedSource(receipt)])
    expect(sessions[0].memberIds).toEqual([archive.id])
    await writeRelative(archive.path, stripped.replace('id: ' + archive.id, 'id: conv_changed'))
    expect(await reconstructSessions(walletDir)).toEqual([])
  })

  it.each([
    'missing',
    'corrupt',
  ] as const)('never reconstructs an unmarked source as legacy with a %s plan', async (kind) => {
    const receipt = await commit(fixture('broken-plan', { pairs: 2 }))
    const archive = receipt.plan.outputs[0]
    await writeRelative(
      archive.path,
      archive.content.replace(/^captureLedger: 1\n/m, '').replace(/^eventId:.*\n/m, ''),
    )
    const planPath = join(walletDir, 'sources/capture-plans', receipt.eventId + '.json')
    if (kind === 'missing') await rm(planPath)
    else await writeFile(planPath, '{}')
    expect(await reconstructSessions(walletDir)).toEqual([])
  })

  it('keeps mixed hook grouping but never labels its legacy portion committed', async () => {
    const receipt = await commit(fixture('mixed'))
    await writeRelative('conversations/legacy.md', renderArchive('conv_legacy', undefined))
    const [session] = await reconstructSessions(walletDir)
    expect(session?.messageCount).toBe(4)
    expect(session?.memberIds).toEqual(
      expect.arrayContaining([receipt.plan.outputs[0].id, 'conv_legacy']),
    )
    expect(session?.provenanceStatus).toBe('mixed')
    expect(session?.captureSources).toEqual([expectedSource(receipt)])
  })

  it('represents committed archive-only events with an explicitly empty actual turn set', async () => {
    const receipt = await commit(fixture('zero-turns', { pairs: 2, turns: 0 }))
    const [session] = await reconstructSessions(walletDir)
    expect(session?.provenanceStatus).toBe('committed')
    expect(session?.captureSources).toEqual([{ ...expectedSource(receipt), turns: [] }])
  })

  it('keeps legacy hook and proxy compatibility without invented exact refs', async () => {
    await writeRelative(
      'conversations/hook.md',
      renderArchive('conv_legacy_hook', undefined, { pairs: 2 }),
    )
    await writeRelative(
      'conversations/proxy.md',
      renderArchive('conv_legacy_proxy', undefined, {
        provider: 'anthropic',
        pairs: 2,
      }),
    )
    const sessions = await reconstructSessions(walletDir)
    expect(sessions).toHaveLength(2)
    for (const session of sessions) {
      expect(session.provenanceStatus).toBe('legacy')
      expect(session.captureSources).toBeUndefined()
    }
    expect(sessions.find((session) => session.id === 'conv_legacy_proxy')?.content).toBeUndefined()
  })

  it('preserves legacy canonical event IDs when no ledger has ever been saved', async () => {
    const plan = fixture('pre-ledger', { pairs: 2 })
    const archive = plan.outputs[0]
    await writeRelative(archive.path, archive.content.replace('captureLedger: 1\n', ''))
    const [session] = await reconstructSessions(walletDir)
    expect(session?.provenanceStatus).toBe('legacy')
    expect(session?.captureSources).toBeUndefined()
  })

  it.each([
    'pending',
    'corrupt-plan',
    'committed',
  ] as const)('does not downgrade a marker-stripped %s event to legacy', async (state) => {
    const plan = fixture(`stripped-${state}`, { pairs: 2 })
    if (state === 'committed') await commit(plan)
    else await prepare(plan)
    const archive = plan.outputs[0]
    await writeRelative(archive.path, archive.content.replace('captureLedger: 1\n', ''))
    if (state === 'corrupt-plan') {
      await writeRelative(`sources/capture-plans/${plan.eventId}.json`, '{ broken plan')
    }
    expect(await reconstructSessions(walletDir)).toEqual([])
  })

  it('does not treat an orphaned completion marker as a legacy archive', async () => {
    const plan = fixture('orphan', { pairs: 2 })
    const archive = plan.outputs[0]
    await writeRelative(archive.path, archive.content.replace('captureLedger: 1\n', ''))
    await writeRelative(`sources/captures/${plan.eventId}.json`, '{ broken completion')
    expect(await reconstructSessions(walletDir)).toEqual([])
  })

  it('rejects malformed completion markers and emits metadata-only diagnostics', async () => {
    const receipt = await commit(fixture('malformed-marker', { pairs: 2 }))
    const privateText = 'PRIVATE_SYNTHETIC_MARKER_CONTENT'
    await writeRelative(`sources/captures/${receipt.eventId}.json`, `{ ${privateText}`)
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    expect(await reconstructSessions(walletDir)).toEqual([])
    const messages = stderr.mock.calls.map(([text]) => String(text)).join('')
    expect(messages).toContain('capture_commit_unverifiable')
    expect(messages).not.toContain(privateText)
    expect(messages).not.toContain(walletDir)
    expect(messages).not.toContain(receipt.plan.outputs[0].content)
  })

  it.each([
    ['captureLedger: 1', 'captureLedger: 2'],
    ['captureLedger: 1', 'captureLedger: "1"'],
    ['captureLedger: 1', 'captureLedger: null'],
    ['captureLedger: 1', 'captureLedger: [1]'],
    ['eventId: EVENT_ID', 'eventId: [private-untrusted-metadata]'],
    ['eventId: EVENT_ID', 'eventId: ../../private-untrusted-metadata'],
    ['eventId: EVENT_ID\n', ''],
  ])('never downgrades malformed new-format frontmatter (%s) to legacy', async (from, to) => {
    const plan = fixture('malformed-fm', { pairs: 2 })
    const archive = plan.outputs[0]
    const content = archive.content.replace(from.replace('EVENT_ID', plan.eventId), to)
    await writeRelative(archive.path, content)
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    expect(await reconstructSessions(walletDir)).toEqual([])
    expect(stderr.mock.calls.map(([text]) => String(text)).join('')).not.toContain(
      'private-untrusted-metadata',
    )
  })

  it('rejects malformed archive YAML without exposing parser excerpts', async () => {
    const plan = fixture('invalid-yaml', { pairs: 2 })
    const archive = plan.outputs[0]
    const privateText = 'PRIVATE_SYNTHETIC_ARCHIVE_CONTENT'
    await writeRelative(
      archive.path,
      archive.content.replace('model: test-model', `model: [unterminated-${privateText}`),
    )
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    expect(await reconstructSessions(walletDir)).toEqual([])
    const messages = stderr.mock.calls.map(([text]) => String(text)).join('')
    expect(messages).toContain('invalid_frontmatter')
    expect(messages).not.toContain(privateText)
  })

  it('does not invent references to turn files that were not in the accepted plan', async () => {
    const receipt = await commit(fixture('no-extra-turns', { pairs: 2 }))
    const unrelated = fixture('unrelated-turns').outputs[1]
    await writeRelative(unrelated.path, unrelated.content)
    const [session] = await reconstructSessions(walletDir)
    expect(session?.captureSources).toEqual([expectedSource(receipt)])
    expect(session?.captureSources?.[0]?.turns).toHaveLength(1)
    expect(session?.captureSources?.[0]?.turns.some((turn) => turn.id === unrelated.id)).toBe(false)
  })

  it('requires extraction intent even when all files and the completion marker are valid', async () => {
    await commit(fixture('no-extraction', { pairs: 2, extract: false }))
    expect(await reconstructSessions(walletDir)).toEqual([])
  })

  it('drops a committed proxy with a missing turn rather than re-reading it as legacy', async () => {
    const receipt = await commit(fixture('proxy-missing-turn', { provider: 'anthropic', pairs: 2 }))
    const turn = receipt.plan.outputs.find((output) => output.kind === 'turn')
    if (!turn) throw new Error('Missing synthetic turn')
    await rm(join(walletDir, turn.path))
    expect(await reconstructSessions(walletDir)).toEqual([])
  })

  it('does not borrow lineage from an earlier proxy when the representative is legacy', async () => {
    await commit(fixture('earlier-proof', { provider: 'anthropic', pairs: 1 }))
    await writeRelative(
      'conversations/later-legacy.md',
      renderArchive('conv_later_legacy', undefined, {
        provider: 'anthropic',
        pairs: 2,
        timestamp: '2026-10-07T01:01:00.000Z',
      }),
    )
    const [session] = await reconstructSessions(walletDir)
    expect(session?.id).toBe('conv_later_legacy')
    expect(session?.provenanceStatus).toBe('legacy')
    expect(session?.captureSources).toBeUndefined()
  })

  it('does not let an archive copy at another path borrow a valid receipt', async () => {
    const receipt = await commit(fixture('copied-path'))
    await writeRelative('conversations/copied.md', receipt.plan.outputs[0].content)
    // The real file has one pair; accepting the copy would incorrectly cross the gate.
    expect(await reconstructSessions(walletDir)).toEqual([])
  })

  it('rejects an archive that names another committed event', async () => {
    const first = await commit(fixture('real-event'))
    const imposter = fixture('wrong-event', { pairs: 2 })
    const archive = imposter.outputs[0]
    await writeRelative(archive.path, archive.content.replace(imposter.eventId, first.eventId))
    expect(await reconstructSessions(walletDir)).toEqual([])
  })

  it('keeps the proxy representative algorithm and bridges only its verified actual outputs', async () => {
    await commit(
      fixture('proxy-earlier', {
        provider: 'anthropic',
        pairs: 1,
        timestamp: '2026-10-07T01:00:00.000Z',
      }),
    )
    const latest = await commit(
      fixture('proxy-later', {
        provider: 'anthropic',
        pairs: 3,
        turns: 2,
        timestamp: '2026-10-07T01:01:00.000Z',
      }),
    )
    const [session] = await reconstructSessions(walletDir)
    expect(session?.id).toBe(latest.plan.outputs[0].id)
    expect(session?.messageCount).toBe(6)
    expect(session?.provenanceStatus).toBe('committed')
    expect(session?.captureSources).toEqual([expectedSource(latest)])
    expect(session?.content).toBe(latest.plan.outputs[0].content)
    // A later edit cannot substitute unverified bytes in the returned snapshot.
    await writeRelative(latest.plan.outputs[0].path, 'changed after reconstruction')
    expect(session?.content).toBe(latest.plan.outputs[0].content)
  })

  it('does not merge committed hook groups across scope, native session or tool', async () => {
    await commit(fixture('scope-first'))
    await commit(fixture('scope-second', { projectId: 'explicit:other' }))
    await commit(fixture('scope-third', { sessionId: 'another-session' }))
    await commit(fixture('scope-fourth', { tool: 'codex' }))
    expect(await reconstructSessions(walletDir)).toEqual([])
  })

  it('bounds committed source batches without dropping refs or weakening the short-session gate', async () => {
    const receipts: CaptureReceipt[] = []
    for (let index = 0; index < 33; index++)
      receipts.push(await commit(fixture('bounded-' + index)))
    const first = await reconstructSessions(walletDir)
    expect(first).toHaveLength(1)
    expect(first[0]?.memberIds).toHaveLength(32)
    const processedIds = new Set(first[0]?.memberIds)
    // The one remaining real turn is still below the existing minimum; do not
    // invent a second user or mark it consumed just to close a batch.
    expect(await reconstructSessions(walletDir, { processedIds })).toEqual([])
    receipts.push(await commit(fixture('bounded-33')))
    const later = await reconstructSessions(walletDir, { processedIds })
    expect(later).toHaveLength(1)
    expect(later[0]?.memberIds).toHaveLength(2)
    const all = await reconstructSessions(walletDir)
    expect(all.map((session) => session.captureSources?.length)).toEqual([32, 2])
    expect(all.flatMap((session) => session.memberIds ?? []).sort()).toEqual(
      receipts.map((receipt) => receipt.plan.outputs[0].id).sort(),
    )
    expect(
      all
        .flatMap((session) => session.captureSources ?? [])
        .flatMap((source) => source.turns)
        .map((turn) => turn.id)
        .sort(),
    ).toEqual(
      receipts
        .flatMap((receipt) => receipt.plan.outputs.filter((output) => output.kind === 'turn'))
        .map((output) => output.id)
        .sort(),
    )
    expect(all.every((session) => session.provenanceStatus === 'committed')).toBe(true)
  }, 30000)
})
