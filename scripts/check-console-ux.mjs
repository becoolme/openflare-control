#!/usr/bin/env node
/**
 * Shrink-only console UX consistency gate.
 *
 * Static checks for UX problems that keep coming back in console reviews. Each
 * rule counts findings per file; counts are compared with the committed
 * baseline (scripts/console-ux-baseline.json) and must match it exactly: fix
 * the code or regenerate the baseline after a reduction, never raise a count
 * or add a new-file entry.
 *
 * Rules (sources are apps/console/app/**):
 *  - raw-error-text       a caught error's `.message` / `String(err)` is used,
 *                         which shows English server text and the errorId to
 *                         users. Use the shared error formatter instead.
 *  - locale-format        toLocale*String() / new Intl.*() without a locale, or
 *                         pinned to 'en-US', so dates and numbers ignore the
 *                         console language.
 *  - inline-danger-style  `var(--err)` painted through a style attribute on a
 *                         control instead of the shared danger variant.
 *  - raw-enum-text        a template prints `x.status`/`state`/`kind`/`phase`/
 *                         `severity`/`outcome` directly instead of a label.
 *  - script-copy          a sentence-shaped string literal in utils/ or
 *                         composables/ (the template i18n guard does not see
 *                         these) that should be a catalog key.
 *  - zh-term              a zh-CN/zh-TW catalog value keeps an untranslated
 *                         internal term (cell, plane, node, rollout, ...).
 *  - operator-hint        an en catalog value or template tells the console user
 *                         to set an env var, run an install script or touch the
 *                         server.
 *  - catalog-plural       an en catalog value fakes a plural with "(s)".
 *
 * Suppress an intentional case with an adjacent comment
 * `ux-lint-ignore: <rule> <reason>` on the same or the preceding nonblank line.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, '..')
const DEFAULT_BASELINE = join(SCRIPT_DIR, 'console-ux-baseline.json')

export const RULES = [
  'raw-error-text',
  'locale-format',
  'inline-danger-style',
  'raw-enum-text',
  'script-copy',
  'zh-term',
  'operator-hint',
  'catalog-plural',
]

/** Files that are allowed to read raw error text because they format it. */
const RAW_ERROR_ALLOW = new Set(['composables/useConsoleApi.ts', 'utils/errorText.ts'])

const ERROR_VAR = '(?:e|err|error|ex|cause|reason|caught)'
const RAW_ERROR_RE = new RegExp(
  `\\b${ERROR_VAR}\\??\\.message\\b|\\bString\\(\\s*${ERROR_VAR}\\s*\\)`,
  'g'
)
const LOCALE_RE =
  /\.toLocale(?:String|DateString|TimeString)\(\s*(?:\)|undefined\b|['"]en-US['"])|\bnew\s+Intl\.[A-Za-z]+\(\s*(?:\)|undefined\b|\{|['"]en-US['"])/g
const DANGER_STYLE_RE = /:?style="[^"]*\bbackground(?:-color)?\s*:\s*var\(--err\)[^"]*"/g
const RAW_ENUM_RE =
  /\{\{\s*[A-Za-z_$][\w$]*(?:\??\.[\w$]+)*\??\.(?:status|state|kind|phase|severity|outcome)\s*\}\}/g
const SENTENCE_RE = /^[A-Z][a-z]+(?:[ ,'\u2019-]+[A-Za-z]+){2,}/
const ZH_TERM_RE = /\b(?:cells?|plane|nodes?|rollouts?|publications?|tenant)\b/gi
const OPERATOR_RE =
  /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?:=\S*)?\b|\binstall\.sh\b|\bscripts\/[\w.-]+\.sh\b|\bdocker(?:\s+compose)?\b|\bsystemctl\b|\b(?:server's|the)\s+\.env\b|\brecreate the [\w-]+ container\b/g
const PLURAL_RE = /\b[a-z]+\(s\)/g
const TEMPLATE_OPERATOR_RE =
  /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+=[\w.-]*|\binstall\.sh\b|\bscripts\/[\w.-]+\.sh\b/g

const IGNORE_RE = /ux-lint-ignore\s*:\s*([\w-]+)/

function parseArgs(argv) {
  const out = { root: REPO_ROOT, baseline: null, write: false, report: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') continue
    if (arg === '--write') out.write = true
    else if (arg === '--report') out.report = true
    else if (arg === '--root' && argv[i + 1]) out.root = resolve(argv[++i])
    else if (arg === '--baseline' && argv[i + 1]) out.baseline = resolve(argv[++i])
    else if (arg === '--help' || arg === '-h') out.help = true
  }
  if (!out.baseline && out.root === REPO_ROOT) out.baseline = DEFAULT_BASELINE
  return out
}

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walk(path)
    return [path]
  })
}

function lineStarts(source) {
  const starts = [0]
  for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) starts.push(i + 1)
  return starts
}

function lineAt(starts, index) {
  let low = 0
  let high = starts.length - 1
  while (low <= high) {
    const mid = (low + high) >> 1
    if (starts[mid] <= index) low = mid + 1
    else high = mid - 1
  }
  return high + 1
}

