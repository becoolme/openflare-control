/**
 * Static conformance check for browser-side Console API paths.
 *
 * The Console intentionally keeps a hand-written data-access layer. This
 * scanner therefore checks the construction sites instead of pretending the
 * generated schema types are an operation client. It uses the TypeScript
 * parser (also for the script blocks of Vue single-file components), performs
 * a small constant evaluation over strings, template literals, concatenation,
 * conditionals, local bindings and local path-helper calls, then compares the
 * resulting path patterns with docs/openapi.json segment by segment.
 *
 * Dynamic expressions are represented by PATH_PARAMETER. A dynamic scalar
 * must line up with one OpenAPI `{parameter}` segment; static segments must
 * match exactly. When an opaque component prop hides the prefix, the remaining
 * statically anchored path tail is matched against OpenAPI tails instead. Any
 * other path expression is checked as a segment-wise prefix of a published
 * path, so shared bases are validated without pretending they are operations.
 * Adjacent dynamic values without a separator are rejected as ambiguous
 * because one marker may expand to several runtime segments. Query strings are
 * outside the operation identity and are stripped.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

export const PATH_PARAMETER = '\u0000'
const UNDEFINED_VALUE = '\u0001'
const CONSOLE_API_ROOT = 'apps/console/app'
const UPDATER_PROXY_REASON =
  'browser-facing console server route proxied to the updater sidecar, not a plane management operation'
export const UPDATER_PROXY_EXEMPTIONS = [
  {
    method: 'GET',
    pattern: '/api/update/status',
    reason: UPDATER_PROXY_REASON,
    serverEvidence: "decoded === '/api/update/status'",
  },
  {
    method: 'POST',
    pattern: '/api/update/check',
    reason: UPDATER_PROXY_REASON,
    serverEvidence: "decoded === '/api/update/check'",
  },
  {
    method: 'POST',
    pattern: '/api/update/start',
    reason: UPDATER_PROXY_REASON,
    serverEvidence: "decoded === '/api/update/start'",
  },
  {
    method: 'GET',
    pattern: '/api/update/jobs/{}',
    reason: UPDATER_PROXY_REASON,
    serverEvidence: '^\\/api\\/update\\/jobs',
  },
  {
    method: 'POST',
    pattern: '/api/update/edge-mode',
    reason: UPDATER_PROXY_REASON,
    serverEvidence: "decoded === '/api/update/edge-mode'",
  },
  {
    method: 'POST',
    pattern: '/api/update/scale-zero',
    reason: UPDATER_PROXY_REASON,
    serverEvidence: "decoded === '/api/update/scale-zero'",
  },
  {
    method: 'POST',
    pattern: '/api/update/channel',
    reason: UPDATER_PROXY_REASON,
    serverEvidence: "decoded === '/api/update/channel'",
  },
  {
    method: 'GET',
    pattern: '/api/update/extensions',
    reason: UPDATER_PROXY_REASON,
    serverEvidence: "decoded === '/api/update/extensions'",
  },
  {
    method: 'POST',
    pattern: '/api/update/extensions/install',
    reason: UPDATER_PROXY_REASON,
    serverEvidence: "decoded === '/api/update/extensions/install'",
  },
  {
    method: 'POST',
    pattern: '/api/update/extensions/upgrade',
    reason: UPDATER_PROXY_REASON,
    serverEvidence: "decoded === '/api/update/extensions/upgrade'",
  },
  {
    method: 'POST',
    pattern: '/api/update/extensions/remove',
    reason: UPDATER_PROXY_REASON,
    serverEvidence: "decoded === '/api/update/extensions/remove'",
  },
]

export const NON_REQUEST_PATH_EXEMPTIONS = [
  {
    pattern: '/api/v1/me',
    reason:
      'the API coverage page displays this intentionally unpublished endpoint as missing; it is never requested',
  },
]

const MAX_ALTERNATIVES = 64
const MAX_DEPTH = 18
const SOURCE_EXTENSIONS = new Set(['.ts', '.vue'])
const SKIP_DIRS = new Set(['node_modules', 'dist', '.nuxt', '.output', 'coverage', 'generated'])
const FETCH_LIKE = new Set([
  '$fetch',
  'api',
  'consoleApi',
  'consoleApiOnce',
  'fetch',
  'fetcher',
  'useFetch',
  'useLazyFetch',
])
const ENCODING_CALLS = new Set(['encodeURIComponent', 'encodeURI', 'enc', 'escape'])
const REF_CALLS = new Set(['ref', 'shallowRef', 'useState'])
const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])

function displayPathPattern(pattern) {
  return pattern.replaceAll(PATH_PARAMETER, '{}')
}

function unique(values) {
  return [...new Set(values)].slice(0, MAX_ALTERNATIVES)
}

function unknown() {
  return [PATH_PARAMETER]
}

function isUnknown(values) {
  return values.length === 1 && values[0] === PATH_PARAMETER
}

function concatValues(left, right, suffix = '') {
  const out = []
  for (const a of left) {
    for (const b of right) {
      out.push(a + b + suffix)
      if (out.length >= MAX_ALTERNATIVES) return unique(out)
    }
  }
  return unique(out)
}

function unionValues(...groups) {
  return unique(groups.flat())
}

function unwrapExpression(node) {
  let current = node
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isTypeAssertionExpression(current))
  ) {
    current = current.expression
  }
  return current
}

function isFunctionNode(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node)
  )
}

function walkConsoleFiles(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walkConsoleFiles(full, out)
    } else if (
      entry.isFile() &&
      SOURCE_EXTENSIONS.has(path.extname(entry.name)) &&
      !entry.name.endsWith('.d.ts')
    ) {
      out.push(full)
    }
  }
  return out
}

/** Replace everything outside Vue `<script>` blocks by whitespace while
 * preserving byte positions, so AST locations map back to the .vue file. */
