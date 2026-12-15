import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import { parse } from 'yaml'
import {
  assert,
  fs,
  join,
  observer,
  root,
  hooks,
  event,
  core,
  runtime,
  fixture,
  closed,
  preview,
  set,
  commitRequest,
  binding,
  gate,
  bounded,
  check,
  finish,
  idle,
  releases,
} from '../helpers/owner-privacy-activation-proof-common.mjs'
observer.recordModule(
  new URL('../../src/dashboard/owner-privacy-api.ts', import.meta.url).pathname,
  'explicit prepared HTTP service import',
)
const { handleOwnerPrivacyApi } = await import('../../src/dashboard/owner-privacy-api.ts')
const mode = process.argv[2]
let f,
  server,
  error = null,
  port,
  cliCounter = 0
const work = [],
  requests = [],
  children = []
function wire(path, body, { disconnect = false } = {}) {
  /** @type {import("node:http").ClientRequest|undefined} */ let client
  const result = new Promise((resolve, reject) => {
    client = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Dhakira-Client': 'cli',
          Connection: 'close',
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (b) => chunks.push(b))
        res.once('end', () => {
          const text = Buffer.concat(chunks).toString()
          resolve({ status: res.statusCode, body: JSON.parse(text) })
        })
        res.once('error', reject)
      },
    )
    client.once('error', (e) =>
      disconnect
        ? resolve({ disconnected: /** @type {NodeJS.ErrnoException} */ (e).code })
        : reject(e),
    )
    if (body !== null) client.end(body === undefined ? undefined : JSON.stringify(body))
  })
  void result.catch(() => {})
  return {
    client: /** @type {import("node:http").ClientRequest} */ (/** @type {unknown} */ (client)),
    result,
  }
}
async function http(path, body) {
  const w = wire(path, body)
  const result = await w.result
  if (!w.client.closed) await once(w.client, 'close')
  return result
}
async function holdEffect() {
  const entered = gate(),
    release = gate()
  let h
  const task = f.owner.run('proof:real-effect', async () => {
    const t = await core.admitOwnerPrivacy(f.owner, binding)
    await core.withOwnerPrivacyEffect(f.owner, t, binding, async (permit) => {
      await core.assertOwnerPrivacyEffect(f.owner, permit)
      h = await fs.open(join(f.wallet, 'effect-' + work.length + '.txt'), 'wx')
      try {
        await h.writeFile('real short effect')
        await h.sync()
        entered.resolve()
        await release.promise
      } finally {
        await h.close()
      }
    })
  })
  work.push(task)
  void task.catch(() => {})
  await bounded(entered.promise, 'real effect entry')
  return {
    release,
    task,
    get handle() {
      return h
    },
  }
}
async function cli(args, requestBody, selectedPort = port) {
  const dir = join(root, 'cli-' + ++cliCounter)
  await fs.mkdir(dir)
  for (const name of ['home', 'tmp', 'config', 'cache', 'data', 'state', 'runtime'])
    await fs.mkdir(join(dir, name))
  const env = {
    ...process.env,
    PROOF_ROOT: dir,
    HOME: join(dir, 'home'),
    TMPDIR: join(dir, 'tmp'),
    TMP: join(dir, 'tmp'),
    TEMP: join(dir, 'tmp'),
    XDG_CONFIG_HOME: join(dir, 'config'),
    XDG_CACHE_HOME: join(dir, 'cache'),
    XDG_DATA_HOME: join(dir, 'data'),
    XDG_STATE_HOME: join(dir, 'state'),
    XDG_RUNTIME_DIR: join(dir, 'runtime'),
  }
  if (requestBody !== undefined) {
    const file = join(dir, 'request.json')
    await fs.writeFile(
      file,
      typeof requestBody === 'string' ? requestBody : JSON.stringify(requestBody),
    )
    args = [...args, file]
  }
  assert.equal(await fs.realpath(dir), dir)
  assert(dir.startsWith(root + '/'))
  const bindings = {}
  for (const relative of [
    'test/fixtures/owner-privacy-activation-proof-cli.mjs',
    'test/helpers/owner-privacy-activation-proof-resources.cjs',
    'test/helpers/enrolled-discovery-index-observer.cjs',
    'src/cli-owner.ts',
    'src/cli-owner-privacy.ts',
  ]) {
    const source = new URL('../../' + relative, import.meta.url)
    const destination = join(dir, 'preimages', relative)
    await fs.mkdir(dirname(destination), { recursive: true })
    await fs.copyFile(source, destination, 1)
    bindings[relative] = createHash('sha256')
      .update(await fs.readFile(destination))
      .digest('hex')
  }
  const argv = [
    '--require',
    new URL('../helpers/enrolled-discovery-index-observer.cjs', import.meta.url).pathname,
    '--require',
    new URL('../helpers/owner-privacy-activation-proof-resources.cjs', import.meta.url).pathname,
    '--import',
    new URL('../../node_modules/tsx/dist/loader.mjs', import.meta.url).pathname,
    new URL('../fixtures/owner-privacy-activation-proof-cli.mjs', import.meta.url).pathname,
    String(selectedPort),
    ...args,
  ]
  await fs.writeFile(
    join(dir, 'launch.json'),
    JSON.stringify(
      {
        command: process.execPath,
        args: argv,
        env,
        bindings,
        nodeVersion: process.version,
        cwd: process.cwd(),
        before: new Date().toISOString(),
      },
      null,
      2,
    ),
  )
  const child = spawn(process.execPath, argv, { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = '',
    stderr = ''
  child.stdout.on('data', (b) => {
    stdout += b
  })
  child.stderr.on('data', (b) => {
    stderr += b
  })
  children.push(child)
  const exit = await bounded(
    new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ pid: child.pid, code, signal }))
    }),
    'CLI actual exit',
    25000,
  )
  await fs.writeFile(join(dir, 'stdout.log'), stdout)
  await fs.writeFile(join(dir, 'stderr.log'), stderr)
  await fs.writeFile(join(dir, 'exit.json'), JSON.stringify(exit))
  event('cli-child-closed', { ...exit, dir, args })
  assert.notEqual(exit.code, 97, 'native CLI resource ledger incomplete')
  let value
  try {
    value = JSON.parse(stdout)
  } catch {}
  return { ...exit, stdout, stderr, value, dir }
}
try {
  f = await fixture(mode)
  server = createServer((req, res) => {
    requests.push({ path: req.url, method: req.method, req, res })
    res.setHeader('Connection', 'close')
    const task = f.owner.run('proof:actual-http-request', () =>
      handleOwnerPrivacyApi(req, res, f.owner, {
        observerTimeoutMs: mode === 'direct-modern-alias-overlap' ? 40 : 2000,
      }),
    )
    work.push(task)
    void task.catch((e) => {
      event('http-task-rejection', { message: e.message, code: e.code })
      if (!res.destroyed) {
        res.writeHead(503)
        res.end('{}')
      }
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  port = /** @type {import("node:net").AddressInfo} */ (server.address()).port
  if (mode === 'direct-modern-alias-overlap') {
    const original = await f.owner.run('proof:current', () => core.readOwnerPrivacy(f.owner))
    const direct = await f.owner.run('proof:direct-exclusion-preview', () =>
      preview(f.owner, { kind: 'exclude-project', projectId: 'explicit:excluded-proof' }),
    )
    const modern = (
      await http('/api/policy/preview', {
        expectedRevision: original.revision,
        change: { kind: 'set-paused', enabled: true },
      })
    ).body
    const fixed = commitRequest(modern),
      held = await holdEffect()
    // Deliberate pre-preview native read hold: the observer cannot know an ID yet.
    const beforePreview = gate(),
      allowPreview = gate()
    let aliasRead
    hooks.afterRead = async (rec) => {
      if (!aliasRead && rec.path === join(f.wallet, 'config.yaml')) {
        aliasRead = rec
        beforePreview.resolve()
        await allowPreview.promise
      }
    }
    const aliasRequest = wire('/api/incognito', { enabled: true })
    await bounded(beforePreview.promise, 'alias native pre-preview read')
    const alias = await aliasRequest.result
    if (!aliasRequest.client.closed) await once(aliasRequest.client, 'close')
    check('M05 early alias timeout honestly has no preview ID or core admission', () => {
      assert.equal(alias.status, 503)
      assert.equal(alias.body.code, 'publication_unconfirmed')
      assert.equal(alias.body.operationId, undefined)
      assert.equal(
        f.owner.status().pending.filter((x) => x === 'owner-privacy:legacy-set').length,
        1,
      )
      assert(!f.owner.status().pending.includes('owner-privacy-commit'))
    })
    allowPreview.resolve()
    delete hooks.afterRead
    // Metadata observation, never an owner task per sample. The predicate, not
    // elapsed time, proves admission. Core sets its barrier BEFORE this task.
    let admissionTimer
    try {
      await bounded(
        /** @type {Promise<void>} */ (
          new Promise((resolve) => {
            const inspect = () => {
              if (f.owner.status().pending.includes('owner-privacy-commit')) resolve()
            }
            admissionTimer = setInterval(inspect, 5)
            inspect()
          })
        ),
        'actual admitted core commit',
      )
    } finally {
      clearInterval(admissionTimer)
    }
    const barrier = await f.owner.run('proof:one-admission-snapshot', () =>
      core.readOwnerPrivacy(f.owner),
    )
    check('M05 one real alias task pending native effect', () => {
      assert.equal(barrier.barrier, 'pending')
      assert.equal(barrier.paused, false)
      assert.equal(barrier.effective.capture, 'pending')
      assert.notEqual(held.handle.fd, -1)
      assert.equal(
        f.owner.status().pending.filter((x) => x === 'owner-privacy:legacy-set').length,
        1,
      )
    })
    event('admitted-core-barrier', { barrier, pending: f.owner.status().pending })
    const busy = await http('/api/incognito', { enabled: false })
    assert.equal(busy.body.code, 'privacy_pending')
    const modernBusy = await http('/api/policy/commit', fixed)
    assert.equal(modernBusy.body.code, 'privacy_pending')
    await assert.rejects(
      f.owner.run('proof:overlap-direct-exclusion', () =>
        core.commitOwnerPrivacy(f.owner, commitRequest(direct)),
      ),
      (e) => /** @type {NodeJS.ErrnoException} */ (e).code === 'privacy_pending',
    )
    check('M05 direct modern second alias exclusion all respect one lane', () =>
      assert.equal(f.config.incognito, true),
    )
    held.release.resolve()
    await held.task
    await idle(f.owner)
    const aliasDisk = parse(await fs.readFile(join(f.wallet, 'config.yaml'), 'utf8'))
    assert.equal(aliasDisk.ownerPrivacy.receipts.length, 1)
    const aliasId = aliasDisk.ownerPrivacy.receipts[0].operationId
    assert(/^pop_[a-f0-9]{32}$/.test(aliasId))
    event('actual-alias-receipt', { operationId: aliasId })
    const old = await http('/api/policy/commit', fixed)
    check('M05 modern exact revision never refreshed after alias changed generation', () => {
      assert.equal(old.status, 409)
      assert.equal(old.body.code, 'stale_revision')
      assert.deepEqual(fixed, commitRequest(modern))
    })
    await assert.rejects(
      f.owner.run('proof:stale-direct-exclusion', () =>
        core.commitOwnerPrivacy(f.owner, commitRequest(direct)),
      ),
      (e) => /** @type {NodeJS.ErrnoException} */ (e).code === 'stale_revision',
    )
    const pResume = (
      await http('/api/policy/preview', {
        expectedRevision: (
          await f.owner.run('proof:current', () => core.readOwnerPrivacy(f.owner))
        ).revision,
        change: { kind: 'set-paused', enabled: false },
      })
    ).body
    await f.owner.run('proof:fresh-direct-exclusion', async () => {
      const p = await preview(f.owner, {
        kind: 'exclude-project',
        projectId: 'explicit:excluded-proof',
      })
      assert.equal((await core.commitOwnerPrivacy(f.owner, commitRequest(p))).state, 'complete')
    })
    const stale = await http('/api/policy/commit', commitRequest(pResume))
    assert.equal(stale.status, 409)
    assert.equal(stale.body.code, 'stale_revision')
    const resumed = await http('/api/incognito', { enabled: false })
    assert([200, 503].includes(resumed.status))
    await idle(f.owner)
    const now = await f.owner.run('proof:current-ABA', () => core.readOwnerPrivacy(f.owner))
    check('M05 named ABA/exclusion overlap retains scope and truthful old receipt', () => {
      assert.equal(now.paused, false)
      assert(now.captureExclusions.projects.includes('explicit:excluded-proof'))
      assert.equal(f.config.incognito, false)
    })
    const oldAlias = await f.owner.run('proof:historical-alias', () =>
      core.readOwnerPrivacyOperation(f.owner, aliasId),
    )
    assert.equal(oldAlias.historical, true)
    const disk = parse(await fs.readFile(join(f.wallet, 'config.yaml'), 'utf8'))
    assert.equal(disk.ownerPrivacy.receipts.length, 3)
    assert.equal(disk.ownerPrivacy.receipts.filter((r) => r.operationId === aliasId).length, 1)
    check('M05 exactly alias pause direct exclusion alias resume; no duplicates', () =>
      assert.equal(disk.incognito, false),
    )
  } else if (mode === 'observer-disconnect') {
    const before = await fs.readFile(join(f.wallet, 'config.yaml'), 'utf8')
    const malformed = await http('/api/incognito', { enabled: true, extra: true })
    assert.equal(malformed.status, 400)
    const partialData = gate()
    hooks.onRequestData = (req) => {
      if (req.url === '/api/incognito') partialData.resolve()
    }
    const w = wire('/api/incognito', null, { disconnect: true })
    w.client.write('{"enabled":')
    await bounded(partialData.promise, 'actual partial body data event')
    delete hooks.onRequestData
    w.client.destroy()
    await w.result
    await Promise.allSettled(work)
    await idle(f.owner)
    assert.equal(await fs.readFile(join(f.wallet, 'config.yaml'), 'utf8'), before)
    check('M11 invalid and disconnect before submit produce no mutation', () =>
      assert.equal(f.config.incognito, false),
    )
    let renamed = false,
      target
    const held = gate(),
      release = gate()
    hooks.afterRename = (from, to) => {
      if (String(to) === join(f.wallet, 'config.yaml')) renamed = true
    }
    hooks.onOpen = (rec) => {
      if (renamed && !target && rec.path === join(f.wallet, 'config.yaml')) target = rec
    }
    hooks.beforeClose = async (rec) => {
      if (rec === target) {
        held.resolve()
        await release.promise
      }
    }
    const submitted = wire('/api/incognito', { enabled: true }, { disconnect: true })
    await bounded(held.promise, 'real readback held before disconnect')
    assert.equal(requests.at(-1).res.writableEnded, false, 'actual observer still connected before explicit destroy')
    submitted.client.destroy()
    const disconnectResult = await submitted.result
    assert.equal(disconnectResult.disconnected, 'ECONNRESET')
    event('actual-post-submit-disconnect', { code: disconnectResult.disconnected })
    if (!submitted.client.closed) await once(submitted.client, 'close')
    await Promise.allSettled(work)
    check('M11 disconnected observer does not cancel actual one-task mutation', () => {
      assert(f.owner.status().pending.includes('owner-privacy:legacy-set'))
      assert.notEqual(target.h.fd, -1)
      assert.equal(requests.at(-1).res.listenerCount('close'), 0)
    })
    release.resolve()
    await idle(f.owner)
    const disk = parse(await fs.readFile(join(f.wallet, 'config.yaml'), 'utf8'))
    check('M11 entered disconnected task settles exactly once without poll or retry', () => {
      assert.equal(disk.incognito, true)
      assert.equal(disk.ownerPrivacy.receipts.length, 1)
      assert.equal(target.h.fd, -1)
    })
  } else if (mode === 'cli-roundtrip') {
    const beforeRequests = requests.length
    const invalid = await cli(['policy-preview'], ' '.repeat(131073))
    assert.equal(invalid.code, 2)
    assert.equal(requests.length, beforeRequests)
    check('M12 native bounded file rejects overflow before HTTP', () =>
      assert.equal(invalid.stdout, ''),
    )
    const current = await f.owner.run('proof:current', () => core.readOwnerPrivacy(f.owner))
    const p = await cli(['policy-preview'], {
      expectedRevision: current.revision,
      change: { kind: 'set-paused', enabled: true },
    })
    assert.equal(p.code, 0, p.stderr)
    const v = p.value
    assert(v?.operationId)
    const args = ['policy-commit', v.operationId, v.previewDigest, v.expectedRevision, '--confirm']
    const commit = await cli(args)
    assert.equal(commit.code, 0, commit.stderr)
    assert.equal(commit.value.state, 'complete')
    const op = await cli(['policy-operation', v.operationId])
    assert.equal(op.code, 0, op.stderr)
    assert.equal(op.value.current.paused, true)
    check('M12 actual native CLI bounded preview exact commit operation roundtrip', () =>
      assert.equal(f.config.incognito, true),
    )
    await f.owner.run('proof:direct-resume', () => set(f.owner, false))
    const historical = await cli(['policy-operation', v.operationId])
    check('M12 real historical operation emits nonzero and no active claim', () => {
      assert.equal(historical.code, 1)
      assert.equal(historical.value.historical, true)
      assert.equal(historical.value.current.paused, false)
      assert(!historical.stdout.includes('active'))
    })
    // Transport mismatch uses the actual saved receipt, no forged owner/ticket and no second core commit.
    let mismatches = 0
    const mismatch = createServer((req, res) => {
      mismatches++
      req.resume()
      res.writeHead(202, { 'Content-Type': 'application/json', Connection: 'close' })
      res.end(JSON.stringify(commit.value))
    })
    mismatch.listen(0, '127.0.0.1')
    await once(mismatch, 'listening')
    try {
      const r = await cli(
        args,
        undefined,
        /** @type {import("node:net").AddressInfo} */ (mismatch.address()).port,
      )
      check('M12 native CLI HTTP/complete DTO mismatch exits nonzero no retry', () => {
        assert.equal(r.code, 1)
        assert.equal(r.stdout, '')
        assert.equal(mismatches, 1)
      })
    } finally {
      await new Promise((resolve) => mismatch.close(resolve))
    }
    const pendingPreview = await f.owner.run('proof:pending-preview', () =>
        preview(f.owner, { kind: 'set-paused', enabled: true }),
      ),
      held = await holdEffect()
    const pending = await cli([
      'policy-commit',
      pendingPreview.operationId,
      pendingPreview.previewDigest,
      pendingPreview.expectedRevision,
      '--confirm',
    ])
    check('M12 actual CLI pending receipt remains nonzero while native effect held', () => {
      assert.equal(pending.code, 1)
      assert.equal(pending.value.state, 'pending')
      assert.equal(pending.value.durable, false)
      assert.notEqual(held.handle.fd, -1)
    })
    held.release.resolve()
    await held.task
    await idle(f.owner)
    assert.equal(
      (
        await f.owner.run('proof:settled', () =>
          core.readOwnerPrivacyOperation(f.owner, pendingPreview.operationId),
        )
      ).receipt.state,
      'complete',
    )
  } else if (mode === 'cli-unconfirmed') {
    const p = await f.owner.run('proof:fault-preview', () =>
      preview(f.owner, { kind: 'set-paused', enabled: true }),
    )
    let hit = false
    hooks.afterRename = (from, to) => {
      if (String(to) === join(f.wallet, 'config.yaml') && !hit) {
        hit = true
        throw Error('proof: real rename then CLI unconfirmed')
      }
    }
    const result = await cli([
      'policy-commit',
      p.operationId,
      p.previewDigest,
      p.expectedRevision,
      '--confirm',
    ])
    check('M12 actual CLI native publication uncertainty is nonzero and never active', () => {
      assert(hit)
      assert.equal(result.code, 1)
      assert.equal(result.value.state, 'unconfirmed')
      assert.equal(result.value.durable, false)
      assert.equal(f.config.incognito, true)
    })
  } else throw Error('unknown CLI mode')
} catch (e) {
  error = e
  event('strict-failure', { mode, message: e.message, code: e.code, stack: e.stack })
} finally {
  for (const g of releases) g.resolve()
  for (const key of Object.keys(hooks)) delete hooks[key]
  await Promise.allSettled(work)
  if (server?.listening)
    await bounded(new Promise((resolve) => server.close(resolve)), 'server actual close', 10000)
  if (f && f.owner.status().phase !== 'closed')
    try {
      await closed(f)
    } catch (e) {
      error ??= e
    }
  if (mode === 'direct-modern-alias-overlap' || mode === 'observer-disconnect')
    try { await observer.waitForTimers() } catch (e) { error ??= e }
  for (const child of children)
    if (child.exitCode === null && child.signalCode === null) {
      event('unsettled-cli-child', { pid: child.pid })
      error ??= Error('CLI child not settled')
    }
}
await finish(error, {
  mode,
  rootRetained: true,
  children: children.map((c) => ({ pid: c.pid, code: c.exitCode, signal: c.signalCode })),
  requests: requests.map(({ path, method, req, res }) => ({
    path,
    method,
    requestComplete: req.complete,
    responseEnded: res.writableEnded,
    responseDestroyed: res.destroyed,
    closeListeners: res.listenerCount('close'),
  })),
})
