// Test-only fault wrapper for the private driver, not a product injection knob.
export async function resolve(specifier, context, nextResolve) {
  if (
    specifier === './runtime-lease-sqlite.js' &&
    context.parentURL?.includes('/src/store/runtime-lease.ts')
  )
    return {
      url: new URL('./runtime-lease-driver-fault.mjs', import.meta.url).href,
      shortCircuit: true,
    }
  return nextResolve(specifier, context)
}
