// Keep the actual installed LLMSession implementation, formats and per-store class.
export * from '../../../node_modules/@tobilu/qmd/dist/llm.js'
export function getDefaultLlamaCpp() {
  const control = globalThis[Symbol.for('dhakira.opaque.offline')]
  if (!control) throw Error('Unconfigured global model boundary; real models forbidden')
  control.globalGets++
  return {
    async tokenize(text) {
      control.globalTokens++
      return control.tokenize(text)
    },
    async embed(text) {
      control.globalEmbeds++
      return control.embed(text)
    },
  }
}
