// Sigstore verification interop tests: real cosign binary, real keyless
// fixture bundle, hermetic offline verification through --trusted-root.
//
// Two distinct layers are pinned down here:
//
// 1. Pin alignment. The cosign version+sha256 must be byte-identical across
//    scripts/release/cosign-pin.env, apps/updater/lib/sigstorePin.mjs,
//    scripts/install/lib/sigstore.sh and apps/updater/Dockerfile — the
//    installer, the updater image build and the updater runtime all
//    authenticate the verifier with the same pin.
//
// 2. Cryptographic interop. The committed fixture bundle is a REAL keyless
//    sigstore signature produced by .github/workflows/sign-test-fixture.yml
//    over scripts/test/fixtures/sigstore/image-digests.fixture.txt. The
//    fixture identity is deliberately NOT the release workflow identity, so
//    the positive test proves exact-identity verification end to end while
//    the negative tests prove that both a wrong identity and tampered content
//    are rejected — with the same error signatures the installer's and
//    updater's classifiers key on.
//
// Hermetic design: verification runs with --trusted-root against the
// committed sigstore public root, so no TUF/network access is needed at
// verify time. The cosign binary itself comes from OPENFLARE_COSIGN_BIN when
// set, otherwise a one-time pinned download (network, authenticated by the
// embedded sha256 pin — never trusted on transport alone).

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const repoRoot = new URL('../../', import.meta.url).pathname
const fixtureDir = join(repoRoot, 'scripts/test/fixtures/sigstore')

function parsePinEnv(text) {
  const get = (key) =>
    text
      .match(new RegExp(`^${key}=(.+)$`, 'm'))?.[1]
      ?.trim()
      .replace(/^'|'$/g, '')
  return {
    version: get('OPENFLARE_COSIGN_VERSION'),
    sha256: get('OPENFLARE_COSIGN_LINUX_AMD64_SHA256'),
    arm64Sha256: get('OPENFLARE_COSIGN_LINUX_ARM64_SHA256'),
  }
}

test('the cosign pin is byte-identical across installer, updater and pipeline', async () => {
  const pinEnv = parsePinEnv(
    await readFile(join(repoRoot, 'scripts/release/cosign-pin.env'), 'utf8')
  )
  assert.match(pinEnv.version ?? '', /^v\d+\.\d+\.\d+$/)
  assert.match(pinEnv.sha256 ?? '', /^[0-9a-f]{64}$/)
  assert.match(pinEnv.arm64Sha256 ?? '', /^[0-9a-f]{64}$/)

  const pinMjs = await readFile(join(repoRoot, 'apps/updater/lib/sigstorePin.mjs'), 'utf8')
  assert.ok(
    pinMjs.includes(`'${pinEnv.sha256}'`),
    'updater sigstorePin.mjs sha256 drifted from cosign-pin.env'
  )
  assert.ok(
    pinMjs.includes(`'${pinEnv.arm64Sha256}'`),
    'updater sigstorePin.mjs arm64 sha256 drifted from cosign-pin.env'
  )
  assert.ok(
    pinMjs.includes(`'${pinEnv.version}'`),
    'updater sigstorePin.mjs version drifted from cosign-pin.env'
  )

  const sigstoreSh = await readFile(join(repoRoot, 'scripts/install/lib/sigstore.sh'), 'utf8')
  assert.ok(
    sigstoreSh.includes(pinEnv.sha256),
    'installer sigstore.sh sha256 drifted from cosign-pin.env'
  )
  assert.ok(
    sigstoreSh.includes(pinEnv.arm64Sha256),
    'installer sigstore.sh arm64 sha256 drifted from cosign-pin.env'
  )

  const dockerfile = await readFile(join(repoRoot, 'apps/updater/Dockerfile'), 'utf8')
  assert.ok(
    dockerfile.includes(pinEnv.sha256),
    'updater Dockerfile embedded cosign sha256 drifted from cosign-pin.env'
  )
  assert.ok(
    dockerfile.includes(pinEnv.arm64Sha256),
    'updater Dockerfile embedded cosign arm64 sha256 drifted from cosign-pin.env'
  )
  assert.ok(
    dockerfile.includes(pinEnv.version),
    'updater Dockerfile embedded cosign version drifted from cosign-pin.env'
  )

  const installCosign = await readFile(join(repoRoot, 'scripts/release/install-cosign.sh'), 'utf8')
  assert.ok(
    installCosign.includes('cosign-pin.env'),
    'install-cosign.sh must source the shared pin file'
  )
  assert.match(
    installCosign,
    /OPENFLARE_COSIGN_LINUX_ARM64_SHA256/,
    'install-cosign.sh must select the arm64 pin'
  )
  assert.match(
    installCosign,
    /cosign-linux-\$\{cosign_arch\}/,
    'install-cosign.sh must download the host architecture binary'
  )

  const bootstrap = await readFile(join(repoRoot, 'scripts/install-bootstrap.sh'), 'utf8')
  assert.ok(
    bootstrap.includes(pinEnv.sha256),
    'install-bootstrap.sh cosign sha256 drifted from cosign-pin.env'
  )
  assert.ok(
    bootstrap.includes(pinEnv.arm64Sha256),
    'install-bootstrap.sh cosign arm64 sha256 drifted from cosign-pin.env'
  )
  assert.ok(
    bootstrap.includes(pinEnv.version),
    'install-bootstrap.sh cosign version drifted from cosign-pin.env'
  )
})

