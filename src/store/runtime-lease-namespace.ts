// Metadata-only classification. Call BEFORE opening/sniffing/hashing/copying any
// candidate. The SQLite inode and ALL descendants/sidecars stay in place even
// after close. A path exclusion is not permission to follow symlinks/hard links.
export const RUNTIME_LEASE_DIRECTORY = '.wallet-runtime-lease'
export const RUNTIME_LEASE_DATABASE = 'owner.sqlite'

export type RuntimeControlClassification = 'reserved' | 'ordinary' | 'invalid'

/** Wallet-relative POSIX names only; invalid/ambiguous paths must also be denied.
 * This is a narrow control namespace classifier, NOT a content export allowlist.
 * Callers must reject non-regular/symlink/multi-link candidates using lstat before
 * open. In particular, a hard-linked alias can cancel POSIX locks on fd close. */
export function classifyRuntimeControlPath(relativePath: string): RuntimeControlClassification {
  const parts = relativePath.split('/')
  if (
    !relativePath ||
    relativePath.includes('\\') ||
    relativePath.includes('\0') ||
    parts.some((part) => !part || part === '.' || part === '..') ||
    /^[A-Za-z]:/.test(relativePath)
  )
    return 'invalid'
  // JavaScript casing/Unicode normalization is not the filesystem's complete
  // alias relation (for example long-s can alias ASCII s on macOS). Support only
  // ASCII root spellings; a caller must deny invalid roots before descent/open.
  // Unicode descendants under ordinary ASCII content roots remain supported.
  for (const character of parts[0]) {
    if (character.charCodeAt(0) > 127) return 'invalid'
  }
  // ASCII case aliases of known control roots are reserved too.
  const root = parts[0].toLowerCase()
  if (
    root === RUNTIME_LEASE_DIRECTORY ||
    root.startsWith(`${RUNTIME_LEASE_DIRECTORY}.`) ||
    // Reserve the earlier design's flat name as well; never import old authority.
    root === '.wallet-runtime-lease.sqlite' ||
    root.startsWith('.wallet-runtime-lease.sqlite-') ||
    root === '.wallet-runtime.lock' ||
    root === '.wallet-runtime.recovery' ||
    root === '.wallet-write.lock' ||
    root === '.wallet-write.recovery' ||
    root === '.pid' ||
    root.startsWith('.wallet-runtime-control')
  )
    return 'reserved'
  return 'ordinary'
}
