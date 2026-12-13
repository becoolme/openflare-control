/**
 * Strict OCI image reference grammar, shared by the plane's registry client
 * and the signed `compute.desired` standalone-container validator.
 *
 * One parser is the point: a tenant image that the plane accepts at intake,
 * stores in a deployment spec and publishes to a cell must be spelled the same
 * way the registry client and the cell runner parse it. A looser check in one
 * place is a bypass in every place after it (a digest-pinned reference used to
 * skip the plane's registry parse because only its `@sha256:` suffix was
 * inspected).
 *
 * The grammar is the distributed reference form:
 *
 *   <registry-host[:port]/><repository>[:<tag>][@sha256:<64 lowercase hex>]
 *
 * `registry` is normalized to the registry that actually serves the image
 * (Docker Hub aliases become `registry-1.docker.io`) and `repository` carries
 * the `library/` prefix for Docker Hub official images. A tag in front of a
 * digest (`name:tag@sha256:...`) is a valid OCI reference: only the digest
 * identifies the image, so the tag stays out of `registry`/`repository`.
 *
 * Address policy is deliberately not part of this module. Whether a registry
 * may be reached from the cell is an operator decision (a first-party build
 * registry may sit on a private address), so the plane applies it at the
 * resolution boundary where the allowlist lives.
 */
import { OfControlError } from './errors.js'

/** Byte cap on a stored image reference (the previous wire bound). */
export const OF_MAX_IMAGE_REFERENCE_BYTES = 512

/** The registry API host for Docker Hub images, after alias normalization. */
export const OF_DOCKER_HUB_REGISTRY = 'registry-1.docker.io'

const DIGEST_REFERENCE_RE = /^sha256:[0-9a-f]{64}$/
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/
const REPOSITORY_RE =
  /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/
const REGISTRY_RE = /^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/

export interface ParsedImageReference {
  /** Registry host[:port] as it appears in the reference (Docker Hub's
   * aliases use the registry API host). */
  registry: string
  /** Lowercase repository path (`library/` added for Docker Hub). */
  repository: string
  /** Tag, or the digest for a digest-pinned reference. */
  reference: string
}

function invalidReference(image: string): OfControlError {
  return new OfControlError(422, `Invalid image reference '${image}'`, 'OF_IMAGE_INVALID')
}

/** True for a `sha256:<64 lowercase hex>` digest. */
export function validImageDigest(value: unknown): value is string {
  return typeof value === 'string' && DIGEST_REFERENCE_RE.test(value)
}

/** Normalize a registry host the way the cell runner does: Docker Hub's
 * aliases collapse to `docker.io`, everything else is lowercased. Returns
 * null for anything that is not `host[:port]` with DNS-label grammar. */
export function normalizeRegistryHost(input: string): string | null {
  const host = input.trim().toLowerCase()
  if (host.length > 253 || !REGISTRY_RE.test(host)) return null
  const colon = host.lastIndexOf(':')
  const hostname = colon >= 0 ? host.slice(0, colon) : host
  if (colon >= 0) {
    const port = Number(host.slice(colon + 1))
    if (port < 1 || port > 65_535) return null
  }
  if (!hostname.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)))
    return null
  if (['docker.io', 'index.docker.io', 'registry-1.docker.io'].includes(host)) return 'docker.io'
  return host
}

/**
 * Parse one image reference strictly. Throws `OF_IMAGE_INVALID` when the
 * reference does not match the grammar; never guesses or repairs it.
 */
export function parseImageReference(image: string): ParsedImageReference {
  if (
    !image ||
    Buffer.byteLength(image, 'utf8') > OF_MAX_IMAGE_REFERENCE_BYTES ||
    /[\s"\\]/.test(image) ||
    image.includes('://')
  )
    throw invalidReference(image)
  let rest = image
  let reference = 'latest'
  const at = rest.indexOf('@')
  const digestPinned = at >= 0
  if (digestPinned) {
    reference = rest.slice(at + 1)
    rest = rest.slice(0, at)
    if (!DIGEST_REFERENCE_RE.test(reference)) throw invalidReference(image)
  }
  const slash = rest.lastIndexOf('/')
  const colon = rest.lastIndexOf(':')
  if (colon > slash) {
    const tag = rest.slice(colon + 1)
    rest = rest.slice(0, colon)
    // `name:tag@digest` is valid; only the digest identifies that image.
    if (digestPinned) {
      if (!TAG_RE.test(tag)) throw invalidReference(image)
    } else {
      reference = tag
    }
  }
  const parts = rest.split('/')
  let registry = OF_DOCKER_HUB_REGISTRY
  if (parts.length > 1 && /[.:]|^localhost$/.test(parts[0]!)) {
    registry = parts.shift()!
    if (registry === 'docker.io' || registry === 'index.docker.io')
      registry = OF_DOCKER_HUB_REGISTRY
  }
  if (registry === OF_DOCKER_HUB_REGISTRY && parts.length === 1) parts.unshift('library')
  const repository = parts.join('/')
  if (!REPOSITORY_RE.test(repository)) throw invalidReference(image)
  if (!digestPinned && !TAG_RE.test(reference)) throw invalidReference(image)
  if (!REGISTRY_RE.test(registry) || !normalizeRegistryHost(registry)) throw invalidReference(image)
  return { registry, repository, reference }
}

/**
 * The signed desired-state bound on a standalone container image: a strict
 * digest-pinned reference (`<name>@sha256:<64 hex>`). Registry address policy
 * is applied by the plane's resolver, which knows the operator's allowlist.
 */
export function validContainerImageDigestRef(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false
  if (Buffer.byteLength(value, 'utf8') > OF_MAX_IMAGE_REFERENCE_BYTES) return false
  try {
    return validImageDigest(parseImageReference(value).reference)
  } catch {
    return false
  }
}
