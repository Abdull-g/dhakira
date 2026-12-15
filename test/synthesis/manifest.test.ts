import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parse, stringify } from 'yaml'
import { buildTurnFilePath, formatTurnPair, type TurnPair } from '../../src/capture/turns.js'
import { getDefaults } from '../../src/config/defaults.js'
import { regenerateProfile as engineRegenerateProfile } from '../../src/extraction/profile-gen.js'
import { FactRepository, factVersion } from '../../src/store/fact-repository.js'
import {
  commitLifecycleMutation,
  inspectLifecycleRecord,
  previewLifecycleMutation,
} from '../../src/store/lifecycle.js'
import { initializeVerifiedPolicy } from '../../src/store/policy.js'
import { openWalletRuntime, type WalletRuntime } from '../../src/store/wallet-runtime.js'
import {
  loadVerifiedDocument as engineLoadVerifiedDocument,
  writeVerifiedDocument as engineWriteVerifiedDocument,
} from '../../src/synthesis/manifest.js'
import { projectDocPath } from '../../src/synthesis/project-doc.js'
import { regenerateProjectDocs as engineRegenerateProjectDocs } from '../../src/synthesis/regenerate.js'

let runtime: WalletRuntime
const loadVerifiedDocument: typeof engineLoadVerifiedDocument = (...args) =>
  runtime.run('test:manifest', () => engineLoadVerifiedDocument(...args))
const writeVerifiedDocument: typeof engineWriteVerifiedDocument = (...args) =>
  runtime.run('test:manifest', () => engineWriteVerifiedDocument(...args))
const regenerateProfile: typeof engineRegenerateProfile = (...args) =>
  runtime.run('test:manifest', () => engineRegenerateProfile(...args))
const regenerateProjectDocs: typeof engineRegenerateProjectDocs = (...args) =>
  runtime.run('test:manifest', () => engineRegenerateProjectDocs(...args))

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('Missing test fixture value')
  return value
}

let wallet: string
const projectId = 'tag:manifest-project'
const turn: TurnPair = {
  id: 'turn_manifest',
  sessionId: 'session_manifest',
  tool: 'codex',
  projectId,
  userContent: 'Why this storage?',
  assistantContent: 'Use the old database.',
  timestamp: '2026-10-07T01:00:00.000Z',
  turnIndex: 0,
  contextFingerprint: 'default',
}
async function readyClaim() {
  await initializeVerifiedPolicy(wallet, { mode: 'same-project', acknowledgeLegacyOmission: true })
  const path = buildTurnFilePath(wallet, turn)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, formatTurnPair(turn))
  const detail = await inspectLifecycleRecord(wallet, { kind: 'turn', id: turn.id })
  const p = await previewLifecycleMutation(wallet, {
    kind: 'correct',
    projectId,
    target: required(detail).ref,
    replacement: 'PostgreSQL because relational transactions preserve the invariant.',
  })
  return commitLifecycleMutation(wallet, {
    operationId: p.operationId,
    previewDigest: p.previewDigest,
    confirmation: 'apply',
  })
}
function mutateManifest(raw: string, mutate: (value: Record<string, unknown>) => void): string {
  const match = required(raw.match(/^---\n([\s\S]*?)\n---\n\n/))
  const fm = parse(match[1]) as { dhakiraDerived: Record<string, unknown> }
  mutate(fm.dhakiraDerived)
  return `---\n${stringify(fm)}---\n\n${raw.slice(match[0].length)}`
}
beforeEach(async () => {
  wallet = await mkdtemp(join(tmpdir(), 'dhakira-manifest-'))
  await writeFile(join(wallet, 'config.yaml'), 'incognito: false\n')
  runtime = await openWalletRuntime(wallet)
})
afterEach(async () => {
  await runtime.close()
  await rm(wallet, { recursive: true, force: true })
})

