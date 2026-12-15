// Contained file I/O for canonical records and extraction checkpoints.
// Atomic visibility is per file, not a transaction across files. These checks
// reject existing symlinks; Node has no portable openat-based defence against a
// hostile process replacing a parent directory between validation and rename.
import { randomBytes } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import {
  type FileHandle,
  link,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  unlink,
} from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { assertWalletWriteLock, withWalletWriteLock } from '../store/wallet-lock.js'

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

function pathParts(path: string): string[] {
  const parts = path.split('/')
  if (
    parts.some(
      (p) =>
        !p || p === '.' || p === '..' || p.includes('\\') || p.includes(String.fromCharCode(0)),
    )
  ) {
    throw new Error('Invalid contained path')
  }
  return parts
}

async function pathComponent(
  path: string,
  last: boolean,
  createParents: boolean,
): Promise<Stats | null> {
  try {
    return await lstat(path)
  } catch (error) {
    if (!missing(error)) throw error
    if (last) return null
    if (!createParents) throw error
  }
  try {
    await mkdir(path, { mode: 0o700 })
    await syncDirectory(dirname(path))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  return lstat(path)
}

/** Resolve beneath a real wallet, refusing symlink components and path escapes. */
export async function containedPath(
  root: string,
  relativePath: string,
  createParents = false,
): Promise<string> {
  const parts = pathParts(relativePath)
  const rootStat = await lstat(resolve(root))
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('Unsafe wallet root')
  const canonicalRoot = await realpath(root)
  let current = canonicalRoot
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i])
    const last = i === parts.length - 1
    const info = await pathComponent(current, last, createParents)
    if (info === null) return current
    if (info.isSymbolicLink() || (last ? !info.isFile() : !info.isDirectory()))
      throw new Error('Unsafe contained path component')
    const rel = relative(canonicalRoot, await realpath(current))
    if (rel === '..' || rel.startsWith(`..${sep}`) || resolve(canonicalRoot, rel) !== current)
      throw new Error('Contained path escaped wallet')
  }
  return current
}

/** Missing files are explicit; permission, malformed-directory and symlink errors propagate. */
export async function readContainedText(root: string, path: string): Promise<string | null> {
  let handle: FileHandle | undefined
  try {
    const fullPath = await containedPath(root, path)
    handle = await open(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW)
    const info = await handle.stat()
    if (!info.isFile()) throw new Error('Unsafe canonical file')
    return await handle.readFile('utf8')
  } catch (error) {
    if (missing(error)) return null
    throw error
  } finally {
    await handle?.close()
  }
}

async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, constants.O_RDONLY)
  try {
    await directory.sync()
  } finally {
    await directory.close()
  }
}

/** Flush text before atomic publication. exclusive=true never replaces an existing name. */
async function atomicWriteContainedOwned(
  root: string,
  path: string,
  content: string,
  options: { exclusive?: boolean } = {},
): Promise<void> {
  const destination = await containedPath(root, path, true)
  const temporary = join(dirname(destination), `.atomic-${randomBytes(12).toString('hex')}`)
  let handle: FileHandle | undefined
  try {
    handle = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    )
    await handle.writeFile(content, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    // Recheck after the potentially slow write (still not an openat transaction).
    await containedPath(root, path)
    await assertWalletWriteLock(root)
    if (options.exclusive) await link(temporary, destination)
    else await rename(temporary, destination)
    await syncDirectory(dirname(destination))
  } finally {
    await handle?.close()
    await unlink(temporary).catch((error: unknown) => {
      if (!missing(error)) throw error
    })
  }
}

/** Every publication participates in ownership, even when called below an outer operation. */
export async function atomicWriteContained(
  root: string,
  path: string,
  content: string,
  options: { exclusive?: boolean } = {},
): Promise<void> {
  return withWalletWriteLock(root, () => atomicWriteContainedOwned(root, path, content, options))
}
