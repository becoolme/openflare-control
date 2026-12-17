// Release-evidence sigstore verification for the updater. Orchestrates the
// pinned cosign binary: acquire (download or operator-pre-staged, always
// sha256-pin-verified before execution), then verify-blob with the exact
// release-workflow certificate identity for the target tag. Every failure is
// a typed ReleaseSignatureError; there is no warning-only path. The escape
// hatch (OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1) is evaluated by callers
// and logged loudly — this module itself never skips verification.
//
// Error codes are part of the durable job error text so the UI and operators
// can key on them exactly:
//   SIGNATURE_ASSET_MISSING     — bundle asset absent/undownloadable/empty
//   SIGNATURE_BUNDLE_MALFORMED  — bundle is not sigstore bundle JSON
//   SIGNATURE_IDENTITY_MISMATCH — valid signature, wrong signer identity
//   SIGNATURE_CONTENT_MISMATCH  — signature does not cover the evidence bytes
//   SIGNATURE_VERIFICATION_FAILED — other cosign rejection (tlog/trust/...)
//   COSIGN_UNAVAILABLE          — verifier binary undownloadable/not executable
//   COSIGN_PIN_MISMATCH         — verifier binary sha256 != embedded pin
//   COMMIT_BINDING_MISSING      — signed record carries no valid commit binding
//   COMMIT_BINDING_MISMATCH     — tag resolves to a different commit than signed

import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { releaseImageDigestsUrl } from './releaseImageDigests.mjs'
import { readBoundedResponseBody, readBoundedResponseText } from './httpResponse.mjs'
import { fetchReleaseDownloadWithValidatedRedirects } from './releaseDownload.mjs'
import {
  cosignDownloadUrl,
  cosignExpectedSha256,
  releaseCertificateIdentity,
  SIGSTORE_OIDC_ISSUER,
} from './sigstorePin.mjs'

export class ReleaseSignatureError extends Error {
  constructor(code, message, cause = undefined) {
    super(`${code}: ${message}`)
    this.code = code
    this.cause = cause
  }
}

const COSIGN_DOWNLOAD_TIMEOUT_MS = 300_000
const COSIGN_VERIFY_TIMEOUT_MS = 60_000
const COSIGN_MAX_BYTES = 512 * 1024 * 1024
export const SIGSTORE_BUNDLE_MAX_BYTES = 256 * 1024
const BUNDLE_MEDIA_TYPES = new Set([
  'application/vnd.dev.sigstore.bundle.v0.3+json',
  'application/vnd.dev.sigstore.bundle+json',
])

/** Light shape gate mirroring the installer rule: the bundle must parse as a
 *  single JSON object carrying a sigstore bundle media type. Never a trust
 *  boundary — only a precise-error boundary ahead of the cryptographic check. */
export function validateSigstoreBundleShape(bundleText, { label = 'release evidence' } = {}) {
  if (typeof bundleText !== 'string' || bundleText.length === 0) {
    throw new ReleaseSignatureError(
      'SIGNATURE_ASSET_MISSING',
      `${label} sigstore bundle is missing or empty`
    )
  }
  if (bundleText.length > SIGSTORE_BUNDLE_MAX_BYTES) {
    throw new ReleaseSignatureError(
      'SIGNATURE_BUNDLE_MALFORMED',
      `${label} sigstore bundle exceeds the 256 KiB parser bound`
    )
  }
  let parsed
  try {
    parsed = JSON.parse(bundleText)
  } catch (error) {
    throw new ReleaseSignatureError(
      'SIGNATURE_BUNDLE_MALFORMED',
      `${label} sigstore bundle is not parseable JSON`,
      error
    )
  }
  if (!parsed || typeof parsed !== 'object' || !BUNDLE_MEDIA_TYPES.has(parsed.mediaType)) {
    throw new ReleaseSignatureError(
      'SIGNATURE_BUNDLE_MALFORMED',
      `${label} sigstore bundle has unexpected media type ${parsed?.mediaType ?? '<none>'}`
    )
  }
  return parsed
}

