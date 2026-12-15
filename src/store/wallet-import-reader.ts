// Read-only cooperative filesystem observation. No owner, activation, replay or verdict cache.
import { constants, type Stats } from 'node:fs'
import { lstat, open, opendir } from 'node:fs/promises'
import { join, parse, resolve } from 'node:path'
import { bundleHash, bundleObject, bundleText } from './wallet-bundle.js'
import { inspectImportedSnapshotV1 } from './wallet-import-catalog.js'
import type { ImportCatalogV1 } from './wallet-import-types.js'
import { readCanonicalSnapshotV2 } from './wallet-snapshot.js'
import { SNAPSHOT_LIMITS as L, type Payload } from './wallet-snapshot-types.js'
import { clean, need, strictJson } from './wallet-snapshot-validation.js'

export interface ImportedSourceMember {
  kind: 'turn' | 'archive'
  id: string
  path: string
  sha256: string
  bytes: number
  originKey: string
  eventId: string | null
  retained: boolean
}
export type WalletImportObservation =
  | { status: 'absent'; revision: string; authority: 'none' }
  | { status: 'unknown'; reason: 'import_evidence_unavailable'; authority: 'none' }
  | {
      status: 'imported-held'
      reason: 'import_review_required'
      catalog: ImportCatalogV1
      members: ImportedSourceMember[]
      nativeEvidence: boolean
      authority: 'none'
      review: 'required'
      processing: 'held-import-history'
    }
const unavailable = (): WalletImportObservation => ({
  status: 'unknown',
  reason: 'import_evidence_unavailable',
  authority: 'none',
})
function safeDir(s: Stats): void {
  need(s.isDirectory() && !s.isSymbolicLink())
}
function stamp(s: Stats): string {
  return JSON.stringify([s.dev, s.ino, s.mode, s.nlink, s.size, s.mtimeMs, s.ctimeMs])
}
function identity(s: Stats): string {
  return JSON.stringify([s.dev, s.ino, s.mode])
}
function safeFile(s: Stats, cap: number): void {
  need(
    s.isFile() &&
      !s.isSymbolicLink() &&
      s.nlink === 1 &&
      Number.isSafeInteger(s.size) &&
      s.size >= 0 &&
      s.size <= cap,
  )
}
interface Observation {
  path: string
  before: Stats
  ancestor?: boolean
}
interface Cut {
  seen: Observation[]
  entries: number
  reserved: number
}
async function check(c: Cut): Promise<void> {
  for (const o of c.seen) {
    const now = await lstat(o.path)
    need(
      (o.ancestor ? identity(now) : stamp(now)) ===
        (o.ancestor ? identity(o.before) : stamp(o.before)),
    )
  }
}
async function ancestry(root: string, c: Cut): Promise<void> {
  const base = parse(root).root
  let p = base
  for (const part of ['', ...root.slice(base.length).split('/').filter(Boolean)]) {
    p = join(p, part)
    const s = await lstat(p)
    safeDir(s)
    c.seen.push({ path: p, before: s, ancestor: p !== root })
  }
}
function importAlias(name: string): boolean {
  return name.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC') === '.portability'
}
async function list(
  p: string,
  c: Cut,
  observe?: (name: string) => void,
  bufferSize = 1,
): Promise<string[]> {
  const before = await lstat(p)
  safeDir(before)
  c.seen.push({ path: p, before })
  const names = await entries(p, c, observe, bufferSize)
  need(stamp(before) === stamp(await lstat(p)))
  return names.sort()
}
async function entries(
  p: string,
  c: Cut,
  observe: ((name: string) => void) | undefined,
  bufferSize: number,
): Promise<string[]> {
  const dir = await opendir(p, { bufferSize }),
    names: string[] = []
  try {
    for (;;) {
      const entry = await dir.read()
      if (!entry) break
      observe?.(entry.name)
      need(++c.entries <= L.blobs + 64, 'limit_exceeded')
      need(Buffer.byteLength(entry.name) <= 512)
      names.push(entry.name)
    }
  } finally {
    await dir.close()
  }
  return names
}
function exact(names: string[], wanted: string[]): void {
  need(JSON.stringify(names) === JSON.stringify([...wanted].sort()))
}
async function file(p: string, cap: number, c: Cut): Promise<Uint8Array> {
  for (const o of c.seen)
    if (o.before.isDirectory()) {
      const now = await lstat(o.path)
      safeDir(now)
      need(
        (o.ancestor ? identity(now) : stamp(now)) ===
          (o.ancestor ? identity(o.before) : stamp(o.before)),
      )
    }
  const before = await lstat(p)
  safeFile(before, cap)
  // Reserve from observed size BEFORE allocation/open, including the bounded EOF probe.
  need(
    c.reserved + before.size + 1 <= L.totalBytes + 2 * L.manifestBytes + 4096 + L.blobs + 3,
    'limit_exceeded',
  )
  c.reserved += before.size + 1
  need(constants.O_NOFOLLOW && constants.O_NONBLOCK)
  const handle = await open(p, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = await handle.stat()
    safeFile(opened, cap)
    need(stamp(before) === stamp(opened))
    const data = Buffer.alloc(opened.size + 1)
    let n = 0
    while (n < data.length) {
      const r = await handle.read(data, n, data.length - n, n)
      need(Number.isInteger(r.bytesRead) && r.bytesRead >= 0 && r.bytesRead <= data.length - n)
      if (!r.bytesRead) break
      n += r.bytesRead
    }
    const after = await handle.stat(),
      linked = await lstat(p)
    safeFile(after, cap)
    safeFile(linked, cap)
    need(n === opened.size && stamp(opened) === stamp(after) && stamp(after) === stamp(linked))
    c.seen.push({ path: p, before: linked })
    return new Uint8Array(data.subarray(0, n))
  } finally {
    await handle.close()
  }
}
/** One read operation; sticky observed evidence prevents disappearance becoming absence.
 * No stored catalog/verdict survives calls. This is not durable startup classification,
 * an openat sandbox, or protection against complete removal before a new operation.
 */
