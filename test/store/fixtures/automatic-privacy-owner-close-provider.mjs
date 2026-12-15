// Only model/provider setup is substituted; runtime, ownership and I/O stay native.
export const LlamaLogLevel = { error: 'error' }
export async function getLlama(...args) {
  return globalThis.__ownerCloseProvider.getLlama(...args)
}
export async function resolveModelFile(...args) {
  return globalThis.__ownerCloseProvider.resolveModelFile(...args)
}
export class LlamaChatSession {
  constructor(...args) {
    globalThis.__ownerCloseProvider.session(...args)
  }
  prompt(...args) {
    return globalThis.__ownerCloseProvider.prompt(...args)
  }
}
