#!/usr/bin/env node
/**
 * Shrink-only console localization gate.
 *
 * The scanner flags template copy that is visible to users but bypasses
 * useI18n(): text nodes and visible attributes containing at least two
 * space-separated alphabetic words, string literals with the same shape in
 * template interpolations. Single technical tokens are not copy and are
 * intentionally exempt.
 *
 * Intentional protocol or format literals can be suppressed with an adjacent
 * `i18n-ignore: <reason>` comment on the same or immediately preceding
 * nonblank line; on a variable declaration it covers that constant's nested
 * technical literals. Counts are compared with the committed per-file
 * baseline and must match it exactly: fix copy or regenerate the baseline
 * after a reduction, never raise a count or add a new-file entry.
 *
 * Browser-native confirm/alert/prompt calls are forbidden outright in Vue and
 * TypeScript sources (use UiDialog instead), independent of the template-copy
 * baseline.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
let tsModule
/** Load the parser only for utility scans; Vue-only lint-staged runs stay cheap. */
function ts() {
  tsModule ??= require('typescript')
  return tsModule
}

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, '..')
const DEFAULT_BASELINE = join(SCRIPT_DIR, 'console-i18n-baseline.json')
const KINDS = ['template', 'utility']
const VISIBLE_ATTRS = ['aria-label', 'placeholder', 'title', 'alt', 'label']
const IGNORE_RE = /i18n-ignore\s*:\s*\S/
const WORD = "[A-Za-z]+(?:['’-][A-Za-z]+)*"
const SENTENCE_RE = new RegExp(`${WORD}\\s+${WORD}`)

function parseArgs(argv) {
  const result = {
    root: REPO_ROOT,
    baseline: null,
    write: false,
    files: [],
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') continue
    if (arg === '--write') {
      result.write = true
    } else if (arg === '--root' && argv[i + 1]) {
      result.root = resolve(argv[++i])
    } else if (arg.startsWith('--root=')) {
      result.root = resolve(arg.slice('--root='.length))
    } else if (arg === '--baseline' && argv[i + 1]) {
      result.baseline = resolve(argv[++i])
    } else if (arg.startsWith('--baseline=')) {
      result.baseline = resolve(arg.slice('--baseline='.length))
    } else if (arg === '--help' || arg === '-h') {
      result.help = true
    } else {
      result.files.push(arg)
    }
  }
  result.customRoot = result.root !== REPO_ROOT
  if (!result.baseline && !result.customRoot) result.baseline = DEFAULT_BASELINE
  return result
}

function usage() {
  console.log(`Usage: node scripts/check-console-i18n.mjs [--write] [--root DIR] [--baseline FILE] [source-files...]

Without file arguments, scan every apps/console/app/**/*.vue file and every
apps/console/app/utils/**/*.ts file, enforce the complete baseline, and scan
every Vue/TypeScript source for browser-native dialogs. lint-staged passes
changed files as positional arguments; those files are checked against their
own baseline entries only.`)
}

function extractTemplate(source) {
  const open = /^<template(?:\s[^>]*)?>/im.exec(source)
  if (!open || open.index === undefined) return { text: '', offset: 0 }
  const start = open.index + open[0].length
  const end = source.lastIndexOf('</template>')
  if (end < start) return { text: '', offset: 0 }
  return { text: source.slice(start, end), offset: start }
}

function lineStarts(source) {
  const starts = [0]
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

function lineAt(starts, index) {
  let low = 0
  let high = starts.length - 1
  while (low <= high) {
    const middle = (low + high) >> 1
    if (starts[middle] <= index) low = middle + 1
    else high = middle - 1
  }
  return high + 1
}

function hasAdjacentIgnore(source, index) {
  const before = source.slice(0, index)
  const lines = before.split('\n')
  if (IGNORE_RE.test(lines[lines.length - 1])) return true
  for (let i = lines.length - 2; i >= 0; i--) {
    if (!lines[i].trim()) continue
    return IGNORE_RE.test(lines[i])
  }
  return false
}

function sentenceLike(value) {
  return SENTENCE_RE.test(value.replace(/\s+/g, ' '))
}

function consumeTag(template, start) {
  let quote = null
  let escaped = false
  for (let i = start + 1; i < template.length; i++) {
    const char = template[i]
    if (quote) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
    } else if (char === '>') {
      return { raw: template.slice(start, i + 1), end: i + 1 }
    }
  }
  return { raw: template.slice(start), end: template.length }
}

