// Known-pattern secret filtering at capture and egress (not universal detection).
import type { Result } from '../proxy/types.js'
import { createLogger } from '../utils/logger.js'

export interface RedactResult {
  cleaned: string
  redactedCount: number
}

/**
 * Ordered list of secret patterns. Each entry has a human-readable name (for
 * logging) and a regex that captures the sensitive value in group 1.
 *
 * Design notes:
 * - We match the prefix + the token so the replacement preserves the prefix
 *   where possible, making redacted output easier to understand.
 * - Each regex uses /d indices (supported by Node >=22) to identify group 1's
 *   actual span, even when the same value also occurs in its label.
 * - Patterns are applied in order; later patterns act on the already-cleaned text.
 * - This finite list is best-effort filtering, not universal secret detection.
 */
const SECRET_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  // PEM private-key blocks (RSA/EC/OPENSSH/PGP/…) — whole block, applied FIRST so
  // the base64 body never leaks through a later, narrower pattern.
  {
    name: 'pem-private-key',
    pattern:
      /(-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----)/dg,
  },
  // OpenAI-style keys: sk-..., sk-proj-...
  {
    name: 'openai-key',
    pattern: /\b(sk-(?:proj-)?[A-Za-z0-9_-]{20,})\b/dg,
  },
  // Anthropic keys
  {
    name: 'anthropic-key',
    pattern: /\b(sk-ant-[A-Za-z0-9_-]{20,})\b/dg,
  },
  // Generic "key-" prefixed tokens
  {
    name: 'generic-key',
    pattern: /\b(key-[A-Za-z0-9_-]{16,})\b/dg,
  },
  // GitHub PATs
  {
    name: 'github-pat',
    pattern: /\b(ghp_[A-Za-z0-9]{36,})\b/dg,
  },
  // GitHub fine-grained PATs
  {
    name: 'github-fine-grained',
    pattern: /\b(github_pat_[A-Za-z0-9_]{50,})\b/dg,
  },
  // AWS access key IDs
  {
    name: 'aws-access-key',
    pattern: /\b(AKIA[A-Z0-9]{16})\b/dg,
  },
  // AWS secret access keys (typically 40-char base64-like after label)
  {
    name: 'aws-secret',
    pattern:
      /(?:aws_secret(?:_access)?_key|AWS_SECRET(?:_ACCESS)?_KEY)\s*[=:]\s*["']?([A-Za-z0-9/+]{40})["']?/dgi,
  },
  // JWT tokens (three base64url segments)
  {
    name: 'jwt',
    pattern: /\b(ey[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/dg,
  },
  // Bearer tokens in Authorization headers or inline
  {
    name: 'bearer-token',
    pattern: /\bBearer\s+([A-Za-z0-9_\-.+/]{20,})\b/dgi,
  },
  // Inline password assignments: password is X, my password: X, password = X, and
  // (v0.3.1) JSON/YAML-quoted keys: "password": "X", 'passwd': 'X'.
  {
    name: 'inline-password',
    pattern:
      /(?:password\s+is\s+|my\s+password[:\s]\s*|["']?passw(?:or)?d["']?\s*[=:]\s*)["']?([^\s"',;]{8,})["']?/dgi,
  },
  // token: <value> or token = <value>
  {
    name: 'token-label',
    pattern: /\btoken\s*[=:]\s*["']?([A-Za-z0-9_\-.+/]{20,})["']?/dgi,
  },

  // ---- v0.3.1 additions (audit D5) ------------------------------------------
  // Slack tokens: xoxb- (bot), xoxa- (app), xoxp- (user), xoxr- (refresh), xoxs- (session)
  {
    name: 'slack-token',
    pattern: /\b(xox[abprs]-[A-Za-z0-9-]{10,})\b/dg,
  },
  // Stripe secret / restricted keys (live and test — a leaked test key is still a credential)
  {
    name: 'stripe-key',
    pattern: /\b((?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,})\b/dg,
  },
  // Google API keys
  {
    name: 'google-api-key',
    pattern: /\b(AIza[0-9A-Za-z_-]{35})\b/dg,
  },
  // Credentials embedded in URLs: scheme://user:pass@host (postgres://, redis://, https://…).
  // The user part may be empty (redis://:password@host).
  {
    name: 'url-userinfo',
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/([^\s/@:]*:[^\s/@]+)@/dgi,
  },
  // HTTP Basic auth header value (label-anchored so prose like "Basic Configuration" is safe)
  {
    name: 'basic-auth',
    pattern: /\bAuthorization\s*:\s*Basic\s+([A-Za-z0-9+/=]{8,})/dgi,
  },
  // Env-style assignments whose NAME says it's a secret and whose value is ≥ 20 chars:
  // OPENAI_API_KEY=…, DB_PASSWORD=…, export GITHUB_TOKEN="…"
  {
    name: 'env-secret',
    pattern:
      /\b[A-Z][A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIALS?)[A-Z0-9_]*\s*=\s*["']?([^\s"']{20,})["']?/dg,
  },
  // Email addresses (PII)
  {
    name: 'email',
    pattern: /\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/dg,
  },
]

const logger = createLogger('capture:secrets')

/**
 * Scan `text` for known secret patterns and replace each detected secret with
 * `[REDACTED]`. Returns the cleaned string and a count of new replacements.
 * Existing markers are left unchanged and are not counted again. Diagnostics
 * contain pattern names only, never the matched content.
 */
export function redactSecrets(text: string): RedactResult {
  let cleaned = text
  let redactedCount = 0

  for (const { name, pattern } of SECRET_PATTERNS) {
    // Reset lastIndex since we reuse compiled regexes with the /g flag. Read
    // all offsets from one immutable input; replacements can change its length.
    pattern.lastIndex = 0
    const parts: string[] = []
    let cursor = 0
    let replacements = 0

    for (const match of cleaned.matchAll(pattern)) {
      // Group 1 is the secret. Fail closed to the full match if a future pattern
      // omits the capture/indices; never search for an equal substring instead.
      const [start, end] = match.indices?.[1] ?? [match.index, match.index + match[0].length]
      if (cleaned.slice(start, end) === '[REDACTED]') continue

      parts.push(cleaned.slice(cursor, start), '[REDACTED]')
      cursor = end
      replacements++
    }

    if (replacements > 0) {
      parts.push(cleaned.slice(cursor))
      cleaned = parts.join('')
      redactedCount += replacements
      logger.warn('Secret redacted', { type: name })
    }
  }

  return { cleaned, redactedCount }
}

/**
 * Convenience wrapper that returns a Result so callers can use the standard
 * error-as-value pattern if they need it (e.g. in async pipelines).
 */
export function safeRedactSecrets(text: string): Result<RedactResult> {
  try {
    return { ok: true, value: redactSecrets(text) }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err : new Error(String(err)),
    }
  }
}