test('pinned cosign shell download paths cap bytes while streaming', async () => {
  const installCosign = await readFile(join(repoRoot, 'scripts/release/install-cosign.sh'), 'utf8')
  assert.ok(
    installCosign.includes('head -c "$((cosign_max_bytes + 1))"'),
    'release install-cosign.sh must stream through its byte-capped sink'
  )
  assert.ok(
    installCosign.includes('cosign_max_bytes=536870912'),
    'release install-cosign.sh must keep the cosign byte ceiling explicit'
  )

  const dockerfile = await readFile(join(repoRoot, 'apps/updater/Dockerfile'), 'utf8')
  assert.ok(
    dockerfile.includes('head -c "$((cosign_max_bytes + 1))"'),
    'updater Dockerfile must stream the cosign download through its byte-capped sink'
  )

  const sigstoreSh = await readFile(join(repoRoot, 'scripts/install/lib/sigstore.sh'), 'utf8')
  assert.ok(
    sigstoreSh.includes('installer_curl_download_capped "$url" "$download_file" 536870912 "$err"'),
    'installer sigstore cosign acquisition must use the streaming byte-capped downloader'
  )

  const bootstrap = await readFile(join(repoRoot, 'scripts/install-bootstrap.sh'), 'utf8')
  assert.ok(
    bootstrap.includes('head -c "$capped_bytes"'),
    'install-bootstrap.sh must stream downloads through its byte-capped sink'
  )
})

async function acquireCosign(t) {
  if (process.env.OPENFLARE_COSIGN_BIN) {
    return process.env.OPENFLARE_COSIGN_BIN
  }
  const pinEnv = parsePinEnv(
    await readFile(join(repoRoot, 'scripts/release/cosign-pin.env'), 'utf8')
  )
  const isLinux = process.platform === 'linux'
  const linuxAsset = process.arch === 'arm64' ? 'cosign-linux-arm64' : 'cosign-linux-amd64'
  const asset =
    process.platform === 'linux'
      ? linuxAsset
      : process.platform === 'darwin'
        ? `cosign-darwin-${process.arch === 'arm64' ? 'arm64' : 'amd64'}`
        : null
  if (!asset) {
    t.skip(`no cosign asset mapping for ${process.platform}/${process.arch}`)
    return null
  }
  const downloadUrl = `https://github.com/sigstore/cosign/releases/download/${pinEnv.version}/${asset}`
  // The pin authenticates the linux binary exactly; on non-linux developer
  // machines the same-version binary is used for interop behavior only and
  // the CI linux lane remains the authoritative pin verification.
  let response
  try {
    response = await fetch(downloadUrl, {
      redirect: 'follow',
      signal: AbortSignal.timeout(300_000),
    })
  } catch (error) {
    t.skip(`cosign download unavailable offline: ${error.message}`)
    return null
  }
  if (!response?.ok) {
    t.skip(`cosign download unavailable: HTTP ${response?.status}`)
    return null
  }
  const buffer = Buffer.from(await response.arrayBuffer())
  if (isLinux) {
    assert.equal(
      createHash('sha256').update(buffer).digest('hex'),
      process.arch === 'arm64' ? pinEnv.arm64Sha256 : pinEnv.sha256,
      'downloaded linux cosign does not match the embedded pin'
    )
  }
  const dir = await mkdtemp(join(tmpdir(), 'cosign-interop-'))
  const bin = join(dir, 'cosign')
  await writeFile(bin, buffer, { mode: 0o755 })
  return bin
}