function isTagStart(template, index) {
  if (template[index] !== '<') return false
  const next = template[index + 1]
  return Boolean(next && /[A-Za-z/!?]/.test(next))
}

function consumeMustache(template, start) {
  let quote = null
  let escaped = false
  let depth = 0
  for (let i = start + 2; i < template.length; i++) {
    const char = template[i]
    if (quote) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char
      continue
    }
    if (char === '{') {
      depth++
      continue
    }
    if (char === '}') {
      if (depth > 0) {
        depth--
      } else if (template[i + 1] === '}') {
        return { expression: template.slice(start + 2, i), end: i + 2 }
      }
    }
  }
  return { expression: template.slice(start + 2), end: template.length }
}

function stringLiterals(expression, baseIndex = 0) {
  const literals = []
  for (let i = 0; i < expression.length; i++) {
    const quote = expression[i]
    if (quote !== '"' && quote !== "'" && quote !== '`') continue
    let value = ''
    let escaped = false
    let end = i + 1
    for (; end < expression.length; end++) {
      const char = expression[end]
      if (escaped) {
        value += char
        escaped = false
      } else if (char === '\\') {
        escaped = true
      } else if (char === quote) {
        break
      } else {
        value += char
      }
    }
    if (end < expression.length) {
      literals.push({ value, index: baseIndex + i })
      i = end
    }
  }
  return literals
}

function visibleAttribute(name) {
  const lower = name.toLowerCase()
  for (const attr of VISIBLE_ATTRS) {
    if (lower === attr) return { attr, bound: false }
    if (lower === `:${attr}` || lower === `v-bind:${attr}`) return { attr, bound: true }
  }
  return null
}

