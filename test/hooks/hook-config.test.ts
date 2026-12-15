import {
  link,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { parse, stringify } from 'smol-toml'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  mergeClaudeHooks,
  mergeCodexHooks,
  removeClaudeHooks,
  removeCodexHooks,
} from '../../src/hooks/hook-config.ts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, unlink: vi.fn(fs.unlink) }
})

const HOOK_PATH = '/opt/dhakira/dist/hooks/dhakira-hook.mjs'
const tempDirs: string[] = []

async function tempFile(name: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dhakira-hook-config-'))
  tempDirs.push(dir)
  return join(dir, name)
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function codexConfig(raw: string): Record<string, unknown> {
  return parse(raw) as Record<string, unknown>
}

function codexEvent(root: Record<string, unknown>, event: string): Array<Record<string, unknown>> {
  const hooks = root.hooks as Record<string, unknown>
  return hooks[event] as Array<Record<string, unknown>>
}

function dhakiraCount(root: Record<string, unknown>, event: string): number {
  return codexEvent(root, event).filter((group) => {
    const handlers = group.hooks as Array<Record<string, unknown>>
    return handlers.some(
      (handler) =>
        typeof handler.command === 'string' && handler.command.includes('dhakira-hook.mjs'),
    )
  }).length
}

type ConfigAction = (path: string) => Promise<void>

async function expectBackupAndAbort(
  filename: string,
  raw: string,
  action: ConfigAction,
): Promise<void> {
  const path = await tempFile(filename)
  await writeFile(path, raw, 'utf8')

  const caught = await action(path).then(
    () => null,
    (error: unknown) => error,
  )
  expect(caught).toBeInstanceOf(Error)
  const message = caught instanceof Error ? caught.message : String(caught)
  expect(message).toContain('No changes were made.')
  expect(await readFile(path, 'utf8')).toBe(raw)

  const backupPrefix = `${basename(path)}.dhakira-backup-`
  const backups = (await readdir(dirname(path))).filter((name) => name.startsWith(backupPrefix))
  expect(backups).toHaveLength(1)
  const backupName = backups[0]
  expect(backupName).toBeDefined()
  if (!backupName) return

  const backupPath = join(dirname(path), backupName)
  expect(message).toContain(backupPath)
  expect(await readFile(backupPath, 'utf8')).toBe(raw)
  expect((await stat(backupPath)).mode & 0o777).toBe((await stat(path)).mode & 0o777)
}

describe('Codex hook config', () => {
  it('is idempotent and emits the accepted nested hooks TOML shape', async () => {
    const path = await tempFile('config.toml')

    await mergeCodexHooks(HOOK_PATH, path)
    await mergeCodexHooks(HOOK_PATH, path)

    const raw = await readFile(path, 'utf8')
    const root = codexConfig(raw)
    expect(dhakiraCount(root, 'UserPromptSubmit')).toBe(1)
    expect(dhakiraCount(root, 'Stop')).toBe(1)
    expect(raw).toContain('[[hooks.UserPromptSubmit]]')
    expect(raw).toContain('[[hooks.UserPromptSubmit.hooks]]')
    expect(raw).toContain('[[hooks.Stop]]')
    expect(raw).toContain('[[hooks.Stop.hooks]]')
  })

  it('round-trips existing top-level, features, plugins, and MCP config semantically', async () => {
    const path = await tempFile('config.toml')
    const original = `model = "gpt-5.6-sol"
model_reasoning_effort = "xhigh"

[features]
hooks = true
js_repl = false

[plugins."documents@runtime"]
enabled = true

[mcp_servers.node_repl]
command = "/usr/local/bin/node-repl"
args = ["--safe"]

[mcp_servers.node_repl.env]
CODEX_HOME = "/tmp/codex"
`
    await writeFile(path, original, 'utf8')
    const before = codexConfig(original)

    await mergeCodexHooks(HOOK_PATH, path)
    const connected = codexConfig(await readFile(path, 'utf8'))
    expect(connected.model).toBe('gpt-5.6-sol')
    expect(connected.features).toEqual(before.features)
    expect(connected.plugins).toEqual(before.plugins)
    expect(connected.mcp_servers).toEqual(before.mcp_servers)

    await removeCodexHooks(path)
    expect(codexConfig(await readFile(path, 'utf8'))).toEqual(before)
  })

  it('disconnect removes only Dhakira and preserves unrelated hooks', async () => {
    const path = await tempFile('config.toml')
    const original = `[[hooks.UserPromptSubmit]]
matcher = ""

[[hooks.UserPromptSubmit.hooks]]
type = "command"
command = "node /opt/other/prompt-hook.mjs"

[[hooks.Stop]]
matcher = ""

[[hooks.Stop.hooks]]
type = "command"
command = "node /opt/other/stop-hook.mjs"
timeout = 30
`
    await writeFile(path, original, 'utf8')

    await mergeCodexHooks(HOOK_PATH, path)
    await removeCodexHooks(path)

    const root = codexConfig(await readFile(path, 'utf8'))
    expect(root).toEqual(codexConfig(original))
    expect(JSON.stringify(root)).not.toContain('dhakira-hook.mjs')
  })

  it('disconnect prunes the hooks table when Dhakira was its only user', async () => {
    const path = await tempFile('config.toml')
    await mergeCodexHooks(HOOK_PATH, path)
    await removeCodexHooks(path)

    expect(codexConfig(await readFile(path, 'utf8'))).toEqual({})
  })
})

describe('Claude hook config regression', () => {
  it('keeps the established JSON merge/remove behavior through shared helpers', async () => {
    const path = await tempFile('settings.json')
    const original = {
      permissions: { allow: ['Read'] },
      hooks: {
        Stop: [
          {
            matcher: '',
            hooks: [{ type: 'command', command: 'node /opt/other/stop-hook.mjs' }],
          },
        ],
      },
    }
    await writeFile(path, `${JSON.stringify(original, null, 2)}\n`, 'utf8')

    await mergeClaudeHooks(HOOK_PATH, path)
    await mergeClaudeHooks(HOOK_PATH, path)
    const connected = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    expect(dhakiraCount(connected, 'UserPromptSubmit')).toBe(1)
    expect(dhakiraCount(connected, 'Stop')).toBe(1)

    await removeClaudeHooks(path)
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(original)
  })
})

describe('unparseable hook config protection', () => {
  it('backs up malformed JSON and aborts both connect and disconnect', async () => {
    const malformed = '{"permissions": {"allow": ["Read"]}'
    await expectBackupAndAbort('merge-settings.json', malformed, (path) =>
      mergeClaudeHooks(HOOK_PATH, path),
    )
    await expectBackupAndAbort('remove-settings.json', malformed, removeClaudeHooks)
  })

  it('backs up malformed TOML and aborts both connect and disconnect', async () => {
    const malformed = '[mcp_servers.example\ncommand = "node"'
    await expectBackupAndAbort('merge-config.toml', malformed, (path) =>
      mergeCodexHooks(HOOK_PATH, path),
    )
    await expectBackupAndAbort('remove-config.toml', malformed, removeCodexHooks)
  })

  it('treats empty-but-present files as unsafe for every write path', async () => {
    const cases: Array<[string, ConfigAction]> = [
      ['merge-empty-settings.json', (path) => mergeClaudeHooks(HOOK_PATH, path)],
      ['remove-empty-settings.json', removeClaudeHooks],
      ['merge-empty-config.toml', (path) => mergeCodexHooks(HOOK_PATH, path)],
      ['remove-empty-config.toml', removeCodexHooks],
    ]

    for (const [filename, action] of cases) {
      await expectBackupAndAbort(filename, '', action)
    }
  })
})

describe('installed hook lifecycle', () => {
  it('updates both historical commands, pins Node and leaves unrelated handlers alone', async () => {
    const path = await tempFile('settings.json')
    const unrelated = { type: 'command', command: 'echo dhakira-hook.mjs' }
    const other = { matcher: 'other', hooks: [unrelated] }
    const legacy = (event: string) => ({
      matcher: '',
      hooks: [
        {
          type: 'command',
          command: `node "/old/dist/hooks/dhakira-hook.mjs" ${event} 2>/dev/null`,
        },
      ],
    })
    const extra = { enabled: true }
    const hooks = {
      Stop: [legacy('Stop'), other],
      UserPromptSubmit: [legacy('UserPromptSubmit')],
      Extra: [extra],
    }
    await writeFile(path, JSON.stringify({ hooks }))
    await mergeClaudeHooks(HOOK_PATH, path)
    const next = JSON.parse(await readFile(path, 'utf8'))
    for (const event of ['Stop', 'UserPromptSubmit']) {
      const command = next.hooks[event][0].hooks[0].command
      expect(command).toContain(process.execPath)
      expect(command).toContain(HOOK_PATH)
      expect(command).not.toContain('/old/')
    }
    await removeClaudeHooks(path)
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
      hooks: { Stop: [other], Extra: [extra] },
    })
  })

  it('keeps quoted paths literal, including spaces and shell punctuation, on reconnect', async () => {
    const path = await tempFile('config.toml')
    const odd = '/opt/team $sample `literal` "quoted"/dist/hooks/dhakira-hook.mjs'
    await mergeCodexHooks(odd, path)
    await mergeCodexHooks(odd, path)
    const root = codexConfig(await readFile(path, 'utf8'))
    expect(dhakiraCount(root, 'Stop')).toBe(1)
    const handlers = codexEvent(root, 'Stop')[0].hooks as Array<{ command: string }>
    expect(handlers[0].command).toContain('team \\$sample \\`literal\\` \\"quoted\\"')
    await removeCodexHooks(path)
    expect(codexConfig(await readFile(path, 'utf8'))).toEqual({})
  })

  it('does not rewrite a commented TOML file when there is nothing to remove', async () => {
    const path = await tempFile('config.toml')
    const original = '# Leave this comment alone\nmodel = "example"\n'
    await writeFile(path, original)
    await removeCodexHooks(path)
    expect(await readFile(path, 'utf8')).toBe(original)
  })

  it('can reconnect after removing the only entries in a fresh Codex config', async () => {
    const path = await tempFile('config.toml')
    await mergeCodexHooks(HOOK_PATH, path)
    await removeCodexHooks(path)
    await mergeCodexHooks(HOOK_PATH, path)
    expect(dhakiraCount(codexConfig(await readFile(path, 'utf8')), 'Stop')).toBe(1)
  })

  it('refuses unsupported configuration structures instead of replacing them', async () => {
    for (const hooks of [
      'managed',
      { Stop: { command: 'custom' } },
      { Stop: [{ hooks: 'bad' }] },
    ]) {
      const path = await tempFile('settings.json')
      const original = JSON.stringify({ hooks })
      await writeFile(path, original)
      await expect(mergeClaudeHooks(HOOK_PATH, path)).rejects.toThrow(/unsupported/i)
      await expect(removeClaudeHooks(path)).rejects.toThrow(/unsupported/i)
      expect(await readFile(path, 'utf8')).toBe(original)
    }
  })
})

