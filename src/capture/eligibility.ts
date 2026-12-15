// Read-side engine policy shared by indexing, retrieval and reconstruction.
// Completion and legacy compatibility are intentionally different outcomes.
import { createHash } from 'node:crypto'
import { isMap, parseDocument } from 'yaml'
import { WalletImportReader } from '../store/wallet-import-reader.js'
import {
  type CaptureAssociations,
  captureAssociationRevision,
  inspectCaptureAssociations,
} from './associations.js'
import {
  type CaptureReceipt,
  MAX_CAPTURE_OUTPUT_BYTES,
  readCapturePlan,
  readCommittedCapture,
} from './commit.js'

export type CaptureEligibility =
  | { status: 'committed'; receipt: CaptureReceipt }
  | {
      status: 'imported-held'
      reason: 'import_review_required'
      originKey: string
      catalogRevision: string
      authority: 'none'
      review: 'required'
      processing: 'held-import-history'
    }
  | { status: 'legacy'; policy: 'bounded-negative-inventory' | 'unowned-compatibility' }
  | { status: 'ineligible' | 'unknown'; reason: string }
const invalid: CaptureEligibility = Object.freeze({
  status: 'ineligible',
  reason: 'capture_output_unverifiable',
})
const unknown: CaptureEligibility = Object.freeze({
  status: 'unknown',
  reason: 'capture_association_unavailable',
})
const EVENT_ID = /^event_(?:[a-f0-9]{32}|[a-f0-9]{64})$/
function metadata(content: string): Record<string, unknown> | null {
  const header = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1]
  if (!header) return content.startsWith('---') ? null : {}
  if (Buffer.byteLength(header) > 65_536) return null
  try {
    const doc = parseDocument(header, { schema: 'failsafe', uniqueKeys: true })
    if (doc.errors.length || doc.warnings.length || !isMap(doc.contents)) return null
    const fields = doc.toJS({ maxAliasCount: 0 }) as Record<string, unknown>
    for (const key of ['id', 'eventId', 'captureLedger']) {
      if (
        Object.hasOwn(fields, key) &&
        (typeof fields[key] !== 'string' || fields[key].length > 4096)
      )
        return null
    }
    if (Object.hasOwn(fields, 'eventId') && !EVENT_ID.test(fields.eventId as string)) return null
    return fields
  } catch {
    return null
  }
}

