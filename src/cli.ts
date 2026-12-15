#!/usr/bin/env node
// CLI entry point — dhakira init|start|stop|status|reset|extract|help

import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { lstat, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { QMDStore } from '@tobilu/qmd'
import { onboardingGuidance } from './cli-onboarding.js'
import { extractionMode } from './config/extraction.js'
import type { WalletConfig } from './config/schema.js'
import type { ControlReceipt } from './control/protocol.js'
import {
  mergeClaudeHooks,
  mergeCodexHooks,
  removeClaudeHooks,
  removeCodexHooks,
} from './hooks/hook-config.js'
import {
  consolidationReceipt,
  type FailureCode,
  forgetReceipt,
  indexRefreshLabel,
  LEXICAL_REPAIR_GUIDANCE,
  SWEEP_INSPECTION_GUIDANCE,
  safeFailureCode,
} from './store/sweep-receipt.js'
import type { WalletOwnerInspection } from './store/wallet-lock.js'

// ---------------------------------------------------------------------------
// ANSI helpers
// ---------------------------------------------------------------------------

const c = {
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
}

// ---------------------------------------------------------------------------
// Runtime inspection (PID files are advisory, never ownership)
// ---------------------------------------------------------------------------

/** A missing wallet has no owner evidence; it is not a process/closure proof. */
async function inspectCliRuntime(walletDir: string): Promise<WalletOwnerInspection> {
  const { inspectWalletRuntime } = await import('./store/wallet-runtime.js')
  try {
    return await inspectWalletRuntime(walletDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'unlocked' }
    throw error
  }
}

async function requireOfflineRuntime(walletDir: string): Promise<void> {
  const state = await inspectCliRuntime(walletDir)
  if (state.status === 'unlocked') return
  const { WalletRuntimeError } = await import('./store/wallet-runtime.js')
  throw new WalletRuntimeError(
    state.status === 'live' ? 'WALLET_RUNTIME_BUSY' : 'WALLET_RUNTIME_RECOVERY_REQUIRED',
    state.status === 'live'
      ? 'live-owner; no direct-wallet fallback; stop and confirm owner release first'
      : 'owner-not-released; explicit reviewed recovery required',
  )
}

interface CliStoreLifetime {
  opened: boolean
  closeAttempted: boolean
  closed: boolean
}

/** Own the complete command, not only its backend calls. Close outside activity. */
async function withCliStore<T>(
  walletDir: string,
  kind: string,
  mutable: boolean,
  work: (store: QMDStore) => Promise<T>,
  lifetime?: CliStoreLifetime,
): Promise<T> {
  const { createWalletStore, getStoreRuntime } = await import('./retrieval/store.js')
  const result = await createWalletStore(walletDir)
  if (!result.ok) throw result.error
  const store = result.value
  if (lifetime) lifetime.opened = true
  try {
    const { withWalletActivity } = await import('./store/wallet-runtime.js')
    return await withWalletActivity(
      walletDir,
      kind,
      async () => {
        if (!mutable) return work(store)
        const { withWalletWriteLock } = await import('./store/wallet-lock.js')
        return withWalletWriteLock(walletDir, () => work(store))
      },
      getStoreRuntime(store),
    )
  } finally {
    // Pending/unproven close is a failure, never a successful command receipt.
    if (lifetime) lifetime.closeAttempted = true
    await store.close()
    if (lifetime) lifetime.closed = true
  }
}

// ---------------------------------------------------------------------------
// Stdin prompt helper
// ---------------------------------------------------------------------------

async function prompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close()
      resolve(answer.trim())
    })
  })
}

// ---------------------------------------------------------------------------
// Config loader (lazy — avoids import cost for quick commands)
// ---------------------------------------------------------------------------

async function resolveWalletDir(): Promise<string> {
  const { loadConfig } = await import('./config/loader.js')
  const result = await loadConfig()
  if (!result.ok) throw result.error
  return result.value.walletDir
}

// ---------------------------------------------------------------------------
// Wallet stats helpers
// ---------------------------------------------------------------------------

/** Counts all .md files under turns/ and extracts unique session IDs. */
async function countTurnsAndSessions(
  walletDir: string,
): Promise<{ turns: number; sessions: number }> {
  try {
    const entries = (await readdir(join(walletDir, 'turns'), { recursive: true })) as string[]
    const mdFiles = entries.filter((f) => f.endsWith('.md'))
    const sessionIds = new Set<string>()
    for (const f of mdFiles) {
      const base = f.includes('/') ? (f.split('/').pop() ?? f) : f
      // Turn files are named "{sessionId}-{turnIndex}.md"
      const match = base.match(/^(.+)-\d+\.md$/)
      const sessionId = match?.[1]
      if (sessionId) sessionIds.add(sessionId)
    }
    return { turns: mdFiles.length, sessions: sessionIds.size }
  } catch {
    return { turns: 0, sessions: 0 }
  }
}

/** Returns the mtime of the most recently written turn file. */
async function getLastCaptureTime(walletDir: string): Promise<Date | null> {
  try {
    const turnsDir = join(walletDir, 'turns')
    const dateDirs = (await readdir(turnsDir)).sort()
    if (dateDirs.length === 0) return null
    const latestDate = dateDirs[dateDirs.length - 1]
    if (!latestDate) return null
    const files = await readdir(join(turnsDir, latestDate))
    const mdFiles = files.filter((f) => f.endsWith('.md'))
    if (mdFiles.length === 0) return null
    let latest: Date | null = null
    for (const f of mdFiles) {
      const s = await stat(join(turnsDir, latestDate, f))
      if (!latest || s.mtime > latest) latest = s.mtime
    }
    return latest
  } catch {
    return null
  }
}

/** Recursively sum file sizes in a directory. */
async function getDirSize(dir: string): Promise<number> {
  try {
    const entries = (await readdir(dir, { recursive: true })) as string[]
    let total = 0
    for (const entry of entries) {
      try {
        const s = await stat(join(dir, entry))
        if (s.isFile()) total += s.size
      } catch {
        // skip unreadable entries
      }
    }
    return total
  } catch {
    return 0
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function relativeTime(date: Date): string {
  const diffMs = Date.now() - date.getTime()
  const secs = Math.floor(diffMs / 1000)
  if (secs < 60) return 'just now'
  const mins = Math.floor(secs / 60)
  if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'} ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`
  const days = Math.floor(hours / 24)
  return `${days} day${days === 1 ? '' : 's'} ago`
}

/** Replace home dir prefix with ~ for display. */
function tildePath(p: string): string {
  const home = homedir()
  return p.startsWith(home) ? `~${p.slice(home.length)}` : p
}

// ---------------------------------------------------------------------------
// Init helpers
// ---------------------------------------------------------------------------

interface ToolDef {
  envVar: string
  name: string
  provider: 'openai' | 'anthropic'
  baseUrl: string
  displayUrl: string
}

const KNOWN_TOOLS: ToolDef[] = [
  {
    envVar: 'ANTHROPIC_API_KEY',
    name: 'Claude Code',
    provider: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    displayUrl: 'api.anthropic.com',
  },
  {
    envVar: 'OPENAI_API_KEY',
    name: 'OpenAI',
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    displayUrl: 'api.openai.com',
  },
  {
    envVar: 'OPENROUTER_API_KEY',
    name: 'OpenRouter',
    provider: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    displayUrl: 'openrouter.ai',
  },
]

interface LocalServer {
  name: string
  url: string
  baseUrl: string
}

const LOCAL_SERVERS: LocalServer[] = [
  { name: 'Ollama', url: 'http://localhost:11434', baseUrl: 'http://localhost:11434/v1' },
  { name: 'LM Studio', url: 'http://localhost:1234', baseUrl: 'http://localhost:1234/v1' },
  { name: 'LocalAI', url: 'http://localhost:8080', baseUrl: 'http://localhost:8080/v1' },
]

function extractionProviderName(tool: ToolDef): string {
  if (tool.envVar === 'ANTHROPIC_API_KEY') return 'Anthropic'
  return tool.name
}

function extractionModelForTool(tool: ToolDef): string {
  if (tool.envVar === 'ANTHROPIC_API_KEY') return 'claude-haiku-4-5-20251001'
  if (tool.envVar === 'OPENROUTER_API_KEY') return 'openai/gpt-4o-mini'
  return 'gpt-4o-mini'
}

/** Probe a local server by hitting a lightweight endpoint. */
async function probeLocalServer(server: LocalServer): Promise<boolean> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 1500)
  try {
    const res = await fetch(`${server.url}/api/version`, { signal: controller.signal }).catch(() =>
      fetch(`${server.url}/v1/models`, { signal: controller.signal }),
    )
    return res.ok || res.status === 401 // 401 means server is there, just needs auth
  } catch {
    return false
  } finally {
    clearTimeout(timeout)
  }
}

