// Shared connect/disconnect plumbing for hook-based tool adapters.
//
// Claude stores the shared hook tree in JSON; Codex stores the same tree
// under [hooks] in config.toml. Format-specific I/O stays at the edge while the
// marker-guarded merge/removal rules live in one place.

import { randomUUID } from 'node:crypto'
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

import { parse, stringify } from 'smol-toml'

export type HookEvent = 'UserPromptSubmit' | 'Stop'

interface HookHandler extends Record<string, unknown> {
  type?: string
  command?: string
}

interface HookGroup extends Record<string, unknown> {
  matcher?: string
  hooks?: HookHandler[]
}

type HookTree = Record<string, unknown>
type ConfigRoot = Record<string, unknown>

function quoteExecutablePath(path: string): string {
  if (!isAbsolute(path) || /[\0\r\n]/.test(path)) throw new Error('Unsupported hook path')
  return `"${path.replace(/["\\$`]/g, '\\$&')}"`
}

// Both clients run commands through a shell. A desktop client may not inherit the
// caller's PATH. Keep the installed Node executable and script together.
export function hookCommand(hookPath: string, event: HookEvent): string {
  if (!hookPath.endsWith('/dist/hooks/dhakira-hook.mjs'))
    throw new Error('Unsupported Dhakira hook location. No changes made.')
  return `${quoteExecutablePath(process.execPath)} ${quoteExecutablePath(hookPath)} ${event} 2>/dev/null || :`
}

