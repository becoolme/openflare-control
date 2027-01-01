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
 * `--report` lists every finding; `--audit` prints non-gating translation
 * heuristics (inconsistent zh terms, untranslated zh values, term casing).
 *
 * Rules (sources are apps/console/app/**):
 *  - raw-error-text       a caught error's `.message` / `String(err)` is used,
 *                         which shows English server text and the errorId to
 *                         users. Use the shared error formatter instead.
 *  - locale-format        toLocale*String() / new Intl.*() without a locale, or
 *                         pinned to 'en-US', toUTCString(), or an ISO timestamp
 *                         printed in a template, so dates and numbers ignore the
 *                         console language and time zone.
 *  - inline-danger-style  `var(--err)` painted through a style attribute on a
 *                         control instead of the shared danger variant.
 *  - raw-enum-text        a template prints `x.status`/`state`/`kind`/`phase`/
 *                         `severity`/`outcome`/`level`/`trigger` directly
 *                         instead of a label.
 *  - script-copy          a sentence-shaped string literal in utils/ or
 *                         composables/ (the template i18n guard does not see
 *                         these) that should be a catalog key.
 *  - zh-term              a zh-CN/zh-TW catalog value keeps an untranslated
 *                         internal term (cell, plane, node, rollout, ...).
 *  - operator-hint        an en catalog value or template tells the console user
 *                         to set an env var, run an install script or touch the
 *                         server.
 *  - catalog-plural       an en catalog value fakes a plural with "(s)", or code
 *                         builds an English plural with `n === 1 ? '' : 's'`.
 *  - string-concat-copy   translated text is glued to other text with `+`, which
 *                         fixes English word order and spacing in every locale.
 *  - catalog-fragment     an en catalog value starts or ends with whitespace or a
 *                         separator: a sentence fragment meant to be concatenated.
 *  - catalog-typography   "..." instead of "…", or doubled spaces, in a catalog.
 *  - unit-literal         a template prints a unit (`ms`, `s`, `B`, `KB`, `MB`,
 *                         `GB`) as literal text after an interpolation.
 *  - raw-bytes-math       a byte size is converted by hand (`/ 1024`) instead of
 *                         utils/format.ts formatBytes().
 *  - raw-clipboard        navigator.clipboard is called directly instead of
 *                         composables/useCopy.ts (one feedback and failure path).
 *  - index-key            a v-for keys rows by their array index, so editing or
 *                         removing a row reuses the wrong row's DOM and input state.
 *  - a11y-interactive     `href="#"`, or a click handler on a non-interactive
 *                         element without a role and tabindex (no keyboard access).
 *  - raw-interval       setInterval outside composables/useVisiblePolling.ts, so
 *                         the timer keeps running in hidden tabs.
 *  - hardcoded-color      a color, background, fill, stroke or border color is a
 *                         literal hex/rgb instead of a theme variable (breaks
 *                         light/dark themes). `var(--x, #fallback)` is fine.
 *  - zh-spacing           a zh catalog value puts Latin text or digits directly
 *                         against Chinese characters (the catalogs separate them
 *                         with a space).
 *  - zh-glossary          a zh catalog value uses a term variant the glossary
 *                         below rejects, or mixes simplified and traditional
 *                         characters.
 *  - hand-built-layout    a template hand-writes a page header (`.pg-head`, an
 *                         `<h1 style=…>`), a panel header (`.pnl-h`), a card
 *                         title strip (`.ch-h`) or a dialog footer (`.dlg-acts`)
 *                         instead of UiPageHeader, UiPanelHeader, UiCardHeader
 *                         or UiDialogActions (components/ui).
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
  'string-concat-copy',
  'catalog-fragment',
  'catalog-typography',
  'unit-literal',
  'raw-bytes-math',
  'raw-clipboard',
  'index-key',
  'a11y-interactive',
  'raw-interval',
  'hardcoded-color',
  'zh-spacing',
  'zh-glossary',
  'hand-built-layout',
]

/** Files that are allowed to read raw error text because they format it. */
const BYTES_ALLOW = new Set(['utils/format.ts'])
const CLIPBOARD_ALLOW = new Set(['composables/useCopy.ts'])
const INTERVAL_ALLOW = new Set(['composables/useVisiblePolling.ts'])
const RAW_ERROR_ALLOW = new Set(['composables/useConsoleApi.ts', 'utils/errorText.ts'])
/** Header and footer markup that the shared components in components/ui render. */
const HAND_LAYOUT_RE = /\bclass="(?:pg-head|pnl-h|dlg-acts|ch-h)(?=[\s"])|<h1\b[^>]*\sstyle="/g

