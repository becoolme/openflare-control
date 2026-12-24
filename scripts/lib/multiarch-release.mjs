#!/usr/bin/env node
// Multi-architecture release-train helpers.
//
// The release train is built once per platform on native runners, pushed by
// digest only, and then assembled into a manifest list under the canonical
// release tag. This module keeps the per-platform evidence format and the
// final `image-digests.txt` assembly in one place so the workflow cannot drift
// between the build, manifest, signing and digest-recording steps.
//
// Per-platform build evidence (one artifact per leg/platform):
//
//   # platform: linux/amd64
//   IMAGE ghcr.io/becoolme/openflare-plane@sha256:<pushed> CONFIG sha256:<config>
//
// `<pushed>` is the digest buildx pushed. With BuildKit provenance/SBOM
// attestations it is a single-platform index (image manifest + attestation
// manifest); without attestations it is the image manifest itself. The
// manifest leg resolves the platform image manifest out of it, checks its
// config digest against the build evidence, and records that image manifest —
// the descriptor Docker selects from the published manifest list.
//
// A published release tag is immutable: when `repo:tag` already exists, the
// manifest leg only accepts it when its platform image manifests are exactly
// the ones about to be combined (an idempotent re-run) and otherwise fails.
// A re-run that rebuilt the images would produce new, non-reproducible
// digests that no longer match the signed image-digests.txt.
//
// The manifest leg writes the following for the canonical tag:
//
//   # platform-digest: linux/amd64 openflare-plane manifest=sha256:<manifest> config=sha256:<config>
//   # platform-digest: linux/arm64 openflare-plane manifest=sha256:<manifest> config=sha256:<config>
//   IMAGE ghcr.io/becoolme/openflare-plane@sha256:<index>
//
// The final record keeps the existing line-oriented digest format (comments
// plus one repository@sha256 token per image) so older installers and updaters
// still parse and verify it. Per-platform records live in comments, which they
// already ignore. New clients use the `# platforms:` and `# platform-digest:`
// comments to select and verify the running platform's image.

import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const RELEASE_PLATFORMS = Object.freeze(['linux/amd64', 'linux/arm64'])
export const RELEASE_PLATFORM_ARCH = Object.freeze({
  'linux/amd64': 'amd64',
  'linux/arm64': 'arm64',
})
export const RELEASE_LEGS = Object.freeze([
  'cells',
  'plane',
  'console',
  'updater',
  'git-builder',
  'git-runner',
  'cell-router',
  'backup-runner',
  'build-runner',
])

const DIGEST = 'sha256:[0-9a-f]{64}'
const DIGEST_PATTERN = new RegExp(`^${DIGEST}$`)
const REPOSITORY = '[^\\s/@]+(?:/[^\\s/@]+)*'
const IMAGE_LINE_PATTERN = new RegExp(`^IMAGE (${REPOSITORY})@(${DIGEST}) CONFIG (${DIGEST})$`)
const PLATFORM_HEADER_PATTERN = /^#\s*platform:\s*(linux\/(?:amd64|arm64))$/
const PLATFORMS_HEADER_PATTERN = /^#\s*platforms:\s*(\S+)$/
const PLATFORM_DIGEST_PATTERN = new RegExp(
  `^#\\s*platform-digest:\\s+(linux/(?:amd64|arm64))\\s+(openflare-[a-z0-9]+(?:-[a-z0-9]+)*)\\s+manifest=(${DIGEST})\\s+config=(${DIGEST})$`
)

export function imageNameFromRepository(repository) {
  return repository.slice(repository.lastIndexOf('/') + 1)
}