const EVENTS = ['UserPromptSubmit', 'Stop'] as const
// Both generations of the CLI use the bundled dist/hooks layout. A script
// with the same name somewhere else may belong to a different tool. Do not
// accept unescaped shell substitutions in a command we might rewrite.
const INSTALLED =
  /^("\/(?:[^"\\$`\r\n]|\\["\\$`])+") "(?:\/(?:[^"\\$`\r\n]|\\["\\$`])*)?\/dist\/hooks\/dhakira-hook\.mjs" (UserPromptSubmit|Stop) 2>\/dev\/null \|\| :$/

// The old CLI interpolated absolute paths, including literal backslashes.
// Never interpret or execute a saved command while recognizing it.
const LEGACY =
  /^node "(?:\/[^"$`\r\n]*)?\/dist\/hooks\/dhakira-hook\.mjs" (UserPromptSubmit|Stop) 2>\/dev\/null$/

function installed(handler: HookHandler, event: HookEvent): boolean {
  if (typeof handler.command !== 'string') return false
  const command = handler.command.trim()
  const current = INSTALLED.exec(command)
  const knownNode =
    current &&
    (current[1] === quoteExecutablePath(process.execPath) || /\/node(?:js)?"$/.test(current[1]))
  const recognized = LEGACY.exec(command)?.[1] === event || (knownNode && current[2] === event)
  if (handler.type === 'command' && recognized) return true
  const mentionsScript = /\bdhakira-hook\.mjs\b/.test(command)
  const looksExecutable =
    /[\\/]dhakira-hook\.mjs\b|\bnode(?:js)?\b|\b(?:Stop|UserPromptSubmit)\b|^dhakira-hook\.mjs\b/.test(
      command,
    )
  if (mentionsScript && looksExecutable) {
    throw new Error(
      `Unrecognized Dhakira ${event} command. Review your settings manually. No changes made.`,
    )
  }
  return false
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function checkedTree(root: ConfigRoot): HookTree {
  const hooks = root.hooks === undefined ? {} : root.hooks
  const unsupported = () => new Error('Unsupported hook configuration. No changes made.')
  if (!object(hooks)) throw unsupported()
  for (const event of EVENTS) {
    const groups = hooks[event]
    if (groups === undefined) continue
    if (!Array.isArray(groups)) throw unsupported()
    for (const group of groups) {
      if (!object(group) || !Array.isArray(group.hooks) || !group.hooks.every(object)) {
        throw unsupported()
      }
    }
  }
  return hooks
}

/** Refresh installed paths, including pre-upgrade commands. Preserve other hooks. */
export function mergeDhakiraHooks(root: ConfigRoot, hookPath: string): ConfigRoot {
  const hooks = checkedTree(root)
  for (const event of EVENTS) {
    const groups = (hooks[event] ?? []) as HookGroup[]
    const command = hookCommand(hookPath, event)
    const previous = groups.flatMap((group) => group.hooks ?? []).filter((h) => installed(h, event))
    if (previous.length > 1)
      throw new Error(
        `Multiple Dhakira ${event} hooks. Review them before connecting. No changes made.`,
      )
    if (previous.length === 1) previous[0].command = command
    else groups.push({ matcher: '', hooks: [{ type: 'command', command }] })
    hooks[event] = groups
  }
  root.hooks = hooks
  return root
}

function removeFromGroup(group: HookGroup, event: HookEvent): HookGroup[] {
  const before = group.hooks ?? []
  const after = before.filter((handler) => !installed(handler, event))
  if (after.length === before.length) return [group]
  return after.length ? [{ ...group, hooks: after }] : []
}

/** Only prune groups and tables made empty by removing our own handlers. */
export function removeDhakiraHooks(root: ConfigRoot): ConfigRoot {
  const hooks = checkedTree(root)
  for (const event of EVENTS) {
    const groups = hooks[event] as HookGroup[] | undefined
    if (!groups?.length) continue
    const remaining = groups.flatMap((group) => removeFromGroup(group, event))
    if (remaining.length > 0) hooks[event] = remaining
    else {
      delete hooks[event]
      if (Object.keys(hooks).length === 0) delete root.hooks
    }
  }
  return root
}

async function checkClientDirectory(path: string, allowMissing = false): Promise<void> {
  const info = await lstat(dirname(path)).catch((error: NodeJS.ErrnoException) => {
    if (allowMissing && error.code === 'ENOENT') return null
    throw error
  })
  if (info && (!info.isDirectory() || (process.getuid && info.uid !== process.getuid()))) {
    throw new Error('Expected an owned client directory without links. No changes made.')
  }
}

function interruptedCreation(staging: string): Error {
  return new Error(
    `Settings may already be active. Found a staging file: ${staging}. Close the client, back up both names and verify they refer to the same file. Remove only the verified staging name; do not delete the client settings.`,
  )
}

async function checkExtraLinks(path: string, dev: number, ino: number): Promise<void> {
  const dir = dirname(path)
  for (const name of await readdir(dir)) {
    if (!/^\.dhakira-settings-[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/.test(name)) continue
    const staging = join(dir, name)
    const other = await lstat(staging)
    if (other.isFile() && other.ino === ino && other.dev === dev) throw interruptedCreation(staging)
  }
}

async function readOptional(path: string): Promise<string | null> {
  await checkClientDirectory(path, true)
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (info === null) return null
  if (info.isFile() && info.nlink > 1) await checkExtraLinks(path, info.dev, info.ino)
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    (info.mode & 0o200) === 0 ||
    (process.getuid && info.uid !== process.getuid())
  ) {
    throw new Error('Expected an owned, writable settings file without links. No changes made.')
  }
  return readFile(path, 'utf8')
}

// Keep incomplete writes out of client settings. Recheck the original before
// replacement; callers must still close clients and avoid concurrent edits.
async function saveSettings(path: string, original: string | null, content: string): Promise<void> {
  await checkClientDirectory(path)
  const temporary = join(dirname(path), `.dhakira-settings-${randomUUID()}`)
  const file = await open(temporary, 'wx', 0o600)
  let renamed = false
  let created = false
  try {
    try {
      await file.writeFile(content, 'utf8')
      await file.sync()
    } finally {
      await file.close()
    }
    if (original === null) {
      await checkClientDirectory(path)
      await link(temporary, path) // exclusive creation, never replace a competing file
      created = true
    } else {
      if ((await readOptional(path)) !== original) {
        throw new Error(
          'Settings changed while editing. Close the client, review the file and try again.',
        )
      }
      await rename(temporary, path)
      renamed = true
    }
  } finally {
    if (!renamed) {
      await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return
        if (created) throw interruptedCreation(temporary)
        throw error
      })
    }
  }
}

export function claudeSettingsPath(home = homedir()): string {
  return join(home, '.claude', 'settings.json')
}

export function codexConfigPath(home = homedir()): string {
  return join(home, '.codex', 'config.toml')
}

function parseCodexConfig(raw: string): ConfigRoot {
  // Keep TOML integer/float distinctions stable across the parse/stringify round trip.
  return parse(raw, { integersAsBigInt: true }) as ConfigRoot
}

function parseClaudeConfig(raw: string): ConfigRoot {
  const parsed: unknown = JSON.parse(raw)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('expected a JSON object at the top level')
  }
  return parsed as ConfigRoot
}

