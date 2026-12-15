// Text only: safe to test without importing the CLI, config, wallet or runtime.
export type OnboardingSurface = 'init' | 'claude-code' | 'codex' | 'help'

export function onboardingGuidance(surface: OnboardingSurface): string {
  const setup = {
    init: 'Leave this terminal open: init starts Dhakira in the foreground. Connect in another terminal. Back up account-wide settings first. Hooks can save turns locally before sharing is enabled.',
    'claude-code': 'Reopen Claude Code. Review the two Dhakira hook commands before using them.',
    codex:
      'Open Codex, run /hooks, and trust the two Dhakira entries only after you verify their commands.',
    help: 'Back up your account-wide settings before connecting. In Codex, review both commands with /hooks.',
  }[surface]
  return [
    setup,
    'Init/connect do not grant sharing consent. With the daemon running, open the dashboard → Connections & privacy → Review memory sharing.',
    'Read the boundary, tick the acknowledgment, then explicitly enable same-project sharing. Unscoped legacy history stays inspect-only.',
    'Sharing consent does not resume a paused wallet or establish owner availability.',
    'Verify a completed capture in Source memory, then source-linked recall in your other tool in the same project. Indexing, delivered context and usefulness each need separate verification.',
  ].join('\n  ')
}