function typescriptShadow(file, text) {
  if (!file.endsWith('.vue')) return text
  // TypeScript positions are UTF-16 offsets. Indexing the string itself (rather
  // than spreading it into code points) keeps locations correct even when a
  // template or comment contains a non-BMP character.
  const chars = Array.from({ length: text.length }, (_, index) =>
    text[index] === '\n' || text[index] === '\r' ? text[index] : ' '
  )
  const open = /<script\b[^>]*>/gi
  for (;;) {
    const start = open.exec(text)
    if (!start) break
    const close = text.indexOf('</script>', start.index + start[0].length)
    if (close < 0) break
    const bodyStart = start.index + start[0].length
    for (let index = bodyStart; index < close; index++) chars[index] = text[index]
    open.lastIndex = close + '</script>'.length
  }
  return chars.join('')
}

function propertyNameText(name) {
  if (!name) return null
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text
  }
  return null
}

function simpleCalleeName(expression) {
  const callee = unwrapExpression(expression)
  if (ts.isIdentifier(callee)) return callee.text
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text
  return null
}

function isNetworkCallee(node) {
  const name = simpleCalleeName(node.expression)
  if (ts.isNewExpression(node) && name === 'EventSource') return true
  return Boolean(
    name &&
    (FETCH_LIKE.has(name) ||
      name === 'stepUpFetch' ||
      name === 'stepUpDownload' ||
      name === 'verifyDnsInBackground' ||
      name === 'accountCall')
  )
}

function createModuleCache(root, appDir) {
  const modules = new Map()

  function resolveModule(fromFile, specifier) {
    let base = null
    if (specifier.startsWith('~/')) base = path.join(appDir, specifier.slice(2))
    else if (specifier.startsWith('./') || specifier.startsWith('../')) {
      base = path.resolve(path.dirname(fromFile), specifier)
    }
    if (!base) return null
    const candidates = [base]
    for (const extension of ['.ts', '.vue']) candidates.push(base + extension)
    for (const extension of ['.ts', '.vue']) candidates.push(path.join(base, `index${extension}`))
    for (const candidate of candidates) {
      if (existsSync(candidate) && SOURCE_EXTENSIONS.has(path.extname(candidate))) {
        return path.normalize(candidate)
      }
    }
    return null
  }

  function getModule(file) {
    const normalized = path.normalize(file)
    if (modules.has(normalized)) return modules.get(normalized)
    const original = readFileSync(normalized, 'utf8')
    const shadow = typescriptShadow(normalized, original)
    const sourceFile = ts.createSourceFile(
      normalized,
      shadow,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS
    )
    const model = {
      file: normalized,
      relative: path.relative(root, normalized).split(path.sep).join('/'),
      sourceFile,
      imports: new Map(),
      exports: new Map(),
    }
    modules.set(normalized, model)

    for (const statement of sourceFile.statements) {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        const specifier = statement.moduleSpecifier.text
        const clause = statement.importClause
        if (!clause) continue
        if (clause.name) model.imports.set(clause.name.text, { specifier, imported: 'default' })
        const named = clause.namedBindings
        if (named && ts.isNamedImports(named)) {
          for (const element of named.elements) {
            model.imports.set(element.name.text, {
              specifier,
              imported: element.propertyName?.text ?? element.name.text,
            })
          }
        }
      }

      const exported =
        ts.canHaveModifiers(statement) &&
        ts
          .getModifiers(statement)
          ?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
      if (exported && ts.isFunctionDeclaration(statement) && statement.name) {
        model.exports.set(statement.name.text, { kind: 'function', node: statement, model })
      }
      if (exported && ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name)) {
            model.exports.set(declaration.name.text, {
              kind: 'variable',
              node: declaration,
              model,
            })
          }
        }
      }
      if (
        ts.isExportDeclaration(statement) &&
        statement.exportClause &&
        ts.isNamedExports(statement.exportClause)
      ) {
        for (const element of statement.exportClause.elements) {
          model.exports.set(element.name.text, {
            kind: 'alias',
            localName: element.propertyName?.text ?? element.name.text,
            model,
          })
        }
      }
    }
    return model
  }

  return { getModule, resolveModule }
}

function declarationName(declaration) {
  return ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name)
    ? declaration.name.text
    : null
}

function destructuredElement(declaration, name) {
  if (!ts.isVariableDeclaration(declaration) || !ts.isObjectBindingPattern(declaration.name)) {
    return null
  }
  for (const element of declaration.name.elements) {
    if (ts.isIdentifier(element.name) && element.name.text === name) return element
  }
  return null
}

function findTopLevelBinding(model, name) {
  for (const statement of model.sourceFile.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) {
      return { kind: 'function', node: statement, model }
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (declarationName(declaration) === name) {
          return { kind: 'variable', node: declaration, model }
        }
      }
    }
  }
  return null
}

function findTypeAlias(model, name) {
  for (const statement of model.sourceFile.statements) {
    if (ts.isTypeAliasDeclaration(statement) && statement.name.text === name) return statement
  }
  return null
}

function stringValuesForType(typeNode, model, depth = 0) {
  if (!typeNode || depth > 5) return []
  if (ts.isLiteralTypeNode(typeNode) && ts.isStringLiteral(typeNode.literal)) {
    return [typeNode.literal.text]
  }
  if (ts.isUnionTypeNode(typeNode)) {
    return unique(typeNode.types.flatMap((part) => stringValuesForType(part, model, depth + 1)))
  }
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    const alias = findTypeAlias(model, typeNode.typeName.text)
    if (alias) return stringValuesForType(alias.type, model, depth + 1)
  }
  return []
}

