import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  commitCapturePlan,
  createCapturePlan,
  prepareCapturePlan,
} from '../../src/capture/commit.js'
import { writeTurnPairWithContent } from '../../src/capture/turns.js'
import { operationIdentity, type SessionJournal } from '../../src/extraction/journal.js'
import {
  automaticSources,
  completedLineage,
  pendingAutomaticFence,
  withAutomaticFactLineage,
} from '../../src/store/automatic-lineage.js'
import { factVersion } from '../../src/store/fact-repository.js'
import {
  commitLifecycleMutation,
  inspectLifecycleRecord,
  previewLifecycleMutation,
} from '../../src/store/lifecycle.js'
import { initializeVerifiedPolicy } from '../../src/store/policy.js'
import { preflightWallet, type WalletPreflight } from '../../src/store/wallet-preflight.js'
import { openWalletRuntime, type WalletRuntime } from '../../src/store/wallet-runtime.js'
import { projectDocumentKey } from '../../src/synthesis/project-receipt.js'

let base: string
let wallet: string
let runtime: WalletRuntime | undefined
const secret = 'PRIVATE-SOURCE-TEXT-and-synthetic-credential'
const timestamp = '2026-10-07T03:00:00.000Z'
beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'preflight-')))
  wallet = join(base, 'wallet')
  await fs.mkdir(wallet)
})
afterEach(async () => {
  // Never delete an owned fixture when closure is uncertain.
  await runtime?.close({ timeoutMs: 3000 })
  runtime = undefined
  await fs.rm(base, { recursive: true, force: true })
})
async function put(path: string, raw: string): Promise<void> {
  await fs.mkdir(dirname(join(wallet, path)), { recursive: true })
  await fs.writeFile(join(wallet, path), raw)
}
async function inspect(
  options: Parameters<typeof preflightWallet>[1] = {},
): Promise<WalletPreflight> {
  runtime ??= await openWalletRuntime(wallet)
  return runtime.run('test:preflight', () => preflightWallet(wallet, options))
}
function privateAndPartial(result: WalletPreflight): void {
  expect(result.maintenanceReady).toBe(false)
  expect(result.semanticComplete).toBe(false)
  expect(result.coherence).toBe('not-established')
  expect(result.quiescence).toBe('not-established')
  expect(result.missingValidators.length).toBeGreaterThan(0)
  expect(result.status).not.toBe('complete')
  const raw = JSON.stringify(result)
  for (const value of [secret, wallet, 'event_', 'mem_private', 'op_'])
    expect(raw).not.toContain(value)
  expect(Buffer.byteLength(raw)).toBeLessThan(16384)
}
async function capture(committed = false) {
  const event = 'event_' + factVersion('event')
  const archive = 'conv_' + factVersion('archive').slice(0, 32)
  const turn = 'turn_' + factVersion('turn')
  const content = (id: string) =>
    [
      '---',
      'id: ' + id,
      'captureLedger: 1',
      'eventId: ' + event,
      'tool: fixture',
      'projectId: explicit:preflight',
      'timestamp: ' + timestamp,
      '---',
      '',
      secret,
    ].join('\n')
  const plan = createCapturePlan({
    eventId: event,
    requestDigest: factVersion('request'),
    tool: 'fixture',
    projectId: 'explicit:preflight',
    timestamp,
    policyRevision: null,
    intent: { index: true, extract: true },
    outputs: [
      {
        kind: 'archive',
        id: archive,
        path: 'conversations/events/' + archive + '.md',
        content: content(archive),
      },
      { kind: 'turn', id: turn, path: 'turns/events/' + turn + '.md', content: content(turn) },
    ],
  })
  const allowed = { authorize: async () => {} }
  const prepared = await prepareCapturePlan(wallet, plan, allowed)
  if (!prepared.ok) throw prepared.error
  if (committed) {
    const result = await commitCapturePlan(wallet, plan, allowed)
    if (!result.ok) throw result.error
  }
  return plan
}
function journal(completed = true): SessionJournal {
  return {
    version: 1,
    id: 'session_private',
    sourceDigest: factVersion('source'),
    memberIds: ['conv_private'],
    projectId: 'explicit:preflight',
    timestamp,
    facts: [],
    summaryUpdate: secret,
    actions: [],
    completedAt: completed ? timestamp : null,
  }
}
async function putJournal<T extends { id: string }>(value: T) {
  await put('.extraction-journal/' + factVersion(value.id) + '.json', JSON.stringify(value))
}

