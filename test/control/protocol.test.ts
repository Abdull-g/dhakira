import { describe, expect, it } from 'vitest'
import {
  makeControlReceipt,
  makeControlRequest,
  verifyControlReceipt,
  verifyControlRequest,
} from '../../src/control/protocol.ts'
const identity = { walletDir: '/synthetic/canonical-wallet', nonce: 'a'.repeat(48) }
const request = makeControlRequest(identity, 'status', 'b'.repeat(64))
describe('generation control proof', () => {
  it('binds request to action, wallet, challenge and generation without carrying its nonce', () => {
    expect(verifyControlRequest(identity, request)).toBe(true)
    expect(JSON.stringify(request)).not.toContain(identity.nonce)
    for (const altered of [
      { ...request, wallet: '/another' },
      { ...request, action: 'stop' },
      { ...request, challenge: 'c'.repeat(64) },
      { ...request, extra: 'content' },
    ])
      expect(verifyControlRequest(identity, altered)).toBe(false)
    expect(verifyControlRequest({ ...identity, nonce: 'd'.repeat(48) }, request)).toBe(false)
  })
  it('does not confuse a request proof, old challenge or different action with a live receipt', () => {
    const receipt = makeControlReceipt(identity, request, 'running')
    expect(verifyControlReceipt(identity, request, receipt)).toBe(true)
    expect(verifyControlReceipt(identity, request, { ...receipt, proof: request.proof })).toBe(
      false,
    )
    expect(
      verifyControlReceipt(
        identity,
        makeControlRequest(identity, 'status', 'c'.repeat(64)),
        receipt,
      ),
    ).toBe(false)
    expect(
      verifyControlReceipt(
        identity,
        makeControlRequest(identity, 'stop', request.challenge),
        receipt,
      ),
    ).toBe(false)
  })
  it('rejects contradictory closed/failure receipts and never grants process exit or maintenance', () => {
    const receipt = makeControlReceipt(identity, request, 'closed')
    expect(verifyControlReceipt(identity, request, receipt)).toBe(true)
    expect(
      verifyControlReceipt(
        identity,
        request,
        makeControlReceipt(identity, request, 'closed', 'WALLET_RESOURCE_CLOSE_UNPROVEN'),
      ),
    ).toBe(false)
    for (const altered of [
      { ...receipt, maintenance: true },
      { ...receipt, processExit: 'confirmed' },
      { ...receipt, closure: 'unconfirmed' },
      { ...receipt, ownership: 'held' },
      { ...receipt, extra: 'content' },
    ])
      expect(verifyControlReceipt(identity, request, altered)).toBe(false)
    expect(
      verifyControlReceipt(identity, request, makeControlReceipt(identity, request, 'unconfirmed')),
    ).toBe(false)
  })
})
