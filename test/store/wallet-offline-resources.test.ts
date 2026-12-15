import { spawn } from 'node:child_process'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { describe, expect, it } from 'vitest'
import { openLeasedWalletRuntime, openWalletRuntime } from '../../src/store/wallet-runtime.js'

interface State {
  nonceRestored: boolean
  grandchildDone: boolean
  actionEntries: number
  staleDenied: boolean
  laterSuccesses: number
  genericCloserCalls: number
  fired: boolean
  privateOpens: number
  rawReaddir: number
  contentOpens: number
  snapshotOpens: number
  unlinkCalls: number
  openFiles: number
  openDirs: number
  maxFileCloseCalls: number
  maxDirCloseCalls: number
  noncePresent: boolean
}
interface Message {
  event: string
  result?: { outcome: string; code: string; release: string }
  initial?: { outcome: string }
  duplicate?: { code: string }
  state: State
  before: State
  admitted?: boolean
}
async function fixture(scenario: string) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'offline-process-')))
  await fs.mkdir(join(root, 'memories'))
  await fs.writeFile(
    join(root, 'memories', 'mem_test.md'),
    '---\nid: mem_test\ntype: fact\n---\n\nprivate synthetic fact',
  )
  if (scenario === 'startup-release-sync' || scenario === 'clean-startup-refusal') {
    await fs.mkdir(join(root, '.wallet-runtime-lease'), { mode: 0o700 })
    await fs.writeFile(join(root, '.wallet-runtime-lease', 'unknown'), '')
  }
  if (scenario === 'fence-close') await fs.writeFile(join(root, '.wallet-runtime.recovery'), '{}')
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(new URL('./fixtures/wallet-offline-child.mjs', import.meta.url)),
      scenario,
      root,
    ],
    { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: { ...process.env, DHAKIRA_E2E_MODELS: '0' } },
  )
  let stderr = ''
  child.stderr?.on('data', (value) => {
    stderr = (stderr + value).slice(-8192)
  })
  const messages: Message[] = []
  const evidence: Message[] = []
  const listeners = new Set<() => void>()
  child.on('message', (value) => {
    messages.push(value as Message)
    evidence.push(value as Message)
    for (const notify of listeners) notify()
  })
  const exit = new Promise<void>((resolve) =>
    child.once('exit', () => {
      resolve()
      for (const notify of listeners) notify()
    }),
  )
  const next = (event: string): Promise<Message> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(check)
        reject(Error('child timeout: ' + stderr))
      }, 20000)
      function check() {
        const index = messages.findIndex((value) => value.event === event)
        if (index >= 0) {
          clearTimeout(timer)
          listeners.delete(check)
          resolve(messages.splice(index, 1)[0])
        } else if (child.exitCode !== null || child.signalCode !== null) {
          clearTimeout(timer)
          listeners.delete(check)
          reject(Error('child exited: ' + stderr))
        }
      }
      listeners.add(check)
      check()
    })
  const cleanup = async () => {
    if (child.exitCode === null && child.signalCode === null) child.send('exit')
    await exit // Actual observed owning process exit, never exitCode intention.
    await fs.rm(root, { recursive: true, force: true })
    if (process.env.DHAKIRA_OFFLINE_PROOF_LOG)
      await fs.appendFile(
        process.env.DHAKIRA_OFFLINE_PROOF_LOG,
        JSON.stringify({
          scenario,
          observedProcessExit: true,
          fixtureRemovedAfterExit: true,
          evidence,
        }) + '\n',
      )
  }
  return { root, child, next, cleanup }
}
async function sqlProbe(root: string): Promise<string> {
  const worker = new Worker(new URL('./fixtures/wallet-offline-sql-worker.mjs', import.meta.url), {
    workerData: root,
  })
  let result = 'missing'
  let closed = false
  worker.on('message', (value) => {
    result = value.result
    closed = value.closed
  })
  await new Promise<void>((resolve, reject) => {
    worker.once('error', reject)
    worker.once('exit', (code) => (code === 0 ? resolve() : reject(Error('SQL worker exit'))))
  })
  expect(closed).toBe(true)
  return result
}
async function excluded(root: string) {
  for (const open of [openWalletRuntime, openLeasedWalletRuntime]) {
    await expect(open(root)).rejects.toMatchObject({ code: 'WALLET_RUNTIME_BUSY' })
  }
}
describe('offline actual resource lifetime', () => {
  it.each([
    'content-close',
    'snapshot-close',
    'caught-control',
    'claim-close',
    'fallback-close',
    'fence-close',
    'directory-close',
    'lease-directory-close',
  ])('retains failed real close without retry: %s', async (scenario) => {
    const f = await fixture(scenario)
    try {
      const message = await f.next('result')
      expect(message.result).toMatchObject({
        outcome: 'blocked',
        code: 'lifetime-unconfirmed',
        release: 'not-attempted',
      })
      expect(message.duplicate).toMatchObject({ code: 'root-retained' })
      expect(message.state.fired).toBe(true)
      expect(message.state.openFiles + message.state.openDirs).toBeGreaterThan(0)
      expect(message.state.maxFileCloseCalls).toBeLessThanOrEqual(1)
      expect(message.state.maxDirCloseCalls).toBeLessThanOrEqual(1)
      expect(message.state.privateOpens).toBe(0)
      expect(message.state.rawReaddir).toBe(0)
      expect(message.state.unlinkCalls).toBe(0)
      if (scenario === 'caught-control') expect(message.state.laterSuccesses).toBeGreaterThan(0)
      if (scenario !== 'fence-close') await excluded(f.root)
    } finally {
      await f.cleanup()
    }
  }, 25000)
  it.each([
    'claim-sync',
    'acquisition-unsafe-owner',
    'bootstrap-sync',
    'snapshot-read',
    'content-read',
    'unknown-factory',
    'generic-resource',
    'ownership-restore',
    'directory-read',
    'lease-directory-read',
  ])('latched IO/unknown factory prevents automatic release: %s', async (scenario) => {
    const f = await fixture(scenario)
    try {
      const message = await f.next('result')
      expect(message.result).toMatchObject({
        code: 'lifetime-unconfirmed',
        release: 'not-attempted',
      })
      expect(message.duplicate).toMatchObject({ code: 'root-retained' })
      expect(message.state).toMatchObject({
        fired: true,
        noncePresent: true,
        unlinkCalls: 0,
        privateOpens: 0,
        rawReaddir: 0,
        openFiles: 0,
        openDirs: 0,
      })
      if (scenario === 'generic-resource') expect(message.state.genericCloserCalls).toBe(0)
      if (scenario === 'ownership-restore') {
        expect(message.state.nonceRestored).toBe(true)
        expect(message.state.laterSuccesses).toBeGreaterThan(0)
        expect(await sqlProbe(f.root)).toBe('busy')
      }
      await excluded(f.root)
    } finally {
      await f.cleanup()
    }
  }, 25000)
  it.each([
    'pending-close',
    'late-factory',
    'action-wait',
    'child-drain',
    'pending-control',
    'late-control-factory',
  ])('observer deadline retains actual operation: %s', async (scenario) => {
    const f = await fixture(scenario)
    try {
      const message = await f.next('pending')
      expect(message.initial).toMatchObject({ outcome: 'pending' })
      expect(message.duplicate).toMatchObject({ code: 'root-retained' })
      expect(message.state).toMatchObject({
        noncePresent: true,
        openFiles: scenario === 'action-wait' || scenario === 'child-drain' ? 0 : 1,
        unlinkCalls: 0,
      })
      const nonce = await fs.readFile(join(f.root, '.wallet-runtime.lock'), 'utf8')
      const inode = await fs.lstat(join(f.root, '.wallet-runtime-lease', 'owner.sqlite'))
      await excluded(f.root)
      expect(await fs.readFile(join(f.root, '.wallet-runtime.lock'), 'utf8')).toBe(nonce)
      expect((await fs.lstat(join(f.root, '.wallet-runtime-lease', 'owner.sqlite'))).ino).toBe(
        inode.ino,
      )
      expect(await sqlProbe(f.root)).toBe('busy')
      f.child.send('release')
      const completed = await f.next('result')
      expect(completed.admitted).toBe(true)
      expect(completed.state.actionEntries).toBe(scenario === 'action-wait' ? 1 : 0)
      if (scenario === 'child-drain') expect(completed.state.grandchildDone).toBe(true)
      expect(await sqlProbe(f.root)).toBe('free')
      expect(completed.state).toMatchObject({
        openFiles: 0,
        openDirs: 0,
        noncePresent: false,
        privateOpens: 0,
        rawReaddir: 0,
      })
    } finally {
      await f.cleanup()
    }
  }, 25000)
  it.each([
    'release-unlink',
    'release-sync',
    'startup-release-sync',
  ])('normalizes terminal partial release without retry: %s', async (scenario) => {
    const f = await fixture(scenario)
    try {
      const message = await f.next('result')
      expect(message.result).toMatchObject({ code: 'release-unconfirmed', release: 'unconfirmed' })
      expect(message.duplicate).toMatchObject({ code: 'root-retained' })
      expect(message.state).toMatchObject({
        fired: true,
        unlinkCalls: 1,
        openFiles: 0,
        openDirs: 0,
        noncePresent: scenario === 'release-unlink',
      })
      expect(JSON.stringify(message.result)).not.toContain('synthetic-private-detail')
      expect(JSON.stringify(message.result)).not.toContain(f.root)
    } finally {
      await f.cleanup()
    }
  }, 25000)
})