describe('bounded read-only semantic preflight', () => {
  it('requires real current runtime activity', async () => {
    const outside = await preflightWallet(wallet)
    expect(outside.diagnostics).toContain('activity-unavailable')
    expect(outside.counts.contentReads).toBe(0)
    privateAndPartial(outside)
  })
  it('rejects wrong-wallet and inherited expired activity', async () => {
    runtime = await openWalletRuntime(wallet)
    const other = join(base, 'other')
    await fs.mkdir(other)
    const wrong = await runtime.run('wrong', () => preflightWallet(other))
    expect(wrong.diagnostics).toContain('activity-unavailable')
    let wake = () => {}
    const wait = new Promise<void>((resolve) => {
      wake = resolve
    })
    let later!: Promise<WalletPreflight>
    await runtime.run('expired', async () => {
      later = wait.then(() => preflightWallet(wallet))
    })
    wake()
    expect((await later).diagnostics).toContain('activity-unavailable')
  })
  it('legitimate empty wallet is observed but never complete authority', async () => {
    const result = await inspect()
    expect(result.metadata.status).toBe('complete')
    expect(result.counts.contentReads).toBe(0)
    expect(result.resources).toBe('closed')
    privateAndPartial(result)
  })
  it('validates committed captures without emitting their private IDs or text', async () => {
    await capture(true)
    const result = await inspect()
    expect(result.categories.capture.checked).toBe(1)
    expect(result.categories.capture.invalid).toBe(0)
    expect(result.categories.capture.pending).toBe(0)
    expect(result.categories.sources.checked).toBe(2)
    privateAndPartial(result)
  })
  it('keeps frozen plans with missing publications pending', async () => {
    await capture()
    const result = await inspect()
    expect(result.categories.capture.pending).toBe(1)
    expect(result.diagnostics).toContain('capture-pending')
    privateAndPartial(result)
  })
  it.each([false, true])('rejects conflicting output bytes, committed=%s', async (committed) => {
    const plan = await capture(committed)
    await put(plan.outputs[0].path, secret + 'corrupt')
    const result = await inspect()
    expect(result.categories.capture.invalid).toBe(1)
    expect(result.diagnostics).toContain('capture-invalid')
    privateAndPartial(result)
  })
  it('finds orphan and malformed markers without returning private marker data', async () => {
    await put('sources/captures/event_' + factVersion('orphan') + '.json', secret)
    const result = await inspect()
    expect(result.categories.capture.invalid).toBe(1)
    expect(result.diagnostics).toContain('capture-orphan')
    privateAndPartial(result)
  })
  it.each([
    null,
    { version: 1, baseRefreshedAt: timestamp },
  ])('distinguishes pending journals from contradictory follow-up %j', async (followUp) => {
    const value = journal(false)
    await putJournal({ ...value, ...(followUp ? { derivedFollowUp: followUp } : {}) })
    const result = await inspect()
    expect(result.categories.journals[followUp ? 'invalid' : 'pending']).toBe(1)
    privateAndPartial(result)
  })
  it('keeps legitimate historical journals explicitly legacy/unverified', async () => {
    await putJournal({ ...journal(), followUpAt: timestamp })
    const result = await inspect()
    expect(result.categories.journals.checked).toBe(1)
    expect(result.categories.journals.legacy).toBe(1)
    privateAndPartial(result)
  })
  it.each([
    '{',
    JSON.stringify({
      schemaVersion: 1,
      generation: 0,
      suppressedTurns: {},
      suppressedClaims: {},
      ownerClaims: {},
      pending: ['op_' + 'a'.repeat(32)],
    }),
  ])('rejects corrupt or unresolved lifecycle state', async (raw) => {
    await put('.lifecycle/state.json', raw)
    const result = await inspect()
    expect(
      result.categories.lifecycle.invalid + result.categories.lifecycle.pending,
    ).toBeGreaterThan(0)
    privateAndPartial(result)
  })
  it('rejects a malformed operation rather than treating it as a harmless draft', async () => {
    await put(
      '.lifecycle/operations/op_' + 'a'.repeat(32) + '.json',
      JSON.stringify({ schemaVersion: 1, status: 'prepared', preview: { replacement: secret } }),
    )
    const result = await inspect()
    expect(result.categories.lifecycle.invalid).toBe(1)
    privateAndPartial(result)
  })
  it('parses legitimate legacy facts and rejects filename/content identity mismatch', async () => {
    await put('memories/mem_private.md', '---\nid: mem_private\n---\n' + secret)
    expect((await inspect()).categories.facts.legacy).toBe(1)
    await put('memories/mem_private.md', '---\nid: somebody_else\n---\n' + secret)
    expect((await inspect()).categories.facts.invalid).toBe(1)
  })
  it('does not certify unassociated sources as committed or fabricate lineage', async () => {
    await put('turns/legacy.md', secret)
    const result = await inspect()
    expect(result.categories.sources.unvalidated).toBe(1)
    expect(result.categories.sources.checked).toBe(0)
    privateAndPartial(result)
  })
  it.each([
    'profile.md',
    'projects/brief.md',
  ])('leaves stale and unmanifested %s explicitly unvalidated', async (path) => {
    await put(path, '---\ndhakiraDerived:\n  validUntil: 2000-01-01T00:00:00.000Z\n---\n' + secret)
    let result = await inspect()
    expect(result.categories.derived.unvalidated).toBe(1)
    expect(result.counts.contentReads).toBe(0)
    await put(path, secret)
    result = await inspect()
    expect(result.categories.derived.unvalidated).toBe(1)
    privateAndPartial(result)
  })
  it.each([
    'config.yaml',
    'wallet.sqlite',
    '.extraction-state.json',
    '.automatic-lineage/registry.json',
    '.lifecycle/policy.json',
  ])('recognizes %s without reading its body', async (path) => {
    await put(path, secret)
    const result = await inspect()
    expect(result.counts.contentReads).toBe(0)
    expect(result.diagnostics).toContain('unvalidated-category')
    privateAndPartial(result)
  })
  it.each([
    'mystery.json',
    '.atomic-' + 'a'.repeat(24),
  ])('blocks ordinary coverage for unknown/staging %s', async (path) => {
    await put(path, secret)
    await put('memories/mem_private.md', '---\nid: mem_private\n---\n' + secret)
    const result = await inspect()
    expect(result.counts.contentReads).toBe(0)
    privateAndPartial(result)
  })
  it.each([0, -1, 1.5, NaN, Infinity, 513])('denies invalid content limits %s', async (value) => {
    const result = await inspect({ maxRecords: value })
    expect(result.diagnostics).toContain('invalid-limits')
    expect(result.counts.contentReads).toBe(0)
  })
  it('accounts byte, entry, record and work limits without calling them corruption', async () => {
    await put('memories/mem_private.md', '---\nid: mem_private\n---\n' + secret)
    for (const limit of [
      { maxFileBytes: 1 },
      { maxTotalBytes: 1 },
      { maxEntries: 1 },
      { maxWork: 1 },
    ]) {
      const result = await inspect(limit)
      expect(result.status).toBe('limited')
      expect(result.categories.facts.invalid).toBe(0)
      privateAndPartial(result)
    }
    await put('memories/other.md', '---\nid: other\n---\n' + secret)
    expect((await inspect({ maxRecords: 1 })).status).toBe('limited')
  })
})

