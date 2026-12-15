// Real child import rejection simulates an uninstalled/flag-gated built-in.
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'node:sqlite') {
    const error = new Error('synthetic unavailable built-in')
    error.code = 'ERR_UNKNOWN_BUILTIN_MODULE'
    throw error
  }
  return nextResolve(specifier, context)
}