export function parseSinglePlatformArtifact(text, expectedPlatform) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error(`platform build evidence for ${expectedPlatform} is empty`)
  }
  let declared = null
  const entries = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const header = PLATFORM_HEADER_PATTERN.exec(line)
    if (header) {
      if (declared && declared !== header[1]) {
        throw new Error(`platform build evidence declares both ${declared} and ${header[1]}`)
      }
      declared = header[1]
      continue
    }
    if (line.startsWith('#')) continue
    const match = IMAGE_LINE_PATTERN.exec(line)
    if (!match) throw new Error(`malformed platform build evidence line: ${line}`)
    const [, repository, manifest, config] = match
    entries.push({
      platform: expectedPlatform,
      repository,
      image: imageNameFromRepository(repository),
      manifest,
      config,
    })
  }
  if (declared !== expectedPlatform) {
    throw new Error(
      `platform build evidence is not labelled ${expectedPlatform}: ${declared ?? 'missing header'}`
    )
  }
  if (entries.length === 0) {
    throw new Error(`platform build evidence for ${expectedPlatform} records no images`)
  }
  return entries
}

export function formatSinglePlatformArtifact(platform, entries) {
  if (!RELEASE_PLATFORMS.includes(platform)) {
    throw new Error(`unsupported release platform: ${platform}`)
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error(`no images recorded for ${platform}`)
  }
  const lines = [`# platform: ${platform}`]
  for (const entry of entries) {
    if (!DIGEST_PATTERN.test(entry.manifest ?? '')) {
      throw new Error(`invalid manifest digest for ${entry.repository}: ${entry.manifest}`)
    }
    if (!DIGEST_PATTERN.test(entry.config ?? '')) {
      throw new Error(`invalid config digest for ${entry.repository}: ${entry.config}`)
    }
    lines.push(`IMAGE ${entry.repository}@${entry.manifest} CONFIG ${entry.config}`)
  }
  return `${lines.join('\n')}\n`
}

export function formatPlatformDigestComment(platform, image, manifest, config) {
  if (!RELEASE_PLATFORMS.includes(platform)) {
    throw new Error(`unsupported release platform: ${platform}`)
  }
  if (!DIGEST_PATTERN.test(manifest ?? '')) throw new Error(`invalid manifest digest: ${manifest}`)
  if (!DIGEST_PATTERN.test(config ?? '')) throw new Error(`invalid config digest: ${config}`)
  if (!/^openflare-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(image ?? '')) {
    throw new Error(`invalid release image name: ${image}`)
  }
  return `# platform-digest: ${platform} ${image} manifest=${manifest} config=${config}`
}

export function parsePlatformDigestComments(text) {
  if (typeof text !== 'string') throw new Error('release image digest evidence must be text')
  const platforms = []
  const entries = new Map()
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    const platformsHeader = PLATFORMS_HEADER_PATTERN.exec(line)
    if (platformsHeader) {
      for (const platform of platformsHeader[1].split(',').map((value) => value.trim())) {
        if (!platform) throw new Error('release image digest evidence has an empty platform entry')
        if (!RELEASE_PLATFORMS.includes(platform)) {
          throw new Error(
            `release image digest evidence names an unsupported platform: ${platform}`
          )
        }
        if (!platforms.includes(platform)) platforms.push(platform)
      }
      continue
    }
    const match = PLATFORM_DIGEST_PATTERN.exec(line)
    if (!match) continue
    const [, platform, image, manifest, config] = match
    if (!entries.has(image)) entries.set(image, new Map())
    const byPlatform = entries.get(image)
    const prior = byPlatform.get(platform)
    if (prior && (prior.manifest !== manifest || prior.config !== config)) {
      throw new Error(`release image digest evidence repeats ${image} for ${platform}`)
    }
    byPlatform.set(platform, { manifest, config })
  }
  return { platforms, entries }
}

