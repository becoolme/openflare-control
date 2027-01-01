// Behavioral coverage for the bootstrap trust-root environment invariants
// (issue #1821): a leaked OPENFLARE_RELEASE_REPO must not silently re-trust
// a fork's sigstore signer, and OPENFLARE_COSIGN_SHA256 must not standalone
// re-pin the verifier for the default cosign download - the same pairing
// and mutual-exclusion rules the installer and updater enforce. All cases
// run hermetically in dry-run mode with a pinned version, so a refusal must
// happen before any download or dry-run output and an acceptance must
// print the identity that would be trusted.
//
//   node --test scripts/test/install-bootstrap-env.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const bootstrap = join(root, 'scripts', 'install-bootstrap.sh')
const CANONICAL = 'becoolme/openflare-control'
const CANONICAL_IDENTITY = `https://github.com/${CANONICAL}/.github/workflows/release-images.yml@refs/heads/main`
const VALID_SHA = 'a'.repeat(64)

// Every case starts from a clean env: the point under test is that these
// variables alone must not change what gets trusted, so nothing else from
// the developer shell (a stray OPENFLARE_COSIGN_URL, say) may leak in.
function cleanEnv(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-bootstrap-env-'))
  return {
    dir,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      TMPDIR: dir,
      OPENFLARE_VERSION: 'v1.0.0',
      OPENFLARE_BOOTSTRAP_DRY_RUN: '1',
      OPENFLARE_OFCTL_INSTALL_DIR: join(dir, 'bin'),
      ...extra,
    },
  }
}

function run(env) {
  return new Promise((resolve, reject) => {
    const child = spawn('sh', [bootstrap], { env })
    let stdout = ''
    let stderr = ''
    // Every case is hermetic (pinned version, dry-run), so a bootstrap that
    // does not exit promptly has regressed into real network/install work;
    // fail the case instead of hanging the suite.
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`bootstrap timed out\nstdout: ${stdout}\nstderr: ${stderr}`))
    }, 10_000)
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (status) => {
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })
}

async function runCase(extra) {
  const { dir, env } = cleanEnv(extra)
  try {
    return await run(env)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('a poisoned OPENFLARE_RELEASE_REPO is refused before any dry-run output', async () => {
  const r = await runCase({ OPENFLARE_RELEASE_REPO: 'attacker/openflare-control' })
  assert.notEqual(r.status, 0, 'non-canonical release repo must fail')
  assert.match(r.stderr, /refusing OPENFLARE_RELEASE_REPO=attacker\/openflare-control/)
  assert.match(r.stderr, /OPENFLARE_ALLOW_MIRROR_RELEASE_REPO=1/)
  assert.doesNotMatch(r.stdout + r.stderr, /dry-run: release/)
  assert.doesNotMatch(r.stdout + r.stderr, /attacker\/openflare-control\/\.github\/workflows/)
})

test('the poisoned repo is still refused under the unsigned-assets hatch', async () => {
  const r = await runCase({
    OPENFLARE_RELEASE_REPO: 'attacker/openflare-control',
    OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS: '1',
  })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /refusing OPENFLARE_RELEASE_REPO/)
})

test('explicit mirror mode trusts the mirror identity and nothing else', async () => {
  const r = await runCase({
    OPENFLARE_RELEASE_REPO: 'attacker/openflare-control',
    OPENFLARE_ALLOW_MIRROR_RELEASE_REPO: '1',
  })
  assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  assert.match(
    r.stderr,
    /identity https:\/\/github\.com\/attacker\/openflare-control\/\.github\/workflows\/release-images\.yml@refs\/heads\/main/
  )
  assert.doesNotMatch(r.stderr, /becoolme\/openflare-control/)
})

test('a malformed mirror-mode value does not unlock a non-canonical repo', async () => {
  const r = await runCase({
    OPENFLARE_RELEASE_REPO: 'attacker/openflare-control',
    OPENFLARE_ALLOW_MIRROR_RELEASE_REPO: 'yes',
  })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /OPENFLARE_ALLOW_MIRROR_RELEASE_REPO must be 0 or 1/)
})

