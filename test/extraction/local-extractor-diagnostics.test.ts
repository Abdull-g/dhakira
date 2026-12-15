import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const native = vi.hoisted(() => ({
  modelDispose: vi.fn(),
  contextDispose: vi.fn(),
  llamaDispose: vi.fn(),
  prompt: vi.fn(),
  loadModel: vi.fn(),
  getLlama: vi.fn(),
  resolveModelFile: vi.fn(),
}))

vi.mock('node-llama-cpp', () => ({
  getLlama: native.getLlama,
  resolveModelFile: native.resolveModelFile,
  LlamaLogLevel: { error: 'error' },
  LlamaChatSession: class {
    prompt = native.prompt
  },
}))

import { LocalLLMExtractor } from '../../src/extraction/local-extractor.ts'

const marker = 'SYNTHETIC_PRIVATE_UNLOAD'
let stderr = ''
let extractor: LocalLLMExtractor

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  stderr = ''
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    return true
  })
  native.modelDispose.mockReset().mockResolvedValue(undefined)
  native.contextDispose.mockResolvedValue(undefined)
  native.llamaDispose.mockResolvedValue(undefined)
  native.prompt.mockResolvedValue(`${marker}_MODEL_OUTPUT`)
  native.resolveModelFile.mockResolvedValue(`/${marker}_MODEL_PATH`)
  native.loadModel.mockResolvedValue({
    createContext: vi.fn().mockResolvedValue({
      getSequence: vi.fn(),
      dispose: native.contextDispose,
    }),
    dispose: native.modelDispose,
  })
  native.getLlama.mockResolvedValue({
    gpu: true,
    loadModel: native.loadModel,
    dispose: native.llamaDispose,
  })
  extractor = new LocalLLMExtractor({ inactivityTimeoutMs: 25 })
})

afterEach(async () => {
  native.modelDispose.mockResolvedValue(undefined)
  await extractor.dispose()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function extractThenIdle(): Promise<void> {
  const result = await extractor.extract([{ role: 'user', content: `${marker}_PROMPT` }])
  expect(result.ok && result.value.choices?.[0].message?.content).toBe(`${marker}_MODEL_OUTPUT`)
  expect(native.contextDispose).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(25)
  expect(native.modelDispose).toHaveBeenCalledTimes(1)
}

describe('local inactivity unload diagnostics (synthetic native stub)', () => {
  it.each(['error', 'string', 'object'])('does not log a %s rejection payload', async (kind) => {
    const payload =
      kind === 'error'
        ? Object.assign(new Error(`${marker}_MESSAGE`, { cause: `${marker}_CAUSE` }), {
            name: `${marker}_NAME`,
            stack: `${marker}_STACK`,
          })
        : kind === 'string'
          ? `${marker}_STRING`
          : { toString: () => `${marker}_OBJECT` }
    native.modelDispose.mockRejectedValueOnce(payload)
    await extractThenIdle()
    expect(stderr.includes(marker)).toBe(false)
    expect(stderr).toContain('"failureCode":"LOCAL_MODEL_UNLOAD_FAILED"')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not inspect or stringify a hostile rejection', async () => {
    const inspect = vi.fn(() => {
      throw new Error('Failure payload must not be inspected')
    })
    native.modelDispose.mockRejectedValueOnce(
      new Proxy(
        {},
        {
          get: inspect,
          getPrototypeOf: inspect,
          ownKeys: inspect,
        },
      ),
    )
    await extractThenIdle()
    expect(inspect).not.toHaveBeenCalled()
    expect(stderr).toContain('LOCAL_MODEL_UNLOAD_FAILED')
  })

  it('keeps successful unload and explicit disposal behavior unchanged', async () => {
    await extractThenIdle()
    expect(stderr).toBe('')
    await extractor.dispose()
    await extractor.dispose()
    expect(native.modelDispose).toHaveBeenCalledTimes(1)
    expect(native.llamaDispose).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('still rejects explicit disposal rather than swallowing its operation failure', async () => {
    const error = new Error(`${marker}_EXPLICIT_DISPOSAL`)
    await extractor.extract([{ role: 'user', content: `${marker}_PROMPT` }])
    native.modelDispose.mockRejectedValueOnce(error)
    await expect(extractor.dispose()).rejects.toBe(error)
    expect(stderr).toBe('')
    expect(native.modelDispose).toHaveBeenCalledTimes(1)
    expect(native.llamaDispose).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})
