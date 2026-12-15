import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { expect, it } from 'vitest'

it('fixed dispatcher value-import graph has no store/model/controller/network construction dependency', async () => {
  const entry = fileURLToPath(new URL('../../src/store/wallet-runtime.ts', import.meta.url))
  const files = new Set<string>()
  const external = new Set<string>()
  async function visit(path: string): Promise<void> {
    if (files.has(path)) return
    files.add(path)
    expect(path).not.toMatch(/\/(?:control|dashboard|proxy)\//)
    expect(path).not.toMatch(/\/(?:local-extractor|runner|harness|store|search|embedder)\.ts$/)
    const source = ts.createSourceFile(
      path,
      await readFile(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    )
    const imports: string[] = []
    function scan(node: ts.Node): void {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const clause = node.importClause
        const bindings = clause?.namedBindings
        const onlyTypes =
          clause?.isTypeOnly ||
          (!clause?.name &&
            bindings &&
            ts.isNamedImports(bindings) &&
            bindings.elements.length > 0 &&
            bindings.elements.every((item) => item.isTypeOnly))
        if (!onlyTypes) imports.push(node.moduleSpecifier.text)
      }
      if (
        ts.isExportDeclaration(node) &&
        !node.isTypeOnly &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      )
        imports.push(node.moduleSpecifier.text)
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        expect(node.arguments).toHaveLength(1)
        expect(ts.isStringLiteral(node.arguments[0])).toBe(true)
        if (ts.isStringLiteral(node.arguments[0])) imports.push(node.arguments[0].text)
      }
      ts.forEachChild(node, scan)
    }
    scan(source)
    for (const name of imports) {
      if (name.startsWith('.')) await visit(resolve(dirname(path), name.replace(/\.js$/, '.ts')))
      else external.add(name)
    }
  }
  await visit(entry)
  expect(files.size).toBeGreaterThan(20)
  expect([...external].filter((name) => !name.startsWith('node:'))).toEqual(['yaml'])
  for (const forbidden of [
    'node:net',
    'node:http',
    'node:https',
    'node:tls',
    'node:child_process',
    'node:worker_threads',
  ])
    expect(external.has(forbidden)).toBe(false)
  expect(external.has('node:sqlite')).toBe(true) // the intentional built-in control lease only
})
