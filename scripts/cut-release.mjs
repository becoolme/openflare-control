#!/usr/bin/env node
// Cut a release: validate release readiness, tag, push, and verify what the
// in-panel update check will see afterwards.
//
//   node scripts/cut-release.mjs v0.7.5           validate, tag, push, dispatch
//   node scripts/cut-release.mjs v0.7.5 --check   validate only, no side effects
//   node scripts/cut-release.mjs v0.7.5 --verify  post-publish verification:
//                                                 anonymous GHCR pulls plus the
//                                                 installer asset contract on the
//                                                 GitHub release
//   node scripts/cut-release.mjs v0.7.5 --yes     skip the confirmation prompt
//
// The editorial parts stay manual: bump packages/control's version and turn
// the CHANGELOG "unreleased" entry into the release version in the final PR
// before running this. Everything mechanical is validated or executed here.
import { execFileSync } from 'node:child_process'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import {
  isStableVersion,
  compareStableVersions,
  latestStableVersion,
} from '../apps/updater/lib/semver.mjs'
import { listGhcrTags, ghcrRepository, queryReleaseUpdate } from '../apps/updater/lib/registry.mjs'
import { packageInstaller } from './release/package-installer.mjs'
import {
  parseGitHubRemote,
  verifyReleaseInstallerAssets,
} from './release/lib/installer-release.mjs'
import { readOpenflareCliPin } from './release/resolve-openflare-cli-pin.mjs'
import { RELEASE_TRAIN_IMAGE_NAMES as COMPOSE_RELEASE_TRAIN_IMAGE_NAMES } from './release/stamp-compose-digests.mjs'

const REGISTRY = 'ghcr.io/becoolme'

