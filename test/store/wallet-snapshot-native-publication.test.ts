// Structural publication ordering only; never imports or evaluates wallet-runtime.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const source = () =>
  readFileSync(new URL('../../src/store/wallet-runtime.ts', import.meta.url), 'utf8')
const parse = (raw: string) =>
  ts.createSourceFile('wallet-runtime.ts', raw, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
function call(node: ts.Node, name: string): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name
  )
}
function awaited(statement: ts.Statement): ts.CallExpression | undefined {
  return ts.isExpressionStatement(statement) &&
    ts.isAwaitExpression(statement.expression) &&
    ts.isCallExpression(statement.expression.expression)
    ? statement.expression.expression
    : undefined
}
function text(node: ts.Node, file: ts.SourceFile): string {
  return node.getText(file).replace(/\s/g, '')
}
function publisher(file: ts.SourceFile): ts.FunctionDeclaration {
  const found = file.statements.filter(
    (s): s is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(s) && s.name?.text === 'publishCanonicalSnapshot',
  )
  assert.equal(found.length, 1, 'one actual native publisher')
  assert(found[0].body)
  return found[0]
}
function assertFinalSourceGate(raw: string): void {
  const file = parse(raw),
    fn = publisher(file),
    statements = [...fn.body!.statements]
  // Current is the actual complete second-cut result, not a caller supplied subset.
  const cuts = statements.flatMap((s, index) =>
    ts.isVariableStatement(s)
      ? s.declarationList.declarations
          .filter(
            (d) =>
              ts.isIdentifier(d.name) &&
              d.name.text === 'current' &&
              d.initializer &&
              ts.isAwaitExpression(d.initializer) &&
              call(d.initializer.expression, 'snapshotCanonicalSource') &&
              text(d.initializer.expression.arguments[0], file) === 'a',
          )
          .map(() => index)
      : [],
  )
  assert.equal(cuts.length, 1, 'actual second source cut')
  const renameIndices = statements.flatMap((s, index) => {
    const c = awaited(s)
    if (
      !c ||
      !call(c, 'portabilityIO') ||
      c.arguments.length !== 2 ||
      text(c.arguments[0], file) !== 'a'
    )
      return []
    const callback = c.arguments[1]
    if (!ts.isArrowFunction(callback) || !ts.isBlock(callback.body)) return []
    const returns = callback.body.statements.filter(ts.isReturnStatement)
    return returns.some(
      (r) =>
        r.expression &&
        call(r.expression, 'rename') &&
        r.expression.arguments.map((a) => text(a, file)).join(',') === 'stage,final',
    )
      ? [index]
      : []
  })
  assert.equal(renameIndices.length, 1, 'actual tracked native rename')
  const rename = renameIndices[0]
  const gates = statements.flatMap((s, index) => {
    const c = awaited(s)
    return c &&
      call(c, 'portabilityRecheck') &&
      c.arguments.length >= 2 &&
      text(c.arguments[0], file) === 'a' &&
      text(c.arguments[1], file) === 'current.nodes' &&
      (c.arguments.length === 2 ||
        (c.arguments.length === 3 && c.arguments[2].kind === ts.SyntaxKind.TrueKeyword))
      ? [index]
      : []
  })
  assert.equal(gates.length, 1, 'complete second-cut metadata gate missing')
  const gate = gates[0]
  assert(cuts[0] < gate && gate < rename, 'gate after second cut and before rename')
  const output = statements.findIndex((s) => {
    const c = awaited(s)
    return (
      !!c &&
      call(c, 'portabilityRecheck') &&
      c.arguments.map((a) => text(a, file)).join(',') === 'a,verified.nodes'
    )
  })
  const finalName = statements.findIndex(
    (s) =>
      ts.isIfStatement(s) &&
      ts.isAwaitExpression(s.expression) &&
      call(s.expression.expression, 'portabilityStat') &&
      s.expression.expression.arguments.map((a) => text(a, file)).join(',') === 'a,final,true',
  )
  assert(
    cuts[0] < output && output < gate && output < finalName && finalName < gate,
    'gate after output and final-name checks',
  )
  const assignments = (field: string) =>
    statements.flatMap((s, index) =>
      ts.isExpressionStatement(s) &&
      ts.isBinaryExpression(s.expression) &&
      s.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      text(s.expression.left, file) === 'a.' + field
        ? [{ index, value: s.expression.right.kind }]
        : [],
    )
  const flags = assignments('canonicalRechecked')
  assert.equal(flags.length, 1, 'one successful-source observation')
  assert(
    gate < flags[0].index &&
      flags[0].index < rename &&
      flags[0].value === ts.SyntaxKind.TrueKeyword,
    'success bookkeeping after final gate',
  )
  const rechecking = assignments('rechecking')
    .filter((x) => x.index < gate)
    .at(-1)
  assert(rechecking?.value === ts.SyntaxKind.TrueKeyword, 'sticky rechecking before final gate')
  assert(
    !assignments('rechecking').some(
      (x) => x.index > gate && x.index < rename && x.value !== ts.SyntaxKind.TrueKeyword,
    ),
    'no reset before rename',
  )
  for (const s of statements.slice(gate + 1, rename)) {
    const inspect = (n: ts.Node): void => {
      assert(!ts.isAwaitExpression(n), 'unrelated await after final source gate')
      ts.forEachChild(n, inspect)
    }
    inspect(s)
  }
}
const gateLine = 'await portabilityRecheck(a, current.nodes)'
function candidate(raw: string): string {
  if (raw.includes(gateLine)) return raw
  const file = parse(raw),
    fn = publisher(file),
    start = fn.getStart(file),
    end = fn.end
  let body = raw.slice(start, end).replace('  a.canonicalRechecked = true\n', '')
  assert(body.includes("  requireClean(a.s)\n  a.stage = 'publication'"))
  body = body.replace(
    "  requireClean(a.s)\n  a.stage = 'publication'",
    '  a.rechecking = true\n  ' +
      gateLine +
      "\n  a.canonicalRechecked = true\n  requireClean(a.s)\n  a.stage = 'publication'",
  )
  return raw.slice(0, start) + body + raw.slice(end)
}
describe('native final source publication gate (AST, not native race proof)', () => {
  it('places complete second-cut metadata verification last before tracked rename', () => {
    assertFinalSourceGate(source())
  })
  it('rejects missing, early, partial and nonsticky gates rather than matching tokens', () => {
    const valid = candidate(source())
    expect(() => assertFinalSourceGate(valid)).not.toThrow()
    const parsed = parse(valid),
      native = publisher(parsed),
      first = native.getStart(parsed),
      last = native.end
    const body = valid.slice(first, last)
    const mutations = [
      body.replace(gateLine, '// ' + gateLine),
      body.replace(gateLine, 'await portabilityRecheck(a, current.nodes.filter(() => true))'),
      body.replace(gateLine, 'await portabilityRecheck(a, source.nodes)'),
      body.replace(gateLine, 'await portabilityRecheck(a, current.nodes, false)'),
      body.replace(
        gateLine,
        'await portabilityRecheck(a, current.nodes)\n  await portabilityStat(a, final, true)',
      ),
      body
        .replace('  ' + gateLine + '\n', '')
        .replace(
          '  await portabilityRecheck(a, verified.nodes)',
          '  ' + gateLine + '\n  await portabilityRecheck(a, verified.nodes)',
        ),
      body
        .replace('  a.canonicalRechecked = true\n', '')
        .replace(gateLine, 'a.canonicalRechecked = true\n  ' + gateLine),
      body.replace('  a.rechecking = true\n  ' + gateLine, '  a.rechecking = false\n  ' + gateLine),
    ]
    for (const mutation of mutations) {
      const mutated = valid.slice(0, first) + mutation + valid.slice(last)
      expect(mutated).not.toBe(valid)
      expect(() => assertFinalSourceGate(mutated)).toThrow()
    }
  })
})
