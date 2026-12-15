// Canonical fact records, not search-index slugs, authorize fact mutations.
import { readdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { stringify } from 'yaml'

import type { FactAuthorization } from '../extraction/types.js'
import { atomicWriteContained, containedPath, readContainedText } from '../utils/atomic-file.js'
import {
  assertFactId,
  type CanonicalFact,
  optionalDate,
  parseCanonicalFact,
} from './canonical-record-codecs.js'
import { withWalletWriteLock } from './wallet-lock.js'

export {
  assertFactId,
  type CanonicalFact,
  factVersion,
  parseCanonicalFact,
} from './canonical-record-codecs.js'

export function authorizeFact(fact: CanonicalFact): FactAuthorization {
  return { id: fact.id, projectId: fact.projectId, version: fact.version }
}

/** Compatibility alias. Whole outer operations should use withWalletWriteLock too. */
export async function serializeFactMutation<T>(
  walletDir: string,
  work: () => Promise<T>,
): Promise<T> {
  return withWalletWriteLock(walletDir, work)
}

function withMetadata(record: CanonicalFact, fields: Record<string, unknown>): string {
  const match = record.content.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/)
  if (!match) throw new Error('Invalid fact frontmatter')
  return (
    '---\n' +
    stringify({ ...record.metadata, ...fields }, { lineWidth: 0 }) +
    '---\n' +
    record.content.slice(match[0].length)
  )
}

/** Stateful only for wallet identity and an injectable clock; files are the authority. */
export class FactRepository {
  constructor(
    readonly walletDir: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async read(id: string): Promise<CanonicalFact | null> {
    assertFactId(id)
    const content = await readContainedText(this.walletDir, `memories/${id}.md`)
    return content === null ? null : parseCanonicalFact(id, content, this.now())
  }

  async list(): Promise<CanonicalFact[]> {
    let files: string[]
    try {
      // The final dummy name is only a path validator; it is never opened/created.
      const path = await containedPath(this.walletDir, 'memories/.repository-scan')
      files = await readdir(dirname(path))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const facts: CanonicalFact[] = []
    for (const name of files.filter((f) => f.endsWith('.md')).sort()) {
      const fact = await this.read(name.slice(0, -3))
      if (fact) facts.push(fact)
    }
    return facts
  }

  async listActive(projectId: string): Promise<CanonicalFact[]> {
    return (await this.list()).filter((fact) => fact.active && fact.projectId === projectId)
  }

  async validate(target: FactAuthorization, projectId: string): Promise<CanonicalFact> {
    if (!target || target.projectId !== projectId) throw new Error('Unauthorized fact scope')
    const fact = await this.read(target.id)
    if (!fact || !fact.active || fact.projectId !== projectId || fact.version !== target.version) {
      throw new Error('Stale, inactive or unauthorized fact target')
    }
    return fact
  }

  /** Exclusive publication, with byte-exact idempotency for an already-published plan. */
  async create(id: string, content: string): Promise<void> {
    await serializeFactMutation(this.walletDir, () => this.createUnlocked(id, content))
  }

  private async createUnlocked(id: string, content: string): Promise<void> {
    parseCanonicalFact(id, content, this.now())
    const existing = await this.read(id)
    if (existing) {
      if (existing.content !== content) throw new Error('Fact ID collision or replay mismatch')
      return
    }
    await atomicWriteContained(this.walletDir, `memories/${id}.md`, content, {
      exclusive: true,
    })
  }

  /** Replacement-first, replayable supersession; never a multi-file transaction. */
  async supersede(
    target: FactAuthorization,
    projectId: string,
    replacementId: string,
    replacementContent: string,
    operationId: string,
  ): Promise<void> {
    await serializeFactMutation(this.walletDir, async () => {
      const replacement = parseCanonicalFact(replacementId, replacementContent, this.now())
      if (
        replacement.projectId !== projectId ||
        replacement.id === target?.id ||
        replacement.metadata.operationId !== operationId
      ) {
        throw new Error('Invalid replacement plan')
      }
      const current = await this.read(target.id)
      const alreadyRetired =
        current?.projectId === projectId &&
        target.projectId === projectId &&
        current.metadata.retiredByOperation === operationId &&
        current.metadata.retiredFromVersion === target.version &&
        current.metadata.supersededBy === replacementId &&
        !!optionalDate(current.metadata.invalidatedAt)
      if (!alreadyRetired) {
        if (!replacement.active)
          throw new Error('Replacement expired before supersession completed')
        await this.validate(target, projectId)
      }
      await this.createUnlocked(replacementId, replacementContent)
      if (alreadyRetired) return
      // Replacement publication may have taken time; recheck before retirement.
      const authorized = await this.validate(target, projectId)
      await atomicWriteContained(
        this.walletDir,
        `memories/${target.id}.md`,
        withMetadata(authorized, {
          invalidatedAt: this.now().toISOString(),
          supersededBy: replacementId,
          retiredByOperation: operationId,
          retiredFromVersion: target.version,
        }),
      )
    })
  }

  /** Trusted lifecycle adapter only, not a model authorization API. */
  async stamp(id: string, field: 'invalidatedAt' | 'forgottenAt'): Promise<void> {
    await serializeFactMutation(this.walletDir, async () => {
      const record = await this.read(id)
      if (!record) throw new Error('Fact not found')
      if (optionalDate(record.metadata[field])) return
      await atomicWriteContained(
        this.walletDir,
        `memories/${id}.md`,
        withMetadata(record, { [field]: this.now().toISOString() }),
      )
    })
  }
}