it('refuses linked settings files without replacing the link or changing its target', async () => {
  for (const makeLink of [symlink, link]) {
    const path = await tempFile('settings.json')
    const original = join(dirname(path), 'original.json')
    await writeFile(original, '{}')
    await makeLink(original, path)
    await expect(mergeClaudeHooks(HOOK_PATH, path)).rejects.toThrow(/without links/)
    await expect(removeClaudeHooks(path)).rejects.toThrow(/without links/)
    expect(await readFile(original, 'utf8')).toBe('{}')
    expect((await stat(path)).ino).toEqual((await stat(original)).ino)
  }
})

it('keeps a private settings file and leaves no staging files behind', async () => {
  const path = await tempFile('config.toml')
  await mergeCodexHooks(HOOK_PATH, path)
  await removeCodexHooks(path)
  expect((await stat(path)).mode & 0o777).toBe(0o600)
  expect(await readdir(dirname(path))).toEqual(['config.toml'])
})

it('will not edit a redirected client directory even when settings are missing', async () => {
  const client = await tempFile('.codex')
  const other = dirname(await tempFile('elsewhere'))
  const settings = join(client, 'config.toml')
  await symlink(other, client)
  await expect(mergeCodexHooks(HOOK_PATH, settings)).rejects.toThrow(/client directory/i)
  expect(await readdir(other)).toEqual([])
  await writeFile(join(other, 'config.toml'), 'model = "other"\n')
  await expect(removeCodexHooks(settings)).rejects.toThrow(/client directory/i)
  expect(await readFile(join(other, 'config.toml'), 'utf8')).toBe('model = "other"\n')
})

