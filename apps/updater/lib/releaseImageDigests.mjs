// Release-published digest evidence admission. The release workflow records
// image digests from buildx metadata at build/push time; this module downloads
// that exact record and compares the local post-pull daemon evidence against
// it. There is deliberately no fallback to mutable-tag re-resolution.

import { readBoundedResponseText } from './httpResponse.mjs'

// The record parsers in this module are also imported by release-workflow
// scripts (scripts/upgrade/fixture.mjs) that run in the publishing job from
// a bare checkout with no node_modules. releaseDownload.mjs depends on the
// openflare-advisory-feed workspace package, so it is loaded only when a
// download is actually performed; importing this module must stay
// dependency-free. scripts/test/release-assets-bare-imports.test.mjs guards it.
const loadReleaseDownload = () => import('./releaseDownload.mjs')

const RELEASE_OWNER = 'becoolme'
const RELEASE_REPO = 'openflare-control'
export const RELEASE_FETCH_TIMEOUT_MS = 15_000
const RELEASE_RECORD_MAX_BYTES = 64 * 1024

// The release train as this updater version knows it. The parser and target
// post-pull admission deliberately do not require exactly this set: a newer
// release may grow the train, and every first-party image in the target
// pull/evidence set must simply be present and match. Discovery is stricter
// (see validateReleaseImageDigestTrainCompleteness below) because a missing
// current member is indistinguishable from truncated evidence. The release
// workflow and same-tag installer still enforce the exact published train for
// their own release. This discovery set stays at the runtime images the
// updater deploys: build-only images (for example the build-runner) are extra
// evidence entries, which the parser deliberately accepts, and adding them
// here would make every older release fixture look truncated.
export const RELEASE_TRAIN_IMAGE_NAMES = Object.freeze([
  'openflare-host',
  'openflare-provider',
  'openflare-sql',
  'openflare-cell-controller',
  'openflare-container-agent',
  'openflare-plane',
  'openflare-console',
  'openflare-updater',
  'openflare-git-builder',
  'openflare-git-runner',
  'openflare-cell-router',
  'openflare-backup-runner',
])

const DIGEST_PATTERN = /@sha256:[0-9a-f]{64}$/
const REPOSITORY_DIGEST_PATTERN = /^[^\s@]+@sha256:[0-9a-f]{64}$/
const DIGEST_VALUE_PATTERN = /^sha256:[0-9a-f]{64}$/
const RELEASE_TAG_PATTERN = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.(0|[1-9]\d*))?$/
const SUPPORTED_RELEASE_PLATFORMS = Object.freeze(['linux/amd64', 'linux/arm64'])
const PLATFORMS_HEADER_PATTERN = /^#\s*platforms:\s*(\S+)$/
const PLATFORM_DIGEST_PATTERN =
  /^#\s*platform-digest:\s+(linux\/(?:amd64|arm64))\s+(openflare-[a-z0-9]+(?:-[a-z0-9]+)*)\s+manifest=(sha256:[0-9a-f]{64})\s+config=(sha256:[0-9a-f]{64})$/

/** Container platform of the running updater. Update images are Linux only,
 *  so the userspace architecture decides which release platform applies. */
export function containerPlatform({ arch = process.arch } = {}) {
  const normalized = arch === 'x64' ? 'amd64' : arch
  if (normalized !== 'amd64' && normalized !== 'arm64') {
    throw new Error(`unsupported container architecture for release evidence: ${arch}`)
  }
  return `linux/${normalized}`
}

/** Parse the comment-only per-platform evidence that accompanies the
 *  line-oriented index-digest record. Legacy records have no comments and
 *  return an empty platform list, preserving their single-arch behavior. */
