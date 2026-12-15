// Private generation-bound control only. No content, PID signalling, or maintenance authority.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

export const CONTROL_FILE = '.wallet-runtime-control.json'
export const CONTROL_PATH = '/control'
export const CONTROL_MAX_BYTES = 4096
export const CONTROL_REQUEST_MS = 2000
export interface ControlIdentity {
  readonly walletDir: string
  readonly nonce: string
}
export type ControlAction = 'status' | 'stop'
export type ControlState = 'running' | 'requested' | 'closed' | 'unconfirmed'
export interface ControlRequest {
  version: 1
  wallet: string
  action: ControlAction
  challenge: string
  proof: string
}
export interface ControlReceipt {
  version: 1
  wallet: string
  action: ControlAction
  challenge: string
  state: ControlState
  ownership: 'held' | 'released' | 'unconfirmed'
  code: string | null
  // A closed receipt proves only this generation's registered drain/resources.
  closure: 'registered-resources-closed' | 'unconfirmed'
  processExit: 'unverified'
  maintenance: false
  proof: string
}
export interface ControlEndpoint {
  version: 1
  wallet: string
  generation: string
  port: number
}

const HEX = /^[a-f0-9]{64}$/
export function generation(identity: ControlIdentity): string {
  return createHash('sha256').update(identity.nonce).digest('hex')
}
function mac(identity: ControlIdentity, values: unknown[]): string {
  return createHmac('sha256', identity.nonce).update(JSON.stringify(values)).digest('hex')
}
function sameMac(expected: string, actual: unknown): boolean {
  return (
    typeof actual === 'string' &&
    HEX.test(actual) &&
    timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'))
  )
}
export function makeControlRequest(
  identity: ControlIdentity,
  action: ControlAction,
  challenge: string,
): ControlRequest {
  return {
    version: 1,
    wallet: identity.walletDir,
    action,
    challenge,
    proof: mac(identity, ['dhakira-control-request-v1', identity.walletDir, action, challenge]),
  }
}
export function verifyControlRequest(
  identity: ControlIdentity,
  input: unknown,
): input is ControlRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  const r = input as ControlRequest
  return (
    Object.keys(r).sort().join(',') === 'action,challenge,proof,version,wallet' &&
    r.version === 1 &&
    r.wallet === identity.walletDir &&
    (r.action === 'status' || r.action === 'stop') &&
    typeof r.challenge === 'string' &&
    HEX.test(r.challenge) &&
    sameMac(makeControlRequest(identity, r.action, r.challenge).proof, r.proof)
  )
}
function receiptMac(identity: ControlIdentity, r: Omit<ControlReceipt, 'proof'>): string {
  return mac(identity, [
    'dhakira-control-receipt-v1',
    r.version,
    r.wallet,
    r.action,
    r.challenge,
    r.state,
    r.ownership,
    r.code,
    r.closure,
    r.processExit,
    r.maintenance,
  ])
}
export function makeControlReceipt(
  identity: ControlIdentity,
  request: ControlRequest,
  state: ControlState,
  code: string | null = null,
): ControlReceipt {
  const receipt: Omit<ControlReceipt, 'proof'> = {
    version: 1,
    wallet: identity.walletDir,
    action: request.action,
    challenge: request.challenge,
    state,
    ownership: state === 'closed' ? 'released' : state === 'unconfirmed' ? 'unconfirmed' : 'held',
    code,
    closure: state === 'closed' ? 'registered-resources-closed' : 'unconfirmed',
    processExit: 'unverified',
    maintenance: false,
  }
  return { ...receipt, proof: receiptMac(identity, receipt) }
}
export function verifyControlReceipt(
  identity: ControlIdentity,
  request: ControlRequest,
  input: unknown,
): input is ControlReceipt {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  const r = input as ControlReceipt
  if (
    Object.keys(r).sort().join(',') !==
      'action,challenge,closure,code,maintenance,ownership,processExit,proof,state,version,wallet' ||
    r.version !== 1 ||
    r.wallet !== identity.walletDir ||
    r.action !== request.action ||
    r.challenge !== request.challenge ||
    !['running', 'requested', 'closed', 'unconfirmed'].includes(r.state) ||
    (r.code !== null &&
      (typeof r.code !== 'string' || !/^WALLET_[A-Z_]+$|^SHUTDOWN_INCOMPLETE$/.test(r.code)))
  )
    return false
  if (r.state === 'unconfirmed' ? r.code === null : r.code !== null) return false
  const expected = makeControlReceipt(identity, request, r.state, r.code)
  return (
    r.ownership === expected.ownership &&
    r.closure === expected.closure &&
    r.processExit === 'unverified' &&
    r.maintenance === false &&
    sameMac(expected.proof, r.proof)
  )
}
