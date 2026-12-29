#!/usr/bin/env node
// Single source of truth for the release version: packages/control/package.json.
// Rewrites the OPENFLARE_IMAGE_TAG defaults in compose files and the pinned
// image assertions in the all-in-one and node compose tests. These defaults serve repo
// development only — installs/upgrades always write an explicit tag into .env.
//
//   node scripts/sync-version.mjs           rewrite drifted files in place
//   node scripts/sync-version.mjs --check   exit 1 listing drifted files (CI)
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const CHECK = process.argv.includes('--check')
const root = process.cwd()
const version = JSON.parse(readFileSync('packages/control/package.json', 'utf8')).version
const tag = `v${version}`

const testFiles = ['scripts/test/all-in-one-compose.test.mjs', 'scripts/test/node-compose.test.mjs']
const versionFiles = ['packages/control/src/version.ts']

const composeRe = /(\$\{OPENFLARE_IMAGE_TAG:-)v\d+\.\d+\.\d+(?:-rc\.\d+)?/g
const testRe = /(ghcr\.io\/becoolme\/openflare-[a-z-]+:)v\d+\.\d+\.\d+(?:-rc\.\d+)?/g
const versionRe = /(export const OPENFLARE_VERSION = ')v?\d+\.\d+\.\d+(?:-rc\.\d+)?(')/g

function isComposeFile(name) {
  return /^(?:docker-)?compose(?:[.-][^/]+)?\.ya?ml$/.test(name)
}

function collectComposeFiles(directory) {
  const files = []
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )) {
    if (['.git', 'node_modules', 'coverage', 'dist'].includes(entry.name)) continue
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      // A nested checkout ships its own compose files and owns their version
      // pins; it is not part of this repository's release train.
      if (existsSync(join(path, '.git'))) continue
      files.push(...collectComposeFiles(path))
    } else if (entry.isFile() && isComposeFile(entry.name)) {
      files.push(path)
    }
  }
  return files
}

const composeFiles = collectComposeFiles(root).map((file) => relative(root, file))
const drifted = []
let rewritten = 0
let composePinCount = 0

for (const file of [...composeFiles, ...testFiles, ...versionFiles]) {
  const re = composeFiles.includes(file) ? composeRe : testFiles.includes(file) ? testRe : versionRe
  const before = readFileSync(file, 'utf8')
  const matches = before.match(re) ?? []
  if (composeFiles.includes(file)) composePinCount += matches.length
  if (matches.length === 0) {
    if (!composeFiles.includes(file)) drifted.push(`${file}: no ${tag} pins found`)
    continue
  }
  const after = before.replace(re, versionFiles.includes(file) ? `$1${version}$2` : `$1${tag}`)
  const pinned = versionFiles.includes(file) ? `${version}'` : tag
  const count = matches.filter((match) => !match.endsWith(pinned)).length
  if (count > 0 && CHECK) drifted.push(`${file}: ${count} pin(s) out of sync with ${tag}`)
  if (count > 0 && !CHECK) {
    writeFileSync(file, after)
    rewritten += count
    console.log(`sync-version: ${file}: rewrote ${count} pin(s) to ${tag}`)
  }
}

// Verify every compose default against the same source of truth after any
// rewrite. This is deliberately an all-compose-files scan, not a hard-coded
// inventory: every shipped overlay (including the test overlays) must
// drift-check together, and a future compose file cannot bypass the gate by
// omission. Because the regex is rewritten by the loop above, reread files in
// write mode; in check mode the original content is the evidence.
let checkedComposePins = 0
for (const file of composeFiles) {
  const text = readFileSync(file, 'utf8')
  const matches = [...text.matchAll(composeRe)].map((match) => match[0])
  checkedComposePins += matches.length
  const bad = matches.filter((match) => !match.endsWith(tag))
  if (CHECK && bad.length && !drifted.some((entry) => entry.startsWith(`${file}:`))) {
    drifted.push(`${file}: ${bad.length} pin(s) out of sync with ${tag}`)
  }
}
if (composePinCount === 0) {
  drifted.push('compose files: no OPENFLARE_IMAGE_TAG defaults found')
} else if (!CHECK && checkedComposePins !== composePinCount) {
  drifted.push('compose files: pin count changed while rewriting; rerun the check')
}

if (drifted.length) {
  for (const d of drifted) console.error(`sync-version: DRIFT — ${d}`)
  if (CHECK) {
    console.error(
      'sync-version: run `pnpm sync:version` to rewrite pins from packages/control/package.json'
    )
    process.exit(1)
  }
}
if (!drifted.length)
  console.log(
    `sync-version: all pins consistent with ${tag}${CHECK ? ' (check)' : rewritten ? '' : ', nothing to do'}`
  )
