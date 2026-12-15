import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const run = promisify(execFile)
const guard = fileURLToPath(new URL('./offline-network.cjs', import.meta.url))
let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dhakira-offline-boundary-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

// Replace both actual TCP dial methods BEFORE importing the guard. Even a broken
// guard can only reach these stubs; these tests cannot dial an external address.
async function probe(body: string) {
  const setup = [
    "const assert = require('node:assert/strict'); const net = require('node:net');",
    "const dns = require('node:dns'); const { TCP } = process.binding('tcp_wrap');",
    "const { errno } = require('node:os').constants; const dials = []; let resolverCalls = 0;",
    "for (const method of ['connect','connect6']) TCP.prototype[method] = function(req,address,port) { dials.push(address); return -errno.ECONNREFUSED; };",
    "dns.lookup = (host,options,callback) => { resolverCalls++; if (options.all) callback(null,[{address:'203.0.113.1',family:4}]); else callback(null,'203.0.113.1',4); };",
    'require(' + JSON.stringify(guard) + ');',
    "async function connect(args, socket = new net.Socket()) { return new Promise(resolve => { socket.once('error',error => { socket.destroy(); resolve(error.code); }); try { socket.connect(...args); } catch (error) { socket.destroy(); resolve(error.code); } }); }",
    '(async () => { ' +
      body +
      ' })().catch(error => { console.error(error); process.exitCode = 1; });',
  ].join('\n')
  return run(process.execPath, ['-e', setup], {
    env: {
      ...process.env,
      NODE_OPTIONS: '',
      DHAKIRA_TEST_NETWORK_DENIAL_LOG: join(dir, 'denied.jsonl'),
    },
    timeout: 10_000,
  })
}
async function expectDenials(count: number) {
  const log = await readFile(join(dir, 'denied.jsonl'), 'utf8')
  const rows = log
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
  expect(rows).toHaveLength(count)
  for (const row of rows) expect(Object.keys(row).sort()).toEqual(['pid', 'transport'])
  expect(log).not.toContain('203.0.113.1')
  expect(log).not.toContain('localhost')
}

describe('offline guard native boundary regressions', () => {
  it.each([
    'empty',
    'null',
    'absent',
    'normalized-empty',
  ])('denies external TCP with %s optional path', async (kind) => {
    const path = kind === 'null' ? ', path:null' : kind === 'absent' ? '' : ", path:''"
    const input = "{host:'203.0.113.1',port:443" + path + '}'
    const args =
      kind === 'normalized-empty' ? '[net._normalizeArgs([' + input + '])]' : '[' + input + ']'
    await probe(
      'assert.equal(await connect(' +
        args +
        "),'DHAKIRA_TEST_EGRESS_BLOCKED'); assert.deepEqual(dials,[]); assert.equal(resolverCalls,0);",
    )
    await expectDenials(1)
  })

  // Resolver overrides are deliberately unsupported, even when their proposed
  // result is local. Localhost uses the guard's deterministic loopback resolver.
  it.each([
    'external-single',
    'external-all',
    'local-single',
    'local-all',
  ])('rejects %s custom lookup before invoking it', async (kind) => {
    const address = kind.startsWith('external') ? '203.0.113.1' : '127.0.0.1'
    const all = kind.endsWith('all')
    await probe(
      "let called=0; const options = {host:'localhost',port:443,autoSelectFamily:" +
        all +
        ",lookup(host,options,callback) {called++; if(options.all)callback(null,[{address:'" +
        address +
        "',family:4}]);else callback(null,'" +
        address +
        "',4);}}; assert.equal(await connect([options]),'DHAKIRA_TEST_EGRESS_BLOCKED'); assert.equal(called,0); assert.deepEqual(dials,[]); assert.equal(resolverCalls,0);",
    )
    await expectDenials(1)
  })

  it.each([
    'object',
    'normalized',
    'positional',
    'all',
    'ipv6',
  ])('pins %s localhost resolution before native dial', async (kind) => {
    const options =
      "{host:'localhost',port:443,autoSelectFamily:" +
      (kind === 'all') +
      ',family:' +
      (kind === 'ipv6' ? 6 : kind === 'all' ? 0 : 4) +
      '}'
    const args =
      kind === 'normalized'
        ? '[net._normalizeArgs([' + options + '])]'
        : kind === 'positional'
          ? "[443,'localhost']"
          : '[' + options + ']'
    await probe(
      'assert.equal(await connect(' +
        args +
        "),'ECONNREFUSED'); assert(dials.length>0); assert(dials.every(address=>address==='127.0.0.1'||address==='::1')); assert.equal(resolverCalls,0);",
    )
    await expect(readFile(join(dir, 'denied.jsonl'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })
})

const portForms = [443, '443', '0443', ' 443', '443 ', '+443', '443.0', '4.43e2', '0x1bb']
describe('Node positional TCP/pipe normalization', () => {
  it.each([
    'socket',
    'net',
    'tls',
    'normalized',
  ])('blocks numeric-looking ports through %s before native TCP', async (kind) => {
    const result = await probe(
      [
        'const forms = ' + JSON.stringify(portForms) + ';',
        'const kind = ' + JSON.stringify(kind) + ';',
        'async function attempt(port) {',
        "if(kind==='socket') return connect([port,'203.0.113.1']);",
        "if(kind==='normalized') return connect([net._normalizeArgs([port,'203.0.113.1'])]);",
        "return new Promise(resolve => { let socket; const done = error => { socket?.destroy(); resolve(error.code); }; try { socket=require('node:'+kind).connect(port,'203.0.113.1'); socket.once('error',done); } catch(error) { done(error); } });",
        '}',
        "for (const port of forms) assert.equal(await attempt(port),'DHAKIRA_TEST_EGRESS_BLOCKED',String(port));",
        'assert.deepEqual(dials,[]); assert.equal(resolverCalls,0);',
      ].join('\n'),
    )
    expect(result.stderr).toContain('[offline-guard]')
    await expectDenials(portForms.length)
  })
  it('preserves numeric-looking direct Socket ports for loopback', async () => {
    await probe(
      [
        'const forms = ' + JSON.stringify(portForms) + ';',
        "for (const port of forms) assert.equal(await connect([port,'localhost']),'ECONNREFUSED',String(port));",
        "assert(dials.length >= forms.length); assert(dials.every(address=>address==='127.0.0.1'||address==='::1')); assert.equal(resolverCalls,0);",
      ].join('\n'),
    )
    await expect(readFile(join(dir, 'denied.jsonl'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })
})