async function managed() {
  const plan = await capture(true)
  const j: SessionJournal = {
    ...journal(),
    automaticLineage: {
      schemaVersion: 1,
      precision: 'batch-input',
      provenanceStatus: 'committed',
      captureSources: [
        {
          eventId: plan.eventId,
          planHash: factVersion(JSON.stringify(plan) + '\n'),
          archiveId: plan.outputs[0].id,
          turns: [
            { id: plan.outputs[1].id, path: plan.outputs[1].path, sha256: plan.outputs[1].sha256 },
          ],
        },
      ],
    },
    facts: [
      {
        text: secret,
        category: 'CONTEXT',
        confidence: 'HIGH',
        salience: { score: 0.5, tier: 'standard', reason: 'fixture' },
      },
    ],
    actions: [],
  }
  const operationId = operationIdentity(j, 0)
  const id = 'mem_' + operationId.slice(0, 32)
  const content = withAutomaticFactLineage(
    [
      '---',
      'id: ' + id,
      'projectId: ' + j.projectId,
      'source: ' + j.id,
      'operationId: ' + operationId,
      'category: CONTEXT',
      'confidence: HIGH',
      'salienceScore: 0.5',
      'salienceTier: standard',
      'invalidatedAt: null',
      '---',
      '',
      secret,
    ].join('\n'),
    j,
  )
  j.actions.push({
    decision: { action: 'ADD', fact: j.facts[0] },
    operationId,
    applied: true,
    replacement: { id, content },
  })
  await putJournal(j)
  await put('memories/' + id + '.md', content)
  const source = automaticSources(j.automaticLineage!)[0]
  const fencePath = '.automatic-lineage/sources/' + factVersion(source.id) + '.json'
  const fence = { ...pendingAutomaticFence(j, source), status: 'complete', ...completedLineage(j) }
  await put(fencePath, JSON.stringify(fence))
  return { j, id, content, fence, fencePath }
}

