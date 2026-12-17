// Sigstore verification constants shared by the updater's release-evidence
// verification. Keep in byte-identical sync with scripts/release/cosign-pin.env
// and scripts/install/lib/sigstore.sh — scripts/test/sigstore-verification.test.mjs
// fails on drift. The sha256 values are authenticated upstream (see
// cosign-pin.env): they are the digests of the cosign-linux-amd64 and
// cosign-linux-arm64 assets whose own sigstore bundles verify against
// sigstore's release identity, so the pin — not the download transport — is
// what authenticates the verifier binary.
//
// Trust-chain position (docs/image-pinning.md): this updater image is itself
// digest-verified release-train content, so the pin embedded here is trusted
// by transitivity from the initial operator-verified install. The pin
// authenticates the cosign binary, cosign authenticates the sigstore bundle,
// the bundle authenticates the digest record, and the digest record
// authenticates the pulled images. No step vouches for itself.

export const COSIGN_VERSION = 'v3.1.6'
export const COSIGN_LINUX_AMD64_SHA256 =
  '318a99ade4156a0c4113aa983b46c0a0830fa7896a096c63121ee47b610a94c6'
export const COSIGN_LINUX_ARM64_SHA256 =
  'bbb2ebc765f483cf9fac42da8763dddc2b55b350ee12ea0c44a520a6d6d52334'

export const SIGSTORE_OIDC_ISSUER = 'https://token.actions.githubusercontent.com'
export const SIGSTORE_RELEASE_WORKFLOW_URL =
  'https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml'

function cosignArch(arch = process.arch) {
  const normalized = arch === 'x64' ? 'amd64' : arch
  if (normalized !== 'amd64' && normalized !== 'arm64') {
    throw new Error(`unsupported cosign architecture: ${arch}`)
  }
  return normalized
}

/** Exact Fulcio certificate SAN the release evidence must be signed with:
 *  the release workflow identity on the default branch. The workflow only
 *  runs (and signs) when dispatched from main after verifying the release
 *  tag resolves to a commit on main; the signed digest record still binds
 *  the exact release commit, which the caller compares against the tag it
 *  resolved. A bundle signed by a same-named workflow file carried by a
 *  tag or branch ref therefore never satisfies this release. The `tag`
 *  parameter is accepted for call-site compatibility and is intentionally
 *  not part of the identity. */
export function releaseCertificateIdentity(_tag) {
  void _tag
  return `${SIGSTORE_RELEASE_WORKFLOW_URL}@refs/heads/main`
}

export function cosignDownloadUrl({
  version = COSIGN_VERSION,
  override = null,
  arch = undefined,
} = {}) {
  if (override) return override
  return `https://github.com/sigstore/cosign/releases/download/${version}/cosign-linux-${cosignArch(arch)}`
}

export function cosignExpectedSha256({ override = null, arch = undefined } = {}) {
  if (override) return override
  return cosignArch(arch) === 'arm64' ? COSIGN_LINUX_ARM64_SHA256 : COSIGN_LINUX_AMD64_SHA256
}
