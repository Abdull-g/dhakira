// Cooperative internal core, NOT adapter activation, authentication or a JS sandbox.
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { type FileHandle, lstat, open, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { isAlias, isMap, isScalar, parseDocument, visit } from 'yaml'
import {
  OWNER_PRIVACY_COVERAGE,
  type OwnerPrivacyEffectPermit,
  type OwnerPrivacyTicket,
  type OwnerPrivacyV1,
  type PrivacyAdmissionRequest,
  type PrivacyCode,
  type PrivacyCommitRequest,
  type PrivacyObserveOptions,
  type PrivacyOperation,
  type PrivacyPreview,
  type PrivacyPreviewRequest,
  type PrivacyReceipt,
  type PrivacySnapshot,
} from './owner-privacy-types.js'
import {
  data,
  digest,
  exclusionDecision,
  exclusions,
  fail,
  freeze,
  hash,
  object,
  operationId,
  privacyRevision,
  revision,
  validateAdmission,
  validateOwnerPrivacy,
  validatePrivacyChange,
} from './owner-privacy-validation.js'
import { currentWalletRuntime, type WalletRuntime } from './wallet-runtime.js'

export type * from './owner-privacy-types.js'
export { OwnerPrivacyError, resolveOwnerPrivacyProject } from './owner-privacy-validation.js'

const CONFIG_LIMIT = 256 * 1024
const PREVIEW_TTL = 5 * 60 * 1000
interface HeldHandle {
  task: Promise<FileHandle>
  handle?: FileHandle
  closing?: Promise<void>
  failed: boolean
}
interface Config {
  text: string
  identity: Stats | null
  paused: boolean
  extension: OwnerPrivacyV1 | null
  revision: string
  ranges: { incognito?: [number, number]; ownerPrivacy?: [number, number] }
  insertion: { at: number; flow: boolean; nonempty: boolean }
  unrelatedDigest: string
}
interface Operation {
  request: PrivacyCommitRequest
  receipt: PrivacyReceipt
  task: Promise<PrivacyReceipt>
}
interface State {
  owner: WalletRuntime
  epoch: number
  barrier: 'open' | 'pending' | 'blocked'
  handles: Set<HeldHandle>
  constructionFailed: boolean
  ownerFailed: boolean
  configFailed: boolean
  configReaders: Set<Promise<void>>
  configPublication: boolean
  root?: Stats
  previews: Map<string, PrivacyPreview>
  operations: Map<string, Operation>
  effects: Set<Promise<void>>
  opaque: Set<Promise<void>>
  effectFailed: boolean
  snapshot?: PrivacySnapshot
  lane?: Operation
}
interface Ticket {
  state: State
  epoch: number
  revision: string
  binding: string
}
interface Permit {
  state: State
  active: boolean
}
const states = new WeakMap<WalletRuntime, State>()
// A WeakMap alone cannot retain an uncertain FileHandle if callers drop the owner.
// Keep the actual runtime/resources strongly until its registered close proves closure.
const retainedStates = new Set<State>()
const tickets = new WeakMap<OwnerPrivacyTicket, Ticket>()
const permits = new WeakMap<OwnerPrivacyEffectPermit, Permit>()
function current(owner: WalletRuntime): void {
  try {
    if (!owner || currentWalletRuntime() !== owner) fail('owner_required')
    owner.assertCurrentActivity()
  } catch {
    fail('owner_required')
  }
}
async function owned(s: State): Promise<void> {
  current(s.owner)
  if (s.ownerFailed) fail('owner_required')
  try {
    await s.owner.assertOwned()
  } catch {
    s.ownerFailed = true
    s.barrier = 'blocked'
    s.epoch++
    fail('owner_required')
  }
  current(s.owner)
}
function state(owner: WalletRuntime): State {
  current(owner)
  let s = states.get(owner)
  if (s) return s
  s = {
    owner,
    epoch: 0,
    barrier: 'open',
    handles: new Set(),
    constructionFailed: false,
    ownerFailed: false,
    configFailed: false,
    configReaders: new Set(),
    configPublication: false,
    previews: new Map(),
    operations: new Map(),
    effects: new Set(),
    opaque: new Set(),
    effectFailed: false,
  }
  const held = s
  // Register before ANY async construction; closure retains actual promises/handles.
  owner.registerResource('owner-privacy-config-handles', async () => {
    for (const entry of held.handles) {
      try {
        await closeHandle(held, entry, true)
      } catch {
        /* retained permanently */
      }
    }
    if (held.constructionFailed || held.handles.size) return 'process-exit-required'
    retainedStates.delete(held)
    return 'closed'
  })
  retainedStates.add(s)
  states.set(owner, s)
  return s
}
/** Internal early-denial projection, not a ticket or an external-file watcher.
 * Reading it never enters work, performs I/O or revives an owner generation. */
export function createOwnerPrivacyIncognitoReader(owner: WalletRuntime): () => boolean {
  current(owner)
  if (owner.status().phase !== 'open') fail('owner_required')
  const s = state(owner)
  return () =>
    owner.status().phase !== 'open' ||
    privacyFailed(s) ||
    s.configPublication ||
    s.barrier !== 'open' ||
    !s.snapshot?.revision ||
    s.snapshot.status === 'needs-review' ||
    s.snapshot.paused !== false
}
function same(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino
}
function stable(a: Stats, b: Stats): boolean {
  return (
    same(a, b) &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.nlink === b.nlink
  )
}
async function root(s: State): Promise<void> {
  await owned(s)
  const st = await lstat(s.owner.walletDir)
  if (!st.isDirectory() || st.isSymbolicLink() || (s.root && !same(s.root, st)))
    fail('config_unavailable')
  s.root ??= st
}
async function statConfig(s: State): Promise<Stats | null> {
  await root(s)
  try {
    const st = await lstat(join(s.owner.walletDir, 'config.yaml'))
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size > CONFIG_LIMIT)
      fail('config_unavailable')
    return st
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
}
async function handle(s: State, path: string, flags: number): Promise<HeldHandle> {
  if (!constants.O_NOFOLLOW || (path === s.owner.walletDir && !constants.O_DIRECTORY))
    fail('config_unavailable')
  await root(s)
  // Only private callers supply the fixed config, its random temp, or its root.
  const entry: HeldHandle = { task: Promise.resolve(undefined as never), failed: false }
  s.handles.add(entry)
  try {
    entry.task = open(path, flags, 0o600)
    entry.handle = await entry.task
    return entry
  } catch {
    entry.failed = true
    s.constructionFailed = true
    fail('config_unavailable')
  }
}
async function closeHandle(s: State, entry: HeldHandle, closingRuntime = false): Promise<void> {
  if (!entry.closing) {
    entry.closing = (async () => {
      if (!closingRuntime) await owned(s)
      const fd = entry.handle ?? (await entry.task)
      // Actual Node FileHandle, not caller-supplied closed flags or closers.
      await fd.close()
      if (fd.fd !== -1 || entry.failed) fail('config_unavailable')
      s.handles.delete(entry)
    })()
    void entry.closing.catch(() => {
      entry.failed = true
      s.constructionFailed = true
      s.barrier = 'blocked'
      s.epoch++
    })
  }
  return entry.closing
}
function parse(text: string, identity: Stats | null): Config {
  const doc = parseDocument(text, { uniqueKeys: true, strict: true, version: '1.2' })
  if (doc.errors.length || doc.warnings.length) fail('config_unavailable')
  if (doc.contents !== null && !isMap(doc.contents)) fail('config_unavailable')
  let nodes = 0
  let aliases = 0
  visit(doc, {
    Node(_key, node, path) {
      if (++nodes > 16384 || path.length > 32 || (isAlias(node) && ++aliases > 32))
        fail('config_unavailable')
    },
  })
  const raw = doc.toJS({ maxAliasCount: 33 }) ?? {}
  const safe = data(raw, CONFIG_LIMIT) as Record<string, unknown>
  if (typeof safe !== 'object' || Array.isArray(safe)) fail('config_unavailable')
  if (safe.incognito !== undefined && typeof safe.incognito !== 'boolean')
    fail('config_unavailable')
  const extension = safe.ownerPrivacy === undefined ? null : validateOwnerPrivacy(safe.ownerPrivacy)
  const ranges: Config['ranges'] = {}
  if (isMap(doc.contents))
    for (const pair of doc.contents.items) {
      if (!isScalar(pair.key) || typeof pair.key.value !== 'string') fail('config_unavailable')
      if (pair.key.value === 'incognito' || pair.key.value === 'ownerPrivacy') {
        if (!pair.value || !('range' in pair.value) || !pair.value.range) fail('config_unavailable')
        if (
          pair.key.value === 'ownerPrivacy' &&
          Buffer.byteLength(text.slice(pair.value.range[0], pair.value.range[1])) > 65536
        )
          fail('config_unavailable')
        ranges[pair.key.value] = [pair.value.range[0], pair.value.range[1]]
      }
    }
  const paused = safe.incognito === true
  const flow = isMap(doc.contents) && doc.contents.flow === true
  const insertion = {
    at: flow ? doc.contents!.range![1] - 1 : doc.range![1],
    flow,
    nonempty: isMap(doc.contents) && doc.contents.items.length > 0,
  }
  const unrelatedDigest = hash(
    Object.fromEntries(
      Object.entries(safe).filter(([key]) => key !== 'incognito' && key !== 'ownerPrivacy'),
    ),
  )
  return {
    text,
    identity,
    paused,
    extension,
    revision: privacyRevision(paused, extension),
    ranges,
    insertion,
    unrelatedDigest,
  }
}
function latchConfigFailure(s: State): void {
  if (!s.configFailed) s.epoch++
  s.configFailed = true
  s.barrier = 'blocked'
}
function privacyFailed(s: State): boolean {
  return s.configFailed || s.constructionFailed || s.ownerFailed || s.effectFailed
}
function publicationReady(s: State): void {
  if (privacyFailed(s)) fail('publication_unconfirmed')
}
async function config(s: State): Promise<Config> {
  // Reserve before the first metadata/ownership await, through actual read cleanup.
  // Never queue observers behind a writer: an entered effect may itself inspect.
  if (s.configPublication) fail('privacy_pending')
  let release!: () => void
  const reservation = new Promise<void>((resolve) => {
    release = resolve
  })
  s.configReaders.add(reservation)
  try {
    return await checkedConfig(s)
  } finally {
    s.configReaders.delete(reservation)
    release()
  }
}
function publicationConfig(s: State): Promise<Config> {
  // Only the serialized mutation lane may bypass its own IO gate. Its reads
  // still use the identical failure latch and actual-handle cleanup path.
  if (!s.configPublication) fail('publication_unconfirmed')
  return checkedConfig(s)
}
async function checkedConfig(s: State): Promise<Config> {
  try {
    return await readConfig(s)
  } catch {
    // A failed read is a privacy decision, regardless of which API caused it.
    // Later readable bytes may be inspected but cannot revive this generation.
    latchConfigFailure(s)
    fail('config_unavailable')
  }
}
async function readConfig(s: State): Promise<Config> {
  const before = await statConfig(s)
  if (!before) return parse('', null)
  const entry = await handle(
    s,
    join(s.owner.walletDir, 'config.yaml'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const fd = entry.handle!
    await owned(s)
    const initial = await fd.stat()
    if (!stable(before, initial) || !initial.isFile() || initial.nlink !== 1)
      fail('config_unavailable')
    const buffer = Buffer.alloc(CONFIG_LIMIT + 1)
    let total = 0
    let reads = 0
    while (total < buffer.length) {
      if (++reads > 1024) fail('config_unavailable')
      await root(s)
      const { bytesRead } = await fd.read(buffer, total, buffer.length - total, total)
      if (!Number.isInteger(bytesRead) || bytesRead < 0 || bytesRead > buffer.length - total)
        fail('config_unavailable')
      if (bytesRead === 0) break
      total += bytesRead
    }
    await owned(s)
    const after = await fd.stat()
    const linked = await statConfig(s)
    if (
      total > CONFIG_LIMIT ||
      total !== after.size ||
      !stable(initial, after) ||
      !linked ||
      !stable(initial, linked)
    )
      fail('config_unavailable')
    return parse(
      new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, total)),
      before,
    )
  } catch (error) {
    // Revoke when the read/parse fails, before possibly pending native cleanup.
    latchConfigFailure(s)
    throw error
  } finally {
    await closeHandle(s, entry)
  }
}
function snapshot(s: State, c?: Config): PrivacySnapshot {
  const boundary = !c
    ? 'unavailable'
    : s.barrier === 'pending'
      ? 'pending'
      : s.barrier === 'blocked' || c.paused
        ? 'blocked'
        : 'allowed'
  return freeze({
    coverage: OWNER_PRIVACY_COVERAGE,
    status: !c ? 'needs-review' : c.extension ? 'enrolled' : 'legacy',
    revision: c?.revision ?? null,
    paused: c?.paused ?? null,
    captureExclusions: c?.extension?.captureExclusions ?? { projects: [], sessions: [] },
    barrier: s.barrier,
    effective: { capture: boundary, recall: boundary, processing: boundary },
    ...(!c
      ? {
          errorCode:
            s.configPublication && !privacyFailed(s)
              ? ('privacy_pending' as const)
              : ('config_unavailable' as const),
        }
      : {}),
  })
}
async function inspect(s: State): Promise<PrivacySnapshot> {
  // A publication/draining reader is not a read failure and not verified policy.
  // Do not overwrite the last verified snapshot or rotate no-op generations.
  if (s.configPublication) return snapshot(s)
  try {
    const c = await config(s)
    if (s.snapshot && s.snapshot.revision !== c.revision) s.epoch++
    s.snapshot = snapshot(s, c)
    return s.snapshot
  } catch {
    s.epoch++
    s.snapshot = snapshot(s)
    return s.snapshot
  }
}
export async function readOwnerPrivacy(owner: WalletRuntime): Promise<PrivacySnapshot> {
  return inspect(state(owner))
}
function ready(s: State): void {
  if (s.barrier === 'open' && !privacyFailed(s)) return
  // Keep the existing unavailable-config code while the last inspection is
  // unreadable. Successful inspection updates metadata, never the failed latch.
  if (
    s.configFailed &&
    s.snapshot?.status === 'needs-review' &&
    !s.constructionFailed &&
    !s.ownerFailed &&
    !s.effectFailed
  )
    fail('config_unavailable')
  fail(s.barrier === 'pending' && !privacyFailed(s) ? 'privacy_pending' : 'privacy_blocked')
}

