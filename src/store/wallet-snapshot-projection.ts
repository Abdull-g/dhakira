import {
  parseCapturePlanRecord,
  validateCaptureMarkerBytes,
  validateCaptureOutputBytes,
} from '../capture/canonical-capture-codecs.js'
import { parseExtractionJournal } from '../extraction/journal.js'
import { completedLineage, parseExtractionStateText } from './canonical-processing-codecs.js'
import { bundleHash, bundleObject, bundleText } from './wallet-bundle.js'
import { encodeCanonicalSnapshotV2, verifyCanonicalSnapshotV2 } from './wallet-snapshot.js'
import { controlSchema } from './wallet-snapshot-closure.js'
import {
  type Blob,
  type CanonicalSnapshotV2,
  type CanonicalSourceSetV2,
  type ExactControl,
  SNAPSHOT_LIMITS as L,
  type Payload,
  type ProjectionResult,
  type RecordV2,
  SNAPSHOT_WARNINGS,
  SOURCE_ROLES,
  type SourceRole,
  snapshotFailure,
} from './wallet-snapshot-types.js'
import {
  admitContent,
  type Budget,
  bytes,
  clean,
  descriptor,
  fact,
  id,
  identity,
  integer,
  iso,
  knownScope,
  lineage,
  mode,
  need,
  normalizeSnapshot,
  only,
  path,
  privacy,
  recordMetadata,
  sequence,
  stamp,
  strictJson,
  suppressionLedger,
} from './wallet-snapshot-validation.js'