const ERROR_VAR = '(?:e|err|error|ex|cause|reason|caught)'
const RAW_ERROR_RE = new RegExp(
  `\\b${ERROR_VAR}\\??\\.message\\b|\\bString\\(\\s*${ERROR_VAR}\\s*\\)`,
  'g'
)
const LOCALE_RE =
  /\.toLocale(?:String|DateString|TimeString)\(\s*(?:\)|undefined\b|['"]en-US['"])|\bnew\s+Intl\.[A-Za-z]+\(\s*(?:\)|undefined\b|\{|['"]en-US['"])|\.toUTCString\(\)/g
/** ISO timestamps rendered straight into a template. */
const TEMPLATE_ISO_RE = /\{\{[^}]*\.toISOString\(\)[^}]*\}\}/g
const DANGER_STYLE_RE = /:?style="[^"]*\bbackground(?:-color)?\s*:\s*var\(--err\)[^"]*"/g
const RAW_ENUM_RE =
  /\{\{\s*[A-Za-z_$][\w$]*(?:\??\.[\w$]+)*\??\.(?:status|state|kind|phase|severity|outcome|level|trigger)\s*\}\}/g
const SENTENCE_RE = /^[A-Z][a-z]+(?:[ ,'\u2019-]+[A-Za-z]+){2,}/
const ZH_TERM_RE = /\b(?:cells?|plane|nodes?|rollouts?|publications?|tenant)\b/gi
const OPERATOR_RE =
  /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?:=\S*)?\b|\binstall\.sh\b|\bscripts\/[\w.-]+\.sh\b|\bdocker(?:\s+compose)?\b|\bsystemctl\b|\b(?:server's|the)\s+\.env\b|\brecreate the [\w-]+ container\b/g
const PLURAL_RE = /\b[a-z]+\(s\)/g
const TEMPLATE_OPERATOR_RE =
  /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+=[\w.-]*|\binstall\.sh\b|\bscripts\/[\w.-]+\.sh\b/g

const CODE_PLURAL_RE = /===?\s*1\s*\?\s*(['"`])\1\s*:\s*(['"`])s\2/g
const CONCAT_RE =
  /\bt\(\s*['"`][\w.-]+['"`][^()]*(?:\([^()]*\)[^()]*)*\)\s*\+\s*['"`]|['"`]\s*\+\s*t\(\s*['"`][\w.-]+['"`]/g
const FRAGMENT_RE = /^(?:\s|[\u00b7\u2014,;:(]\s)|\s$/
const UNIT_RE = /\}\}\s?(?:ms|s|B|KB|MB|GB|KiB|MiB|GiB)(?=\s*<)/g
/** Dividing for display; `5 * 1024 * 1024` limits are fine. */
const BYTES_MATH_RE = /\/\s*1024\b/g
const CLIPBOARD_RE = /\bnavigator\.clipboard\.write(?:Text)?\(/g
const INDEX_NAME = '(?:i|j|ri|ci|idx|index|[A-Za-z]+Index|[A-Za-z]+Idx)'
const INDEX_KEY_RE = new RegExp(
  `v-for="\\(\\s*([\\w$]+)\\s*,\\s*(${INDEX_NAME})\\s*\\)\\s+in\\s[^"]*"(?:[^>"']|"[^"]*"|'[^']*')*?:key="\\2"`,
  'g'
)
/** An opening tag, quote-aware so `=>` inside an attribute does not end it. */
const NON_INTERACTIVE_TAG_RE =
  /<(?:div|span|li|tr|td|p|img|section|article|header)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/g
const HREF_HASH_RE = /\bhref="#"/g
const INTERVAL_RE = /\b(?:window\.)?setInterval\(/g
const COLOR_DECL_RE =
  /(?:^|[\s;{"])((?:color|background(?:-color)?|fill|stroke|border(?:-(?:top|right|bottom|left))?(?:-color)?|outline(?:-color)?|--[\w-]+)\s*:\s*([^;"}\n]*))/g
const COLOR_LITERAL_RE = /#[0-9a-fA-F]{3,8}\b|\brgba?\(\s*\d/
const CJK = '\\u3400-\\u9fff'
const ZH_SPACING_RE = new RegExp(`[${CJK}][A-Za-z0-9]|[A-Za-z0-9][${CJK}]`, 'g')
/**
 * Rejected term variants: `avoid` must not appear in that locale; use `prefer`.
 * Keep entries uncontroversial (majority usage or regional standard).
 */
export const ZH_GLOSSARY = [
  { locale: 'zh-CN', avoid: '\u5ba1\u8ba1\u8bb0\u5f55', prefer: '\u5ba1\u8ba1\u65e5\u5fd7' },
  { locale: 'zh-CN', avoid: '\u53cc\u56e0\u7d20\u8ba4\u8bc1', prefer: '\u53cc\u91cd\u9a8c\u8bc1' },
  { locale: 'zh-CN', avoid: '\u767b\u5165', prefer: '\u767b\u5f55' },
  { locale: 'zh-TW', avoid: '\u9ed8\u8a8d', prefer: '\u9810\u8a2d' },
  { locale: 'zh-TW', avoid: '\u8a2d\u7f6e', prefer: '\u8a2d\u5b9a' },
  { locale: 'zh-TW', avoid: '\u4fe1\u606f', prefer: '\u8cc7\u8a0a' },
  { locale: 'zh-TW', avoid: '\u7db2\u7d61', prefer: '\u7db2\u8def' },
  { locale: 'zh-TW', avoid: '\u6578\u64da', prefer: '\u8cc7\u6599' },
  { locale: 'zh-TW', avoid: '\u670d\u52d9\u5668', prefer: '\u4f3a\u670d\u5668' },
  { locale: 'zh-TW', avoid: '\u8996\u983b', prefer: '\u5f71\u7247' },
  { locale: 'zh-TW', avoid: '\u7a0b\u5e8f', prefer: '\u7a0b\u5f0f' },
]
/** Common characters that exist only in the other script. */
const SIMPLIFIED_ONLY =
  /[\u8bbe\u5220\u5e94\u636e\u4e3a\u8fd9\u4e2a\u53d1\u52a1\u7edc\u8bfb\u5199\u6570\u65f6\u95f4\u5f00\u5173\u5bf9\u8fd8\u4e0e\u9009\u62e9\u5bfc\u590d\u8bb0\u5f55\u663e\u9519\u8bef\u7c7b\u6001\u8d44\u5b9e\u8282\u70b9\u8bc1\u4e66\u7f51\u9875]/g
const TRADITIONAL_ONLY =
  /[\u8a2d\u522a\u61c9\u64da\u70ba\u9019\u500b\u767c\u52d9\u7d61\u8b80\u5beb\u6578\u6642\u9593\u958b\u95dc\u5c0d\u9084\u8207\u9078\u64c7\u5c0e\u8907\u8a18\u9304\u986f\u932f\u8aa4\u985e\u614b\u8cc7\u5be6\u7bc0\u9ede\u8b49\u66f8\u7db2\u9801]/g

const IGNORE_RE = /ux-lint-ignore\s*:\s*([\w-]+)/

function parseArgs(argv) {
  const out = { root: REPO_ROOT, baseline: null, write: false, report: false, audit: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') continue
    if (arg === '--write') out.write = true
    else if (arg === '--report') out.report = true
    else if (arg === '--audit') out.audit = true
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
  collect(CODE_PLURAL_RE, code, 0, starts, lines, 'catalog-plural', findings)
  collect(CONCAT_RE, code, 0, starts, lines, 'string-concat-copy', findings)
  if (!BYTES_ALLOW.has(rel)) {
    collect(BYTES_MATH_RE, code, 0, starts, lines, 'raw-bytes-math', findings)
  }
  if (!INTERVAL_ALLOW.has(rel)) {
    collect(INTERVAL_RE, code, 0, starts, lines, 'raw-interval', findings)
  }
  if (isVue) {
    // Colors live in <style> (masked out of `code`) and in style attributes.
    const unmasked = source.replace(/<!--[\s\S]*?-->|\/\*[\s\S]*?\*\//g, (m) =>
      m.replace(/[^\n]/g, ' ')
    )
    collect(COLOR_DECL_RE, unmasked, 0, starts, lines, 'hardcoded-color', findings, (m) => {
      // Strip `var(--x, fallback)` before looking for a literal.
      const value = m[2].replace(/var\(--[\w-]+\s*,[^()]*(?:\([^()]*\)[^()]*)*\)/g, '')
      if (!COLOR_LITERAL_RE.test(value)) return false
      const before = unmasked.slice(Math.max(0, m.index - 400), m.index)
      const inStyle =
        unmasked.lastIndexOf('<style', m.index) > unmasked.lastIndexOf('</style>', m.index)
      const inAttr = /style="[^"]*$/.test(before + m[0].slice(0, 1))
      return inStyle || inAttr || /\bstyle="$/.test(before)
    })
  }
  if (!CLIPBOARD_ALLOW.has(rel)) {
    collect(CLIPBOARD_RE, code, 0, starts, lines, 'raw-clipboard', findings)
  }

  if (isVue) {
    const tpl = blockRange(code, 'template')
    if (tpl) {
      const text = code.slice(tpl[0], tpl[1])
      collect(TEMPLATE_ISO_RE, text, tpl[0], starts, lines, 'locale-format', findings)
      collect(DANGER_STYLE_RE, text, tpl[0], starts, lines, 'inline-danger-style', findings)
      collect(RAW_ENUM_RE, text, tpl[0], starts, lines, 'raw-enum-text', findings)
      collect(TEMPLATE_OPERATOR_RE, text, tpl[0], starts, lines, 'operator-hint', findings)
      collect(UNIT_RE, text, tpl[0], starts, lines, 'unit-literal', findings)
      collect(INDEX_KEY_RE, text, tpl[0], starts, lines, 'index-key', findings, (m) => {
        // Only rows the user edits or removes: static lists may key by index.
        const body = text.slice(m.index + m[0].length, m.index + m[0].length + 2000)
        const item = m[1].replace(/\$/g, '\\$')
        const index = m[2]
        const edits = new RegExp(
          `v-model(?:\\.\\w+)*="[^"]*\\b(?:${item}|${index})\\b|@[\\w.:-]+="[^"]*\\b${index}\\b`
        )
        return edits.test(body)
      })
      if (!rel.startsWith('components/ui/')) {
        collect(HAND_LAYOUT_RE, text, tpl[0], starts, lines, 'hand-built-layout', findings)
      }
      collect(HREF_HASH_RE, text, tpl[0], starts, lines, 'a11y-interactive', findings)
      collect(
        NON_INTERACTIVE_TAG_RE,
        text,
        tpl[0],
        starts,
        lines,
        'a11y-interactive',
        findings,
        (m) => {
          const attrs = m[1]
          if (!/(?:^|\s)(?:@click|v-on:click)(?![.\w-]*\.self)[.\w-]*=/.test(attrs)) return false
          // Backdrops close on click and have Escape handling elsewhere.
          if (/\bclass="[^"]*\b(?:backdrop|overlay|scrim)\b/.test(attrs)) return false
          if (/(?:^|\s):?(?:role|tabindex)=/.test(attrs)) return false
          // A row that also holds a real link or button is keyboard reachable.
          if (m[0].startsWith('<tr')) {
            const rest = text.slice(m.index + m[0].length)
            const row = rest.slice(0, rest.indexOf('</tr>') + 1 || 4000)
            if (/<(?:a|button|NuxtLink|RouterLink|UiButton)\b|<slot\b/.test(row)) return false
          }
          return true
        }
      )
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
        const shown = re.global ? m[0] : `\u00ab${entry.value}\u00bb`
        findings.push({ rule, line: entry.line, value: `${entry.key}: ${shown}` })
        if (!re.global) return
      }
    }
    check('catalog-typography', /\.\.\.|\S {2,}\S/g, entry.value)
    if (lang === 'zh-CN' || lang === 'zh-TW') {
      check('zh-term', ZH_TERM_RE, stripPlaceholders(entry.value))
      check('zh-spacing', ZH_SPACING_RE, entry.value.replace(/`[^`]*`|<[^>]+>/g, ' '))
      for (const g of ZH_GLOSSARY) {
        if (g.locale === lang) check('zh-glossary', new RegExp(g.avoid, 'g'), entry.value)
      }
      check('zh-glossary', lang === 'zh-CN' ? TRADITIONAL_ONLY : SIMPLIFIED_ONLY, entry.value)
    }
    if (lang === 'en') {
      check('operator-hint', OPERATOR_RE, entry.value.replace(/\{[\w.]+\}/g, ' '))
      check('catalog-plural', PLURAL_RE, entry.value)
      check('catalog-fragment', FRAGMENT_RE, entry.value) // non-global: one per entry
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

/**
 * Non-gating translation audit: heuristics that need a human to judge, so they
 * print but never fail. Run with --audit when reviewing catalog changes.
 */
export function audit(appRoot) {
  const read = (lang) =>
    new Map(
      catalogEntries(readFileSync(join(appRoot, `locales/${lang}.ts`), 'utf8')).map((e) => [
        e.key,
        e.value,
      ])
    )
  const en = read('en')
  const out = {}
  for (const lang of ['zh-CN', 'zh-TW']) {
    const zh = read(lang)
    // The same short English label translated more than one way.
    const variants = new Map()
    for (const [key, value] of en) {
      if (value.length < 3 || value.length > 40 || !zh.has(key)) continue
      const set = variants.get(value) ?? new Set()
      set.add(zh.get(key))
      variants.set(value, set)
    }
    out[`${lang} inconsistent`] = [...variants]
      .filter(([, set]) => set.size > 1)
      .map(([value, set]) => `${value} => ${[...set].join(' | ')}`)
    // Left in English although it is more than a product name.
    out[`${lang} untranslated`] = [...zh]
      .filter(([key, value]) => value === en.get(key) && /[a-z]+ [a-z]+/i.test(value))
      .map(([key, value]) => `${key}: ${value}`)
  }
  // "Worker" capitalized mid-sentence vs "worker".
  const mid = [...en.values()].join('\n')
  out['en Worker/worker mid-sentence'] = [
    `Worker: ${(mid.match(/[a-z,] Workers?\b/g) ?? []).length}`,
    `worker: ${(mid.match(/[a-z,] workers?\b/g) ?? []).length}`,
  ]
  return out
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
      `Usage: node scripts/check-console-ux.mjs [--write] [--report] [--audit] [--root DIR] [--baseline FILE]`
    )
    return
  }
  const appRoot = join(args.root, 'apps/console/app')
  const results = scan(appRoot)

  if (args.audit) {
    for (const [title, rows] of Object.entries(audit(appRoot))) {
      console.log(`${title}: ${rows.length}`)
      for (const row of rows) console.log(`  ${row}`)
    }
    return
  }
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
