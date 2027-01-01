#!/usr/bin/env node
// Resolve every generated-app Dockerfile base image through the registry
// manifest API without pulling layers, then compare it with the digest map in
// packages/app-build/src/baseImages.ts.
//
//   node scripts/app-build/check-base-images.mjs            check
//   node scripts/app-build/check-base-images.mjs --write    update the map and fixtures
//   node scripts/app-build/check-base-images.mjs --json     machine-readable report
//
// A missing tag, a lookup error, or a changed digest makes the check fail.
// Write mode refuses to publish a partial refresh when any tag cannot be
// resolved.
import { readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveManifestDigest } from '../templates/check-manifests.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')
export const SOURCE_PATH = join(REPO_ROOT, 'packages', 'app-build', 'src', 'baseImages.ts')
export const GOLDEN_FIXTURE_DIR = join(
  REPO_ROOT,
  'packages',
  'app-build',
  'test',
  'fixtures',
  'golden'
)
export const DOCUMENTATION_PATH = join(REPO_ROOT, 'docs', 'image-pinning.md')

const ENTRY = /'([^']+)':(\s*)'(sha256:[0-9a-f]{64})'/g
const DIGEST_PATTERN = 'sha256:[0-9a-f]{64}'

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Parse the `<image>:<tag>` -> digest map out of the TypeScript source.
 * @returns {Record<string, string>}
 */
export function parseBaseImageSource(text) {
  /** @type {Record<string, string>} */
  const entries = {}
  for (const match of text.matchAll(ENTRY)) entries[match[1]] = match[3]
  return entries
}

/** Rewrite only the digest literals for the supplied image keys. */
export function updateBaseImageSource(text, updates) {
  return text.replace(ENTRY, (whole, image, spacing) =>
    Object.hasOwn(updates, image) ? `'${image}':${spacing}'${updates[image]}'` : whole
  )
}

/**
 * Rewrite pinned `image@sha256:...` references for the supplied image keys.
 * References already carrying the requested digest are left untouched.
 */
export function updatePinnedImageReferences(text, updates) {
  let replacements = 0
  let updated = text
  for (const [image, digest] of Object.entries(updates)) {
    const pattern = new RegExp(`${escapeRegExp(image)}@${DIGEST_PATTERN}`, 'g')
    updated = updated.replace(pattern, (reference) => {
      const pinned = `${image}@${digest}`
      if (reference === pinned) return reference
      replacements += 1
      return pinned
    })
  }
  return { text: updated, replacements }
}

/**
 * Rewrite the digest cell of each generated-app image row in
 * docs/image-pinning.md. Missing rows are reported so a write never leaves a
 * stale inventory behind silently.
 */
export function updateImagePinningDocumentation(text, updates) {
  let replacements = 0
  const missing = []
  let updated = text
  for (const [image, digest] of Object.entries(updates)) {
    const pattern = new RegExp(
      '(`' + escapeRegExp(image) + '`\\s*\\|\\s*`)' + DIGEST_PATTERN + '(?=`\\s*\\|)',
      'g'
    )
    let matched = false
    updated = updated.replace(pattern, (row, prefix) => {
      matched = true
      if (row === `${prefix}${digest}`) return row
      replacements += 1
      return `${prefix}${digest}`
    })
    if (!matched) missing.push(image)
  }
  return { text: updated, replacements, missing }
}

export function goldenFixturePaths(dir = GOLDEN_FIXTURE_DIR) {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.Dockerfile'))
    .sort()
    .map((name) => join(dir, name))
}

/**
 * Write one complete digest refresh: the TypeScript pin map, every golden
 * Dockerfile reference and the documentation inventory. All output text is
 * computed before the first write so a missing document row or unreadable
 * fixture cannot leave a half-written refresh.
 */
