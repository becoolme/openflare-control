#!/usr/bin/env node
/**
 * Fail when a console page or component does not call useI18n() yet still has
 * hard-coded user-visible text in its template.
 *
 * Files that already use useI18n() are skipped (they may still keep proper
 * names, technical tokens and data from the API). Files without useI18n() that
 * only render interpolations are fine. The allowlist records the remaining
 * legacy files explicitly so the count can only shrink; a stale entry fails
 * when running against the repository root.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, '..')
const VISIBLE_ATTRS = ['aria-label', 'placeholder', 'title', 'alt', 'label']

function parseArgs(argv) {
  let root = REPO_ROOT
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root' && argv[i + 1]) {
      root = resolve(argv[i + 1])
      i++
    }
  }
  return { root, customRoot: root !== REPO_ROOT }
}

function loadAllowlist() {
  const path = join(SCRIPT_DIR, 'console-i18n-allowlist.json')
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return parsed.files && typeof parsed.files === 'object' ? parsed.files : {}
  } catch {
    return {}
  }
}

function vueFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) out.push(...vueFiles(path))
    else if (entry.endsWith('.vue')) out.push(path)
  }
  return out
}

function sourceFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path))
    else if (entry.endsWith('.vue') || entry.endsWith('.ts')) out.push(path)
  }
  return out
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
  /\b(?:window|globalThis|self)\s*\.\s*(?:confirm|alert|prompt)\b/g,
  /(?<![\w$.])(?:confirm|alert|prompt)\s*\(/g,
]

export function findBrowserDialogCalls(source, markup = false) {
  const masked = maskComments(source, markup)
  const found = new Map()
  for (const pattern of BROWSER_DIALOG_PATTERNS) {
    for (const match of masked.matchAll(pattern)) {
      const index = match.index ?? 0
      if (found.has(index)) continue
      const line = lineAt(source, index)
      found.set(index, { index, line, text: match[0] })
    }
  }
  return [...found.values()].sort((a, b) => a.index - b.index)
}

function blankOut(text) {
  return text.replace(/[^\n]/g, ' ')
}

function extractTemplate(source) {
  const open = source.match(/^<template(?:\s[^>]*)?>/m)
  if (!open || open.index === undefined) return { text: '', offset: 0 }
  const start = open.index + open[0].length
  const end = source.lastIndexOf('</template>')
  if (end < start) return { text: '', offset: 0 }
  return { text: source.slice(start, end), offset: start }
}

function lineAt(source, index) {
  let line = 1
  for (let i = 0; i < index && i < source.length; i++) {
    if (source.charCodeAt(i) === 10) line++
  }
  return line
}

export function findUserVisibleLiterals(source) {
  const scriptEnd = source.indexOf('</script>')
  const script = scriptEnd >= 0 ? source.slice(0, scriptEnd) : source
  if (/\buseI18n\s*\(/.test(script)) return []
  const { text: rawTemplate, offset } = extractTemplate(source)
  if (!rawTemplate) return []
  // Preserve indices/newlines while removing comments and interpolations.
  let template = rawTemplate.replace(/<!--[\s\S]*?-->/g, (match) => blankOut(match))
  const findings = []
  for (const mustache of template.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
    const inner = mustache[1]
    for (const literal of inner.matchAll(/['"]([^'"]+)['"]/g)) {
      const value = literal[1].trim()
      const looksUserFacing = /^[A-Z][A-Za-z0-9 ,.!?…'()-]+$/.test(value)
      if (!looksUserFacing) continue
      findings.push({
        kind: 'text',
        value,
        index: offset + (mustache.index ?? 0) + 2 + (literal.index ?? 0) + 1,
      })
    }
  }
  template = template.replace(/\{\{[\s\S]*?\}\}/g, (match) => blankOut(match))
  for (const match of template.matchAll(/>([^<>]+)</g)) {
    const raw = match[1].replace(/\s+/g, ' ').trim()
    if (!/[A-Za-z]{2,}/.test(raw)) continue
    findings.push({
      kind: 'text',
      value: raw,
      index: offset + (match.index ?? 0) + 1,
    })
  }
  for (const tag of template.matchAll(/<[^<>]*>/g)) {
    const text = tag[0]
    const tagStart = offset + (tag.index ?? 0)
    for (const attr of VISIBLE_ATTRS) {
      const staticRe = new RegExp(`(?:^|\\s)${attr}=(?:"([^"]*)"|'([^']*)')`, 'g')
      for (const m of text.matchAll(staticRe)) {
        const value = (m[1] ?? m[2] ?? '').trim()
        if (!/[A-Za-z]{2,}/.test(value)) continue
        const quote = m[0].search(/["']/)
        findings.push({
          kind: 'attr',
          attr,
          value,
          index: tagStart + m.index + quote + 1,
        })
      }
      const boundRe = new RegExp('(?::|v-bind:)' + attr + "=\"(?:'([^']*)'|`([^`$]*)`)\"", 'g')
      for (const m of text.matchAll(boundRe)) {
        const value = (m[1] ?? m[2] ?? '').trim()
        if (!/[A-Za-z]{2,}/.test(value)) continue
        findings.push({
          kind: 'attr',
          attr: ':' + attr,
          value,
          index: tagStart + m.index,
        })
      }
    }
  }
  return findings
}

function main() {
  const { root, customRoot } = parseArgs(process.argv.slice(2))
  const appRoot = join(root, 'apps/console/app')
  const allowlist = loadAllowlist()
  const allowlisted = new Set(Object.keys(allowlist))
  const findingsByFile = new Map()
  let noI18nCount = 0
  let source
  try {
    source = vueFiles(appRoot)
  } catch (error) {
    console.error(`Console source directory not found: ${appRoot}`)
    console.error(String(error))
    process.exit(2)
  }
  for (const file of source) {
    const rel = relative(appRoot, file).split('\\').join('/')
    if (rel.startsWith('locales/')) continue
    const text = readFileSync(file, 'utf8')
    const scriptEnd = text.indexOf('</script>')
    const script = scriptEnd >= 0 ? text.slice(0, scriptEnd) : text
    if (!/\buseI18n\s*\(/.test(script)) noI18nCount++
    const findings = findUserVisibleLiterals(text)
    if (findings.length) findingsByFile.set(rel, { file, text, findings })
  }
  const dialogCalls = []
  for (const file of sourceFiles(appRoot)) {
    const rel = relative(appRoot, file).split('\\').join('/')
    if (rel.startsWith('locales/')) continue
    const text = readFileSync(file, 'utf8')
    for (const finding of findBrowserDialogCalls(text, file.endsWith('.vue')))
      dialogCalls.push(
        `apps/console/app/${rel}:${finding.line}: ${finding.text.trim()} (use UiDialog alert instead)`
      )
  }
  const unallowlisted = []
  let allowedCount = 0
  for (const [rel, entry] of [...findingsByFile.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (allowlisted.has(rel)) {
      allowedCount++
      continue
    }
    for (const finding of entry.findings) {
      const line = lineAt(entry.text, finding.index)
      const detail =
        finding.kind === 'attr' ? `${finding.attr}="${finding.value}"` : `text "${finding.value}"`
      unallowlisted.push(`apps/console/app/${rel}:${line}: ${detail}`)
    }
  }
  if (!customRoot) {
    const stale = Object.keys(allowlist).filter(
      (rel) => !findingsByFile.has(rel) && !rel.startsWith('//') && !rel.startsWith('#')
    )
    if (stale.length) {
      console.error('Stale console i18n allowlist entries (remove them):')
      for (const rel of stale.sort()) console.error(`  apps/console/app/${rel}`)
      process.exit(1)
    }
  }
  if (dialogCalls.length) {
    console.error('Browser-native confirm/alert/prompt calls are forbidden:')
    for (const line of dialogCalls) console.error(`  ${line}`)
    process.exit(1)
  }
  if (unallowlisted.length) {
    console.error(
      'Hard-coded user-visible text in templates without useI18n() ' +
        '(use t() keys or add an allowlist reason):'
    )
    for (const line of unallowlisted) console.error(`  ${line}`)
    console.error(
      `\n${findingsByFile.size} file(s) without useI18n() have literals; ` +
        `${allowedCount} are allowlisted, ${findingsByFile.size - allowedCount} are not.`
    )
    process.exit(1)
  }
  console.log(
    `Console i18n guard passed: ${noI18nCount} file(s) without useI18n(), ` +
      `${allowedCount} allowlisted literal file(s), 0 browser-native dialog calls.`
  )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