function sha256HexOfFileBuffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/** Acquire an authenticated cosign binary inside `workDir`:
 *   1. OPENFLARE_COSIGN_BIN-equivalent pre-staged path (`prestagedBin`), or
 *   2. download from the canonical release URL (or the explicit air-gap mirror
 *      override) with the embedded sha256 pin as the authenticator.
 * The binary never executes before the pin comparison passes; a mismatch
 * deletes the copy and throws COSIGN_PIN_MISMATCH. */
export async function acquireCosignBinary({
  workDir,
  fetchImpl = fetch,
  url = null,
  sha256 = null,
  prestagedBin = null,
  readFileImpl = readFile,
}) {
  const expected = cosignExpectedSha256({ override: sha256 })
  const target = join(workDir, 'cosign')
  let sourceDescription

  if (prestagedBin) {
    let info
    try {
      info = await stat(prestagedBin)
    } catch (error) {
      throw new ReleaseSignatureError(
        'COSIGN_UNAVAILABLE',
        `pre-staged cosign binary is not accessible: ${prestagedBin}`,
        error
      )
    }
    if (!info.isFile()) {
      throw new ReleaseSignatureError(
        'COSIGN_UNAVAILABLE',
        `pre-staged cosign path is not a regular file: ${prestagedBin}`
      )
    }
    const content = await readFileImpl(prestagedBin)
    await writeFile(target, content, { mode: 0o700 })
    sourceDescription = `pre-staged binary ${prestagedBin}`
  } else {
    const effectiveUrl = cosignDownloadUrl({ override: url })
    let response
    try {
      response = await fetchReleaseDownloadWithValidatedRedirects(
        fetchImpl,
        effectiveUrl,
        {
          signal: AbortSignal.timeout(COSIGN_DOWNLOAD_TIMEOUT_MS),
        },
        { label: 'cosign verifier download' }
      )
    } catch (error) {
      throw new ReleaseSignatureError(
        'COSIGN_UNAVAILABLE',
        `unable to download the pinned cosign verifier (${effectiveUrl}): ${error instanceof Error ? error.message : String(error)}`,
        error
      )
    }
    if (!response?.ok) {
      throw new ReleaseSignatureError(
        'COSIGN_UNAVAILABLE',
        `unable to download the pinned cosign verifier (${effectiveUrl}): HTTP ${response?.status ?? 'no response'}`
      )
    }
    let buffer
    try {
      buffer = await readBoundedResponseBody(response, COSIGN_MAX_BYTES, 'cosign download')
    } catch (error) {
      throw new ReleaseSignatureError(
        'COSIGN_UNAVAILABLE',
        `unable to read the pinned cosign verifier (${effectiveUrl}): ${error instanceof Error ? error.message : String(error)}`,
        error
      )
    }
    if (buffer.length === 0 || buffer.length > COSIGN_MAX_BYTES) {
      throw new ReleaseSignatureError(
        'COSIGN_UNAVAILABLE',
        `cosign download size ${buffer.length} is outside the expected bounds`
      )
    }
    await writeFile(target, buffer, { mode: 0o700 })
    sourceDescription = `download ${effectiveUrl}`
  }

  const actual = sha256HexOfFileBuffer(await readFile(target))
  if (actual !== expected) {
    await rm(target, { force: true }).catch(() => {})
    throw new ReleaseSignatureError(
      'COSIGN_PIN_MISMATCH',
      `cosign verifier binary sha256 mismatch: ${sourceDescription} produced sha256:${actual} but this updater pins sha256:${expected}; refusing to execute an unauthenticated verifier. This is a supply-chain symptom - do not retry blindly; investigate the download path (see docs/image-pinning.md)`
    )
  }
  await chmod(target, 0o700)
  return { path: target, sha256: actual, source: sourceDescription }
}

/** cosign verify-blob argv, one pure function shared by the real execution
 *  and test introspection: exact certificate identity for the tag, exact
 *  issuer, optional offline trusted root. */