function afterChange(c: Config, change: PrivacyPreview['change']): PrivacyPreview['after'] {
  let paused = c.paused
  const rules = exclusions(c.extension?.captureExclusions ?? { projects: [], sessions: [] })
  if (change.kind === 'set-paused') paused = change.enabled
  else if (change.kind === 'exclude-project') {
    if (!rules.projects.includes(change.projectId)) rules.projects.push(change.projectId)
  } else if (change.kind === 'remove-project-exclusion')
    rules.projects = rules.projects.filter((p) => p !== change.projectId)
  else {
    const key = { projectId: change.projectId, tool: change.tool, sessionId: change.sessionId }
    const match = (s: typeof key) => JSON.stringify(s) === JSON.stringify(key)
    if (change.kind === 'exclude-session') {
      if (!rules.sessions.some(match)) rules.sessions.push(key)
    } else rules.sessions = rules.sessions.filter((s) => !match(s))
  }
  return { paused, captureExclusions: exclusions(rules) }
}
export async function previewOwnerPrivacy(
  owner: WalletRuntime,
  input: PrivacyPreviewRequest,
): Promise<PrivacyPreview> {
  const s = state(owner)
  ready(s)
  const req = object(data(input), ['expectedRevision', 'change'])
  const expected = revision(req.expectedRevision)
  const change = validatePrivacyChange(req.change)
  const c = await config(s)
  ready(s)
  if (expected !== c.revision) fail('stale_revision')
  for (const [id, p] of s.previews) if (Date.parse(p.expiresAt) <= Date.now()) s.previews.delete(id)
  if (s.previews.size >= 64) fail('preview_limit')
  const after = afterChange(c, change)
  const before = snapshot(s, c)
  s.snapshot = before
  const base = {
    operationId: 'pop_' + randomBytes(16).toString('hex'),
    expectedRevision: expected,
    expiresAt: new Date(Date.now() + PREVIEW_TTL).toISOString(),
    change,
    changed:
      hash(after) !==
      hash({
        paused: c.paused,
        captureExclusions: c.extension?.captureExclusions ?? { projects: [], sessions: [] },
      }),
    before,
    after,
    warnings: [
      'no-erasure',
      'no-replay',
      'already-delivered-not-retractable',
      'core-effects-only',
    ] as const,
    enrollment: c.extension
      ? ('already-enrolled' as const)
      : ('first-change-holds-old-work' as const),
  }
  const preview = freeze({ ...base, previewDigest: hash(base) })
  s.previews.set(preview.operationId, preview)
  return preview
}
function receipt(
  id: string,
  from: string | null,
  to: string | null,
  state: PrivacyReceipt['state'],
  changed: boolean | null,
  effective: PrivacySnapshot['effective'],
  errorCode?: PrivacyCode,
): PrivacyReceipt {
  return freeze({
    coverage: OWNER_PRIVACY_COVERAGE,
    operationId: id,
    fromRevision: from,
    toRevision: to,
    state,
    durable: state === 'complete',
    changed,
    effective,
    pendingWork: 'held-not-replayed',
    derived: 'omitted-or-revalidate',
    alreadyDelivered: 'not-retractable',
    ...(errorCode ? { errorCode } : {}),
  })
}
const pendingEffective = { capture: 'pending', recall: 'pending', processing: 'pending' } as const
const blockedEffective = { capture: 'blocked', recall: 'blocked', processing: 'blocked' } as const
function request(value: unknown): PrivacyCommitRequest {
  const v = object(data(value), [
    'operationId',
    'previewDigest',
    'expectedRevision',
    'confirmation',
  ])
  operationId(v.operationId)
  digest(v.previewDigest)
  revision(v.expectedRevision)
  if (v.confirmation !== 'apply') fail()
  return freeze(v as unknown as PrivacyCommitRequest)
}
function render(c: Config, paused: boolean, extension: OwnerPrivacyV1): string {
  // Range splices preserve bytes outside the two privacy values (credentials/comments).
  // JSON flow maps are YAML1.2. Preserve the line break of a replaced block value.
  const edits: Array<{ start: number; end: number; value: string }> = []
  let additions = ''
  for (const [key, value] of [
    ['incognito', String(paused)],
    ['ownerPrivacy', JSON.stringify(extension)],
  ] as const) {
    const range = c.ranges[key]
    if (range)
      edits.push({
        start: range[0],
        end: range[1],
        value: value + (c.text.slice(range[0], range[1]).endsWith('\n') ? '\n' : ''),
      })
    else
      additions += c.insertion.flow
        ? (additions || c.insertion.nonempty ? ', ' : '') + key + ': ' + value
        : key + ': ' + value + '\n'
  }
  if (additions) {
    const at = c.insertion.at
    edits.push({
      start: at,
      end: at,
      value: (!c.insertion.flow && at > 0 && c.text[at - 1] !== '\n' ? '\n' : '') + additions,
    })
  }
  let result = c.text
  for (const edit of edits.sort((a, b) => b.start - a.start))
    result = result.slice(0, edit.start) + edit.value + result.slice(edit.end)
  if (Buffer.byteLength(result) > CONFIG_LIMIT) fail('config_unavailable')
  const check = parse(result, null)
  if (
    check.paused !== paused ||
    hash(check.extension) !== hash(extension) ||
    check.unrelatedDigest !== c.unrelatedDigest
  )
    fail('config_unavailable')
  return result
}
async function publish(s: State, before: Config, text: string): Promise<Config> {
  const temp = join(s.owner.walletDir, '.owner-privacy-' + randomBytes(16).toString('hex') + '.tmp')
  let tempEntry: HeldHandle | undefined
  let dirEntry: HeldHandle | undefined
  let attemptedRename = false
  try {
    dirEntry = await handle(
      s,
      s.owner.walletDir,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    )
    await owned(s)
    if (!same(await dirEntry.handle!.stat(), s.root!)) fail('config_unavailable')
    tempEntry = await handle(
      s,
      temp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    )
    const fd = tempEntry.handle!
    await owned(s)
    const identity = await fd.stat()
    if (!identity.isFile() || identity.nlink !== 1) fail('config_unavailable')
    const bytes = Buffer.from(text)
    let offset = 0
    let writes = 0
    while (offset < bytes.length) {
      if (++writes > 1024) fail('config_unavailable')
      await root(s)
      publicationReady(s)
      const { bytesWritten } = await fd.write(bytes, offset, bytes.length - offset, offset)
      if (
        !Number.isInteger(bytesWritten) ||
        bytesWritten <= 0 ||
        bytesWritten > bytes.length - offset
      )
        fail('config_unavailable')
      offset += bytesWritten
    }
    await root(s)
    publicationReady(s)
    await fd.sync()
    // Preserve unrelated concurrent owner edits; reject rather than overwrite stale bytes.
    const now = await publicationConfig(s)
    if (
      now.text !== before.text ||
      !!before.identity !== !!now.identity ||
      (before.identity && now.identity && !stable(before.identity, now.identity))
    )
      fail('stale_revision')
    await root(s)
    const tempStat = await lstat(temp)
    if (
      !same(tempStat, identity) ||
      !tempStat.isFile() ||
      tempStat.nlink !== 1 ||
      tempStat.size !== bytes.length
    )
      fail('config_unavailable')
    await owned(s)
    publicationReady(s)
    attemptedRename = true
    await rename(temp, join(s.owner.walletDir, 'config.yaml'))
    await root(s)
    await dirEntry.handle!.sync()
    const exact = await publicationConfig(s)
    if (exact.text !== text) fail('config_unavailable')
    await closeHandle(s, tempEntry)
    await closeHandle(s, dirEntry)
    return exact
  } finally {
    // A rejecting rename may have happened. No no-change claim, automatic reapply,
    // or cleanup of uncertain publication. Every close is one-shot and retained.
    try {
      if (tempEntry) await closeHandle(s, tempEntry)
    } finally {
      if (dirEntry) await closeHandle(s, dirEntry)
    }
    if (!attemptedRename && tempEntry && !s.constructionFailed) {
      await root(s)
      await unlink(temp).catch(() => {})
    }
  }
}
function observe(op: Operation, options: PrivacyObserveOptions): Promise<PrivacyReceipt> {
  const ms = options.timeoutMs
  if (ms === undefined) return op.task
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(op.receipt), ms)
    op.task.then((value) => {
      clearTimeout(timer)
      resolve(value)
    })
  })
}

