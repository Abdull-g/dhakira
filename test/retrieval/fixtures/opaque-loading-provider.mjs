// Deterministic no-inference setup; the child alone supplies the installed loader.
export const LlamaLogLevel = { error: 'error' }
export const getLlama = (...args) => globalThis.__opaqueLoading.getLlama(...args)
export const resolveModelFile = (...args) => globalThis.__opaqueLoading.resolveModelFile(...args)
export class LlamaChatSession {
  constructor() {
    throw Error('FORBIDDEN_SESSION')
  }
}
