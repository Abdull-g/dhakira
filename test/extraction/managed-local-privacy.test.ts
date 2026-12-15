import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { withProcessingActivity } from '../../src/store/automatic-privacy.js'
import {
  commitOwnerPrivacy,
  previewOwnerPrivacy,
  readOwnerPrivacy,
} from '../../src/store/owner-privacy.js'
import {
  inspectWalletRuntime,
  openWalletRuntime,
  type WalletRuntime,
} from '../../src/store/wallet-runtime.js'

const mocks = vi.hoisted(() => ({
  getLlama: vi.fn(),
  resolveModelFile: vi.fn(),
  prompt: vi.fn(),
  session: vi.fn(),
}))
vi.mock('node-llama-cpp', () => ({
  getLlama: mocks.getLlama,
  resolveModelFile: mocks.resolveModelFile,
  LlamaLogLevel: { error: 'error' },
  LlamaChatSession: class {
    constructor() {
      mocks.session()
    }
    prompt(...args: unknown[]) {
      return mocks.prompt(...args)
    }
  },
}))

import { LocalLLMExtractor } from '../../src/extraction/local-extractor.js'

let wallet: string, owner: WalletRuntime, extractor: LocalLLMExtractor
const releases: Array<() => void> = [],
  jobs: Promise<unknown>[] = []
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  releases.push(resolve)
  return { promise, resolve }
}
async function pause() {
  return owner.run('pause', async () => {
    const s = await readOwnerPrivacy(owner)
    const p = await previewOwnerPrivacy(owner, {
      expectedRevision: s.revision!,
      change: { kind: 'set-paused', enabled: true },
    })
    return commitOwnerPrivacy(owner, {
      operationId: p.operationId,
      previewDigest: p.previewDigest,
      expectedRevision: p.expectedRevision,
      confirmation: 'apply',
    })
  })
}
beforeEach(async () => {
  vi.clearAllMocks()
  wallet = await mkdtemp(join(tmpdir(), 'processing-local-'))
  owner = await openWalletRuntime(wallet)
  extractor = new LocalLLMExtractor({ inactivityTimeoutMs: 0 })
})
afterEach(async () => {
  for (const r of releases.splice(0)) r()
  await Promise.allSettled(jobs.splice(0))
  await extractor.dispose()
  await owner.close()
  expect((await inspectWalletRuntime(wallet)).status).toBe('unlocked')
  await rm(wallet, { recursive: true, force: true })
})
it('cutoff during native setup prevents resolver/download/model starts but disposes acquired llama', async () => {
  const entered = gate(),
    release = gate(),
    dispose = vi.fn(async () => {}),
    loadModel = vi.fn()
  mocks.getLlama.mockImplementation(async () => {
    entered.resolve()
    await release.promise
    return { dispose, loadModel, gpu: true }
  })
  const job = withProcessingActivity(wallet, () => extractor.generate('synthetic'), owner)
  jobs.push(job)
  void job.catch(() => {})
  await entered.promise
  expect(await pause()).toMatchObject({ state: 'complete' })
  release.resolve()
  await expect(job).rejects.toThrow()
  expect(mocks.resolveModelFile).not.toHaveBeenCalled()
  expect(loadModel).not.toHaveBeenCalled()
  await extractor.dispose()
  expect(dispose).toHaveBeenCalledTimes(1)
})
it('cutoff during context setup disposes actual returned context without starting a session/prompt', async () => {
  const entered = gate(),
    release = gate(),
    disposeContext = vi.fn(async () => {}),
    disposeModel = vi.fn(async () => {}),
    disposeLlama = vi.fn(async () => {})
  const model = {
    dispose: disposeModel,
    createContext: vi.fn(async () => {
      entered.resolve()
      await release.promise
      return { dispose: disposeContext, getSequence: vi.fn(), contextSize: 64 }
    }),
  }
  mocks.getLlama.mockResolvedValue({
    gpu: true,
    dispose: disposeLlama,
    loadModel: vi.fn(async () => model),
  })
  mocks.resolveModelFile.mockResolvedValue('synthetic-no-native-file')
  const job = withProcessingActivity(wallet, () => extractor.generate('synthetic'), owner)
  jobs.push(job)
  void job.catch(() => {})
  await entered.promise
  expect(await pause()).toMatchObject({ state: 'complete' })
  release.resolve()
  await expect(job).rejects.toThrow()
  expect(disposeContext).toHaveBeenCalledTimes(1)
  expect(mocks.session).not.toHaveBeenCalled()
  expect(mocks.prompt).not.toHaveBeenCalled()
  await extractor.dispose()
  expect(disposeModel).toHaveBeenCalledTimes(1)
  expect(disposeLlama).toHaveBeenCalledTimes(1)
})