it('recognizes previous paths with a literal backslash and surrounding whitespace', async () => {
  const path = await tempFile('settings.json')
  const command = '  node "/path\\with space/dist/hooks/dhakira-hook.mjs" Stop 2>/dev/null   '
  const old = { hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } }
  await writeFile(path, JSON.stringify(old))
  await mergeClaudeHooks(HOOK_PATH, path)
  const connected = JSON.parse(await readFile(path, 'utf8'))
  expect(dhakiraCount(connected, 'Stop')).toBe(1)
  expect(connected.hooks.Stop[0].hooks[0].command).toContain(HOOK_PATH)
  await writeFile(path, JSON.stringify(old))
  await removeClaudeHooks(path)
  expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({})
})

it('does not silently keep or duplicate an ambiguous Dhakira command', async () => {
  const path = await tempFile('settings.json')
  const command = 'my-launcher /custom/dhakira-hook.mjs Stop'
  const original = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } })
  await writeFile(path, original)
  await expect(mergeClaudeHooks(HOOK_PATH, path)).rejects.toThrow(/review/i)
  await expect(removeClaudeHooks(path)).rejects.toThrow(/review/i)
  expect(await readFile(path, 'utf8')).toBe(original)
})

it('distinguishes an interrupted first write from a newly unlinked file and never deletes either name', async () => {
  const path = await tempFile('settings.json')
  const temporary = join(dirname(path), '.dhakira-settings-01234567-89ab-4def-8abc-0123456789ab')
  await writeFile(temporary, '{}', { mode: 0o600 })
  await link(temporary, path)
  await expect(removeClaudeHooks(path)).rejects.toThrow(
    /staging file.*back up.*do not delete.*settings/i,
  )
  expect((await stat(path)).nlink).toBe(2)
  expect(await readFile(temporary, 'utf8')).toBe('{}')
})

