// This private sidecar is discovery, never ownership. Stale files are not closure proof.
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath, rename, unlink } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { WALLET_RUNTIME_LOCK_FILE, type WalletWriteOwner } from '../store/wallet-lock.js'
import { type WalletRuntime, WalletRuntimeError } from '../store/wallet-runtime.js'
import {
  CONTROL_FILE,
  CONTROL_MAX_BYTES,
  type ControlEndpoint,
  type ControlIdentity,
  generation,
} from './protocol.js'

export async function readPrivateControlJson(path: string): Promise<unknown> {
  const info = await lstat(path)
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.nlink !== 1 ||
    info.size > CONTROL_MAX_BYTES ||
    (info.mode & 0o077) !== 0 ||
    (process.getuid && info.uid !== process.getuid())
  )
    throw new Error('unsafe-control-file')
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const opened = await handle.stat()
    if (opened.dev !== info.dev || opened.ino !== info.ino || !opened.isFile())
      throw new Error('control-file-changed')
    const buffer = Buffer.alloc(CONTROL_MAX_BYTES + 1)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (bytesRead > CONTROL_MAX_BYTES) throw new Error('control-file-too-large')
    return JSON.parse(buffer.subarray(0, bytesRead).toString('utf8')) as unknown
  } finally {
    await handle.close()
  }
}

/** Publication occurs only while owned, before intake. No cleanup writes after
 * release: the next owner may replace this inert descriptor under its own claim. */
export async function publishControlEndpoint(
  runtime: WalletRuntime,
  identity: ControlIdentity,
  port: number,
): Promise<void> {
  return runtime.run('startup:control-discovery', async () => {
    await runtime.assertOwned()
    const path = join(identity.walletDir, CONTROL_FILE)
    try {
      await readPrivateControlJson(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const temporary = join(identity.walletDir, `${CONTROL_FILE}.${randomBytes(12).toString('hex')}`)
    const endpoint: ControlEndpoint = {
      version: 1,
      wallet: identity.walletDir,
      generation: generation(identity),
      port,
    }
    const handle = await open(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    )
    try {
      await handle.writeFile(JSON.stringify(endpoint), 'utf8')
      await handle.sync()
      await handle.close()
      await runtime.assertOwned()
      await rename(temporary, path)
      const directory = await open(identity.walletDir, constants.O_RDONLY)
      try {
        await directory.sync()
      } finally {
        await directory.close()
      }
      await runtime.assertOwned()
    } finally {
      await handle.close().catch(() => {})
      await unlink(temporary).catch(() => {})
    }
  })
}

export interface DiscoveredControl {
  identity: ControlIdentity
  endpoint: ControlEndpoint
}
/** expectedOwner was inspected locally, not provided by the remote endpoint. */
export async function discoverControl(
  walletDir: string,
  expectedOwner: WalletWriteOwner,
): Promise<DiscoveredControl> {
  try {
    const rootInfo = await lstat(resolve(walletDir))
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('unsafe-wallet-root')
    const root = await realpath(walletDir)
    if (expectedOwner.runtimeMode !== 'daemon' || expectedOwner.hostname !== hostname())
      throw new Error('not-local-daemon')
    const saved = (await readPrivateControlJson(
      join(root, WALLET_RUNTIME_LOCK_FILE),
    )) as WalletWriteOwner
    if (
      saved.version !== 1 ||
      saved.token !== expectedOwner.token ||
      saved.pid !== expectedOwner.pid ||
      saved.createdAt !== expectedOwner.createdAt ||
      saved.hostname !== hostname() ||
      saved.runtimeMode !== 'daemon' ||
      !/^[a-f0-9]{48}$/.test(saved.token)
    )
      throw new Error('owner-changed')
    const identity: ControlIdentity = Object.freeze({ walletDir: root, nonce: saved.token })
    const endpoint = (await readPrivateControlJson(join(root, CONTROL_FILE))) as ControlEndpoint
    if (
      !endpoint ||
      endpoint.version !== 1 ||
      endpoint.wallet !== root ||
      endpoint.generation !== generation(identity) ||
      !Number.isSafeInteger(endpoint.port) ||
      endpoint.port < 1 ||
      endpoint.port > 65535 ||
      Object.keys(endpoint).sort().join(',') !== 'generation,port,version,wallet'
    )
      throw new Error('endpoint-mismatch')
    return { identity, endpoint }
  } catch {
    // Never propagate file contents, wallet paths, capabilities, or native errors.
    throw new WalletRuntimeError(
      'WALLET_RUNTIME_BUSY',
      'verified-shutdown-transport-required; local control identity unavailable or changed',
    )
  }
}