export function formatImageStringRecord({ tag, registry, commit, images, platforms }) {
  const platformList = platforms ?? RELEASE_PLATFORMS
  if (!Array.isArray(images) || images.length === 0) {
    throw new Error('release image digest record must contain at least one image')
  }
  const lines = [
    '# openflare release-train image digests',
    `# tag: ${tag}`,
    `# platforms: ${platformList.join(',')}`,
    `# registry: ${registry}`,
  ]
  if (commit) lines.push(`# commit: ${commit}`)
  lines.push(
    "# Recorded from this build's own buildx metadata — digests are",
    '# never re-resolved from mutable tags after the push.'
  )
  const seen = new Set()
  for (const image of images) {
    if (seen.has(image.name)) {
      throw new Error(`release image digest record repeats ${image.name}`)
    }
    seen.add(image.name)
    lines.push(`# image: ${image.name}`)
    lines.push(`${image.repository}@${image.index}`)
    for (const platform of platformList) {
      const record = image.platforms?.[platform]
      if (!record) {
        throw new Error(`release image digest record is missing ${platform} for ${image.name}`)
      }
      lines.push(formatPlatformDigestComment(platform, image.name, record.manifest, record.config))
    }
  }
  return `${lines.join('\n')}\n`
}

export function assembleManifestRecords(partsDir, { registry, tag }) {
  const images = []
  for (const leg of RELEASE_LEGS) {
    const text = readFileSync(join(partsDir, `${leg}.txt`), 'utf8')
    const platformRecordsByImage = parsePlatformDigestComments(text).entries
    let count = 0
    for (const raw of text.split(/\r?\n/)) {
      const match = /^IMAGE (.+)@(sha256:[0-9a-f]{64})$/.exec(raw.trim())
      if (!match) continue
      const [, repository, index] = match
      const name = imageNameFromRepository(repository)
      const platforms = {}
      const records = platformRecordsByImage.get(name)
      if (!records) throw new Error(`manifest evidence for ${name} carries no platform digests`)
      for (const platform of RELEASE_PLATFORMS) {
        const record = records.get(platform)
        if (!record) throw new Error(`manifest evidence for ${name} is missing ${platform}`)
        platforms[platform] = record
      }
      images.push({ name, repository, index, platforms })
      count += 1
    }
    if (count === 0) throw new Error(`manifest evidence for leg ${leg} records no images`)
  }
  if (images.length !== 13) {
    throw new Error(`expected 13 recorded image digests, found ${images.length}`)
  }
  return { images, registry, tag }
}

export function dockerManifestPlatforms(image, { execFile = execFileSync } = {}) {
  const raw = execFile('docker', ['buildx', 'imagetools', 'inspect', image, '--raw'], {
    encoding: 'utf8',
  })
  let manifest
  try {
    manifest = JSON.parse(raw)
  } catch {
    throw new Error(`registry returned unreadable manifest JSON for ${image}`)
  }
  const found = []
  for (const entry of manifest.manifests ?? []) {
    const platform = entry?.platform
    if (!platform?.os || !platform?.architecture) continue
    const coordinate = `${platform.os}/${platform.architecture}`
    if (RELEASE_PLATFORMS.includes(coordinate) && !found.includes(coordinate))
      found.push(coordinate)
  }
  return found
}

export function verifyManifestPlatforms(image, { execFile = execFileSync } = {}) {
  const found = dockerManifestPlatforms(image, { execFile })
  const missing = RELEASE_PLATFORMS.filter((platform) => !found.includes(platform))
  if (missing.length) {
    throw new Error(
      `${image} does not expose ${missing.join(', ')}; found ${found.join(', ') || 'none'}`
    )
  }
  return found
}

function runDocker(args, { execFile = execFileSync, input = undefined } = {}) {
  return execFile('docker', args, {
    encoding: 'utf8',
    stdio: input ? ['pipe', 'pipe', 'inherit'] : undefined,
  })
}

const INDEX_MEDIA_TYPES = Object.freeze([
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
])
const IMAGE_MANIFEST_MEDIA_TYPES = Object.freeze([
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
])
// Registry answers that mean "this reference does not exist". Anything else
// (auth, network, rate limit) is not proof of absence and fails closed.
const MISSING_MANIFEST_PATTERN = /(?::\s*not found\b|\bmanifest unknown\b|\bMANIFEST_UNKNOWN\b)/i

export function isMissingManifestError(error) {
  const text = `${error?.message ?? ''}\n${error?.stderr ?? ''}`
  return MISSING_MANIFEST_PATTERN.test(text)
}

