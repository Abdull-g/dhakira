// Whole supplied-set joins. History never grants runtime permission.
import {
  canonicalCaptureId,
  parseCapturePlanRecord,
  parseTurnPairFromBody,
  validateCaptureMarkerBytes,
} from '../capture/canonical-capture-codecs.js'
import {
  type AutomaticFence,
  type AutomaticRegistry,
  automaticFencePath,
  automaticLineageSeal,
  automaticSources,
  parseAutomaticFactLineage,
  parseAutomaticFence,
  parseAutomaticRegistryText,
  sameAutomaticFenceIdentity,
} from './canonical-processing-codecs.js'
import {
  type CanonicalFact,
  factVersion,
  type Plan,
  parseLifecycleOperation,
  parseLifecycleSnapshot,
  parseVerifiedPolicyText,
  replacementContent,
  type Snapshot,
  validateOperationState,
} from './canonical-record-codecs.js'
import { bundleHash, bundleText } from './wallet-bundle.js'
import {
  type Blob,
  type CanonicalSnapshotV2,
  type CaptureProjectionV2,
  type CompletedBatchV2,
  type ExactControl,
  SNAPSHOT_LIMITS as L,
  type RecordV2,
} from './wallet-snapshot-types.js'
import {
  admitContent,
  fact,
  id,
  knownScope,
  need,
  only,
  path,
  recordMetadata,
  same,
  sequence,
  strictJson,
} from './wallet-snapshot-validation.js'