function findLexicalBinding(name, node, model) {
  let current = node
  while (current) {
    const parent = current.parent
    if (!parent) break

    if (isFunctionNode(parent)) {
      for (const parameter of parent.parameters) {
        if (ts.isIdentifier(parameter.name) && parameter.name.text === name) {
          return { kind: 'parameter', node: parameter, model }
        }
      }
    }

    if (
      ts.isBlock(parent) ||
      ts.isSourceFile(parent) ||
      ts.isModuleBlock(parent) ||
      ts.isCaseClause(parent)
    ) {
      for (const statement of parent.statements ?? []) {
        if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) {
          return { kind: 'function', node: statement, model }
        }
        if (ts.isVariableStatement(statement)) {
          for (const declaration of statement.declarationList.declarations) {
            if (declarationName(declaration) === name) {
              return { kind: 'variable', node: declaration, model }
            }
            const element = destructuredElement(declaration, name)
            if (element) return { kind: 'destructured', node: element, declaration, model }
          }
        }
      }
    }
    current = parent
  }

  if (model.imports.has(name)) return { kind: 'import', name, model }
  return null
}

function returnExpressions(fn) {
  if (!fn.body) return []
  if (!ts.isBlock(fn.body)) return [fn.body]
  const returns = []
  function visit(node) {
    if (ts.isReturnStatement(node) && node.expression) returns.push(node.expression)
    if (node !== fn.body && isFunctionNode(node)) return
    ts.forEachChild(node, visit)
  }
  visit(fn.body)
  return returns
}

