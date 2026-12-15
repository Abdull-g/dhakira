import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const run = promisify(execFile)
const guard = fileURLToPath(new URL('./offline-network.cjs', import.meta.url))
let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dhakira-offline-guard-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})
async function child(source: string) {
  return run(process.execPath, ['-e', source], {
    env: {
      ...process.env,
      NODE_OPTIONS: '',
      DHAKIRA_TEST_NETWORK_DENIAL_LOG: join(dir, 'denied.jsonl'),
    },
    timeout: 10_000,
  })
}
describe('model-free network guard', () => {
  it.each([
    'fetch',
    'http',
    'https',
    'socket',
    'tls',
  ])('blocks %s before the injected transport, without external traffic', async (kind) => {
    const script = [
      `const assert = require('node:assert/strict'); const kind = ${JSON.stringify(kind)};`,
      "let reached=0; const fake=()=>{reached++; throw new Error('Unexpected test transport')};",
      "if(kind==='fetch')globalThis.fetch=fake;",
      "if(kind==='http'||kind==='https')require('node:'+kind).request=fake;",
      "if(kind==='socket')require('node:net').Socket.prototype.connect=fake;",
      "if(kind==='tls')require('node:tls').connect=fake;",
      `require(${JSON.stringify(guard)});`,
      'async function attempt(){',
      "if(kind==='fetch')return fetch('https://synthetic-private.invalid/?token=CANARY_NOT_REAL');",
      "if(kind==='http'||kind==='https')return require('node:'+kind).request(kind+'://synthetic-private.invalid');",
      "if(kind==='socket')return new(require('node:net').Socket)().connect({host:'synthetic-private.invalid',port:443});",
      "return require('node:tls').connect({host:'synthetic-private.invalid',port:443});}",
      "attempt().then(()=>{process.exitCode=1},error=>{assert.equal(error.code,'DHAKIRA_TEST_EGRESS_BLOCKED');assert.equal(reached,0);console.log('blocked')});",
    ].join('\n')
    const result = await child(script)
    expect(result.stdout).toContain('blocked')
    const log = await readFile(join(dir, 'denied.jsonl'), 'utf8')
    expect(log).toContain('transport')
    expect(log).not.toContain('CANARY_NOT_REAL')
    expect(log).not.toContain('synthetic-private')
  })
  it.each([
    ['fetch', '127.0.0.1'],
    ['http', '127.0.0.1'],
    ['fetch', 'localhost'],
    ['http', 'localhost'],
  ])('permits an actual %s %s request, including Node HTTP null socket paths', async (client, host) => {
    const server = createServer((_req, res) => res.end('local-only'))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('No loopback listener')
    try {
      const url = JSON.stringify(`http://${host}:${address.port}`)
      const request =
        client === 'fetch'
          ? `fetch(${url}).then(r=>r.text()).then(console.log)`
          : `require('node:http').get(${url},res=>{let body='';res.on('data',x=>body+=x);res.on('end',()=>console.log(body))})`
      const result = await child(`require(${JSON.stringify(guard)}); ${request}`)
      expect(result.stdout).toContain('local-only')
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
