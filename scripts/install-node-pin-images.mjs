#!/usr/bin/env node
// install-node image pinning — rewrites the cell compose project so every
// first-party image is referenced by the exact digest recorded in the signed
// release evidence, never by its tag alone.
//
//   node scripts/install-node-pin-images.mjs \
//     --digests <verified image-digests.txt> --tag <release tag> \
//     --compose <checkout compose> --out <project compose>
//
// The evidence file must already be signature-verified
// (scripts/install/node-release-digests.sh); this step only parses it with
// the same parser the release stamping uses and refuses anything that does
// not match the requested release exactly. References keep the
// ${OPENFLARE_REGISTRY:-...} prefix so a mirror that copies manifests
// unchanged still resolves, but the tag is written literally next to the
// digest: the project then states exactly what it runs, and moving a node to
// another release means re-running install-node.sh with the new tag.

import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseReleaseImageDigests } from './release/stamp-compose-digests.mjs'

export const NODE_IMAGE_NAMES = Object.freeze([
  'openflare-host',
  'openflare-cell-controller',
  'openflare-provider',
  'openflare-sql',
  // Opt-in `update` profile; still pinned so enabling it never pulls by tag.
  'openflare-updater',
])

const RELEASE_TAG_PATTERN =
  /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-rc\.(?:0|[1-9]\d*))?$/
const FIRST_PARTY_REFERENCE_PATTERN =
  /(openflare-[a-z0-9-]+):\$\{OPENFLARE_IMAGE_TAG:-[^}\s]+\}(@[^\s},"']*)?/g
const IMAGE_LINE_PATTERN = /^\s*image:\s*(.+?)\s*$/

/**
 * @param {string} text compose file content
 * @param {string} digestsText signature-verified release evidence
 * @param {string} tag release tag the evidence must describe
 */
export function pinNodeComposeText(text, digestsText, tag) {
  if (!RELEASE_TAG_PATTERN.test(tag)) {
    throw new Error(`${tag} is not a release tag; node installs only run signed release images`)
  }
  const evidence = parseReleaseImageDigests(digestsText)
  if (evidence.tag !== tag) {
    throw new Error(
      `release image digest evidence describes ${evidence.tag}, not the requested ${tag}`
    )
  }
  const used = new Set()
  const pinned = text.replace(FIRST_PARTY_REFERENCE_PATTERN, (_match, name, suffix) => {
    if (suffix && !/^@sha256:[0-9a-f]{64}$/.test(suffix)) {
      throw new Error(`${name} carries a malformed digest suffix`)
    }
    const digest = evidence.entries.get(name)
    if (!digest) throw new Error(`release image digest evidence has no entry for ${name}`)
    used.add(name)
    return `${name}:${tag}@${digest}`
  })

  const missing = NODE_IMAGE_NAMES.filter((name) => !used.has(name))
  if (missing.length) {
    throw new Error(`node compose does not reference ${missing.join(', ')}; refusing to pin`)
  }
  // Fail closed on any first-party image the pattern above did not cover
  // (a literal tag, another variable): it would otherwise be pulled by tag.
  for (const line of pinned.split('\n')) {
    const match = IMAGE_LINE_PATTERN.exec(line)
    if (!match) continue
    const reference = match[1]
    if (/openflare-[a-z0-9-]+/.test(reference) && !/@sha256:[0-9a-f]{64}$/.test(reference)) {
      throw new Error(`first-party image is not digest-pinned: ${reference}`)
    }
  }
  return { text: pinned, used }
}

function parseArgs(argv) {
  /** @type {Record<string, string>} */
  const args = {}
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]
    if (!['--digests', '--tag', '--compose', '--out'].includes(flag)) {
      throw new Error(`unknown argument: ${flag}`)
    }
    const value = argv[index + 1]
    if (value === undefined) throw new Error(`${flag} requires a value`)
    args[flag.slice(2)] = value
  }
  for (const required of ['digests', 'tag', 'compose', 'out']) {
    if (!args[required]) throw new Error(`--${required} is required`)
  }
  return args
}

const invokedAsScript = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (invokedAsScript) {
  try {
    const args = parseArgs(process.argv.slice(2))
    const result = pinNodeComposeText(
      readFileSync(args.compose, 'utf8'),
      readFileSync(args.digests, 'utf8'),
      args.tag
    )
    const tmp = `${args.out}.tmp.${process.pid}`
    writeFileSync(tmp, result.text, { mode: 0o644 })
    renameSync(tmp, args.out)
    console.error(
      `install-node: pinned ${[...result.used].sort().join(', ')} to ${args.tag} release digests`
    )
  } catch (error) {
    console.error(`install-node: error: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
