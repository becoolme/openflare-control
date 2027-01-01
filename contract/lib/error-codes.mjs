/** Central registry gate for OF_* error codes and identifier literals. */
import fs from 'node:fs'
import path from 'node:path'

export const ERROR_CODES_FILE = 'contract/error-codes.v1.json'
export const ERROR_CODE_SCAN_ROOTS = ['apps', 'packages']
const SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.vue',
  '.svelte',
])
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
const CODE_LITERAL = /(['"])OF_[A-Z0-9_]+\1/g
const VALID_STABILITY = new Set(['contract', 'internal', 'undecided'])
const ALLOWED_ENTRY_KEYS = new Set(['code', 'meaning', 'stability', 'grandfathered', 'firstSeen'])

/** Extract exact string literals shaped like an OF_* code from source text. */
export function extractErrorCodesFromSource(source) {
  const codes = new Set()
  for (const match of source.matchAll(CODE_LITERAL)) codes.add(match[0].slice(1, -1))
  return [...codes].sort()
}

function walkSourceFiles(dir, out) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walkSourceFiles(file, out)
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(file)
    }
  }
}

/** Scan apps/** and packages/** for OF_* string literals. */
export function scanErrorCodes(root) {
  const files = []
  for (const scanRoot of ERROR_CODE_SCAN_ROOTS) {
    const absolute = path.join(root, scanRoot)
    if (fs.existsSync(absolute)) walkSourceFiles(absolute, files)
  }
  const sources = new Map()
  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join('/')
    const text = fs.readFileSync(file, 'utf8')
    for (const code of extractErrorCodesFromSource(text)) {
      if (!sources.has(code)) sources.set(code, [])
      sources.get(code).push(relative)
    }
  }
  const codes = [...sources.keys()].sort()
  return {
    codes,
    filesScanned: files.length,
    sources: Object.fromEntries(codes.map((code) => [code, sources.get(code)])),
  }
}

/** Split *_UNKNOWN / *_NOT_FOUND names into their shared stem. */
function splitNotFoundSuffix(code) {
  for (const suffix of ['NOT_FOUND', 'UNKNOWN']) {
    if (code.endsWith(`_${suffix}`)) {
      return { stem: code.slice(0, -(suffix.length + 1)), suffix }
    }
  }
  return null
}

/** Warn when one stem uses both *_UNKNOWN and *_NOT_FOUND for absence. */
export function findSuffixCollisions(codes) {
  const byStem = new Map()
  for (const code of [...new Set(codes)].sort()) {
    const parsed = splitNotFoundSuffix(code)
    if (!parsed) continue
    if (!byStem.has(parsed.stem)) byStem.set(parsed.stem, new Map())
    byStem.get(parsed.stem).set(parsed.suffix, code)
  }
  const warnings = []
  for (const [stem, suffixes] of [...byStem.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (suffixes.has('UNKNOWN') && suffixes.has('NOT_FOUND')) {
      warnings.push(
        `suffix collision on ${stem}: both ${suffixes.get('UNKNOWN')} and ${suffixes.get('NOT_FOUND')} exist; use one "not found" suffix for the family`
      )
    }
  }
  return warnings
}

/** Create the initial script-generated legacy baseline for discovered codes. */
export function generateErrorCodeRegistry(codes) {
  return {
    schemaVersion: 1,
    policy:
      'Registry of OF_* literals found under apps/** and packages/**. New codes must include a non-empty meaning and a stability classification; only grandfathered legacy blanks may keep meaning "". Fill legacy meanings over time and never add new grandfathered entries.',
    codes: [...new Set(codes)].sort().map((code) => ({
      code,
      meaning: '',
      stability: 'undecided',
      grandfathered: true,
    })),
  }
}

/** Validate a registry against the currently discovered codes. */
export function validateErrorCodeRegistry(registry, discoveredCodes) {
  const errors = []
  const warnings = []
  if (!registry || typeof registry !== 'object' || Array.isArray(registry)) {
    return { errors: ['error code registry must be a JSON object'], warnings }
  }
  if (registry.schemaVersion !== 1) errors.push('error code registry schemaVersion must be 1')
  if (!Array.isArray(registry.codes)) {
    errors.push('error code registry codes must be an array')
    return { errors, warnings }
  }
  const byCode = new Map()
  for (const entry of registry.codes) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push('error code registry entry must be an object')
      continue
    }
    const label = typeof entry.code === 'string' && entry.code ? entry.code : 'unknown'
    for (const key of Object.keys(entry)) {
      if (!ALLOWED_ENTRY_KEYS.has(key)) {
        errors.push(`${label}: unsupported error code property ${key}`)
      }
    }
    if (typeof entry.code !== 'string' || !/^OF_[A-Z0-9_]+$/.test(entry.code)) {
      errors.push(`${label}: code must match OF_[A-Z0-9_]+`)
      continue
    }
    if (byCode.has(entry.code)) errors.push(`duplicate error code registry entry: ${entry.code}`)
    byCode.set(entry.code, entry)
    if (!VALID_STABILITY.has(entry.stability)) {
      errors.push(
        `${entry.code}: stability must be contract, internal or undecided (got ${JSON.stringify(entry.stability)})`
      )
    }
    if (typeof entry.meaning !== 'string') {
      errors.push(
        `${entry.code}: meaning must be a string; use "" only for grandfathered legacy blanks`
      )
    } else if (entry.meaning.trim().length === 0) {
      if (entry.grandfathered !== true) {
        errors.push(
          `${entry.code}: meaning is required for new registry entries (only grandfathered legacy blanks may be empty)`
        )
      }
      if (entry.stability === 'contract') {
        errors.push(`${entry.code}: contract error codes require a non-empty meaning`)
      }
    } else if (entry.grandfathered === true) {
      errors.push(`${entry.code}: remove grandfathered once meaning is filled in`)
    }
    if (entry.grandfathered !== undefined && typeof entry.grandfathered !== 'boolean') {
      errors.push(`${entry.code}: grandfathered must be a boolean`)
    }
    if (
      entry.firstSeen !== undefined &&
      (typeof entry.firstSeen !== 'string' || !entry.firstSeen.trim())
    ) {
      errors.push(`${entry.code}: firstSeen must be a non-empty string`)
    }
  }
  const discovered = new Set(discoveredCodes)
  for (const code of [...discovered].sort()) {
    if (!byCode.has(code)) {
      errors.push(
        `unregistered error code ${code}; add it to ${ERROR_CODES_FILE} with a non-empty meaning and stability classification`
      )
    }
  }
  warnings.push(...findSuffixCollisions([...discovered, ...byCode.keys()]))
  return { errors, warnings }
}

/** Summarize registry state for discovery reports. */
export function summarizeErrorCodes(registry, discoveredCodes) {
  const entries = Array.isArray(registry?.codes) ? registry.codes : []
  return {
    discovered: discoveredCodes.length,
    registered: entries.length,
    contract: entries.filter((entry) => entry?.stability === 'contract').length,
    internal: entries.filter((entry) => entry?.stability === 'internal').length,
    undecided: entries.filter((entry) => entry?.stability === 'undecided').length,
    grandfatheredBlankMeanings: entries.filter(
      (entry) => typeof entry?.meaning === 'string' && entry.meaning.trim() === ''
    ).length,
  }
}