/** Synchronous cutoff before any await. Observer deadlines never cancel/unregister. */
export function commitOwnerPrivacy(
  owner: WalletRuntime,
  input: PrivacyCommitRequest,
  options: PrivacyObserveOptions = {},
): Promise<PrivacyReceipt> {
  try {
    const s = state(owner)
    const req = request(input)
    const opt = object(data(options), [], ['timeoutMs'])
    if (
      opt.timeoutMs !== undefined &&
      (typeof opt.timeoutMs !== 'number' ||
        !Number.isFinite(opt.timeoutMs) ||
        opt.timeoutMs < 0 ||
        opt.timeoutMs > 300000)
    )
      fail()
    const existing = s.operations.get(req.operationId)
    if (existing) {
      if (hash(existing.request) !== hash(req)) fail('preview_mismatch')
      if (existing.receipt.changed && existing.receipt.state === 'pending') rejectOpaqueCommit(s)
      return observe(existing, options)
    }
    const p = s.previews.get(req.operationId)
    if (!p) {
      // Restart invalidates previews. Historical proof NEVER replays effects.
      return config(s).then((c) => {
        const proof = c.extension?.receipts.find((r) => r.operationId === req.operationId)
        if (!proof) fail('operation_unknown')
        if (
          proof.previewDigest !== req.previewDigest ||
          proof.fromRevision !== req.expectedRevision
        )
          fail('preview_mismatch')
        return receipt(proof.operationId, proof.fromRevision, proof.toRevision, 'complete', true, {
          capture: 'unavailable',
          recall: 'unavailable',
          processing: 'unavailable',
        })
      })
    }
    if (
      req.previewDigest !== p.previewDigest ||
      req.expectedRevision !== p.expectedRevision ||
      hash(Object.fromEntries(Object.entries(p).filter(([k]) => k !== 'previewDigest'))) !==
        p.previewDigest
    )
      fail('preview_mismatch')
    if (Date.parse(p.expiresAt) <= Date.now()) fail('preview_expired')
    if (s.snapshot?.revision !== req.expectedRevision) fail('stale_revision')
    ready(s)
    if (s.lane) fail('privacy_pending')
    if (p.changed) {
      rejectOpaqueCommit(s)
      s.barrier = 'pending'
      s.epoch++
    }
    const op: Operation = {
      request: req,
      receipt: receipt(
        req.operationId,
        req.expectedRevision,
        null,
        'pending',
        p.changed,
        pendingEffective,
      ),
      task: Promise.resolve(undefined as never),
    }
    s.operations.set(req.operationId, op)
    s.lane = op
    s.previews.delete(req.operationId)
    // Nested runtime activity outlives observer timeout, retaining actual owner.
    op.task = owner
      .run('owner-privacy-commit', async () => {
        try {
          await owned(s)
          if (p.changed) {
            await Promise.all([...s.effects, ...s.opaque])
            publicationReady(s)
            // Keep inspection available while entered short/opaque work drains.
            // Its callbacks may inspect policy; the config gate must not deadlock them.
            s.configPublication = true
            await Promise.all([...s.configReaders])
          }
          publicationReady(s)
          const c = await (p.changed ? publicationConfig(s) : config(s))
          publicationReady(s)
          if (c.revision !== req.expectedRevision) fail('stale_revision')
          if (!p.changed) {
            op.receipt = receipt(
              req.operationId,
              c.revision,
              c.revision,
              'complete',
              false,
              snapshot(s, c).effective,
            )
            return op.receipt
          }
          const extension: OwnerPrivacyV1 = {
            schemaVersion: 1,
            generation: randomBytes(16).toString('hex'),
            captureExclusions: p.after.captureExclusions,
            receipts: [],
          }
          const to = privacyRevision(p.after.paused, extension)
          extension.receipts = [
            ...(c.extension?.receipts ?? []),
            {
              operationId: req.operationId,
              previewDigest: req.previewDigest,
              fromRevision: c.revision,
              toRevision: to,
              committedAt: new Date().toISOString(),
            },
          ].slice(-32)
          validateOwnerPrivacy(extension)
          const exact = await publish(s, c, render(c, p.after.paused, extension))
          if (exact.revision !== to) fail('publication_unconfirmed')
          publicationReady(s)
          s.barrier = 'open'
          s.snapshot = snapshot(s, exact)
          op.receipt = receipt(
            req.operationId,
            c.revision,
            to,
            'complete',
            true,
            s.snapshot.effective,
          )
        } catch {
          s.barrier = 'blocked'
          s.epoch++
          op.receipt = receipt(
            req.operationId,
            req.expectedRevision,
            null,
            'unconfirmed',
            null,
            blockedEffective,
            'publication_unconfirmed',
          )
        } finally {
          s.configPublication = false
          s.lane = undefined
        }
        return op.receipt
      })
      .catch(() => {
        s.barrier = 'blocked'
        s.epoch++
        op.receipt = receipt(
          req.operationId,
          req.expectedRevision,
          null,
          'unconfirmed',
          null,
          blockedEffective,
          'publication_unconfirmed',
        )
        s.configPublication = false
        s.lane = undefined
        return op.receipt
      })
    // Bound settled local metadata; never evict unsettled/uncertain work.
    if (s.operations.size > 64)
      for (const [id, old] of s.operations) {
        if (s.operations.size <= 64) break
        if (old.receipt.state === 'complete') s.operations.delete(id)
      }
    return observe(op, options)
  } catch (e) {
    return Promise.reject(e)
  }
}
export async function readOwnerPrivacyOperation(
  owner: WalletRuntime,
  id: string,
): Promise<PrivacyOperation> {
  const s = state(owner)
  operationId(id)
  let now = await inspect(s)
  // Receipt lookup can await another checked read after inspection. Reconcile
  // its final boundary synchronously: no third read, writer wait or stale
  // verified policy while publication is draining/replacing the config.
  const currentSnapshot = (): PrivacySnapshot => {
    if (s.configPublication) return snapshot(s)
    if (now.barrier === s.barrier) return now
    const boundary =
      now.revision === null
        ? 'unavailable'
        : s.barrier === 'pending'
          ? 'pending'
          : s.barrier === 'blocked' || now.paused
            ? 'blocked'
            : 'allowed'
    return freeze({
      ...now,
      barrier: s.barrier,
      effective: { capture: boundary, recall: boundary, processing: boundary },
    })
  }
  const live = s.operations.get(id)
  if (live) {
    now = currentSnapshot()
    return freeze({
      receipt: live.receipt,
      current: now,
      historical: live.receipt.toRevision !== now.revision,
    })
  }
  if (s.configPublication)
    return freeze({
      receipt: receipt(id, null, null, 'unconfirmed', null, pendingEffective, 'privacy_pending'),
      current: currentSnapshot(),
      historical: true,
    })
  let proof: OwnerPrivacyV1['receipts'][number] | undefined
  try {
    const c = await config(s)
    proof = c.extension?.receipts.find((r) => r.operationId === id)
    // Refresh readable metadata from the proof bytes, but preserve an earlier
    // failed inspection as unavailable rather than hiding it with a good read.
    if (now.revision !== null) now = snapshot(s, c)
  } catch {
    /* content-free unknown */
  }
  const result = proof
    ? receipt(id, proof.fromRevision, proof.toRevision, 'complete', true, {
        capture: 'unavailable',
        recall: 'unavailable',
        processing: 'unavailable',
      })
    : receipt(id, null, null, 'unconfirmed', null, blockedEffective, 'operation_unknown')
  return freeze({ receipt: result, current: currentSnapshot(), historical: true })
}
export async function admitOwnerPrivacy(
  owner: WalletRuntime,
  input: PrivacyAdmissionRequest,
): Promise<OwnerPrivacyTicket> {
  const s = state(owner)
  ready(s)
  const epoch = s.epoch
  const req = validateAdmission(input)
  let c: Config
  try {
    c = await config(s)
  } catch {
    fail('config_unavailable')
  }
  ready(s)
  if (epoch !== s.epoch) fail('ticket_invalid')
  if (req.expectedRevision && c.revision !== req.expectedRevision) fail('stale_revision')
  if (s.snapshot && s.snapshot.revision !== c.revision) s.epoch++
  s.snapshot = snapshot(s, c)
  if (c.paused) {
    if (req.purpose !== 'record' && req.purpose !== 'record-index') fail('paused')
    const ack = req.acknowledgment
    if (
      !ack ||
      ack.privacyRevision !== c.revision ||
      ack.eventId !== req.record?.eventId ||
      ack.normalizedContentDigest !== req.record?.normalizedContentDigest
    )
      fail('record_ack_required')
  } else if (
    req.acknowledgment &&
    (req.acknowledgment.privacyRevision !== c.revision ||
      req.acknowledgment.eventId !== req.record?.eventId ||
      req.acknowledgment.normalizedContentDigest !== req.record?.normalizedContentDigest)
  )
    fail('record_ack_required')
  // Explicit record intent does not override recall consent or admit extraction.
  if (req.purpose === 'capture' || req.purpose === 'processing') {
    const denied = exclusionDecision(
      c.extension?.captureExclusions ?? { projects: [], sessions: [] },
      req.scope,
    )
    if (denied) fail(denied)
  }
  const ticket = Object.freeze({}) as OwnerPrivacyTicket
  tickets.set(ticket, { state: s, epoch: s.epoch, revision: c.revision, binding: hash(req) })
  return ticket
}
/** Immediate final-send cut check, not asynchronous ownership revalidation. */
export function assertOwnerPrivacyTicket(
  owner: WalletRuntime,
  ticket: OwnerPrivacyTicket,
  binding: PrivacyAdmissionRequest,
): void {
  current(owner)
  const t = tickets.get(ticket)
  const s = states.get(owner)
  if (
    !t ||
    !s ||
    t.state !== s ||
    s.barrier !== 'open' ||
    privacyFailed(s) ||
    t.epoch !== s.epoch ||
    t.revision !== s.snapshot?.revision ||
    t.binding !== hash(validateAdmission(binding))
  )
    fail('ticket_invalid')
}
/** A held optional path is not a successful empty vendor result. */
export class OpaquePrivacyHeldError extends Error {
  readonly code = 'OPAQUE_PRIVACY_HELD'
  constructor(
    readonly reason:
      | 'enrolled'
      | 'owner-draining'
      | 'context'
      | 'reentrant-change'
      | 'unproved-lifetime',
  ) {
    super('Opaque automatic work held: ' + reason)
    this.name = 'OpaquePrivacyHeldError'
  }
}
interface OpaqueOperation {
  state: State
  epoch: number
  revision?: string
  active: boolean
  entered: boolean
  children: Set<Promise<void>>
}
interface OpaqueFrame {
  operation: OpaqueOperation
  active: boolean
}
const opaqueFrames = new AsyncLocalStorage<OpaqueFrame>()
function rejectOpaqueCommit(s: State): void {
  const f = opaqueFrames.getStore()
  if (f?.operation.state === s && f.operation.active)
    throw new OpaquePrivacyHeldError('reentrant-change')
}
function opaqueFrame(owner: WalletRuntime, f: OpaqueFrame): void {
  current(owner)
  if (!f.active || !f.operation.active || !f.operation.entered || f.operation.state.owner !== owner)
    throw new OpaquePrivacyHeldError('context')
  const op = f.operation,
    s = op.state
  if (privacyFailed(s)) fail('privacy_blocked')
  // The one changed barrier may drain its original epoch, never lend a later
  // generation to an old callback (including an externally changed config).
  const draining =
    s.barrier === 'pending' &&
    s.lane?.receipt.changed === true &&
    s.lane.request.expectedRevision === op.revision &&
    s.epoch === op.epoch + 1
  if (
    !draining &&
    (s.barrier !== 'open' || s.epoch !== op.epoch || s.snapshot?.revision !== op.revision)
  )
    fail('ticket_invalid')
}
/** Synchronous source-owned raw cache/vector helpers require an entered frame. */
export function assertOwnerPrivacyOpaque(owner: WalletRuntime): void {
  const f = opaqueFrames.getStore()
  if (!f) throw new OpaquePrivacyHeldError('context')
  opaqueFrame(owner, f)
}
function opaqueAdmission(owner: WalletRuntime): void {
  current(owner)
  // Ask the actual owner, never a supplied phase DTO. Entered children may drain;
  // a fresh root may not borrow an inherited runtime activity after shutdown.
  if (owner.status().phase !== 'open') throw new OpaquePrivacyHeldError('owner-draining')
}
/**
 * INTERNAL source-owned vendor seam. No enrolled opaque authority is minted.
 * A reservation is installed synchronously before ownership/config IO or factory
 * entry. It is not a publication permit and cannot authorize arbitrary writes.
 * The observed JS result may settle early; actual registered children retain the
 * reservation AND runtime activity. Native disposal is a separate resource proof.
 */