const fail = (msg) => {
  console.error(`release: FAIL — ${msg}`)
  process.exit(1)
}
const ok = (msg) => console.log(`release: ok — ${msg}`)
const git = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const gh = (args) => execFileSync('gh', args, { encoding: 'utf8' }).trim()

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
  // The updater discovery inventory deliberately omits build-only images,
  // but release verification covers the complete compose/direct-release train.
  for (const image of COMPOSE_RELEASE_TRAIN_IMAGE_NAMES) {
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
    fail(
      `${missing} image(s) not anonymously pullable — the release train is incomplete for compose, installer and update users`
    )

  // Installer asset contract: the release must carry a self-contained
  // install.sh plus install.sh.sha256, the sha256 must match the asset, and
  // the embedded OPENFLARE_INSTALLER_RELEASE_TAG must be exactly this tag.
  const remoteUrl = git(['remote', 'get-url', 'origin'])
  const githubRepo = parseGitHubRemote(remoteUrl)
  if (!githubRepo) {
    fail(`origin remote ${remoteUrl} is not a github.com remote — cannot verify release assets`)
  }
  // The deterministic bundle is reproducible from the tag's own git blobs,
  // so the published asset can additionally be byte-compared against a local
  // repackaging. A missing local tag object is an environment limitation,
  // not a release defect — the other asset checks still hard-fail.
  let expectedBundle = null
  try {
    git(['fetch', '--tags', 'origin'])
    expectedBundle = packageInstaller({ tag, gitRef: tag }).bundle
  } catch (error) {
    console.error(
      `release: WARN — cannot repackage ${tag} from local git objects (${error.message}); byte reproducibility will not be verified`
    )
  }
  const assetReport = await verifyReleaseInstallerAssets({
    ...githubRepo,
    tag,
    fetchImpl: fetch,
    expectedBundle,
  })
  for (const warning of assetReport.warnings) console.error(`release: WARN — ${warning}`)
  if (!assetReport.ok) {
    for (const error of assetReport.errors) console.error(`release: MISSING — ${error}`)
    fail(
      `installer assets of ${tag} failed verification — the release is incomplete; do not announce. ` +
        'Re-run the release-assets job or republish the assets before users can install this tag'
    )
  }
  ok(
    `install.sh, ofctl and install assets verified on the ${tag} release (install.sh sha256 ${assetReport.sha256?.slice(0, 12)}…, embedded tag matches${expectedBundle ? ', byte-identical to local repackaging' : ''}, ${assetReport.digestCount} image digests recorded)`
  )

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

// The release workflow has its own quality gate, but tagging must never race
// or bypass the main-branch validation of the exact commit being released.
// Require a completed successful push run of the whole CI workflow for HEAD;
// quality is part of that workflow, so this covers lint/format/typecheck plus
// the downstream control/plane/image/e2e lanes rather than trusting procedure.
const headSha = git(['rev-parse', 'HEAD'])
let ciRuns
try {
  ciRuns = JSON.parse(
    gh([
      'run',
      'list',
      '--workflow',
      'ci.yml',
      '--branch',
      'main',
      '--commit',
      headSha,
      '--limit',
      '10',
      '--json',
      'databaseId,event,status,conclusion,headSha',
    ]) || '[]'
  )
} catch (error) {
  fail(
    `cannot verify main CI for ${headSha}: ${error instanceof Error ? error.message : String(error)}; authenticate gh and retry — refusing to tag`
  )
}
const greenCi = ciRuns.find(
  (run) =>
    run.event === 'push' &&
    run.status === 'completed' &&
    run.conclusion === 'success' &&
    run.headSha === headSha
)
if (!greenCi) {
  fail(
    `main commit ${headSha} has no completed successful CI push run — wait for CI or fix it before tagging`
  )
}
ok(`main commit CI is green (run ${greenCi.databaseId})`)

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

// gitdeploy image publication is part of the same release train. Validate the
// exact artifact-capable CLI pin before tagging so a pending upstream pin fails
// here, not after a partially published release workflow run.
try {
  const cliPin = readOpenflareCliPin(process.cwd())
  if (cliPin.OPENFLARE_CLI_AVAILABILITY !== 'upstream-fetchable') {
    fail(
      `artifact-capable of CLI pin ${cliPin.OPENFLARE_CLI_COMMIT} is marked ${cliPin.OPENFLARE_CLI_AVAILABILITY}; land the upstream openflare branch and flip the lock before cutting a release`
    )
  }
  ok(
    `artifact-capable of CLI pin is explicit and upstream-fetchable (${cliPin.OPENFLARE_CLI_COMMIT})`
  )
} catch (error) {
  if (String(error?.message ?? error).startsWith('artifact-capable of CLI pin')) throw error
  fail(
    `artifact-capable of CLI lock is invalid: ${error instanceof Error ? error.message : String(error)}`
  )
}

// Installer asset contract (docs/one-click-installation.zh-CN.md §11.1/§17):
// this tag must be able to publish a self-contained install.sh whose embedded
// OPENFLARE_INSTALLER_RELEASE_TAG is exactly the release tag. Packaging is
// deterministic and validated against the working tree — which is clean and
// synced at this point, so it is exactly what the tag will contain. Failing
// here costs nothing; failing in the publish workflow costs a broken release.
const packagingProbe = mkdtempSync(join(tmpdir(), 'openflare-release-probe-'))
try {
  const probe = packageInstaller({ tag, outDir: packagingProbe })
  ok(
    `installer packages into a self-contained install.sh aligned with ${tag} (${probe.moduleCount} modules, sha256 ${probe.sha256.slice(0, 12)}…)`
  )
} catch (error) {
  fail(`installer packaging contract is broken — fix it before tagging: ${error.message}`)
} finally {
  rmSync(packagingProbe, { recursive: true, force: true })
}

// The publish wiring must still be present in the release workflow, or the
// assets validated above would never reach the release.
const releaseWorkflow = readFileSync('.github/workflows/release-images.yml', 'utf8')
const missingWiring = [
  'scripts/release/package-installer.mjs',
  'install.sh.sha256',
  'ofctl.sha256',
  'install.sha256',
  'scripts/release/stamp-compose-digests.mjs',
  '# compose-sha256:',
  'scripts/release/bind-installer-assets.mjs',
  '--digests dist/release-assets/image-digests.txt',
  'gh release upload',
  'release-assets:',
].filter((marker) => !releaseWorkflow.includes(marker))
if (missingWiring.length) {
  fail(
    `release-images.yml no longer publishes installer assets (missing: ${missingWiring.join(', ')}) — restore the release-assets wiring before tagging`
  )
}
ok('release-images.yml still publishes the installer asset contract')

if (CHECK) {
  ok('all validations passed (--check, no side effects)')
  process.exit(0)
}

// ---------------------------------------------------------------- tag
if (!YES) {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await new Promise((resolve) =>
    rl.question(
      `release: tag ${tag}, push it, and dispatch the Release images workflow from main? [y/N] `,
      resolve
    )
  )
  rl.close()
  if (answer.trim().toLowerCase() !== 'y') fail('aborted by operator')
}

git(['tag', tag])
git(['push', 'origin', tag])
ok(`${tag} pushed at ${headSha}`)
// A tag push alone publishes nothing. Publication starts only from a
// dispatch of the Release images workflow on the default branch, which
// re-verifies the tag against main and waits for release approval; see
// docs/security/release-authorization.md.
try {
  gh(['workflow', 'run', 'release-images.yml', '--ref', 'main', '-f', `tag=${tag}`])
} catch (error) {
  fail(
    `cannot dispatch release-images.yml from main for ${tag}: ${error instanceof Error ? error.message : String(error)}; ` +
      'dispatch it manually from main with the tag input before announcing anything'
  )
}
ok(`Release images workflow dispatched from main for ${tag}`)
console.log(`
next:
  1. watch the publish:  gh run list --workflow release-images.yml --limit 1
     (approve the release-publish deployment when prompted; the
     release-assets job then publishes ofctl, install.sh, the install
     bootstrap, their checksums, image-digests.txt and the compose bundle it
     pins onto the ${tag} release)
  2. when it completes:  node scripts/cut-release.mjs ${tag} --verify
`)
