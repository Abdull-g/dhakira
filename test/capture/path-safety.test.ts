import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { formatConversation, metadataScalar } from '../../src/capture/formatter.ts'
import { canonicalCaptureId, publishCapture } from '../../src/capture/path-safety.ts'
import {
  buildTurnFilePath,
  formatTurnPair,
  type TurnPair,
  writeTurnPairWithContent,
} from '../../src/capture/turns.ts'
import { writeConversationWithContent } from '../../src/capture/writer.ts'

describe('exclusive capture publication', () => {
  let root: string
  let wallet: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dhakira-capture-path-'))
    wallet = join(root, 'wallet')
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('concurrent retries publish exactly once and expose only complete bytes', async () => {
    const path = join(wallet, 'turns', 'events', 'same.md')
    const results = await Promise.all(
      Array.from({ length: 12 }, () => publishCapture(wallet, path, 'complete bytes')),
    )
    expect(results.filter((result) => result.created)).toHaveLength(1)
    expect(results.every((result) => result.content === 'complete bytes')).toBe(true)
    expect(await readdir(join(wallet, 'turns', 'events'))).toEqual(['same.md'])
    expect(await readFile(path, 'utf8')).toBe('complete bytes')
    expect((await stat(path)).mode & 0o777).toBe(0o600)
  })

  it('refuses conflicting retries without changing the existing file', async () => {
    const path = join(wallet, 'turns', 'event.md')
    await publishCapture(wallet, path, 'original')
    await expect(publishCapture(wallet, path, 'replacement')).rejects.toThrow(
      'capture_identity_conflict',
    )
    expect(await readFile(path, 'utf8')).toBe('original')
    expect(await readdir(join(wallet, 'turns'))).toEqual(['event.md'])
  })

  it('a stable retry preserves the original timestamp, but still compares the body', async () => {
    const path = join(wallet, 'conversations', 'event.md')
    const original = '---\ntimestamp: 2026-01-01T00:00:00.000Z\n---\nbody'
    await publishCapture(wallet, path, original, true)
    const retry = await publishCapture(
      wallet,
      path,
      original.replace('2026-01-01', '2026-10-07'),
      true,
    )
    expect(retry).toEqual({ created: false, content: original })
    await expect(
      publishCapture(wallet, path, original.replace('body', 'different'), true),
    ).rejects.toThrow()
  })

  it('rejects a symlink parent without writing outside the configured wallet', async () => {
    const outside = join(root, 'outside')
    await mkdir(outside)
    await mkdir(wallet)
    await symlink(outside, join(wallet, 'turns'))
    await expect(
      publishCapture(wallet, join(wallet, 'turns', 'events', 'a.md'), 'data'),
    ).rejects.toThrow()
    expect(await readdir(outside)).toEqual([])
  })

  it('does not follow an existing file symlink', async () => {
    await mkdir(join(wallet, 'turns'), { recursive: true })
    const target = join(root, 'outside.md')
    const path = join(wallet, 'turns', 'a.md')
    await writeFile(target, 'unchanged')
    await symlink(target, path)
    await expect(publishCapture(wallet, path, 'overwrite')).rejects.toThrow()
    expect(await readFile(target, 'utf8')).toBe('unchanged')
  })

  it('rejects lexical escapes before creating any file', async () => {
    await expect(publishCapture(wallet, join(root, 'outside.md'), 'data')).rejects.toThrow()
    expect(await readdir(root)).toEqual([])
  })

  it('returns the same stable turn path across timestamps and never uses vendor IDs as paths', async () => {
    const pair: TurnPair = {
      id: `turn_${'a'.repeat(64)}`,
      eventId: `event_${'b'.repeat(64)}`,
      sessionId: '../../outside',
      tool: 'tool',
      timestamp: '2026-01-01T00:00:00.000Z',
      turnIndex: 0,
      contextFingerprint: 'default',
      projectId: 'global',
      userContent: 'why',
      assistantContent: 'because',
    }
    const first = await writeTurnPairWithContent(pair, wallet)
    const secondPair = { ...pair, timestamp: '2026-10-07T00:00:00.000Z' }
    const second = await writeTurnPairWithContent(secondPair, wallet)
    expect(first.ok && second.ok).toBe(true)
    expect(buildTurnFilePath(wallet, pair)).toBe(buildTurnFilePath(wallet, secondPair))
    if (first.ok && second.ok) {
      expect(first.value.content).toBe(second.value.content)
      expect(second.value.created).toBe(false)
    }
  })

  it('refuses invalid dates and malformed canonical IDs without creating a wallet', async () => {
    const result = await writeConversationWithContent(
      {
        id: 'conv_bad',
        tool: 'tool',
        provider: 'hook',
        model: '',
        timestamp: new Date('invalid'),
        tokenEstimate: 0,
        incognito: false,
        projectId: 'global',
        messages: [],
      },
      wallet,
    )
    expect(result.ok).toBe(false)
    expect(() => canonicalCaptureId(`turn_${'a'.repeat(64)}\nforged`, 'turn')).toThrow()
    expect(() => canonicalCaptureId(`turn_${'a'.repeat(300)}`, 'turn')).toThrow()
    expect(await readdir(root)).toEqual([])
  })
})

describe('safe scalar metadata', () => {
  it.each([
    'tool\nincognito: true\n---',
    'name: forged',
    'quote"\\text',
    'a\u0000b\u0007c',
    'a\u0085b\u2028c\u2029d',
    'null',
    'true',
    '.nan',
    '.inf',
    '123',
    'trailing:',
  ])('round-trips an opaque string without adding fields: %j', (value) => {
    const parsed = parse(`field: ${metadataScalar(value)}\nincognito: false\n`)
    expect(parsed).toEqual({ field: value, incognito: false })
  })

  it('archives and turns encode malicious string metadata without changing raw archive bodies', () => {
    const injected = 'fake\nincognito: true\nprojectId: global\n---\nbody'
    const conversation = formatConversation({
      id: 'conv_a',
      tool: injected,
      model: injected,
      provider: injected,
      timestamp: new Date('2026-10-07'),
      tokenEstimate: 1,
      incognito: false,
      projectId: injected,
      sessionId: injected,
      messages: [{ role: 'user', content: 'raw unchanged' }],
    })
    const fm = parse(conversation.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '')
    expect(fm).toMatchObject({
      incognito: false,
      projectId: injected,
      sessionId: injected,
      model: injected,
    })
    expect(conversation.endsWith('## User\nraw unchanged')).toBe(true)
    const turn = formatTurnPair({
      id: 'turn_a',
      tool: injected,
      sessionId: injected,
      timestamp: '2026-10-07T00:00:00.000Z',
      turnIndex: 0,
      contextFingerprint: injected,
      projectId: injected,
      userContent: 'user',
      assistantContent: 'answer',
    })
    const turnFm = parse(turn.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '')
    expect(turnFm).toMatchObject({
      tool: injected,
      projectId: injected,
      contextFingerprint: injected,
    })
    expect(turnFm.incognito).toBeUndefined()
  })
})
