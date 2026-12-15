// Explicit test-only Node preload; not an OS sandbox/native-addon network proof.
'use strict'
const { appendFileSync } = require('node:fs')
const { syncBuiltinESMExports } = require('node:module')
const net = require('node:net')
const http = require('node:http')
const https = require('node:https')
const tls = require('node:tls')
const dns = require('node:dns')
const installed = Symbol.for('dhakira.test.offline-network-installed')
function deny(kind) {
  const path = process.env.DHAKIRA_TEST_NETWORK_DENIAL_LOG
  if (path)
    appendFileSync(path, `${JSON.stringify({ pid: process.pid, transport: kind })}\n`, {
      mode: 0o600,
    })
  process.stderr.write(`[offline-guard] blocked non-loopback ${kind}\n`)
  const error = new Error('External network is disabled for this model-free test run')
  error.code = 'DHAKIRA_TEST_EGRESS_BLOCKED'
  throw error
}
function localHost(value) {
  if (typeof value !== 'string') return false
  let host = value.toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  if (host === 'localhost' || host === '::1') return true
  if (net.isIP(host) === 4) return host.split('.')[0] === '127'
  return (
    host.startsWith('::ffff:') &&
    net.isIP(host.slice(7)) === 4 &&
    host.slice(7).split('.')[0] === '127'
  )
}
function requireLocal(host, kind) {
  if (!localHost(host)) deny(kind)
}
// Test-only policy: localhost is pinned to numeric loopback and caller-supplied
// resolvers are unsupported. Neither OS DNS nor an injected custom resolver may
// turn an admitted hostname into an unchecked remote destination.
function localLookup(host, options, callback) {
  requireLocal(host, 'dns')
  if (typeof options === 'function') {
    callback = options
    options = {}
  }
  if (typeof options === 'number') options = { family: options }
  options ??= {}
  if (typeof callback !== 'function') throw new TypeError('Expected lookup callback')
  const family = { IPv4: 4, IPv6: 6 }[options.family] ?? options.family ?? 0
  if (![0, 4, 6].includes(family)) throw new TypeError('Invalid lookup family')
  const address = host.toLowerCase().replace(/^\[|\]$/g, '')
  let addresses =
    address === 'localhost'
      ? [
          { address: '::1', family: 6 },
          { address: '127.0.0.1', family: 4 },
        ]
      : [{ address, family: net.isIP(address) }]
  if (family) addresses = addresses.filter((entry) => entry.family === family)
  if (options.order === 'ipv4first' || options.verbatim === false)
    addresses.sort((left, right) => left.family - right.family)
  if (addresses.length === 0) {
    const error = new Error('No loopback address for requested family')
    error.code = 'EAI_ADDRFAMILY'
    process.nextTick(callback, error)
  } else if (options.all) process.nextTick(callback, null, addresses)
  else process.nextTick(callback, null, addresses[0].address, addresses[0].family)
}
function requireDefaultLookup(input, kind) {
  if (input.lookup != null && input.lookup !== localLookup) deny(kind)
}
function localPipe(path) {
  return (
    typeof path === 'string' &&
    path.length > 0 &&
    (process.platform !== 'win32' ||
      path.startsWith(`${String.fromCharCode(92, 92, 46, 92)}pipe${String.fromCharCode(92)}`))
  )
}
function checkSocket(args, kind) {
  const input = Array.isArray(args[0]) ? args[0][0] : args[0]
  if (typeof input === 'object' && input !== null) {
    if (input.path) {
      if (!localPipe(input.path)) deny(kind)
      return
    }
    requireDefaultLookup(input, kind)
    requireLocal(input.host ?? input.hostname ?? 'localhost', kind)
    return
  }
  // Node treats any string whose numeric conversion is nonnegative as a TCP
  // port (including whitespace, signs, exponent and hexadecimal forms). Only
  // nonnumeric/negative strings take its positional pipe branch.
  if (typeof input === 'number' || (typeof input === 'string' && Number(input) >= 0)) {
    requireLocal(typeof args[1] === 'string' ? args[1] : 'localhost', kind)
    return
  }
  if (!localPipe(input)) deny(kind)
}
function checkHttp(args, kind) {
  for (const input of args.slice(0, 2)) {
    if (typeof input === 'function' || input === undefined) continue
    if (typeof input === 'string' || input instanceof URL) {
      let url
      try {
        url = new URL(input)
      } catch {
        deny(kind)
      }
      requireLocal(url.hostname, kind)
    } else if (input && typeof input === 'object') {
      if (input.socketPath) {
        if (!localPipe(input.socketPath)) deny(kind)
        continue
      }
      requireDefaultLookup(input, kind)
      if (input.hostname !== undefined || input.host !== undefined)
        requireLocal(input.hostname ?? input.host, kind)
    } else deny(kind)
  }
}
function wrap(target, key, check, kind) {
  const original = target[key]
  target[key] = function (...args) {
    check(args, kind)
    return Reflect.apply(original, this, args)
  }
}
if (!globalThis[installed]) {
  globalThis[installed] = true
  dns.lookup = localLookup
  for (const client of [http, https])
    for (const method of ['request', 'get']) wrap(client, method, checkHttp, 'http')
  wrap(net.Socket.prototype, 'connect', checkSocket, 'socket')
  wrap(tls, 'connect', checkSocket, 'tls')
  const originalFetch = globalThis.fetch
  if (originalFetch)
    globalThis.fetch = async function (input, options) {
      let url
      try {
        url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
      } catch {
        deny('fetch')
      }
      if (!['http:', 'https:'].includes(url.protocol)) deny('fetch')
      requireLocal(url.hostname, 'fetch')
      return Reflect.apply(originalFetch, this, [input, options])
    }
  syncBuiltinESMExports()
}