export function generateConfigYaml(
  detected: ToolDef[],
  localServers: LocalServer[],
  addAnthropicWildcard: boolean,
  addOpenAIWildcard: boolean,
  extractionTool: ToolDef | null,
  localExtraction = false,
): string {
  const lines: string[] = ['# Dhakira configuration', '']

  lines.push('capture:')
  lines.push('  pipelineVersion: v2')
  lines.push('  debug: false')
  lines.push('')

  const hasTools =
    detected.length > 0 || localServers.length > 0 || addAnthropicWildcard || addOpenAIWildcard

  if (!hasTools) {
    lines.push('tools: []')
    lines.push('  # Cloud providers:')
    lines.push('  # - name: Claude Code')
    lines.push('  #   provider: anthropic')
    lines.push('  #   apiKey: env:ANTHROPIC_API_KEY')
    lines.push('  #   baseUrl: https://api.anthropic.com')
    lines.push('  #')
    lines.push('  # Local models (Ollama, LM Studio, etc.):')
    lines.push('  # - name: Ollama')
    lines.push('  #   provider: openai')
    lines.push('  #   apiKey: "ollama"')
    lines.push('  #   baseUrl: http://localhost:11434/v1')
    lines.push('')
  }

  if (hasTools) lines.push('tools:')

  for (const t of detected) {
    lines.push(`  - name: ${t.name}`)
    lines.push(`    provider: ${t.provider}`)
    lines.push(`    apiKey: env:${t.envVar}`)
    lines.push(`    baseUrl: ${t.baseUrl}`)
  }

  for (const s of localServers) {
    lines.push(`  - name: ${s.name}`)
    lines.push('    provider: openai')
    lines.push(`    apiKey: "${s.name.toLowerCase().replace(/\s+/g, '-')}"`)
    lines.push(`    baseUrl: ${s.baseUrl}`)
  }

  if (addAnthropicWildcard || addOpenAIWildcard) {
    lines.push('  # Wildcard pass-through for OAuth and non-matching keys.')
  }

  if (addAnthropicWildcard) {
    lines.push('  - name: Claude Code (subscription)')
    lines.push('    provider: anthropic')
    lines.push('    apiKey: "*"')
    lines.push('    baseUrl: https://api.anthropic.com')
  }

  if (addOpenAIWildcard) {
    lines.push('  - name: OpenAI (passthrough)')
    lines.push('    provider: openai')
    lines.push('    apiKey: "*"')
    lines.push('    baseUrl: https://api.openai.com/v1')
  }

  lines.push('')

  if (extractionTool !== null) {
    lines.push('extraction:')
    lines.push(`  model: ${extractionModelForTool(extractionTool)}`)
    lines.push(`  apiKey: env:${extractionTool.envVar}`)
    const extractionUrl =
      extractionTool.baseUrl === 'https://api.anthropic.com'
        ? 'https://api.anthropic.com/v1'
        : extractionTool.baseUrl
    lines.push(`  baseUrl: ${extractionUrl}`)
    lines.push('')
  } else if (localExtraction) {
    lines.push('extraction:', '  local: true', '')
  }

  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Hook wiring — Claude Code + Codex adapters
//
// Format-specific merge/remove I/O lives in hooks/hook-config.ts; both tools use
// the same marker guard, command shape, and empty-group cleanup.
// ---------------------------------------------------------------------------

/** Absolute path to the bundled hook script (works for global install and `tsx src/cli.ts` dev). */
function resolveHookScriptPath(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  if (here.includes(`${sep}dist`) || here.endsWith('dist')) {
    return join(here, 'hooks', 'dhakira-hook.mjs')
  }
  return join(here, '..', 'dist', 'hooks', 'dhakira-hook.mjs')
}

function requireDefaultClientHome(tool: string): void {
  const codex = tool === 'codex'
  const variable = codex ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'
  const expected = join(homedir(), codex ? '.codex' : '.claude')
  const configured = process.env[variable]
  if (configured && resolve(configured) !== resolve(expected)) {
    throw new Error(
      `${variable} points to a custom directory. Only the default location is supported. No changes made.`,
    )
  }
}

async function commandConnect(tool: string): Promise<void> {
  const t = tool.toLowerCase().trim()

  if (t !== 'claude-code' && t !== 'claude' && t !== 'codex') {
    console.error(`\n  ${c.red(`Unknown tool: ${tool || '(none)'}`)}`)
    console.log(`  Usage: ${c.cyan('dhakira connect <claude-code|codex>')}\n`)
    process.exit(1)
  }

  requireDefaultClientHome(t)
  await requireStableInstallation()
  const hookPath = resolveHookScriptPath()
  try {
    await stat(hookPath)
  } catch {
    console.log(`\n  ${c.red('✗')} Hook script not found at ${c.dim(hookPath)}`)
    console.log(
      '  Check the installed package. If building from source, run npm run build first.\n',
    )
    process.exit(1)
  }

  if (t === 'codex') {
    await mergeCodexHooks(hookPath)
    console.log(`\n  ${c.green('✓')} Codex hooks added ${c.dim('(~/.codex/config.toml)')}`)
    console.log(`  ${onboardingGuidance('codex')}`)
  } else {
    await mergeClaudeHooks(hookPath)
    console.log(`\n  ${c.green('✓')} Claude Code hooks added ${c.dim('(~/.claude/settings.json)')}`)
    console.log(`  ${onboardingGuidance('claude-code')}`)
  }
  console.log(
    `  Check the service with ${c.cyan('dhakira status')}. If init is still running, don’t start a second copy.\n`,
  )
}

async function commandDisconnect(tool: string): Promise<void> {
  const t = tool.toLowerCase().trim()
  if (t !== 'claude-code' && t !== 'claude' && t !== 'codex') {
    console.error(`\n  ${c.red(`Unknown tool: ${tool || '(none)'}`)}`)
    console.log(`  Usage: ${c.cyan('dhakira disconnect <claude-code|codex>')}\n`)
    process.exit(1)
  }
  requireDefaultClientHome(t)
  if (t === 'codex') {
    await removeCodexHooks()
    console.log(`\n  ${c.green('✓')} Removed Dhakira hooks from ~/.codex/config.toml\n`)
  } else {
    await removeClaudeHooks()
    console.log(`\n  ${c.green('✓')} Removed Dhakira hooks from ~/.claude/settings.json\n`)
  }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function isNpxInvocation(): boolean {
  // A launcher symlink may point into npm's temporary install directory.
  return [process.argv[1] ?? '', fileURLToPath(import.meta.url)].some((path) =>
    path.split(sep).includes('_npx'),
  )
}

/** Detect if running via npx or as a global install */
function cmdPrefix(): string {
  return isNpxInvocation() ? 'npx dhakira' : 'dhakira'
}

function printHelp(): void {
  const cmd = cmdPrefix()
  const installTip = isNpxInvocation()
    ? `\n  ${c.bold('Tip:')}  Persistent hooks need a stable installation. Check the install guide.\n`
    : ''
  console.log(`
  ${c.bold('dhakira')} — Your AI, with memory.

  ${c.bold('Usage:')}
    ${cmd} [command]

  ${c.bold('Commands:')}
    ${c.cyan('init')}       Create a local wallet and run Dhakira in this terminal
    ${c.cyan('start')}      Restart a stopped wallet (foreground unless you use -d)
    ${c.cyan('stop')}       Request shutdown from the verified owner
               Drain/resource closure is reported separately; process exit and maintenance readiness are not promised.
    ${c.cyan('status')}     Show current status and statistics
    ${c.cyan('connect')}    Add account-wide hooks: dhakira connect <claude-code|codex>
    ${c.cyan('disconnect')} Remove hooks: dhakira disconnect <claude-code|codex>
    ${c.cyan('profile')}    Show your generated memory profile
    ${c.cyan('record')}     Review/save one local source (record --preview -- "text")
               record [--event-id <event-id>] [--] <text...>
               record --preview [--event-id <event-id>] -- <text...>
               record --event-id <event-id> --expected-revision <prv> --content-digest <64hex> --acknowledge-paused -- <text...>
               record --inspect <event-id>
    ${c.cyan('search')}     Search your captured memories: dhakira search "query"
    ${c.cyan('extract')}    Extract facts from saved conversations (requires setup)
    ${c.cyan('consolidate')} Distill redundant memories into denser ones
    ${c.cyan('forget')}     Soft-forget expired + aged-superseded memories
    ${c.cyan('reindex')}    Refresh memories + turns lexical indexes (model-free; offline owner required)
    ${c.cyan('owner')}      Explicit owner controls through the running daemon (owner help)
    ${c.cyan('doctor')}     Measure recall latency against the 1.5s hook budget
    ${c.cyan('reset')}      Unavailable pending verified safe maintenance
    ${c.cyan('--version')}  Print the installed version
    ${c.cyan('help')}       Show this help message

  ${c.bold('Before automatic recall:')}
  ${onboardingGuidance('help')}

  ${c.bold('Options:')}
    start -d, --daemon   Run in background (daemon mode)
    start -v, --verbose  Show verbose injection details
${installTip}
  ${c.dim('Docs: https://github.com/Abdull-g/dhakira')}
`)
}

async function packageVersion(): Promise<string> {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  return pkg.version
}

async function requireStableInstallation(): Promise<void> {
  if (isNpxInvocation()) {
    throw new Error(
      'A temporary npx command cannot host persistent hooks. No changes made. Follow the setup guide: https://github.com/Abdull-g/dhakira#install',
    )
  }
}

async function commandInit(): Promise<void> {
  await requireStableInstallation()
  const walletDir = join(homedir(), '.dhakira')

  console.log(`\n  ${c.bold('dhakira')} — Your AI, with memory.\n`)

  // An existing directory may belong to an earlier release. Never initialize
  // through a symlink or treat an unreadable wallet as a fresh installation.
  try {
    await lstat(walletDir)
    console.log(
      `  ${c.yellow('!')} Wallet path already exists at ${c.cyan(tildePath(walletDir))}. No changes made.`,
    )
    console.log(
      '  For this version, check dhakira status. Review the upgrade guide before using an older wallet.\n',
    )
    process.exitCode = 1
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  // Hooks-first: Dhakira works through Claude Code / Codex hooks. No API
  // key is needed for that — hooks see your tool's turns whatever auth it uses,
  // subscription or key. Keys matter only for the OPTIONAL external extractor.
  console.log(`  Dhakira connects to your tools through their hooks — no API key required.`)
  console.log(`  ${c.dim('After setup: dhakira connect claude-code  ·  dhakira connect codex')}`)
  console.log('')

  console.log(
    '  Connecting later changes account-wide settings. Back up your client configuration first.',
  )
  console.log('  Connected tools can save turns locally before sharing is enabled.\n')

  // Detect API keys — offered ONLY for the optional external memory-synthesis model.
  const detected: ToolDef[] = []
  for (const tool of KNOWN_TOOLS) {
    if (process.env[tool.envVar]) detected.push(tool)
  }

  let extractionTool: ToolDef | null = null
  if (detected.length > 0) {
    const candidate = detected[0]
    console.log(
      `  ${c.green('✓')} Found ${candidate.envVar} ${c.dim(`(${candidate.displayUrl})`)} — usable for memory synthesis.`,
    )
    const useExternal = await prompt(
      `  Optional external extraction can send conversation text to ${extractionProviderName(candidate)} (${extractionModelForTool(candidate)}) after known-secret filtering and may incur charges. Enable it? [y/N] `,
    )
    if (useExternal.toLowerCase() === 'y') {
      extractionTool = candidate
    }
  } else {
    console.log(
      `  ${c.dim('No external model key found. Local capture and keyword recall do not require one.')}`,
    )
  }

  let localExtraction = false
  if (extractionTool === null) {
    console.log('  On-device fact extraction is optional. Keyword recall works without it.')
    console.log(
      '  The first eligible job can download LiquidAI LFM2.5-1.2B Instruct (about 731 MB) from Hugging Face.',
    )
    console.log(
      '  Model license: https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct/blob/main/LICENSE',
    )
    localExtraction =
      (
        await prompt('  Extract facts from saved conversations on this device? [y/N] ')
      ).toLowerCase() === 'y'
  }

  // Base-URL proxy (SECONDARY path, for tools without hooks) — explicit opt-in.
  let proxyTools: ToolDef[] = []
  let detectedLocal: LocalServer[] = []
  let addAnthropicWildcard = false
  let addOpenAIWildcard = false
  console.log('')
  const wantProxy = await prompt(
    `  Also configure the base-URL proxy for tools WITHOUT hooks (localhost:4100)? [y/N] `,
  )
  if (wantProxy.toLowerCase() === 'y') {
    proxyTools = detected
    for (const tool of proxyTools) {
      console.log(
        `  ${c.green('✓')} Routing ${tool.name} through the proxy ${c.dim(`(${tool.displayUrl})`)}`,
      )
    }
    for (const server of LOCAL_SERVERS) {
      if (await probeLocalServer(server)) {
        console.log(
          `  ${c.green('✓')} Found ${server.name} → configured ${c.dim(`(${server.url})`)}`,
        )
        detectedLocal.push(server)
      }
    }
    addAnthropicWildcard = proxyTools.some((tool) => tool.provider === 'anthropic')
    addOpenAIWildcard = proxyTools.some((tool) => tool.provider === 'openai')
    if (!addAnthropicWildcard) {
      const passthrough = await prompt(
        `  Add an Anthropic pass-through entry (for a hook-less tool that sends its own auth)? [y/N] `,
      )
      addAnthropicWildcard = passthrough.toLowerCase() === 'y'
    }
  } else {
    detectedLocal = []
  }

  // Prompts do not reserve ownership. Claim before any retained initialization
  // and never overwrite config created by another initializer in the meantime.
  const { withWalletActivity } = await import('./store/wallet-runtime.js')
  await withWalletActivity(walletDir, 'cli-init', async () => {
    await mkdir(join(walletDir, 'turns'), { recursive: true })
    await mkdir(join(walletDir, 'conversations'), { recursive: true })
    await mkdir(join(walletDir, 'memories'), { recursive: true })
    await writeFile(
      join(walletDir, 'config.yaml'),
      generateConfigYaml(
        proxyTools,
        detectedLocal,
        addAnthropicWildcard,
        addOpenAIWildcard,
        extractionTool,
        localExtraction,
      ),
      { encoding: 'utf8', flag: 'wx' },
    )
  })
  console.log(`  ${c.green('✓')} Wallet: ${c.cyan(tildePath(walletDir))}`)

  // Keep init in the foreground. Never register another copy or change login settings.
  console.log('  To restart later, use dhakira start or dhakira start -d for the background.')

  // Start the daemon (hooks API + dashboard; the base-URL proxy is the secondary path)
  const { loadConfig } = await import('./config/loader.js')
  const configResult = await loadConfig(walletDir)
  if (!configResult.ok) {
    console.log(`  ${c.red('✗')} Failed to load config: ${configResult.error.message}\n`)
    process.exitCode = 1
    return
  }
  if (extractionTool === null) {
    console.log(
      localExtraction
        ? '  On-device fact extraction enabled.'
        : '  Fact extraction off. Local keyword recall is available.',
    )
  }
  const hasLocal = detectedLocal.length > 0
  const hasCloud = proxyTools.length > 0 || extractionTool !== null

  console.log(`  ${c.bold('Next steps:')}`)
  console.log('')
  console.log(`  ${c.dim('# Connect your tools in a second terminal once the dashboard is ready')}`)
  console.log(`  dhakira connect claude-code`)
  console.log(`  dhakira connect codex`)
  console.log(`  ${onboardingGuidance('init')}`)
  console.log('')
  if (proxyTools.length > 0 || detectedLocal.length > 0 || addAnthropicWildcard) {
    console.log(`  ${c.dim('# Tools without hooks (base-URL proxy)')}`)
    console.log(`  export OPENAI_BASE_URL=http://localhost:4100/v1`)
    console.log('')
  }
  console.log(`  ${c.dim('# Check the service without starting a second copy')}`)
  console.log('  dhakira status')
  console.log('')

  if (extractionTool === null && !hasCloud) {
    console.log(`
  ${c.green('Local processing configured.')} Shared recall may be sent to your tool’s provider; review sharing separately.`)
  } else if (hasLocal && hasCloud) {
    console.log(`
  ${c.dim('Local + cloud tools configured. Dhakira works with both.')}`)
  }

  console.log(`
  ${c.bold('Review sharing, then verify your first capture and cross-tool recall.')}
`)

  // Start the server (keeps the process alive)
  const { main } = await import('./index.js')
  await main()
}

export async function commandStart(args: string[]): Promise<void> {
  const daemon = args.includes('-d') || args.includes('--daemon')
  const verbose = args.includes('-v') || args.includes('--verbose')
  const walletDir = await resolveWalletDir()

  // An advisory .pid (including one pointing at this child) cannot establish
  // ownership or suppress startup. main() must acquire the exclusive runtime.
  await requireOfflineRuntime(walletDir)
  if (daemon) {
    const scriptPath = process.argv[1] ?? ''
    const childArgs = verbose ? ['start', '--verbose'] : ['start']
    // Reuse the current installed launcher: npx could install dependencies and
    // insert an intermediary whose PID is not the runtime owner.
    const child = spawn(process.execPath, [...process.execArgv, scriptPath, ...childArgs], {
      detached: true,
      stdio: 'ignore',
    })
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      child.once('spawn', resolve)
    })
    child.unref()
    console.log(
      `
  Background start requested ${c.dim(`(PID ${child.pid})`)}. Readiness is unconfirmed; run ${c.cyan(`${cmdPrefix()} status`)}.
`,
    )
    return
  }

  if (verbose) process.env.DHAKIRA_VERBOSE = '1'
  const { main } = await import('./index.js')
  await main()
}

export async function commandStop(): Promise<void> {
  const walletDir = await resolveWalletDir()
  const state = await inspectCliRuntime(walletDir)
  const { WalletRuntimeError } = await import('./store/wallet-runtime.js')
  if (state.status === 'unlocked') {
    console.log(
      'No runtime owner found; no shutdown request was sent. Closure and process exit remain unconfirmed.',
    )
    process.exitCode = 1
    return
  }
  if (state.status !== 'live' || !state.owner) {
    throw new WalletRuntimeError(
      'WALLET_RUNTIME_RECOVERY_REQUIRED',
      'owner-not-released; explicit reviewed recovery required',
    )
  }
  const { stopDaemon } = await import('./control/client.js')
  const outcome = await stopDaemon(walletDir, state.owner, {
    onAccepted: () =>
      console.log(
        'Shutdown requested from the verified owner. Drain/closure is not yet confirmed.',
      ),
  })
  if (outcome.state === 'closed') {
    console.log(
      'Runtime owner released for the verified generation after registered drain/resource closure. A successor may already be running; process exit and maintenance readiness remain unverified.',
    )
  } else {
    console.error(
      'Shutdown outcome unconfirmed (' +
        outcome.code +
        '). Do not clear ownership or use offline maintenance; inspect/recover conservatively.',
    )
    process.exitCode = 1
  }
}

function liveControlStatus(receipt: ControlReceipt): string {
  if (receipt.state === 'closed')
    return 'registered resources closed for the verified generation; process exit unverified'
  if (receipt.state === 'running')
    return 'verified owner accepting work; model readiness/delivery unverified'
  return (
    'verified owner: ' +
    receipt.state +
    (receipt.code ? ` (${receipt.code})` : '') +
    '; closure unconfirmed'
  )
}
export async function commandStatus(): Promise<void> {
  const walletDir = await resolveWalletDir()
  const runtime = await inspectCliRuntime(walletDir)
  const [{ turns, sessions }, lastCapture, sizeBytes] = await Promise.all([
    countTurnsAndSessions(walletDir),
    getLastCaptureTime(walletDir),
    getDirSize(walletDir),
  ])
  let liveStatus = 'owned; readiness/drain state unverified'
  if (runtime.status === 'live' && runtime.owner) {
    try {
      const { queryDaemonControl } = await import('./control/client.js')
      const receipt = await queryDaemonControl(walletDir, runtime.owner)
      liveStatus = liveControlStatus(receipt)
    } catch {
      /* Missing listener, stale endpoint or refusal is not closure proof. */
    }
  }
  const statusLine =
    runtime.status === 'live'
      ? c.yellow(liveStatus)
      : runtime.status === 'unlocked'
        ? c.dim('no runtime owner; closure/process exit unverified; not a maintenance guarantee')
        : c.red(`WALLET_RUNTIME_RECOVERY_REQUIRED (${runtime.status})`)
  const lastLine = lastCapture ? relativeTime(lastCapture) : c.dim('never')
  console.log(`
  ${c.bold('dhakira')}
  ${c.dim('━━━━━━━')}
  Status:   ${statusLine}
  Wallet:   ${c.cyan(tildePath(walletDir))}
  Sessions: ${c.bold(String(sessions))}
  Turns:    ${c.bold(String(turns))}
  Size:     ${formatBytes(sizeBytes)}
  Last:     ${lastLine}
  ${c.dim('File statistics are a best-effort snapshot, not an indexing/delivery receipt.')}
`)
}

export async function commandReset(): Promise<void> {
  const walletDir = await resolveWalletDir()
  await requireOfflineRuntime(walletDir)
  // Whole-root rm would unlink the active control anchor underneath us.
  // Deliberately unavailable until managed-content maintenance is implemented.
  console.error(
    c.red(
      'Reset unavailable: verified maintenance and managed-content deletion are not implemented. No files were deleted; the runtime control anchor must be preserved.',
    ),
  )
  process.exitCode = 1
}

export async function commandExtract(): Promise<void> {
  const outcome = await collectCliOperation(
    'cli-extract',
    'EXTRACTION_INCOMPLETE',
    async (config, store) => {
      const { runExtraction } = await import('./extraction/runner.js')
      return runExtraction(config.walletDir, store, config.extraction)
    },
  )
  if (outcome.extractionDisabled) {
    process.exitCode = 1
    console.error(
      'Fact extraction is off. Check extraction settings in config.yaml and any configured API key. Keyword recall works without extraction.',
    )
    return
  }
  const result = outcome.result
  if (!result?.ok) {
    process.exitCode = 1
    console.error(
      'Extraction incomplete; canonical effects are unknown without an accounting receipt. Failure code: ' +
        (outcome.failure ?? safeFailureCode(result?.error, 'EXTRACTION_INCOMPLETE')),
    )
    console.error('Store close: ' + closeLabel(outcome.lifetime))
    console.error(SWEEP_INSPECTION_GUIDANCE)
    return
  }

  const s = result.value
  const followUpIncomplete =
    s.derivedRefreshPending === true ||
    s.forget?.incomplete === true ||
    (s.projectDocs?.pending ?? 0) > 0 ||
    s.projectDocs?.checkpointPending === true
  if (outcome.failure || followUpIncomplete) process.exitCode = 1
  console.log(
    c.bold(
      outcome.failure
        ? 'Extraction command incomplete — canonical receipt retained'
        : followUpIncomplete
          ? 'Extraction complete — follow-up incomplete'
          : 'Extraction complete',
    ) +
      '\n' +
      [
        '  Conversations processed: ' + s.conversationsProcessed,
        '  Facts extracted:         ' + s.factsExtracted,
        '  Memories created:        ' + s.memoriesCreated,
        '  Memories updated:        ' + s.memoriesUpdated,
        '  Memories invalidated:    ' + s.memoriesInvalidated,
        '  Store close:             ' + closeLabel(outcome.lifetime),
        ...(outcome.failure ? ['  Failure code:            ' + outcome.failure] : []),
      ].join('\n'),
  )
  if (s.forget) {
    console.log(
      'Scheduled forget: ' +
        s.forget.status +
        '; confirmed retired: ' +
        known(s.forget.forgotten) +
        '; index: ' +
        indexRefreshLabel(s.forget.indexRefresh),
    )
    if (s.forget.failureCode)
      console.error('Scheduled forget failure code: ' + s.forget.failureCode)
    if (s.forget.incomplete) console.error(SWEEP_INSPECTION_GUIDANCE)
    if (s.forget.indexRefreshPending) console.error(LEXICAL_REPAIR_GUIDANCE)
  }
  if (s.derivedRefreshPending) {
    console.error(
      'Canonical extraction commits remain acknowledged; journal-derived follow-up is pending.',
    )
    console.error(
      LEXICAL_REPAIR_GUIDANCE +
        ' This command does not rebuild profiles, embeddings or project documents.',
    )
  }
  if (s.projectDocs) {
    const docs = s.projectDocs
    console.log(
      'Project documents: ' +
        docs.status +
        '; projects requested: ' +
        docs.requested +
        '; verified: ' +
        docs.verified +
        ' (empty: ' +
        docs.verifiedEmpty +
        ')' +
        '; not applicable: ' +
        docs.notApplicable +
        '; pending: ' +
        docs.pending +
        '; deferred: ' +
        docs.deferred +
        ' (publication-time receipt; not a later freshness guarantee)',
    )
    if (docs.legacyUnverifiedJournals)
      console.log(
        'Legacy document attempts unverified: ' +
          docs.legacyUnverifiedJournals +
          '; historical journals were not upgraded or replayed.',
      )
    if (docs.checkpointPending)
      console.error(
        'Project document checkpoint pending; publication receipts retained, durable follow-up incomplete.',
      )
    if (docs.pending || docs.checkpointPending) {
      if (docs.diagnosticCodes.length)
        console.error('Project document codes: ' + docs.diagnosticCodes.join(', '))
      console.error(
        'Project document retry: after resolving any reported policy/access failure and runtime owner release, run dhakira extract. ' +
          'Committed sources are not re-extracted; pending projects resume in bounded batches, without repeating completed model follow-up. ' +
          'New unprocessed sources still use normal extraction. dhakira reindex does not repair documents.',
      )
    }
  }
  if (outcome.failure) console.error(SWEEP_INSPECTION_GUIDANCE)
}

/** Preserve a sweep receipt even when fact release or store close later fails. */
async function collectCliOperation<T>(
  kind: string,
  fallback: FailureCode,
  work: (config: WalletConfig, store: QMDStore) => Promise<T>,
): Promise<{
  result?: T
  failure?: FailureCode
  lifetime: CliStoreLifetime
  extractionDisabled?: true
}> {
  const lifetime: CliStoreLifetime = { opened: false, closeAttempted: false, closed: false }
  let result: T | undefined
  let failure: FailureCode | undefined
  try {
    const { loadConfig } = await import('./config/loader.js')
    const loaded = await loadConfig()
    if (!loaded.ok)
      return { lifetime, failure: safeFailureCode(loaded.error, 'CONFIGURATION_FAILED') }
    if (kind === 'cli-extract' && extractionMode(loaded.value.extraction) === 'off')
      return { lifetime, extractionDisabled: true }
    await withCliStore(
      loaded.value.walletDir,
      kind,
      true,
      async (store) => {
        result = await work(loaded.value, store)
      },
      lifetime,
    )
  } catch (error) {
    failure = safeFailureCode(error, fallback)
  }
  return { result, failure, lifetime }
}

function closeLabel(lifetime: CliStoreLifetime): string {
  return lifetime.closed
    ? 'confirmed'
    : lifetime.opened
      ? 'unconfirmed; ownership/recovery inspection required'
      : 'not opened'
}
const known = (value: number | boolean | null) => (value === null ? 'unknown' : String(value))

export async function commandConsolidate(): Promise<void> {
  const outcome = await collectCliOperation(
    'cli-consolidate',
    'CONSOLIDATION_INCOMPLETE',
    async (config, store) => {
      const { runConsolidation } = await import('./store/consolidate.js')
      return runConsolidation(config.walletDir, store, config.extraction)
    },
  )
  const s = consolidationReceipt(outcome.result, outcome.failure)
  if (s.incomplete) {
    process.exitCode = 1
    console.error(c.red('Consolidation incomplete; inspect confirmed and possible effects.'))
    if (s.sourcesSuperseded === null)
      console.error('Canonical effects are unknown; no accounting receipt was returned.')
  }
  console.log(
    c.bold(
      s.incomplete
        ? 'Consolidation incomplete — inspect partial effects'
        : 'Consolidation complete',
    ) +
      '\n' +
      [
        '  Clusters found:      ' + known(s.clustersFound),
        '  Merged:              ' + known(s.merged),
        '  Left as-is:          ' + known(s.leftAsIs),
        '  Sources superseded:  ' + known(s.sourcesSuperseded),
        '  Replacements stored: ' + known(s.replacementsPersisted),
        '  Partial clusters:    ' + known(s.partial),
        '  Failed clusters:     ' + known(s.failed),
        '  Index:               ' + indexRefreshLabel(s.indexRefresh),
        '  Store close:         ' + closeLabel(outcome.lifetime),
        ...(s.failureCode ? ['  Failure code:        ' + s.failureCode] : []),
        ...(outcome.result?.ok === false
          ? [
              '  Sweep failure code:  ' +
                safeFailureCode(outcome.result.error, 'CONSOLIDATION_INCOMPLETE'),
            ]
          : []),
      ].join('\n'),
  )
  if (s.incomplete) console.error(SWEEP_INSPECTION_GUIDANCE)
  if (s.indexRefreshPending) console.error(LEXICAL_REPAIR_GUIDANCE)
}

export async function commandForget(): Promise<void> {
  const outcome = await collectCliOperation(
    'cli-forget',
    'FORGET_SWEEP_INCOMPLETE',
    async (config, store) => {
      const { runForget } = await import('./store/forget.js')
      return runForget(config.walletDir, store)
    },
  )
  const s = forgetReceipt(outcome.result, outcome.failure)
  if (s.incomplete) {
    process.exitCode = 1
    console.error(c.red('Forget incomplete; confirmed effects are listed below.'))
    if (s.forgotten === null)
      console.error('Canonical effects are unknown; no accounting receipt was returned.')
    else if (s.mutationAttempted !== false)
      console.error('Counts are confirmed writes only; unconfirmed effects remain possible.')
  }
  console.log(
    c.bold(s.incomplete ? 'Forget incomplete — inspect partial effects' : 'Forget complete') +
      '\n' +
      [
        '  Scanned:             ' + known(s.scanned),
        '  Forgotten:           ' + known(s.forgotten),
        '  Expired:             ' + known(s.byReason.expired),
        '  Superseded-aged:     ' + known(s.byReason.supersededAged),
        '  Skipped (core):      ' + known(s.skippedCore),
        '  Failed attempts:     ' + known(s.failed),
        '  Status:              ' + s.status,
        '  Mutation attempted:  ' + known(s.mutationAttempted),
        '  Index:               ' + indexRefreshLabel(s.indexRefresh),
        '  Store close:         ' + closeLabel(outcome.lifetime),
        ...(s.failureCode ? ['  Failure code:        ' + s.failureCode] : []),
        ...(outcome.result?.ok === false
          ? [
              '  Sweep failure code:  ' +
                safeFailureCode(outcome.result.error, 'FORGET_SWEEP_INCOMPLETE'),
            ]
          : []),
      ].join('\n'),
  )
  if (s.incomplete) console.error(SWEEP_INSPECTION_GUIDANCE)
  if (s.indexRefreshPending) console.error(LEXICAL_REPAIR_GUIDANCE)
}

/** Explicit lexical-only repair, including no-op sweeps that cannot retry an index. */
export async function commandReindex(): Promise<void> {
  let attempted = false
  let updated = false
  const outcome = await collectCliOperation(
    'cli-reindex',
    'LEXICAL_REFRESH_FAILED',
    async (_config, store) => {
      attempted = true
      // Owned update handles canonical memories and verified turns. No embed,
      // extraction, synthesis, native warmup or raw filesystem fallback belongs here.
      await store.update({ collections: ['memories', 'turns'] })
      updated = true
    },
  )
  const complete = !outcome.failure && updated && outcome.lifetime.closed
  if (!complete) process.exitCode = 1
  const report = [
    complete ? 'Reindex complete (lexical only)' : 'Reindex incomplete (lexical only)',
    'Collections: memories, turns',
    'Update attempted: ' + attempted,
    'Index: ' +
      (updated
        ? 'updated (lexical only)'
        : attempted
          ? 'refresh failed; partial index effects possible'
          : 'not checked'),
    'Store close: ' + closeLabel(outcome.lifetime),
    ...(outcome.failure ? ['Failure code: ' + outcome.failure] : []),
    'Canonical mutations, embeddings and generated documents were not retried; delivery and maintenance readiness are unverified.',
  ].join('\n')
  if (complete) console.log(report)
  else {
    console.error(report)
    console.error(SWEEP_INSPECTION_GUIDANCE)
    console.error(LEXICAL_REPAIR_GUIDANCE)
  }
}

function joinPositional(args: string[]): string {
  return args.join(' ').trim()
}

interface RecordArgs {
  content: string
  preview: boolean
  inspect?: string
  eventId?: string
  expectedRevision?: string
  contentDigest?: string
  acknowledge: boolean
}
// record [--event-id <id>] [--] <text...>
// record --preview [--event-id <id>] -- <text...>
// record --event-id <id> --expected-revision <prv> --content-digest <digest> --acknowledge-paused -- <text...>
// record --inspect <id>
function parseRecordArgs(args: string[]): RecordArgs {
  const flags = new Map<string, string | true>()
  const positional: string[] = []
  let literal = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (literal) {
      positional.push(arg)
      continue
    }
    if (arg === '--') {
      literal = true
      continue
    }
    if (!arg.startsWith('-')) {
      positional.push(arg)
      continue
    }
    if (flags.has(arg)) throw new Error('invalid_record_flags')
    if (arg === '--preview' || arg === '--acknowledge-paused') flags.set(arg, true)
    else if (['--event-id', '--expected-revision', '--content-digest', '--inspect'].includes(arg)) {
      const value = args[++i]
      if (!value || value.startsWith('-')) throw new Error('invalid_record_flags')
      flags.set(arg, value)
    } else throw new Error('invalid_record_flags')
  }
  const value = (key: string) => flags.get(key) as string | undefined
  const preview = flags.has('--preview'),
    acknowledge = flags.has('--acknowledge-paused')
  const inspect = value('--inspect'),
    eventId = value('--event-id')
  const expectedRevision = value('--expected-revision'),
    contentDigest = value('--content-digest')
  const content = joinPositional(positional)
  if (
    (inspect && (flags.size !== 1 || positional.length || literal)) ||
    (preview && (acknowledge || expectedRevision || contentDigest || !literal)) ||
    (acknowledge && (!eventId || !expectedRevision || !contentDigest || !literal)) ||
    (!acknowledge && (expectedRevision || contentDigest)) ||
    ((preview || acknowledge || eventId) && !content) ||
    (eventId && !/^event_(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(eventId)) ||
    (inspect && !/^event_(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(inspect)) ||
    (expectedRevision && !/^prv_[a-f0-9]{64}$/.test(expectedRevision)) ||
    (contentDigest && !/^[a-f0-9]{64}$/.test(contentDigest))
  )
    throw new Error('invalid_record_flags')
  return { content, preview, inspect, eventId, expectedRevision, contentDigest, acknowledge }
}
export async function commandRecord(args: string[]): Promise<void> {
  let parsed: RecordArgs
  try {
    parsed = parseRecordArgs(args)
  } catch {
    console.error(
      'Invalid record flags. Use record --preview [--event-id <id>] -- <text>, or record --inspect <id>.',
    )
    process.exit(2)
  }
  if (!parsed.inspect && !parsed.content) {
    console.error('Usage: dhakira record [--event-id <id>] [--] <text...>')
    process.exit(1)
  }
  const {
    WalletRuntimeError,
    withWalletActivity,
    currentWalletRuntime,
    assertWalletRuntimeActivity,
  } = await import('./store/wallet-runtime.js')
  let eventId = parsed.inspect ?? parsed.eventId
  let failure = false
  try {
    const {
      checkOwnerRecordInput,
      confirmedOwnerRecord,
      inspectOwnerRecord,
      OwnerRecordError,
      parseOwnerRecordInput,
      previewOwnerRecord,
    } = await import('./owner-record-adapter.js')
    const { recordContentDigest } = await import('./capture/record-content.js')
    if (parsed.acknowledge && recordContentDigest(parsed.content) !== parsed.contentDigest)
      throw new OwnerRecordError('record_ack_required', eventId)
    const { loadConfig } = await import('./config/loader.js')
    const configResult = await loadConfig()
    if (!configResult.ok) throw new OwnerRecordError('unavailable', eventId)
    const config = configResult.value
    if (parsed.preview || parsed.inspect) {
      const observation = await withWalletActivity(
        config.walletDir,
        'cli-record-inspection',
        async () => {
          const owner = currentWalletRuntime()
          if (!owner) throw new OwnerRecordError('owner_required', eventId)
          return parsed.inspect
            ? inspectOwnerRecord(owner, parsed.inspect)
            : previewOwnerRecord(owner, {
                content: parsed.content,
                ...(eventId ? { eventId } : {}),
              })
        },
      )
      console.log(JSON.stringify(observation))
      failure = 'state' in observation && observation.state !== 'committed'
    } else {
      const { randomBytes } = await import('node:crypto')
      eventId ??= 'event_' + randomBytes(16).toString('hex')
      const input = parseOwnerRecordInput({
        content: parsed.content,
        eventId,
        ...(parsed.acknowledge
          ? {
              privacyAcknowledgment: {
                kind: 'record-while-paused',
                eventId,
                privacyRevision: parsed.expectedRevision,
                normalizedContentDigest: parsed.contentDigest,
              },
            }
          : {}),
      })
      // Retain identity before engine entry, including ordinary unpaused records.
      console.log('Record event: ' + eventId)
      if (config.incognito && !input.privacyAcknowledgment)
        throw new OwnerRecordError('record_ack_required', eventId)
      const lifetime: CliStoreLifetime = { opened: false, closeAttempted: false, closed: false }
      const result = await withCliStore(
        config.walletDir,
        'cli-record',
        false,
        async (store) => {
          const { getStoreRuntime } = await import('./retrieval/store.js')
          const owner = getStoreRuntime(store)
          if (!owner) throw new OwnerRecordError('owner_required', eventId)
          const checked = await checkOwnerRecordInput(owner, input)
          const { recordTurn } = await import('./capture/record.js')
          return recordTurn(config.walletDir, input.content, {
            store,
            eventId: checked.eventId,
            incognito: config.incognito || checked.privacy.paused === true,
            ...(input.privacyAcknowledgment
              ? { privacyAcknowledgment: input.privacyAcknowledgment }
              : {}),
            capture: { authorize: () => assertWalletRuntimeActivity(config.walletDir) },
          })
        },
        lifetime,
      )
      if (!lifetime.closed || !result.ok || !confirmedOwnerRecord(result.value, eventId)) {
        console.error(
          'Record unconfirmed. Inspect event ' + eventId + ' before any further action.',
        )
        failure = true
      } else {
        console.log(
          'Recorded as turn ' +
            result.value.id +
            '; event ' +
            eventId +
            '; durable local source; duplicate: ' +
            result.value.duplicate +
            '.',
        )
        console.log(
          result.value.indexed
            ? 'Lexical registration complete; no extraction or embeddings.'
            : 'Saved locally; lexical registration pending/not rechecked; no extraction or embeddings.',
        )
      }
    }
  } catch (error) {
    // Preserve typed ownership failures for callers, but never leak their native messages.
    if (error instanceof WalletRuntimeError)
      throw new WalletRuntimeError(
        error.code,
        'Record unavailable or unconfirmed; no direct-wallet fallback.' +
          (eventId ? ' Inspect event ' + eventId + '.' : ''),
      )
    const { OwnerRecordError } = await import('./owner-record-adapter.js')
    const code = error instanceof OwnerRecordError ? error.code : 'record_unconfirmed'
    console.error(
      'Record ' +
        code +
        '.' +
        (eventId ? ' Inspect event ' + eventId + '.' : '') +
        ' No automatic retry.',
    )
    failure = true
  }
  if (failure) process.exit(1)
}

function parseSearchArgs(args: string[]): { query: string; limit: number } {
  const positional: string[] = []
  let limit = 5

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--limit') {
      const parsed = Number.parseInt(args[i + 1] ?? '', 10)
      if (!Number.isNaN(parsed)) limit = Math.min(50, Math.max(1, parsed))
      i++
      continue
    }
    positional.push(arg)
  }

  return { query: joinPositional(positional), limit }
}

