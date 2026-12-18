// Verified replacement of the host operator CLI (`ofctl`) after an upgrade.
//
// An upgrade pins the installation to the target release tag, but the CLI an
// operator invokes from the host does not move with the container train. A
// stale `ofctl` still works (it delegates to the updater), yet reports its own
// embedded tag and then warns about the mismatch. This module closes that
// window: download the target tag's `ofctl` asset, verify its published
// sha256, verify the sigstore bundle with the pinned cosign verifier, and
// atomically replace the existing file in the directory mounted for exactly
// this purpose.
//
// The trust boundary is the same one the updater uses for release evidence:
// the embedded cosign pin authenticates the verifier, the verifier
// authenticates the bundle, and the bundle is bound to the exact release tag
// identity. Since that identity is shared by every release signed from the
// default branch, the default-branch signature alone cannot prove the binary
// was built for the requested tag. The target tag's signed `image-digests.txt`
// therefore carries a `# ofctl-sha256:` binding, and the downloaded CLI must
// match it. The signature on that record is verified here when the caller did
// not already supply the binding from verified evidence.
//
// The published `ofctl.sha256` is still checked as a transport/asset-mismatch
// check before the signature so obviously wrong bytes never reach cosign, and
// the CLI's own sigstore bundle is verified as defense in depth. Nothing is
// written until every check passes.

