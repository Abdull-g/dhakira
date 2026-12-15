import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  buildMemoryContent,
  invalidateMemoryFile,
  writeMemoryFile,
} from '../../src/extraction/runner.js'
import type { MemoryRecord } from '../../src/extraction/types.js'
import {
  authorizeFact,
  FactRepository,
  parseCanonicalFact,
} from '../../src/store/fact-repository.js'

function memory(id = 'mem_old', changes: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id,
    text: 'Lives in Riyadh',
    category: 'IDENTITY',
    confidence: 'HIGH',
    salienceScore: 0.9,
    salienceTier: 'core',
    source: 'conv_a',
    projectId: 'tag:a',
    createdAt: new Date('2026-01-01'),
    validFrom: new Date('2026-01-01'),
    invalidatedAt: null,
    expiresAt: null,
    ...changes,
  }
}
let wallet: string
let outside: string
let repository: FactRepository
beforeEach(async () => {
  wallet = await mkdtemp(join(tmpdir(), 'facts-'))
  outside = await mkdtemp(join(tmpdir(), 'facts-outside-'))
  repository = new FactRepository(wallet)
})
afterEach(async () => {
  await rm(wallet, { recursive: true, force: true })
  await rm(outside, { recursive: true, force: true })
})

describe('canonical active facts', () => {
  it('filters by exact scope and lifecycle, preserving legacy durable standard policy', async () => {
    await writeMemoryFile(wallet, memory('mem_a'))
    await writeMemoryFile(wallet, memory('mem_b', { projectId: 'tag:b' }))
    await writeMemoryFile(wallet, memory('mem_global', { projectId: 'global' }))
    await writeMemoryFile(wallet, memory('mem_invalid', { invalidatedAt: new Date('2026-01-02') }))
    await writeMemoryFile(wallet, memory('mem_forgotten', { forgottenAt: new Date('2026-01-02') }))
    await writeMemoryFile(
      wallet,
      memory('mem_expired', { salienceTier: 'trivia', expiresAt: new Date('2020-01-01') }),
    )
    await writeMemoryFile(
      wallet,
      memory('mem_standard', { salienceTier: 'standard', expiresAt: new Date('2020-01-01') }),
    )
    expect((await repository.listActive('tag:a')).map((r) => r.id)).toEqual([
      'mem_a',
      'mem_standard',
    ])
    expect((await repository.listActive('global')).map((r) => r.id)).toEqual(['mem_global'])
  })
  it('does not trust mismatched or duplicate frontmatter IDs', async () => {
    await mkdir(join(wallet, 'memories'))
    await writeFile(join(wallet, 'memories/mem_old.md'), buildMemoryContent(memory('mem_else')))
    await expect(repository.read('mem_old')).rejects.toThrow(/ID/)
    expect(() =>
      parseCanonicalFact('mem_old', '---\nid: mem_old\nid: mem_else\n---\nbody'),
    ).toThrow()
  })
  it('refuses malformed lifecycle values rather than treating them as active', () => {
    expect(() =>
      parseCanonicalFact('mem_old', '---\nid: mem_old\ninvalidatedAt: not-a-date\n---\nbody'),
    ).toThrow()
  })
  it('never overwrites a colliding ID but permits exact replay', async () => {
    const record = memory()
    await writeMemoryFile(wallet, record)
    await writeMemoryFile(wallet, record)
    await expect(
      writeMemoryFile(wallet, { ...record, text: 'Changed unrelated claim' }),
    ).rejects.toThrow(/collision/)
    expect((await repository.read(record.id))?.text).toBe(record.text)
  })
  it('serializes concurrent exclusive creates in one process', async () => {
    const results = await Promise.allSettled([
      writeMemoryFile(wallet, memory()),
      writeMemoryFile(wallet, memory('mem_old', { text: 'Other claim' })),
    ])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1)
  })
})

describe('filesystem containment', () => {
  it.each([
    '../outside',
    '/tmp/mem',
    'mem/other',
    '..',
    'mem.md',
    'mem\\other',
    'a\0b',
  ])('rejects invalid ID %s before writing', async (id) => {
    await expect(invalidateMemoryFile(wallet, id)).rejects.toThrow(/ID/)
  })
  it('rejects a symlink memory file and preserves its external target', async () => {
    const content = buildMemoryContent(memory())
    await writeFile(join(outside, 'target.md'), content)
    await mkdir(join(wallet, 'memories'))
    await symlink(join(outside, 'target.md'), join(wallet, 'memories/mem_old.md'))
    await expect(invalidateMemoryFile(wallet, 'mem_old')).rejects.toThrow(/Unsafe/)
    await expect(repository.listActive('tag:a')).rejects.toThrow(/Unsafe/)
    expect(await readFile(join(outside, 'target.md'), 'utf8')).toBe(content)
  })
  it('rejects a symlink memories directory on read and write', async () => {
    await symlink(outside, join(wallet, 'memories'))
    await expect(writeMemoryFile(wallet, memory())).rejects.toThrow(/Unsafe/)
    await expect(repository.listActive('tag:a')).rejects.toThrow(/Unsafe/)
  })
  it('rejects a symlink wallet root', async () => {
    await symlink(outside, join(wallet, 'alias'))
    await expect(writeMemoryFile(join(wallet, 'alias'), memory())).rejects.toThrow(/Unsafe/)
  })
  it('stamps only frontmatter, leaving body lifecycle-like text untouched', async () => {
    await writeMemoryFile(wallet, memory('mem_old', { text: 'Body\n---\ninvalidatedAt: null' }))
    await invalidateMemoryFile(wallet, 'mem_old')
    expect((await repository.read('mem_old'))?.text).toBe('Body\n---\ninvalidatedAt: null')
  })
})

describe('versioned authorized supersession', () => {
  it.each([
    'wrong-scope',
    'modified',
    'retired',
  ])('rejects a %s target without a replacement', async (mode) => {
    await writeMemoryFile(wallet, memory())
    const target = authorizeFact((await repository.read('mem_old'))!)
    if (mode === 'modified')
      await writeFile(
        join(wallet, 'memories/mem_old.md'),
        buildMemoryContent(memory('mem_old', { text: 'Edited by owner' })),
      )
    if (mode === 'retired') await invalidateMemoryFile(wallet, 'mem_old')
    const scope = mode === 'wrong-scope' ? 'tag:b' : 'tag:a'
    await expect(
      repository.supersede(
        target,
        scope,
        'mem_new',
        buildMemoryContent(
          memory('mem_new', { projectId: scope, operationId: 'op', text: 'Lives in Jeddah' }),
        ),
        'op',
      ),
    ).rejects.toThrow()
    expect(await repository.read('mem_new')).toBeNull()
  })
  it('saves the replacement, records lineage, and replays retirement exactly once', async () => {
    await writeMemoryFile(wallet, memory())
    const target = authorizeFact((await repository.read('mem_old'))!)
    const replacement = buildMemoryContent(
      memory('mem_new', { text: 'Lives in Jeddah', operationId: 'op', supersedes: 'mem_old' }),
    )
    await repository.supersede(target, 'tag:a', 'mem_new', replacement, 'op')
    const old = (await repository.read('mem_old'))!
    expect(old.active).toBe(false)
    expect(old.metadata.supersededBy).toBe('mem_new')
    expect((await repository.listActive('tag:a')).map((r) => r.id)).toEqual(['mem_new'])
    await repository.supersede(target, 'tag:a', 'mem_new', replacement, 'op')
    expect((await repository.read('mem_old'))?.content).toBe(old.content)
  })
})