function formatSearchTimestamp(timestamp: string): string {
  const d = new Date(timestamp)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function oneLineSnippet(text: string): string {
  const singleLine = text.replace(/\s+/g, ' ').trim()
  return singleLine.length > 200 ? `${singleLine.slice(0, 200).trimEnd()}…` : singleLine
}

export async function commandSearch(args: string[]): Promise<void> {
  const { query, limit } = parseSearchArgs(args)
  if (query.length === 0) {
    console.error(c.red('Usage: dhakira search "query"'))
    process.exit(1)
  }

  const { loadConfig } = await import('./config/loader.js')
  const configResult = await loadConfig()
  if (!configResult.ok) {
    console.error(c.red(`Failed to load config: ${configResult.error.message}`))
    process.exit(1)
  }

  const result = await withCliStore(
    configResult.value.walletDir,
    'cli-search',
    false,
    async (store) => {
      const { searchTurns } = await import('./retrieval/search.js')
      return searchTurns(store, { query, limit })
    },
  )
  if (!result.ok) {
    console.error(c.red(`Search failed: ${result.error.message}`))
    process.exit(1)
  }

  if (result.value.length === 0) {
    console.log(c.dim('No matching turns found.'))
    return
  }

  const lines = result.value.map(({ turnPair }) =>
    [
      `${c.dim(`[${formatSearchTimestamp(turnPair.timestamp)}]`)} ${c.cyan(turnPair.tool)} · #${turnPair.id.slice(-6)}`,
      `User: ${oneLineSnippet(turnPair.userContent)}`,
      `Assistant: ${oneLineSnippet(turnPair.assistantContent)}`,
    ].join('\n'),
  )
  console.log(lines.join('\n\n'))
}

export async function commandProfile(): Promise<void> {
  const { loadConfig } = await import('./config/loader.js')
  const configResult = await loadConfig()
  if (!configResult.ok) {
    console.error(c.red(`Failed to load config: ${configResult.error.message}`))
    process.exit(1)
  }

  const walletDir = configResult.value.walletDir
  const { withWalletActivity } = await import('./store/wallet-runtime.js')
  let lastUpdated: Date | undefined
  const profileResult = await withWalletActivity(walletDir, 'cli-profile', async () => {
    const { loadProfile } = await import('./injection/profile.js')
    const result = await loadProfile(walletDir)
    try {
      lastUpdated = (await stat(join(walletDir, 'profile.md'))).mtime
    } catch {
      /* Missing profile is allowed. */
    }
    return result
  })
  if (!profileResult.ok) {
    console.error(c.red(`Failed to load profile: ${profileResult.error.message}`))
    process.exit(1)
  }

  const profile = profileResult.value
  if (profile.trim().length === 0) {
    console.log(
      c.dim(
        'No profile yet. Still learning about you — keep using your AI tools and run `dhakira extract` to generate a profile.',
      ),
    )
    return
  }

  const profilePath = join(walletDir, 'profile.md')
  console.log(`${c.bold('Profile')} ${c.dim(`(${profilePath})`)}\n`)
  console.log(profile)

  if (lastUpdated) console.log(c.dim(`Last updated: ${relativeTime(lastUpdated)}`))
}

// ---------------------------------------------------------------------------
// doctor — recall latency vs the 1.5s hook budget (D2)
// ---------------------------------------------------------------------------

export async function commandDoctor(): Promise<void> {
  const { loadConfig } = await import('./config/loader.js')
  const configResult = await loadConfig()
  if (!configResult.ok) {
    console.error(c.red(`Failed to load config: ${configResult.error.message}`))
    process.exit(1)
  }

  const runtime = await inspectCliRuntime(configResult.value.walletDir)
  const { runDoctor } = await import('./doctor.js')
  // Doctor may delegate to the daemon. Its fallback must still own the entire
  // diagnostic, and a swallowed backend-close error cannot become CLI success.
  let diagnosticStore: QMDStore | undefined
  const openStore = async (walletDir: string) => {
    if (runtime.status !== 'unlocked') {
      const { WalletRuntimeError } = await import('./store/wallet-runtime.js')
      return {
        ok: false as const,
        error: new WalletRuntimeError(
          runtime.status === 'live' ? 'WALLET_RUNTIME_BUSY' : 'WALLET_RUNTIME_RECOVERY_REQUIRED',
          'daemon-not-reached; direct diagnostic fallback refused',
        ),
      }
    }
    const { createWalletStore } = await import('./retrieval/store.js')
    const opened = await createWalletStore(walletDir, { modelsResident: false })
    if (!opened.ok) return opened
    diagnosticStore = opened.value
    // The CLI closes after the diagnostic settles, outside its activity.
    return {
      ok: true as const,
      value: new Proxy(opened.value, {
        get(target, key, receiver) {
          return key === 'close' ? async () => {} : Reflect.get(target, key, receiver)
        },
      }),
    }
  }
  const report = await (async () => {
    try {
      if (runtime.status !== 'unlocked')
        return await runDoctor({ config: configResult.value, openStore })
      const { withWalletActivity } = await import('./store/wallet-runtime.js')
      return await withWalletActivity(configResult.value.walletDir, 'cli-doctor', () =>
        runDoctor({ config: configResult.value, openStore }),
      )
    } finally {
      await diagnosticStore?.close()
    }
  })()
  if (runtime.status !== 'unlocked') {
    console.log(
      c.dim(
        runtime.status === 'live'
          ? 'Runtime owner is live; daemon readiness/drain state is separate. An unreachable daemon does not permit direct-wallet fallback.'
          : 'WALLET_RUNTIME_RECOVERY_REQUIRED: runtime ownership was not released; direct-wallet fallback is unavailable.',
      ),
    )
  }
  const { recall } = report
  if (recall.path === 'error') process.exitCode = 1

  const pathLabel: Record<typeof recall.path, string> = {
    daemon: 'daemon /api/recall (local response, not tool delivery)',
    disabled: 'disabled by incognito',
    hybrid: 'hybrid (in-process; retrieval only)',
    'retrieval-only': 'in-process candidates (retrieval mode and delivery not asserted)',
    'bm25-deadline': `BM25 — hybrid missed the ${report.hybridDeadlineMs} ms deadline`,
    'bm25-only': 'BM25 only — search models not downloaded',
    error: 'failed',
  }
  const budgetNote = `${c.dim(`(budget ${report.hookBudgetMs} ms · hybrid deadline ${report.hybridDeadlineMs} ms)`)}`
  const timeColor = recall.measuredMs < report.hookBudgetMs ? c.green : c.red
  const verdictLine =
    report.verdict === 'pass'
      ? c.green(
          'PASS — this query returned evidence inside the budget; correctness still needs verification',
        )
      : c.yellow('WARN — see notes')

  console.log(`
  ${c.bold('dhakira doctor')}
  ${c.dim('━━━━━━━━━━━━━━')}
  Daemon API:  ${report.daemonRunning ? c.green('reachable') : c.dim('not reached; runtime state not inferred')} ${c.dim(`(${configResult.value.dashboard.host}:${configResult.value.dashboard.port})`)}
  Model cache: ${report.modelsPresent ? 'files detected' : 'incomplete or absent'}
  Preference:  ${c.dim('retrieval.modelsResident')} = ${report.modelsResident} (not proof of active models)
  Recall path: ${pathLabel[recall.path]}
  Recall time: ${timeColor(`${recall.measuredMs} ms`)} ${budgetNote}
  ${recall.path === 'daemon' ? 'Prepared turns' : 'Retrieved candidates'}: ${recall.turnCount}
  Prepared claims: ${recall.claimCount ?? 0}${
    report.daemonMetrics
      ? `\n  Timeouts:    ${report.daemonMetrics.recallTimeouts} of ${report.daemonMetrics.recallCount} recalls reached the hybrid deadline since daemon start`
      : ''
  }
  Verdict:     ${verdictLine}
`)
  for (const note of report.notes) console.log(`  ${c.dim('•')} ${note}`)
  if (report.notes.length > 0) console.log('')
}

/** Owner operations are HTTP-only. Never fall back to a local store on failure. */
export async function commandOwner(args: string[]): Promise<void> {
  const { runOwnerCommand, OWNER_USAGE } = await import('./cli-owner.js')
  if (!args.length || ['help', '--help', '-h'].includes(args[0])) {
    console.log(OWNER_USAGE)
    return
  }
  const { loadConfig } = await import('./config/loader.js')
  const config = await loadConfig()
  if (!config.ok) throw config.error
  process.exitCode = await runOwnerCommand(args, { port: config.value.dashboard.port })
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

async function run(): Promise<void> {
  const command = process.argv[2] ?? 'help'
  const args = process.argv.slice(3)

  switch (command) {
    case 'init':
      await commandInit()
      break
    case 'start':
      await commandStart(args)
      break
    case 'stop':
      await commandStop()
      break
    case 'status':
      await commandStatus()
      break
    case 'record':
      await commandRecord(args)
      break
    case 'search':
      await commandSearch(args)
      break
    case 'profile':
      await commandProfile()
      break
    case 'reset':
      await commandReset()
      break
    case 'connect':
      await commandConnect(args[0] ?? '')
      break
    case 'disconnect':
      await commandDisconnect(args[0] ?? '')
      break
    case 'extract':
      await commandExtract()
      break
    case 'consolidate':
      await commandConsolidate()
      break
    case 'forget':
      await commandForget()
      break
    case 'reindex':
      await commandReindex()
      break
    case 'owner':
      await commandOwner(args)
      break
    case 'doctor':
      await commandDoctor()
      break
    case '--version':
    case '-V': {
      console.log(await packageVersion())
      break
    }
    case 'help':
    case '--help':
    case '-h':
      printHelp()
      break
    default:
      console.error(`\n  ${c.red(`Unknown command: ${command}`)}`)
      printHelp()
      process.exit(1)
  }
}

let entryPath = process.argv[1] ?? ''
try {
  entryPath = realpathSync(entryPath)
} catch {
  // Fall back to argv[1] for unusual launchers where the entry path is not on disk.
}

if (import.meta.url === pathToFileURL(entryPath).href) {
  run().catch((err: unknown) => {
    console.error(c.red(`Fatal: ${String(err)}`))
    process.exit(1)
  })
}
