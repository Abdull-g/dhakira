// Run from installed-package.sh. Exercise only generated projects and client files.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const work = process.argv[2]
assert.equal(process.env.HOME, join(work, 'home'))
assert.ok(globalThis[Symbol.for('dhakira.test.offline-network-installed')])
const prefix = join(work, 'prefix')
const product = join(prefix, 'lib/node_modules/dhakira')
const entry = join(product, 'dist/hooks/dhakira-hook.mjs')
const observer = fileURLToPath(new URL('./save-probe.mjs', import.meta.url))
const installed = createRequire(join(product, 'package.json'))
const json = (file) => JSON.parse(readFileSync(file, 'utf8'))
const sha = (data) => createHash('sha256').update(data).digest('hex')
const [pack] = json(join(work, 'pack.json'))
const fixtures = join(work, 'fixtures')
mkdirSync(fixtures)

function fixture(name) {
  const cwd = join(fixtures, name)
  const home = join(cwd, 'home')
  mkdirSync(home, { recursive: true })
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    CI: 'true',
    NO_COLOR: '1',
    TMPDIR: cwd,
    NODE_OPTIONS: process.env.NODE_OPTIONS,
    DHAKIRA_TEST_NETWORK_DENIAL_LOG: process.env.DHAKIRA_TEST_NETWORK_DENIAL_LOG,
    NODE_LLAMA_CPP_SKIP_DOWNLOAD: 'true',
    NODE_LLAMA_CPP_POSTINSTALL: 'skip',
    DHAKIRA_E2E_MODELS: '0',
  }
  return { cwd, env, wallet: join(home, '.dhakira') }
}

test('installed payload matches the tarball and the build; reconnect, disconnect and old wallet guard', () => {
  assert.equal(pack.name, 'dhakira')
  assert.equal(pack.version, json('package.json').version)
  const files = [
    ...readdirSync('dist', { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => join(f.parentPath, f.name)),
    ...json('package.json').files.filter((f) => f !== 'dist/'),
    'package.json',
  ].sort()
  assert.deepEqual(pack.files.map((f) => f.path).sort(), files)
  const payload = files.map((file) => {
    const bytes = readFileSync(join(product, file))
    assert.ok(bytes.equals(readFileSync(file)), `different installed file: ${file}`)
    if (file.endsWith('.map')) {
      for (const path of JSON.parse(bytes).sources)
        assert.doesNotMatch(path, /^(?:\/|file:|[A-Z]:)/i)
    }
    return [file, sha(bytes)]
  })
  console.log(
    'Package proof',
    JSON.stringify({
      files: files.length,
      sha256: sha(readFileSync(join(work, pack.filename))),
      payload: sha(JSON.stringify(payload)),
    }),
  )
  for (const name of [...Object.keys(json('package.json').dependencies), 'better-sqlite3']) {
    const pkg = json(join(product, 'node_modules', name, 'package.json'))
    assert.equal(pkg.name, name)
    console.log('Resolved', name, pkg.version)
  }
  const { cwd, env, wallet } = fixture('setup')
  const cli = (args, expected = 0) => {
    const r = spawnSync(join(prefix, 'bin/dhakira'), args, {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 20000,
    })
    assert.equal(r.status, expected, `unexpected CLI result: ${args[0]}`)
    return r.stdout
  }
  assert.equal(cli(['--version']).trim(), pack.version)
  mkdirSync(wallet)
  const prior = join(wallet, 'existing.md')
  writeFileSync(prior, 'Keep this synthetic note intact.')
  assert.match(cli(['init'], 1), /Wallet path already exists/)
  assert.deepEqual(readdirSync(wallet), ['existing.md'])
  assert.equal(readFileSync(prior, 'utf8'), 'Keep this synthetic note intact.')
  const toml = installed('smol-toml')
  const original = {
    model: 'fixture',
    hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'echo existing' }] }] },
  }
  for (const [tool, dir, file, codec] of [
    ['claude-code', '.claude', 'settings.json', JSON],
    ['codex', '.codex', 'config.toml', toml],
  ]) {
    mkdirSync(join(env.HOME, dir))
    const path = join(env.HOME, dir, file)
    writeFileSync(path, codec.stringify(original))
    // TOML tables may have null prototypes. Compare the same parser before and after.
    const before = codec.parse(readFileSync(path, 'utf8'))
    cli(['connect', tool])
    cli(['connect', tool])
    const config = codec.parse(readFileSync(path, 'utf8'))
    for (const name of ['Stop', 'UserPromptSubmit']) {
      const hooks = config.hooks[name].flatMap((g) => g.hooks)
      assert.equal(
        hooks.filter((h) => h.command.includes(entry) && h.command.includes(name)).length,
        1,
      )
    }
    cli(['disconnect', tool])
    assert.deepEqual(codec.parse(readFileSync(path, 'utf8')), before)
  }
})

