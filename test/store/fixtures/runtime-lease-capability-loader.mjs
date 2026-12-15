// Isolated Node subprocess fixture: intercept module resolution, not Vitest's
// cached builtin namespace. Never substitutes the product driver or owner code.
/** @type {string} */
let mode
/** @param {{mode: string}} data */
export function initialize(data) {
  mode = data.mode
}
/** @param {string} source */
function moduleSource(source) {
  return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
}
/**
 * @param {string} specifier
 * @param {{parentURL?: string}} context
 * @param {(specifier: string, context: {parentURL?: string}) => Promise<{url: string}>} nextResolve
 */
export async function resolve(specifier, context, nextResolve) {
  if (
    mode === 'absent-builtin' &&
    specifier === 'node:module' &&
    /\/runtime-lease-sqlite\.[jt]s$/.test(context.parentURL ?? '')
  )
    return moduleSource(`export const isBuiltin = (specifier) => {
      globalThis[Symbol.for('dhakira-test:lease-isBuiltin')] = specifier
      return false
    }`)
  if (specifier !== 'node:sqlite') return nextResolve(specifier, context)
  if (mode === 'absent-builtin' || mode === 'import-unavailable') {
    throw Object.assign(new Error('Synthetic unavailable SQLite builtin'), {
      code: 'ERR_UNKNOWN_BUILTIN_MODULE',
    })
  }
  if (mode === 'missing-export') return moduleSource('export {}')
  if (mode === 'missing-isTransaction')
    return moduleSource(`
      export class DatabaseSync {
        isOpen = true
        constructor(path) {
          if (path !== ':memory:') throw new Error('Memory-only capability probe required')
        }
        exec() {}
        prepare() {
          return { get: () => ({ ready: 1 }), all: () => [{ ready: 1 }] }
        }
        close() { this.isOpen = false }
      }
    `)
  throw new Error('Unknown capability fixture mode')
}