function ignored(lines, line, rule) {
  const check = (text) => {
    const m = IGNORE_RE.exec(text ?? '')
    return Boolean(m && (m[1] === rule || m[1] === 'all'))
  }
  if (check(lines[line - 1])) return true
  for (let i = line - 2; i >= 0; i--) {
    if (!lines[i].trim()) continue
    return check(lines[i])
  }
  return false
}

function blockRange(source, tag) {
  const open = new RegExp(`^<${tag}(?:\\s[^>]*)?>`, 'im').exec(source)
  if (!open) return null
  const start = open.index + open[0].length
  const end =
    tag === 'template' ? source.lastIndexOf(`</${tag}>`) : source.indexOf(`</${tag}>`, start)
  return end > start ? [start, end] : null
}

/** Blank out comments and <style> blocks so they never match, keeping offsets. */
function maskNonCode(source, isVue) {
  let masked = source.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '))
  masked = masked.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
  masked = masked.replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (m, p) => p + ' '.repeat(m.length - p.length))
  if (isVue) {
    masked = masked.replace(/<style[\s\S]*?<\/style>/g, (m) => m.replace(/[^\n]/g, ' '))
  }
  return masked
}

function collect(
  re,
  text,
  offset,
  starts,
  lines,
  rule,
  findings,
  accept = (match) => Boolean(match)
) {
  re.lastIndex = 0
  let m
  while ((m = re.exec(text))) {
    if (!accept(m)) continue
    const line = lineAt(starts, offset + m.index)
    if (ignored(lines, line, rule)) continue
    findings.push({ rule, line, value: m[0].replace(/\s+/g, ' ').slice(0, 120) })
  }
}

