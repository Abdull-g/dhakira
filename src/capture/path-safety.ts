import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export { canonicalCaptureId, normalizeSourceId } from './canonical-capture-codecs.js'

function expandWalletPath(walletDir: string): string {
  if (walletDir === '~' || walletDir.startsWith('~/') || walletDir.startsWith('~\\')) {
    return homedir() + walletDir.slice(1)
  }
  return walletDir
}

/** Expanded absolute wallet root; pure path normalization, not an ownership claim. */
export function captureWalletRoot(walletDir: string): string {
  return resolve(expandWalletPath(walletDir))
}

/** Strict slug for request-supplied tool names used in conversation filenames. */
export function toolPathSlug(tool: string): string {
  const slug = tool
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug.length > 0 ? slug.slice(0, 80) : 'unknown'
}

/** Preserve generated ID conventions while removing path syntax. */
export function idPathSlug(value: string, fallback = 'unknown'): string {
  const slug = value.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  return slug.length > 0 ? slug : fallback
}

/**
 * Resolve a capture path and reject any lexical escape from the configured wallet.
 * Callers that write files catch this error and return their existing Result shape.
 */
export function resolveContainedCapturePath(walletDir: string, ...segments: string[]): string {
  const walletRoot = resolve(expandWalletPath(walletDir))
  const candidate = resolve(walletRoot, ...segments)
  const rel = relative(walletRoot, candidate)
  const escapesWallet = rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
  if (rel.length === 0 || escapesWallet) {
    throw new Error(`Refusing capture path outside wallet directory: ${candidate}`)
  }
  return candidate
}

export function validCaptureDate(date: Date): Date {
  if (
    !(date instanceof Date) ||
    !Number.isFinite(date.getTime()) ||
    date.getUTCFullYear() < 1000 ||
    date.getUTCFullYear() > 9999
  ) {
    throw new Error('Invalid capture timestamp')
  }
  return date
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

/** Ledger publications supply a checked entry for each physical effect. The
 * separate legacy publisher retains its own privacy admission and behavior. */
export type CaptureWrite = <T>(start: () => Promise<T>, createdRootChild?: string) => Promise<T>
const directWrite: CaptureWrite = (start) => start()

/** Reject symlink descendants before creating/writing anything below the wallet. */
async function prepareCaptureDirectory(
  walletDir: string,
  filePath: string,
  write: CaptureWrite,
): Promise<void> {
  const root = resolve(expandWalletPath(walletDir))
  resolveContainedCapturePath(walletDir, filePath)
  await write(() => mkdir(root, { recursive: true }))
  let current = root
  for (const part of relative(root, dirname(filePath)).split(sep).filter(Boolean)) {
    current = join(current, part)
    let created = false
    try {
      await write(() => mkdir(current))
      created = true
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error
    }
    const stat = await lstat(current)
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error('Refusing non-directory capture parent')
    }
    if (created) {
      const parent = dirname(current)
      await write(() => syncDirectory(parent), parent === root ? part : undefined)
    }
  }
}

function comparableCapture(content: string, ignoreTimestamp: boolean): string {
  return ignoreTimestamp
    ? content.replace(/^timestamp: [^\n]*$/m, 'timestamp: <first-write>')
    : content
}

export interface PublishedCapture {
  /** The authoritative bytes, including the first successful capture timestamp. */
  content: string
  created: boolean
}

/**
 * Publish a complete, fsynced file with an exclusive hard link. A concurrent reader
 * never observes a partial .md; EEXIST is a retry only when all immutable bytes agree.
 * Temp files are not Markdown and cannot become searchable evidence. The wallet is
 * locally owned; pre-existing symlinks are rejected (not an OS sandbox against an
 * adversary concurrently replacing ancestor directories).
 */
export async function publishCapture(
  walletDir: string,
  filePath: string,
  content: string,
  ignoreTimestamp = false,
  write: CaptureWrite = directWrite,
): Promise<PublishedCapture> {
  await prepareCaptureDirectory(walletDir, filePath, write)
  const tempPath = join(dirname(filePath), `.${basename(filePath)}.${randomUUID()}.tmp`)
  const temp = await write(() => open(tempPath, 'wx', 0o600))
  let published: PublishedCapture
  try {
    try {
      await write(() => temp.writeFile(content, 'utf8'))
      await temp.sync()
    } finally {
      await temp.close()
    }
    try {
      await write(() => link(tempPath, filePath))
      published = { content, created: true }
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error
      const existing = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
      let previous: string
      try {
        const stat = await existing.stat()
        if (!stat.isFile()) throw new Error('Refusing non-file capture target')
        previous = await existing.readFile('utf8')
      } finally {
        await existing.close()
      }
      if (
        comparableCapture(previous, ignoreTimestamp) !== comparableCapture(content, ignoreTimestamp)
      ) {
        throw new Error('capture_identity_conflict')
      }
      published = { content: previous, created: false }
    }
  } finally {
    await unlink(tempPath)
  }
  await syncDirectory(dirname(filePath))
  // Always perform cleanup and sync first. A raced link or EEXIST does not
  // establish a successful acknowledgment under a now-invalid reservation.
  return write(async () => published)
}

async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, constants.O_RDONLY)
  try {
    await directory.sync()
  } finally {
    await directory.close()
  }
}
