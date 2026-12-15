// Path roles only, NEVER content validity, export permission or maintenance authority.
// Keep the runtime-control classifier first, even for an otherwise unknown root.
import { classifyRuntimeControlPath } from './runtime-lease-namespace.js'

export type WalletArtifact =
  | 'control'
  | 'unsupported-path'
  | 'container'
  | 'capture-plan'
  | 'capture-marker'
  | 'turn'
  | 'archive'
  | 'fact'
  | 'lifecycle-state'
  | 'lifecycle-operation'
  | 'policy'
  | 'lineage-registry'
  | 'lineage-fence'
  | 'extraction-journal'
  | 'extraction-state'
  | 'staging'
  | 'profile'
  | 'project-document'
  | 'derived-sqlite'
  | 'sensitive-config'
  | 'advisory-state'
  | 'diagnostic-unverified'
  | 'cache-unverified'
  | 'unknown'

export interface WalletPathRole {
  artifact: WalletArtifact
  expected: 'file' | 'directory' | 'excluded' | 'unsupported'
}

/** Broad historical content directories retain Unicode descendants. Names are
 * hints for later validators, not evidence of record IDs, schema or completeness. */
export function classifyWalletInventoryPath(path: string): WalletPathRole {
  const control = classifyRuntimeControlPath(path)
  if (control === 'reserved') return { artifact: 'control', expected: 'excluded' }
  if (control === 'invalid') return { artifact: 'unsupported-path', expected: 'unsupported' }
  const parts = path.split('/')
  const leaf = parts[parts.length - 1]
  const parent = parts.slice(0, -1).join('/')
  const root = parts[0]
  const directory = (artifact: WalletArtifact = 'container'): WalletPathRole => ({
    artifact,
    expected: 'directory',
  })
  const file = (artifact: WalletArtifact): WalletPathRole => ({ artifact, expected: 'file' })
  const knownParent =
    !parent ||
    /^(memories|turns|conversations)(\/.*)?$/.test(parent) ||
    /^(projects|sources\/capture-plans|sources\/captures|\.lifecycle|\.lifecycle\/operations|\.automatic-lineage|\.automatic-lineage\/sources|\.extraction-journal)$/.test(
      parent,
    )
  if (knownParent && /^\.atomic-[a-f0-9]{24}$/.test(leaf)) return file('staging')
  if (
    /^(turns|conversations)(\/.*)?$/.test(parent) ||
    /^(sources\/capture-plans|sources\/captures)$/.test(parent)
  ) {
    if (/^\..+\.[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp$/.test(leaf)) return file('staging')
  }
  if (['memories', 'turns', 'conversations'].includes(root)) {
    if (parts.length === 1 || !leaf.includes('.')) return directory()
    if (leaf.endsWith('.md'))
      return file(root === 'memories' ? 'fact' : root === 'turns' ? 'turn' : 'archive')
  }
  if (path === 'sources' || path === 'sources/capture-plans' || path === 'sources/captures')
    return directory()
  if (parts.length === 3 && leaf.endsWith('.json')) {
    if (parent === 'sources/capture-plans') return file('capture-plan')
    if (parent === 'sources/captures') return file('capture-marker')
    if (parent === '.lifecycle/operations') return file('lifecycle-operation')
    if (parent === '.automatic-lineage/sources') return file('lineage-fence')
  }
  if (
    [
      '.lifecycle',
      '.lifecycle/operations',
      '.automatic-lineage',
      '.automatic-lineage/sources',
      '.extraction-journal',
      'projects',
    ].includes(path)
  )
    return directory()
  if (parent === '.extraction-journal' && leaf.endsWith('.json')) return file('extraction-journal')
  if (parent === 'projects' && leaf.endsWith('.md')) return file('project-document')
  const fixed: Record<string, WalletArtifact> = {
    '.lifecycle/state.json': 'lifecycle-state',
    '.lifecycle/policy.json': 'policy',
    '.automatic-lineage/registry.json': 'lineage-registry',
    '.extraction-state.json': 'extraction-state',
    'profile.md': 'profile',
    'config.yaml': 'sensitive-config',
    '.first-injection-done': 'advisory-state',
    'wallet.sqlite': 'derived-sqlite',
    'wallet.sqlite-wal': 'derived-sqlite',
    'wallet.sqlite-shm': 'derived-sqlite',
    'wallet.sqlite-journal': 'derived-sqlite',
  }
  if (Object.hasOwn(fixed, path)) return file(fixed[path])
  // No current in-wallet debug/log/cache directory writer was found. Retained or
  // user-added artifacts are explicit blockers, not silently blessed omissions.
  if (
    ['debug', '.debug', 'logs', '.logs'].includes(root) ||
    (parts.length === 1 && leaf.endsWith('.log'))
  )
    return { artifact: 'diagnostic-unverified', expected: 'unsupported' }
  if (['cache', '.cache', 'models'].includes(root))
    return { artifact: 'cache-unverified', expected: 'unsupported' }
  return { artifact: 'unknown', expected: 'unsupported' }
}
