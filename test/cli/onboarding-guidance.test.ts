// Pure text execution only. CLI and README are inspected as text, never imported.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { onboardingGuidance } from '../../src/cli-onboarding.js'

const cli = readFileSync(new URL('../../src/cli.ts', import.meta.url), 'utf8')
const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8')

describe('first-run onboarding guidance', () => {
  it.each([
    'init',
    'claude-code',
    'codex',
    'help',
  ] as const)('R5 %s explains separate setup, consent and verification in actual CLI copy', (surface) => {
    const text = onboardingGuidance(surface)
    expect(text).toContain('Init/connect do not grant sharing consent')
    expect(text).toContain('Connections & privacy → Review memory sharing')
    expect(text).toContain('tick the acknowledgment, then explicitly enable same-project sharing')
    expect(text).toContain('Unscoped legacy history stays inspect-only')
    expect(text).toContain('does not resume a paused wallet or establish owner availability')
    expect(text).toContain('Verify a completed capture in Source memory')
    expect(text).toContain('source-linked recall in your other tool in the same project')
    expect(text).toContain(
      'Indexing, delivered context and usefulness each need separate verification',
    )
    expect(cli).toContain(`onboardingGuidance('${surface}')`)
    expect(text).not.toMatch(/will remember|recall injects on each prompt/i)
  })
  it('R5 Codex trust is distinct from sharing and init/connect make no automatic-recall promise', () => {
    expect(onboardingGuidance('codex')).toContain('run /hooks, and trust the two Dhakira entries')
    expect(cli).not.toContain('Recall injects on each prompt')
    expect(cli).not.toContain('Go build something. Dhakira will remember.')
    expect(cli).toContain("import { onboardingGuidance } from './cli-onboarding.js'")
  })
  it('R5 README explains explicit consent and unavailable reset without erasure claims', () => {
    expect(readme).toContain(
      'Setting up Dhakira, connecting a tool or opening the dashboard doesn’t turn on sharing',
    )
    expect(readme).toContain('tick the acknowledgment')
    expect(readme).toContain(
      'Enabling sharing won’t resume a paused wallet or start a stopped service',
    )
    expect(readme).toContain(
      'Sharing permission alone doesn’t tell you whether a conversation was saved, indexed, delivered or useful',
    )
    expect(readme).toContain('Dhakira doesn’t offer secure erasure')
    expect(readme).toContain('dhakira reset        Unavailable. This command deletes nothing.')
    expect(readme).not.toContain('Delete your wallet and start fresh')
    expect(readme).not.toContain('delete anything in `~/.dhakira/conversations/` at any time')
    expect(readme).toContain('Deleting one archive doesn’t remove every copy')
    expect(readme).toContain(
      'You can still inspect saved sources, and your sharing choice stays the same',
    )
    expect(readme).not.toContain('Cross-project knowledge still appears')
    expect(readme).not.toContain('Two commands and Claude Code or Codex has memory')
  })
})

it('readiness repair F3 stop help and README describe a shutdown request, not mere inspection', () => {
  const help = cli.slice(
    cli.indexOf('function printHelp()'),
    cli.indexOf('async function commandInit()'),
  )
  expect(help).toContain('Request shutdown from the verified owner')
  expect(help).toContain('Drain/resource closure is reported separately')
  expect(help).toContain('process exit and maintenance readiness are not promised')
  expect(readme).toContain('dhakira stop         Ask the service running your wallet to shut down')
  expect(readme).toContain(
    'reports separately when the service has finished pending work and closed its resources',
  )
  expect(readme).toContain(
    'doesn’t prove the process has exited or that it’s safe to modify the wallet',
  )
  expect(help).not.toContain('Inspect safe shutdown availability')
  expect(readme).not.toContain('Inspect safe shutdown availability')
})

it('distinguishes the foreground daemon from later restarts and gives a falsifiable handoff', () => {
  expect(onboardingGuidance('init')).toMatch(/leave this terminal open/i)
  expect(onboardingGuidance('init')).toMatch(/another terminal/i)
  expect(readme).toMatch(/foreground/i)
  expect(readme).toContain('Refresh sources')
  expect(readme).toContain('Juniper-47')
  expect(readme).not.toMatch(/Every AI session starts from zero|On first launch, Dhakira downloads/)
  expect(cli).not.toContain('downloaded on first use')
})

it('keeps first launch in one terminal without registering another copy at login', () => {
  const init = cli.slice(
    cli.indexOf('async function commandInit()'),
    cli.indexOf('export async function commandStart'),
  )
  expect(init).not.toMatch(/launchctl|systemctl|[Ll]aunchAgents|automatically on login|spawn\(/)
  expect(init).not.toMatch(/\bnpx\b/)
  expect(init.match(/await main\(\)/g)).toHaveLength(1)
  expect(init).toContain('dhakira start -d')
  expect(init).toContain('No changes made')
})

it('explains the account-wide hook change before setup and points to status after it', () => {
  const connect = cli.slice(
    cli.indexOf('async function commandConnect'),
    cli.indexOf('async function commandDisconnect'),
  )
  expect(connect).not.toContain('parked for a later ticket')
  expect(connect).toContain('dhakira status')
  expect(connect).not.toContain('Make sure Dhakira is running:')
  expect(onboardingGuidance('init')).toContain('account-wide')
  expect(onboardingGuidance('init')).toContain('before sharing')
})

it('starts with the product promise, not an upgrade or an experiment', () => {
  expect(readme).toContain('Your AI, with memory.')
  expect(readme).toContain('Dhakira is a local memory engine for Claude Code and Codex.')
  expect(readme).toContain('before you turn on sharing')
  expect(readme).toContain('may go to its provider')
  expect(readme).not.toMatch(
    /wait for 0\.|already have a wallet|0\.3\.|experiment|dual write|never leaves your machine/i,
  )
})

it('checks the command and wallet before installation, then asks for both clients’ review', () => {
  const install = readme.search(/^(?:git clone --depth 1|npm install -g dhakira@)/m)
  expect(install).toBeGreaterThan(0)
  const beforeSetup = readme.slice(0, install)
  expect(beforeSetup).toContain('command -v dhakira')
  expect(beforeSetup).toContain('npm list -g dhakira --depth=0')
  expect(beforeSetup).toContain('~/.dhakira/')
  expect(beforeSetup).toContain('(guides/handoff.md#upgrading)')
  expect(readme).toContain('In each tool, review both Dhakira commands')
  expect(readme).toContain('If the recall request times out after 1.5 seconds')
})
