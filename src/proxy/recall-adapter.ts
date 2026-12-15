// Delivery-edge scope bookkeeping. The pure resolver and privacy policy stay authoritative.
import type { QMDStore } from '@tobilu/qmd'
import type { WalletConfig } from '../config/schema.js'
import {
  type PreparedRecall,
  type RecallResult,
  recallOnce,
  takePreparedRecall,
} from '../recall.js'
import { computeContextFingerprint } from '../store/fingerprint.js'
import { readGitIdentity } from '../store/git-identity.js'
import type { PrivacyScope } from '../store/owner-privacy.js'
import {
  canonicalProjectId,
  type ProjectSignals,
  resolveProjectId,
  sniffCwd,
} from '../store/project.js'
import type { WalletRuntime } from '../store/wallet-runtime.js'
import type { NormalizedRequest } from './types.js'

/** Ask the same resolver with each accumulated rung; never infer authority from an ID prefix. */
export function resolveProjectScope(signals: ProjectSignals): {
  projectId: string
  projectSource: PrivacyScope['projectSource']
} {
  const projectId = resolveProjectId(signals)
  const explicit = resolveProjectId({ explicitTag: signals.explicitTag })
  if (explicit !== 'global') return { projectId, projectSource: 'explicit' }
  if (canonicalProjectId(signals.explicitTag) === 'global')
    return { projectId, projectSource: 'unknown' }
  if (resolveProjectId({ gitRemote: signals.gitRemote }) !== 'global')
    return { projectId, projectSource: 'git' }
  if (resolveProjectId({ gitRoot: signals.gitRoot, cwd: signals.cwd }) !== 'global')
    return { projectId, projectSource: 'folder' }
  return { projectId, projectSource: projectId === 'global' ? 'unknown' : 'fingerprint' }
}

// Capture and recall share the exact once-gathered evidence for this request.
const scopes = new WeakMap<NormalizedRequest, Promise<PrivacyScope & { projectId: string }>>()
export function gatherProxyRecallScope(
  normalized: NormalizedRequest,
): Promise<PrivacyScope & { projectId: string }> {
  const cached = scopes.get(normalized)
  if (cached) return cached
  const gathered = (async (): Promise<PrivacyScope & { projectId: string }> => {
    const origin = { tool: normalized.tool, nativeSessionId: null }
    try {
      const payload = [
        normalized.systemPrompt ?? '',
        ...normalized.messages.map((m) => m.content),
      ].join('\n')
      const cwd = sniffCwd(payload) ?? undefined
      const git = cwd === undefined ? {} : await readGitIdentity(cwd)
      return Object.freeze({
        ...resolveProjectScope({
          explicitTag: normalized.rawHeaders['x-dhakira-project'],
          ...git,
          cwd,
          fingerprint: computeContextFingerprint(normalized.systemPrompt),
        }),
        ...origin,
      })
    } catch {
      return Object.freeze({ projectId: 'global', projectSource: 'unknown', ...origin })
    }
  })()
  scopes.set(normalized, gathered)
  return gathered
}

/** The same production factory is used by startup and native integration tests. */
export function createProxyRecall(deps: {
  store: QMDStore
  config: WalletConfig
  runtime: WalletRuntime
  onPrepared?: (result: RecallResult) => Promise<void>
}): (normalized: NormalizedRequest) => Promise<PreparedRecall | null> {
  return (normalized) =>
    deps.runtime.run('recall:proxy', async () => {
      const query = [...normalized.messages].reverse().find((m) => m.role === 'user')?.content ?? ''
      if (!query) return null
      const result = await recallOnce(
        { ...deps, resolveScope: () => gatherProxyRecallScope(normalized) },
        { query, normalized },
      )
      const prepared = takePreparedRecall(result)
      if (!prepared) return null
      // Keep private authority across the marker/diagnostic await; text is only a delta.
      await deps.onPrepared?.(result)
      return prepared
    })
}
