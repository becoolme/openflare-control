#!/usr/bin/env node
// Stamp the release-train image digests recorded by the release workflow into
// copies of the shipped compose files. The git tag cannot contain these
// digests (the images do not exist when the tag is cut), so the release
// publishes these stamped files as a compose bundle whose exact sha256 is
// bound into the signed image-digests.txt release evidence.
//
//   node scripts/release/stamp-compose-digests.mjs \
//     --checkout . --digests dist/release-assets/image-digests.txt \
//     --out dist/compose-stamped

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

export const RELEASE_TRAIN_IMAGE_NAMES = Object.freeze([
  'openflare-host',
  'openflare-provider',
  'openflare-sql',
  'openflare-cell-controller',
  'openflare-container-agent',
  'openflare-plane',
  'openflare-console',
  'openflare-updater',
  'openflare-git-builder',
  'openflare-git-runner',
  'openflare-cell-router',
  'openflare-backup-runner',
  'openflare-build-runner',
])

const DIGEST_LINE_PATTERN = /^([^\s@]+)@(sha256:[0-9a-f]{64})$/
const RELEASE_TAG_PATTERN =
  /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-rc\.(?:0|[1-9]\d*))?$/
const IMAGE_REFERENCE_PATTERN =
  /(openflare-[a-z0-9-]+):\$\{OPENFLARE_IMAGE_TAG:-([^}\s]+)\}(?:@sha256:[0-9a-f]{64})?/g
const PINNED_REFERENCE_SCAN_PATTERN =
  /openflare-[a-z0-9-]+:\$\{OPENFLARE_IMAGE_TAG:-[^}\s]+\}(@[^\s},"']*)?/g

export function parseReleaseImageDigests(text) {
  const entries = new Map()
  let tag = null
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue
    if (line.startsWith('#')) {
      const tagMatch = /^#\s*tag:\s*(\S+)\s*$/.exec(line)
      if (tagMatch) {
        if (tag !== null && tag !== tagMatch[1]) {
          throw new Error('release image digest evidence carries conflicting tag headers')
        }
        tag = tagMatch[1]
      }
      continue
    }
    const match = DIGEST_LINE_PATTERN.exec(line)
    if (!match) throw new Error(`malformed release image digest evidence line: ${line}`)
    const [, repository, digest] = match
    const name = repository.slice(repository.lastIndexOf('/') + 1)
    if (!RELEASE_TRAIN_IMAGE_NAMES.includes(name)) {
      throw new Error(`release image digest evidence names an unknown release-train image: ${name}`)
    }
    if (entries.has(name)) throw new Error(`release image digest evidence repeats ${name}`)
    entries.set(name, digest)
  }
  if (!tag) throw new Error('release image digest evidence has no # tag header')
  if (!RELEASE_TAG_PATTERN.test(tag)) {
    throw new Error(`release image digest evidence carries a malformed release tag: ${tag}`)
  }
  const missing = RELEASE_TRAIN_IMAGE_NAMES.filter((name) => !entries.has(name))
  if (missing.length) {
    throw new Error(`release image digest evidence is incomplete; missing ${missing.join(', ')}`)
  }
  return { tag, entries }
}

function isComposeFile(name) {
  return /^(?:docker-)?compose(?:[.-][^/]+)?\.ya?ml$/.test(name)
}

export function collectComposeFiles(directory) {
  const files = []
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )) {
    if (['.git', 'node_modules', 'coverage', 'dist'].includes(entry.name)) continue
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      // Nested checkouts are independent repositories with their own release
      // coordinates, just like the contract-matrix Runtime checkout.
      if (existsSync(join(path, '.git'))) continue
      files.push(...collectComposeFiles(path))
    } else if (entry.isFile() && isComposeFile(entry.name)) {
      files.push(path)
    }
  }
  return files
}

export function stampComposeText(text, { tag, entries }, file = '<compose>') {
  for (const match of text.matchAll(PINNED_REFERENCE_SCAN_PATTERN)) {
    const suffix = match[1]
    if (suffix && !/^@sha256:[0-9a-f]{64}$/.test(suffix)) {
      throw new Error(`${file}: first-party image reference carries a malformed digest suffix`)
    }
  }
  let count = 0
  const used = new Set()
  const stamped = text.replace(IMAGE_REFERENCE_PATTERN, (_match, name, defaultTag) => {
    if (defaultTag !== tag) {
      throw new Error(`${file}: ${name} uses compose default ${defaultTag}, not release tag ${tag}`)
    }
    const digest = entries.get(name)
    if (!digest) throw new Error(`${file}: release image digest evidence has no entry for ${name}`)
    count += 1
    used.add(name)
    return `${name}:\${OPENFLARE_IMAGE_TAG:-${tag}}@${digest}`
  })
  return { text: stamped, count, used }
}

export function stampComposeTree({ checkout, digestsFile, outDir }) {
  // The output directory becomes the release tarball verbatim. Never merge
  // into caller-supplied content: a stale file would otherwise be published
  // under the signed compose hash even though it was not stamped here.
  if (existsSync(outDir)) {
    let entries
    try {
      entries = readdirSync(outDir)
    } catch {
      throw new Error(`compose stamping output path is not a directory: ${outDir}`)
    }
    if (entries.length > 0) {
      throw new Error(`compose stamping output directory must be empty: ${outDir}`)
    }
  }
  const evidence = parseReleaseImageDigests(readFileSync(digestsFile, 'utf8'))
  const files = collectComposeFiles(checkout)
  const stampedFiles = []
  const used = new Set()
  let referenceCount = 0

  for (const file of files) {
    const displayPath = relative(checkout, file)
    const result = stampComposeText(readFileSync(file, 'utf8'), evidence, displayPath)
    if (result.count === 0) continue
    for (const name of result.used) used.add(name)
    referenceCount += result.count
    const outputPath = join(outDir, displayPath)
    mkdirSync(dirname(outputPath), { recursive: true })
    writeFileSync(outputPath, result.text, { mode: 0o644 })
    stampedFiles.push(displayPath)
  }

  if (referenceCount === 0) {
    throw new Error('no OPENFLARE_IMAGE_TAG first-party compose references found')
  }
  const missing = RELEASE_TRAIN_IMAGE_NAMES.filter((name) => !used.has(name))
  if (missing.length) {
    throw new Error(
      `stamped compose inventory does not consume the complete release train; missing ${missing.join(', ')}`
    )
  }
  return { tag: evidence.tag, stampedFiles, referenceCount }
}

function parseArgs(argv) {
  /** @type {{ checkout: string, digestsFile?: string, outDir?: string }} */
  const args = { checkout: '.' }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--checkout' || arg === '--digests' || arg === '--out') {
      if (index + 1 >= argv.length) throw new Error(`${arg} requires a value`)
      const value = argv[index + 1]
      if (arg === '--checkout') args.checkout = value
      if (arg === '--digests') args.digestsFile = value
      if (arg === '--out') args.outDir = value
      index += 1
      continue
    }
    throw new Error(`unknown argument: ${arg}`)
  }
  if (!args.digestsFile) throw new Error('--digests is required')
  if (!args.outDir) throw new Error('--out is required')
  return /** @type {{ checkout: string, digestsFile: string, outDir: string }} */ (args)
}

const invokedAsScript = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (invokedAsScript) {
  try {
    const result = stampComposeTree(parseArgs(process.argv.slice(2)))
    console.log(
      `stamped ${result.referenceCount} first-party image references in ${result.stampedFiles.length} compose file(s) for ${result.tag}`
    )
    for (const file of result.stampedFiles) console.log(`  ${file}`)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