function scanAttributes(tag, tagIndex, findings, addFinding) {
  const nameMatch = /^<\s*([A-Za-z][\w:.-]*)/.exec(tag)
  if (!nameMatch) return
  const attrRe = /([^\s=<>/]+)(?:\s*=\s*("[^"]*"|'[^']*'))?/g
  attrRe.lastIndex = nameMatch[0].length
  for (const match of tag.matchAll(attrRe)) {
    const visible = visibleAttribute(match[1])
    if (!visible || match[2] === undefined) continue
    const rawValue = match[2].slice(1, -1)
    if (visible.bound) {
      for (const literal of stringLiterals(rawValue, tagIndex + match.index)) {
        if (sentenceLike(literal.value))
          addFinding(findings, {
            kind: 'template',
            sortIndex: tagIndex + match.index,
            value: `${visible.attr} expression "${literal.value}"`,
          })
      }
    } else if (sentenceLike(rawValue)) {
      addFinding(findings, {
        kind: 'template',
        sortIndex: tagIndex + match.index,
        value: `${visible.attr}="${rawValue.replace(/\s+/g, ' ').trim()}"`,
      })
    }
  }
}

function scanTemplate(source, addFinding) {
  const findings = []
  const { text: template, offset } = extractTemplate(source)
  if (!template) return findings
  let i = 0
  while (i < template.length) {
    if (template.startsWith('<!--', i)) {
      const end = template.indexOf('-->', i + 4)
      i = end === -1 ? template.length : end + 3
      continue
    }
    if (isTagStart(template, i)) {
      const tag = consumeTag(template, i)
      if (!/^<\s*[/!?]/.test(tag.raw)) scanAttributes(tag.raw, offset + i, findings, addFinding)
      i = tag.end
      continue
    }

    const textIndex = offset + i
    let firstWordIndex = null
    let staticText = ''
    while (i < template.length && !isTagStart(template, i) && !template.startsWith('<!--', i)) {
      if (template.startsWith('{{', i)) {
        const mustache = consumeMustache(template, i)
        for (const literal of stringLiterals(mustache.expression, offset + i + 2)) {
          if (sentenceLike(literal.value))
            addFinding(findings, {
              kind: 'template',
              sortIndex: literal.index,
              value: `interpolation literal "${literal.value.replace(/\s+/g, ' ').trim()}"`,
            })
        }
        staticText += ' '
        i = mustache.end
      } else {
        if (firstWordIndex === null && /[A-Za-z]/.test(template[i])) firstWordIndex = offset + i
        staticText += template[i]
        i++
      }
    }
    const normalized = staticText.replace(/\s+/g, ' ').trim()
    if (sentenceLike(normalized)) {
      addFinding(findings, {
        kind: 'template',
        sortIndex: firstWordIndex ?? textIndex,
        value: `text "${normalized}"`,
      })
    }
  }
  return findings
}

function blankRange(chars, start, end) {
  for (let i = start; i < end; i++) if (chars[i] !== '\n') chars[i] = ' '
}

function maskJsComments(chars, source, bodyStart, bodyEnd) {
  let i = bodyStart
  let quote = ''
  while (i < bodyEnd) {
    const ch = source[i]
    const next = source[i + 1]
    if (quote) {
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === quote) quote = ''
      i++
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      i++
      continue
    }
    if (ch === '/' && next === '/') {
      const start = i
      while (i < bodyEnd && source[i] !== '\n') i++
      blankRange(chars, start, i)
      continue
    }
    if (ch === '/' && next === '*') {
      const start = i
      i += 2
      while (i < bodyEnd && !(source[i] === '*' && source[i + 1] === '/')) i++
      i = Math.min(bodyEnd, i + 2)
      blankRange(chars, start, i)
      continue
    }
    i++
  }
}

/** Blank JS/TS and HTML comments while preserving offsets and newlines. */
function maskComments(source, markup) {
  const chars = source.split('')
  if (!markup) {
    maskJsComments(chars, source, 0, source.length)
    return chars.join('')
  }
  for (const match of source.matchAll(/<!--[\s\S]*?-->/g))
    blankRange(chars, match.index ?? 0, (match.index ?? 0) + match[0].length)
  for (const block of source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) {
    const bodyStart = (block.index ?? 0) + block[0].indexOf('>') + 1
    maskJsComments(chars, source, bodyStart, bodyStart + block[1].length)
  }
  return chars.join('')
}