export function cosignVerifyBlobArgs({ artifactPath, bundlePath, tag, trustedRoot = null }) {
  const args = [
    'verify-blob',
    '--bundle',
    bundlePath,
    '--certificate-identity',
    releaseCertificateIdentity(tag),
    '--certificate-oidc-issuer',
    SIGSTORE_OIDC_ISSUER,
  ]
  if (trustedRoot) args.push('--trusted-root', trustedRoot)
  args.push(artifactPath)
  return args
}

function classifyCosignFailure(stderr, status, { tag }) {
  const text = String(stderr ?? '')
  const identity = releaseCertificateIdentity(tag)
  if (
    text.includes('failed to verify certificate identity') ||
    text.includes('no matching CertificateIdentity')
  ) {
    return new ReleaseSignatureError(
      'SIGNATURE_IDENTITY_MISMATCH',
      `release evidence signature carries the wrong signer identity: this release requires exactly ${identity} with issuer ${SIGSTORE_OIDC_ISSUER}. The evidence was signed by something else - treating the release as hostile and refusing it`
    )
  }
  if (
    text.includes('invalid signature') ||
    text.includes('failed to verify signature') ||
    text.includes('could not verify message')
  ) {
    return new ReleaseSignatureError(
      'SIGNATURE_CONTENT_MISMATCH',
      'release evidence signature does not match the evidence content: the artifact was tampered with or truncated after signing; refusing the release'
    )
  }
  return new ReleaseSignatureError(
    'SIGNATURE_VERIFICATION_FAILED',
    `release evidence sigstore verification failed (cosign exit ${status}); refusing unsigned/unverifiable release evidence`
  )
}

/** Verify any release asset (bytes) against its sigstore bundle text with the
 *  pinned cosign binary. Throws typed ReleaseSignatureError on any failure;
 *  returns a verification report on success. execTextImpl injects the updater
 *  exec seam so tests drive the exact argv with a fixture cosign. */
export async function verifyReleaseAssetSignature({
  tag,
  artifact,
  artifactName,
  bundleText,
  label = 'release asset',
  workDir = null,
  execTextImpl,
  fetchImpl = fetch,
  cosignUrl = null,
  cosignSha256 = null,
  cosignBin = null,
  trustedRoot = null,
}) {
  if (typeof execTextImpl !== 'function') {
    throw new Error('verifyReleaseAssetSignature requires execTextImpl')
  }
  if (typeof artifactName !== 'string' || !/^[A-Za-z0-9._-]+$/.test(artifactName)) {
    throw new Error(`invalid release asset name for signature verification: ${artifactName}`)
  }
  validateSigstoreBundleShape(bundleText, { label })

  const ownWorkDir = workDir === null
  const base = ownWorkDir ? await mkdtemp(join(tmpdir(), 'openflare-sigstore-')) : workDir
  try {
    await mkdir(base, { recursive: true, mode: 0o700 })
    const artifactPath = join(base, artifactName)
    const bundlePath = join(base, `${artifactName}.sigstore.json`)
    await writeFile(artifactPath, artifact, { mode: 0o600 })
    await writeFile(bundlePath, bundleText, { mode: 0o600 })

    // Verifier source precedence: explicit operator pre-stage, then the
    // updater image's own embedded build-time-verified cosign (itself
    // authenticated by the digest-verified image it ships in), then the
    // pinned download for drills/air-gap mirrors. The sha256 pin comparison
    // below executes in every branch, including the embedded one.
    let effectiveBin = cosignBin
    if (!effectiveBin && !cosignUrl) {
      const embedded = await stat(EMBEDDED_COSIGN_PATH).catch(() => null)
      if (embedded?.isFile()) effectiveBin = EMBEDDED_COSIGN_PATH
    }
    const cosign = await acquireCosignBinary({
      workDir: base,
      fetchImpl,
      url: cosignUrl,
      sha256: cosignSha256,
      prestagedBin: effectiveBin,
    })

    const args = cosignVerifyBlobArgs({ artifactPath, bundlePath, tag, trustedRoot })
    let outcome = null
    try {
      outcome = await execTextImpl(cosign.path, args, { timeoutMs: COSIGN_VERIFY_TIMEOUT_MS })
    } catch (error) {
      throw classifyCosignFailure(error?.stderr ?? error?.message, error?.code ?? 'spawn', { tag })
    }
    void outcome
    return {
      verified: true,
      identity: releaseCertificateIdentity(tag),
      issuer: SIGSTORE_OIDC_ISSUER,
      cosignSha256: cosign.sha256,
      cosignSource: cosign.source,
    }
  } finally {
    if (ownWorkDir) await rm(base, { recursive: true, force: true }).catch(() => {})
  }
}

