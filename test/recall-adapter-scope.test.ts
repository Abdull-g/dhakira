import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { resolveHttpRecallScope } from '../src/dashboard/recall-delivery.ts'
import { resolveIngestProjectId } from '../src/ingest.ts'
import { gatherProxyRecallScope, resolveProjectScope } from '../src/proxy/recall-adapter.ts'
import type { NormalizedRequest } from '../src/proxy/types.ts'

it.each([
  [{ explicitTag: 'Payments App' }, 'explicit:payments-app', 'explicit'],
  [{ explicitTag: 'git:github.com/acme/repo' }, 'git:github.com/acme/repo', 'explicit'],
  [{ explicitTag: 'fp:abc' }, 'fp:abc', 'explicit'],
  [{ explicitTag: 'global', cwd: '/tmp/ignored' }, 'global', 'unknown'],
  [{ gitRemote: 'git@github.com:Acme/Repo.git' }, 'git:github.com/acme/repo', 'git'],
  [{ fingerprint: 'abc' }, 'fp:abc', 'fingerprint'],
  [{}, 'global', 'unknown'],
] as const)('scope evidence follows resolver, not prefix: %j', (signals, id, source) => {
  expect(resolveProjectScope(signals)).toEqual({ projectId: id, projectSource: source })
})
it('folder/git evidence and HTTP identities match the ingest ladder', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'adapter-scope-'))
  try {
    expect((await resolveHttpRecallScope({ cwd }))?.projectSource).toBe('folder')
    await mkdir(join(cwd, '.git'))
    await writeFile(
      join(cwd, '.git', 'config'),
      '[remote "origin"]\nurl = https://github.com/Acme/Scope.git\n',
    )
    for (const projectId of [
      undefined,
      'My Project',
      'git:github.com/acme/scope',
      'folder:abc',
      'fp:abc',
      'global',
    ]) {
      const input = { projectId, cwd }
      const scope = await resolveHttpRecallScope(input)
      expect(scope?.projectId).toBe(await resolveIngestProjectId(input))
      expect(scope?.projectSource).toBe(
        projectId ? (projectId === 'global' ? 'unknown' : 'explicit') : 'git',
      )
    }
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})
it('proxy gathers signals once, retains matched tool and never mints a native session', async () => {
  const request = {
    id: 'not-a-session',
    tool: 'codex',
    systemPrompt: null,
    messages: [],
    rawHeaders: { 'x-dhakira-project': 'My Project' },
  } as unknown as NormalizedRequest
  const first = await gatherProxyRecallScope(request)
  request.rawHeaders['x-dhakira-project'] = 'different'
  expect(await gatherProxyRecallScope(request)).toBe(first)
  expect(first).toEqual({
    projectId: 'explicit:my-project',
    projectSource: 'explicit',
    tool: 'codex',
    nativeSessionId: null,
  })
})
it.each([
  { tool: {} },
  { tool: '../codex' },
  { tool: '' },
  { tool: 'a'.repeat(129) },
  { tool: ' Codex ' },
  { tool: 'codex ' },
  { tool: '.codex' },
  { tool: '_codex' },
  { tool: '-codex' },
  { tool: null },
  { tool: 42 },
  { tool: 'codex', sessionId: '' },
  { tool: 'codex', sessionId: '   ' },
  { sessionId: 12 },
  { sessionId: 'native' },
  { tool: 'codex', sessionId: '../native' },
  { cwd: 42 },
  { projectId: [] },
  { cwd: 'bad\u0000path' },
])('rejects invalid supplied metadata: %j', async (input) => {
  expect(await resolveHttpRecallScope(input)).toBeNull()
})
it('preserves exact tool and deliberate native session normalization without inventing metadata', async () => {
  expect(
    await resolveHttpRecallScope({
      projectId: 'Adapter',
      tool: 'CODEX',
      sessionId: ' native-safe ',
    }),
  ).toEqual({
    projectId: 'explicit:adapter',
    projectSource: 'explicit',
    tool: 'CODEX',
    nativeSessionId: 'native-safe',
  })
  expect(await resolveHttpRecallScope({})).toEqual({
    projectId: 'global',
    projectSource: 'unknown',
    tool: null,
    nativeSessionId: null,
  })
})

it.each([
  'codex',
  'CODEX',
  'vendor.tool',
  'A',
  '0',
  'a'.repeat(64),
  'a'.repeat(65),
  'a'.repeat(127),
  'a'.repeat(128),
])('preserves established exact tool identity: %s', async (tool) => {
  for (const sessionId of [undefined, ' native-safe ']) {
    expect(await resolveHttpRecallScope({ projectId: 'Adapter', tool, sessionId })).toEqual({
      projectId: 'explicit:adapter',
      projectSource: 'explicit',
      tool,
      nativeSessionId: sessionId === undefined ? null : 'native-safe',
    })
  }
})

it.each([
  'git:broken',
  ' git:broken ',
  'explicit:',
  'explicit:a//b',
  'folder:..',
  'fp:',
  'a'.repeat(513),
  'explicit:' + 'a'.repeat(504),
  ...[0, 1, 31, 127, 128, 133, 159, 0x2028, 0x2029].map((code) => `x${String.fromCharCode(code)}y`),
  ...[0, 31, 127, 133, 159, 0x2028, 0x2029].map((code) => String.fromCharCode(code)),
])('invalid supplied project cannot become an alias or cwd fallback: %j', async (projectId) => {
  expect(
    await resolveHttpRecallScope({ projectId, cwd: '/unused/project', tool: 'codex' }),
  ).toBeNull()
})

it('keeps valid human/canonical/global/empty project precedence and exact provenance', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'adapter-project-contract-'))
  try {
    await mkdir(join(cwd, '.git'))
    await writeFile(
      join(cwd, '.git', 'config'),
      '[remote "origin"]\nurl = https://github.com/Acme/Scope.git\n',
    )
    const cases = [
      [undefined, 'git:github.com/acme/scope', 'git'],
      ['', 'git:github.com/acme/scope', 'git'],
      ['   ', 'git:github.com/acme/scope', 'git'],
      ['global', 'global', 'unknown'],
      [' global ', 'global', 'unknown'],
      ['My Project', 'explicit:my-project', 'explicit'],
      [' Git Broken ', 'explicit:git-broken', 'explicit'],
      ['explicit:git-broken', 'explicit:git-broken', 'explicit'],
      [' git:github.com/acme/scope ', 'git:github.com/acme/scope', 'explicit'],
      ['folder:abc', 'folder:abc', 'explicit'],
      ['fp:abc', 'fp:abc', 'explicit'],
      ['explicit:' + 'a'.repeat(503), 'explicit:' + 'a'.repeat(503), 'explicit'],
      [' '.repeat(12) + 'a'.repeat(500), 'explicit:' + 'a'.repeat(500), 'explicit'],
      [' '.repeat(512), 'git:github.com/acme/scope', 'git'],
    ] as const
    for (const [projectId, expectedId, projectSource] of cases) {
      const input = { projectId, cwd }
      expect(await resolveHttpRecallScope(input)).toEqual({
        projectId: expectedId,
        projectSource,
        tool: null,
        nativeSessionId: null,
      })
      expect(await resolveIngestProjectId(input)).toBe(expectedId)
    }
    expect(await resolveHttpRecallScope({ projectId: '' })).toEqual({
      projectId: 'global',
      projectSource: 'unknown',
      tool: null,
      nativeSessionId: null,
    })
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})