const BROWSER_DIALOG_PATTERNS = [
  /\b(?:window|globalThis|self)\s*(?:\?\s*)?\.\s*(?:confirm|alert|prompt)\b/g,
  /\b(?:window|globalThis|self)\s*\[\s*['"`](?:confirm|alert|prompt)['"`]\s*\]/g,
  /(?<![\w$.])(?:confirm|alert|prompt)\s*(?:\?\s*\.)?\s*\(/g,
]

function lineAtIndex(source, index) {
  let line = 1
  for (let i = 0; i < index && i < source.length; i++) {
    if (source.charCodeAt(i) === 10) line++
  }
  return line
}

export function findBrowserDialogCalls(source, markup = false) {
  const masked = maskComments(source, markup)
  const found = new Map()
  for (const pattern of BROWSER_DIALOG_PATTERNS) {
    for (const match of masked.matchAll(pattern)) {
      const index = match.index ?? 0
      if (found.has(index)) continue
      found.set(index, { index, line: lineAtIndex(source, index), text: match[0] })
    }
  }
  return [...found.values()].sort((a, b) => a.index - b.index)
}

export function scanVueSource(source) {
  const starts = lineStarts(source)
  const findings = []
  const addFinding = (list, finding) => {
    if (hasAdjacentIgnore(source, finding.sortIndex)) return
    list.push({
      ...finding,
      line: lineAt(starts, finding.sortIndex),
    })
  }
  findings.push(...scanTemplate(source, addFinding))
  return findings.sort((a, b) => a.sortIndex - b.sortIndex)
}

function isNonCopyStringPosition(node) {
  const parent = node.parent
  if (!parent) return false
  if (
    (ts().isImportDeclaration(parent) || ts().isExportDeclaration(parent)) &&
    parent.moduleSpecifier === node
  )
    return true
  if (ts().isExternalModuleReference(parent) && parent.expression === node) return true
  if (
    (ts().isPropertyAssignment(parent) ||
      ts().isPropertySignature(parent) ||
      ts().isPropertyDeclaration(parent) ||
      ts().isEnumMember(parent)) &&
    parent.name === node
  )
    return true
  if (ts().isComputedPropertyName(parent)) return true
  if (ts().isLiteralTypeNode(parent)) return true
  return false
}

function templateExpressionText(node) {
  let text = node.head.text
  for (const span of node.templateSpans) text += ` ${span.literal.text}`
  return text
}

/** Syntax payloads rather than prose: markup/SVG fragments, SQL and shell or
 * source snippets are not translatable copy even when they contain words. */
function technicalLiteral(value) {
  const normalized = value.trim()
  if (/<\/?[a-z][^>]*>/i.test(normalized)) return true
  if (/^(?:INSERT|SELECT|UPDATE|DELETE|CREATE|PRAGMA)\b/.test(normalized)) return true
  if (/^(?:curl\s|import\s*[{a-zA-Z])/i.test(normalized)) return true
  if (/^-{5}(?:BEGIN|END) [A-Z ]+-{5}$/.test(normalized)) return true
  return false
}

/**
 * Literal copy in utility modules. TypeScript's parser keeps comments,
 * type-only literals, import paths and object keys out of the findings; the
 * same two-word sentence shape as the template scanner keeps technical
 * tokens exempt. Intentional protocol or documentation strings can carry an
 * adjacent i18n-ignore reason, either at the literal or on the enclosing
 * variable declaration for a constant table of technical values.
 */
function hasUtilityIgnore(source, node, sourceFile) {
  if (hasAdjacentIgnore(source, node.getStart(sourceFile))) return true
  let current = node.parent
  while (current) {
    if (ts().isVariableStatement(current))
      return hasAdjacentIgnore(source, current.getStart(sourceFile))
    if (ts().isFunctionLike(current)) return false
    current = current.parent
  }
  return false
}

export function scanUtilitySource(source, fileName = 'utility.ts') {
  const starts = lineStarts(source)
  const sourceFile = ts().createSourceFile(
    fileName,
    source,
    ts().ScriptTarget.Latest,
    true,
    ts().ScriptKind.TS
  )
  const findings = []
  const add = (node, value) => {
    if (!sentenceLike(value) || technicalLiteral(value)) return
    const sortIndex = node.getStart(sourceFile)
    if (hasUtilityIgnore(source, node, sourceFile)) return
    findings.push({
      kind: 'utility',
      sortIndex,
      line: lineAt(starts, sortIndex),
      value: `literal "${value.replace(/\s+/g, ' ').trim()}"`,
    })
  }
  const visit = (node) => {
    if (ts().isStringLiteral(node) && !isNonCopyStringPosition(node)) add(node, node.text)
    else if (ts().isNoSubstitutionTemplateLiteral(node) && !isNonCopyStringPosition(node))
      add(node, node.text)
    else if (ts().isTemplateExpression(node) && !isNonCopyStringPosition(node))
      add(node, templateExpressionText(node))
    node.forEachChild(visit)
  }
  visit(sourceFile)
  return findings.sort((a, b) => a.sortIndex - b.sortIndex)
}

function countByKind(findings) {
  const counts = Object.fromEntries(KINDS.map((kind) => [kind, 0]))
  for (const finding of findings) counts[finding.kind]++
  return counts
}

function normalizeBaselineEntry(value, file) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`baseline entry for ${file} must be an object`)
  }
  const counts = {}
  for (const kind of KINDS) {
    const count = value[kind] ?? 0
    if (!Number.isInteger(count) || count < 0)
      throw new Error(`baseline entry for ${file}.${kind} must be a non-negative integer`)
    counts[kind] = count
  }
  for (const key of Object.keys(value)) {
    if (!KINDS.includes(key)) throw new Error(`baseline entry for ${file} has unknown kind ${key}`)
  }
  return counts
}

function loadBaseline(path) {
  if (!path) return { files: {}, errors: [] }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || !parsed.files || typeof parsed.files !== 'object')
      return { files: {}, errors: [`${path}: missing files object`] }
    const files = {}
    const errors = []
    for (const [file, entry] of Object.entries(parsed.files)) {
      try {
        files[file] = normalizeBaselineEntry(entry, file)
      } catch (error) {
        errors.push(`${path}: ${error.message}`)
      }
    }
    return { files, errors }
  } catch (error) {
    if (error.code === 'ENOENT') return { files: {}, errors: [`baseline not found: ${path}`] }
    return { files: {}, errors: [`could not read ${path}: ${error.message}`] }
  }
}

function vueFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...vueFiles(path))
    else if (entry.isFile() && entry.name.endsWith('.vue')) out.push(path)
  }
  return out.sort()
}

function utilityFiles(appRoot) {
  const utilsRoot = join(appRoot, 'utils')
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(path)
    }
  }
  try {
    walk(utilsRoot)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  return out.sort()
}

function sourceFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...sourceFiles(path))
    else if (entry.isFile() && (entry.name.endsWith('.vue') || entry.name.endsWith('.ts')))
      out.push(path)
  }
  return out.sort()
}

function isUtilityTypeScript(rel) {
  return rel.startsWith('utils/') && rel.endsWith('.ts')
}

function scanFiles(files, appRoot) {
  const results = new Map()
  for (const file of files) {
    const rel = relative(appRoot, file).split(sep).join('/')
    if (rel.startsWith('locales/')) continue
    const source = readFileSync(file, 'utf8')
    const findings = file.endsWith('.vue')
      ? scanVueSource(source)
      : isUtilityTypeScript(rel)
        ? scanUtilitySource(source, rel)
        : []
    results.set(rel, {
      file,
      findings,
      counts: countByKind(findings),
    })
  }
  return results
}

function writeBaseline(path, results) {
  const entries = {}
  for (const [rel, result] of [...results.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (KINDS.some((kind) => result.counts[kind])) entries[rel] = result.counts
  }
  const body = {
    schemaVersion: 1,
    purpose:
      'Shrink-only console localization baseline. Counts are per file: template is raw user-visible template copy and utility is raw user-visible copy in apps/console/app/utils TypeScript modules. Do not add entries or raise counts. When copy is migrated or intentionally exempted with an adjacent or declaration-level i18n-ignore reason, regenerate this file with `node scripts/check-console-i18n.mjs --write`. Files absent here have zero tolerance. Browser-native confirm/alert/prompt calls are forbidden outright and are not baselined.',
    files: entries,
  }
  writeFileSync(path, `${JSON.stringify(body, null, 2)}\n`)
}

function scanBrowserDialogs(files, appRoot) {
  const calls = []
  for (const file of files) {
    const rel = relative(appRoot, file).split(sep).join('/')
    if (rel.startsWith('locales/')) continue
    const source = readFileSync(file, 'utf8')
    for (const finding of findBrowserDialogCalls(source, file.endsWith('.vue'))) {
      calls.push({
        rel,
        line: finding.line,
        text: finding.text.trim(),
      })
    }
  }
  return calls
}

const CHINESE_CATALOGS = ['zh-CN.ts', 'zh-TW.ts']
const LOCALE_GLOSSARY_BANS = [
  { term: 'cell', pattern: /\bcell\b/i },
  { term: 'plane', pattern: /\bplane\b/i },
  { term: 'node', pattern: /\bnode\b/i },
  { term: '\u670d\u52a1\u5668', pattern: /\u670d\u52a1\u5668/ },
  { term: '\u4f3a\u670d\u5668', pattern: /\u4f3a\u670d\u5668/ },
  { term: '\u8282\u70b9', pattern: /\u8282\u70b9/ },
  { term: '\u7bc0\u9ede', pattern: /\u7bc0\u9ede/ },
  { term: '\u5de5\u4f5c\u533a', pattern: /\u5de5\u4f5c\u533a/ },
  { term: '\u5de5\u4f5c\u5340', pattern: /\u5de5\u4f5c\u5340/ },
]

function localeEntries(source) {
  const entries = []
  const re =
    /(^|\n)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)")[ \t]*:[ \t]*(?:\n[ \t]*)?(?:'((?:\\'|\\.|[^'\\])*)'|"((?:\\"|\\.|[^"\\])*)")/g
  let match
  while ((match = re.exec(source))) {
    const line = source.slice(0, match.index + match[1].length).split('\n').length
    const key = match[2] ?? match[3]
    const value = (match[4] ?? match[5]).replace(/\\'/g, "'").replace(/\\"/g, '"')
    entries.push({ key, value, line })
  }
  return entries
}

