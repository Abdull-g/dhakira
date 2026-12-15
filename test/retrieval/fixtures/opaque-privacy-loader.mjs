// Test-only module substitution at the installed vendor import boundary.
// No node_modules edits or mutation of the real global LlamaCpp singleton.
export async function resolve(specifier, context, nextResolve) {
  if (
    specifier === './llm.js' &&
    context.parentURL?.endsWith('/node_modules/@tobilu/qmd/dist/store.js')
  )
    return { url: new URL('./opaque-privacy-llm.mjs', import.meta.url).href, shortCircuit: true }
  return nextResolve(specifier, context)
}