/** Verify the digest evidence text against its sigstore bundle text. This is
 *  the original release-evidence entrypoint; it delegates to the generic
 *  asset verifier so the pinned-cosign path is shared with other signed
 *  release assets such as `ofctl`. */
export async function verifyReleaseEvidenceSignature({
  tag,
  digestText,
  bundleText,
  workDir = null,
  execTextImpl,
  fetchImpl = fetch,
  cosignUrl = null,
  cosignSha256 = null,
  cosignBin = null,
  trustedRoot = null,
}) {
  return verifyReleaseAssetSignature({
    tag,
    artifact: digestText,
    artifactName: 'image-digests.txt',
    bundleText,
    label: 'release image digest evidence',
    workDir,
    execTextImpl,
    fetchImpl,
    cosignUrl,
    cosignSha256,
    cosignBin,
    trustedRoot,
  })
}

export const EMBEDDED_COSIGN_PATH = '/usr/local/bin/cosign'

/** Download the sigstore bundle asset for the release digest evidence. The
 *  bundle URL is derivationally bound to the evidence URL (same release asset
 *  family, same template) so a single drill/mirror template controls both.
 *  Every failure is SIGNATURE_ASSET_MISSING: absence of the bundle means the
 *  release carries no signature evidence and is refused, never silently
 *  accepted. */
export const RELEASE_SIGNATURE_BUNDLE_FETCH_TIMEOUT_MS = 30_000

export async function fetchReleaseSignatureBundle(
  tag,
  {
    fetchImpl = fetch,
    template = undefined,
    timeoutMs = RELEASE_SIGNATURE_BUNDLE_FETCH_TIMEOUT_MS,
  } = {}
) {
  const url = `${releaseImageDigestsUrl(tag, template)}.sigstore.json`
  let response
  try {
    response = await fetchReleaseDownloadWithValidatedRedirects(
      fetchImpl,
      url,
      {
        signal: AbortSignal.timeout(
          timeoutMs > 0 ? timeoutMs : RELEASE_SIGNATURE_BUNDLE_FETCH_TIMEOUT_MS
        ),
      },
      { label: 'release signature evidence' }
    )
  } catch (error) {
    throw new ReleaseSignatureError(
      'SIGNATURE_ASSET_MISSING',
      `unable to download release signature evidence for ${tag}: ${error instanceof Error ? error.message : String(error)}`,
      error
    )
  }
  if (!response?.ok) {
    throw new ReleaseSignatureError(
      'SIGNATURE_ASSET_MISSING',
      `unable to download release signature evidence for ${tag}: HTTP ${response?.status ?? 'no response'}`
    )
  }
  let text
  try {
    text = await readBoundedResponseText(
      response,
      SIGSTORE_BUNDLE_MAX_BYTES,
      'release image digest evidence sigstore bundle'
    )
  } catch (error) {
    throw new ReleaseSignatureError(
      'SIGNATURE_BUNDLE_MALFORMED',
      `unable to read release image digest evidence sigstore bundle: ${error instanceof Error ? error.message : String(error)}`,
      error
    )
  }
  validateSigstoreBundleShape(text, { label: 'release image digest evidence' })
  return { url, text }
}