export function withOwnerPrivacyOpaque<T>(
  owner: WalletRuntime,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return opaqueWork(state(owner), work)
  } catch (error) {
    return Promise.reject(error)
  }
}
/** Capture only during actual source-owned store construction. The resulting
 * private closure reserves new roots synchronously, before runtime.run's first
 * ownership await. It neither detaches expired contexts nor admits enrolled work. */
export function createOwnerPrivacyOpaqueRunner(
  owner: WalletRuntime,
): <T>(work: () => Promise<T>) => Promise<T> {
  const s = state(owner)
  opaqueAdmission(owner)
  return (work) => opaqueWork(s, work)
}
function opaqueWork<T>(s: State, work: () => Promise<T>): Promise<T> {
  try {
    const owner = s.owner
    const caller = currentWalletRuntime() // Throws for an expired inherited frame.
    if (caller && caller !== owner) throw new OpaquePrivacyHeldError('context')
    if (typeof work !== 'function') fail('invalid_input')
    const inherited = opaqueFrames.getStore()
    if (inherited) {
      opaqueFrame(owner, inherited)
      return opaqueChild(owner, inherited.operation, work)
    }
    if (owner.status().phase !== 'open') throw new OpaquePrivacyHeldError('owner-draining')
    ready(s)
    const op: OpaqueOperation = {
      state: s,
      epoch: s.epoch,
      active: true,
      entered: false,
      children: new Set(),
    }
    const f: OpaqueFrame = { operation: op, active: true }
    let release!: () => void
    const reservation = new Promise<void>((resolve) => {
      release = resolve
    })
    s.opaque.add(reservation)
    let resolve!: (value: T) => void
    let reject!: (reason: unknown) => void
    const result = new Promise<T>((yes, no) => {
      resolve = yes
      reject = no
    })
    const finish = (): void => {
      f.active = false
      op.active = false
      s.opaque.delete(reservation)
      release()
    }
    void owner
      .run('owner-privacy-opaque', async () => {
        try {
          const c = await config(s)
          ready(s)
          opaqueAdmission(owner)
          if (op.epoch !== s.epoch) fail('ticket_invalid')
          if (s.snapshot && s.snapshot.revision !== c.revision) {
            s.epoch++
            s.snapshot = snapshot(s, c)
            fail('ticket_invalid')
          }
          s.snapshot = snapshot(s, c)
          if (c.extension) throw new OpaquePrivacyHeldError('enrolled')
          if (c.paused) fail('paused')
          op.revision = c.revision
          op.entered = true
          await opaqueFrames.run(f, async () => {
            try {
              resolve(await work())
            } catch (error) {
              reject(error)
            } finally {
              f.active = false
            }
          })
        } catch (error) {
          reject(error)
        } finally {
          // Every child reserves before its factory; descendants join the same set.
          // Inactive frames cannot add work after the last actual promise settles.
          f.active = false
          while (op.children.size) await Promise.all([...op.children])
          finish()
        }
      })
      .catch((error: unknown) => {
        reject(error)
        finish()
      })
    return result
  } catch (error) {
    return Promise.reject(error)
  }
}
function opaqueChild<T>(
  owner: WalletRuntime,
  op: OpaqueOperation,
  work: () => Promise<T>,
): Promise<T> {
  const f: OpaqueFrame = { operation: op, active: true }
  let release!: () => void
  const reservation = new Promise<void>((resolve) => {
    release = resolve
  })
  op.children.add(reservation)
  // Before factory invocation, not after obtaining an already-running Promise.
  const task = owner.run('owner-privacy-opaque-child', () =>
    opaqueFrames.run(f, async () => {
      opaqueFrame(owner, f)
      return work()
    }),
  )
  return task.finally(() => {
    f.active = false
    op.children.delete(reservation)
    release()
  })
}
/** SHORT effects only. Acquire fact lock and await models BEFORE entering this permit. */
export function withOwnerPrivacyEffect<T>(
  owner: WalletRuntime,
  ticket: OwnerPrivacyTicket,
  binding: PrivacyAdmissionRequest,
  effect: (permit: OwnerPrivacyEffectPermit) => Promise<T>,
): Promise<T> {
  try {
    assertOwnerPrivacyTicket(owner, ticket, binding)
    if (typeof effect !== 'function') fail('invalid_input')
    const s = states.get(owner)!
    const permit = Object.freeze({}) as OwnerPrivacyEffectPermit
    const entry: Permit = { state: s, active: true }
    permits.set(permit, entry)
    let settle!: () => void
    const reservation = new Promise<void>((resolve) => {
      settle = resolve
    })
    s.effects.add(reservation)
    return owner
      .run('owner-privacy-short-effect', async () => {
        try {
          await assertOwnerPrivacyEffect(owner, permit)
          return await effect(permit)
        } catch {
          s.effectFailed = true
          s.barrier = 'blocked'
          s.epoch++
          fail('publication_unconfirmed')
        } finally {
          entry.active = false
          s.effects.delete(reservation)
          settle()
        }
      })
      .catch(() => {
        entry.active = false
        s.effectFailed = true
        s.barrier = 'blocked'
        s.epoch++
        s.effects.delete(reservation)
        settle()
        fail('publication_unconfirmed')
      })
  } catch (e) {
    return Promise.reject(e)
  }
}
/** Entered permits may finish while cutoff waits; rechecks ownership before each effect. */
export async function assertOwnerPrivacyEffect(
  owner: WalletRuntime,
  permit: OwnerPrivacyEffectPermit,
): Promise<void> {
  current(owner)
  const p = permits.get(permit)
  if (!p?.active || p.state.owner !== owner || privacyFailed(p.state)) fail('effect_invalid')
  try {
    await owned(p.state)
  } catch {
    fail('effect_invalid')
  }
  if (!p.active || privacyFailed(p.state)) fail('effect_invalid')
}
