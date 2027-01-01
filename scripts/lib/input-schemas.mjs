/**
 * Static gate for request input schema strictness.
 *
 * Object request input schemas are named `*Input`, `*Body` or `*Patch` and
 * must reject unknown fields: `z.object(...).strict()`, `z.strictObject(...)`,
 * or a union whose members are all strict. Zod's default object schema strips
 * unknown keys, so a typo in a request body would silently no-op instead of
 * returning a 400. Primitive and array field helpers with the same suffix
 * (for example `workerIdInput = z.string()`) are not object schemas and are
 * outside this check. Reviewed exceptions live in the shrink-only baseline.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

export const INPUT_SCHEMA_BASELINE = 'scripts/input-schema-strictness-baseline.json'
export const INPUT_SCHEMA_ROOTS = ['apps', 'packages']
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '.git',
  'coverage',
  '.turbo',
  '.next',
  '.nuxt',
  '.output',
])
const INPUT_SCHEMA_NAME = /(?:Input|Body|Patch)$/
const OBJECT_SHAPES = new Set(['object', 'union', 'discriminatedUnion', 'unresolved'])
const BASELINE_ROOT_KEYS = new Set(['schemaVersion', 'purpose', 'entries'])
const BASELINE_ENTRY_KEYS = new Set(['file', 'symbol', 'reason'])
const PRESERVE_METHODS = new Set([
  'extend',
  'safeExtend',
  'omit',
  'pick',
  'partial',
  'required',
  'deepPartial',
  'refine',
  'superRefine',
  'transform',
  'pipe',
  'describe',
  'default',
  'prefault',
  'optional',
  'nullable',
  'nullish',
  'nonoptional',
  'readonly',
  'catch',
  'brand',
  'meta',
  'check',
  'overwrite',
])
const NON_STRICT_METHODS = new Set(['strip', 'passthrough', 'loose', 'nonstrict', 'catchall'])
const SCHEMA_METHODS = new Set([
  ...PRESERVE_METHODS,
  ...NON_STRICT_METHODS,
  'strict',
  'merge',
  'and',
  'or',
  'xor',
])

function walkSourceFiles(dir, out = []) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walkSourceFiles(full, out)
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(full)
    }
  }
  return out
}

function resolveImport(fromFile, specifier, knownFiles) {
  if (!specifier.startsWith('.')) return null
  const base = path.resolve(path.dirname(fromFile), specifier)
  const ext = path.extname(base)
  const candidates = []
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs' || ext === '.jsx') {
    const stem = base.slice(0, -ext.length)
    for (const replacement of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']) {
      candidates.push(stem + replacement)
    }
  }
  candidates.push(base)
  if (!SOURCE_EXTENSIONS.has(ext)) {
    for (const addition of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']) {
      candidates.push(base + addition)
    }
  }
  for (const addition of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']) {
    candidates.push(path.join(base, `index${addition}`))
  }
  for (const candidate of candidates) {
    if (knownFiles.has(candidate)) return candidate
  }
  return null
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

function scriptKindFor(file) {
  return file.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : file.endsWith('.jsx')
      ? ts.ScriptKind.JSX
      : ts.ScriptKind.TS
}

function buildFileModel(file, root, knownFiles) {
  const text = readFileSync(file, 'utf8')
  const sourceFile = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(file)
  )
  const model = {
    file,
    relative: path.relative(root, file).split(path.sep).join('/'),
    sourceFile,
    declarations: new Map(),
    topLevelDeclarations: new Map(),
    imports: new Map(),
    exports: new Map(),
    starExports: [],
    candidates: [],
  }

  function addDeclaration(name, declaration, topLevel) {
    if (topLevel) model.topLevelDeclarations.set(name, declaration)
    if (!model.declarations.has(name)) model.declarations.set(name, declaration)
  }

  function recordVariable(node, topLevel) {
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer) {
      return
    }
    const name = node.name.text
    addDeclaration(name, { node, initializer: node.initializer }, topLevel)
    if (INPUT_SCHEMA_NAME.test(name)) {
      const line =
        model.sourceFile.getLineAndCharacterOfPosition(node.getStart(model.sourceFile)).line + 1
      model.candidates.push({
        file: model.relative,
        symbol: name,
        line,
        initializer: node.initializer,
      })
    }
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text
      const clause = node.importClause
      const bindings = clause?.namedBindings
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          const localName = element.name.text
          const importedName = (element.propertyName ?? element.name).text
          model.imports.set(localName, {
            specifier,
            importedName,
            target: resolveImport(file, specifier, knownFiles),
          })
        }
      }
      return
    }
    if (ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier
      const clause = node.exportClause
      if (node.isTypeOnly) return
      if (clause && ts.isNamedExports(clause)) {
        for (const element of clause.elements) {
          if (element.isTypeOnly) continue
          const exportedName = element.name.text
          const localName = (element.propertyName ?? element.name).text
          if (specifier && ts.isStringLiteral(specifier)) {
            model.exports.set(exportedName, {
              kind: 're-export',
              specifier: specifier.text,
              target: resolveImport(file, specifier.text, knownFiles),
              importedName: localName,
            })
          } else {
            model.exports.set(exportedName, { kind: 'local', localName })
          }
        }
      } else if (!clause && specifier && ts.isStringLiteral(specifier)) {
        model.starExports.push({
          specifier: specifier.text,
          target: resolveImport(file, specifier.text, knownFiles),
        })
      }
      return
    }
    if (ts.isVariableDeclaration(node)) recordVariable(node, false)
    ts.forEachChild(node, visit)
  }

  for (const statement of sourceFile.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        recordVariable(declaration, true)
        ts.forEachChild(declaration, visit)
      }
    } else {
      visit(statement)
    }
  }
  // Imported names and re-exported names are collected by the traversal above;
  // declarations nested in functions are still visited for candidates.
  return model
}

function createResolver(models) {
  function resolveExport(model, name, seen) {
    const key = `${model.file}#${name}`
    if (seen.has(key)) return null
    seen.add(key)
    const declaration = model.topLevelDeclarations.get(name) ?? model.declarations.get(name)
    if (declaration) return { model, declaration }
    const exported = model.exports.get(name)
    if (exported) {
      if (exported.kind === 'local') return resolveLocal(model, exported.localName, seen)
      if (!exported.target) return null
      const target = models.get(exported.target)
      if (!target) return null
      return resolveExport(target, exported.importedName, seen)
    }
    for (const star of model.starExports) {
      if (!star.target) continue
      const target = models.get(star.target)
      if (!target) continue
      const resolved = resolveExport(target, name, seen)
      if (resolved) return resolved
    }
    return null
  }

  function resolveImportBinding(model, localName, seen) {
    const binding = model.imports.get(localName)
    if (!binding || !binding.target) return null
    const target = models.get(binding.target)
    if (!target) return null
    return resolveExport(target, binding.importedName, seen)
  }

  function resolveLocal(model, name, seen) {
    const key = `${model.file}#local#${name}`
    if (seen.has(key)) return null
    seen.add(key)
    const declaration = model.topLevelDeclarations.get(name) ?? model.declarations.get(name)
    if (declaration) return { model, declaration }
    return resolveImportBinding(model, name, seen)
  }

  function resolveIdentifier(identifierNode, model) {
    const name = identifierNode.text
    let current = identifierNode.parent
    while (current) {
      const statements =
        ts.isSourceFile(current) ||
        ts.isBlock(current) ||
        ts.isModuleBlock(current) ||
        ts.isCaseClause(current) ||
        ts.isDefaultClause(current)
          ? current.statements
          : null
      if (statements) {
        for (const statement of statements) {
          if (!ts.isVariableStatement(statement)) continue
          for (const declaration of statement.declarationList.declarations) {
            if (
              ts.isIdentifier(declaration.name) &&
              declaration.name.text === name &&
              declaration.initializer
            ) {
              return {
                model,
                declaration: { node: declaration, initializer: declaration.initializer },
              }
            }
          }
        }
      }
      current = current.parent
    }
    return resolveLocal(model, name, new Set())
  }

  return { resolveIdentifier }
}

function zodNamespace(expression) {
  const node = unwrapExpression(expression)
  return ts.isIdentifier(node) && (node.text === 'z' || node.text === 'zod')
}

function callTarget(node) {
  const expression = unwrapExpression(node.expression)
  if (ts.isPropertyAccessExpression(expression)) {
    return { target: unwrapExpression(expression.expression), name: expression.name.text }
  }
  if (ts.isElementAccessExpression(expression)) return null
  return null
}

function classify(node, model, resolver, seen) {
  const expression = unwrapExpression(node)
  if (!expression) return { shape: 'other', strict: false }

  if (ts.isIdentifier(expression)) {
    const key = `${model.file}#${expression.text}`
    if (seen.has(key)) return { shape: 'unresolved', strict: false }
    seen.add(key)
    const resolved = resolver.resolveIdentifier(expression, model)
    if (!resolved) {
      // An imported binding we could not resolve might still be a schema;
      // free variables (globals, parameters, `undefined`) are not schemas.
      return model.imports.has(expression.text)
        ? { shape: 'unresolved', strict: false }
        : { shape: 'other', strict: false }
    }
    return classify(resolved.declaration.initializer, resolved.model, resolver, seen)
  }

  if (ts.isConditionalExpression(expression)) {
    const whenTrue = classify(expression.whenTrue, model, resolver, new Set(seen))
    const whenFalse = classify(expression.whenFalse, model, resolver, new Set(seen))
    const objectish = OBJECT_SHAPES.has(whenTrue.shape) || OBJECT_SHAPES.has(whenFalse.shape)
    if (!objectish) return { shape: 'other', strict: false }
    return {
      shape: 'union',
      strict:
        OBJECT_SHAPES.has(whenTrue.shape) &&
        whenTrue.strict &&
        OBJECT_SHAPES.has(whenFalse.shape) &&
        whenFalse.strict,
    }
  }

  if (ts.isCallExpression(expression)) {
    const target = callTarget(expression)
    if (!target) return { shape: 'other', strict: false }
    const { target: receiver, name } = target

    if (zodNamespace(receiver)) {
      if (name === 'strictObject') return { shape: 'object', strict: true }
      if (name === 'object' || name === 'looseObject') return { shape: 'object', strict: false }
      if (name === 'discriminatedUnion' || name === 'union') {
        const options =
          name === 'discriminatedUnion' ? expression.arguments[1] : expression.arguments[0]
        const unwrapped = unwrapExpression(options)
        if (!unwrapped || !ts.isArrayLiteralExpression(unwrapped)) {
          return { shape: name, strict: false }
        }
        const members = unwrapped.elements.map((element) =>
          classify(element, model, resolver, new Set(seen))
        )
        if (members.length === 0) return { shape: name, strict: false }
        if (members.every((member) => member.shape === 'other')) {
          return { shape: 'other', strict: false }
        }
        return {
          shape: name,
          strict: members.every((member) => OBJECT_SHAPES.has(member.shape) && member.strict),
        }
      }
      if (name === 'intersection') {
        const left = classify(expression.arguments[0], model, resolver, new Set(seen))
        const right = classify(expression.arguments[1], model, resolver, new Set(seen))
        if (left.shape === 'other' && right.shape === 'other') {
          return { shape: 'other', strict: false }
        }
        return {
          shape: 'object',
          strict:
            OBJECT_SHAPES.has(left.shape) &&
            left.strict &&
            OBJECT_SHAPES.has(right.shape) &&
            right.strict,
        }
      }
      if (name === 'lazy') {
        const getter = unwrapExpression(expression.arguments[0])
        if (getter && ts.isArrowFunction(getter) && !ts.isBlock(getter.body)) {
          return classify(getter.body, model, resolver, new Set(seen))
        }
        return { shape: 'unresolved', strict: false }
      }
      return { shape: 'other', strict: false }
    }

    const base = classify(receiver, model, resolver, seen)
    if (name === 'strict') {
      if (base.shape === 'other') return base
      return {
        shape: base.shape === 'unresolved' ? 'object' : base.shape,
        strict: true,
      }
    }
    if (NON_STRICT_METHODS.has(name)) {
      if (base.shape === 'other') return base
      return {
        shape: base.shape === 'unresolved' ? 'object' : base.shape,
        strict: false,
      }
    }
    if (name === 'merge' || name === 'and' || name === 'or' || name === 'xor') {
      const other = classify(expression.arguments[0], model, resolver, new Set(seen))
      if (base.shape === 'other' && other.shape === 'other') {
        return { shape: 'other', strict: false }
      }
      const shape = name === 'merge' ? 'object' : 'union'
      return {
        shape,
        strict:
          OBJECT_SHAPES.has(base.shape) &&
          base.strict &&
          OBJECT_SHAPES.has(other.shape) &&
          other.strict,
      }
    }
    if (PRESERVE_METHODS.has(name)) return base
    if (base.shape === 'unresolved' && !SCHEMA_METHODS.has(name)) {
      return { shape: 'other', strict: false }
    }
    // Any other schema method (for example `.array()` or `.min()`) preserves
    // the receiver's unknown-key behaviour; primitive chains stay non-object.
    return base
  }

  return { shape: 'other', strict: false }
}

/** Scan repository source trees for named request input schemas. */
export function scanInputSchemas(root) {
  const files = []
  for (const scanRoot of INPUT_SCHEMA_ROOTS) {
    const absolute = path.join(root, scanRoot)
    if (existsSync(absolute)) walkSourceFiles(absolute, files)
  }
  const knownFiles = new Set(files.map((file) => path.resolve(file)))
  const models = new Map()
  for (const file of files) {
    const absolute = path.resolve(file)
    models.set(absolute, buildFileModel(absolute, root, knownFiles))
  }
  const resolver = createResolver(models)
  const findings = []
  for (const model of models.values()) {
    for (const candidate of model.candidates) {
      const result = classify(candidate.initializer, model, resolver, new Set())
      if (!OBJECT_SHAPES.has(result.shape)) continue
      findings.push({
        file: candidate.file,
        symbol: candidate.symbol,
        line: candidate.line,
        shape: result.shape,
        strict: result.strict,
      })
    }
  }
  findings.sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.symbol.localeCompare(b.symbol)
  )
  return { filesScanned: files.length, findings }
}