export function parseReleasePlatformDigests(text) {
  if (typeof text !== 'string') throw new Error('release image digest evidence must be text')
  const platforms = []
  const entries = new Map()
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    const header = PLATFORMS_HEADER_PATTERN.exec(line)
    if (header) {
      for (const platform of header[1].split(',').map((value) => value.trim())) {
        if (!platform) throw new Error('release image digest evidence has an empty platform entry')
        if (!SUPPORTED_RELEASE_PLATFORMS.includes(platform)) {
          throw new Error(
            `release image digest evidence names an unsupported platform: ${platform}`
          )
        }
        if (!platforms.includes(platform)) platforms.push(platform)
      }
      continue
    }
    const match = PLATFORM_DIGEST_PATTERN.exec(line)
    if (!match) continue
    const [, platform, image, manifest, config] = match
    if (!entries.has(image)) entries.set(image, new Map())
    const byPlatform = entries.get(image)
    const prior = byPlatform.get(platform)
    if (prior && (prior.manifest !== manifest || prior.config !== config)) {
      throw new Error(`release image digest evidence repeats ${image} for ${platform}`)
    }
    byPlatform.set(platform, { manifest, config })
  }
  if (platforms.length === 0 && entries.size > 0) {
    throw new Error('release image digest evidence has platform digests but no platform list')
  }
  return { platforms, entries }
}

/** Discovery-time platform completeness gate. A release that declares
 *  multi-platform evidence must carry a record for every train image on the
 *  running platform; otherwise that platform cannot be verified after pull. */
export function validateReleasePlatformEvidence(
  { platforms = [], entries = new Map() },
  requiredImageNames = RELEASE_TRAIN_IMAGE_NAMES,
  platform = containerPlatform()
) {
  if (platforms.length === 0) return
  if (!platforms.includes(platform)) {
    throw new Error(
      `release image digest evidence does not support the running platform ${platform}; supported: ${platforms.join(', ')}`
    )
  }
  for (const name of requiredImageNames) {
    if (!entries.get(name)?.get(platform)) {
      throw new Error(`release image digest evidence is missing ${platform} for ${name}`)
    }
  }
}

export function imageReferenceBasename(reference) {
  if (typeof reference !== 'string' || !reference || /\s/.test(reference)) {
    throw new Error(`invalid image reference: ${reference}`)
  }
  let name = reference
  const digestAt = name.lastIndexOf('@')
  if (digestAt !== -1) name = name.slice(0, digestAt)
  const base = name.slice(name.lastIndexOf('/') + 1)
  const tagAt = base.lastIndexOf(':')
  return tagAt === -1 ? base : base.slice(0, tagAt)
}

/** Parse and validate the release asset's exact line-oriented format:
 *  comments/blank lines plus one repository@sha256 token per train image. */
export function parseReleaseImageDigestRecord(text) {
  if (typeof text !== 'string' || text.length === 0) {
    throw new Error('release image digest evidence is empty')
  }
  if (text.length > RELEASE_RECORD_MAX_BYTES) {
    throw new Error('release image digest evidence exceeds the 64 KiB parser bound')
  }
  const entries = new Map()
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (!line || line.startsWith('#')) continue
    if (/\s/.test(line) || !DIGEST_PATTERN.test(line)) {
      throw new Error(`malformed release image digest evidence line: ${line}`)
    }
    const at = line.lastIndexOf('@')
    const repository = line.slice(0, at)
    const digest = line.slice(at + 1)
    const name = repository.slice(repository.lastIndexOf('/') + 1)
    if (!/^openflare-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
      throw new Error(`release image digest evidence contains a non-OpenFlare image: ${name}`)
    }
    if (entries.has(name)) {
      throw new Error(`release image digest evidence repeats ${name}`)
    }
    entries.set(name, digest)
  }
  if (entries.size === 0) {
    throw new Error('release image digest evidence records no images')
  }
  return entries
}

/** Extract the single release-tag header carried by signed digest evidence.
 *  Callers that cannot resolve the tag in a checkout (for example the host CLI
 *  refresh helper) use it to bind the evidence bytes to the requested tag.
 *  Absent, duplicated or malformed headers fail closed. */
export function extractReleaseRecordTag(text) {
  if (typeof text !== 'string') throw new Error('release image digest evidence must be text')
  const tags = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line.startsWith('# tag: ')) tags.push(line.slice('# tag: '.length))
  }
  if (tags.length !== 1) {
    throw new Error(
      `release image digest evidence carries ${tags.length} tag headers; exactly one is required`
    )
  }
  if (!RELEASE_TAG_PATTERN.test(tags[0])) {
    throw new Error(
      `release image digest evidence tag header is malformed: ${tags[0] || '<empty>'}`
    )
  }
  return tags[0]
}

