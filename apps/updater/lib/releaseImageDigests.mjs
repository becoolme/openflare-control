// Release-published digest evidence admission. The release workflow records
// image digests from buildx metadata at build/push time; this module downloads
// that exact record and compares the local post-pull daemon evidence against
// it. There is deliberately no fallback to mutable-tag re-resolution.

const RELEASE_OWNER = 'becoolme'
const RELEASE_REPO = 'openflare-control'
const RELEASE_FETCH_TIMEOUT_MS = 15_000
const RELEASE_RECORD_MAX_BYTES = 64 * 1024

// The release train as this updater version knows it. The parser deliberately
// does not require exactly this set: the updater must remain able to update
// onto a newer release whose train grows or retires a member. Admission is
// target-driven instead — every first-party image in the target pull/evidence
// set must be present and match. The release workflow and same-tag installer
// still enforce the exact twelve-image train for their own release.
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

export function releaseImageDigestsUrl(
  tag,
  template = process.env.OPENFLARE_RELEASE_IMAGE_DIGESTS_URL_TEMPLATE
) {
  if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.(0|[1-9]\d*))?$/.test(tag)) {
    throw new Error(`release image digest evidence cannot be resolved for non-release tag: ${tag}`)
  }
  const effective =
    template ??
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

export async function fetchReleaseImageDigests(tag, { fetchImpl = fetch, template } = {}) {
  const url = releaseImageDigestsUrl(tag, template)
  let response
  try {
    response = await fetchImpl(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(RELEASE_FETCH_TIMEOUT_MS),
    })
  } catch (error) {
    throw new Error(
      `unable to download release image digest evidence for ${tag}: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  if (!response?.ok) {
    throw new Error(
      `unable to download release image digest evidence for ${tag}: HTTP ${response?.status ?? 'no response'}`
    )
  }
  const text = await response.text()
  return {
    url,
    entries: parseReleaseImageDigestRecord(text),
    text,
  }
}

/** Validate the image supply-chain shape of the checked-out target compose
 *  model. First-party images remain exact release-tag references whose content
 *  is verified after pull; every third-party service image must already be an
 *  immutable digest reference because the updater deliberately does not pull or
 *  version unrelated mutable infrastructure dependencies. */
export function validateComposeImageSupplyChain(composeModel, target) {
  const services = composeModel?.services ?? {}
  const problems = []
  for (const [service, definition] of Object.entries(services)) {
    const image = definition?.image
    if (typeof image !== 'string' || !image) continue
    const name = imageReferenceBasename(image)
    if (name.startsWith('openflare-')) {
      if (image.includes('@sha256:') || !image.endsWith(`:${target}`)) {
        problems.push(`${service}: ${image} is not the exact release-tag reference for ${target}`)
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
 *  to the release digest under any repository alias proves content identity;
 *  a conflicting digest under the same image basename is ambiguity and fails
 *  closed instead of being hidden by tag reuse or a local mirror. */
export function verifyReleaseImageDigestEntries({ entries, releaseEntries }) {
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
      if (digest === expected) found = true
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
    verified.push({ image: entry.image, digest: expected })
  }
  return verified
}