describe('source-backed extractive document manifests', () => {
  it('missing policy never rewrites or globally approves legacy summaries', async () => {
    await writeFile(join(wallet, 'profile.md'), 'Old unverified private profile')
    const path = projectDocPath(wallet, projectId)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, 'Old project brief')
    await regenerateProfile(wallet, getDefaults().extraction)
    await regenerateProjectDocs(wallet, getDefaults().extraction, [projectId])
    expect(await readFile(join(wallet, 'profile.md'), 'utf8')).toBe(
      'Old unverified private profile',
    )
    expect(await readFile(path, 'utf8')).toBe('Old project brief')
    expect((await loadVerifiedDocument(wallet, 'profile', 'global')).status).toBe(
      'policy-needs-review',
    )
  })
  it('ready mode still omits unmanifested legacy profile and brief', async () => {
    await readyClaim()
    await writeFile(join(wallet, 'profile.md'), 'Project private facts')
    const path = projectDocPath(wallet, projectId)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, 'Stale old assertion')
    expect((await loadVerifiedDocument(wallet, 'profile', 'global')).status).toBe('unmanifested')
    expect((await loadVerifiedDocument(wallet, 'project-brief', projectId)).status).toBe(
      'unmanifested',
    )
  })
  it('writes deterministic cited owner statements with canonical claim revisions, without a model', async () => {
    const r = await readyClaim()
    const doc = await writeVerifiedDocument(wallet, 'project-brief', projectId)
    expect(doc.status).toBe('verified')
    expect(doc.text).toContain('PostgreSQL because relational transactions')
    expect(doc.text).toContain(r.replacementId)
    expect(doc.sourceRefs[0].revision).toBe(
      required(await new FactRepository(wallet).read(required(r.replacementId))).version,
    )
    const again = await writeVerifiedDocument(wallet, 'project-brief', projectId)
    expect(again.text).toBe(doc.text)
  })
  it('does not silently promote project or legacy global facts into profile', async () => {
    await readyClaim()
    await new FactRepository(wallet).create(
      'mem_global',
      '---\nid: mem_global\nconfidence: HIGH\nsalienceTier: standard\n---\n\nLegacy global is not consent.',
    )
    await regenerateProfile(wallet, getDefaults().extraction)
    const profile = await loadVerifiedDocument(wallet, 'profile', 'global')
    expect(profile).toMatchObject({ status: 'verified', text: null, sourceRefs: [] })
  })
  it('retirement invalidates a generated brief immediately before regeneration', async () => {
    const r = await readyClaim()
    await writeVerifiedDocument(wallet, 'project-brief', projectId)
    const claim = await inspectLifecycleRecord(wallet, {
      kind: 'claim',
      id: required(r.replacementId),
    })
    const p = await previewLifecycleMutation(wallet, {
      kind: 'retire',
      projectId,
      target: required(claim).ref,
    })
    await commitLifecycleMutation(wallet, {
      operationId: p.operationId,
      previewDigest: p.previewDigest,
      confirmation: 'apply',
    })
    expect((await loadVerifiedDocument(wallet, 'project-brief', projectId)).status).toBe('stale')
    expect((await writeVerifiedDocument(wallet, 'project-brief', projectId)).text).toBeNull()
  })
  it('claim edit or deletion invalidates the manifest even without lifecycle epoch update', async () => {
    const r = await readyClaim()
    await writeVerifiedDocument(wallet, 'project-brief', projectId)
    const path = join(wallet, 'memories', `${required(r.replacementId)}.md`)
    await writeFile(
      path,
      (await readFile(path, 'utf8')).replace(
        'relational transactions',
        'totally changed reasoning',
      ),
    )
    expect((await loadVerifiedDocument(wallet, 'project-brief', projectId)).status).toBe('stale')
    await rm(path)
    expect((await loadVerifiedDocument(wallet, 'project-brief', projectId)).text).toBeNull()
  })
  it('source turn edit invalidates the derived view through owner-selected lineage', async () => {
    await readyClaim()
    await writeVerifiedDocument(wallet, 'project-brief', projectId)
    await writeFile(
      buildTurnFilePath(wallet, turn),
      formatTurnPair({ ...turn, assistantContent: 'different source' }),
    )
    expect((await loadVerifiedDocument(wallet, 'project-brief', projectId)).status).toBe('stale')
  })
  it('checksum alone cannot certify invented prose or fabricated source IDs', async () => {
    await readyClaim()
    await writeVerifiedDocument(wallet, 'project-brief', projectId)
    const path = projectDocPath(wallet, projectId)
    const raw = await readFile(path, 'utf8')
    const prefix = mutateManifest(raw, (m) => {
      m.bodyHash = factVersion('unsupported assertion')
    })
    await writeFile(path, prefix.replace(/(---\n\n)[\s\S]*$/, '$1unsupported assertion'))
    expect((await loadVerifiedDocument(wallet, 'project-brief', projectId)).status).toBe('stale')
    await writeFile(
      path,
      mutateManifest(raw, (m) => {
        m.sources = [{ kind: 'claim', id: 'mem_phantom', revision: 'a'.repeat(64) }]
      }),
    )
    expect((await loadVerifiedDocument(wallet, 'project-brief', projectId)).status).toBe('stale')
  })
  it('checks validUntil on read without requiring a background sweep', async () => {
    await readyClaim()
    await writeVerifiedDocument(wallet, 'project-brief', projectId)
    const path = projectDocPath(wallet, projectId)
    await writeFile(
      path,
      mutateManifest(await readFile(path, 'utf8'), (m) => {
        m.validUntil = '2026-10-08T00:00:00.000Z'
      }),
    )
    expect(
      (
        await loadVerifiedDocument(
          wallet,
          'project-brief',
          projectId,
          new Date('2026-10-07T00:00:00Z'),
        )
      ).status,
    ).toBe('verified')
    expect(
      (
        await loadVerifiedDocument(
          wallet,
          'project-brief',
          projectId,
          new Date('2026-10-08T00:00:00Z'),
        )
      ).status,
    ).toBe('stale')
  })
  it('does not allow another project to reuse a valid document', async () => {
    await readyClaim()
    await writeVerifiedDocument(wallet, 'project-brief', projectId)
    const other = projectDocPath(wallet, 'tag:other')
    await writeFile(other, await readFile(projectDocPath(wallet, projectId), 'utf8'))
    expect((await loadVerifiedDocument(wallet, 'project-brief', 'tag:other')).status).toBe('stale')
  })
})
