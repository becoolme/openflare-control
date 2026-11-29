#!/usr/bin/env node
// Cut a release: validate release readiness, tag, push, and verify what the
// in-panel update check will see afterwards.
//
//   node scripts/cut-release.mjs v0.7.5           validate, tag, push
//   node scripts/cut-release.mjs v0.7.5 --check   validate only, no side effects
//   node scripts/cut-release.mjs v0.7.5 --verify  post-publish anonymous GHCR verification
//   node scripts/cut-release.mjs v0.7.5 --yes     skip the confirmation prompt
//
// The editorial parts stay manual: bump packages/control's version and turn
// the CHANGELOG "unreleased" entry into the release version in the final PR
// before running this. Everything mechanical is validated or executed here.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import {
  isStableVersion,
  compareStableVersions,
  latestStableVersion,
} from '../apps/updater/lib/semver.mjs'
import {
  RELEASE_IMAGE_NAMES,
  listGhcrTags,
  ghcrRepository,
  queryReleaseUpdate,
} from '../apps/updater/lib/registry.mjs'

const REGISTRY = 'ghcr.io/becoolme'

const fail = (msg) => {
  console.error(`release: FAIL — ${msg}`)
  process.exit(1)
}
const ok = (msg) => console.log(`release: ok — ${msg}`)
const git = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim()

const args = process.argv.slice(2)
const tag = args.find((a) => a.startsWith('v'))
const CHECK = args.includes('--check')
const VERIFY = args.includes('--verify')
const YES = args.includes('--yes')
if (!tag) fail('usage: node scripts/cut-release.mjs vX.Y.Z [--check|--verify|--yes]')
if (!isStableVersion(tag)) fail(`${tag} is not a strict stable semver tag (vX.Y.Z)`)
const version = tag.slice(1)

// ---------------------------------------------------------------- verify
if (VERIFY) {
  console.log(`release: verifying ${tag} anonymously on ${REGISTRY}`)
  let missing = 0
  for (const image of RELEASE_IMAGE_NAMES) {
    const repo = ghcrRepository(REGISTRY, image)
    try {
      const tags = await listGhcrTags(repo)
      if (tags.includes(tag)) ok(`${image}: ${tag} is anonymously pullable`)
      else {
        console.error(`release: MISSING — ${image} has no ${tag} tag (publish incomplete?)`)
        missing++
      }
    } catch (error) {
      console.error(
        `release: ERROR — ${image}: ${error.message} (private package? see operations.md)`
      )
      missing++
    }
  }
  if (missing)
    fail(`${missing} image(s) not anonymously pullable — the update check would fail for users`)

  const view = await queryReleaseUpdate({
    registry: REGISTRY,
    currentVersion: 'v0.0.0',
    fetchImpl: fetch,
  })
  console.log('release: what panels will see on their next check:')
  console.log(
    JSON.stringify(
      { latestVersion: view.latestVersion, incompleteVersion: view.incompleteVersion },
      null,
      2
    )
  )
  if (view.latestVersion !== tag) {
    fail(`panel view does not resolve to ${tag} — do not announce yet`)
  }
  ok(`${tag} is the complete latest release train — safe to announce`)
  process.exit(0)
}

// ---------------------------------------------------------------- validate
console.log(`release: validating ${tag}`)

git(['fetch', '--tags', 'origin'])
const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'])
if (branch !== 'main') fail(`must run from main (on ${branch})`)
if (git(['status', '--porcelain'])) fail('working tree is not clean')
const [ahead, behind] = git(['rev-list', '--left-right', '--count', 'origin/main...HEAD'])
  .split(/\s+/)
  .map(Number)
if (ahead || behind) fail(`main is not in sync with origin/main (${ahead} ahead, ${behind} behind)`)
ok('on main, clean, in sync with origin')

if (git(['tag', '-l', tag])) fail(`tag ${tag} already exists locally`)
if (git(['ls-remote', '--tags', 'origin', tag])) fail(`tag ${tag} already exists on origin`)
const existing = latestStableVersion(git(['tag', '-l', 'v*']).split('\n').filter(Boolean))
if (existing && compareStableVersions(tag, existing) <= 0) {
  fail(`${tag} is not newer than the latest existing tag ${existing}`)
}
ok(`${tag} is new and newer than ${existing ?? 'anything'}`)

const controlVersion = JSON.parse(readFileSync('packages/control/package.json', 'utf8')).version
if (controlVersion !== version) {
  fail(
    `packages/control version is ${controlVersion}, not ${version} — bump it in the release PR first`
  )
}
ok(`packages/control is ${version}`)

const changelog = readFileSync('CHANGELOG.md', 'utf8')
const firstHeading = changelog.match(/^## [^\n]*$/m)?.[0] ?? ''
if (/unreleased/i.test(firstHeading)) {
  fail(
    `CHANGELOG top entry still says "unreleased" (${firstHeading}) — turn it into the release version first`
  )
}
if (!new RegExp(`^## .+— ${version.replaceAll('.', '\\.')}:`, 'm').test(changelog)) {
  fail(`CHANGELOG has no "— ${version}:" entry — write it in the release PR first`)
}
ok(`CHANGELOG documents ${version}`)

const compose = readFileSync('docker-compose.all-in-one.yml', 'utf8')
const defaults = compose
  .split('\n')
  .filter((line) => !line.trimStart().startsWith('#'))
  .flatMap((line) => [...line.matchAll(/\$\{OPENFLARE_IMAGE_TAG:-([^}]+)\}/g)].map((m) => m[1]))
if (!defaults.length) fail('compose file pins no OPENFLARE_IMAGE_TAG default')
const unique = [...new Set(defaults)]
if (unique.length !== 1) fail(`inconsistent compose image tag defaults: ${unique.join(', ')}`)
if (unique[0] !== tag) {
  fail(
    `compose default is ${unique[0]}, not ${tag} — update docker-compose.all-in-one.yml in the release PR first`
  )
}
ok(`compose default tag is ${tag} across all ${defaults.length} services`)

if (CHECK) {
  ok('all validations passed (--check, no side effects)')
  process.exit(0)
}

// ---------------------------------------------------------------- tag
if (!YES) {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await new Promise((resolve) =>
    rl.question(
      `release: tag and push ${tag} to origin? this triggers the image publish. [y/N] `,
      resolve
    )
  )
  rl.close()
  if (answer.trim().toLowerCase() !== 'y') fail('aborted by operator')
}

git(['tag', tag])
git(['push', 'origin', tag])
ok(`${tag} pushed — the Release images workflow is now building the train`)
console.log(`
next:
  1. watch the publish:  gh run list --workflow release-images.yml --limit 1
  2. when it completes:  node scripts/cut-release.mjs ${tag} --verify
  3. for arm64:          gh workflow run release-images.yml --ref ${tag} -f platform=linux/arm64
`)
