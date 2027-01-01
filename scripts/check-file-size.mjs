#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const THRESHOLD_LINES = 1500
export const SOURCE_SCOPES = ['apps', 'packages', 'scripts']
export const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mjs'])
export const BASELINE_PURPOSE =
  'Accepted pre-existing source files over the line-count budget. Entries shrink by splitting files, never grow.'

const EXCLUSIONS = [
  {
    pattern: '**/node_modules/**',
    // Installed dependencies are third-party code, not repository logic.
    matches: (_file, parts) => parts.includes('node_modules'),
  },
  {
    pattern: '**/dist/**',
    // Build output is derived from sources and is not edited directly.
    matches: (_file, parts) => parts.includes('dist'),
  },
  {
    pattern: '**/.nuxt/**',
    // Nuxt prepare output is generated during installation and is not committed source.
    matches: (_file, parts) => parts.includes('.nuxt'),
  },
  {
    pattern: '**/.output/**',
    // Nuxt build output is generated deployment artifacts rather than maintained source.
    matches: (_file, parts) => parts.includes('.output'),
  },
  {
    pattern: '**/*.generated.*',
    // Generated sources are recreated from their inputs rather than maintained by hand.
    matches: (file) => path.posix.basename(file).includes('.generated.'),
  },
  {
    pattern: 'apps/console/app/types/generated/**',
    // Console API types are generated from the OpenAPI document.
    matches: (file) => file.startsWith('apps/console/app/types/generated/'),
  },
  {
    pattern: 'apps/console/app/locales/**',
    // Console translations are message data rather than executable logic.
    matches: (file) => file.startsWith('apps/console/app/locales/'),
  },
  {
    pattern: '**/test/fixtures/**',
    // Fixture source represents test input data, not the implementation under test.
    matches: (_file, parts) =>
      parts.some((part, index) => part === 'test' && parts[index + 1] === 'fixtures'),
  },
]

function normalizeRelative(file) {
  return path.posix.normalize(file.split(path.sep).join('/'))
}

export function isExcludedPath(file) {
  const normalized = normalizeRelative(file)
  const parts = normalized.split('/')
  return EXCLUSIONS.some((exclusion) => exclusion.matches(normalized, parts))
}

export function isScopedSourceFile(file) {
  const normalized = normalizeRelative(file)
  const parts = normalized.split('/')
  return (
    SOURCE_SCOPES.includes(parts[0]) &&
    SOURCE_EXTENSIONS.has(path.posix.extname(normalized)) &&
    !isExcludedPath(normalized)
  )
}

function walkSourceFiles(root, scope, out) {
  const scopeRoot = path.join(root, scope)
  if (!existsSync(scopeRoot)) return
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      const relative = normalizeRelative(path.relative(root, full))
      if (entry.isDirectory()) {
        // Excluded directories can be deep dependency or fixture trees; do not
        // pay the cost of walking them only to discard every file inside.
        if (!isExcludedPath(`${relative}/placeholder`)) walk(full)
      } else if (entry.isFile() && isScopedSourceFile(relative)) {
        out.push(relative)
      }
    }
  }
  walk(scopeRoot)
}

export function listSourceFiles(root) {
  const files = []
  for (const scope of SOURCE_SCOPES) walkSourceFiles(root, scope, files)
  return files.sort()
}

export function countLinesInBuffer(contents) {
  if (contents.length === 0) return 0
  let lines = 0
  for (const byte of contents) if (byte === 10) lines += 1
  return contents[contents.length - 1] === 10 ? lines : lines + 1
}

export function countLines(file) {
  return countLinesInBuffer(readFileSync(file))
}

export function measureFiles(root, files) {
  const measured = []
  for (const file of files) {
    if (!isScopedSourceFile(file)) continue
    const full = path.join(root, file)
    if (!existsSync(full)) continue
    measured.push({ file: normalizeRelative(file), lines: countLines(full) })
  }
  return measured.sort((a, b) => a.file.localeCompare(b.file))
}

export function scanFileSizes(root) {
  return measureFiles(root, listSourceFiles(root))
}

export function measureStagedFiles(root, files) {
  const measured = []
  for (const file of files) {
    if (!isScopedSourceFile(file)) continue
    const result = spawnSync('git', ['show', `:${file}`], {
      cwd: root,
      encoding: 'buffer',
      maxBuffer: 64 * 1024 * 1024,
    })
    if (result.status !== 0) {
      throw new Error(`git show :${file} failed: ${result.stderr}`)
    }
    measured.push({ file: normalizeRelative(file), lines: countLinesInBuffer(result.stdout) })
  }
  return measured.sort((a, b) => a.file.localeCompare(b.file))
}