export class WalletImportReader {
  private observed = false
  constructor(private readonly walletDir: string) {}
  /** A predecessor can still be changing the root. Latch visible import names
   * now, without ever issuing an absence verdict from a moving inventory.
   * The complete stable inspection remains mandatory at the head of the queue. */
  async noteQueuedImport(): Promise<void> {
    const root = resolve(this.walletDir)
    safeDir(await lstat(root))
    await entries(
      root,
      { seen: [], entries: 0, reserved: 0 },
      (name) => {
        if (importAlias(name)) this.observed = true
      },
      32,
    )
  }
  /** A negative observation only. Reuse the same sticky reader and root-list
   * limits as inspect(), but never open an import or decode history in a permit. */
  async nativeRootInventory(): Promise<{ root: Stats; names: string[] }> {
    need(!this.observed)
    const root = resolve(this.walletDir)
    const c: Cut = { seen: [], entries: 0, reserved: 0 }
    const names = await list(
      root,
      c,
      (name) => {
        if (importAlias(name)) this.observed = true
      },
      32,
    )
    need(!this.observed)
    return { root: c.seen[0].before, names }
  }
  async inspect(): Promise<WalletImportObservation> {
    try {
      need(
        typeof this.walletDir === 'string' &&
          this.walletDir.length > 0 &&
          this.walletDir.length <= 4096,
      )
      const root = resolve(this.walletDir),
        c: Cut = { seen: [], entries: 0, reserved: 0 }
      await ancestry(root, c)
      const names = await list(root, c, (n) => {
          if (importAlias(n)) this.observed = true
        }),
        aliases = names.filter(importAlias)
      if (!aliases.length) {
        await check(c)
        if (this.observed) return unavailable()
        return {
          status: 'absent',
          revision: bundleHash(
            Buffer.from(
              JSON.stringify(
                c.seen.map((o) => [o.path, o.ancestor ? identity(o.before) : stamp(o.before)]),
              ),
            ),
          ),
          authority: 'none',
        }
      }
      this.observed = true
      exact(aliases, ['.portability'])
      const base = join(root, '.portability')
      exact(await list(base, c), ['identity.json', 'imports'])
      const imports = join(base, 'imports'),
        roots = await list(imports, c)
      need(roots.length === 1 && /^s_[a-f0-9]{32}$/.test(roots[0]))
      const snapshotId = roots[0],
        prefix = '.portability/imports/' + snapshotId + '/',
        dir = join(imports, snapshotId)
      exact(await list(dir, c), ['origin.json', 'snapshot.json', 'blobs'])
      const blobs = await list(join(dir, 'blobs'), c)
      need(blobs.length <= L.blobs)
      need(blobs.every((n) => /^[a-f0-9]{64}[.]bin$/.test(n)))
      const files: Payload[] = []
      for (const [p, cap] of [
        ['.portability/identity.json', 4096],
        [prefix + 'origin.json', L.manifestBytes],
        [prefix + 'snapshot.json', L.manifestBytes],
        ...blobs.map((n) => [prefix + 'blobs/' + n, L.plan]),
      ] as [string, number][]) {
        files.push({ path: p, bytes: await file(join(root, p), cap, c) })
      }
      const ident = bundleObject(clean(strictJson(bundleText(files[0].bytes)), 4096), [
        'schemaVersion',
        'dataWalletId',
        'createdAt',
      ])
      need(typeof ident.dataWalletId === 'string')
      const inspected = inspectImportedSnapshotV1({
        targetDataWalletId: ident.dataWalletId,
        snapshotId,
        files,
      })
      need(inspected.status === 'validated-import-set')
      const verified = readCanonicalSnapshotV2(
        files[2].bytes,
        files.slice(3).map((f) => ({ path: f.path.slice(prefix.length), bytes: f.bytes })),
      )
      const members: ImportedSourceMember[] = []
      for (const cap of verified.snapshot.captures)
        for (const o of cap.outputs) {
          need(members.length < L.artifacts * 2, 'limit_exceeded')
          members.push({
            kind: o.kind,
            id: o.id,
            path: o.path,
            sha256: o.sha256,
            bytes: o.bytes,
            originKey: cap.originKey,
            eventId: cap.eventId,
            retained: o.body.state === 'included',
          })
        }
      for (const r of verified.snapshot.records)
        if (r.ref.kind === 'turn' && !members.some((m) => m.kind === 'turn' && m.id === r.ref.id)) {
          need(r.originalPath)
          members.push({
            kind: 'turn',
            id: r.ref.id,
            path: r.originalPath,
            sha256: r.body.sha256,
            bytes: r.body.bytes,
            originKey: r.ref.originKey,
            eventId: null,
            retained: true,
          })
        }
      for (const a of verified.snapshot.legacyArchives)
        members.push({
          kind: 'archive',
          id: a.ref.id,
          path: a.originalPath,
          sha256: a.ref.revision,
          bytes: a.bytes,
          originKey: a.ref.originKey,
          eventId: null,
          retained: a.body.state === 'included',
        })
      need(members.length <= L.artifacts * 2, 'limit_exceeded')
      // Metadata only: never open an arbitrary native plan/marker just to detect collision.
      // Until live mixed-origin admission exists, any native capture namespace content is held.
      let nativeEvidence = false
      if (names.includes('sources')) {
        const sources = await list(join(root, 'sources'), c)
        for (const n of ['capture-plans', 'captures'])
          if (sources.includes(n))
            nativeEvidence ||= (await list(join(root, 'sources', n), c)).length > 0
      }
      await check(c)
      return {
        status: 'imported-held',
        reason: 'import_review_required',
        catalog: inspected.catalog,
        members,
        nativeEvidence,
        authority: 'none',
        review: 'required',
        processing: 'held-import-history',
      }
    } catch {
      return unavailable()
    }
  }
}