async function verifyBlob(cosign, { artifact, bundle, identity, extraArgs = [] }) {
  const args = [
    'verify-blob',
    '--bundle',
    bundle,
    '--certificate-identity',
    identity,
    '--certificate-oidc-issuer',
    'https://token.actions.githubusercontent.com',
    '--trusted-root',
    join(fixtureDir, 'trusted_root.json'),
    ...extraArgs,
    artifact,
  ]
  try {
    const result = await execFileAsync(cosign, args, { timeout: 60_000 })
    return { ok: true, stdout: result.stdout, stderr: result.stderr }
  } catch (error) {
    return { ok: false, stderr: `${error.stderr ?? ''}${error.message}`, code: error.code }
  }
}

test('real cosign verifies the fixture keyless bundle offline (exact identity)', async (t) => {
  const cosign = await acquireCosign(t)
  if (!cosign) return
  const meta = JSON.parse(await readFile(join(fixtureDir, 'fixture.meta.json'), 'utf8'))
  const result = await verifyBlob(cosign, {
    artifact: join(fixtureDir, 'image-digests.fixture.txt'),
    bundle: join(fixtureDir, 'image-digests.fixture.sigstore.json'),
    identity: meta.identity,
  })
  assert.equal(result.ok, true, `fixture verification failed: ${result.stderr}`)
  assert.match(`${result.stdout}${result.stderr}`, /Verified OK/)
})

test('real cosign rejects the fixture bundle under the release identity', async (t) => {
  const cosign = await acquireCosign(t)
  if (!cosign) return
  // The fixture is signed by sign-test-fixture.yml, never by the release
  // workflow: requiring the release identity MUST fail, which is the exact
  // behavior that keeps fixture signatures from forging release evidence.
  const result = await verifyBlob(cosign, {
    artifact: join(fixtureDir, 'image-digests.fixture.txt'),
    bundle: join(fixtureDir, 'image-digests.fixture.sigstore.json'),
    identity:
      'https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main',
  })
  assert.equal(result.ok, false, 'wrong-identity bundle must never verify')
  assert.match(
    result.stderr,
    /no matching CertificateIdentity|failed to verify certificate identity/,
    `unexpected identity-mismatch error shape: ${result.stderr}`
  )
})

test('real cosign rejects tampered content under the correct identity', async (t) => {
  const cosign = await acquireCosign(t)
  if (!cosign) return
  const meta = JSON.parse(await readFile(join(fixtureDir, 'fixture.meta.json'), 'utf8'))
  const dir = await mkdtemp(join(tmpdir(), 'cosign-tamper-'))
  const tampered = join(dir, 'tampered.txt')
  const original = await readFile(join(fixtureDir, 'image-digests.fixture.txt'), 'utf8')
  await writeFile(tampered, `${original}# tampered\n`)
  const result = await verifyBlob(cosign, {
    artifact: tampered,
    bundle: join(fixtureDir, 'image-digests.fixture.sigstore.json'),
    identity: meta.identity,
  })
  assert.equal(result.ok, false, 'tampered content must never verify')
  assert.match(
    result.stderr,
    /invalid signature|failed to verify/,
    `unexpected content-mismatch error shape: ${result.stderr}`
  )
})

