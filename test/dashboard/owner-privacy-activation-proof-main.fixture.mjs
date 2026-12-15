import { createServer, request } from 'node:http'
import { once } from 'node:events'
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
  gate,
  bounded,
  check,
  finish,
  idle,
} from '../helpers/owner-privacy-activation-proof-common.mjs'
const mode = process.argv[2],
  wallet = join(root, 'home', '.dhakira')
let error = null,
  upstream /** @type {import("../../src/store/wallet-runtime.ts").WalletRuntime} */
let owner
const baselineSignals = {
  SIGINT: new Set(process.listeners('SIGINT')),
  SIGTERM: new Set(process.listeners('SIGTERM')),
}
const closeServer = async (s) => {
  if (s?.listening)
    await /** @type {Promise<void>} */ (
      new Promise((resolve, reject) => s.close((e) => (e ? reject(e) : resolve())))
    )
}
async function http(port, path, body, headers = {}) {
  /** @type {import("node:http").ClientRequest|undefined} */ let req
  const result = await new Promise((resolve, reject) => {
    req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Dhakira-Client': 'cli',
          Connection: 'close',
          ...headers,
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (b) => chunks.push(b))
        res.once('error', reject)
        res.once('end', () =>
          resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString() }),
        )
      },
    )
    req.once('error', reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
  if (!(/** @type {import("node:http").ClientRequest} */ (/** @type {unknown} */ (req)).closed))
    await once(
      /** @type {import("node:http").ClientRequest} */ (/** @type {unknown} */ (req)),
      'close',
    )
  try {
    result.body = JSON.parse(result.text)
  } catch {}
  return result
}
try {
  await fs.mkdir(wallet)
  let configured = wallet
  if (mode === 'startup-failure') {
    const parentAlias = join(root, 'home-link')
    await fs.symlink(join(root, 'home'), parentAlias)
    configured = join(parentAlias, '.dhakira')
  }
  if (mode === 'main-chain') {
    upstream = createServer((req, res) => {
      req.resume()
      req.once('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' })
        res.end(
          JSON.stringify({
            id: 'synthetic',
            choices: [
              {
                message: {
                  role: 'assistant',
                  content:
                    'PostgreSQL transactions preserve relational invariants. MAIN_PROXY_CANARY',
                },
              },
            ],
          }),
        )
      })
    })
    upstream.listen(0, '127.0.0.1')
    await once(upstream, 'listening')
  }
  const cfg =
    [
      '# native main synthetic only',
      'walletDir: ' + JSON.stringify(configured),
      'incognito: true',
      'retrieval: { modelsResident: false }',
      'proxy: { host: "127.0.0.1", port: 0 }',
      'dashboard: { host: "127.0.0.1", port: 0 }',
      'extraction: { model: "", apiKey: "", baseUrl: "http://127.0.0.1:1", consolidate: false }',
      'injection: { minRelevanceScore: 0 }',
      upstream
        ? 'tools: [{ name: "synthetic", provider: "openai", apiKey: "synthetic-local-only", baseUrl: "http://127.0.0.1:' +
          /** @type {import("node:net").AddressInfo} */ (upstream.address()).port +
          '" }]'
        : 'tools: []',
    ].join('\n') + '\n'
  await fs.writeFile(join(wallet, 'config.yaml'), cfg)
  hooks.onOpen = () => {
    try {
      const current = runtime.currentWalletRuntime()
      if (current) {
        observer.owners.add(current)
        owner = current
      }
    } catch {
      /* expired teardown is not a new owner */
    }
  }
  // Guarded synthetic environment/config already exists before main import.
  observer.recordModule(
    new URL('../../src/index.ts', import.meta.url).pathname,
    'explicit actual main ESM import',
  )
  const { main } = await import('../../src/index.ts')
  if (mode === 'startup-failure') {
    await assert.rejects(
      main(),
      (e) => /** @type {NodeJS.ErrnoException} */ (e).code === 'owner_required',
    )
    check('M01 actual main binding failure awaited owner cleanup', () => {
      assert(owner)
      assert.equal(
        /** @type {import("../../src/store/wallet-runtime.ts").WalletRuntime} */ (
          /** @type {unknown} */ (owner)
        ).status().phase,
        'closed',
      )
      assert.equal(observer.dbs.size, 0)
      assert.equal(observer.servers.size, 0)
      assert.equal(observer.handles.filter((h) => h.h.fd !== -1).length, 0)
    })
    assert.equal(await fs.readFile(join(wallet, 'config.yaml'), 'utf8'), cfg)
    const successor = await runtime.openWalletRuntime(wallet)
    observer.owners.add(successor)
    await successor.close()
    check('M01 actual failure no rewrite or intake; native successor succeeds', () =>
      assert.equal(successor.status().phase, 'closed'),
    )
  } else if (mode === 'main-chain') {
    await main()
    await bounded(
      /** @type {Promise<void>} */ (
        new Promise((resolve) => {
          const target = () =>
            [...observer.servers.keys()].filter((s) => s !== upstream && s.listening).length === 3
          if (target()) {
            resolve()
            return
          }
          const timer = setInterval(() => {
            if (target()) {
              clearInterval(timer)
              resolve()
            }
          }, 5)
        })
      ),
      'main listeners',
    )
    const contentServers = [...observer.servers.keys()].filter((s) => s !== upstream && s.listening)
    let dashboard, proxy
    for (const server of contentServers) {
      const probe = await http(
        /** @type {import("node:net").AddressInfo} */ (server.address()).port,
        '/api/status',
      )
      if (probe.body?.privacy) {
        dashboard = server
        break
      }
    }
    assert(dashboard, 'actual dashboard identified')
    for (const server of contentServers.filter((s) => s !== dashboard)) {
      const probe = await http(
        /** @type {import("node:net").AddressInfo} */ (server.address()).port,
        '/health',
      )
      if (probe.status === 200) {
        proxy = server
        break
      }
    }
    // The production creation order is proxy, dashboard, then control (first listening).
    proxy ??= contentServers.find(
      (s) =>
        s !== dashboard && s.listeners('request').some((fn) => String(fn).includes('dispatch')),
    )
    assert(proxy, 'actual proxy identified')
    const port = /** @type {import("node:net").AddressInfo} */ (dashboard.address()).port
    const status = await http(port, '/api/status')
    check('M01 main seeded pause before intake', () => {
      assert.equal(status.body.incognito, true)
      assert.equal(status.body.privacy.paused, true)
      assert.equal(status.body.privacy.status, 'legacy')
    })
    assert.equal(await fs.readFile(join(wallet, 'config.yaml'), 'utf8'), cfg)
    const input = {
      tool: 'codex',
      projectId: 'explicit:main-proof',
      sessionId: 'main-native',
      turnId: 'paused',
      messages: [
        {
          role: 'user',
          content:
            'We chose PostgreSQL for transaction correctness. Remember PostgreSQL for the project database architecture.',
        },
        {
          role: 'assistant',
          content:
            'PostgreSQL preserves relational invariants with transaction correctness. MAIN_DISCOVERY_CANARY',
        },
      ],
    }
    check('M12 paused real intake refuses capture', () => {})
    assert.equal((await http(port, '/api/ingest', input)).body.captured, false)
    const chat = {
      model: 'synthetic-no-model',
      messages: [
        {
          role: 'user',
          content:
            'We chose PostgreSQL for transaction correctness in this project. Please retain this database architecture decision.',
        },
      ],
    }
    assert.equal(
      (
        await http(
          /** @type {import("node:net").AddressInfo} */ (proxy.address()).port,
          '/v1/chat/completions',
          chat,
          { Authorization: 'Bearer synthetic-local-only' },
        )
      ).status,
      200,
    )
    await idle(owner)
    const policy = await http(port, '/api/policy')
    assert.equal(policy.body.privacy.paused, true)
    const p = (
      await http(port, '/api/policy/preview', {
        expectedRevision: policy.body.privacy.revision,
        change: { kind: 'set-paused', enabled: false },
      })
    ).body
    const commit = await http(port, '/api/policy/commit', {
      operationId: p.operationId,
      previewDigest: p.previewDigest,
      expectedRevision: p.expectedRevision,
      confirmation: 'apply',
    })
    assert.equal(commit.status, 200)
    assert.equal(commit.body.state, 'complete')
    const after = await http(port, '/api/status')
    check('M12 actual main shared object reflects fresh resume', () => {
      assert.equal(after.body.incognito, false)
      assert.equal(after.body.privacy.paused, false)
    })
    const accepted = await http(port, '/api/ingest', { ...input, turnId: 'fresh' })
    assert.equal(accepted.body.captured, true, JSON.stringify(accepted))
    assert.equal(accepted.body.indexed, false)
    observer.recordModule(
      new URL('../../src/extraction/trigger.ts', import.meta.url).pathname,
      'explicit discovery flush used against actual main controller',
    )
    const { flushTriggeredExtraction } = await import('../../src/extraction/trigger.ts')
    await bounded(flushTriggeredExtraction(), 'actual main discovery')
    await idle(owner)
    const db = [...observer.dbs].find((d) => d.name === join(wallet, 'wallet.sqlite'))
    assert(db, 'actual main public DB observed at native prepare')
    const docs = db.prepare('SELECT COUNT(*) n FROM documents WHERE active=1').get()
    check('M12 initially-paused discovery indexes fresh capture after resume', () =>
      assert(docs.n > 0),
    )
    const consent = await http(port, '/api/policy', {
      mode: 'same-project',
      acknowledgeLegacyOmission: true,
    })
    assert.equal(consent.status, 200)
    const recalled = await http(port, '/api/recall', {
      tool: 'codex',
      projectId: 'explicit:main-proof',
      sessionId: 'main-native',
      query: 'PostgreSQL transaction correctness relational invariants',
    })
    check('M12 actual main recall fresh canary after discovery', () =>
      assert(recalled.text.includes('MAIN_DISCOVERY_CANARY'), recalled.text),
    )
    const raw = await http(
      /** @type {import("node:net").AddressInfo} */ (proxy.address()).port,
      '/v1/chat/completions',
      chat,
      { Authorization: 'Bearer synthetic-local-only' },
    )
    assert.equal(raw.status, 200)
    await idle(owner)
    await bounded(flushTriggeredExtraction(), 'proxy discovery')
    await idle(owner)
    const paused = await http(port, '/api/incognito', { enabled: true })
    assert.equal(paused.status, 200)
    const again = await http(port, '/api/status')
    check('M12 subsequent pause visible to API and live intake', () => {
      assert.equal(again.body.incognito, true)
      assert.equal(again.body.privacy.paused, true)
    })
    assert.equal(
      (await http(port, '/api/ingest', { ...input, turnId: 'paused-again' })).body.captured,
      false,
    )
    event('explicit-graceful-signal', { signal: 'SIGTERM', target: process.pid })
    process.kill(process.pid, 'SIGTERM')
    await bounded(
      /** @type {import("../../src/store/wallet-runtime.ts").WalletRuntime} */ (
        /** @type {unknown} */ (owner)
      ).close(),
      'main registered shutdown',
    )
    check('M01 main owner and public DB actually closed', () => {
      assert.equal(
        /** @type {import("../../src/store/wallet-runtime.ts").WalletRuntime} */ (
          /** @type {unknown} */ (owner)
        ).status().phase,
        'closed',
      )
      assert.equal(db.open, false)
    })
    // Native control listener closes after its source-owned receipt grace period.
    for (const server of contentServers)
      if (server.listening)
        await bounded(once(server, 'close'), 'control listener actual close', 12000)
  } else throw Error('unknown main mode')
} catch (e) {
  error = e
  event('strict-failure', { mode, message: e.message, code: e.code, stack: e.stack })
} finally {
  for (const key of Object.keys(hooks)) delete hooks[key]
  if (
    owner &&
    /** @type {import("../../src/store/wallet-runtime.ts").WalletRuntime} */ (
      /** @type {unknown} */ (owner)
    ).status().phase !== 'closed'
  ) {
    const handlers = process.listeners('SIGTERM').filter((f) => !baselineSignals.SIGTERM.has(f))
    if (handlers.length) {
      event('cleanup-graceful-signal', { signal: 'SIGTERM' })
      process.kill(process.pid, 'SIGTERM')
    }
    try {
      await bounded(
        /** @type {import("../../src/store/wallet-runtime.ts").WalletRuntime} */ (
          /** @type {unknown} */ (owner)
        ).close(),
        'cleanup actual owner',
        12000,
      )
    } catch (e) {
      event('cleanup-error', { message: e.message, code: e.code })
      error ??= e
    }
  }
  for (const server of observer.servers.keys())
    if (server.listening) {
      try {
        await bounded(closeServer(server), 'actual server close', 12000)
      } catch (e) {
        error ??= e
      }
    }
  for (const signal of Object.keys(baselineSignals)) {
    for (const handler of process.listeners(signal))
      if (!baselineSignals[signal].has(handler)) {
        process.off(signal, handler)
        event('signal-listener-removed', { signal })
      }
  }
}
await finish(error, {
  mode,
  rootRetained: true,
  exitKind:
    mode === 'main-chain'
      ? 'explicit graceful SIGTERM then natural event-loop exit'
      : 'natural loop exit; main rejection caught without process.exit',
})