/** Extract exactly one signed sha256 binding for a release asset. The release
 *  workflow records `# <asset>-sha256: <64 lowercase hex>` lines before
 *  signing `image-digests.txt`, so the authenticated record pins the exact
 *  asset bytes in addition to the image digests. Absent, duplicated or
 *  malformed bindings fail closed. */
export function extractReleaseAssetSha256(text, asset) {
  if (typeof text !== 'string') throw new Error('release image digest evidence must be text')
  if (typeof asset !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(asset)) {
    throw new Error(`invalid release asset binding name: ${asset}`)
  }
  const prefix = `# ${asset}-sha256: `
  const bindings = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line.startsWith(prefix)) bindings.push(line.slice(prefix.length))
  }
  if (bindings.length !== 1) {
    throw new Error(
      `release image digest evidence carries ${bindings.length} ${asset} sha256 bindings; exactly one is required`
    )
  }
  if (!/^[0-9a-f]{64}$/.test(bindings[0])) {
    throw new Error(
      `release image digest evidence ${asset} sha256 binding is malformed: ${bindings[0] || '<empty>'}`
    )
  }
  return bindings[0]
}

/** Discovery-time completeness gate for the release train as this updater
 *  knows it. This is deliberately separate from the forward-compatible parser
 *  above: a record that omits a current train member is indistinguishable from
 *  an asset truncated exactly at a line boundary, so update discovery must
 *  fail closed. Extra entries remain valid so a newer release can grow the
 *  train; target-driven post-pull verification then decides which of those
 *  entries the target rollout actually needs. Retiring a current member is a
 *  train-shape migration and requires a deliberately transitioned updater —
 *  an old updater cannot prove that the absence is intentional. */
export function validateReleaseImageDigestTrainCompleteness(
  entries,
  requiredImageNames = RELEASE_TRAIN_IMAGE_NAMES
) {
  const missing = requiredImageNames.filter((name) => !entries.has(name))
  if (missing.length > 0) {
    throw new Error(`release image digest evidence is incomplete; missing ${missing.join(', ')}`)
  }
  return entries
}

export function releaseImageDigestsUrl(
  tag,
  template = process.env.OPENFLARE_RELEASE_IMAGE_DIGESTS_URL_TEMPLATE
) {
  if (!RELEASE_TAG_PATTERN.test(tag)) {
    throw new Error(`release image digest evidence cannot be resolved for non-release tag: ${tag}`)
  }
  // An empty or blank template means "not configured". The node compose
  // file passes `${OPENFLARE_RELEASE_IMAGE_DIGESTS_URL_TEMPLATE:-}` through,
  // so an unset operator value reaches the container as an empty string.
  const configured = typeof template === 'string' && template.trim() !== '' ? template : null
  const effective =
    configured ??
    `https://github.com/${RELEASE_OWNER}/${RELEASE_REPO}/releases/download/{tag}/image-digests.txt`
  if ((effective.match(/\{tag\}/g) ?? []).length !== 1) {
    throw new Error('OPENFLARE_RELEASE_IMAGE_DIGESTS_URL_TEMPLATE must contain exactly one {tag}')
  }
  const url = new URL(effective.replace('{tag}', tag))
  const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error(
      `release image digest evidence URL must be HTTPS (or loopback HTTP for drills): ${url}`
    )
  }
  if (url.username || url.password) {
    throw new Error('release image digest evidence URL must not contain credentials')
  }
  return url.toString()
}

