// Loopback-only HTTP boundary. Host is validated before Origin is compared with it.
// This is not user authentication: native processes running as the owner can call
// the API. Remote exposure requires a separate authenticated transport.
import type { IncomingMessage } from 'node:http'

export const DHAKIRA_CLIENT_HEADER = 'x-dhakira-client'
const ALLOWED_CLIENTS = new Set(['hook', 'cli', 'dashboard'])
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

export interface RequestDenial {
  status: number
  error: string
}

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.toLowerCase()) || host === '::1'
}

/** Protect reads, static resources and mutations, including DNS-rebinding Hosts. */
export function requestGuard(req: IncomingMessage, configuredPort?: number): RequestDenial | null {
  const host = req.headers.host
  const port = req.socket?.localPort ?? configuredPort
  if (typeof host !== 'string' || !port || !Number.isInteger(port)) {
    return { status: 403, error: 'forbidden: invalid local endpoint' }
  }
  const allowedHosts = new Set<string>()
  for (const name of LOOPBACK_HOSTS) {
    allowedHosts.add(name + ':' + port)
    if (port === 80) allowedHosts.add(name)
  }
  const canonicalHost = host.toLowerCase()
  if (!allowedHosts.has(canonicalHost)) {
    return { status: 403, error: 'forbidden: unexpected Host' }
  }
  const origin = req.headers.origin
  if (origin !== undefined && origin !== 'http://' + canonicalHost) {
    return { status: 403, error: 'forbidden: cross-origin request' }
  }
  const site = req.headers['sec-fetch-site']
  if (site !== undefined && site !== 'same-origin' && site !== 'none') {
    return { status: 403, error: 'forbidden: cross-origin fetch' }
  }
  return null
}

/** Additional CSRF boundary for writes; a client label is not an auth token. */
export function mutationGuard(req: IncomingMessage, configuredPort?: number): RequestDenial | null {
  const denied = requestGuard(req, configuredPort)
  if (denied) return denied
  const client = req.headers[DHAKIRA_CLIENT_HEADER]
  if (typeof client !== 'string' || !ALLOWED_CLIENTS.has(client.trim().toLowerCase())) {
    return { status: 403, error: 'forbidden: missing or unknown X-Dhakira-Client header' }
  }
  return null
}