/** Extract exactly one `# commit: <40 lowercase hex>` binding from signed
 *  digest evidence text. Absent, duplicated or malformed bindings are evidence
 *  tampering and fail closed. */
export function extractReleaseRecordCommit(digestText) {
  const matches = []
  for (const line of String(digestText).split('\n')) {
    if (line.startsWith('# commit: ')) matches.push(line.slice('# commit: '.length).trim())
  }
  if (matches.length !== 1) {
    throw new ReleaseSignatureError(
      'COMMIT_BINDING_MISSING',
      `signed release evidence carries ${matches.length} commit bindings; exactly one is required`
    )
  }
  if (!/^[0-9a-f]{40}$/.test(matches[0])) {
    throw new ReleaseSignatureError(
      'COMMIT_BINDING_MISSING',
      `signed release evidence commit binding is malformed: ${matches[0]}`
    )
  }
  return matches[0]
}

/** Compare the signed commit binding with the commit the target tag actually
 *  resolves to in the release checkout. The caller supplies the resolution
 *  result so this stays pure and testable. */
export function assertCommitBinding({ digestText, resolvedCommit, tag }) {
  const bound = extractReleaseRecordCommit(digestText)
  if (resolvedCommit !== bound) {
    throw new ReleaseSignatureError(
      'COMMIT_BINDING_MISMATCH',
      `release tag ${tag} resolves to commit ${resolvedCommit ?? '<unresolved>'} but the signed release evidence binds commit ${bound}; the tag was moved without a corresponding release - refusing to trust the checkout content`
    )
  }
  return bound
}

/** Operator knobs, validated once at server boot (fail fast on garbage):
 *  strict booleans and shape-checked values, mirroring the installer input
 *  validation pattern. Returns the normalized config object. */
export function sigstoreConfigFromEnv(env = process.env) {
  const hatch = env.OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS ?? '0'
  if (!['0', '1', ''].includes(hatch)) {
    throw new Error('OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS must be 0 or 1')
  }
  const trustedRoot = env.OPENFLARE_SIGSTORE_TRUSTED_ROOT ?? ''
  if (trustedRoot && !trustedRoot.startsWith('/')) {
    throw new Error('OPENFLARE_SIGSTORE_TRUSTED_ROOT must be an absolute path')
  }
  const cosignBin = env.OPENFLARE_COSIGN_BIN ?? ''
  if (cosignBin && !cosignBin.startsWith('/')) {
    throw new Error('OPENFLARE_COSIGN_BIN must be an absolute path')
  }
  const cosignUrl = env.OPENFLARE_COSIGN_URL ?? ''
  if (
    cosignUrl &&
    !/^https:\/\/\S+$/.test(cosignUrl) &&
    !/^http:\/\/(localhost|127\.0\.0\.1|::1|\[::1\])(:\d+)?\/\S*$/.test(cosignUrl)
  ) {
    throw new Error(
      'OPENFLARE_COSIGN_URL must be HTTPS (or loopback HTTP for drills) without whitespace'
    )
  }
  const cosignSha256 = env.OPENFLARE_COSIGN_SHA256 ?? ''
  if (cosignSha256 && !/^[0-9a-f]{64}$/.test(cosignSha256)) {
    throw new Error('OPENFLARE_COSIGN_SHA256 must be 64 lowercase hex characters')
  }
  if (cosignSha256 && !cosignUrl && !cosignBin) {
    throw new Error(
      'OPENFLARE_COSIGN_SHA256 only makes sense together with OPENFLARE_COSIGN_URL or OPENFLARE_COSIGN_BIN'
    )
  }
  if (cosignUrl && cosignBin) {
    throw new Error('OPENFLARE_COSIGN_URL and OPENFLARE_COSIGN_BIN are mutually exclusive')
  }
  return {
    allowUnsignedReleaseAssets: hatch === '1',
    trustedRoot: trustedRoot || null,
    cosignBin: cosignBin || null,
    cosignUrl: cosignUrl || null,
    cosignSha256: cosignSha256 || null,
  }
}