it.each([
  '"/bin/echo" "/x/dhakira-hook.mjs" Stop 2>/dev/null',
  '"/bin/echo" "/x/dhakira-hook.mjs" Stop 2>/dev/null || :',
  'node --no-warnings dhakira-hook.mjs Stop',
])('does not take over an unknown command or claim it was removed: %s', async (command) => {
  const path = await tempFile('settings.json')
  const original = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } })
  await writeFile(path, original)
  await expect(mergeClaudeHooks(HOOK_PATH, path)).rejects.toThrow(/review/i)
  await expect(removeClaudeHooks(path)).rejects.toThrow(/review/i)
  expect(await readFile(path, 'utf8')).toBe(original)
})

it('reports publication when the first cleanup fails and refuses a blind retry', async () => {
  const path = await tempFile('settings.json')
  vi.mocked(unlink).mockRejectedValueOnce(
    Object.assign(new Error('cleanup blocked'), { code: 'EACCES' }),
  )
  await expect(mergeClaudeHooks(HOOK_PATH, path)).rejects.toThrow(
    /settings may already be active.*staging file/i,
  )
  const original = await readFile(path, 'utf8')
  expect(dhakiraCount(JSON.parse(original), 'Stop')).toBe(1)
  const names = await readdir(dirname(path))
  const staging = names.find((name) => name.startsWith('.dhakira-settings-'))
  if (!staging) throw new Error('Expected a staging link after the failed cleanup')
  expect((await stat(join(dirname(path), staging))).ino).toEqual((await stat(path)).ino)
  await expect(mergeClaudeHooks(HOOK_PATH, path)).rejects.toThrow(
    /do not delete the client settings/i,
  )
  expect(await readFile(path, 'utf8')).toBe(original)
  expect(await readdir(dirname(path))).toEqual(names)
})

// The script name alone is not ownership. Refuse both directions before
// persisting even a partial change to the other event.
describe.each(['claude', 'codex'] as const)('foreign %s hook', (client) => {
  it.each([
    '"/custom/node" "/team/dhakira-hook.mjs" Stop 2>/dev/null || :',
    'node "/team/dhakira-hook.mjs" Stop 2>/dev/null',
    '"/custom/nodejs" "/team/hooks/dhakira-hook.mjs" Stop 2>/dev/null || :',
    '"/custom/node" "/team/notdist/hooks/dhakira-hook.mjs" Stop 2>/dev/null || :',
    '"/custom/node" "/team/$folder/dist/hooks/dhakira-hook.mjs" Stop 2>/dev/null || :',
  ])('leaves an ambiguous command untouched: %s', async (command) => {
    const claude = client === 'claude'
    const path = await tempFile(claude ? 'settings.json' : 'config.toml')
    const source = { hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } }
    const raw = claude ? JSON.stringify(source) : stringify(source)
    await writeFile(path, raw)
    const connect = claude ? mergeClaudeHooks : mergeCodexHooks
    const disconnect = claude ? removeClaudeHooks : removeCodexHooks
    await expect(connect(HOOK_PATH, path)).rejects.toThrow(/review/i)
    expect(await readFile(path, 'utf8')).toBe(raw)
    await expect(disconnect(path)).rejects.toThrow(/review/i)
    expect(await readFile(path, 'utf8')).toBe(raw)
  })
})