function scanLocaleTerms(root) {
  const localesDir = join(root, 'apps/console/app/locales')
  const findings = []
  for (const file of CHINESE_CATALOGS) {
    const path = join(localesDir, file)
    let source
    try {
      source = readFileSync(path, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    for (const entry of localeEntries(source)) {
      // Placeholders and product names are technical identifiers, not prose.
      const prose = entry.value.replace(/\{\w+\}/g, ' ').replace(/\bNode\.js\b/gi, ' ')
      for (const ban of LOCALE_GLOSSARY_BANS) {
        if (ban.pattern.test(prose)) {
          findings.push({
            file: `apps/console/app/locales/${file}`,
            line: entry.line,
            key: entry.key,
            term: ban.term,
            value: entry.value,
          })
        }
      }
    }
  }
  return findings
}

function formatFinding(rel, finding) {
  return `apps/console/app/${rel}:${finding.line}: ${finding.value}`
}

function compareWithBaseline(results, baselineFiles, fullScan) {
  const increased = []
  const reduced = []
  const zero = Object.fromEntries(KINDS.map((kind) => [kind, 0]))
  for (const [rel, result] of [...results.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const expected = baselineFiles[rel] ?? zero
    for (const kind of KINDS) {
      if (result.counts[kind] > expected[kind]) {
        increased.push(
          `${rel}: ${kind} count ${result.counts[kind]} exceeds baseline ${expected[kind]}`
        )
      } else if (result.counts[kind] < expected[kind]) {
        reduced.push(
          `${rel}: ${kind} count ${result.counts[kind]} is below baseline ${expected[kind]}`
        )
      }
    }
  }
  const stale = []
  if (fullScan) {
    for (const [rel, expected] of Object.entries(baselineFiles)) {
      const result = results.get(rel)
      if (!result || KINDS.every((kind) => result.counts[kind] < expected[kind])) {
        if (!result) stale.push(`${rel}: baseline entry has no matching source file`)
      }
    }
  }
  return { increased, reduced, stale }
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    usage()
    return
  }
  if (args.write && args.files.length) {
    console.error(
      '--write regenerates the complete baseline and cannot be combined with file arguments'
    )
    process.exit(2)
  }
  const appRoot = join(args.root, 'apps/console/app')
  if (!args.write) {
    let localeFindings
    try {
      localeFindings = scanLocaleTerms(args.root)
    } catch (error) {
      console.error(`Could not scan console locale catalogs: ${error.message}`)
      process.exit(2)
    }
    if (localeFindings.length) {
      console.error('Console locale glossary violations:')
      for (const finding of localeFindings) {
        console.error(
          `  ${finding.file}:${finding.line}: ${finding.key}: banned term ${JSON.stringify(finding.term)} in ${JSON.stringify(finding.value)}`
        )
      }
      console.error('Use the glossary in docs/console-i18n.md for Chinese catalog copy.')
      process.exit(1)
    }
  }
  let files
  if (args.files.length) {
    files = args.files
      .map((file) => resolve(process.cwd(), file))
      .filter((file) => {
        if (relative(appRoot, file).startsWith('..')) return false
        if (file.endsWith('.vue')) return true
        const rel = relative(appRoot, file).split(sep).join('/')
        return isUtilityTypeScript(rel)
      })
  } else {
    try {
      files = [...vueFiles(appRoot), ...utilityFiles(appRoot)]
    } catch (error) {
      console.error(`Console source directory not found: ${appRoot}`)
      console.error(String(error))
      process.exit(2)
    }
  }
  let dialogFiles = files
  if (!args.files.length) {
    try {
      dialogFiles = sourceFiles(appRoot)
    } catch (error) {
      console.error(`Console source directory not found: ${appRoot}`)
      console.error(String(error))
      process.exit(2)
    }
  }
  if (!files.length) {
    console.log('Console i18n guard passed: no source files to scan.')
    return
  }

  let results
  try {
    results = scanFiles(files, appRoot)
  } catch (error) {
    console.error(`Could not scan console sources: ${error.message}`)
    process.exit(2)
  }

  if (args.write) {
    writeBaseline(args.baseline ?? DEFAULT_BASELINE, results)
    console.log(`Wrote console i18n baseline for ${results.size} scanned file(s).`)
    return
  }

  let dialogCalls
  try {
    dialogCalls = scanBrowserDialogs(dialogFiles, appRoot)
  } catch (error) {
    console.error(`Could not scan console sources for browser-native dialogs: ${error.message}`)
    process.exit(2)
  }
  if (dialogCalls.length) {
    console.error('Browser-native confirm/alert/prompt calls are forbidden:')
    for (const call of dialogCalls) {
      console.error(
        `  apps/console/app/${call.rel}:${call.line}: ${call.text} (use a UiDialog alert instead)`
      )
    }
    process.exit(1)
  }

  const baseline = loadBaseline(args.baseline)
  if (baseline.errors.length) {
    for (const error of baseline.errors) console.error(error)
    process.exit(1)
  }

  const comparison = compareWithBaseline(results, baseline.files, !args.files.length)
  if (!comparison.increased.length && !comparison.reduced.length && !comparison.stale.length) {
    const templateCount = [...results.values()].reduce(
      (sum, result) => sum + result.counts.template,
      0
    )
    const utilityCount = [...results.values()].reduce(
      (sum, result) => sum + result.counts.utility,
      0
    )
    console.log(
      `Console i18n guard passed: ${results.size} file(s), ${templateCount} baselined template finding(s), ${utilityCount} baselined utility finding(s), 0 browser-native dialog calls.`
    )
    return
  }

  if (comparison.increased.length) {
    console.error('New hard-coded console copy exceeds the shrink-only i18n baseline:')
    for (const line of comparison.increased) console.error(`  ${line}`)
    for (const [rel, result] of [...results.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const expected = baseline.files[rel] ?? Object.fromEntries(KINDS.map((kind) => [kind, 0]))
      const show = result.findings.filter((finding) => {
        const matchingBefore = result.findings.filter(
          (other) => other.kind === finding.kind && other.sortIndex <= finding.sortIndex
        ).length
        return matchingBefore > expected[finding.kind]
      })
      for (const finding of show.slice(0, 20)) console.error(`  ${formatFinding(rel, finding)}`)
    }
    console.error('Move the copy into the locale catalogs or add an adjacent i18n-ignore reason.')
  }
  if (comparison.reduced.length || comparison.stale.length) {
    console.error('The console i18n baseline is stale after reductions:')
    for (const line of [...comparison.reduced, ...comparison.stale]) console.error(`  ${line}`)
    console.error('Regenerate it with: node scripts/check-console-i18n.mjs --write')
  }
  process.exit(1)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
