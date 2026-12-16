// Child-only instrumentation for the synthetic installed-package check. Neither
// the hook budget nor the response is changed. Never log requests or content.
import assert from 'node:assert/strict'
import { existsSync, promises as fs, writeSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const { HOME, SAVE_CASE } = process.env
assert.equal(HOME, join(process.cwd(), 'home'))
assert.ok(globalThis[Symbol.for('dhakira.test.offline-network-installed')])
const emit = (event, data = {}) => writeSync(3, `${JSON.stringify({ event, ...data })}\n`)

if (['Stop', 'UserPromptSubmit'].includes(process.argv[2])) {
  const request = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    const start = performance.now()
    const ms = () => Math.round(performance.now() - start)
    options.signal.addEventListener('abort', () => emit('timeout', { ms: ms() }), { once: true })
    const response = await request(url, options)
    const parse = response.json.bind(response)
    response.json = async () => {
      const body = await parse()
      if (process.argv[2] === 'UserPromptSubmit') {
        const project = JSON.parse(options.body).cwd.split('/').at(-1)
        emit('recall', {
          status: response.status,
          scoped: body.projectId === `git:example.invalid/fixture/${project}`,
          turns: body.turnCount,
          empty: body.text === null || body.text === '',
        })
        return body
      }
      emit('receipt', {
        ok: body.ok === true,
        ms: ms(),
        status: response.status,
        captured: body.captured === true,
        durable: body.durable === true,
        committed: body.captureState === 'committed',
      })
      return body
    }
    return response
  }
} else if (SAVE_CASE === 'slow' || SAVE_CASE === 'drain') {
  // Pause after the real archive link, with the original owner and privacy
  // checks intact. The test releases either while serving or on SIGTERM.
  const link = fs.link
  let paused = false
  fs.link = async (from, to) => {
    const result = await link(from, to)
    if (paused || !to.startsWith(`${join(HOME, '.dhakira', 'conversations')}/`)) return result
    paused = true
    let stopping = false
    process.once('SIGTERM', () => {
      stopping = true
    })
    emit('archive-linked')
    const until = Date.now() + 15000
    while (!stopping && !existsSync('continue-save')) {
      if (Date.now() > until) throw new Error('Test did not release archive write')
      await sleep(10)
    }
    emit(stopping ? 'draining' : 'continuing')
    return result
  }
  syncBuiltinESMExports()
}