/** Read a manifest or index exactly as the registry serves it. With
 *  `allowMissing`, a definite "not found" answer returns null; every other
 *  failure is rethrown. */
export function inspectRawManifest(
  reference,
  { execFile = execFileSync, allowMissing = false } = {}
) {
  let raw
  try {
    raw = execFile('docker', ['buildx', 'imagetools', 'inspect', reference, '--raw'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    if (allowMissing && isMissingManifestError(error)) return null
    const detail = String(error?.stderr ?? '').trim() || (error?.message ?? String(error))
    throw new Error(`unable to inspect ${reference}: ${detail}`, { cause: error })
  }
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error(`registry returned unreadable manifest JSON for ${reference}`)
  }
}

function isIndex(manifest) {
  return INDEX_MEDIA_TYPES.includes(manifest?.mediaType) || Array.isArray(manifest?.manifests)
}

function isAttestationDescriptor(descriptor) {
  return (
    descriptor?.annotations?.['vnd.docker.reference.type'] === 'attestation-manifest' ||
    (descriptor?.platform?.os === 'unknown' && descriptor?.platform?.architecture === 'unknown')
  )
}

/** Image manifest digests of an index, grouped by `os/architecture`.
 *  Attestation manifests are not runnable images and are left out. */
export function indexPlatformManifests(index) {
  const byPlatform = new Map()
  for (const descriptor of index?.manifests ?? []) {
    if (isAttestationDescriptor(descriptor)) continue
    const platform = descriptor?.platform
    const coordinate =
      platform?.os && platform?.architecture ? `${platform.os}/${platform.architecture}` : 'unknown'
    if (!DIGEST_PATTERN.test(descriptor?.digest ?? '')) {
      throw new Error(`index lists a malformed manifest digest for ${coordinate}`)
    }
    if (!byPlatform.has(coordinate)) byPlatform.set(coordinate, [])
    byPlatform.get(coordinate).push(descriptor.digest)
  }
  return byPlatform
}

function splitDigestReference(reference) {
  const at = reference.lastIndexOf('@')
  if (at < 0 || !DIGEST_PATTERN.test(reference.slice(at + 1))) {
    throw new Error(`expected a repository@sha256 reference, got ${reference}`)
  }
  return { repository: reference.slice(0, at), digest: reference.slice(at + 1) }
}

function imageManifestConfig(reference, manifest) {
  if (manifest?.mediaType && !IMAGE_MANIFEST_MEDIA_TYPES.includes(manifest.mediaType)) {
    throw new Error(`${reference} is not an image manifest: ${manifest.mediaType}`)
  }
  const config = manifest?.config?.digest
  if (!DIGEST_PATTERN.test(config ?? '')) {
    throw new Error(`${reference} carries no valid image config digest`)
  }
  return config
}

/** Resolve the platform image manifest behind a pushed-by-digest build.
 *  Accepts either an image manifest or a single-platform index (the shape
 *  BuildKit pushes when attestations are attached); the index must hold
 *  exactly one image manifest, for exactly `platform`. */
export function resolvePlatformManifest(reference, platform, { execFile = execFileSync } = {}) {
  const { repository, digest } = splitDigestReference(reference)
  const pushed = inspectRawManifest(reference, { execFile })
  if (!isIndex(pushed)) {
    return { manifest: digest, config: imageManifestConfig(reference, pushed) }
  }
  const byPlatform = indexPlatformManifests(pushed)
  const candidates = byPlatform.get(platform) ?? []
  const others = [...byPlatform.keys()].filter((coordinate) => coordinate !== platform)
  if (candidates.length !== 1 || others.length > 0) {
    throw new Error(
      `${reference} must hold exactly one ${platform} image manifest; found ${
        [...byPlatform.entries()]
          .map(([coordinate, digests]) => `${coordinate} x${digests.length}`)
          .join(', ') || 'none'
      }`
    )
  }
  const manifestReference = `${repository}@${candidates[0]}`
  const image = inspectRawManifest(manifestReference, { execFile })
  return { manifest: candidates[0], config: imageManifestConfig(manifestReference, image) }
}

/** Platform image manifests of an already-published tag, or null when the
 *  tag does not exist. */
export function publishedPlatformManifests(reference, { execFile = execFileSync } = {}) {
  const published = inspectRawManifest(reference, { execFile, allowMissing: true })
  if (published === null) return null
  if (!isIndex(published)) {
    return { index: false, platforms: new Map() }
  }
  return { index: true, platforms: indexPlatformManifests(published) }
}

function describePlatformManifests(published) {
  if (!published.index) return 'a single image manifest (not a manifest list)'
  return (
    [...published.platforms.entries()]
      .map(([platform, digests]) => `${platform}=${digests.join('+')}`)
      .join(', ') || 'no platform manifests'
  )
}

/** True when the published index holds exactly the expected image manifests:
 *  one per release platform and nothing else. */
export function publishedMatches(published, expected) {
  if (!published?.index) return false
  if (published.platforms.size !== RELEASE_PLATFORMS.length) return false
  return RELEASE_PLATFORMS.every((platform) => {
    const digests = published.platforms.get(platform) ?? []
    return digests.length === 1 && digests[0] === expected[platform].manifest
  })
}

export function createLegManifests({
  leg,
  tag,
  partsDir,
  outDir,
  execFile = execFileSync,
  log = (message) => process.stderr.write(`${message}\n`),
}) {
  const byPlatform = new Map()
  for (const platform of RELEASE_PLATFORMS) {
    const arch = RELEASE_PLATFORM_ARCH[platform]
    const file = join(partsDir, `${leg}-${arch}.txt`)
    const entries = parseSinglePlatformArtifact(readFileSync(file, 'utf8'), platform)
    byPlatform.set(platform, new Map(entries.map((entry) => [entry.repository, entry])))
  }
  const [primaryPlatform] = RELEASE_PLATFORMS
  const primary = byPlatform.get(primaryPlatform)
  if (!primary || primary.size === 0) {
    throw new Error(`leg ${leg} has no ${primaryPlatform} builds`)
  }
  for (const platform of RELEASE_PLATFORMS.slice(1)) {
    const keys = [...byPlatform.get(platform).keys()]
    if (keys.length !== primary.size || keys.some((repository) => !primary.has(repository))) {
      throw new Error(`leg ${leg} ${platform} builds do not match the ${primaryPlatform} image set`)
    }
  }
  const lines = []
  const indexLines = []
  for (const repository of primary.keys()) {
    const references = []
    const platforms = {}
    for (const platform of RELEASE_PLATFORMS) {
      const entry = byPlatform.get(platform).get(repository)
      if (!entry) {
        throw new Error(`leg ${leg} is missing ${platform} build for ${repository}`)
      }
      const reference = `${repository}@${entry.manifest}`
      const resolved = resolvePlatformManifest(reference, platform, { execFile })
      if (resolved.config !== entry.config) {
        throw new Error(
          `${reference} resolves to ${platform} config ${resolved.config} but the build evidence records ${entry.config}`
        )
      }
      references.push(reference)
      platforms[platform] = resolved
    }
    const target = `${repository}:${tag}`
    const existing = publishedPlatformManifests(target, { execFile })
    if (existing === null) {
      runDocker(['buildx', 'imagetools', 'create', '-t', target, ...references], { execFile })
      const created = publishedPlatformManifests(target, { execFile })
      if (!publishedMatches(created, platforms)) {
        throw new Error(
          `${target} does not hold the combined platform manifests after creation: ${
            created ? describePlatformManifests(created) : 'tag not found'
          }`
        )
      }
    } else if (publishedMatches(existing, platforms)) {
      log(`${target} already holds these platform manifests; leaving the published tag unchanged`)
    } else {
      throw new Error(
        `refusing to retag ${target}: it already points at ${describePlatformManifests(
          existing
        )}, but this run built ${RELEASE_PLATFORMS.map(
          (platform) => `${platform}=${platforms[platform].manifest}`
        ).join(', ')}. A published release tag is never moved; cut a new tag instead`
      )
    }
    const index = runDocker(
      ['buildx', 'imagetools', 'inspect', target, '--format', '{{.Manifest.Digest}}'],
      { execFile }
    ).trim()
    if (!DIGEST_PATTERN.test(index)) {
      throw new Error(`manifest list for ${target} resolved no digest: ${index}`)
    }
    // Bind the recorded index digest to the verified content: re-read it by
    // digest so a tag moved between the checks above cannot be recorded.
    if (
      !publishedMatches(
        publishedPlatformManifests(`${repository}@${index}`, { execFile }),
        platforms
      )
    ) {
      throw new Error(
        `manifest list ${repository}@${index} does not hold the combined platform manifests`
      )
    }
    for (const platform of RELEASE_PLATFORMS) {
      lines.push(
        formatPlatformDigestComment(
          platform,
          imageNameFromRepository(repository),
          platforms[platform].manifest,
          platforms[platform].config
        )
      )
    }
    indexLines.push(`IMAGE ${repository}@${index}`)
  }
  mkdirSync(outDir, { recursive: true })
  writeFileSync(join(outDir, `${leg}.txt`), `${lines.join('\n')}\n${indexLines.join('\n')}\n`)
  return indexLines
}

function parseArgs(argv) {
  const [command, ...rest] = argv
  const options = {}
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]
    if (!arg.startsWith('--')) throw new Error(`unexpected argument: ${arg}`)
    const key = arg.slice(2)
    const value = rest[index + 1]
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`missing value for ${arg}`)
    }
    options[key] = value
    index += 1
  }
  return { command, options }
}