export function writeBaseImageUpdates(
  updates,
  {
    sourcePath = SOURCE_PATH,
    goldenFixtureDir = GOLDEN_FIXTURE_DIR,
    documentationPath = DOCUMENTATION_PATH,
  } = {}
) {
  const outputs = []
  let replacements = 0
  const source = readFileSync(sourcePath, 'utf8')
  const updatedSource = updateBaseImageSource(source, updates)
  if (updatedSource !== source) outputs.push({ path: sourcePath, text: updatedSource })

  for (const path of goldenFixturePaths(goldenFixtureDir)) {
    const text = readFileSync(path, 'utf8')
    const updated = updatePinnedImageReferences(text, updates)
    replacements += updated.replacements
    if (updated.text !== text) outputs.push({ path, text: updated.text })
  }

  const documentation = readFileSync(documentationPath, 'utf8')
  const updatedDocumentation = updateImagePinningDocumentation(documentation, updates)
  if (updatedDocumentation.missing.length > 0) {
    throw new Error(
      `documentation rows missing for generated base images: ${updatedDocumentation.missing.join(', ')}`
    )
  }
  replacements += updatedDocumentation.replacements
  if (updatedDocumentation.text !== documentation) {
    outputs.push({ path: documentationPath, text: updatedDocumentation.text })
  }

  for (const output of outputs) writeFileSync(output.path, output.text)
  return { files: outputs.map((output) => output.path), replacements }
}

/**
 * Resolve each base image's current registry digest and compare it with the map.
 * @param {{
 *   entries?: Record<string, string>,
 *   fetchImpl?: typeof fetch,
 *   concurrency?: number,
 *   timeoutMs?: number,
 * }} [options]
 */
export async function checkBaseImages({
  entries = parseBaseImageSource(readFileSync(SOURCE_PATH, 'utf8')),
  fetchImpl = fetch,
  concurrency = 4,
  timeoutMs,
} = {}) {
  const images = Object.keys(entries).sort()
  const results = new Array(images.length)
  let next = 0
  const workers = Array.from({ length: Math.min(concurrency, images.length) }, async () => {
    while (true) {
      const index = next++
      if (index >= images.length) return
      const image = images[index]
      try {
        const digest = await resolveManifestDigest(image, {
          fetchImpl,
          ...(timeoutMs ? { timeoutMs } : {}),
        })
        const expected = entries[image]
        results[index] = {
          image,
          digest,
          expected,
          status: expected === digest ? 'unchanged' : 'changed',
        }
      } catch (error) {
        results[index] = {
          image,
          digest: null,
          expected: entries[image],
          status: error?.status === 404 ? 'missing' : 'error',
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }
  })
  await Promise.all(workers)
  return { ok: results.every((entry) => entry.status === 'unchanged'), entries: results }
}

/** Return the complete upstream digest update set, or reject a partial refresh. */
export function resolvedWriteUpdates(report) {
  const unresolved = report.entries.filter((entry) => !entry.digest)
  if (unresolved.length > 0) {
    throw new Error(
      `refusing to write a partial digest refresh: ${unresolved
        .map((entry) => entry.image)
        .join(', ')}`
    )
  }
  return Object.fromEntries(report.entries.map((entry) => [entry.image, entry.digest]))
}

function renderText(report) {
  return report.entries
    .map((entry) => {
      const detail = entry.digest ?? ''
      const expected =
        entry.expected && entry.expected !== entry.digest ? ` (map ${entry.expected})` : ''
      const error = entry.error ? `: ${entry.error}` : ''
      return `${entry.status.padEnd(10)} ${entry.image} ${detail}${expected}${error}`
    })
    .join('\n')
}

async function main() {
  const args = process.argv.slice(2)
  const write = args.includes('--write')
  const json = args.includes('--json')
  const source = readFileSync(SOURCE_PATH, 'utf8')
  const entries = parseBaseImageSource(source)
  if (Object.keys(entries).length === 0) {
    throw new Error(`no base image digests found in ${SOURCE_PATH}`)
  }
  const report = await checkBaseImages({ entries })

  if (json) console.log(JSON.stringify(report, null, 2))
  else console.log(renderText(report))

  if (write) {
    let updates
    try {
      updates = resolvedWriteUpdates(report)
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      process.exit(1)
    }
    const result = writeBaseImageUpdates(updates)
    const message =
      result.files.length === 0
        ? `all ${Object.keys(updates).length} base image digests and derived files are already current`
        : `updated ${Object.keys(updates).length} base image digests across ${result.files.length} files`
    if (json) console.error(message)
    else console.log(message)
    return
  }
  if (!report.ok) process.exit(1)
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
)
  await main()