it.each([
  'fake-context',
  'expired-action',
])('private ALS/WeakMap denies %s with real guards retained', async (scenario) => {
  const f = await fixture(scenario)
  try {
    const message = await f.next('result')
    expect(message.result).toMatchObject({ code: 'lifetime-unconfirmed', release: 'not-attempted' })
    expect(message.state).toMatchObject({
      actionEntries: 1,
      openFiles: 0,
      openDirs: 0,
      noncePresent: true,
      unlinkCalls: 0,
    })
    expect(await sqlProbe(f.root)).toBe('busy')
    await excluded(f.root)
  } finally {
    await f.cleanup()
  }
}, 25000)
it('expired opaque context stays denied even with a restored active-frame boolean', async () => {
  const f = await fixture('stale-context')
  try {
    const message = await f.next('result')
    expect(message.result).toMatchObject({ outcome: 'checked', release: 'complete' })
    expect(message.state).toMatchObject({
      staleDenied: true,
      openFiles: 0,
      openDirs: 0,
      noncePresent: false,
    })
  } finally {
    await f.cleanup()
  }
}, 25000)

it('clean pre-runtime namespace refusal closes controls and releases only its own nonce', async () => {
  const f = await fixture('clean-startup-refusal')
  try {
    const message = await f.next('result')
    expect(message.result).toMatchObject({ code: 'owner-unavailable', release: 'complete' })
    expect(message.duplicate).toMatchObject({ code: 'owner-unavailable' })
    expect(message.state).toMatchObject({
      contentOpens: 0,
      actionEntries: 0,
      openFiles: 0,
      openDirs: 0,
      noncePresent: false,
    })
  } finally {
    await f.cleanup()
  }
}, 25000)
