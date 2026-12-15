import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { setImmediate as turn } from 'node:timers/promises'

const [mode, wallet] = process.argv.slice(2)
const path = join(wallet, 'config.yaml')
const native = { open: fs.open.bind(fs), rename: fs.rename.bind(fs) }
const tags = new AsyncLocalStorage()
const handles = []
const configHandles = []
const checks = []
const tasks = []
const code = (e) => e?.code ?? e?.name ?? 'unknown'
const gate = () => {
  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })
  return { promise, resolve }
}
const readerEntered = gate(),
  readerRelease = gate(),
  writerReady = gate()
const beforeRename = gate(),
  allowRename = gate(),
  renamed = gate(),
  allowRenameReturn = gate()
const effectEntered = gate(),
  effectRelease = gate(),
  closeEntered = gate(),
  closeRelease = gate()
let holdReader = false,
  readFault = false,
  holdClose = false,
  closeFault = false
let renameFault = false,
  renames = 0,
  renameCalls = 0,
  injected = 0,
  configOpens = 0
let nativeFailures = 0,
  expectedContention = 0,
  owner,
  trackedReader,
  publicationStage = 'none'
const out = { mode }
function check(condition, label) {
  checks.push({ label, pass: !!condition })
}
async function nativeCall(fn, args) {
  try {
    return await fn(...args)
  } catch (e) {
    nativeFailures++
    throw e
  }
}
async function pauseReader(h) {
  holdReader = false
  trackedReader = h
  if (h) out.readerMetaBefore = { ino: (await h.stat()).ino, nlink: (await h.stat()).nlink }
  readerEntered.resolve()
  await readerRelease.promise
}
fs.open = async (...args) => {
  let h
  try {
    h = await native.open(...args)
  } catch (e) {
    if (String(args[0]) === join(wallet, '.wallet-runtime.lock') && e.code === 'EEXIST')
      expectedContention++
    else nativeFailures++
    throw e
  }
  if (String(args[0]) !== wallet && !String(args[0]).startsWith(wallet + '/')) return h
  handles.push(h)
  if (String(args[0]) !== path) return h
  configOpens++
  configHandles.push(h)
  const tag = tags.getStore()
  const read = h.read.bind(h),
    close = h.close.bind(h)
  h.read = async (...values) => {
    const result = await nativeCall(read, values)
    if (tag === 'reader' && holdReader && mode !== 'prior-open' && mode !== 'prior-close')
      await pauseReader(h)
    if (readFault && (tag === 'reader' || mode === 'noop-read-failure')) {
      readFault = false
      injected++
      throw new Error('Synthetic native read completed then failed')
    }
    return result
  }
  h.close = async () => {
    if (tag === 'reader' && holdReader && mode === 'prior-close') await pauseReader(h)
    if (tag === 'reader' && holdClose) {
      holdClose = false
      closeEntered.resolve()
      await closeRelease.promise
    }
    if (tag === 'reader' && closeFault) {
      closeFault = false
      injected++
      throw new Error('Synthetic close did not close actual descriptor')
    }
    if (trackedReader === h && h.fd !== -1)
      out.readerMetaAtClose = { ino: (await h.stat()).ino, nlink: (await h.stat()).nlink }
    return nativeCall(close, [])
  }
  if (tag === 'reader' && holdReader && mode === 'prior-open') await pauseReader(h)
  return h
}
fs.rename = async (...args) => {
  if (String(args[1]) !== path) return native.rename(...args)
  renameCalls++
  publicationStage = 'before-rename'
  beforeRename.resolve()
  await allowRename.promise
  out.openConfigHandlesAtRename = configHandles.filter((h) => h.fd !== -1).length
  const result = await nativeCall(native.rename, args)
  renames++
  publicationStage = 'after-rename'
  renamed.resolve()
  await allowRenameReturn.promise
  if (renameFault) {
    renameFault = false
    injected++
    throw new Error('Synthetic rename completed then failed')
  }
  return result
}
syncBuiltinESMExports()
const { openWalletRuntime, inspectWalletRuntime } = await import(
  '../../../src/store/wallet-runtime.ts'
)
const {
  readOwnerPrivacy,
  previewOwnerPrivacy,
  commitOwnerPrivacy,
  readOwnerPrivacyOperation,
  admitOwnerPrivacy,
  assertOwnerPrivacyTicket,
  withOwnerPrivacyEffect,
  assertOwnerPrivacyEffect,
} = await import('../../../src/store/owner-privacy.ts')
const binding = {
  purpose: 'capture',
  scope: {
    projectId: 'explicit:observation',
    projectSource: 'explicit',
    tool: 'codex',
    nativeSessionId: 'session-one',
  },
}
const unknownId = 'pop_' + 'f'.repeat(32)
const commitInput = (p) => ({
  operationId: p.operationId,
  previewDigest: p.previewDigest,
  expectedRevision: p.expectedRevision,
  confirmation: 'apply',
})
async function rejection(fn) {
  try {
    await fn()
    return 'allowed'
  } catch (e) {
    return code(e)
  }
}
function ticketCode(t) {
  try {
    assertOwnerPrivacyTicket(owner, t, binding)
    return 'allowed'
  } catch (e) {
    return code(e)
  }
}
function track(task) {
  tasks.push(task)
  void task.catch(() => {})
  return task
}
async function prompt(fn) {
  let timer
  try {
    return await Promise.race([
      fn(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('inspection blocked behind publication')), 1500)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
async function unavailableInspection(p) {
  const opens = configOpens
  const now = await prompt(() => readOwnerPrivacy(owner))
  const operation = await prompt(() => readOwnerPrivacyOperation(owner, p.operationId))
  const unknown = await prompt(() => readOwnerPrivacyOperation(owner, unknownId))
  const replay = await prompt(() =>
    rejection(() =>
      commitOwnerPrivacy(owner, {
        operationId: unknownId,
        previewDigest: 'e'.repeat(64),
        expectedRevision: p.expectedRevision,
        confirmation: 'apply',
      }),
    ),
  )
  out.during = {
    now,
    operation,
    unknown,
    replay,
    configOpensDelta: configOpens - opens,
    publicationStage,
  }
  check(
    now.status === 'needs-review' && now.paused === null && now.revision === null,
    'pending inspection does not claim verified old settings',
  )
  check(
    now.barrier === 'pending' || now.barrier === 'blocked',
    'inspection retains pending or failed cutoff',
  )
  check(now.effective.capture === 'unavailable', 'gate inspection is explicitly unavailable')
  check(operation.receipt.state === 'pending', 'live operation inspection remains pending')
  check(
    unknown.receipt.state === 'unconfirmed' && !unknown.receipt.durable,
    'unknown operation does not claim success',
  )
  check(replay === 'privacy_pending', 'unknown replay is unavailable without queuing or replay')
  check(configOpens === opens, 'gate observations start zero config opens')
}
try {
  await fs.writeFile(path, 'incognito: false\n# preserve known policy bytes\n')
  owner = await openWalletRuntime(wallet)
  let historical
  if (mode === 'historical-during-gate') {
    allowRename.resolve()
    allowRenameReturn.resolve()
    historical = await owner.run('historical setup', async () => {
      const s = await readOwnerPrivacy(owner)
      const p = await previewOwnerPrivacy(owner, {
        expectedRevision: s.revision,
        change: { kind: 'exclude-project', projectId: 'explicit:past' },
      })
      const r = await commitOwnerPrivacy(owner, commitInput(p))
      assert.equal(r.state, 'complete')
      return { p, r }
    })
    await owner.close()
    owner = await openWalletRuntime(wallet)
    // This scenario gates before native IO using an entered reader, not the spent rename gates.
  }
  const actualOwned = owner.assertOwned.bind(owner)
  let writerChecks = 0
  owner.assertOwned = async () => {
    const writerCheck = tags.getStore() === 'writer' ? ++writerChecks : 0
    await actualOwned()
    if (tags.getStore() === 'reader' && holdReader && mode === 'prior-before-io')
      await pauseReader()
    if (writerCheck === 2) writerReady.resolve()
  }
  if (mode === 'lifetime-drain') {
    let mutation
    await owner.run('returning observer', async () => {
      const before = await readOwnerPrivacy(owner)
      const p = await previewOwnerPrivacy(owner, {
        expectedRevision: before.revision,
        change: { kind: 'set-paused', enabled: true },
      })
      mutation = track(tags.run('writer', () => commitOwnerPrivacy(owner, commitInput(p))))
      await beforeRename.promise
      const pending = await commitOwnerPrivacy(owner, commitInput(p), { timeoutMs: 0 })
      check(
        pending.state === 'pending' && !pending.durable,
        'observer timeout remains pending while native publication is entered',
      )
      await unavailableInspection(p)
    })
    out.pendingAfterObserver = owner.status().pending
    check(
      out.pendingAfterObserver.includes('owner-privacy-commit'),
      'actual nested mutation outlives returned observer activity',
    )
    out.closeDuringPublication = await rejection(() => owner.close({ timeoutMs: 20 }))
    check(
      out.closeDuringPublication !== 'allowed' && owner.status().phase === 'draining',
      'close deadline cannot release entered native publication',
    )
    out.contenderDuringPublication = await rejection(async () => {
      const other = await openWalletRuntime(wallet)
      await other.close()
    })
    check(
      out.contenderDuringPublication === 'WALLET_RUNTIME_BUSY',
      'pending publication retains real owner against contender',
    )
    allowRename.resolve()
    allowRenameReturn.resolve()
    out.receipt = await mutation
    check(
      out.receipt.state === 'complete' && renames === 1,
      'already-entered mutation completes once while runtime drains',
    )
  } else
    await owner.run(mode, async () => {
      const ticket = await admitOwnerPrivacy(owner, binding)
      const start = await readOwnerPrivacy(owner)
      const p = await previewOwnerPrivacy(owner, {
        expectedRevision: start.revision,
        change: { kind: 'set-paused', enabled: !mode.startsWith('noop') },
      })
      const beforeBytes = await fs.readFile(path, 'utf8')
      const beforeIdentity = await fs.lstat(path)
      let reader, effect
      const prior =
        mode.startsWith('prior-') ||
        mode.startsWith('read-') ||
        mode === 'historical-during-gate' ||
        mode === 'owner-loss'
      if (prior) {
        holdReader = true
        reader = track(tags.run('reader', () => readOwnerPrivacy(owner)))
        await readerEntered.promise
        if (mode.startsWith('read-failure')) readFault = true
        if (mode === 'read-failure-close-pending') holdClose = true
        if (mode === 'read-close-failure') closeFault = true
      }
      if (mode === 'effect-drain') {
        effect = track(
          withOwnerPrivacyEffect(owner, ticket, binding, async (permit) => {
            await assertOwnerPrivacyEffect(owner, permit)
            effectEntered.resolve()
            await effectRelease.promise
            const callbackSnapshot = await readOwnerPrivacy(owner)
            check(
              callbackSnapshot.paused === false && callbackSnapshot.barrier === 'pending',
              'effect callback inspection never waits on its own draining effect',
            )
            check(
              (await rejection(() => assertOwnerPrivacyEffect(owner, permit))) === 'allowed',
              'entered short permit survives healthy pending cutoff',
            )
          }),
        )
        await effectEntered.promise
      }
      if (mode === 'noop-read-failure') readFault = true
      if (mode === 'rename-after-failure') renameFault = true
      const mutation = track(tags.run('writer', () => commitOwnerPrivacy(owner, commitInput(p))))
      if (!mode.startsWith('noop'))
        check(ticketCode(ticket) === 'ticket_invalid', 'changed commit cuts tickets synchronously')
      await writerReady.promise
      // Actual second ownership check returned; microtasks acquire the reader gate before this turn.
      await turn()
      if (prior) {
        out.readerDrainWriterChecks = writerChecks
        check(
          writerChecks === 2,
          'writer drains earlier readers before starting its own config metadata IO',
        )
        check(
          renameCalls === (historical ? 1 : 0),
          'writer does not reach rename while previous reader is reserved',
        )
        await unavailableInspection(p)
        if (historical) {
          out.gatedHistorical = await prompt(() =>
            readOwnerPrivacyOperation(owner, historical.p.operationId),
          )
          out.gatedHistoricalReplay = await prompt(() =>
            rejection(() => commitOwnerPrivacy(owner, commitInput(historical.p))),
          )
          check(
            out.gatedHistorical.receipt.state === 'unconfirmed',
            'history is not invented from unavailable metadata',
          )
          check(
            out.gatedHistoricalReplay === 'privacy_pending',
            'historical replay does not queue behind writer',
          )
        }
        let ownerBytes
        if (mode === 'owner-loss') {
          const ownerPath = join(wallet, '.wallet-runtime.lock')
          ownerBytes = await fs.readFile(ownerPath, 'utf8')
          await fs.writeFile(
            ownerPath,
            JSON.stringify({ ...JSON.parse(ownerBytes), token: '0'.repeat(32) }),
          )
          injected++
        }
        readerRelease.resolve()
        if (mode === 'read-failure-close-pending') {
          await closeEntered.promise
          out.closePending = { fd: trackedReader.fd, ticket: ticketCode(ticket), renameCalls }
          check(
            out.closePending.fd >= 0 && out.closePending.ticket === 'ticket_invalid',
            'failure revokes before pending native close',
          )
          out.closePendingAdmission = await rejection(() => admitOwnerPrivacy(owner, binding))
          check(
            out.closePendingAdmission !== 'allowed',
            'pending failed close cannot authorize new work',
          )
          await unavailableInspection(p)
          closeRelease.resolve()
        }
        out.reader = await reader
        if (ownerBytes !== undefined)
          await fs.writeFile(join(wallet, '.wallet-runtime.lock'), ownerBytes)
      } else if (mode === 'effect-drain') {
        const duringEffect = await prompt(() => readOwnerPrivacy(owner))
        out.duringEffect = duringEffect
        check(
          duringEffect.barrier === 'pending' && duringEffect.paused === false,
          'inspection remains prompt and truthful while entered effect drains',
        )
        check(renameCalls === 0, 'publication waits for actual short effect')
        effectRelease.resolve()
        await effect
      }
      const faultBeforePublish =
        mode.startsWith('read-') || mode === 'noop-read-failure' || mode === 'owner-loss'
      if (!faultBeforePublish && !mode.startsWith('noop') && !historical) {
        await beforeRename.promise
        if (mode === 'during-rename') await unavailableInspection(p)
        allowRename.resolve()
        await renamed.promise
        if (mode === 'after-rename') await unavailableInspection(p)
        allowRenameReturn.resolve()
      }
      if (faultBeforePublish) {
        allowRename.resolve()
        allowRenameReturn.resolve()
      }
      out.receipt = await mutation
      out.after = await readOwnerPrivacy(owner)
      out.operation = await readOwnerPrivacyOperation(owner, p.operationId)
      out.oldTicket = ticketCode(ticket)
      if (faultBeforePublish || mode === 'rename-after-failure') {
        check(
          out.receipt.state === 'unconfirmed' && !out.receipt.durable,
          'genuine fault never reports a durable success',
        )
        check(
          out.after.barrier === 'blocked' && out.oldTicket === 'ticket_invalid',
          'genuine failure remains one-way after readable inspection',
        )
        check(
          (await rejection(() => admitOwnerPrivacy(owner, binding))) !== 'allowed',
          'genuine fault blocks fresh admission',
        )
        if (faultBeforePublish)
          check(
            (await fs.readFile(path, 'utf8')) === beforeBytes && renameCalls === 0,
            'read/close failure publishes nothing',
          )
      } else {
        check(
          out.receipt.state === 'complete' && out.receipt.durable,
          'healthy mutation completes durably',
        )
        check(
          out.operation.receipt.operationId === p.operationId &&
            out.operation.receipt.toRevision === out.receipt.toRevision,
          'reconciliation returns exact original receipt',
        )
        const calls = renameCalls
        const replay = await commitOwnerPrivacy(owner, commitInput(p))
        check(
          JSON.stringify(replay) === JSON.stringify(out.receipt) && renameCalls === calls,
          'same-ID replay performs no write',
        )
        if (mode === 'noop') {
          check(
            out.oldTicket === 'allowed' &&
              out.receipt.changed === false &&
              out.receipt.toRevision === start.revision,
            'no-op preserves old tickets and generation',
          )
          check(
            (await fs.readFile(path, 'utf8')) === beforeBytes &&
              (await fs.lstat(path)).ino === beforeIdentity.ino &&
              renameCalls === 0,
            'no-op preserves exact bytes and inode',
          )
          let ran = false
          await withOwnerPrivacyEffect(owner, ticket, binding, async (permit) => {
            await assertOwnerPrivacyEffect(owner, permit)
            ran = true
          })
          check(ran, 'no-op old ticket still authorizes a short effect')
        } else {
          check(
            out.after.paused === true && out.after.barrier === 'open',
            'healthy completed snapshot has new policy and open barrier',
          )
          check(renames === (historical ? 2 : 1), 'exactly one rename per changed operation')
          check(
            out.openConfigHandlesAtRename === 0,
            'all actual config reader handles closed before rename',
          )
          if (out.readerMetaAtClose)
            check(
              out.readerMetaAtClose.nlink === 1,
              'previous reader inode remains linked until actual close',
            )
        }
        if (historical) {
          const proof = await readOwnerPrivacyOperation(owner, historical.p.operationId)
          const replay = await commitOwnerPrivacy(owner, commitInput(historical.p))
          check(
            proof.receipt.toRevision === historical.r.toRevision && proof.historical,
            'history remains exact and distinct from current policy',
          )
          check(
            replay.toRevision === historical.r.toRevision &&
              replay.effective.capture === 'unavailable' &&
              renameCalls === calls,
            'historical replay does not reapply old policy',
          )
        }
      }
    })
} catch (e) {
  out.fixtureError = { code: code(e), message: e.message, stack: e.stack }
} finally {
  readerRelease.resolve()
  effectRelease.resolve()
  closeRelease.resolve()
  allowRename.resolve()
  allowRenameReturn.resolve()
  await Promise.allSettled(tasks)
  out.close = owner ? await rejection(() => owner.close({ timeoutMs: 1500 })) : 'not-opened'
  out.ownerPhase = owner?.status().phase
  out.openHandles = handles.filter((h) => h.fd !== -1).length
  out.handleCount = handles.length
  out.configOpens = configOpens
  out.renames = renames
  out.renameCalls = renameCalls
  out.injected = injected
  out.nativeFailures = nativeFailures
  if (mode === 'read-close-failure' || mode === 'owner-loss') {
    out.contender = await rejection(async () => {
      const other = await openWalletRuntime(wallet)
      await other.close()
    })
    check(
      out.close === 'WALLET_RESOURCE_CLOSE_UNPROVEN' &&
        out.openHandles === 1 &&
        out.contender === 'WALLET_RUNTIME_BUSY',
      'failed close retains actual handle and owner until process exit',
    )
  } else {
    check(
      out.close === 'allowed' && out.ownerPhase === 'closed' && out.openHandles === 0,
      'all actual handles and runtime closed',
    )
    if (owner) out.ownerInspection = (await inspectWalletRuntime(wallet)).status
    check(out.ownerInspection === 'unlocked', 'closed owner releases its acquisition')
  }
  out.handleCount = handles.length
  out.openHandles = handles.filter((h) => h.fd !== -1).length
  out.nativeFailures = nativeFailures
  out.expectedContention = expectedContention
  check(nativeFailures === 0, 'no unexpected native faults')
  out.checks = checks
  out.ok = !out.fixtureError && checks.every((c) => c.pass)
}
process.send?.(out)
// Parent must observe actual child exit before deleting its owned fixture, including uncertainty.
process.once('message', (value) => {
  if (value === 'exit') process.exit(0)
})