function validRelativePath(kind: 'turn' | 'archive', path?: string): boolean {
  return (
    path === undefined ||
    (path.startsWith(kind === 'turn' ? 'turns/' : 'conversations/') &&
      !path.includes('\\') &&
      !path.includes('\0') &&
      path.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..'))
  )
}

/**
 * One wallet / read operation only. Never persist in runtime/store/global
 * caches. Cache only reverse membership, not plans, receipts or verdicts; every
 * direct proof freshly verifies all siblings. New operations get new inventories.
 * This is a cooperating-filesystem snapshot, not an atomic capture/fact snapshot.
 */
export class CaptureEligibilityReader {
  private associations?: Promise<CaptureAssociations>
  private readonly imports: WalletImportReader | undefined
  constructor(private readonly walletDir: string | undefined) {
    this.imports = walletDir ? new WalletImportReader(walletDir) : undefined
  }

  async inspect(
    content: string,
    kind: 'turn' | 'archive',
    expectedRelativePath?: string,
  ): Promise<CaptureEligibility> {
    if (Buffer.byteLength(content) > MAX_CAPTURE_OUTPUT_BYTES) return invalid
    if (!validRelativePath(kind, expectedRelativePath)) return invalid
    const fields = metadata(content)
    if (!fields) return invalid
    const declared = Object.hasOwn(fields, 'captureLedger')
    if (declared && fields.captureLedger !== '1') return invalid
    // Explicit compatibility for injected/unowned legacy backends. It cannot
    // claim canonical verification and never admits a declared ledger body.
    if (!this.walletDir)
      return declared ? unknown : { status: 'legacy', policy: 'unowned-compatibility' }
    const imports = await this.imports?.inspect()
    if (!imports || imports.status === 'unknown')
      return { status: 'unknown', reason: 'import_evidence_unavailable' }
    if (imports.status === 'imported-held') {
      // Membership is checked by ID OR path before any native/legacy fallback.
      const matches = imports.members.filter(
        (m) => m.kind === kind && (m.id === fields.id || m.path === expectedRelativePath),
      )
      if (matches.length !== 1) return { status: 'unknown', reason: 'import_source_unbound' }
      const member = matches[0]
      if (imports.nativeEvidence) return { status: 'unknown', reason: 'import_native_collision' }
      if (
        member.id !== fields.id ||
        (expectedRelativePath !== undefined && member.path !== expectedRelativePath) ||
        (fields.eventId !== undefined && fields.eventId !== member.eventId) ||
        Buffer.byteLength(content) !== member.bytes ||
        createHash('sha256').update(content).digest('hex') !== member.sha256 ||
        !member.retained
      )
        return invalid
      return {
        status: 'imported-held',
        reason: 'import_review_required',
        originKey: member.originKey,
        catalogRevision: imports.catalog.importCatalogRevision,
        authority: 'none',
        review: 'required',
        processing: 'held-import-history',
      }
    }
    const result = declared
      ? await this.committed(content, kind, fields, expectedRelativePath)
      : await this.legacy(fields, expectedRelativePath)
    // Bind negative evidence across the awaited native read; later disappearance
    // after any observed import evidence cannot reopen compatibility in this reader.
    const after = await this.imports?.inspect()
    return after?.status === 'absent' && after.revision === imports.revision
      ? result
      : { status: 'unknown', reason: 'import_evidence_changed' }
  }

  private async legacy(
    fields: Record<string, unknown>,
    expectedRelativePath?: string,
  ): Promise<CaptureEligibility> {
    if (!this.walletDir) return unknown
    // Canonical event identity alone also witnesses a plan or an orphan marker.
    if (typeof fields.eventId === 'string') {
      const plan = await readCapturePlan(this.walletDir, fields.eventId)
      if (!plan.ok) return unknown
      if (plan.value) return invalid // a validated plan always requires the marker field
      const receipt = await readCommittedCapture(this.walletDir, fields.eventId)
      if (!receipt.ok) return unknown
      if (receipt.value) return invalid
    }
    this.associations ??= inspectCaptureAssociations(this.walletDir)
    const witnesses = await this.associations
    if (
      (typeof fields.id === 'string' && witnesses.ids.has(fields.id)) ||
      (expectedRelativePath !== undefined && witnesses.paths.has(expectedRelativePath))
    )
      return invalid
    if (
      !witnesses.complete ||
      witnesses.revision !== (await captureAssociationRevision(this.walletDir))
    )
      return unknown
    return { status: 'legacy', policy: 'bounded-negative-inventory' }
  }

  private async committed(
    content: string,
    kind: 'turn' | 'archive',
    fields: Record<string, unknown>,
    expectedRelativePath?: string,
  ): Promise<CaptureEligibility> {
    if (!this.walletDir || typeof fields.eventId !== 'string' || typeof fields.id !== 'string')
      return invalid
    const result = await readCommittedCapture(this.walletDir, fields.eventId)
    if (!result.ok) return { status: 'ineligible', reason: 'capture_commit_unverifiable' }
    if (!result.value) return { status: 'ineligible', reason: 'capture_incomplete' }
    const sha256 = createHash('sha256').update(content).digest('hex')
    const bytes = Buffer.byteLength(content)
    const match = result.value.plan.outputs.some(
      (output) =>
        output.kind === kind &&
        output.id === fields.id &&
        output.sha256 === sha256 &&
        output.bytes === bytes &&
        (expectedRelativePath === undefined || output.path === expectedRelativePath),
    )
    return match ? { status: 'committed', receipt: result.value } : invalid
  }
}