interface Artifact {
  originalPath: string
  bytes: Uint8Array
  raw: string
}
const CAPS: Record<SourceRole, number> = {
  'capture-plan': L.plan,
  'capture-marker': L.marker,
  turn: L.output,
  archive: L.output,
  fact: L.record,
  'extraction-journal': L.record,
  'lifecycle-operation': L.operation,
  'lifecycle-state': L.lifecycle,
  policy: L.policy,
  'lineage-registry': L.record,
  'lineage-fence': L.record,
  'extraction-state': L.record,
}
function sourceArtifacts(value: unknown, budget: Budget): Record<SourceRole, Artifact[]> {
  const o = bundleObject(value, SOURCE_ROLES)
  const seen = new Set<string>()
  let count = 0
  const result = {} as Record<SourceRole, Artifact[]>
  for (const role of SOURCE_ROLES) {
    result[role] = sequence(o[role]).map((v) => {
      need(++count <= L.artifacts, 'limit_exceeded')
      const row = bundleObject(v, ['originalPath', 'bytes'])
      const originalPath = path(row.originalPath)
      const alias = originalPath.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC')
      need(!seen.has(alias), 'duplicate_identity')
      seen.add(alias)
      const b = bytes(row.bytes, CAPS[role], budget)
      const raw = bundleText(b)
      admitContent(raw, CAPS[role], budget)
      return { originalPath, bytes: b, raw }
    })
  }
  for (const role of ['lifecycle-state', 'policy', 'lineage-registry', 'extraction-state'] as const)
    need(result[role].length <= 1, 'duplicate_identity')
  return result
}
function archiveProjectCatalog(archives: Artifact[]): Map<string, string | null> {
  const projects = new Map<string, string | null>()
  for (const archive of archives) {
    const fm = recordMetadata(archive.raw, 'archive')
    const ident = id(fm.id)
    need(!projects.has(ident), 'duplicate_identity')
    projects.set(
      ident,
      typeof fm.projectId === 'string' && knownScope(fm.projectId) ? fm.projectId : null,
    )
  }
  return projects
}
function journalSchema(value: unknown): void {
  need((value as Record<string, unknown>)?.version === 1, 'unsupported_format')
  const j = only(
    value,
    [
      'version',
      'id',
      'sourceDigest',
      'memberIds',
      'projectId',
      'timestamp',
      'facts',
      'summaryUpdate',
      'actions',
      'completedAt',
    ],
    ['processingPrivacy', 'automaticLineage', 'followUpAt', 'derivedFollowUp'],
  )
  if (j.automaticLineage !== undefined) lineage(j.automaticLineage)
  if (j.processingPrivacy !== undefined) stamp(j.processingPrivacy)
  for (const f of sequence(j.facts, 32)) {
    const v = only(f, ['text', 'category', 'confidence', 'salience'])
    only(v.salience, ['score', 'tier', 'reason'])
  }
  for (const a of sequence(j.actions, 32)) {
    const v = only(a, ['decision', 'operationId', 'applied'], ['replacement'])
    if (v.replacement !== undefined) only(v.replacement, ['id', 'content'])
    const d = only(v.decision, ['action'], ['fact', 'targetId', 'target', 'reason'])
    if (d.action === 'ADD') only(d, ['action', 'fact'])
    else if (d.action === 'NOOP') only(d, ['action', 'reason', 'target'])
    else only(d, ['action', 'fact', 'targetId', 'target'])
    if (d.fact !== undefined) only(d.fact, ['text', 'category', 'confidence'])
    if (d.target !== undefined) only(d.target, ['id', 'projectId', 'version'])
  }
}
/** Validates every original before omission. Never enumerates or opens a source path. */
export function projectCanonicalSnapshotV2(input: CanonicalSourceSetV2): ProjectionResult {
  try {
    const v = bundleObject(input, [
      'snapshot',
      'mode',
      'config',
      'artifacts',
      'omittedArtifacts',
      'suppression',
    ])
    const snap = identity(v.snapshot),
      m = mode(v.mode),
      budget: Budget = { bytes: 0, visits: 0 }
    const priv = privacy(v.config, budget)
    budget.bytes += Buffer.byteLength(JSON.stringify(clean(v.config, L.config)))
    const a = sourceArtifacts(v.artifacts, budget)
    const archiveProjects = archiveProjectCatalog(a.archive)
    const payloadMap = new Map<string, Uint8Array>()
    let outputBytes = 0
    const add = (b: Uint8Array): Blob => {
      const d = descriptor(b)
      if (!payloadMap.has(d.sha256)) {
        outputBytes += d.bytes
        need(outputBytes <= L.totalBytes && payloadMap.size < L.blobs, 'limit_exceeded')
        payloadMap.set(d.sha256, b)
      }
      return d
    }
    const ref = (kind: RecordV2['ref']['kind'], ident: string, revision: string) => ({
      originKey: snap.originKey,
      kind,
      id: ident,
      revision,
    })
    const dto: CanonicalSnapshotV2 = {
      format: 'dhakira-canonical-snapshot',
      formatVersion: 2,
      minimumReaderVersion: 2,
      snapshot: snap,
      mode: m,
      origins: [{ key: snap.originKey, sourceWalletId: snap.sourceWalletId }],
      records: [],
      captures: [],
      batches: [],
      controls: [],
      absent: [],
      privacy: priv,
      progress: {
        schemaVersion: 2,
        originalState: null,
        generations: [],
        replay: 'never',
        omissions: ['rolling-summaries', 'trigger-counters-and-intent'],
      },
      legacyArchives: [],
      suppression:
        v.suppression === null
          ? { state: 'not-recorded', freshness: 'unknown' }
          : { state: 'carried', freshness: 'unknown', ledger: suppressionLedger(v.suppression) },
      blobs: [],
      counts: { records: 0, blobs: 0, bytes: 0 },
      omissions: [{ kind: 'config', id: null }],
      scope: 'supplied-canonical-set',
      warnings: [...SNAPSHOT_WARNINGS],
    }
    for (const row of sequence(v.omittedArtifacts)) {
      const o = only(clean(row), ['role', 'count'])
      need(
        ['config', 'runtime', 'derived', 'advisory'].includes(String(o.role)),
        'unsupported_artifact',
      )
      integer(o.count)
      const kind = o.role === 'config' ? 'config' : o.role === 'runtime' ? 'runtime' : 'derived'
      if (Number(o.count) > 0 && !dto.omissions.some((x) => x.kind === kind && x.id === null))
        dto.omissions.push({ kind, id: null })
    }
    const allOutputs = new Map([...a.turn, ...a.archive].map((r) => [r.originalPath, r]))
    const associated = new Set<string>(),
      usedMarkers = new Set<string>()
    for (const original of a['capture-plan']) {
      const match = /^sources\/capture-plans\/(event_(?:[a-f0-9]{32}|[a-f0-9]{64}))\.json$/.exec(
        original.originalPath,
      )
      need(match, 'unsupported_artifact')
      const saved = parseCapturePlanRecord(Buffer.from(original.bytes), match[1])
      const p = saved.plan
      const marker = a['capture-marker'].find(
        (r) => r.originalPath === 'sources/captures/' + p.eventId + '.json',
      )
      need(marker, 'source_pending')
      validateCaptureMarkerBytes(Buffer.from(marker.bytes), saved)
      usedMarkers.add(marker.originalPath)
      for (const o of p.outputs) {
        const artifact = allOutputs.get(o.path)
        need(artifact, 'missing_ref')
        need(!associated.has(o.path), 'duplicate_identity')
        validateCaptureOutputBytes(Buffer.from(artifact.bytes), o, false)
        recordMetadata(artifact.raw, o.kind)
        associated.add(o.path)
      }
      const originalPlan = descriptor(original.bytes)
      dto.captures.push({
        schemaVersion: 2,
        originKey: snap.originKey,
        eventId: p.eventId,
        originalPlan,
        originalMarker: add(marker.bytes),
        requestDigest: p.requestDigest,
        tool: p.tool,
        projectId: p.projectId,
        timestamp: p.timestamp,
        policyRevision: p.policyRevision,
        sourceSessionId: p.sourceSessionId ?? null,
        sourceTurnId: p.sourceTurnId ?? null,
        sourceEventId: p.sourceEventId ?? null,
        intent: { ...p.intent },
        outputs: p.outputs.map((o) => ({
          kind: o.kind,
          id: o.id,
          path: o.path,
          sha256: o.sha256,
          bytes: o.bytes,
          body:
            o.kind === 'turn' || m.kind === 'private-backup'
              ? { state: 'included', blob: add((allOutputs.get(o.path) as Artifact).bytes) }
              : { state: 'omitted', reason: 'raw-archive' },
        })),
        planBody:
          m.kind === 'private-backup'
            ? { state: 'included', blob: add(original.bytes) }
            : { state: 'omitted', reason: 'embedded-raw-plan' },
        proof:
          m.kind === 'portable' ? 'projected-original-completion' : 'original-completion-bytes',
      })
      if (m.kind === 'portable') {
        dto.omissions.push({ kind: 'plan-body', id: p.eventId })
        for (const o of p.outputs)
          if (o.kind === 'archive') dto.omissions.push({ kind: 'raw', id: o.id })
      }
    }
    need(usedMarkers.size === a['capture-marker'].length, 'missing_ref')
    for (const original of a.turn) {
      const fm = recordMetadata(original.raw, 'turn')
      path(original.originalPath, 'turns')
      const project = String(fm.projectId ?? 'global')
      dto.records.push({
        ref: ref('turn', id(fm.id), bundleHash(original.bytes)),
        originalPath: original.originalPath,
        body: add(original.bytes),
        slot: 'current',
        scope: knownScope(project) ? 'known-project' : 'legacy-unknown',
        provenance: fm.captureLedger === 1 ? 'capture' : 'unknown',
      })
    }
    for (const original of a.archive) {
      const fm = recordMetadata(original.raw, 'archive')
      path(original.originalPath, 'conversations')
      if (associated.has(original.originalPath)) continue
      need(fm.captureLedger === undefined && fm.eventId === undefined, 'missing_ref')
      const ident = id(fm.id)
      dto.legacyArchives.push({
        ref: ref('archive', ident, bundleHash(original.bytes)),
        originalPath: original.originalPath,
        bytes: original.bytes.byteLength,
        body:
          m.kind === 'private-backup'
            ? { state: 'included', blob: add(original.bytes) }
            : { state: 'omitted', reason: 'raw-archive' },
        provenance: 'unknown',
      })
      if (m.kind === 'portable') dto.omissions.push({ kind: 'raw', id: ident })
    }
    const addFact = (original: Artifact, ident: string, slot: RecordV2['slot']): void => {
      const f = fact(ident, original.raw, snap.at)
      dto.records.push({
        ref: ref('fact', ident, f.version),
        originalPath: slot === 'current' ? original.originalPath : null,
        body: add(original.bytes),
        slot,
        scope: knownScope(f.projectId) ? 'known-project' : 'legacy-unknown',
        provenance:
          f.metadata.authority === 'owner-confirmed'
            ? 'owner-selected'
            : f.metadata.automaticLineage
              ? 'batch-input'
              : f.metadata.consolidationPolicy
                ? 'exact-body-ancestry'
                : 'unknown',
      })
    }
    for (const original of a.fact) {
      const match = /^memories\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})\.md$/.exec(original.originalPath)
      need(match, 'unsupported_artifact')
      addFact(original, match[1], 'current')
    }
    for (const original of a['extraction-journal']) {
      const value = clean(strictJson(original.raw), L.record, budget)
      journalSchema(value)
      const name = original.originalPath.match(/^\.extraction-journal\/([a-f0-9]{64}\.json)$/)?.[1]
      need(name, 'unsupported_artifact')
      const j = parseExtractionJournal(original.raw, name)
      need(
        j.completedAt !== null &&
          j.actions.length === j.facts.length &&
          j.actions.every((x) => x.applied),
        'source_pending',
      )
      id(j.id)
      iso(j.timestamp)
      iso(j.completedAt)
      // Every original member is checked before any projected result can omit its scope.
      for (const member of j.memberIds) {
        need(archiveProjects.has(member), 'missing_ref')
        const projectId = archiveProjects.get(member)
        need(projectId === null || projectId === j.projectId, 'scope_mismatch')
      }
      for (const action of j.actions)
        if (action.replacement) {
          const raw = action.replacement.content
          addFact(
            { originalPath: '', raw, bytes: bytes(Buffer.from(raw), L.record) },
            action.replacement.id,
            'journal-original',
          )
        }
      dto.batches.push({
        schemaVersion: 2,
        originKey: snap.originKey,
        id: j.id,
        originalJournal: descriptor(original.bytes),
        sourceDigest: j.sourceDigest,
        projectId: j.projectId,
        timestamp: j.timestamp,
        completedAt: j.completedAt,
        memberIds: [...j.memberIds],
        lineage: j.automaticLineage ?? null,
        processingPrivacy: j.processingPrivacy ?? null,
        factCount: j.facts.length,
        actions: j.actions.map((action, index) => ({
          index,
          operationId: action.operationId,
          kind: action.decision.action,
          target: action.decision.action === 'ADD' ? null : { ...action.decision.target },
          replacement: action.replacement
            ? ref(
                'fact',
                action.replacement.id,
                bundleHash(Buffer.from(action.replacement.content)),
              )
            : null,
          applied: true,
        })),
        completion: j.automaticLineage ? completedLineage(j) : null,
        omissions: ['proposal-and-noop-prose', 'rolling-summary', 'derived-followup'],
        replay: 'never',
      })
      dto.omissions.push({ kind: 'journal-body', id: j.id })
    }
    const controls: [SourceRole, ExactControl['ref']['kind'], string | null][] = [
      ['lifecycle-state', 'lifecycle', 'lifecycle'],
      ['policy', 'policy', 'policy'],
      ['lineage-registry', 'registry', 'registry'],
      ['lifecycle-operation', 'operation', null],
      ['lineage-fence', 'fence', null],
    ]
    for (const [role, kind, fixed] of controls) {
      for (const original of a[role]) {
        const val = strictJson(original.raw)
        controlSchema(kind, val)
        const o = val as Record<string, unknown>
        const ident =
          fixed ??
          (kind === 'operation'
            ? (o.preview as { operationId: string }).operationId
            : (o.source as { id: string }).id)
        dto.controls.push({
          ref: ref(kind, id(ident), bundleHash(original.bytes)),
          originalPath: original.originalPath,
          body: add(original.bytes),
        })
      }
    }
    if (!a['lifecycle-state'].length) dto.absent.push('lifecycle')
    if (!a.policy.length) dto.absent.push('policy')
    if (!a['lineage-registry'].length) dto.absent.push('registry')
    const state = a['extraction-state'][0]
    if (state) {
      need(state.originalPath === '.extraction-state.json', 'unsupported_artifact')
      const v = only(
        clean(strictJson(state.raw), L.record, budget),
        [],
        [
          'processingPrivacy',
          'processingCurrent',
          'processedConversationIds',
          'rollingSummary',
          'rollingSummaries',
          'lastRunAt',
          'capturedSinceLastTrigger',
          'extractionRequested',
        ],
      )
      if (v.processingCurrent !== undefined)
        only(v.processingCurrent, [
          'privacy',
          'processedConversationIds',
          'rollingSummaries',
          'lastRunAt',
        ])
      const p = parseExtractionStateText(state.raw)
      dto.progress.originalState = descriptor(state.bytes)
      dto.progress.generations.push({
        privacy: p.processingPrivacy ?? null,
        processedConversationIds: p.processedConversationIds,
        lastRunAt: p.lastRunAt,
      })
      if (p.processingCurrent)
        dto.progress.generations.push({
          privacy: p.processingCurrent.privacy,
          processedConversationIds: p.processingCurrent.processedConversationIds,
          lastRunAt: p.processingCurrent.lastRunAt,
        })
      dto.omissions.push({ kind: 'progress', id: null })
    } else dto.absent.push('extraction-state')
    dto.blobs = [...payloadMap.values()].map(descriptor)
    dto.counts = { records: dto.records.length, blobs: dto.blobs.length, bytes: outputBytes }
    const snapshot = normalizeSnapshot(dto)
    const payloads: Payload[] = [...payloadMap]
      .map(([sha256, bytes]) => ({ path: 'blobs/' + sha256 + '.bin', bytes }))
      .sort((a, b) => (a.path < b.path ? -1 : 1))
    const checked = verifyCanonicalSnapshotV2(encodeCanonicalSnapshotV2(snapshot), payloads)
    if (checked.status !== 'intact-closed-supplied-set') return checked
    return { status: 'ready', snapshot, payloads }
  } catch (error) {
    return snapshotFailure(error)
  }
}
