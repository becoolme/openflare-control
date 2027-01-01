import ts from 'typescript'

/**
 * Finds the functions that read the API, through any number of wrappers, so the
 * loading guard also sees a component that reads through a helper in a `.ts` file.
 */

/** They pass the caller's options on, so the call itself says whether it writes. */
export const REQUESTS = new Set([
  'consoleApi',
  'consoleApiOnce',
  'fetch',
  '$fetch',
  'stepUpFetch',
  'accountCall',
])

interface SourceFacts {
  /** Names declared at the top level, with the functions each one calls. */
  declared: Map<string, Set<string>>
  exported: Set<string>
  /** Functions called anywhere in the file. */
  calls: Set<string>
}

/** `accountCall(path, body)` posts; the others write when they name a method. */
function isWrite(name: string, call: ts.CallExpression): boolean {
  if (name === 'accountCall') {
    const body = call.arguments[1]
    return body !== undefined && body.getText() !== 'undefined'
  }
  let found = false
  const visit = (node: ts.Node) => {
    if (
      (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
      node.name.getText() === 'method'
    )
      found = true
    if (!found) ts.forEachChild(node, visit)
  }
  call.arguments.forEach(visit)
  return found
}

const SELECTION = new Set(['activeCell', 'activeTeam'])

/** `const { activeCell } = useCellSelection()`: an id to build a path with, nothing to show. */
function takesOnlySelection(call: ts.CallExpression): boolean {
  const parent = call.parent
  return (
    ts.isVariableDeclaration(parent) &&
    ts.isObjectBindingPattern(parent.name) &&
    parent.name.elements.length > 0 &&
    parent.name.elements.every((item) => SELECTION.has((item.propertyName ?? item.name).getText()))
  )
}

/** Functions called below `root`. Writes are left out. */
function callsIn(root: ts.Node): Set<string> {
  const calls = new Set<string>()
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text
      if (takesOnlySelection(node)) return
      if (!REQUESTS.has(name) || !isWrite(name, node)) calls.add(name)
    }
    ts.forEachChild(node, visit)
  }
  visit(root)
  return calls
}

export function factsOf(source: string): SourceFacts {
  const file = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true)
  const declared = new Map<string, Set<string>>()
  const exported = new Set<string>()
  for (const statement of file.statements) {
    const names: string[] = []
    if (ts.isFunctionDeclaration(statement) && statement.name) {
      names.push(statement.name.text)
      declared.set(statement.name.text, callsIn(statement))
    } else if (ts.isVariableStatement(statement)) {
      for (const item of statement.declarationList.declarations) {
        if (!ts.isIdentifier(item.name)) continue
        names.push(item.name.text)
        declared.set(item.name.text, callsIn(item))
      }
    }
    const isExport =
      ts.canHaveModifiers(statement) &&
      ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    if (isExport) for (const name of names) exported.add(name)
  }
  return { declared, exported, calls: callsIn(file) }
}

/** Exported functions of these sources that read the API, directly or through another one. */
export function findReaders(sources: string[]): Set<string> {
  const files = sources.map(factsOf)
  const readers = new Set<string>()
  // Names that are not exported count only inside their own file.
  const local = files.map(() => new Set<string>())
  for (let changed = true; changed;) {
    changed = false
    files.forEach((file, i) => {
      for (const [name, calls] of file.declared) {
        if (REQUESTS.has(name) || local[i]!.has(name)) continue
        const reads = [...calls].some((call) =>
          file.declared.has(call)
            ? local[i]!.has(call) || REQUESTS.has(call)
            : REQUESTS.has(call) || readers.has(call)
        )
        if (!reads) continue
        local[i]!.add(name)
        if (file.exported.has(name)) readers.add(name)
        changed = true
      }
    })
  }
  return readers
}

/** The requests and readers that a component's script calls. */
export function readsIn(script: string, readers: ReadonlySet<string>): string[] {
  const { declared, calls } = factsOf(script)
  return [...calls].filter(
    (call) => !declared.has(call) && (REQUESTS.has(call) || readers.has(call))
  )
}