export async function fetchReleaseImageDigests(
  tag,
  { fetchImpl = fetch, template = undefined, timeoutMs = RELEASE_FETCH_TIMEOUT_MS } = {}
) {
  const url = releaseImageDigestsUrl(tag, template)
  let response
  try {
    const { fetchReleaseDownloadWithValidatedRedirects } = await loadReleaseDownload()
    response = await fetchReleaseDownloadWithValidatedRedirects(
      fetchImpl,
      url,
      {
        signal: AbortSignal.timeout(timeoutMs > 0 ? timeoutMs : RELEASE_FETCH_TIMEOUT_MS),
      },
      { label: 'release image digest evidence' }
    )
  } catch (error) {
    throw new Error(
      `unable to download release image digest evidence for ${tag}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    )
  }
  if (!response?.ok) {
    throw new Error(
      `unable to download release image digest evidence for ${tag}: HTTP ${response?.status ?? 'no response'}`
    )
  }
  const text = await readBoundedResponseText(
    response,
    RELEASE_RECORD_MAX_BYTES,
    `release image digest evidence for ${tag}`
  )
  const entries = parseReleaseImageDigestRecord(text)
  const platformDigests = parseReleasePlatformDigests(text)
  return {
    url,
    entries,
    text,
    platforms: platformDigests.platforms,
    platformDigests: platformDigests.entries,
  }
}

/** Validate the image supply-chain shape of the checked-out target compose
 *  model. First-party images are exact release-tag references, optionally
 *  carrying the release-train digest stamped into the signed direct-compose
 *  bundle. A stamped digest must match the authenticated release evidence when
 *  that evidence is supplied; an unstamped tag remains valid for the git
 *  checkout because post-pull daemon evidence is compared before rollout.
 *  Every third-party service image must already be an immutable digest
 *  reference because the updater deliberately does not pull or version
 *  unrelated mutable infrastructure dependencies. */
export function validateComposeImageSupplyChain(composeModel, target, releaseEntries = null) {
  const services = composeModel?.services ?? {}
  const problems = []
  for (const [service, definition] of Object.entries(services)) {
    const image = definition?.image
    if (typeof image !== 'string' || !image) continue
    const name = imageReferenceBasename(image)
    if (name.startsWith('openflare-')) {
      const digestCount = (image.match(/@/g) ?? []).length
      if (digestCount > 1) {
        problems.push(`${service}: ${image} carries a malformed first-party image digest`)
        continue
      }
      const digestAt = image.lastIndexOf('@')
      const taggedReference = digestAt === -1 ? image : image.slice(0, digestAt)
      if (!taggedReference.endsWith(`:${target}`)) {
        problems.push(`${service}: ${image} is not the exact release-tag reference for ${target}`)
        continue
      }
      if (digestAt !== -1) {
        const digest = image.slice(digestAt + 1)
        if (!DIGEST_VALUE_PATTERN.test(digest)) {
          problems.push(`${service}: ${image} carries a malformed first-party image digest`)
        } else if (releaseEntries && releaseEntries.get(name) !== digest) {
          problems.push(
            `${service}: ${image} does not carry the release-evidence digest for ${name}`
          )
        }
      }
    } else if (!DIGEST_PATTERN.test(image)) {
      problems.push(`${service}: third-party image is not digest-pinned: ${image}`)
    }
  }
  if (problems.length) {
    throw new Error(`target compose release-image contract failed: ${problems.join('; ')}`)
  }
}

function digestPart(repositoryDigest) {
  const at = repositoryDigest.lastIndexOf('@')
  if (at <= 0) throw new Error(`invalid repository digest: ${repositoryDigest}`)
  return repositoryDigest.slice(at + 1)
}

/** Compare post-pull daemon evidence with the release evidence. A digest equal
 *  to the release index digest (or the running platform's signed manifest
 *  digest) under any repository alias proves content identity; a conflicting
 *  digest under the same image basename is ambiguity and fails closed instead
 *  of being hidden by tag reuse or a local mirror.
 *
 *  When the record declares platform evidence, the running platform must be
 *  supported and the pulled image's architecture and image ID must match that
 *  platform's signed record. A missing platform entry, a missing local
 *  platform inspection, or any mismatch is fatal — never a warning.
 *
 *  Docker's image ID depends on the image store. The classic overlay2 store
 *  reports the config digest; the containerd image store (the default for
 *  fresh Engine 29 installs and Docker Desktop) reports the digest of the
 *  pulled target — the platform image manifest, or the manifest list when the
 *  image was pulled by tag. Each of those is a signed, content-addressed
 *  digest that pins the platform config: the manifest names the config, and
 *  the release pipeline only publishes manifest lists holding exactly one
 *  image manifest per platform, so list digest + architecture selects exactly
 *  the signed platform manifest. Any other image ID fails closed. */
/** True when a local Docker image ID is one of the signed digests that pin the
 *  running platform's image: the config digest (overlay2 store), or the
 *  platform manifest / manifest-list digest (containerd image store). */
export function platformImageIdMatches(imageId, { config, manifest, index }) {
  if (!DIGEST_VALUE_PATTERN.test(imageId ?? '')) return false
  return [config, manifest, index].some(
    (digest) => DIGEST_VALUE_PATTERN.test(digest ?? '') && digest === imageId
  )
}

export function verifyReleaseImageDigestEntries({
  entries,
  releaseEntries,
  releasePlatforms = [],
  platformDigests = new Map(),
  runningPlatform = releasePlatforms.length > 0 ? containerPlatform() : null,
  platformEvidence = [],
}) {
  if (releasePlatforms.length > 0 && !releasePlatforms.includes(runningPlatform)) {
    throw new Error(
      `release image digest evidence does not support the running platform ${runningPlatform}; supported: ${releasePlatforms.join(', ')}`
    )
  }
  const evidenceByImage = new Map(platformEvidence.map((entry) => [entry.image, entry]))
  const verified = []
  for (const entry of entries) {
    const name = imageReferenceBasename(entry.image)
    if (!name.startsWith('openflare-')) continue
    const expected = releaseEntries.get(name)
    if (!expected) {
      throw new Error(
        `release image digest evidence has no entry for first-party image ${entry.image}`
      )
    }
    let platformRecord = null
    if (releasePlatforms.length > 0) {
      platformRecord = platformDigests.get(name)?.get(runningPlatform)
      if (!platformRecord) {
        throw new Error(
          `release image digest evidence is missing ${runningPlatform} for first-party image ${entry.image}`
        )
      }
      const evidence = evidenceByImage.get(entry.image)
      if (!evidence) {
        throw new Error(
          `no local platform evidence recorded for ${entry.image}; refusing to roll out an unverified platform image`
        )
      }
      if (evidence.platform !== runningPlatform) {
        throw new Error(
          `pulled platform mismatch for ${entry.image}: daemon reports ${evidence.platform} but release evidence requires ${runningPlatform}`
        )
      }
      if (!DIGEST_VALUE_PATTERN.test(evidence.imageId ?? '')) {
        throw new Error(`malformed image ID evidence for ${entry.image}`)
      }
      if (!platformImageIdMatches(evidence.imageId, { index: expected, ...platformRecord })) {
        throw new Error(
          `pulled platform image ID mismatch for ${entry.image}: daemon records ${evidence.imageId} but release evidence requires config ${platformRecord.config}, platform manifest ${platformRecord.manifest} or manifest list ${expected}`
        )
      }
    }
    const repositoryDigests = entry.repositoryDigests ?? [entry.repositoryDigest]
    if (!Array.isArray(repositoryDigests) || repositoryDigests.length === 0) {
      throw new Error(`no repository digest evidence recorded for ${entry.image}`)
    }
    let found = false
    let mismatch = null
    for (const repositoryDigest of repositoryDigests) {
      if (
        typeof repositoryDigest !== 'string' ||
        !REPOSITORY_DIGEST_PATTERN.test(repositoryDigest)
      ) {
        throw new Error(
          `malformed repository digest evidence for ${entry.image}: ${repositoryDigest}`
        )
      }
      const digest = digestPart(repositoryDigest)
      const repository = repositoryDigest.slice(0, repositoryDigest.lastIndexOf('@'))
      const evidenceName = repository.slice(repository.lastIndexOf('/') + 1)
      const expectedDigests = platformRecord ? [expected, platformRecord.manifest] : [expected]
      if (expectedDigests.includes(digest)) found = true
      else if (evidenceName === name) mismatch = repositoryDigest
    }
    if (mismatch) {
      throw new Error(
        `pulled digest mismatch for ${entry.image}: docker records ${mismatch} but release evidence requires ${expected}; refusing to roll out ${entry.image}`
      )
    }
    if (!found) {
      throw new Error(
        `pulled digest missing for ${entry.image}: release evidence requires ${expected}; refusing to roll out the release train`
      )
    }
    verified.push(
      platformRecord
        ? {
            image: entry.image,
            digest: expected,
            platform: runningPlatform,
            platformManifest: platformRecord.manifest,
            platformConfig: platformRecord.config,
          }
        : { image: entry.image, digest: expected }
    )
  }
  return verified
}