test('a malformed OPENFLARE_RELEASE_REPO is refused even in mirror mode', async () => {
  // The newline case matters: a line-anchored shape check would accept a
  // value whose first line is a well-formed slug and smuggle the rest.
  for (const repo of ['../evil', 'a/b/c', 'a b/c', 'a/@evil', '/repo', `${CANONICAL}\nevil/x`]) {
    const r = await runCase({
      OPENFLARE_RELEASE_REPO: repo,
      OPENFLARE_ALLOW_MIRROR_RELEASE_REPO: '1',
    })
    assert.notEqual(r.status, 0, `${repo} must fail`)
    assert.match(r.stderr, /malformed OPENFLARE_RELEASE_REPO/)
  }
})

test('the canonical repo explicitly named keeps the canonical identity', async () => {
  const r = await runCase({ OPENFLARE_RELEASE_REPO: CANONICAL })
  assert.equal(r.status, 0, `stderr: ${r.stderr}`)
  assert.ok(r.stderr.includes(CANONICAL_IDENTITY))
})

test('an unpaired OPENFLARE_COSIGN_SHA256 is refused before execution', async () => {
  const r = await runCase({ OPENFLARE_COSIGN_SHA256: VALID_SHA })
  assert.notEqual(r.status, 0)
  assert.match(
    r.stderr,
    /OPENFLARE_COSIGN_SHA256 only makes sense together with OPENFLARE_COSIGN_URL or OPENFLARE_COSIGN_BIN/
  )
  assert.doesNotMatch(r.stdout + r.stderr, /dry-run: release/)
})

test('an unpaired cosign sha is refused even under the unsigned-assets hatch', async () => {
  const r = await runCase({
    OPENFLARE_COSIGN_SHA256: VALID_SHA,
    OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS: '1',
  })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /only makes sense together/)
})

test('a non-lowercase-hex OPENFLARE_COSIGN_SHA256 is refused', async () => {
  for (const sha of ['A'.repeat(64), 'abc123', 'g'.repeat(64), `${VALID_SHA}\nextra`]) {
    const r = await runCase({
      OPENFLARE_COSIGN_SHA256: sha,
      OPENFLARE_COSIGN_BIN: '/bin/true',
    })
    assert.notEqual(r.status, 0, `${sha.slice(0, 8)}… must fail`)
    assert.match(r.stderr, /OPENFLARE_COSIGN_SHA256 must be 64 lowercase hex characters/)
  }
})

test('OPENFLARE_COSIGN_URL and OPENFLARE_COSIGN_BIN are mutually exclusive', async () => {
  const r = await runCase({
    OPENFLARE_COSIGN_BIN: '/bin/true',
    OPENFLARE_COSIGN_URL: 'https://example.invalid/cosign',
    OPENFLARE_COSIGN_SHA256: VALID_SHA,
  })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /OPENFLARE_COSIGN_URL and OPENFLARE_COSIGN_BIN are mutually exclusive/)
})

test('a cosign sha paired with BIN or URL passes validation', async () => {
  for (const extra of [
    { OPENFLARE_COSIGN_BIN: '/bin/true', OPENFLARE_COSIGN_SHA256: VALID_SHA },
    {
      OPENFLARE_COSIGN_URL: 'https://example.invalid/cosign',
      OPENFLARE_COSIGN_SHA256: VALID_SHA,
    },
    // BIN/URL alone stay valid: without an override sha the embedded pin
    // authenticates the verifier, exactly as in the installer.
    { OPENFLARE_COSIGN_BIN: '/bin/true' },
    { OPENFLARE_COSIGN_URL: 'https://example.invalid/cosign' },
  ]) {
    const r = await runCase(extra)
    assert.equal(r.status, 0, `${JSON.stringify(extra)} must pass: ${r.stderr}`)
    assert.ok(r.stderr.includes(CANONICAL_IDENTITY))
  }
})
