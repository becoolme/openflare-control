import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

export const CATCH_CLASSES = [
  'rethrows',
  'reports',
  'logs',
  'intentionally-ignored',
  'unclassified',
]
const IGNORE_COMMENT = /(?:\/\/|\/\*)\s*ignore:\s*([^\n*]+)/

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, out)
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full)
  }
  return out.sort()
}

function isFunctionBoundary(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  )
}

function callName(expression) {
  return expression.getText().replaceAll(/\s+/g, '')
}

function analyzeCatchBody(block, sourceFile) {
  let rethrows = false
  let reports = false
  let logs = false
  const visit = (node) => {
    if (node !== block && isFunctionBoundary(node)) return
    if (ts.isThrowStatement(node)) rethrows = true
    if (ts.isCallExpression(node)) {
      const name = callName(node.expression)
      if (/(^|\.)(reportError|errorResponse|respondError)$/.test(name)) reports = true
      if (
        /^console\.(error|warn|info|log)$/.test(name) ||
        /(^|\.)(log|logError|logPlaneEvent)$/.test(name) ||
        /(^|\.)logger\.(error|warn|info|log)$/.test(name)
      ) {
        logs = true
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(block)
  void sourceFile
  if (rethrows) return 'rethrows'
  if (reports) return 'reports'
  if (logs) return 'logs'
  return 'unclassified'
}

function ignoreReason(node, sourceFile) {
  const text = sourceFile.getFullText()
  const pieces = [node.getFullText().slice(0, 600)]
  for (const range of ts.getLeadingCommentRanges(text, node.getFullStart()) ?? []) {
    pieces.push(text.slice(range.pos, range.end))
  }
  for (const piece of pieces) {
    const match = IGNORE_COMMENT.exec(piece)
    if (match && match[1].trim().length >= 3) return match[1].trim()
  }
  return null
}

function hashCatch(node, sourceFile) {
  const normalized = node
    .getText(sourceFile)
    .replaceAll(/\/\/.*|\/\*[\s\S]*?\*\//g, '')
    .replaceAll(/\s+/g, ' ')
    .trim()
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16)
}

function enclosingName(node, sourceFile) {
  let current = node.parent
  while (current) {
    if (isFunctionBoundary(current)) {
      const named = current.name?.getText(sourceFile)
      if (named) return named
      const parent = current.parent
      if (parent && ts.isVariableDeclaration(parent) && parent.name)
        return parent.name.getText(sourceFile)
      if (parent && ts.isPropertyAssignment(parent)) return parent.name.getText(sourceFile)
      return '<anonymous>'
    }
    current = current.parent
  }
  return '<top-level>'
}

export function scanCatches(root) {
  const records = []
  for (const file of walkFiles(root)) {
    const text = readFileSync(file, 'utf8')
    const sourceFile = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS
    )
    const relative = path.posix.normalize(path.relative(root, file).split(path.sep).join('/'))
    const visit = (node) => {
      if (ts.isCatchClause(node)) {
        const ignored = ignoreReason(node, sourceFile)
        const classification = ignored
          ? 'intentionally-ignored'
          : analyzeCatchBody(node.block, sourceFile)
        const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
        records.push({
          file: relative,
          line: position.line + 1,
          column: position.character + 1,
          hash: hashCatch(node, sourceFile),
          enclosing: enclosingName(node, sourceFile),
          classification,
          ...(ignored ? { reason: ignored } : {}),
        })
      }
      ts.forEachChild(node, visit)
    }
    visit(sourceFile)
  }
  const occurrences = new Map()
  for (const record of records) {
    const base = `${record.file}:${record.hash}`
    const occurrence = (occurrences.get(base) ?? 0) + 1
    occurrences.set(base, occurrence)
    record.occurrence = occurrence
    record.fingerprint = `${base}:${occurrence}`
  }
  return records
}

export function baselineEntries(records) {
  return records
    .filter((record) => record.classification === 'unclassified')
    .map(({ file, line, column, hash, enclosing, occurrence, fingerprint }) => ({
      file,
      line,
      column,
      hash,
      enclosing,
      occurrence,
      fingerprint,
    }))
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column)
}

export function readBaseline(file) {
  if (!existsSync(file)) return { schemaVersion: 1, entries: [] }
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.entries)) {
    throw new Error(`invalid catch-audit baseline: ${file}`)
  }
  return parsed
}

export function compareCatchBaseline(records, baseline) {
  const current = new Map(baselineEntries(records).map((entry) => [entry.fingerprint, entry]))
  const old = new Map((baseline.entries ?? []).map((entry) => [entry.fingerprint, entry]))
  return {
    newUnclassified: [...current.values()].filter((entry) => !old.has(entry.fingerprint)),
    staleBaseline: [...old.values()].filter((entry) => !current.has(entry.fingerprint)),
  }
}

export function writeBaseline(file, records) {
  const document = {
    schemaVersion: 1,
    purpose:
      'Accepted pre-existing unclassified plane catch clauses. Remove entries by fixing catches; never grow this baseline.',
    entries: baselineEntries(records),
  }
  writeFileSync(file, `${JSON.stringify(document, null, 2)}\n`)
}

function parseArgs(argv) {
  const opts = { write: false, root: null, baseline: null }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--write') opts.write = true
    else if (arg === '--root') opts.root = argv[++i]
    else if (arg === '--baseline') opts.baseline = argv[++i]
    else throw new Error(`unknown audit-catches argument: ${arg}`)
  }
  return opts
}

export async function main(argv = process.argv.slice(2), io = console) {
  const args = parseArgs(argv)
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const root = path.resolve(args.root ?? path.join(repoRoot, 'apps/plane/src'))
  const baselinePath = path.resolve(
    args.baseline ?? path.join(repoRoot, 'scripts/audit-catches-baseline.json')
  )
  const records = scanCatches(root)
  if (args.write) {
    writeBaseline(baselinePath, records)
    io.log(
      `catch audit: wrote ${baselineEntries(records).length} baseline entries to ${path.relative(repoRoot, baselinePath)}`
    )
    return 0
  }
  const baseline = readBaseline(baselinePath)
  const { newUnclassified, staleBaseline } = compareCatchBaseline(records, baseline)
  const counts = Object.fromEntries(CATCH_CLASSES.map((name) => [name, 0]))
  for (const record of records) counts[record.classification] += 1
  io.log(
    `catch audit: ${records.length} catches (${CATCH_CLASSES.map((name) => `${name}=${counts[name]}`).join(' ')}); ` +
      `baseline=${baseline.entries.length}`
  )
  let failed = false
  for (const entry of newUnclassified) {
    failed = true
    io.error(
      `new unclassified catch ${entry.file}:${entry.line}:${entry.column} in ${entry.enclosing}; ` +
        'rethrow it, report/log it, or add a specific "// ignore: reason" comment'
    )
  }
  for (const entry of staleBaseline) {
    failed = true
    io.error(
      `stale catch-audit baseline entry ${entry.file}:${entry.line}:${entry.column}; ` +
        'the catch was fixed or moved, so regenerate the smaller baseline'
    )
  }
  return failed ? 1 : 0
}