describe('canonical journal, fact, fence and operation relations', () => {
  it('validates exact completed managed schema, frozen source membership and fence seal', async () => {
    await managed()
    const result = await inspect()
    expect(result.categories.journals).toMatchObject({ checked: 1, invalid: 0, legacy: 0 })
    expect(result.categories.facts).toMatchObject({ checked: 1, invalid: 0, legacy: 0 })
    expect(result.categories.lineage).toMatchObject({ checked: 1, invalid: 0, pending: 0 })
    privateAndPartial(result)
  })
  it('does not label legitimately retired canonical bytes corrupt merely for changing a historical hash', async () => {
    const value = await managed()
    await put(
      'memories/' + value.id + '.md',
      value.content.replace('invalidatedAt: null', 'invalidatedAt: ' + timestamp),
    )
    const result = await inspect()
    expect(result.categories.facts.checked).toBe(1)
    expect(result.categories.facts.invalid).toBe(0)
    privateAndPartial(result)
  })
  it.each([
    'text',
    'operation',
    'batch',
    'source',
    'project',
  ])('rejects fact↔journal mismatch: %s', async (field) => {
    const value = await managed()
    const raw =
      field === 'text'
        ? value.content.replace(secret, 'different fact')
        : field === 'operation'
          ? value.content.replace(
              'operationId: ' + value.j.actions[0].operationId,
              'operationId: ' + factVersion('changed'),
            )
          : field === 'batch'
            ? value.content.replace(
                'batchDigest: ' + value.j.sourceDigest,
                'batchDigest: ' + factVersion('changed'),
              )
            : field === 'source'
              ? value.content.replace('source: ' + value.j.id, 'source: different_session')
              : value.content.replace(
                  'projectId: ' + value.j.projectId,
                  'projectId: explicit:other',
                )
    expect(raw).not.toBe(value.content)
    await put('memories/' + value.id + '.md', raw)
    const result = await inspect()
    expect(result.categories.facts.invalid).toBe(1)
    privateAndPartial(result)
  })
  it.each([
    'seal',
    'source',
    'dependencies',
  ])('rejects a contradictory complete fence: %s', async (field) => {
    const value = await managed()
    if (field === 'seal') value.fence.seal = factVersion('wrong')
    if (field === 'source') value.fence.source.sha256 = factVersion('wrong')
    if (field === 'dependencies') value.fence.dependencies = []
    await put(value.fencePath, JSON.stringify(value.fence))
    const result = await inspect()
    expect(result.categories.lineage.invalid).toBe(1)
    privateAndPartial(result)
  })
  it('does not replay an incomplete fence or incomplete canonical journal', async () => {
    const value = await managed()
    value.j.completedAt = null
    value.j.actions[0].applied = false
    await putJournal(value.j)
    const fence = pendingAutomaticFence(value.j, value.fence.source)
    await put(value.fencePath, JSON.stringify(fence))
    const beforeJournal = await fs.readFile(
      join(wallet, '.extraction-journal/' + factVersion(value.j.id) + '.json'),
      'utf8',
    )
    const result = await inspect()
    expect(result.categories.journals.pending).toBe(1)
    expect(result.categories.lineage.pending).toBe(1)
    expect(result.categories.facts.invalid).toBe(1)
    expect(
      await fs.readFile(
        join(wallet, '.extraction-journal/' + factVersion(value.j.id) + '.json'),
        'utf8',
      ),
    ).toBe(beforeJournal)
    expect(await fs.readFile(join(wallet, value.fencePath), 'utf8')).toBe(JSON.stringify(fence))
    privateAndPartial(result)
  })
  it.each([
    'operation',
    'replacement',
    'source',
    'receipt',
  ])('preserves the runner actual rejection schema: %s', async (field) => {
    const value = await managed()
    if (field === 'operation') value.j.actions[0].operationId = factVersion('wrong')
    if (field === 'replacement') value.j.actions[0].replacement!.content += 'forged'
    if (field === 'source')
      value.j.automaticLineage!.captureSources[0].planHash = factVersion('wrong')
    if (field === 'receipt')
      value.j.derivedFollowUp = {
        version: 1,
        baseRefreshedAt: timestamp,
        projectDocumentAttemptedAt: timestamp,
        projectDocument: {
          projectKey: projectDocumentKey(value.j.projectId),
          status: 'not-applicable',
          diagnosticCode: 'PROJECT_DOC_NO_CHANGE',
        },
      }
    await putJournal(value.j)
    const result = await inspect()
    expect(result.categories.journals.invalid).toBe(1)
    privateAndPartial(result)
  })
  it('allows legitimate completed no-change receipt but does not certify derived freshness', async () => {
    const value = journal()
    await putJournal({
      ...value,
      followUpAt: timestamp,
      derivedFollowUp: {
        version: 1,
        baseRefreshedAt: timestamp,
        projectDocumentAttemptedAt: timestamp,
        projectDocument: {
          projectKey: projectDocumentKey(value.projectId),
          status: 'not-applicable',
          diagnosticCode: 'PROJECT_DOC_NO_CHANGE',
        },
      },
    })
    const result = await inspect()
    expect(result.categories.journals.checked).toBe(1)
    expect(result.categories.journals.invalid).toBe(0)
    privateAndPartial(result)
  })
  it('preserves real lifecycle prepared, complete and missing-state distinctions', async () => {
    const pair = {
      id: 'turn_owner',
      sessionId: 'session_owner',
      tool: 'codex' as const,
      projectId: 'explicit:preflight',
      timestamp,
      turnIndex: 0,
      contextFingerprint: 'default',
      userContent: 'Which database?',
      assistantContent: 'The historical choice was MongoDB.',
    }
    await initializeVerifiedPolicy(wallet, {
      mode: 'same-project',
      acknowledgeLegacyOmission: true,
    })
    const saved = await writeTurnPairWithContent(pair, wallet)
    if (!saved.ok) throw saved.error
    const target = await inspectLifecycleRecord(wallet, { kind: 'turn', id: pair.id })
    if (!target) throw new Error('missing fixture')
    const preview = await previewLifecycleMutation(wallet, {
      kind: 'correct',
      projectId: pair.projectId,
      target: target.ref,
      replacement: 'PostgreSQL is the current choice.',
    })
    let result = await inspect()
    expect(result.categories.lifecycle.pending).toBe(1)
    expect(result.categories.lifecycle.invalid).toBe(0)
    await runtime!.run('test:commit', () =>
      commitLifecycleMutation(wallet, {
        operationId: preview.operationId,
        previewDigest: preview.previewDigest,
        confirmation: 'apply',
      }),
    )
    result = await inspect()
    expect(result.categories.lifecycle.invalid).toBe(0)
    expect(result.categories.lifecycle.pending).toBe(0)
    await fs.unlink(join(wallet, '.lifecycle/state.json'))
    result = await inspect()
    expect(result.categories.lifecycle.invalid).toBe(1)
    privateAndPartial(result)
  })
})