import { createHash, randomUUID } from 'node:crypto'
import { chmod, chown, lstat, open, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { readBoundedResponseBody, readBoundedResponseText } from './httpResponse.mjs'
import { fetchReleaseDownloadWithValidatedRedirects } from './releaseDownload.mjs'
import {
  extractReleaseAssetSha256,
  extractReleaseRecordTag,
  fetchReleaseImageDigests,
  releaseImageDigestsUrl,
} from './releaseImageDigests.mjs'
import {
  fetchReleaseSignatureBundle,
  SIGSTORE_BUNDLE_MAX_BYTES,
  validateSigstoreBundleShape,
  verifyReleaseAssetSignature,
  verifyReleaseEvidenceSignature,
} from './releaseSignatureVerification.mjs'

export const OFCTL_ASSET_NAME = 'ofctl'
export const OFCTL_MOUNT_DIR = '/run/openflare-ofctl'
export const OFCTL_DESTINATION_NAME = 'ofctl'

const OFCTL_MAX_BYTES = 8 * 1024 * 1024
const SHA256_ASSET_MAX_BYTES = 4 * 1024
const RELEASE_ASSET_FETCH_TIMEOUT_MS = 120_000

export class OfctlRefreshError extends Error {
  constructor(code, message, cause = undefined) {
    super(`${code}: ${message}`)
    this.code = code
    this.cause = cause
  }
}

/** Derive a sibling release asset URL from the digest-evidence URL. Both are
 *  published in the same tag directory, so one drill/air-gap template
 *  controls the whole asset family without a second URL knob. */
export function ofctlAssetUrl(tag, asset, { template } = {}) {
  if (typeof asset !== 'string' || !/^[A-Za-z0-9._-]+$/.test(asset)) {
    throw new OfctlRefreshError('OFCTL_ASSET_NAME', `invalid ofctl asset name: ${asset}`)
  }
  const digestUrl = releaseImageDigestsUrl(tag, template)
  const url = new URL(digestUrl)
  const slash = url.pathname.lastIndexOf('/')
  url.pathname = `${url.pathname.slice(0, slash + 1)}${asset}`
  return url.toString()
}

/** Strict parse of the published `ofctl.sha256` asset. It must carry exactly
 *  one sha256 entry naming `ofctl`; a checksum file that points at another
 *  file is refused rather than followed. */
export function parseOfctlSha256Asset(text) {
  const normalized = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .trim()
  const lines = normalized === '' ? [] : normalized.split('\n')
  if (lines.length !== 1) {
    throw new OfctlRefreshError(
      'OFCTL_CHECKSUM_MALFORMED',
      'ofctl.sha256 must contain exactly one checksum entry'
    )
  }
  const match = /^([0-9a-fA-F]{64}) [ *](ofctl)$/.exec(lines[0].trim())
  if (!match) {
    throw new OfctlRefreshError(
      'OFCTL_CHECKSUM_MALFORMED',
      'ofctl.sha256 is not in `<sha256>  ofctl` format'
    )
  }
  return match[1].toLowerCase()
}

async function fetchReleaseAsset(url, { fetchImpl, maxBytes, label, optional = false } = {}) {
  let response
  try {
    response = await fetchReleaseDownloadWithValidatedRedirects(
      fetchImpl,
      url,
      {
        signal: AbortSignal.timeout(RELEASE_ASSET_FETCH_TIMEOUT_MS),
      },
      { label }
    )
  } catch (error) {
    throw new OfctlRefreshError(
      'OFCTL_ASSET_UNAVAILABLE',
      `unable to download ${label}: ${error instanceof Error ? error.message : String(error)}`,
      error
    )
  }
  if (response?.status === 404 && optional) return null
  if (!response?.ok) {
    throw new OfctlRefreshError(
      'OFCTL_ASSET_UNAVAILABLE',
      `unable to download ${label}: HTTP ${response?.status ?? 'no response'}`
    )
  }
  let bytes
  try {
    bytes = await readBoundedResponseBody(response, maxBytes, label)
  } catch (error) {
    throw new OfctlRefreshError(
      'OFCTL_ASSET_UNAVAILABLE',
      `unable to read ${label}: ${error instanceof Error ? error.message : String(error)}`,
      error
    )
  }
  if (bytes.length === 0) {
    throw new OfctlRefreshError('OFCTL_ASSET_UNAVAILABLE', `${label} is empty`)
  }
  return bytes
}

async function fetchReleaseAssetText(url, options) {
  let response
  try {
    response = await fetchReleaseDownloadWithValidatedRedirects(
      options.fetchImpl,
      url,
      {
        signal: AbortSignal.timeout(RELEASE_ASSET_FETCH_TIMEOUT_MS),
      },
      { label: options.label }
    )
  } catch (error) {
    throw new OfctlRefreshError(
      'OFCTL_ASSET_UNAVAILABLE',
      `unable to download ${options.label}: ${error instanceof Error ? error.message : String(error)}`,
      error
    )
  }
  if (!response?.ok) {
    throw new OfctlRefreshError(
      'OFCTL_ASSET_UNAVAILABLE',
      `unable to download ${options.label}: HTTP ${response?.status ?? 'no response'}`
    )
  }
  return readBoundedResponseText(response, options.maxBytes, options.label)
}

async function fsyncDirectory(path) {
  let handle
  try {
    handle = await open(path, 'r')
    await handle.sync()
  } catch {
    // Some virtualized Docker filesystems do not support directory fsync.
    // Rename atomicity is still provided by the filesystem namespace.
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** Atomically replace an existing executable file. The temporary file is
 *  created in the same directory (the only way rename is atomic), written and
 *  fsynced before the rename, and never created when either verification
 *  failed. The prior mode and ownership are preserved where the filesystem
 *  exposes them. */
async function replaceExecutableAtomic(path, bytes) {
  const prior = await lstat(path)
  if (prior.isSymbolicLink() || !prior.isFile()) {
    throw new OfctlRefreshError(
      'OFCTL_DESTINATION_INVALID',
      `${path} is not a regular file; refusing to replace it`
    )
  }

  const directory = dirname(path)
  const tmp = join(
    directory,
    `.${path.slice(path.lastIndexOf('/') + 1)}.${process.pid}.${randomUUID()}.tmp`
  )
  let handle
  try {
    handle = await open(tmp, 'wx', 0o600)
    await handle.writeFile(bytes)
    await handle.sync()
    await handle.close()
    handle = undefined
    try {
      await chown(tmp, prior.uid, prior.gid)
    } catch {
      // Docker Desktop filesystems may not expose chown; rename remains the
      // correctness boundary.
    }
    await chmod(tmp, prior.mode & 0o777 || 0o755)
    await rename(tmp, path)
    await fsyncDirectory(directory)
  } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** Resolve the target tag's signed ofctl sha256 binding. When the caller
 *  already extracted it from verified digest evidence (`expectedOfctlSha256`),
 *  that value is validated and reused. Otherwise the helper fetches the
 *  exact-tag digest record and its sigstore bundle, verifies the signature,
 *  requires the record's `# tag:` header to name the requested tag, and
 *  extracts the binding. */
async function resolveExpectedOfctlSha256({
  tag,
  expectedOfctlSha256,
  fetchImpl,
  execTextImpl,
  sigstore,
  template,
  workDir,
}) {
  if (expectedOfctlSha256 !== null && expectedOfctlSha256 !== undefined) {
    if (typeof expectedOfctlSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(expectedOfctlSha256)) {
      throw new OfctlRefreshError(
        'OFCTL_EVIDENCE_MALFORMED',
        `expected ofctl sha256 binding is not 64 lowercase hex characters: ${expectedOfctlSha256}`
      )
    }
    return expectedOfctlSha256
  }

  let evidence
  try {
    evidence = await fetchReleaseImageDigests(tag, { fetchImpl, template })
  } catch (error) {
    throw new OfctlRefreshError(
      'OFCTL_EVIDENCE_UNAVAILABLE',
      `unable to download signed release digest evidence for ${tag}: ${error instanceof Error ? error.message : String(error)}`,
      error
    )
  }

  const bundle = await fetchReleaseSignatureBundle(tag, { fetchImpl, template })
  await verifyReleaseEvidenceSignature({
    tag,
    digestText: evidence.text,
    bundleText: bundle.text,
    workDir,
    execTextImpl,
    fetchImpl,
    cosignUrl: sigstore.cosignUrl ?? null,
    cosignSha256: sigstore.cosignSha256 ?? null,
    cosignBin: sigstore.cosignBin ?? null,
    trustedRoot: sigstore.trustedRoot ?? null,
  })

  let recordTag
  try {
    recordTag = extractReleaseRecordTag(evidence.text)
  } catch (error) {
    throw new OfctlRefreshError(
      'OFCTL_EVIDENCE_MALFORMED',
      `signed release digest evidence for ${tag} is malformed: ${error instanceof Error ? error.message : String(error)}`,
      error
    )
  }
  if (recordTag !== tag) {
    throw new OfctlRefreshError(
      'OFCTL_EVIDENCE_TAG_MISMATCH',
      `signed release digest evidence names tag ${recordTag}, not target tag ${tag}; refusing to bind the CLI to another release`
    )
  }

  try {
    return extractReleaseAssetSha256(evidence.text, 'ofctl')
  } catch (error) {
    throw new OfctlRefreshError(
      'OFCTL_EVIDENCE_MALFORMED',
      `signed release digest evidence for ${tag} carries no usable ofctl sha256 binding: ${error instanceof Error ? error.message : String(error)}`,
      error
    )
  }
}

/** Download, verify and atomically install the target tag's `ofctl` into
 *  `mountDir`. Returns:
 *    { state: 'replaced', tag, sha256, path }  — new bytes are live;
 *    { state: 'unavailable', tag }              — the tag publishes no ofctl
 *                                                 asset (rc releases do not).
 *  Every verification failure throws and leaves the existing binary
 *  byte-for-byte untouched. */
export async function applyOfctlRefresh({
  tag,
  mountDir = OFCTL_MOUNT_DIR,
  destinationName = OFCTL_DESTINATION_NAME,
  fetchImpl = fetch,
  execTextImpl,
  sigstore = {},
  template = process.env.OPENFLARE_RELEASE_IMAGE_DIGESTS_URL_TEMPLATE,
  workDir = null,
  expectedOfctlSha256 = null,
} = {}) {
  if (destinationName !== OFCTL_DESTINATION_NAME) {
    throw new OfctlRefreshError(
      'OFCTL_DESTINATION_INVALID',
      `refusing to write an unexpected CLI name: ${destinationName}`
    )
  }

  let mountInfo
  try {
    mountInfo = await lstat(mountDir)
  } catch (error) {
    throw new OfctlRefreshError(
      'OFCTL_MOUNT_MISSING',
      `the ofctl mount is not available at ${mountDir}`,
      error
    )
  }
  if (mountInfo.isSymbolicLink() || !mountInfo.isDirectory()) {
    throw new OfctlRefreshError(
      'OFCTL_MOUNT_MISSING',
      `the ofctl mount ${mountDir} is not a real directory`
    )
  }

  const destination = join(mountDir, destinationName)
  try {
    await lstat(destination)
  } catch (error) {
    throw new OfctlRefreshError(
      'OFCTL_DESTINATION_MISSING',
      `no installed ofctl at ${destination}; install the CLI first`,
      error
    )
  }

  const ofctlUrl = ofctlAssetUrl(tag, OFCTL_ASSET_NAME, { template })
  const sha256Url = ofctlAssetUrl(tag, `${OFCTL_ASSET_NAME}.sha256`, { template })
  const bundleUrl = ofctlAssetUrl(tag, `${OFCTL_ASSET_NAME}.sigstore.json`, { template })

  const asset = await fetchReleaseAsset(ofctlUrl, {
    fetchImpl,
    maxBytes: OFCTL_MAX_BYTES,
    label: `ofctl asset for ${tag}`,
    optional: true,
  })
  if (asset === null) {
    return { state: 'unavailable', tag, url: ofctlUrl }
  }

  const sha256Text = await fetchReleaseAssetText(sha256Url, {
    fetchImpl,
    maxBytes: SHA256_ASSET_MAX_BYTES,
    label: `ofctl sha256 asset for ${tag}`,
  })
  const expectedSha256 = parseOfctlSha256Asset(sha256Text)
  const actualSha256 = createHash('sha256').update(asset).digest('hex')
  if (actualSha256 !== expectedSha256) {
    throw new OfctlRefreshError(
      'OFCTL_CHECKSUM_MISMATCH',
      `downloaded ofctl for ${tag} has sha256:${actualSha256}, but the published ofctl.sha256 says sha256:${expectedSha256}; refusing to replace the installed CLI`
    )
  }

  const evidenceSha256 = await resolveExpectedOfctlSha256({
    tag,
    expectedOfctlSha256,
    fetchImpl,
    execTextImpl,
    sigstore,
    template,
    workDir,
  })
  if (actualSha256 !== evidenceSha256) {
    throw new OfctlRefreshError(
      'OFCTL_EVIDENCE_MISMATCH',
      `downloaded ofctl for ${tag} has sha256:${actualSha256}, but the verified release digest evidence for ${tag} binds sha256:${evidenceSha256}; refusing to replace the installed CLI`
    )
  }

  const bundleText = await fetchReleaseAssetText(bundleUrl, {
    fetchImpl,
    maxBytes: SIGSTORE_BUNDLE_MAX_BYTES,
    label: `ofctl sigstore bundle for ${tag}`,
  })
  validateSigstoreBundleShape(bundleText, { label: `ofctl release asset for ${tag}` })
  await verifyReleaseAssetSignature({
    tag,
    artifact: asset,
    artifactName: OFCTL_ASSET_NAME,
    bundleText,
    label: `ofctl release asset for ${tag}`,
    workDir,
    execTextImpl,
    fetchImpl,
    cosignUrl: sigstore.cosignUrl ?? null,
    cosignSha256: sigstore.cosignSha256 ?? null,
    cosignBin: sigstore.cosignBin ?? null,
    trustedRoot: sigstore.trustedRoot ?? null,
  })

  await replaceExecutableAtomic(destination, asset)
  return { state: 'replaced', tag, sha256: actualSha256, path: destination, url: ofctlUrl }
}
