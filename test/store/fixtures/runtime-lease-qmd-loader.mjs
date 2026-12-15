// Test-only public-factory rejection. No QMD/native/model/provider is opened.
export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@tobilu/qmd')
    return {
      url: new URL('./runtime-lease-qmd-stub.mjs', import.meta.url).href,
      shortCircuit: true,
    }
  return nextResolve(specifier, context)
}
