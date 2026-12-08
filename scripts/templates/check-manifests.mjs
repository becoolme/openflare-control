#!/usr/bin/env node
// Resolve every template image through the registry manifest API without
// pulling layers, then compare it with templates/manifest-lock.json.
//
//   node scripts/templates/check-manifests.mjs            check
//   node scripts/templates/check-manifests.mjs --write    update the lock
//   node scripts/templates/check-manifests.mjs --json     machine-readable report
//
// A missing tag/digest, a lookup error, an unrecorded image, or a changed
// digest makes the check fail so the scheduled workflow can open an issue.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadTemplates } from './lib.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')
export const LOCK_PATH = join(REPO_ROOT, 'templates', 'manifest-lock.json')

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ')

/**
 * Split an image reference into registry, repository and tag/digest.
 * Docker Hub official images gain the `library/` namespace.
 */
export function parseImageReference(image) {
  let reference = image
  let digest = null
  const at = reference.indexOf('@')
  if (at !== -1) {
    digest = reference.slice(at + 1)
    reference = reference.slice(0, at)
  }
  const slash = reference.indexOf('/')
  const first = slash === -1 ? '' : reference.slice(0, slash)
  const hasRegistry =
    slash !== -1 && (first.includes('.') || first.includes(':') || first === 'localhost')
  const registry = hasRegistry ? first : 'docker.io'
  let repository = hasRegistry ? reference.slice(slash + 1) : reference
  let tag = null
  const lastSlash = repository.lastIndexOf('/')
  const colon = repository.lastIndexOf(':')
  if (colon > lastSlash) {
    tag = repository.slice(colon + 1)
    repository = repository.slice(0, colon)
  }
  if (registry === 'docker.io' && !repository.includes('/')) repository = `library/${repository}`
  return {
    registry: registry === 'docker.io' ? 'registry-1.docker.io' : registry,
    repository,
    tag: tag ?? (digest ? null : 'latest'),
    digest,
  }
}

async function registryToken(ref, fetchImpl) {
  const host = ref.registry
  const endpoint =
    host === 'registry-1.docker.io'
      ? `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${encodeURIComponent(ref.repository)}:pull`
      : `https://${host}/token?scope=repository:${encodeURIComponent(ref.repository)}:pull`
  const response = await fetchImpl(endpoint)
  if (!response.ok) throw new Error(`token request failed: HTTP ${response.status}`)
  const body = await response.json()
  if (typeof body?.token !== 'string' && typeof body?.access_token !== 'string')
    throw new Error('token response has no token')
  return body.token ?? body.access_token
}

/** Resolve one image to its manifest digest. Throws when the image is absent. */
export async function resolveManifestDigest(image, { fetchImpl = fetch } = {}) {
  const ref = parseImageReference(image)
  const suffix = ref.digest ? ref.digest : ref.tag
  const url = `https://${ref.registry}/v2/${ref.repository}/manifests/${suffix}`
  const headers = { Accept: MANIFEST_ACCEPT }
  let response = await fetchImpl(url, { method: 'GET', headers })
  if (response.status === 401) {
    const token = await registryToken(ref, fetchImpl)
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { ...headers, Authorization: `Bearer ${token}` },
    })
  }
  if (!response.ok) {
    const error = new Error(`HTTP ${response.status}`)
    error.status = response.status
    throw error
  }
  const advertised = response.headers.get('docker-content-digest')
  if (advertised) return advertised
  const body = Buffer.from(await response.arrayBuffer())
  return `sha256:${createHash('sha256').update(body).digest('hex')}`
}

export function templateImages(templates) {
  const images = new Set()
  for (const template of templates)
    for (const version of template.versions) images.add(version.image)
  return [...images].sort()
}

export function loadManifestLock(path = LOCK_PATH) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return { version: 1, images: { ...(parsed.images ?? {}) } }
  } catch {
    return { version: 1, images: {} }
  }
}

async function mapLimit(values, limit, fn) {
  const results = new Array(values.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (true) {
      const index = next++
      if (index >= values.length) return
      results[index] = await fn(values[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * Check images against the lock. `new` entries have no lock row; `changed`
 * entries have a different digest than the lock. Both make the check fail
 * until the lock is deliberately updated with --write.
 */
export async function checkManifests({
  templates,
  lock = loadManifestLock(),
  fetchImpl = fetch,
  concurrency = 4,
} = {}) {
  const images = templateImages(templates)
  const entries = await mapLimit(images, concurrency, async (image) => {
    try {
      const digest = await resolveManifestDigest(image, { fetchImpl })
      const expected = lock.images[image]
      return {
        image,
        digest,
        expected: expected ?? null,
        status: expected === undefined ? 'new' : expected === digest ? 'unchanged' : 'changed',
      }
    } catch (error) {
      return {
        image,
        digest: null,
        expected: lock.images[image] ?? null,
        status: error?.status === 404 ? 'missing' : 'error',
        error: error instanceof Error ? error.message : String(error),
      }
    }
  })
  const ok = entries.every((entry) => entry.status === 'unchanged')
  return { ok, entries }
}

export function updatedLock(lock, entries) {
  const images = { ...lock.images }
  for (const entry of entries) if (entry.digest) images[entry.image] = entry.digest
  const sorted = Object.fromEntries(Object.entries(images).sort(([a], [b]) => a.localeCompare(b)))
  return { version: 1, images: sorted }
}

function renderText(report) {
  const lines = []
  for (const entry of report.entries) {
    const detail = entry.digest ?? ''
    const expected =
      entry.expected && entry.expected !== entry.digest ? ` (lock ${entry.expected})` : ''
    const error = entry.error ? `: ${entry.error}` : ''
    lines.push(`${entry.status.padEnd(10)} ${entry.image} ${detail}${expected}${error}`)
  }
  return lines.join('\n')
}

async function main() {
  const args = process.argv.slice(2)
  const write = args.includes('--write')
  const json = args.includes('--json')
  const filterIndex = args.indexOf('--template')
  const filter = filterIndex === -1 ? null : args[filterIndex + 1]

  const templates = loadTemplates().filter((template) => !filter || template.id === filter)
  if (filter && templates.length === 0) {
    console.error(`unknown template '${filter}'`)
    process.exit(2)
  }
  const lock = loadManifestLock()
  const report = await checkManifests({ templates, lock })

  if (json) console.log(JSON.stringify(report, null, 2))
  else console.log(renderText(report))

  if (write) {
    const next = updatedLock(lock, report.entries)
    writeFileSync(LOCK_PATH, `${JSON.stringify(next, null, 2)}\n`)
    console.log(
      `wrote ${Object.keys(next.images).length} image digests to templates/manifest-lock.json`
    )
    return
  }
  if (!report.ok) process.exit(1)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main()