async function ports() {
  const servers = [createServer(), createServer()]
  try {
    for (const s of servers) {
      s.listen(0, '127.0.0.1')
      await once(s, 'listening')
    }
    return servers.map((s) => s.address().port)
  } finally {
    await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))))
  }
}

async function until(predicate, label, timeout = 12000) {
  const end = Date.now() + timeout
  do {
    if (await predicate()) return
    await sleep(50)
  } while (Date.now() < end)
  throw new Error(`Timed out waiting for ${label}`)
}

// Read the actual stored plan and output bytes after the process exits, before
// restarting it. A dashboard response, index hit or successful exit is not proof.
function verifyDisk(wallet, committed, checkIndex) {
  const plans = join(wallet, 'sources/capture-plans')
  const markers = join(wallet, 'sources/captures')
  const names = readdirSync(plans)
  assert.equal(names.length, 1)
  const bytes = readFileSync(join(plans, names[0]))
  const plan = JSON.parse(bytes)
  assert.equal(names[0], `${plan.eventId}.json`)
  assert.deepEqual(
    plan.outputs.map((o) => o.kind),
    ['archive', 'turn'],
  )
  const markerNames = existsSync(markers) ? readdirSync(markers) : []
  assert.deepEqual(markerNames, committed ? names : [])
  if (committed) {
    const marker = json(join(markers, names[0]))
    assert.equal(marker.eventId, plan.eventId)
    assert.equal(marker.planHash, sha(bytes))
    assert.deepEqual(
      marker.outputs,
      plan.outputs.map(({ content: _, ...proof }) => proof),
    )
  }
  for (const out of plan.outputs) {
    const path = resolve(wallet, out.path)
    assert.ok(path.startsWith(`${wallet}/`))
    if (out.kind === 'turn' && !committed) assert.ok(!existsSync(path))
    else assert.equal(sha(readFileSync(path)), out.sha256)
  }
  const turn = plan.outputs[1]
  const db = new DatabaseSync(join(wallet, 'wallet.sqlite'), { readOnly: true })
  try {
    const rows = db
      .prepare("SELECT path FROM documents WHERE active=1 AND collection='turns'")
      .all()
    if (checkIndex || !committed || rows.length) {
      assert.deepEqual(
        rows.map((row) => row.path),
        committed ? [turn.path.replace(/^turns\//, '').replace('turn_', 'turn-')] : [],
      )
    }
    console.log('Disk proof', { archive: true, committed, indexed: rows.length })
  } finally {
    db.close()
  }
  return turn.id
}

for (const mode of ['normal', 'slow', 'drain']) {
  test(`installed Stop and restart: ${mode}`, { timeout: 95000 }, async () => {
    const { cwd, env, wallet } = fixture(mode)
    const [dashboard, proxy] = await ports()
    env.DHAKIRA_DASHBOARD_URL = `http://127.0.0.1:${dashboard}`
    mkdirSync(wallet)
    writeFileSync(
      join(wallet, 'config.yaml'),
      JSON.stringify({
        incognito: false,
        dashboard: { host: '127.0.0.1', port: dashboard },
        proxy: { host: '127.0.0.1', port: proxy },
        retrieval: { modelsResident: false },
      }),
    )
    for (const p of ['cedar', 'other']) {
      mkdirSync(join(cwd, p, '.git'), { recursive: true })
      writeFileSync(
        join(cwd, p, '.git/config'),
        `[remote "origin"]\n  url = https://example.invalid/fixture/${p}.git\n`,
      )
    }
    const transcript = join(cwd, 'example.jsonl')
    const session = 'synthetic-session'
    const answer = 'Use Larch for Cedar receipts because retries must keep their original order.'
    const prompt =
      'We chose the Larch queue for Cedar receipts because the old queue reordered items when retrying delivery.'
    writeFileSync(
      transcript,
      `${[
        {
          type: 'user',
          uuid: 'first-turn',
          sessionId: session,
          message: { role: 'user', content: prompt },
        },
        {
          type: 'assistant',
          sessionId: session,
          message: { role: 'assistant', content: [{ type: 'text', text: answer }] },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n')}\n`,
    )
    const logs = []
    const startTime = performance.now()
    function child(args, instrument = false) {
      const proc = spawn(
        process.execPath,
        [...(instrument ? ['--import', observer] : []), ...args],
        {
          cwd,
          env: { ...env, SAVE_CASE: mode },
          stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        },
      )
      const reply = { proc, closed: once(proc, 'close'), out: '', err: '' }
      for (const [stream, key] of [
        [proc.stdout, 'out'],
        [proc.stderr, 'err'],
      ])
        stream.on('data', (b) => {
          reply[key] = (reply[key] + b).slice(-12000)
        })
      let partial = ''
      proc.stdio[3].on('data', (b) => {
        const lines = (partial + b).split('\n')
        partial = lines.pop()
        for (const line of lines) {
          const entry = JSON.parse(line)
          logs.push(entry)
          console.log(mode, Math.round(performance.now() - startTime), entry)
        }
      })
      return reply
    }
    let daemon
    async function start(probe) {
      daemon = child([join(product, 'dist/index.js')], probe)
      daemon.proc.stdin.end()
      await until(
        () => {
          assert.equal(daemon.proc.exitCode, null, 'daemon exited during startup')
          return (daemon.out + daemon.err).includes('Dashboard at ')
        },
        'dashboard',
        28000,
      )
      assert.equal(Number(readFileSync(join(wallet, '.pid'), 'utf8')), daemon.proc.pid)
    }
    async function stop() {
      if (!daemon) return
      const current = daemon
      daemon = undefined
      const sent = current.proc.kill('SIGTERM')
      const timer = setTimeout(() => current.proc.kill('SIGKILL'), 35000)
      try {
        assert.deepEqual(await current.closed, [0, null])
        assert.ok(sent)
      } finally {
        clearTimeout(timer)
      }
    }
    async function api(path, body) {
      const response = await fetch(env.DHAKIRA_DASHBOARD_URL + path, {
        method: body ? 'POST' : 'GET',
        headers: { 'X-Dhakira-Client': 'dashboard', 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(6000),
      })
      assert.equal(response.status, 200, path)
      return response.json()
    }
    async function hook(event, fields) {
      const h = child([entry, event], true)
      h.proc.stdin.end(JSON.stringify({ hook_event_name: event, ...fields }))
      const timer = setTimeout(() => h.proc.kill('SIGKILL'), 7500)
      try {
        assert.deepEqual(await h.closed, [0, null])
        assert.equal(h.err, '')
        return h.out.trim() ? JSON.parse(h.out).hookSpecificOutput.additionalContext : ''
      } finally {
        clearTimeout(timer)
      }
    }
    const turns = () => api('/api/turns')
    const complete = (rows) =>
      rows.length === 1 &&
      rows[0].userContent === prompt &&
      rows[0].assistantContent === answer &&
      rows[0].capture?.state === 'verified_complete'
    const ask = async (project) => {
      const before = logs.length
      const context = await hook('UserPromptSubmit', {
        session_id: `fresh-${project}`,
        turn_id: 'question',
        cwd: join(cwd, project),
        prompt: 'Cedar',
      })
      const hasSource = project === 'cedar' && mode !== 'drain'
      assert.deepEqual(logs.slice(before), [
        { event: 'recall', status: 200, scoped: true, turns: hasSource ? 1 : 0, empty: !hasSource },
      ])
      return context
    }
    const committed = mode !== 'drain'
    try {
      await start(true)
      assert.equal((await api('/api/status')).incognito, false)
      assert.equal((await api('/api/policy')).reason, 'missing')
      await api('/api/policy', { mode: 'same-project', acknowledgeLegacyOmission: true })
      assert.equal(
        await hook('Stop', {
          session_id: session,
          cwd: join(cwd, 'cedar'),
          stop_hook_active: false,
          transcript_path: transcript,
          last_assistant_message: answer,
        }),
        '',
      )
      const first = await turns()
      console.log(mode, 'first read complete:', complete(first))
      if (mode === 'normal') {
        assert.ok(complete(first), 'normal save must be complete on the first read')
        assert.equal(logs.length, 1)
        const [r] = logs
        assert.ok(
          r.event === 'receipt' &&
            r.ok &&
            r.status === 200 &&
            r.captured &&
            r.durable &&
            r.committed,
        )
      } else {
        assert.deepEqual(
          logs.map((x) => x.event),
          ['archive-linked', 'timeout'],
        )
        // The hook starts its 1.5s budget before reading the transcript.
        // Allow a small scheduling margin, not an unbounded client wait.
        assert.ok(logs[1].ms >= 1200 && logs[1].ms <= 2100)
        assert.equal(first.length, 0)
        if (mode === 'slow') {
          writeFileSync(join(cwd, 'continue-save'), '1', { flag: 'wx' })
          await until(async () => complete(await turns()), 'original save without retry')
        }
      }
      await stop()
      if (mode !== 'normal') assert.equal(logs.at(-1).event, committed ? 'continuing' : 'draining')
      const id = verifyDisk(wallet, committed, false)
      await start(false)
      const after = await turns()
      if (committed) {
        assert.ok(complete(after))
        assert.equal(after[0].id, id)
        const context = await ask('cedar')
        assert.ok(
          context.includes(id) && context.includes('Larch'),
          'missing committed source on restart',
        )
      } else {
        // The privacy mirror refuses further publication during drain. Neither
        // restart nor a new prompt may turn an incomplete plan into a memory.
        assert.deepEqual(after, [])
        assert.equal(await ask('cedar'), '')
      }
      assert.equal(await ask('other'), '')
      await stop()
      assert.equal(verifyDisk(wallet, committed, true), id)
    } finally {
      await stop()
    }
  })
}
