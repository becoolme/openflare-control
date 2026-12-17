#!/usr/bin/env node
// Resolve every generated-app Dockerfile base image through the registry
// manifest API without pulling layers, then compare it with the digest map in
// packages/app-build/src/baseImages.ts.
//
//   node scripts/app-build/check-base-images.mjs            check
//   node scripts/app-build/check-base-images.mjs --write    update the map
//   node scripts/app-build/check-base-images.mjs --json     machine-readable report
//
// A missing tag, a lookup error, or a changed digest makes the check fail so
// the scheduled workflow can open an issue instead of accepting drift.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveManifestDigest } from '../templates/check-manifests.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')
export const SOURCE_PATH = join(REPO_ROOT, 'packages', 'app-build', 'src', 'baseImages.ts')

const ENTRY = /'([^']+)':(\s*)'(sha256:[0-9a-f]{64})'/g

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
    const updates = Object.fromEntries(
      report.entries.filter((entry) => entry.digest).map((entry) => [entry.image, entry.digest])
    )
    writeFileSync(SOURCE_PATH, updateBaseImageSource(source, updates))
    console.log(`updated ${Object.keys(updates).length} base image digests in ${SOURCE_PATH}`)
    return
  }
  if (!report.ok) process.exit(1)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main()