test('the fixture bundle carries the sigstore bundle media type shape', async () => {
  const bundle = JSON.parse(
    await readFile(join(fixtureDir, 'image-digests.fixture.sigstore.json'), 'utf8')
  )
  assert.equal(bundle.mediaType, 'application/vnd.dev.sigstore.bundle.v0.3+json')
  // the same shape constant the installer and updater enforce
  const sigstoreSh = await readFile(join(repoRoot, 'scripts/install/lib/sigstore.sh'), 'utf8')
  assert.ok(sigstoreSh.includes('application/vnd.dev.sigstore.bundle.v0.3+json'))
  const verification = await readFile(
    join(repoRoot, 'apps/updater/lib/releaseSignatureVerification.mjs'),
    'utf8'
  )
  assert.ok(verification.includes('application/vnd.dev.sigstore.bundle.v0.3+json'))
})

test('the installer and updater enforce the identical exact-identity construction', async () => {
  const sigstoreSh = await readFile(join(repoRoot, 'scripts/install/lib/sigstore.sh'), 'utf8')
  const pinMjs = await readFile(join(repoRoot, 'apps/updater/lib/sigstorePin.mjs'), 'utf8')
  const workflow =
    'https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml'
  const issuer = 'https://token.actions.githubusercontent.com'
  assert.ok(sigstoreSh.includes(workflow), 'installer release workflow identity missing')
  assert.ok(pinMjs.includes(workflow), 'updater release workflow identity missing')
  assert.ok(sigstoreSh.includes(issuer), 'installer OIDC issuer missing')
  assert.ok(pinMjs.includes(issuer), 'updater OIDC issuer missing')
  // both sides construct the identity at the default-branch ref, never
  // a tag or branch ref a workflow copy could be carried by
  assert.ok(
    sigstoreSh.includes('@refs/heads/main'),
    'installer identity must pin the default-branch workflow ref'
  )
  assert.ok(
    pinMjs.includes('@refs/heads/main'),
    'updater identity must pin the default-branch workflow ref'
  )
  assert.ok(
    !sigstoreSh.includes('@refs/tags/'),
    'installer must not trust a tag-ref signer identity'
  )
  assert.ok(!pinMjs.includes('@refs/tags/'), 'updater must not trust a tag-ref signer identity')
  // the one-line bootstrap constructs the same exact identity, pinned to
  // the canonical repository unless explicit mirror mode is set, honors
  // the same escape hatch, and mirrors the installer's cosign override
  // pairing / mutual-exclusion validation
  const bootstrap = await readFile(join(repoRoot, 'scripts/install-bootstrap.sh'), 'utf8')
  assert.ok(
    bootstrap.includes('.github/workflows/release-images.yml@refs/heads/main'),
    'bootstrap identity must pin the default-branch workflow ref'
  )
  assert.ok(
    !bootstrap.includes('@refs/tags/'),
    'bootstrap must not trust a tag-ref signer identity'
  )
  assert.ok(bootstrap.includes(issuer), 'bootstrap OIDC issuer missing')
  assert.ok(
    bootstrap.includes(`CANONICAL_REPO_SLUG='becoolme/openflare-control'`),
    'bootstrap must pin the canonical repository slug'
  )
  assert.ok(
    bootstrap.includes('OPENFLARE_ALLOW_MIRROR_RELEASE_REPO'),
    'bootstrap mirror mode must be an explicit opt-in'
  )
  assert.ok(
    bootstrap.includes(
      'OPENFLARE_COSIGN_SHA256 only makes sense together with OPENFLARE_COSIGN_URL or OPENFLARE_COSIGN_BIN'
    ),
    'bootstrap must mirror the installer cosign-sha pairing rule'
  )
  assert.ok(
    bootstrap.includes('OPENFLARE_COSIGN_URL and OPENFLARE_COSIGN_BIN are mutually exclusive'),
    'bootstrap must mirror the installer cosign URL/BIN mutual exclusion'
  )
  // the escape hatch key is identical on both sides
  for (const source of [
    sigstoreSh,
    pinMjs,
    bootstrap,
    await readFile(join(repoRoot, 'apps/updater/lib/releaseSignatureVerification.mjs'), 'utf8'),
  ]) {
    assert.ok(
      source.includes('OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS') || pinMjs === source,
      'escape hatch key drift between installer and updater'
    )
  }
})
