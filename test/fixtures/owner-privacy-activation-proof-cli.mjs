import { channel } from 'node:diagnostics_channel'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import observer from '../helpers/owner-privacy-activation-proof-resources.cjs'
const requests = new Map(),
  sockets = new Map()
/** @type {Array<[import("node:diagnostics_channel").Channel,(value:unknown)=>void]>} */
const subscriptions = []
for (const name of [
  'undici:request:create',
  'undici:request:bodySent',
  'undici:request:headers',
  'undici:request:trailers',
  'undici:request:error',
  'undici:client:connected',
]) {
  const ch = channel(name)
  const listener = (value) => {
    if (value.request) {
      const r = requests.get(value.request) || {
        method: value.request.method,
        path: value.request.path,
        events: [],
      }
      r.events.push(name)
      requests.set(value.request, r)
    }
    if (value.socket && !sockets.has(value.socket)) {
      const r = { closed: false }
      sockets.set(value.socket, r)
      value.socket.once('close', () => {
        r.closed = true
        observer.event('undici-socket-close')
      })
    }
    observer.event(name)
  }
  ch.subscribe(listener)
  subscriptions.push([ch, listener])
}
observer.recordModule(
  new URL('../../src/cli-owner.ts', import.meta.url).pathname,
  'explicit CLI import',
)
observer.recordModule(
  new URL('../../src/cli-owner-privacy.ts', import.meta.url).pathname,
  'explicit source-owned CLI parser binding',
)
const { runOwnerCommand } = await import('../../src/cli-owner.ts')
const code = await runOwnerCommand(process.argv.slice(3), { port: Number(process.argv[2]) })
writeFileSync(
  join(observer.root, 'cli-return.json'),
  JSON.stringify({ code, at: new Date().toISOString() }),
)
// Wait for actual native socket and AbortSignal timeout cleanup, not PID inference.
const deadline = Date.now() + 12000
let incomplete = false
while (true) {
  await new Promise((r) => setTimeout(r, 25))
  const pending = [...observer.timers.values()].filter(
    (r) => !r.destroyed && !r.resource._destroyed,
  )
  if ([...sockets.values()].every((s) => s.closed) && pending.length === 0) break
  if (Date.now() > deadline) {
    incomplete = true
    break
  }
}
for (const [ch, listener] of subscriptions) ch.unsubscribe(listener)
await new Promise((r) => setImmediate(r))
await new Promise((r) => setImmediate(r))
observer.finish({
  cliCode: code,
  undiciRequests: [...requests.values()],
  undiciSockets: [...sockets.values()],
  subscriptionsRemoved: subscriptions.length,
  incomplete,
  error: incomplete ? { message: 'CLI_NATIVE_RESOURCE_PENDING' } : null,
})
process.exitCode = incomplete ? 97 : code
