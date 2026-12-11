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
//   IMAGE ghcr.io/becoolme/openflare-plane@sha256:<manifest> CONFIG sha256:<config>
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

function runDocker(args, { execFile = execFileSync, input } = {}) {
  return execFile('docker', args, {
    encoding: 'utf8',
    stdio: input ? ['pipe', 'pipe', 'inherit'] : undefined,
  })
}

export function createLegManifests({ leg, tag, partsDir, outDir, execFile = execFileSync }) {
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
      references.push(`${repository}@${entry.manifest}`)
      platforms[platform] = { manifest: entry.manifest, config: entry.config }
    }
    runDocker(['buildx', 'imagetools', 'create', '-t', `${repository}:${tag}`, ...references], {
      execFile,
    })
    const index = runDocker(
      [
        'buildx',
        'imagetools',
        'inspect',
        `${repository}:${tag}`,
        '--format',
        '{{.Manifest.Digest}}',
      ],
      { execFile }
    ).trim()
    if (!DIGEST_PATTERN.test(index)) {
      throw new Error(`manifest list for ${repository}:${tag} resolved no digest: ${index}`)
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
    const indexLines = createLegManifests({
      leg: requireOption(options, 'leg'),
      tag: requireOption(options, 'tag'),
      registry: requireOption(options, 'registry'),
      partsDir: resolve(requireOption(options, 'parts')),
      outDir: resolve(requireOption(options, 'out')),
      execFile,
    })
    for (const line of indexLines) process.stdout.write(`${line}\n`)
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