export function readBaseline(file) {
  if (!existsSync(file)) {
    return {
      schemaVersion: 1,
      purpose: BASELINE_PURPOSE,
      thresholdLines: THRESHOLD_LINES,
      entries: [],
    }
  }
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  if (
    parsed.schemaVersion !== 1 ||
    parsed.thresholdLines !== THRESHOLD_LINES ||
    !Array.isArray(parsed.entries)
  ) {
    throw new Error(`invalid file-size baseline: ${file}`)
  }
  const seen = new Set()
  for (const entry of parsed.entries) {
    if (
      !entry ||
      typeof entry.file !== 'string' ||
      entry.file.length === 0 ||
      !Number.isInteger(entry.lines) ||
      entry.lines < 1 ||
      seen.has(entry.file)
    ) {
      throw new Error(`invalid file-size baseline entry in ${file}`)
    }
    seen.add(entry.file)
  }
  return parsed
}

export function writeBaseline(file, sizes) {
  const entries = sizes
    .filter((entry) => entry.lines > THRESHOLD_LINES)
    .map(({ file, lines }) => ({ file, lines }))
    .sort((a, b) => a.file.localeCompare(b.file))
  const document = {
    schemaVersion: 1,
    purpose: BASELINE_PURPOSE,
    thresholdLines: THRESHOLD_LINES,
    entries,
  }
  writeFileSync(file, `${JSON.stringify(document, null, 2)}\n`)
  return entries
}

export function evaluateFileSizes(sizes, baseline) {
  const accepted = new Map(baseline.entries.map((entry) => [entry.file, entry.lines]))
  const measured = new Map(sizes.map((entry) => [entry.file, entry.lines]))
  const newOverBudget = []
  const grown = []
  const shrinkable = []
  for (const entry of sizes) {
    const baselineLines = accepted.get(entry.file)
    if (baselineLines === undefined) {
      if (entry.lines > THRESHOLD_LINES) newOverBudget.push(entry)
      continue
    }
    if (entry.lines > baselineLines) {
      grown.push({ ...entry, baselineLines })
    } else if (entry.lines < baselineLines) {
      shrinkable.push({ ...entry, baselineLines })
    }
  }
  const stale = baseline.entries.filter((entry) => !measured.has(entry.file))
  return { newOverBudget, grown, shrinkable, stale }
}

function parseArgs(argv) {
  const opts = { write: false, staged: false, root: null, baseline: null }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--write') opts.write = true
    else if (arg === '--staged') opts.staged = true
    else if (arg === '--root') opts.root = argv[++i]
    else if (arg === '--baseline') opts.baseline = argv[++i]
    else throw new Error(`unknown file-size argument: ${arg}`)
  }
  if (opts.write && opts.staged) {
    throw new Error(
      '--write must regenerate the full-tree baseline and cannot be combined with --staged'
    )
  }
  return opts
}

export function listStagedFiles(root) {
  const result = spawnSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'], {
    cwd: root,
    encoding: 'utf8',
  })
  if (result.status !== 0) {
    throw new Error(`git diff --cached failed: ${result.stderr}`)
  }
  return result.stdout.split('\0').filter(Boolean)
}

export function main(argv = process.argv.slice(2), io = console) {
  const args = parseArgs(argv)
  const scriptRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const root = path.resolve(args.root ?? scriptRoot)
  const baselinePath = path.resolve(
    args.baseline ?? path.join(root, 'scripts/file-size-baseline.json')
  )
  const sizes = args.staged ? measureStagedFiles(root, listStagedFiles(root)) : scanFileSizes(root)

  if (args.write) {
    const entries = writeBaseline(baselinePath, sizes)
    io.log(
      `file-size audit: wrote ${entries.length} baseline entries to ${path.relative(root, baselinePath)}`
    )
    return 0
  }

  const baseline = readBaseline(baselinePath)
  const result = evaluateFileSizes(sizes, baseline)
  io.log(
    `file-size audit: checked ${sizes.length} ${args.staged ? 'staged ' : ''}files; ` +
      `threshold=${THRESHOLD_LINES} baseline=${baseline.entries.length}`
  )
  let failed = false
  for (const entry of result.newOverBudget) {
    failed = true
    io.error(
      `new over-budget file ${entry.file} has ${entry.lines} lines; ` +
        `the budget is ${THRESHOLD_LINES} lines`
    )
  }
  for (const entry of result.grown) {
    failed = true
    io.error(
      `baselined file ${entry.file} grew from ${entry.baselineLines} to ${entry.lines} lines; ` +
        'baseline entries may only shrink'
    )
  }
  if (!failed && (result.shrinkable.length > 0 || result.stale.length > 0)) {
    const details = []
    if (result.shrinkable.length > 0) details.push(`${result.shrinkable.length} shrinkable`)
    if (result.stale.length > 0) details.push(`${result.stale.length} stale`)
    io.log(
      `file-size audit: ${details.join(' and ')} baseline entries; ` +
        'run pnpm update:file-size when intentionally regenerating the baseline'
    )
  }
  return failed ? 1 : 0
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    process.exitCode = main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