function createAnalyzer(root) {
  const appDir = path.join(root, CONSOLE_API_ROOT)
  const { getModule, resolveModule } = createModuleCache(root, appDir)

  function resolveExportedBinding(model, exportedName, seen = new Set()) {
    const key = `${model.file}:${exportedName}`
    if (seen.has(key)) return null
    seen.add(key)
    const item = model.exports.get(exportedName)
    if (!item) return null
    if (item.kind === 'alias') {
      const local = findTopLevelBinding(model, item.localName)
      if (local) return local
      if (model.imports.has(item.localName))
        return resolveImportedBinding(model, item.localName, seen)
      return null
    }
    return item
  }

  function resolveImportedBinding(model, localName, seen = new Set()) {
    const imported = model.imports.get(localName)
    if (!imported) return null
    const targetFile = resolveModule(model.file, imported.specifier)
    if (!targetFile) return null
    const target = getModule(targetFile)
    return resolveExportedBinding(target, imported.imported, seen)
  }

  /** Nuxt auto-imports composables by convention, without an import statement
   * for the TypeScript parser to follow. Resolve only same-named local
   * composables; Nuxt/Vue built-ins simply remain opaque. */
  function resolveAutoImportedFunction(name) {
    if (!/^use[A-Z]/.test(name)) return null
    for (const extension of ['.ts', '.vue']) {
      const file = path.join(appDir, 'composables', name + extension)
      if (!existsSync(file)) continue
      const target = resolveExportedBinding(getModule(file), name)
      if (!target) continue
      if (target.kind === 'function') return { fn: target.node, model: target.model }
      if (target.kind === 'variable' && ts.isVariableDeclaration(target.node)) {
        const initializer = target.node.initializer && unwrapExpression(target.node.initializer)
        if (initializer && isFunctionNode(initializer)) {
          return { fn: initializer, model: target.model }
        }
      }
    }
    return null
  }

  function evaluateVariable(binding, context, depth) {
    if (!binding.node.initializer) return unknown()
    const key = `variable:${binding.model.file}:${binding.node.pos}`
    if (context.stack.includes(key)) return unknown()
    const next = {
      ...context,
      model: binding.model,
      stack: [...context.stack, key],
    }
    return evaluateExpression(binding.node.initializer, next, depth + 1)
  }

  function functionContext(fn, model, args, callerContext, depth) {
    const paramBindings = new Map()
    fn.parameters.forEach((parameter, index) => {
      if (!ts.isIdentifier(parameter.name)) return
      const evaluated = args[index]
        ? evaluateExpression(args[index], callerContext, depth + 1)
        : [UNDEFINED_VALUE]
      paramBindings.set(parameter.name.text, parameterFallbackValues(parameter, model, evaluated))
    })
    const key = `function:${model.file}:${fn.pos}`
    return {
      model,
      paramBindings,
      stack: [...callerContext.stack, key],
    }
  }

  /** Evaluate one property in the object returned by a composable. This is
   * deliberately small in scope: it exists for Nuxt patterns such as
   * `const { apiPath } = useStandaloneContainer(name)`, where the property is
   * itself a computed path builder. */
  function evaluateFunctionProperty(fn, model, args, callerContext, propertyName, depth) {
    if (depth > MAX_DEPTH) return unknown()
    const key = `function:${model.file}:${fn.pos}`
    if (callerContext.stack.includes(key)) return unknown()
    const context = functionContext(fn, model, args, callerContext, depth)
    const values = []
    for (const returnedExpression of returnExpressions(fn)) {
      const returned = unwrapExpression(returnedExpression)
      if (!ts.isObjectLiteralExpression(returned)) continue
      for (const property of returned.properties) {
        if (ts.isPropertyAssignment(property) && propertyNameText(property.name) === propertyName) {
          values.push(...evaluateExpression(property.initializer, context, depth + 1))
        } else if (
          ts.isShorthandPropertyAssignment(property) &&
          property.name.text === propertyName
        ) {
          values.push(...evaluateExpression(property.name, context, depth + 1))
        }
      }
    }
    return values.length ? unique(values) : unknown()
  }

  function evaluateDestructured(binding, context, depth) {
    if (depth > MAX_DEPTH) return unknown()
    const declaration = binding.declaration
    if (!declaration.initializer) return unknown()
    const initializer = unwrapExpression(declaration.initializer)
    if (!ts.isCallExpression(initializer)) return unknown()
    const key = `destructured:${binding.model.file}:${binding.node.pos}`
    if (context.stack.includes(key)) return unknown()
    const next = {
      ...context,
      model: binding.model,
      stack: [...context.stack, key],
    }
    const reference = resolveFunctionReference(initializer.expression, next)
    if (!reference) return unknown()
    const propertyName = propertyNameText(binding.node.propertyName ?? binding.node.name)
    if (!propertyName) return unknown()
    return evaluateFunctionProperty(
      reference.fn,
      reference.model,
      [...initializer.arguments],
      next,
      propertyName,
      depth + 1
    )
  }

  function evaluateImported(binding, context, depth) {
    const target = resolveImportedBinding(binding.model, binding.name)
    if (!target) return unknown()
    if (target.kind === 'variable') return evaluateVariable(target, context, depth)
    return unknown()
  }

  function evaluateIdentifier(node, context, depth) {
    const name = node.text
    if (name === 'undefined') return [UNDEFINED_VALUE]
    if (context.paramBindings.has(name)) return context.paramBindings.get(name)
    const binding = findLexicalBinding(name, node, context.model)
    if (!binding) return unknown()
    if (binding.kind === 'parameter') {
      const values = stringValuesForType(
        /** @type {import('typescript').ParameterDeclaration} */ (binding.node).type,
        binding.model
      )
      return values.length ? values : unknown()
    }
    if (binding.kind === 'variable') return evaluateVariable(binding, context, depth)
    if (binding.kind === 'destructured') return evaluateDestructured(binding, context, depth)
    if (binding.kind === 'import') return evaluateImported(binding, context, depth)
    return unknown()
  }

  function resolveFunctionReference(callee, context) {
    const unwrapped = unwrapExpression(callee)
    if (!ts.isIdentifier(unwrapped)) return null
    let binding = findLexicalBinding(unwrapped.text, unwrapped, context.model)
    if (!binding) {
      const autoImported = resolveAutoImportedFunction(unwrapped.text)
      if (autoImported) return autoImported
      return null
    }
    if (binding.kind === 'function') return { fn: binding.node, model: binding.model }
    if (binding.kind === 'variable' && ts.isVariableDeclaration(binding.node)) {
      const initializer = binding.node.initializer && unwrapExpression(binding.node.initializer)
      if (initializer && isFunctionNode(initializer))
        return { fn: initializer, model: binding.model }
    }
    if (binding.kind === 'import') {
      const target = resolveImportedBinding(binding.model, binding.name)
      if (!target) return null
      if (target.kind === 'function') return { fn: target.node, model: target.model }
      if (target.kind === 'variable') {
        const initializer = target.node.initializer && unwrapExpression(target.node.initializer)
        if (initializer && isFunctionNode(initializer)) {
          return { fn: initializer, model: target.model }
        }
      }
    }
    return null
  }

  function parameterFallbackValues(parameter, model, evaluated) {
    if (evaluated && !isUnknown(evaluated)) return evaluated
    const typed = stringValuesForType(parameter.type, model)
    return typed.length ? typed : unknown()
  }

  function evaluateFunction(fn, model, args, callerContext, depth) {
    if (depth > MAX_DEPTH) return unknown()
    const key = `function:${model.file}:${fn.pos}`
    if (callerContext.stack.includes(key)) return unknown()
    const context = functionContext(fn, model, args, callerContext, depth)
    const expressions = returnExpressions(fn)
    if (!expressions.length) return unknown()
    return unionValues(
      ...expressions.map((expression) => evaluateExpression(expression, context, depth + 1))
    )
  }

  function evaluateElementAccess(node, context, depth) {
    const object = unwrapExpression(node.expression)
    if (!ts.isObjectLiteralExpression(object)) return unknown()
    const indexes = evaluateExpression(node.argumentExpression, context, depth + 1)
    const properties = object.properties.filter(
      (property) => ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)
    )
    if (!properties.length) return unknown()
    if (indexes.length === 1 && !indexes[0].includes(PATH_PARAMETER)) {
      const selected = properties.find(
        (property) =>
          ts.isPropertyAssignment(property) && propertyNameText(property.name) === indexes[0]
      )
      if (selected && ts.isPropertyAssignment(selected)) {
        return evaluateExpression(selected.initializer, context, depth + 1)
      }
    }
    return unionValues(
      ...properties.map((property) => {
        if (ts.isPropertyAssignment(property)) {
          return evaluateExpression(property.initializer, context, depth + 1)
        }
        return evaluateExpression(property.name, context, depth + 1)
      })
    )
  }

  function evaluateCall(node, context, depth) {
    const calleeName = simpleCalleeName(node.expression)
    if (calleeName && ENCODING_CALLS.has(calleeName)) return unknown()

    // `computed(() => …)` is the important reactive wrapper for path bases.
    // Evaluating the zero-argument callback exposes the concatenation inside;
    // other reactive or network calls remain opaque dynamic values.
    if (calleeName === 'computed' && node.arguments.length > 0) {
      const callback = unwrapExpression(node.arguments[0])
      if (isFunctionNode(callback)) {
        return evaluateFunction(callback, context.model, [], context, depth + 1)
      }
    }

    // A ref/useState whose generic type is a string-literal union can change
    // at runtime, so enumerate the declared alternatives rather than the
    // initial value. This is what exposes paths such as
    // `ref<'vars' | 'secrets'>('vars')`.
    if (calleeName && REF_CALLS.has(calleeName)) {
      const typed = stringValuesForType(node.typeArguments?.[0], context.model)
      return typed.length ? typed : unknown()
    }

    const reference = resolveFunctionReference(node.expression, context)
    if (reference) {
      return evaluateFunction(
        reference.fn,
        reference.model,
        [...node.arguments],
        context,
        depth + 1
      )
    }
    return unknown()
  }

  /** Tri-state evaluation for the small conditions that select path shape.
   * In particular `name === undefined` distinguishes an omitted optional
   * path parameter from a present-but-opaque one. Unknown conditions keep the
   * conservative union of both branches. */
  function evaluateCondition(node, context, depth = 0) {
    const expression = unwrapExpression(node)
    if (expression.kind === ts.SyntaxKind.TrueKeyword) return true
    if (expression.kind === ts.SyntaxKind.FalseKeyword) return false
    if (!ts.isBinaryExpression(expression)) return null
    const equalityOperators = new Set([
      ts.SyntaxKind.EqualsEqualsToken,
      ts.SyntaxKind.EqualsEqualsEqualsToken,
      ts.SyntaxKind.ExclamationEqualsToken,
      ts.SyntaxKind.ExclamationEqualsEqualsToken,
    ])
    if (!equalityOperators.has(expression.operatorToken.kind)) return null
    const left = evaluateExpression(expression.left, context, depth + 1)
    const right = evaluateExpression(expression.right, context, depth + 1)
    const definitelyEqual =
      left.length === 1 && right.length === 1 && left[0] === right[0] && left[0] === UNDEFINED_VALUE
    if (definitelyEqual) {
      return (
        expression.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
        expression.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
      )
    }
    const definitelyDifferent =
      (left.length === 1 &&
        left[0] === UNDEFINED_VALUE &&
        right.every((value) => value !== UNDEFINED_VALUE)) ||
      (right.length === 1 &&
        right[0] === UNDEFINED_VALUE &&
        left.every((value) => value !== UNDEFINED_VALUE))
    if (definitelyDifferent) {
      return (
        expression.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken ||
        expression.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken
      )
    }
    return null
  }

  function evaluateExpression(node, context, depth = 0) {
    if (!node || depth > MAX_DEPTH) return unknown()
    const expression = unwrapExpression(node)

    if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) {
      return [expression.text]
    }
    if (ts.isNumericLiteral(expression)) return [expression.text]
    if (expression.kind === ts.SyntaxKind.TrueKeyword) return ['true']
    if (expression.kind === ts.SyntaxKind.FalseKeyword) return ['false']
    if (expression.kind === ts.SyntaxKind.NullKeyword) return ['null']

    if (ts.isTemplateExpression(expression)) {
      let values = [expression.head.text]
      for (const span of expression.templateSpans) {
        values = concatValues(
          values,
          evaluateExpression(span.expression, context, depth + 1),
          span.literal.text
        )
      }
      return values
    }

    if (
      ts.isBinaryExpression(expression) &&
      expression.operatorToken.kind === ts.SyntaxKind.PlusToken
    ) {
      return concatValues(
        evaluateExpression(expression.left, context, depth + 1),
        evaluateExpression(expression.right, context, depth + 1)
      )
    }

    if (ts.isConditionalExpression(expression)) {
      const condition = evaluateCondition(expression.condition, context, depth + 1)
      if (condition === true) return evaluateExpression(expression.whenTrue, context, depth + 1)
      if (condition === false) return evaluateExpression(expression.whenFalse, context, depth + 1)
      return unionValues(
        evaluateExpression(expression.whenTrue, context, depth + 1),
        evaluateExpression(expression.whenFalse, context, depth + 1)
      )
    }

    if (ts.isIdentifier(expression)) return evaluateIdentifier(expression, context, depth)
    if (ts.isPropertyAccessExpression(expression)) {
      if (expression.name.text === 'value') {
        return evaluateExpression(expression.expression, context, depth + 1)
      }
      return unknown()
    }
    if (ts.isElementAccessExpression(expression))
      return evaluateElementAccess(expression, context, depth)
    if (ts.isCallExpression(expression)) return evaluateCall(expression, context, depth)

    return unknown()
  }

  function resolveObjectLiterals(node, context, depth = 0) {
    if (!node || depth > 6) return []
    const expression = unwrapExpression(node)
    if (ts.isObjectLiteralExpression(expression)) return [expression]
    if (ts.isConditionalExpression(expression)) {
      const condition = evaluateCondition(expression.condition, context, depth + 1)
      if (condition === true) return resolveObjectLiterals(expression.whenTrue, context, depth + 1)
      if (condition === false)
        return resolveObjectLiterals(expression.whenFalse, context, depth + 1)
      return unique(
        resolveObjectLiterals(expression.whenTrue, context, depth + 1).concat(
          resolveObjectLiterals(expression.whenFalse, context, depth + 1)
        )
      )
    }
    if (ts.isIdentifier(expression)) {
      const binding = findLexicalBinding(expression.text, expression, context.model)
      if (binding?.kind === 'variable' && ts.isVariableDeclaration(binding.node)) {
        return resolveObjectLiterals(binding.node.initializer, context, depth + 1)
      }
    }
    return []
  }

  function concreteMethodValues(initializer, context) {
    const values = evaluateExpression(initializer, context, 0)
    return unique(
      values.map((value) => {
        if (value.includes(PATH_PARAMETER)) return null
        const method = value.toUpperCase()
        return HTTP_METHODS.has(method) ? method : null
      })
    )
  }

  /** All methods a call may use. Conditional options are common for
   * read-or-write helpers (`write ? {method:'PUT'} : {}`), so a single
   * construction can produce both a GET and a PUT reference. */
  function inferMethods(node, model, evaluationContext = null) {
    const calleeName = simpleCalleeName(node.expression)
    if (ts.isNewExpression(node) && calleeName === 'EventSource') return ['GET']
    const context = evaluationContext ?? { model, paramBindings: new Map(), stack: [] }
    if (calleeName === 'stepUpDownload') return ['GET']
    if (calleeName === 'verifyDnsInBackground') return ['POST']
    if (calleeName === 'accountCall') {
      const body = node.arguments[1]
      if (
        !body ||
        (ts.isIdentifier(unwrapExpression(body)) && unwrapExpression(body).text === 'undefined')
      ) {
        return ['GET']
      }
      return ['POST']
    }
    if (!calleeName || (!FETCH_LIKE.has(calleeName) && calleeName !== 'stepUpFetch')) return [null]
    const optionsArgument = node.arguments[1]
    if (!optionsArgument) return ['GET']
    if (
      ts.isIdentifier(unwrapExpression(optionsArgument)) &&
      unwrapExpression(optionsArgument).text === 'undefined'
    ) {
      return ['GET']
    }
    const optionsList = resolveObjectLiterals(optionsArgument, context)
    if (!optionsList.length) return [null]
    const methods = []
    for (const options of optionsList) {
      let methodValues = null
      for (const property of options.properties) {
        if (propertyNameText(property.name) !== 'method') continue
        let initializer = null
        if (ts.isPropertyAssignment(property)) initializer = property.initializer
        else if (ts.isShorthandPropertyAssignment(property)) initializer = property.name
        if (!initializer) continue
        methodValues = concreteMethodValues(initializer, context)
        break
      }
      if (methodValues) methods.push(...methodValues)
      else if (options.properties.some((property) => ts.isSpreadAssignment(property))) {
        methods.push(null)
      } else methods.push('GET')
    }
    return unique(methods.length ? methods : [null])
  }

  return {
    appDir,
    createFunctionContext: functionContext,
    evaluateExpression,
    evaluateFunction,
    getModule,
    inferMethods,
    resolveFunctionReference,
  }
}

