import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import {
  isLoopbackHost,
  mutationGuard,
  requestGuard,
} from '../../src/dashboard/request-security.ts'

function req(headers: Record<string, string | string[]> = {}, localPort = 4101): IncomingMessage {
  return {
    headers: { host: '127.0.0.1:4101', ...headers },
    socket: { localPort },
  } as IncomingMessage
}

describe('loopback request boundary', () => {
  it.each([
    '127.0.0.1:4101',
    'localhost:4101',
    '[::1]:4101',
  ])('allows native client at %s', (host) => {
    expect(requestGuard(req({ host }))).toBeNull()
    expect(requestGuard(req({ host, origin: 'http://' + host }))).toBeNull()
  })
  it.each([
    'evil.example:4101',
    '127.0.0.1.evil.example:4101',
    '127.0.0.1:9999',
    '127.1:4101',
    '2130706433:4101',
    'localhost.:4101',
    'user@127.0.0.1:4101',
    'localhost:4101,evil.example',
  ])('rejects attacker/noncanonical Host %s even with matching Origin and client header', (host) => {
    expect(
      mutationGuard(req({ host, origin: 'http://' + host, 'x-dhakira-client': 'dashboard' }))
        ?.status,
    ).toBe(403)
  })
  it('rejects foreign and opaque origins on read requests too', () => {
    expect(requestGuard(req({ origin: 'https://evil.example' }))?.status).toBe(403)
    expect(requestGuard(req({ origin: 'null' }))?.status).toBe(403)
  })
  it('rejects cross-site fetch metadata without relying on an Origin header', () => {
    expect(requestGuard(req({ 'sec-fetch-site': 'cross-site' }))?.status).toBe(403)
    expect(requestGuard(req({ 'sec-fetch-site': 'same-site' }))?.status).toBe(403)
    expect(requestGuard(req({ 'sec-fetch-site': 'same-origin' }))).toBeNull()
  })
  it('uses the actual local socket port, including ephemeral test listeners', () => {
    expect(requestGuard(req({ host: '127.0.0.1:56789' }, 56789), 4101)).toBeNull()
    expect(requestGuard(req({}, 56789), 4101)?.status).toBe(403)
  })
  it('allows read-only native requests but requires exactly one known mutation client', () => {
    expect(requestGuard(req())).toBeNull()
    expect(mutationGuard(req())?.status).toBe(403)
    expect(mutationGuard(req({ 'x-dhakira-client': ['hook', 'dashboard'] }))?.status).toBe(403)
    expect(mutationGuard(req({ 'x-dhakira-client': 'hook' }))).toBeNull()
  })
  it('refuses unauthenticated wildcard or external bind names', () => {
    for (const host of ['0.0.0.0', '::', '192.168.1.2', 'example.com'])
      expect(isLoopbackHost(host)).toBe(false)
    for (const host of ['127.0.0.1', 'localhost', '::1']) expect(isLoopbackHost(host)).toBe(true)
  })
})