function requireOption(options, name) {
  if (!options[name]) throw new Error(`missing --${name}`)
  return options[name]
}

export function main(argv, { execFile = execFileSync } = {}) {
  const { command, options } = parseArgs(argv)
  if (command === 'manifest') {
    requireOption(options, 'registry')
    const indexLines = createLegManifests({
      leg: requireOption(options, 'leg'),
      tag: requireOption(options, 'tag'),
      partsDir: resolve(requireOption(options, 'parts')),
      outDir: resolve(requireOption(options, 'out')),
      execFile,
    })
    for (const line of indexLines) process.stdout.write(`${line}\n`)
    return
  }
  if (command === 'config') {
    // Config digest of a pushed-by-digest platform build. With attestations
    // buildx's metadata file omits containerimage.config.digest, so the
    // image legs read it back from the registry here.
    const { config } = resolvePlatformManifest(
      requireOption(options, 'reference'),
      requireOption(options, 'platform'),
      { execFile }
    )
    process.stdout.write(`${config}\n`)
    return
  }
  if (command === 'record') {
    const partsDir = resolve(requireOption(options, 'parts'))
    const { images, registry, tag } = assembleManifestRecords(partsDir, {
      registry: requireOption(options, 'registry'),
      tag: requireOption(options, 'tag'),
    })
    const text = formatImageStringRecord({
      tag,
      registry,
      commit: options.commit ?? '',
      images,
      platforms: RELEASE_PLATFORMS,
    })
    const out = resolve(requireOption(options, 'out'))
    writeFileSync(out, text)
    process.stdout.write(text)
    return
  }
  if (command === 'verify') {
    let images
    if (options.images) {
      images = options.images
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean)
    } else {
      images = readdirSync(requireOption(options, 'parts'))
        .filter((name) => /\.txt$/.test(name))
        .map((name) => join(requireOption(options, 'parts'), name))
        .flatMap((file) =>
          readFileSync(file, 'utf8')
            .split(/\r?\n/)
            .filter((line) => /^IMAGE /.test(line))
            .map((line) => line.replace(/^IMAGE /, ''))
        )
    }
    if (images.length === 0) throw new Error('no manifest image records to verify')
    for (const image of images) {
      const found = verifyManifestPlatforms(image, { execFile })
      process.stdout.write(`${image}: ${found.join(', ')}\n`)
    }
    return
  }
  throw new Error(`unknown command: ${command}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`FATAL: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}