function scanSource(rel, source) {
  const isVue = rel.endsWith('.vue')
  const findings = []
  const starts = lineStarts(source)
  const lines = source.split('\n')
  const code = maskNonCode(source, isVue)

  if (!RAW_ERROR_ALLOW.has(rel)) {
    collect(RAW_ERROR_RE, code, 0, starts, lines, 'raw-error-text', findings)
  }
  collect(LOCALE_RE, code, 0, starts, lines, 'locale-format', findings)

  if (isVue) {
    const tpl = blockRange(code, 'template')
    if (tpl) {
      const text = code.slice(tpl[0], tpl[1])
      collect(DANGER_STYLE_RE, text, tpl[0], starts, lines, 'inline-danger-style', findings)
      collect(RAW_ENUM_RE, text, tpl[0], starts, lines, 'raw-enum-text', findings)
      collect(TEMPLATE_OPERATOR_RE, text, tpl[0], starts, lines, 'operator-hint', findings)
    }
  }

  if (!isVue && /^(utils|composables)\//.test(rel)) {
    const literal = /(['"`])((?:(?!\1)[^\\\n]|\\.)*)\1/g
    collect(literal, code, 0, starts, lines, 'script-copy', findings, (m) => {
      if (!SENTENCE_RE.test(m[2])) return false
      const before = code.slice(Math.max(0, m.index - 120), m.index)
      // Keys, imports, logs and thrown developer errors are not user copy.
      if (/\b(?:t|translate|import|from|require)\(\s*$|\bfrom\s+$/.test(before)) return false
      if (/console\.\w+\(\s*$/.test(before)) return false
      // t ? t(key) : fallback helpers: the catalog key is the copy.
      if (/['"][\w-]+\.[\w.-]+['"]\s*,\s*$/.test(before)) return false
      return true
    })
  }
  return findings
}

/** Parse `'key': 'value'` entries (values may be concatenated across lines). */
export function catalogEntries(source) {
  const entries = []
  const starts = lineStarts(source)
  const re =
    /^\s*(['"])([\w.-]+)\1\s*:\s*((?:(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`[^`]*`)\s*\+?\s*)+)[,\n]/gm
  let m
  while ((m = re.exec(source))) {
    const parts = [...m[3].matchAll(/'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`([^`]*)`/g)]
    const value = parts.map((p) => p[1] ?? p[2] ?? p[3] ?? '').join('')
    entries.push({ key: m[2], value, line: lineAt(starts, m.index + m[0].search(/\S/)) })
  }
  return entries
}

function stripPlaceholders(value) {
  return value
    .replace(/\{[\w.]+\}/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/<code>.*?<\/code>/g, ' ')
}

function scanCatalog(rel, source) {
  const findings = []
  const lines = source.split('\n')
  const lang = rel.replace(/^locales\//, '').replace(/\.ts$/, '')
  for (const entry of catalogEntries(source)) {
    const check = (rule, re, text) => {
      re.lastIndex = 0
      let m
      while ((m = re.exec(text))) {
        if (ignored(lines, entry.line, rule)) return
        findings.push({ rule, line: entry.line, value: `${entry.key}: ${m[0]}` })
      }
    }
    if (lang === 'zh-CN' || lang === 'zh-TW') {
      check('zh-term', ZH_TERM_RE, stripPlaceholders(entry.value))
    }
    if (lang === 'en') {
      check('operator-hint', OPERATOR_RE, entry.value.replace(/\{[\w.]+\}/g, ' '))
      check('catalog-plural', PLURAL_RE, entry.value)
    }
  }
  return findings
}

export function scan(appRoot) {
  const results = new Map()
  for (const file of walk(appRoot)) {
    if (!/\.(vue|ts)$/.test(file) || /\.(test|spec)\.ts$/.test(file) || file.endsWith('.d.ts')) {
      continue
    }
    const rel = relative(appRoot, file).split(sep).join('/')
    const source = readFileSync(file, 'utf8')
    const findings = rel.startsWith('locales/') ? scanCatalog(rel, source) : scanSource(rel, source)
    if (!findings.length) continue
    const counts = {}
    for (const f of findings) counts[f.rule] = (counts[f.rule] ?? 0) + 1
    results.set(rel, { counts, findings })
  }
  return results
}

function loadBaseline(path) {
  if (!path) return {}
  try {
    const body = JSON.parse(readFileSync(path, 'utf8'))
    if (body.schemaVersion !== 1 || typeof body.files !== 'object') {
      throw new Error('unexpected schema')
    }
    return body.files
  } catch (error) {
    console.error(`Could not read console UX baseline ${path}: ${error.message}`)
    process.exit(2)
  }
}

function writeBaseline(path, results) {
  const files = {}
  for (const [rel, result] of [...results.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    files[rel] = Object.fromEntries(
      RULES.filter((rule) => result.counts[rule]).map((rule) => [rule, result.counts[rule]])
    )
  }
  const body = {
    schemaVersion: 1,
    purpose:
      'Shrink-only console UX baseline: per-file counts for each rule in scripts/check-console-ux.mjs. Do not add entries or raise counts. After fixing findings, or exempting one with an adjacent `ux-lint-ignore: <rule> <reason>`, regenerate with `node scripts/check-console-ux.mjs --write`. Files absent here have zero tolerance.',
    files,
  }
  writeFileSync(path, `${JSON.stringify(body, null, 2)}\n`)
}

function totals(results) {
  const sum = Object.fromEntries(RULES.map((rule) => [rule, 0]))
  for (const result of results.values()) {
    for (const rule of RULES) sum[rule] += result.counts[rule] ?? 0
  }
  return sum
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(
      `Usage: node scripts/check-console-ux.mjs [--write] [--report] [--root DIR] [--baseline FILE]`
    )
    return
  }
  const appRoot = join(args.root, 'apps/console/app')
  const results = scan(appRoot)

  if (args.report) {
    for (const rule of RULES) {
      const rows = [...results.entries()].flatMap(([rel, r]) =>
        r.findings
          .filter((f) => f.rule === rule)
          .map((f) => `  apps/console/app/${rel}:${f.line}: ${f.value}`)
      )
      console.log(`${rule}: ${rows.length}`)
      for (const row of rows) console.log(row)
    }
    return
  }
  if (args.write) {
    writeBaseline(args.baseline ?? DEFAULT_BASELINE, results)
    console.log(`Wrote console UX baseline for ${results.size} file(s).`)
    return
  }

  const baseline = loadBaseline(args.baseline)
  const increased = []
  const reduced = []
  const rels = new Set([...results.keys(), ...Object.keys(baseline)])
  for (const rel of [...rels].sort()) {
    const counts = results.get(rel)?.counts ?? {}
    const expected = baseline[rel] ?? {}
    for (const rule of RULES) {
      const got = counts[rule] ?? 0
      const want = expected[rule] ?? 0
      if (got > want) {
        increased.push(`${rel}: ${rule} ${got} > baseline ${want}`)
        const extra = results
          .get(rel)
          .findings.filter((f) => f.rule === rule)
          .slice(want)
        for (const f of extra.slice(0, 10)) {
          increased.push(`    apps/console/app/${rel}:${f.line}: ${f.value}`)
        }
      } else if (got < want) {
        reduced.push(`${rel}: ${rule} ${got} < baseline ${want}`)
      }
    }
  }
  if (!increased.length && !reduced.length) {
    const sum = totals(results)
    console.log(
      `Console UX guard passed: ${Object.entries(sum)
        .map(([rule, n]) => `${rule}=${n}`)
        .join(' ')}`
    )
    return
  }
  if (increased.length) {
    console.error('New console UX findings exceed the shrink-only baseline:')
    for (const line of increased) console.error(`  ${line}`)
    console.error(
      'Fix them (see the rule list at the top of scripts/check-console-ux.mjs) or add an adjacent `ux-lint-ignore: <rule> <reason>`.'
    )
  }
  if (reduced.length) {
    console.error('The console UX baseline is stale after reductions:')
    for (const line of reduced) console.error(`  ${line}`)
    console.error('Regenerate it with: node scripts/check-console-ux.mjs --write')
  }
  process.exit(1)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
