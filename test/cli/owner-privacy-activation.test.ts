import { spawn } from 'node:child_process'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { expect, it } from 'vitest'

const id = 'pop_' + 'a'.repeat(32)
it('native CLI routes privacy operation over loopback, never direct wallet fallback', async () => {
  const paths: string[] = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    paths.push(req.url!)
    res.writeHead(503, { 'Content-Type': 'application/json', Connection: 'close' })
    res.end(JSON.stringify({ ok: false, code: 'operation_unknown' }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  try {
    const child = spawn(
      process.execPath,
      [
        '--import',
        './node_modules/tsx/dist/loader.mjs',
        'test/fixtures/owner-privacy-activation-cli.ts',
        String(port),
        'policy-operation',
        id,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TSX_DISABLE_CACHE: '1' } },
    )
    let output = '',
      error = ''
    child.stdout.on('data', (b) => (output += b))
    child.stderr.on('data', (b) => (error += b))
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', resolve)
    })
    expect(code).toBe(1)
    expect(paths).toEqual(['/api/policy/operations/' + id])
    expect(output).toBe('')
    expect(error).not.toContain('active')
    console.log(
      'C1_CLI_CHILD',
      JSON.stringify({ pid: child.pid, code, signal: child.signalCode, paths }),
    )
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}, 15000)

it.each([
  { state: 'complete', status: 200, exit: 0 },
  { state: 'pending', status: 202, exit: 1 },
  { state: 'complete', status: 202, exit: 1 },
  { state: 'complete', status: 503, exit: 1 },
  { state: 'unconfirmed', status: 503, exit: 1 },
])('M12 native CLI requires matching receipt and HTTP status: %j', async ({
  state,
  status,
  exit,
}) => {
  const revision = 'prv_' + 'b'.repeat(64)
  const receipt = {
    coverage: 'enrolled-core-effects-only',
    operationId: id,
    fromRevision: revision,
    toRevision: state === 'complete' ? 'prv_' + 'c'.repeat(64) : null,
    state,
    durable: state === 'complete',
    changed: true,
    effective: {
      capture: state === 'complete' ? 'blocked' : state === 'pending' ? 'pending' : 'blocked',
      recall: state === 'complete' ? 'blocked' : state === 'pending' ? 'pending' : 'blocked',
      processing: state === 'complete' ? 'blocked' : state === 'pending' ? 'pending' : 'blocked',
    },
    pendingWork: 'held-not-replayed',
    derived: 'omitted-or-revalidate',
    alreadyDelivered: 'not-retractable',
    ...(state === 'unconfirmed' ? { errorCode: 'publication_unconfirmed' } : {}),
  }
  let requests = 0
  const server = createServer((req, res) => {
    requests++
    req.resume()
    res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' })
    res.end(JSON.stringify(receipt))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = (server.address() as { port: number }).port
    const child = spawn(
      process.execPath,
      [
        '--import',
        './node_modules/tsx/dist/loader.mjs',
        'test/fixtures/owner-privacy-activation-cli.ts',
        String(port),
        'policy-commit',
        id,
        'd'.repeat(64),
        revision,
        '--confirm',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let output = ''
    child.stdout.on('data', (b) => (output += b))
    child.stderr.resume()
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', resolve)
    })
    expect(code).toBe(exit)
    expect(requests).toBe(1)
    if (exit === 0) expect(JSON.parse(output).operationId).toBe(id)
    expect(output).not.toContain('active')
    console.log(
      'C1_CLI_CLASSIFICATION',
      JSON.stringify({ state, status, code, pid: child.pid, signal: child.signalCode }),
    )
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}, 15000)