function isSafeRelativeFile(file) {
  return (
    typeof file === 'string' &&
    file.length > 0 &&
    !file.startsWith('/') &&
    !file.includes('..') &&
    !file.includes('\\')
  )
}

/** Validate the reviewed exception baseline against current scan findings. */
export function validateInputSchemaBaseline(baseline, findings) {
  const errors = []
  if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) {
    return ['input schema baseline must be an object']
  }
  for (const key of Object.keys(baseline)) {
    if (!BASELINE_ROOT_KEYS.has(key)) errors.push(`unsupported baseline property ${key}`)
  }
  if (baseline.schemaVersion !== 1) errors.push('input schema baseline schemaVersion must be 1')
  if (typeof baseline.purpose !== 'string' || baseline.purpose.trim().length === 0) {
    errors.push('input schema baseline purpose must be a non-empty string')
  }
  if (!Array.isArray(baseline.entries)) {
    errors.push('input schema baseline entries must be an array')
    return errors
  }

  const findingsByKey = new Map()
  for (const finding of findings) {
    const key = `${finding.file}:${finding.symbol}`
    if (!findingsByKey.has(key)) findingsByKey.set(key, [])
    findingsByKey.get(key).push(finding)
  }

  const allowed = new Map()
  for (const entry of baseline.entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push('input schema baseline entry must be an object')
      continue
    }
    for (const key of Object.keys(entry)) {
      if (!BASELINE_ENTRY_KEYS.has(key)) {
        errors.push(`input schema baseline entry has unsupported property ${key}`)
      }
    }
    if (!isSafeRelativeFile(entry.file)) {
      errors.push(`input schema baseline entry file must be a repository-relative path`)
      continue
    }
    if (typeof entry.symbol !== 'string' || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(entry.symbol)) {
      errors.push(`${entry.file}: input schema baseline symbol must be an identifier`)
      continue
    }
    if (
      typeof entry.reason !== 'string' ||
      entry.reason.trim().length < 12 ||
      /[\r\n]/.test(entry.reason)
    ) {
      errors.push(
        `${entry.file}:${entry.symbol}: reason must be a one-line justification of at least 12 characters`
      )
      continue
    }
    const key = `${entry.file}:${entry.symbol}`
    if (allowed.has(key)) {
      errors.push(`${key}: duplicate input schema baseline entry`)
      continue
    }
    allowed.set(key, entry)
    const matches = findingsByKey.get(key)
    if (!matches || matches.length === 0) {
      errors.push(
        `${key}: stale input schema baseline entry; remove it from ${INPUT_SCHEMA_BASELINE}`
      )
      continue
    }
    if (matches.every((finding) => finding.strict)) {
      errors.push(`${key}: input schema is now strict; remove the stale baseline entry`)
    }
  }

  for (const finding of findings) {
    if (finding.strict) continue
    const key = `${finding.file}:${finding.symbol}`
    if (allowed.has(key)) continue
    const shapeDescription =
      finding.shape === 'unresolved'
        ? 'could not be resolved as a strict schema'
        : finding.shape === 'union' || finding.shape === 'discriminatedUnion'
          ? 'union members are not all strict'
          : 'schema is not strict'
    errors.push(
      `${finding.file}:${finding.line} ${finding.symbol}: ${shapeDescription}; end it with .strict(), use z.strictObject, or add a reviewed exception to ${INPUT_SCHEMA_BASELINE}`
    )
  }
  return errors
}

/** Summarize scan results for the CLI report. */
export function summarizeInputSchemas(findings) {
  const nonStrict = findings.filter((finding) => !finding.strict)
  return {
    inputSchemas: findings.length,
    strict: findings.length - nonStrict.length,
    nonStrict: nonStrict.length,
  }
}