function stripQueryAndHash(pattern) {
  const match = /[?#]|&[A-Za-z0-9_.-]+=/.exec(pattern)
  return match ? pattern.slice(0, match.index) : pattern
}

function specParameter(segment) {
  return /^\{[^{}]+\}$/.test(segment)
}

function segmentMatches(consoleSegment, specSegment) {
  const dynamic = consoleSegment.includes(PATH_PARAMETER)
  if (!dynamic)
    return consoleSegment === specSegment || (specParameter(specSegment) && consoleSegment !== '')
  const staticText = consoleSegment.replaceAll(PATH_PARAMETER, '')
  if (staticText === '') return specParameter(specSegment)
  return false
}

function patternsMatch(consolePattern, specPattern) {
  const consoleSegments = stripQueryAndHash(consolePattern)
    .split('/')
    .filter((_, index) => index > 0)
  const specSegments = specPattern.split('/').filter((_, index) => index > 0)
  if (consoleSegments.length !== specSegments.length) return false
  return consoleSegments.every((segment, index) => segmentMatches(segment, specSegments[index]))
}

export function findOpenApiMatches(consolePattern, openApi, method = null) {
  const pathMatches = []
  const operationMatches = []
  for (const [specPath, operations] of Object.entries(openApi.paths ?? {})) {
    if (!patternsMatch(consolePattern, specPath)) continue
    pathMatches.push(specPath)
    const methods = Object.keys(operations ?? {}).filter((name) =>
      HTTP_METHODS.has(name.toUpperCase())
    )
    if (!method || methods.includes(method.toLowerCase())) operationMatches.push(specPath)
  }
  return { pathMatches, operationMatches }
}

/** A path expression can be a base shared by several endpoints (for example
 * `…/git-deploy`). Such an expression is valid when it is a segment-wise
 * prefix of at least one published operation, even though it is not itself an
 * operation. */
function findOpenApiPrefixMatches(consolePattern, openApi) {
  const consoleSegments = stripQueryAndHash(consolePattern)
    .split('/')
    .filter((_, index) => index > 0)
  if (consoleSegments.at(-1) === '') consoleSegments.pop()
  return Object.keys(openApi.paths ?? {}).filter((specPath) => {
    const specSegments = specPath.split('/').filter((_, index) => index > 0)
    if (consoleSegments.length > specSegments.length) return false
    return consoleSegments.every((segment, index) => segmentMatches(segment, specSegments[index]))
  })
}

/** True when evaluation lost a whole path prefix (commonly a component prop)
 * but preserved a statically anchored suffix. The first opaque segment may
 * span several runtime segments; the remaining segments must still match one
 * OpenAPI path tail segment by segment. */
export function hasOpaquePathPrefix(pattern) {
  const segments = stripQueryAndHash(pattern).split('/')
  return (
    segments[0] === PATH_PARAMETER &&
    segments.length > 1 &&
    segments[1] !== '' &&
    !segments[1].includes(PATH_PARAMETER)
  )
}

export function findOpenApiSuffixMatches(consolePattern, openApi, method = null) {
  const suffixSegments = stripQueryAndHash(consolePattern).split('/').slice(1)
  const pathMatches = []
  const operationMatches = []
  for (const [specPath, operations] of Object.entries(openApi.paths ?? {})) {
    const specSegments = specPath.split('/').filter((_, index) => index > 0)
    const start = specSegments.length - suffixSegments.length
    if (start < 1) continue
    const tail = specSegments.slice(start)
    const pathMatch = suffixSegments.every((segment, index) => {
      if (!segment.includes(PATH_PARAMETER)) return segment === tail[index]
      return segmentMatches(segment, tail[index])
    })
    if (!pathMatch) continue
    pathMatches.push(specPath)
    const methods = Object.keys(operations ?? {}).filter((name) =>
      HTTP_METHODS.has(name.toUpperCase())
    )
    if (!method || methods.includes(method.toLowerCase())) operationMatches.push(specPath)
  }
  return { pathMatches, operationMatches }
}

function exemptionPattern(pattern) {
  return pattern.replaceAll('{}', PATH_PARAMETER)
}

function updaterExemptionFor(pattern, method) {
  return UPDATER_PROXY_EXEMPTIONS.find((entry) => {
    if (method && entry.method !== method) return false
    const expected = exemptionPattern(entry.pattern)
      .split('/')
      .filter((_, index) => index > 0)
    const actual = stripQueryAndHash(pattern)
      .split('/')
      .filter((_, index) => index > 0)
    if (expected.length !== actual.length) return false
    return expected.every((segment, index) => {
      if (segment === PATH_PARAMETER) return actual[index] !== ''
      return segment === actual[index]
    })
  })
}

function updaterExemptionPrefixFor(pattern) {
  const actual = stripQueryAndHash(pattern)
    .split('/')
    .filter((_, index) => index > 0)
  return UPDATER_PROXY_EXEMPTIONS.find((entry) => {
    const expected = exemptionPattern(entry.pattern)
      .split('/')
      .filter((_, index) => index > 0)
    if (actual.length > expected.length) return false
    return actual.every((segment, index) => {
      if (expected[index] === PATH_PARAMETER) return segment !== ''
      return segment === expected[index]
    })
  })
}

function nonRequestExemptionFor(pattern) {
  return NON_REQUEST_PATH_EXEMPTIONS.find((entry) => stripQueryAndHash(pattern) === entry.pattern)
}

function locationOf(model, node) {
  const position = model.sourceFile.getLineAndCharacterOfPosition(node.getStart(model.sourceFile))
  return { line: position.line + 1, column: position.character + 1 }
}

function validateExemptions(root, references) {
  const errors = []
  const serverFile = path.join(root, 'apps/console/server/updatePath.mjs')
  const server = existsSync(serverFile) ? readFileSync(serverFile, 'utf8') : ''
  for (const entry of UPDATER_PROXY_EXEMPTIONS) {
    if (!entry.reason) {
      errors.push({ kind: 'updater-exemption-without-reason', path: entry.pattern })
    }
    if (!server.includes(entry.serverEvidence)) {
      errors.push({
        kind: 'updater-exemption-without-server-evidence',
        path: entry.pattern,
        detail: `updatePath.mjs does not contain ${entry.serverEvidence}`,
      })
    }
    if (
      !references.some(
        (reference) => updaterExemptionFor(reference.pattern, reference.method) === entry
      )
    ) {
      errors.push({
        kind: 'stale-updater-exemption',
        path: entry.pattern,
        detail: 'no Console construction site uses this exemption',
      })
    }
  }
  for (const entry of NON_REQUEST_PATH_EXEMPTIONS) {
    if (!entry.reason) {
      errors.push({ kind: 'path-exemption-without-reason', path: entry.pattern })
    }
    if (
      !references.some(
        (reference) => reference.origin === 'path-expression' && reference.pattern === entry.pattern
      )
    ) {
      errors.push({
        kind: 'stale-path-exemption',
        path: entry.pattern,
        detail: 'no displayed, non-request path expression uses this exemption',
      })
    }
  }
  return errors
}

function isDirectNetworkCallArgument(node) {
  let current = node
  while (
    current.parent &&
    (ts.isParenthesizedExpression(current.parent) ||
      ts.isAsExpression(current.parent) ||
      ts.isSatisfiesExpression(current.parent) ||
      ts.isNonNullExpression(current.parent) ||
      ts.isTypeAssertionExpression(current.parent))
  ) {
    current = current.parent
  }
  const parent = current.parent
  return Boolean(
    parent &&
    (ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
    parent.arguments?.includes(current) &&
    isNetworkCallee(parent)
  )
}

function isPathExpressionRoot(node) {
  const parent = node.parent
  if (
    parent &&
    ts.isBinaryExpression(parent) &&
    parent.operatorToken.kind === ts.SyntaxKind.PlusToken &&
    (parent.left === node || parent.right === node)
  ) {
    return false
  }
  return !isDirectNetworkCallArgument(node)
}

/** Scan the Console application and validate every extractable API path. */
export function scanConsoleApiPaths(root) {
  const analyzer = createAnalyzer(root)
  const files = walkConsoleFiles(analyzer.appDir)
  const openApi = JSON.parse(readFileSync(path.join(root, 'docs/openapi.json'), 'utf8'))
  const references = []
  const seen = new Set()

  function addReference(model, node, pattern, method, origin, partial = false) {
    const cleaned = stripQueryAndHash(pattern)
    const fullPath = cleaned.startsWith('/api/')
    const opaqueSuffix = !fullPath && hasOpaquePathPrefix(cleaned)
    if (!fullPath && !opaqueSuffix) return
    const where = locationOf(model, node)
    const key = `${model.file}:${node.getStart(model.sourceFile)}:${cleaned}:${method ?? ''}:${origin}`
    if (seen.has(key)) return
    seen.add(key)
    const reference = {
      file: model.relative,
      ...where,
      pattern: cleaned,
      display: displayPathPattern(cleaned),
      method,
      origin,
      error: /** @type {{ kind: string, detail: string } | undefined} */ (undefined),
    }
    references.push(reference)

    if (partial && nonRequestExemptionFor(cleaned)) return

    if (cleaned.includes(PATH_PARAMETER + PATH_PARAMETER)) {
      reference.error = {
        kind: 'ambiguous-dynamic-segment',
        detail: 'adjacent dynamic values leave the runtime segment count unknown',
      }
      return
    }

    if (cleaned.startsWith('/api/update/')) {
      const exempt = partial
        ? updaterExemptionPrefixFor(cleaned)
        : updaterExemptionFor(cleaned, method)
      if (!exempt) {
        reference.error = {
          kind: 'unexempted-updater-path',
          detail: 'updater proxy paths require an explicit exemption with a reason',
        }
      }
      return
    }

    if (partial) {
      if (!findOpenApiPrefixMatches(cleaned, openApi).length) {
        reference.error = {
          kind: 'no-openapi-path-prefix',
          detail: 'no OpenAPI path starts with this construction',
        }
      }
      return
    }

    const matches = fullPath
      ? findOpenApiMatches(cleaned, openApi, method)
      : findOpenApiSuffixMatches(cleaned, openApi, method)
    if (!matches.pathMatches.length) {
      reference.error = {
        kind: 'no-openapi-path',
        detail: fullPath
          ? 'no segment-wise path in docs/openapi.json matches this construction'
          : 'no OpenAPI path tail in docs/openapi.json matches this opaque-prefix construction',
      }
    } else if (!matches.operationMatches.length) {
      reference.error = {
        kind: 'no-openapi-operation',
        detail: `docs/openapi.json has ${matches.pathMatches.join(', ')} but not method ${method}`,
      }
    }
  }

  for (const file of files) {
    const model = analyzer.getModule(file)
    const context = { model, paramBindings: new Map(), stack: [] }

    function visit(node, scanContext, inlineDepth = 0) {
      const expression = unwrapExpression(node)
      if (
        isPathExpressionRoot(node) &&
        (ts.isStringLiteral(expression) ||
          ts.isNoSubstitutionTemplateLiteral(expression) ||
          ts.isTemplateExpression(expression) ||
          (ts.isBinaryExpression(expression) &&
            expression.operatorToken.kind === ts.SyntaxKind.PlusToken))
      ) {
        const values = analyzer.evaluateExpression(expression, scanContext)
        for (const value of values) {
          if (value.startsWith('/api/')) {
            addReference(scanContext.model, node, value, null, 'path-expression', true)
          }
        }
      }

      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const scanModel = scanContext.model
        const networkCall = isNetworkCallee(node)
        const methods = networkCall ? analyzer.inferMethods(node, scanModel, scanContext) : []
        const argumentValues = []
        for (const argument of node.arguments ?? []) {
          const values = analyzer.evaluateExpression(argument, scanContext)
          argumentValues.push(values)
          if (!networkCall) continue
          for (const value of values) {
            if (!value.startsWith('/api/') && !hasOpaquePathPrefix(value)) continue
            for (const method of methods) {
              addReference(scanModel, argument, value, method, 'call-site')
            }
          }
        }

        // A local helper often owns the actual network call while its caller
        // supplies both the path and the method (`writeEnv(path, 'PUT')`).
        // When an argument is API-shaped, walk the helper body once with those
        // literal bindings. The recursion key in the evaluation context makes
        // cyclic helper graphs opaque instead of looping.
        if (
          ts.isCallExpression(node) &&
          !networkCall &&
          inlineDepth < 4 &&
          argumentValues
            .flat()
            .some((value) => value.startsWith('/api/') || hasOpaquePathPrefix(value))
        ) {
          const reference = analyzer.resolveFunctionReference(node.expression, scanContext)
          if (reference) {
            const key = `function:${reference.model.file}:${reference.fn.pos}`
            if (!scanContext.stack.includes(key)) {
              const functionContext = analyzer.createFunctionContext(
                reference.fn,
                reference.model,
                [...node.arguments],
                scanContext,
                0
              )
              visit(reference.fn.body ?? reference.fn, functionContext, inlineDepth + 1)
            }
          }
        }
      }
      ts.forEachChild(node, (child) => visit(child, scanContext, inlineDepth))
    }
    visit(model.sourceFile, context)

    // Exported path factories are construction sites even when their current
    // caller is outside the scanned call graph. String-literal parameter
    // unions (for example 'worker' | 'container') are enumerated.
    for (const [name, exported] of model.exports) {
      if (!/(?:Api)?Path$|_PATH$/.test(name)) continue
      let values = []
      const node = exported.node
      if (exported.kind === 'function') {
        const probeArgs = exported.node.parameters.map(() =>
          ts.factory.createIdentifier('__openflare_dynamic__')
        )
        values = analyzer.evaluateFunction(exported.node, model, probeArgs, context, 0)
      } else if (
        exported.kind === 'variable' &&
        ts.isVariableDeclaration(node) &&
        node.initializer
      ) {
        values = analyzer.evaluateExpression(node.initializer, context)
      }
      for (const value of values) {
        if (value.startsWith('/api/')) addReference(model, node, value, null, 'construction-site')
      }
    }
  }

  const errors = references
    .filter((reference) => reference.error)
    .map((reference) => ({
      file: reference.file,
      line: reference.line,
      column: reference.column,
      path: reference.display,
      method: reference.method,
      origin: reference.origin,
      ...reference.error,
    }))
  errors.push(...validateExemptions(root, references))
  return {
    ok: errors.length === 0,
    filesScanned: files.length,
    references,
    referenceCount: references.length,
    errors,
  }
}