function stringifyCodexConfig(root: ConfigRoot): string {
  return stringify(root, { numbersAsFloat: true })
}

function timestampedBackupPath(configPath: string): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
  return `${configPath}.dhakira-backup-${timestamp}`
}

async function abortUnparseableConfig(
  configPath: string,
  raw: string,
  label: string,
  cause: unknown,
): Promise<never> {
  const backupPath = timestampedBackupPath(configPath)
  try {
    const sourceMode = await stat(configPath)
      .then((file) => file.mode & 0o777)
      .catch(() => 0o600)
    await writeFile(backupPath, raw, { encoding: 'utf8', flag: 'wx', mode: sourceMode })
  } catch (backupError) {
    throw new Error(
      `Could not parse ${label} at ${configPath}. No changes were made. Could not write a backup beside it: ${String(backupError)}`,
      { cause },
    )
  }
  throw new Error(
    `Could not parse ${label} at ${configPath}. Backup written to ${backupPath}. No changes were made.`,
    { cause },
  )
}

async function parseExistingConfig(
  configPath: string,
  raw: string,
  label: string,
  parser: (value: string) => ConfigRoot,
): Promise<ConfigRoot> {
  try {
    if (raw.trim().length === 0) throw new Error('config file is empty')
    return parser(raw)
  } catch (error) {
    return abortUnparseableConfig(configPath, raw, label, error)
  }
}

async function editSettings(
  path: string,
  kind: 'claude' | 'codex',
  hookPath?: string,
): Promise<void> {
  const raw = await readOptional(path)
  if (raw === null && hookPath === undefined) return
  const codex = kind === 'codex'
  const label = codex ? 'Codex config' : 'Claude settings'
  const parseConfig = codex ? parseCodexConfig : parseClaudeConfig
  const serialize = codex
    ? stringifyCodexConfig
    : (root: ConfigRoot) => `${JSON.stringify(root, null, 2)}\n`
  const root = raw === null ? {} : await parseExistingConfig(path, raw, label, parseConfig)
  const before = serialize(root)
  if (hookPath === undefined) removeDhakiraHooks(root)
  else mergeDhakiraHooks(root, hookPath)
  const after = serialize(root)
  if (before === after) return
  if (raw === null) await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  // A genuinely empty existing file may be a failed write: keep refusing it.
  // An intentionally empty TOML document is safe to reconnect on the next run.
  await saveSettings(path, raw, codex && !after.trim() ? '# No settings configured.\n' : after)
}

export async function mergeClaudeHooks(
  hookPath: string,
  settingsPath = claudeSettingsPath(),
): Promise<void> {
  await editSettings(settingsPath, 'claude', hookPath)
}

export async function removeClaudeHooks(settingsPath = claudeSettingsPath()): Promise<void> {
  await editSettings(settingsPath, 'claude')
}

export async function mergeCodexHooks(
  hookPath: string,
  configPath = codexConfigPath(),
): Promise<void> {
  await editSettings(configPath, 'codex', hookPath)
}

export async function removeCodexHooks(configPath = codexConfigPath()): Promise<void> {
  await editSettings(configPath, 'codex')
}
