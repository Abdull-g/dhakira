import { randomBytes, createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { commitCapturePlan, createCapturePlan, prepareCapturePlan } from '../../src/capture/commit.js'
import { formatTurnPair, type TurnPair } from '../../src/capture/turns.js'
import { inspectDashboardTurns } from '../../src/dashboard/capture-readback.js'
let wallet: string
const authorize = async (): Promise<void> => {}
beforeEach(async () => { wallet = await mkdtemp(join(tmpdir(), 'c2-targets-')) })
afterEach(async () => { await rm(wallet, { recursive: true, force: true }) })
function turn(extra: Partial<TurnPair> = {}): TurnPair {
  return { id: 'turn_' + randomBytes(16).toString('hex'), tool: 'codex', projectId: 'explicit:shop',
    sessionId: 'hooksess_display_only', timestamp: '2026-10-13T00:00:00.000Z', turnIndex: 0,
    userContent: 'synthetic source', assistantContent: 'synthetic answer', contextFingerprint: 'default', ...extra }
}
async function publish(extra: Partial<TurnPair> = {}, pending = false, planTool?: string) {
  const pair = turn({ eventId: 'event_' + randomBytes(16).toString('hex'), captureLedger: 1, ...extra })
  const plan = createCapturePlan({ eventId: pair.eventId!, requestDigest: createHash('sha256').update(pair.id).digest('hex'),
    tool: planTool ?? pair.tool, projectId: pair.projectId, sourceSessionId: pair.sourceSessionId,
    timestamp: pair.timestamp, policyRevision: null, intent: { index: true, extract: true },
    outputs: [{ kind: 'turn', id: pair.id, path: 'turns/events/' + pair.id + '.md', content: formatTurnPair(pair) }] })
  expect((await prepareCapturePlan(wallet, plan, { authorize })).ok).toBe(true)
  const result = await commitCapturePlan(wallet, plan, { authorize,
    ...(pending ? { afterOutput: async () => { throw new Error('synthetic pending') } } : {}) })
  expect(result.ok).toBe(!pending)
  return pair
}
it('P3 committed native provenance preserves the full tool namespace, never display session IDs', async () => {
  const a = await publish({ sourceSessionId: 'native:one' })
  const b = await publish({ tool: 'claude-code', sourceSessionId: 'native:one' })
  const c = await publish()
  const rows = (await inspectDashboardTurns(wallet)).turns
  for (const pair of [a, b]) expect(rows.find(t => t.id === pair.id)?.captureTarget).toEqual({
    projectId: pair.projectId, session: { tool: pair.tool, sessionId: 'native:one' }, evidence: 'committed' })
  expect(rows.find(t => t.id === c.id)?.captureTarget).toEqual({
    projectId: c.projectId, session: null, evidence: 'committed' })
})
it('P3 excludes pending, counterfeit identity, fingerprint, global and manual-record selectors', async () => {
  const pairs = [await publish({ sourceSessionId: 'native' }, true),
    await publish({ sourceSessionId: 'native' }, false, 'claude-code'),
    await publish({ projectId: 'fp:abc' }), await publish({ projectId: 'global' }),
    await publish({ tool: 'user-recorded', userRecorded: true })]
  const rows = (await inspectDashboardTurns(wallet)).turns
  for (const pair of pairs) expect(rows.find(t => t.id === pair.id)?.captureTarget).toBeUndefined()
  expect(rows.find(t => t.id === pairs[0].id)?.capture.state).toBe('pending')
})
it('P3 legacy historical Unicode project survives exactly, with no invented native tuple; ambiguity suppresses selection', async () => {
  const pair = turn({ projectId: 'قديم / مشروع', sourceSessionId: 'looks-native' })
  await mkdir(join(wallet, 'turns'))
  await writeFile(join(wallet, 'turns', 'one.md'), formatTurnPair(pair))
  let result = await inspectDashboardTurns(wallet)
  expect(result.turns[0].captureTarget).toEqual({ projectId: pair.projectId, session: null, evidence: 'historical-project-only' })
  const before = await readFile(join(wallet, 'turns', 'one.md'), 'utf8')
  await writeFile(join(wallet, 'turns', 'two.md'), formatTurnPair({ ...pair, tool: 'other', projectId: 'another project' }))
  result = await inspectDashboardTurns(wallet)
  expect(result.turns).toHaveLength(2)
  expect(result.turns.every(t => !t.captureTarget)).toBe(true)
  expect(await readFile(join(wallet, 'turns', 'one.md'), 'utf8')).toBe(before)
})
