// Local expectation comes from the private owner record, never a response echo.
import { randomBytes } from 'node:crypto'
import { request } from 'node:http'
import type { WalletWriteOwner } from '../store/wallet-lock.js'
import { type DiscoveredControl, discoverControl } from './discovery.js'
import {
  CONTROL_MAX_BYTES,
  CONTROL_PATH,
  CONTROL_REQUEST_MS,
  type ControlAction,
  type ControlReceipt,
  makeControlRequest,
  verifyControlReceipt,
} from './protocol.js'

export class ControlClientError extends Error {
  readonly code = 'DAEMON_CONTROL_UNCONFIRMED'
  constructor() {
    super(
      'DAEMON_CONTROL_UNCONFIRMED: no authenticated owner response; no closure or process-exit proof',
    )
  }
}
export function sendControlRequest(
  control: DiscoveredControl,
  action: ControlAction,
  timeoutMs = CONTROL_REQUEST_MS,
): Promise<ControlReceipt> {
  const message = makeControlRequest(control.identity, action, randomBytes(32).toString('hex'))
  const body = JSON.stringify(message)
  return new Promise((resolve, reject) => {
    let settled = false
    const fail = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      req.destroy()
      reject(new ControlClientError())
    }
    // No redirect, proxy env, caller-supplied hostname, credential URL or query string.
    const req = request(
      {
        hostname: '127.0.0.1',
        port: control.endpoint.port,
        path: CONTROL_PATH,
        method: 'POST',
        agent: false,
        maxHeaderSize: 4096,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'X-Dhakira-Client': 'cli',
          Connection: 'close',
        },
      },
      (res) => {
        if (
          ![200, 202].includes(res.statusCode ?? 0) ||
          res.headers['content-type'] !== 'application/json' ||
          Number(res.headers['content-length'] ?? 0) > CONTROL_MAX_BYTES
        ) {
          res.resume()
          fail()
          return
        }
        const chunks: Buffer[] = []
        let bytes = 0
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > CONTROL_MAX_BYTES) {
            fail()
            res.destroy()
            return
          }
          chunks.push(chunk)
        })
        res.once('error', fail)
        res.once('aborted', fail)
        res.once('end', () => {
          if (settled) return
          try {
            const receipt: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            if (
              !verifyControlReceipt(control.identity, message, receipt) ||
              (res.statusCode === 202) !== (receipt.state === 'requested') ||
              (action === 'stop' && receipt.state === 'running')
            ) {
              fail()
              return
            }
            settled = true
            clearTimeout(timer)
            resolve(receipt)
          } catch {
            fail()
          }
        })
      },
    )
    const timer = setTimeout(fail, Math.max(1, Math.min(CONTROL_REQUEST_MS, timeoutMs)))
    req.once('error', fail)
    req.end(body)
  })
}
export async function queryDaemonControl(
  walletDir: string,
  owner: WalletWriteOwner,
): Promise<ControlReceipt> {
  return sendControlRequest(await discoverControl(walletDir, owner), 'status')
}
export interface StopOutcome {
  requested: 'accepted' | 'unconfirmed'
  state: 'closed' | 'unconfirmed'
  code: string | null
}
export async function stopDaemon(
  walletDir: string,
  owner: WalletWriteOwner,
  options: { waitMs?: number; onAccepted?: () => void } = {},
): Promise<StopOutcome> {
  const waitMs = options.waitMs ?? 35_000
  if (!Number.isSafeInteger(waitMs) || waitMs < 1 || waitMs > 300_000)
    throw new ControlClientError()
  const control = await discoverControl(walletDir, owner)
  // The independent challenge proves that the live endpoint knows the captured
  // generation nonce. A stale endpoint cannot just echo a nonce supplied by CLI.
  await sendControlRequest(control, 'status')
  const until = Date.now() + waitMs
  let receipt: ControlReceipt
  try {
    receipt = await sendControlRequest(control, 'stop', Math.min(waitMs, CONTROL_REQUEST_MS))
  } catch {
    return { requested: 'unconfirmed', state: 'unconfirmed', code: 'DAEMON_CONTROL_UNCONFIRMED' }
  }
  try {
    options.onAccepted?.()
  } catch {
    /* output is not proof */
  }
  let transportUnconfirmed = false
  while (receipt.state === 'requested' && Date.now() < until) {
    await new Promise<void>((resolve) =>
      setTimeout(resolve, Math.min(100, Math.max(1, until - Date.now()))),
    )
    if (Date.now() >= until) break
    try {
      receipt = await sendControlRequest(control, 'status', until - Date.now())
      transportUnconfirmed = false
    } catch {
      // A probe can overlap final release. Retry only this captured endpoint
      // inside the original deadline; refusal is never evidence of closure.
      transportUnconfirmed = true
    }
  }
  return receipt.state === 'closed'
    ? { requested: 'accepted', state: 'closed', code: null }
    : {
        requested: 'accepted',
        state: 'unconfirmed',
        code: transportUnconfirmed
          ? 'DAEMON_CONTROL_UNCONFIRMED'
          : (receipt.code ?? 'WALLET_DRAIN_PENDING'),
      }
}