export function controlSchema(kind: string, value: unknown): void {
  need((value as Record<string, unknown>)?.schemaVersion === 1, 'unsupported_format')
  if (kind === 'policy') {
    only(value, ['schemaVersion', 'mode', 'legacyGlobal', 'initializedAt'], ['automaticLineage'])
    return
  }
  if (kind === 'lifecycle') {
    const s = only(value, [
      'schemaVersion',
      'generation',
      'suppressedTurns',
      'suppressedClaims',
      'ownerClaims',
      'pending',
    ])
    for (const k of ['suppressedTurns', 'suppressedClaims', 'ownerClaims'])
      for (const [key, item] of Object.entries(s[k] as object)) {
        id(key)
        only(item, k === 'ownerClaims' ? ['projectId'] : ['projectId', 'operationId'])
      }
    return
  }
  if (kind === 'operation') {
    const p = only(
      value,
      [
        'schemaVersion',
        'preview',
        'targetPath',
        'sources',
        'policyRevision',
        'stateRevision',
        'createdAt',
        'status',
      ],
      ['receipt'],
    )
    const v = only(
      p.preview,
      [
        'operationId',
        'kind',
        'target',
        'projectId',
        'sourceTurns',
        'previewDigest',
        'expiresAt',
        'warnings',
      ],
      ['replacement'],
    )
    need(v.kind === 'correct' ? typeof v.replacement === 'string' : v.replacement === undefined)
    only(v.target, ['kind', 'id', 'revision'])
    for (const r of sequence(v.sourceTurns, 8)) only(r, ['kind', 'id', 'revision'])
    for (const r of sequence(p.sources, 8)) only(r, ['kind', 'id', 'revision', 'path'])
    if (p.receipt !== undefined)
      only(
        p.receipt,
        ['operationId', 'state', 'durable', 'index', 'derived', 'suppressedTurnIds'],
        ['replacementId', 'errorCode'],
      )
    return
  }
  if (kind === 'registry') {
    const r = only(value, ['schemaVersion', 'legacyCoverage', 'entries'])
    for (const [key, item] of Object.entries(r.entries as object)) {
      id(key)
      const e = only(item, ['fence', 'fenceHash'])
      controlSchema('fence', e.fence)
    }
    return
  }
  need(kind === 'fence')
  const f = only(
    value,
    ['schemaVersion', 'source', 'projectId', 'batchId', 'batchDigest', 'status'],
    ['seal', 'dependencies', 'noop'],
  )
  only(f.source, ['id', 'path', 'sha256', 'eventId', 'planHash', 'archiveId'])
  if (f.status === 'pending')
    need(f.seal === undefined && f.dependencies === undefined && f.noop === undefined)
  else for (const d of sequence(f.dependencies, 32)) only(d, ['id', 'revision', 'operationId'])
}
export function controlPath(c: ExactControl): string {
  switch (c.ref.kind) {
    case 'lifecycle':
      need(c.ref.id === 'lifecycle')
      return '.lifecycle/state.json'
    case 'policy':
      need(c.ref.id === 'policy')
      return '.lifecycle/policy.json'
    case 'registry':
      need(c.ref.id === 'registry')
      return '.automatic-lineage/registry.json'
    case 'operation':
      need(/^op_[a-f0-9]{32}$/.test(c.ref.id))
      return '.lifecycle/operations/' + c.ref.id + '.json'
    case 'fence':
      return automaticFencePath(c.ref.id)
    default:
      need(false, 'unsupported_artifact')
  }
}
interface Context {
  dto: CanonicalSnapshotV2
  payloads: Map<string, Uint8Array>
  required: Map<string, Blob>
  current: Map<string, RecordV2>
  facts: Map<string, CanonicalFact>
  history: Map<string, CanonicalFact>
  turns: Map<string, NonNullable<ReturnType<typeof parseTurnPairFromBody>>>
  captures: Map<string, CaptureProjectionV2>
  archiveProjects: Map<string, string | null>
  batches: Map<string, CompletedBatchV2>
  operations: Map<string, Plan>
  fences: Map<string, AutomaticFence>
  registry: AutomaticRegistry | null
  state: Snapshot
  paths: Set<string>
  visits: number
  admission: { visits: number; bytes: number }
}
function step(c: Context): void {
  need(++c.visits <= L.visits, 'limit_exceeded')
}
function take(c: Context, d: Blob, max: number): string {
  step(c)
  need(d.bytes <= max, 'limit_exceeded')
  const b = c.payloads.get(d.sha256)
  need(b && b.byteLength === d.bytes && bundleHash(b) === d.sha256, 'payload_mismatch')
  const old = c.required.get(d.sha256)
  need(!old || old.bytes === d.bytes, 'payload_mismatch')
  const raw = bundleText(b)
  if (!old) admitContent(raw, max, c.admission)
  c.required.set(d.sha256, d)
  return raw
}
function destination(c: Context, p: string): void {
  path(p)
  const folded = p.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC')
  need(!c.paths.has(folded), 'duplicate_identity')
  c.paths.add(folded)
}
function origin(c: Context, key: string): void {
  need(
    c.dto.origins.some((o) => o.key === key),
    'missing_ref',
  )
}
function current(c: Context, kind: 'turn' | 'fact', ident: string): RecordV2 {
  step(c)
  const r = c.current.get(kind + ':' + ident)
  need(r, 'missing_ref')
  return r
}
function project(c: Context, kind: 'turn' | 'fact', ident: string): string {
  current(c, kind, ident)
  return kind === 'fact'
    ? (c.facts.get(ident) as CanonicalFact).projectId
    : ((c.turns.get(ident) as NonNullable<ReturnType<typeof parseTurnPairFromBody>>).projectId ??
        'global')
}
function compareImmutable(old: CanonicalFact, now: CanonicalFact): void {
  const mutable = new Set([
    'invalidatedAt',
    'forgottenAt',
    'supersededBy',
    'retiredByOperation',
    'retiredFromVersion',
    'ownerRetiredBy',
    'ownerRetiredFromRevision',
  ])
  const immutable = (o: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(o)
        .filter(([k]) => !mutable.has(k))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    )
  need(
    old.text === now.text &&
      old.content.slice(old.content.indexOf('\n---', 4) + 4) ===
        now.content.slice(now.content.indexOf('\n---', 4) + 4) &&
      same(immutable(old.metadata), immutable(now.metadata)),
    'stale_ref',
  )
  if (old.content !== now.content) {
    const changed = [...mutable].some((k) => !same(old.metadata[k], now.metadata[k]))
    need(
      changed && (stamped(now.metadata.invalidatedAt) || stamped(now.metadata.forgottenAt)),
      'stale_ref',
    )
  }
  for (const k of mutable)
    if (old.metadata[k] !== undefined && old.metadata[k] !== null)
      need(same(old.metadata[k], now.metadata[k]), 'stale_ref')
}
function stamped(value: unknown): boolean {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}
function revisionBridge(f: CanonicalFact, revision: string): boolean {
  return (
    f.version === revision ||
    (stamped(f.metadata.invalidatedAt) && f.metadata.retiredFromVersion === revision) ||
    (stamped(f.metadata.forgottenAt) && f.metadata.ownerRetiredFromRevision === revision)
  )
}
function historyKey(ref: RecordV2['ref']): string {
  return JSON.stringify([ref.originKey, ref.kind, ref.id, ref.revision])
}
function records(c: Context): void {
  const seen = new Set<string>()
  for (const r of c.dto.records) {
    origin(c, r.ref.originKey)
    need(r.ref.kind === 'turn' || r.ref.kind === 'fact')
    need(r.body.sha256 === r.ref.revision, 'payload_mismatch')
    const key =
      r.slot === 'journal-original'
        ? r.slot + ':' + historyKey(r.ref)
        : r.slot + ':' + r.ref.kind + ':' + r.ref.id
    need(!seen.has(key), 'duplicate_identity')
    seen.add(key)
    const raw = take(c, r.body, r.ref.kind === 'fact' ? L.record : L.output)
    if (r.slot === 'current') {
      need(r.originalPath)
      destination(c, r.originalPath)
      need(!c.current.has(r.ref.kind + ':' + r.ref.id), 'duplicate_identity')
      c.current.set(r.ref.kind + ':' + r.ref.id, r)
    } else need(r.ref.kind === 'fact' && r.originalPath === null)
    if (r.ref.kind === 'fact') {
      need(r.slot === 'journal-original' || r.originalPath === 'memories/' + r.ref.id + '.md')
      const f = fact(r.ref.id, raw, c.dto.snapshot.at)
      if (r.slot === 'current') c.facts.set(r.ref.id, f)
      else c.history.set(historyKey(r.ref), f)
      need(
        r.scope === (knownScope(f.projectId) ? 'known-project' : 'legacy-unknown'),
        'scope_mismatch',
      )
      const expected =
        f.metadata.authority === 'owner-confirmed'
          ? 'owner-selected'
          : f.metadata.automaticLineage
            ? 'batch-input'
            : f.metadata.consolidationPolicy
              ? 'exact-body-ancestry'
              : 'unknown'
      need(r.provenance === expected, 'payload_mismatch')
    } else {
      need(r.slot === 'current')
      path(r.originalPath, 'turns')
      need(r.originalPath?.endsWith('.md'), 'unsupported_artifact')
      recordMetadata(raw, 'turn')
      const t = parseTurnPairFromBody(raw)
      need(t && t.id === r.ref.id)
      c.turns.set(t.id, t)
      need(
        r.scope === (knownScope(t.projectId ?? 'global') ? 'known-project' : 'legacy-unknown'),
        'scope_mismatch',
      )
      need(r.provenance === (t.captureLedger === 1 ? 'capture' : 'unknown'), 'payload_mismatch')
    }
  }
}
function checkOutput(c: Context, p: CaptureProjectionV2): void {
  let total = 0
  const ids = new Set<string>()
  for (const o of p.outputs) {
    step(c)
    canonicalCaptureId(o.id, o.kind === 'turn' ? 'turn' : 'conv')
    need(!ids.has(o.id), 'duplicate_identity')
    ids.add(o.id)
    need(o.path === (o.kind === 'turn' ? 'turns' : 'conversations') + '/events/' + o.id + '.md')
    total += o.bytes
    need(total <= L.output, 'limit_exceeded')
    if (o.kind === 'turn') {
      const r = current(c, 'turn', o.id)
      need(
        r.ref.originKey === p.originKey &&
          r.ref.revision === o.sha256 &&
          r.body.bytes === o.bytes &&
          r.originalPath === o.path,
        'stale_ref',
      )
      need(o.body.state === 'included' && same(o.body.blob, r.body))
      const t = c.turns.get(o.id)
      need(t?.captureLedger === 1 && t.eventId === p.eventId, 'missing_ref')
    } else destination(c, o.path)
    const include = o.kind === 'turn' || c.dto.mode.kind === 'private-backup'
    need(include === (o.body.state === 'included'), 'payload_mismatch')
    if (o.body.state === 'omitted') need(o.body.reason === 'raw-archive')
    else {
      need(o.body.blob.sha256 === o.sha256 && o.body.blob.bytes === o.bytes, 'payload_mismatch')
      const raw = take(c, o.body.blob, L.output)
      const fm = recordMetadata(raw, o.kind)
      need(
        fm.id === o.id &&
          fm.eventId === p.eventId &&
          fm.captureLedger === 1 &&
          fm.tool === p.tool &&
          (fm.projectId ?? 'global') === p.projectId &&
          fm.timestamp === p.timestamp,
        'scope_mismatch',
      )
      for (const key of ['sourceSessionId', 'sourceTurnId', 'sourceEventId'] as const)
        need((fm[key] ?? null) === p[key], 'stale_ref')
    }
  }
}
function captures(c: Context): void {
  const associated = new Set<string>()
  for (const p of c.dto.captures) {
    origin(c, p.originKey)
    canonicalCaptureId(p.eventId, 'event')
    need(!c.captures.has(p.eventId), 'duplicate_identity')
    c.captures.set(p.eventId, p)
    need(p.originalPlan.bytes <= L.plan && p.originalMarker.bytes <= L.marker, 'limit_exceeded')
    checkOutput(c, p)
    for (const o of p.outputs) {
      need(!associated.has(o.kind + ':' + o.id), 'duplicate_identity')
      associated.add(o.kind + ':' + o.id)
      if (o.kind === 'archive')
        c.archiveProjects.set(o.id, knownScope(p.projectId) ? p.projectId : null)
    }
    const raw = take(c, p.originalMarker, L.marker)
    const expected = {
      schemaVersion: 1,
      eventId: p.eventId,
      planHash: p.originalPlan.sha256,
      outputs: p.outputs.map(({ kind, id, path, sha256, bytes }) => ({
        kind,
        id,
        path,
        sha256,
        bytes,
      })),
    }
    need(raw === JSON.stringify(expected) + '\n', 'payload_mismatch')
    if (c.dto.mode.kind === 'portable') {
      need(
        p.planBody.state === 'omitted' &&
          p.planBody.reason === 'embedded-raw-plan' &&
          p.proof === 'projected-original-completion',
      )
    } else {
      need(
        p.planBody.state === 'included' &&
          same(p.planBody.blob, p.originalPlan) &&
          p.proof === 'original-completion-bytes',
      )
      const planRaw = take(c, p.originalPlan, L.plan)
      const saved = parseCapturePlanRecord(Buffer.from(planRaw), p.eventId)
      validateCaptureMarkerBytes(Buffer.from(raw), saved)
      const a = saved.plan
      for (const key of [
        'requestDigest',
        'tool',
        'projectId',
        'timestamp',
        'policyRevision',
        'intent',
      ] as const)
        need(same(a[key], p[key]), 'payload_mismatch')
      for (const key of ['sourceSessionId', 'sourceTurnId', 'sourceEventId'] as const)
        need((a[key] ?? null) === p[key])
      for (let i = 0; i < a.outputs.length; i++)
        need(a.outputs[i].sha256 === p.outputs[i]?.sha256, 'payload_mismatch')
    }
  }
  for (const t of c.turns.values())
    if (t.captureLedger === 1 || t.eventId) need(associated.has('turn:' + t.id), 'missing_ref')
  for (const a of c.dto.legacyArchives) {
    origin(c, a.ref.originKey)
    need(a.ref.kind === 'archive' && !associated.has('archive:' + a.ref.id), 'duplicate_identity')
    associated.add('archive:' + a.ref.id)
    // Omitted legacy scope remains unavailable; an included body can establish known scope.
    c.archiveProjects.set(a.ref.id, null)
    destination(c, a.originalPath)
    need(a.originalPath.endsWith('.md'), 'unsupported_artifact')
    need((c.dto.mode.kind === 'private-backup') === (a.body.state === 'included'))
    if (a.body.state === 'included') {
      need(a.body.blob.sha256 === a.ref.revision && a.body.blob.bytes === a.bytes)
      const fm = recordMetadata(take(c, a.body.blob, L.output), 'archive')
      need(fm.id === a.ref.id && fm.captureLedger === undefined && fm.eventId === undefined)
      c.archiveProjects.set(
        a.ref.id,
        typeof fm.projectId === 'string' && knownScope(fm.projectId) ? fm.projectId : null,
      )
    } else need(a.body.reason === 'raw-archive')
  }
}
function parseControls(c: Context): void {
  const seen = new Set<string>()
  for (const item of c.dto.controls) {
    origin(c, item.ref.originKey)
    need(!seen.has(item.ref.kind + ':' + item.ref.id), 'duplicate_identity')
    seen.add(item.ref.kind + ':' + item.ref.id)
    need(item.originalPath === controlPath(item))
    destination(c, item.originalPath)
    need(item.ref.revision === item.body.sha256)
    const max =
      item.ref.kind === 'policy'
        ? L.policy
        : item.ref.kind === 'lifecycle'
          ? L.lifecycle
          : item.ref.kind === 'operation'
            ? L.operation
            : L.record
    const raw = take(c, item.body, max)
    controlSchema(item.ref.kind, strictJson(raw))
    switch (item.ref.kind) {
      case 'lifecycle':
        c.state = parseLifecycleSnapshot(raw)
        need(c.state.state.pending.length === 0, 'source_pending')
        break
      case 'operation': {
        const p = parseLifecycleOperation(raw, item.ref.id)
        need(p.status === 'complete', 'source_pending')
        c.operations.set(item.ref.id, p)
        break
      }
      case 'registry':
        c.registry = parseAutomaticRegistryText(raw)
        break
      case 'fence': {
        const f = parseAutomaticFence(raw)
        need(f.status === 'complete', 'source_pending')
        need(f.source.id === item.ref.id)
        c.fences.set(item.ref.id, f)
        break
      }
      case 'policy':
        parseVerifiedPolicyText(raw)
        break
    }
  }
  for (const [family, kind] of [
    ['lifecycle', 'lifecycle'],
    ['policy', 'policy'],
    ['registry', 'registry'],
  ] as const)
    need(
      c.dto.absent.includes(family) === !c.dto.controls.some((v) => v.ref.kind === kind),
      'missing_ref',
    )
  need(
    c.dto.absent.includes('extraction-state') === (c.dto.progress.originalState === null),
    'missing_ref',
  )
  if (c.dto.progress.originalState === null) need(c.dto.progress.generations.length === 0)
  else need(c.dto.progress.generations.length >= 1)
}
function sourceJoins(c: Context, b: CompletedBatchV2): void {
  need(new Set(b.memberIds).size === b.memberIds.length, 'duplicate_identity')
  for (const member of b.memberIds) {
    step(c)
    need(c.archiveProjects.has(member), 'missing_ref')
    const projectId = c.archiveProjects.get(member)
    need(projectId === null || projectId === b.projectId, 'scope_mismatch')
  }
  if (b.lineage) {
    for (const s of b.lineage.captureSources) {
      const p = c.captures.get(s.eventId)
      need(
        p &&
          p.originalPlan.sha256 === s.planHash &&
          p.projectId === b.projectId &&
          p.originKey === b.originKey,
        'stale_ref',
      )
      need(
        p.outputs.some((o) => o.kind === 'archive' && o.id === s.archiveId) &&
          b.memberIds.includes(s.archiveId),
        'missing_ref',
      )
      need(
        same(
          s.turns,
          p.outputs
            .filter((o) => o.kind === 'turn')
            .map((o) => ({ id: o.id, path: o.path, sha256: o.sha256 })),
        ),
        'stale_ref',
      )
    }
    if (b.lineage.provenanceStatus === 'committed')
      need(
        same(
          b.memberIds,
          b.lineage.captureSources.map((s) => s.archiveId),
        ),
        'missing_ref',
      )
  }
  if (b.processingPrivacy) {
    need(
      b.processingPrivacy.sources.length === (b.lineage?.captureSources.length ?? 0),
      'missing_ref',
    )
    for (const s of b.processingPrivacy.sources) {
      const p = c.captures.get(s.eventId)
      need(
        p &&
          p.projectId === s.projectId &&
          p.projectId === b.projectId &&
          p.tool === s.tool &&
          p.sourceSessionId === s.nativeSessionId &&
          p.originalPlan.sha256 === s.planHash &&
          p.outputs.some((o) => o.kind === 'archive' && o.id === s.archiveId),
        'scope_mismatch',
      )
    }
  }
}
function batches(c: Context): void {
  const used = new Set<string>()
  for (const b of c.dto.batches) {
    origin(c, b.originKey)
    need(!c.batches.has(b.id), 'duplicate_identity')
    c.batches.set(b.id, b)
    need(b.originalJournal.bytes <= L.record && b.factCount === b.actions.length)
    sourceJoins(c, b)
    const dependencies: NonNullable<CompletedBatchV2['completion']>['dependencies'] = []
    let noop = false
    for (let i = 0; i < b.actions.length; i++) {
      step(c)
      const a = b.actions[i]
      need(
        a.index === i && a.operationId === factVersion(b.id + ':' + b.sourceDigest + ':' + i),
        'stale_ref',
      )
      if (a.kind === 'ADD') need(a.target === null)
      else {
        need(a.target)
        current(c, 'fact', a.target.id)
        const targetFact = c.facts.get(a.target.id) as CanonicalFact
        need(revisionBridge(targetFact, a.target.version), 'stale_ref')
        if (a.kind !== 'NOOP')
          need(
            targetFact.metadata.retiredByOperation === a.operationId &&
              targetFact.metadata.retiredFromVersion === a.target.version &&
              targetFact.metadata.supersededBy === a.replacement?.id,
            'stale_ref',
          )
        need(
          project(c, 'fact', a.target.id) === b.projectId && a.target.projectId === b.projectId,
          'scope_mismatch',
        )
      }
      if (a.kind === 'NOOP') {
        need(a.replacement === null)
        noop = true
        continue
      }
      need(
        a.replacement &&
          a.replacement.kind === 'fact' &&
          a.replacement.id === 'mem_' + a.operationId.slice(0, 32) &&
          a.replacement.originKey === b.originKey,
        'stale_ref',
      )
      const key = historyKey(a.replacement)
      need(!used.has(key), 'duplicate_identity')
      used.add(key)
      const f = c.history.get(key)
      need(f, 'missing_ref')
      need(
        f.projectId === b.projectId &&
          f.metadata.operationId === a.operationId &&
          f.metadata.source === b.id &&
          f.metadata.authority !== 'owner-confirmed' &&
          f.metadata.invalidatedAt === null &&
          f.metadata.forgottenAt === undefined,
        'stale_ref',
      )
      need(
        same(
          f.metadata.automaticLineage === undefined
            ? null
            : parseAutomaticFactLineage(f.metadata.automaticLineage),
          b.lineage ? { ...b.lineage, batchId: b.id, batchDigest: b.sourceDigest } : null,
        ),
        'stale_ref',
      )
      need(
        a.kind === 'ADD'
          ? f.metadata.supersedes === undefined
          : f.metadata.supersedes === a.target?.id,
        'stale_ref',
      )
      need(current(c, 'fact', f.id).ref.originKey === b.originKey, 'scope_mismatch')
      const now = c.facts.get(f.id)
      need(now, 'missing_ref')
      compareImmutable(f, now)
      dependencies.push({ id: f.id, revision: f.version, operationId: a.operationId })
    }
    need((b.lineage === null) === (b.completion === null))
    if (b.lineage && b.completion) {
      need(same(b.completion.dependencies, dependencies) && b.completion.noop === noop, 'stale_ref')
      need(
        b.completion.seal ===
          automaticLineageSeal({
            batchId: b.id,
            batchDigest: b.sourceDigest,
            projectId: b.projectId,
            lineage: b.lineage,
            factCount: b.factCount,
            dependencies,
            noop,
          }),
        'stale_ref',
      )
    }
  }
  need(used.size === c.history.size, 'missing_ref')
  for (const f of c.facts.values())
    if (f.metadata.automaticLineage) {
      const l = parseAutomaticFactLineage(f.metadata.automaticLineage),
        b = c.batches.get(l.batchId)
      need(
        b && b.sourceDigest === l.batchDigest && b.actions.some((a) => a.replacement?.id === f.id),
        'missing_ref',
      )
    }
}
function registry(c: Context): void {
  const expected = new Map<string, { batch: CompletedBatchV2; source: AutomaticFence['source'] }>()
  for (const b of c.dto.batches)
    if (b.lineage)
      for (const s of automaticSources(b.lineage)) {
        need(!expected.has(s.id), 'duplicate_identity')
        expected.set(s.id, { batch: b, source: s })
      }
  const policy = c.dto.controls.find((v) => v.ref.kind === 'policy')
  const policyRequires = policy
    ? (strictJson(take(c, policy.body, L.policy)) as Record<string, unknown>).automaticLineage ===
      'registry-v1'
    : false
  need(c.registry || (!expected.size && !c.fences.size && !policyRequires), 'missing_ref')
  for (const [ident, e] of Object.entries(c.registry?.entries ?? {})) {
    const f = c.fences.get(ident)
    need(e.fenceHash, 'source_pending')
    need(f, 'missing_ref')
    const bytes = c.dto.controls.find((v) => v.ref.kind === 'fence' && v.ref.id === ident)
    need(bytes?.ref.revision === e.fenceHash && sameAutomaticFenceIdentity(e.fence, f), 'stale_ref')
    const match = expected.get(ident)
    need(
      match &&
        same(match.source, f.source) &&
        match.batch.projectId === f.projectId &&
        match.batch.id === f.batchId &&
        match.batch.sourceDigest === f.batchDigest,
      'missing_ref',
    )
    need(
      same(match.batch.completion, { seal: f.seal, dependencies: f.dependencies, noop: f.noop }),
      'stale_ref',
    )
  }
  need(
    Object.keys(c.registry?.entries ?? {}).length === expected.size &&
      c.fences.size === expected.size,
    'missing_ref',
  )
}
function lifecycle(c: Context): void {
  const s = c.state
  for (const p of c.operations.values()) {
    validateOperationState(p, s)
    for (const r of p.sources) {
      const record = current(c, 'turn', r.id)
      need(record.ref.revision === r.revision && record.originalPath === r.path, 'stale_ref')
      need(project(c, 'turn', r.id) === p.preview.projectId, 'scope_mismatch')
    }
    const target = p.preview.target
    const record = current(c, target.kind === 'claim' ? 'fact' : 'turn', target.id)
    need(
      record.originalPath === p.targetPath &&
        project(c, target.kind === 'claim' ? 'fact' : 'turn', target.id) === p.preview.projectId,
      'scope_mismatch',
    )
    if (target.kind === 'turn') need(record.ref.revision === target.revision, 'stale_ref')
    else {
      const f = c.facts.get(target.id) as CanonicalFact
      need(revisionBridge(f, target.revision), 'stale_ref')
      if (p.preview.kind === 'correct')
        need(
          f.metadata.retiredByOperation === p.preview.operationId &&
            f.metadata.retiredFromVersion === target.revision &&
            f.metadata.supersededBy === 'mem_owner_' + p.preview.operationId.slice(3),
          'stale_ref',
        )
      else
        need(
          f.metadata.ownerRetiredBy === p.preview.operationId &&
            f.metadata.ownerRetiredFromRevision === target.revision &&
            f.metadata.forgottenAt === p.createdAt,
          'stale_ref',
        )
    }
    if (p.preview.kind === 'correct') {
      const ident = 'mem_owner_' + p.preview.operationId.slice(3)
      const f = c.facts.get(ident)
      need(f, 'missing_ref')
      compareImmutable(fact(ident, replacementContent(p, ident), c.dto.snapshot.at), f)
    }
  }
  for (const [kind, controls] of [
    ['turn', s.state.suppressedTurns],
    ['fact', s.state.suppressedClaims],
  ] as const)
    for (const [ident, control] of Object.entries(controls)) {
      const p = c.operations.get(control.operationId)
      need(
        p &&
          p.preview.projectId === control.projectId &&
          project(c, kind, ident) === control.projectId,
        'missing_ref',
      )
      need(
        kind === 'turn'
          ? p.sources.some((r) => r.id === ident)
          : p.preview.target.kind === 'claim' && p.preview.target.id === ident,
        'missing_ref',
      )
    }
  for (const p of c.operations.values()) {
    for (const r of p.sources)
      need(s.state.suppressedTurns[r.id]?.projectId === p.preview.projectId, 'missing_ref')
    if (p.preview.target.kind === 'claim')
      need(
        s.state.suppressedClaims[p.preview.target.id]?.projectId === p.preview.projectId,
        'missing_ref',
      )
  }
  for (const [ident, o] of Object.entries(s.state.ownerClaims)) {
    const f = c.facts.get(ident)
    need(
      f &&
        f.active &&
        f.projectId === o.projectId &&
        f.metadata.authority === 'owner-confirmed' &&
        f.metadata.ownerConfirmed === true,
      'stale_ref',
    )
  }
  for (const f of c.facts.values())
    if (
      f.metadata.authority === 'owner-confirmed' ||
      f.metadata.ownerConfirmed !== undefined ||
      f.metadata.selectedSourceTurns !== undefined ||
      f.metadata.lineage !== undefined
    ) {
      const p = c.operations.get(String(f.metadata.operationId))
      need(
        f.metadata.authority === 'owner-confirmed' &&
          f.metadata.ownerConfirmed === true &&
          p?.preview.kind === 'correct' &&
          f.id === 'mem_owner_' + p.preview.operationId.slice(3) &&
          same(f.metadata.selectedSourceTurns, p.sources),
        'missing_ref',
      )
      need(f.active === Object.hasOwn(s.state.ownerClaims, f.id), 'stale_ref')
    }
}
function retirement(c: Context): void {
  for (const f of c.facts.values()) {
    const m = f.metadata
    const supersession = ['supersededBy', 'retiredByOperation', 'retiredFromVersion']
    if (supersession.some((k) => m[k] !== undefined)) {
      need(
        supersession.every((k) => typeof m[k] === 'string') && stamped(m.invalidatedAt),
        'stale_ref',
      )
      const replacement = c.facts.get(String(m.supersededBy))
      need(
        replacement &&
          replacement.projectId === f.projectId &&
          replacement.metadata.operationId === m.retiredByOperation,
        'missing_ref',
      )
      const op = c.operations.get(String(m.retiredByOperation))
      const batch = [...c.batches.values()].find((b) =>
        b.actions.some(
          (a) =>
            a.operationId === m.retiredByOperation &&
            a.target?.id === f.id &&
            a.target.version === m.retiredFromVersion,
        ),
      )
      const edges = replacement.metadata.consolidationSources as
        | { id: string; version: string }[]
        | undefined
      need(
        (op?.preview.kind === 'correct' &&
          op.preview.target.id === f.id &&
          op.preview.target.revision === m.retiredFromVersion) ||
          batch ||
          (replacement.metadata.consolidationPolicy === 'exact-body-v1' &&
            edges?.some((e) => e.id === f.id && e.version === m.retiredFromVersion)),
        'stale_ref',
      )
    }
    if (m.ownerRetiredBy !== undefined || m.ownerRetiredFromRevision !== undefined) {
      const p = c.operations.get(String(m.ownerRetiredBy))
      need(
        p?.preview.kind === 'retire' &&
          p.preview.target.kind === 'claim' &&
          p.preview.target.id === f.id &&
          p.preview.target.revision === m.ownerRetiredFromRevision &&
          m.forgottenAt === p.createdAt,
        'stale_ref',
      )
    }
  }
}
function ancestry(c: Context): void {
  const walk = (child: CanonicalFact, visiting: Set<string>, depth: number): void => {
    step(c)
    need(depth <= L.depth && !visiting.has(child.id), 'limit_exceeded')
    if (child.metadata.consolidationPolicy === undefined) return
    need(
      child.metadata.automaticLineage === undefined && child.metadata.authority === undefined,
      'scope_mismatch',
    )
    visiting.add(child.id)
    const edges = child.metadata.consolidationSources as {
      id: string
      projectId: string
      version: string
    }[]
    need(
      Array.isArray(edges) &&
        edges.length >= 2 &&
        edges.length <= 32 &&
        new Set(edges.map((e) => e.id)).size === edges.length,
    )
    for (const edge of edges) {
      const parent = c.facts.get(edge.id)
      need(parent, 'missing_ref')
      need(
        parent.projectId === child.projectId &&
          edge.projectId === child.projectId &&
          parent.text === child.text &&
          parent.metadata.authority === undefined,
        'scope_mismatch',
      )
      need(
        parent.version === edge.version ||
          (parent.metadata.retiredFromVersion === edge.version &&
            parent.metadata.retiredByOperation === child.metadata.operationId &&
            parent.metadata.supersededBy === child.id &&
            stamped(parent.metadata.invalidatedAt)),
        'stale_ref',
      )
      walk(parent, visiting, depth + 1)
    }
    visiting.delete(child.id)
  }
  for (const f of c.facts.values()) walk(f, new Set(), 0)
}
function omissionClosure(dto: CanonicalSnapshotV2): void {
  const expected = new Set<string>(['config:'])
  for (const b of dto.batches) expected.add('journal-body:' + b.id)
  if (dto.progress.originalState) expected.add('progress:')
  if (dto.mode.kind === 'portable') {
    for (const c of dto.captures) {
      expected.add('plan-body:' + c.eventId)
      for (const o of c.outputs) if (o.kind === 'archive') expected.add('raw:' + o.id)
    }
    for (const a of dto.legacyArchives) expected.add('raw:' + a.ref.id)
  }
  for (const o of dto.omissions) {
    const key = o.kind + ':' + (o.id ?? '')
    if (o.kind === 'runtime' || o.kind === 'derived') need(o.id === null)
    else need(expected.delete(key), 'payload_mismatch')
  }
  need(expected.size === 0, 'missing_ref')
  const sourceCount =
    dto.records.filter((r) => r.slot === 'current').length +
    dto.captures.length * 2 +
    dto.captures.flatMap((c) => c.outputs).filter((o) => o.kind === 'archive').length +
    dto.batches.length +
    dto.controls.length +
    dto.legacyArchives.length +
    (dto.progress.originalState ? 1 : 0)
  need(sourceCount <= L.artifacts, 'limit_exceeded')
}
export function validateClosure(
  dto: CanonicalSnapshotV2,
  payloads: Map<string, Uint8Array>,
): { legacyUnknown: number } {
  const c: Context = {
    dto,
    payloads,
    required: new Map(),
    current: new Map(),
    facts: new Map(),
    history: new Map(),
    turns: new Map(),
    captures: new Map(),
    archiveProjects: new Map(),
    batches: new Map(),
    operations: new Map(),
    fences: new Map(),
    registry: null,
    state: parseLifecycleSnapshot(null),
    paths: new Set(),
    visits: 0,
    admission: { visits: 0, bytes: 0 },
  }
  need(
    dto.origins.length > 0 && new Set(dto.origins.map((o) => o.key)).size === dto.origins.length,
    'duplicate_identity',
  )
  for (const o of dto.origins)
    need(o.sourceWalletId ? o.key === 'wallet:' + o.sourceWalletId : o.key.startsWith('snapshot:'))
  need(
    dto.origins.some(
      (o) => o.key === dto.snapshot.originKey && o.sourceWalletId === dto.snapshot.sourceWalletId,
    ),
    'missing_ref',
  )
  omissionClosure(dto)
  records(c)
  captures(c)
  parseControls(c)
  batches(c)
  registry(c)
  retirement(c)
  lifecycle(c)
  ancestry(c)
  if (dto.suppression.state === 'carried') origin(c, dto.suppression.ledger.originKey)
  need(
    c.required.size === dto.blobs.length && payloads.size === dto.blobs.length,
    'payload_mismatch',
  )
  let total = 0
  for (const d of dto.blobs) {
    need(same(c.required.get(d.sha256), d), 'payload_mismatch')
    total += d.bytes
  }
  need(
    dto.counts.records === dto.records.length &&
      dto.counts.blobs === dto.blobs.length &&
      dto.counts.bytes === total &&
      total <= L.totalBytes,
    'payload_mismatch',
  )
  return {
    legacyUnknown: dto.records.filter(
      (r) => r.scope === 'legacy-unknown' || r.provenance === 'unknown',
    ).length,
  }
}
