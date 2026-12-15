// Canonical automatic provenance is coarse batch membership, never semantic evidence.
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { readCommittedCapture } from '../capture/commit.js'
import type { SessionFile } from '../extraction/session-reconstructor.js'
import { containedPath } from '../utils/atomic-file.js'
import {
  AUTOMATIC_LINEAGE_LIMITS,
  type AutomaticLineage,
  lineageFail,
  parseAutomaticLineage,
} from './canonical-processing-codecs.js'

export {
  AUTOMATIC_LINEAGE_LIMITS,
  type AutomaticDependency,
  type AutomaticFactLineage,
  type AutomaticFence,
  type AutomaticLineage,
  AutomaticLineageError,
  type AutomaticSource,
  automaticFactLineage,
  automaticFencePath,
  automaticJournalPath,
  automaticSources,
  boundLineageJournal,
  completedLineage,
  type LineageJournal,
  lineageFail,
  lineageHash,
  lineageId,
  lineageObject,
  matchesAutomaticFactLineage,
  parseAutomaticFactLineage,
  parseAutomaticFence,
  parseAutomaticLineage,
  pendingAutomaticFence,
  sameAutomaticFenceIdentity,
  withAutomaticFactLineage,
} from './canonical-processing-codecs.js'

/** Recheck completed receipt, exact outputs and scope before freezing, not guessed IDs. */
export async function freezeAutomaticLineage(
  walletDir: string,
  session: SessionFile,
  projectId: string,
): Promise<AutomaticLineage> {
  const lineage = parseAutomaticLineage({
    schemaVersion: 1,
    precision: 'batch-input',
    provenanceStatus: session.provenanceStatus ?? 'legacy',
    captureSources: session.captureSources ?? [],
  })
  for (const source of lineage.captureSources) {
    const committed = await readCommittedCapture(walletDir, source.eventId)
    if (!committed.ok || !committed.value) lineageFail('automatic_capture_unavailable')
    const { plan, planHash } = committed.value
    const archive = plan.outputs.find((output) => output.kind === 'archive')
    const actual = plan.outputs
      .filter((output) => output.kind === 'turn')
      .map(({ id, path, sha256 }) => ({ id, path, sha256 }))
    if (
      plan.projectId !== projectId ||
      !plan.intent.extract ||
      planHash !== source.planHash ||
      archive?.id !== source.archiveId ||
      JSON.stringify(actual) !== JSON.stringify(source.turns)
    )
      lineageFail('automatic_capture_mismatch')
  }
  return lineage
}
/** Shared per-projection I/O caps. Failed reads consume budget; never scan the wallet. */
export class AutomaticReadBudget {
  bytes = 0
  records = 0
  private readonly texts = new Map<string, string | null>()
  async read(walletDir: string, path: string): Promise<string | null> {
    if (this.texts.has(path)) return this.texts.get(path) ?? null
    if (++this.records > AUTOMATIC_LINEAGE_LIMITS.readRecords)
      lineageFail('automatic_lineage_capacity')
    try {
      const full = await containedPath(walletDir, path)
      const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW)
      let raw: string
      try {
        const info = await handle.stat()
        if (
          !info.isFile() ||
          info.size > AUTOMATIC_LINEAGE_LIMITS.recordBytes ||
          this.bytes + info.size > AUTOMATIC_LINEAGE_LIMITS.readBytes
        )
          lineageFail('automatic_lineage_capacity')
        const bytes = await handle.readFile()
        this.bytes += bytes.length
        if (
          bytes.length > AUTOMATIC_LINEAGE_LIMITS.recordBytes ||
          this.bytes > AUTOMATIC_LINEAGE_LIMITS.readBytes
        )
          lineageFail('automatic_lineage_capacity')
        // Replacement decoding must not turn corrupt bytes into a matching capture hash.
        raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
      } finally {
        await handle.close()
      }
      this.texts.set(path, raw)
      return raw
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      this.texts.set(path, null)
      return null
    }
  }
}
