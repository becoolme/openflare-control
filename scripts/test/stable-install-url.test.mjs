// Guards the published one-line bootstrap URL.
//
// The bootstrap ships as the `install` release asset on the stable channel, so
// every operator-facing instruction must print the same stable URL, and the
// angle-bracket stable-url placeholder must never survive in docs or scripts.
// Because the one-liner pipes a mutable `latest` asset straight to `sh`, it
// is trust-on-first-use for the bootstrap script itself; every surface that
// prints it must say so and show the verified download-then-run flow
// (pinned tag, sha256 + sigstore verification of `install`, then run).
//
//   node --test scripts/test/stable-install-url.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

// `releases/latest` resolves the newest non-prerelease release, so rc tags can
// not move the bootstrap to an rc installer bundle.
const STABLE_INSTALL_URL =
  'https://github.com/becoolme/openflare-control/releases/latest/download/install'
const ONE_LINER = `curl -fsSL ${STABLE_INSTALL_URL} | sudo -E sh`
const VERIFIED_RUN = 'OPENFLARE_VERSION=$tag sudo -E sh install'

// Split so this test file does not itself trip the repository-wide scan.
const PLACEHOLDER = ['<', 'stable-url', '>'].join('')

const DOCUMENTED_SURFACES = [
  'README.md',
  'README.zh-CN.md',
  'docs/operations.md',
  'docs/one-click-installation.zh-CN.md',
  'docs-site/src/content/docs/docker/one-click-install.md',
  'scripts/install-bootstrap.sh',
  '.github/workflows/release-images.yml',
]

const SCAN_ROOTS = ['README.md', 'docs', 'scripts', '.github/workflows']
const SCAN_EXTENSIONS = ['.md', '.sh', '.mjs', '.js', '.ts', '.yml', '.yaml', '.txt']

function walk(path) {
  const stat = statSync(path)
  if (stat.isFile()) return [path]
  return readdirSync(path).flatMap((entry) => walk(join(path, entry)))
}

const scannedFiles = SCAN_ROOTS.flatMap((entry) => walk(join(root, entry))).filter((path) =>
  SCAN_EXTENSIONS.some((extension) => path.endsWith(extension))
)

test('every documented surface prints the stable one-line bootstrap', () => {
  for (const surface of DOCUMENTED_SURFACES) {
    const source = readFileSync(join(root, surface), 'utf8')
    assert.ok(
      source.includes(ONE_LINER),
      `${surface} must point at the stable bootstrap ${ONE_LINER}`
    )
    assert.ok(
      !source.includes(PLACEHOLDER),
      `${surface} must not keep the ${PLACEHOLDER} placeholder`
    )
  }
})

test('every documented surface labels the one-liner trust-on-first-use with a verified flow', () => {
  for (const surface of DOCUMENTED_SURFACES) {
    const source = readFileSync(join(root, surface), 'utf8')
    assert.match(
      source,
      /trust-on-first-use/i,
      `${surface} must label the one-liner as trust-on-first-use`
    )
    assert.ok(
      source.includes('install.sha256'),
      `${surface} must show verifying install.sha256 before execution`
    )
    assert.ok(
      source.includes('install.sigstore.json'),
      `${surface} must show verifying install.sigstore.json before execution`
    )
    assert.ok(
      source.includes('sha256sum -c install.sha256'),
      `${surface} must run sha256sum -c install.sha256`
    )
    assert.ok(
      source.includes('cosign verify-blob --bundle install.sigstore.json'),
      `${surface} must run cosign verify-blob over install.sigstore.json`
    )
    assert.ok(
      source.includes(VERIFIED_RUN),
      `${surface} must run the verified bootstrap pinned to the verified tag under sudo -E`
    )
  }
})

test('the release notes advertise the same one-liner', () => {
  const workflow = readFileSync(join(root, '.github/workflows/release-images.yml'), 'utf8')
  assert.ok(workflow.includes(ONE_LINER), 'release notes must quote the stable one-liner')
})

test('no docs or scripts keep the stable-url placeholder', () => {
  assert.ok(scannedFiles.length > 0, 'the documentation scan must inspect files')
  const offenders = scannedFiles.filter((path) => readFileSync(path, 'utf8').includes(PLACEHOLDER))
  assert.deepEqual(
    offenders.map((path) => path.slice(root.length + 1)),
    [],
    `replace ${PLACEHOLDER} with ${STABLE_INSTALL_URL}`
  )
})
