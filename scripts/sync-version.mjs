#!/usr/bin/env node
// Single source of truth for the release version: packages/control/package.json.
// Rewrites the OPENFLARE_IMAGE_TAG defaults in compose files and the pinned
// image assertions in the all-in-one compose test. These defaults serve repo
// development only — installs/upgrades always write an explicit tag into .env.
//
//   node scripts/sync-version.mjs           rewrite drifted files in place
//   node scripts/sync-version.mjs --check   exit 1 listing drifted files (CI)
import { readFileSync, writeFileSync } from 'node:fs'

const CHECK = process.argv.includes('--check')
const version = JSON.parse(readFileSync('packages/control/package.json', 'utf8')).version
const tag = `v${version}`

const composeFiles = [
  'docker-compose.all-in-one.yml',
  'docker-compose.all-in-one.containers.yml',
  'docker-compose.all-in-one.standalone-containers.yml',
  'docker-compose.all-in-one.multinode.yml',
  'deploy/docker/node/docker-compose.yml',
]
const testFiles = ['scripts/test/all-in-one-compose.test.mjs']
const versionFiles = ['packages/control/src/version.ts']

const composeRe = /(\$\{OPENFLARE_IMAGE_TAG:-)v\d+\.\d+\.\d+/g
const testRe = /(ghcr\.io\/becoolme\/openflare-[a-z-]+:)v\d+\.\d+\.\d+/g
const versionRe = /(export const OPENFLARE_VERSION = ')v?\d+\.\d+\.\d+(')/g

const drifted = []
let rewritten = 0
for (const file of [...composeFiles, ...testFiles, ...versionFiles]) {
  const re = composeFiles.includes(file) ? composeRe : testFiles.includes(file) ? testRe : versionRe
  const before = readFileSync(file, 'utf8')
  const after = before.replace(re, versionFiles.includes(file) ? `$1${version}$2` : `$1${tag}`)
  if (after === before) {
    if (!before.match(re)) drifted.push(`${file}: no ${tag} pins found`)
    continue
  }
  const pinned = versionFiles.includes(file) ? `${version}'` : tag
  const count = (before.match(re) || []).filter((m) => !m.endsWith(pinned)).length
  if (CHECK) drifted.push(`${file}: ${count} pin(s) out of sync with ${tag}`)
  else {
    writeFileSync(file, after)
    rewritten += count
    console.log(`sync-version: ${file}: rewrote ${count} pin(s) to ${tag}`)
  }
}
// verify every pin (not just drifted ones) matches the source of truth
for (const file of [...composeFiles, ...testFiles, ...versionFiles]) {
  const re = composeFiles.includes(file) ? composeRe : testFiles.includes(file) ? testRe : versionRe
  const expected = versionFiles.includes(file) ? version : tag
  const bad = (readFileSync(file, 'utf8').match(re) || []).filter((m) => !m.includes(expected))
  if (CHECK && bad.length && !drifted.some((d) => d.startsWith(file)))
    drifted.push(`${file}: ${bad.length} pin(s) out of sync with ${tag}`)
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
