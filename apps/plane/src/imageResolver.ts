/**
 * Tag → digest resolution for standalone container images.
 *
 * The cell only accepts digest-pinned images, so the plane resolves a tag at
 * deploy time with an OCI distribution `HEAD /v2/<repo>/manifests/<tag>`
 * (following the standard Bearer token challenge). The lookup is anonymous
 * unless the container names a team registry credential, in which case its
 * username/password authenticate the token request (or the manifest request
 * for a Basic challenge) — only after the image is checked to sit inside the
 * credential's registry and repository-prefix scope, the same check the cell
 * runner applies before pulling. Every outbound
 * connection — the registry and its token realm — goes over HTTPS through the
 * SSRF-pinned DNS lookup shared with the MCP CIMD fetcher, so a user-supplied
 * registry name can never reach loopback, RFC 1918, link-local or metadata
 * addresses, including via DNS rebinding.
 */
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { lookup as dnsLookup } from 'node:dns/promises'
import { OfControlError, validContainerImageDigestRef } from 'openflare-control'
import type { McpDnsLookup } from './mcp/oauth.js'
import { isIP } from 'node:net'
import {
  createPinnedLookup,
  globallyRoutableIp,
  privateNetworkOrPublicIp,
  unbracketIpLiteral,
  type AddressGuard,
} from './outboundUrl.js'

/** A decrypted team registry credential (plane_registry_credentials). */
export interface RegistryCredential {
  /** Normalized registry host[:port]; Docker Hub is `docker.io`. */
  registry: string
  username: string
  password: string
  /** Repository scope, always ending in `/`. */
  repositoryPrefix: string
}

export type ResolveImageDigest = (
  image: string,
  opts?: { credentialRef?: string; credential?: RegistryCredential }
) => Promise<string>

interface ParsedImage {
  registry: string
  repository: string
  reference: string
}

const DOCKER_HUB = 'registry-1.docker.io'

export function parseImageReference(image: string): ParsedImage {
  const bad = () =>
    new OfControlError(422, `Invalid image reference '${image}'`, 'OF_IMAGE_INVALID')
  if (!image || image.length > 512 || /[\s"\\]/.test(image) || image.includes('://')) throw bad()
  let rest = image
  let reference = 'latest'
  const at = rest.indexOf('@')
  if (at >= 0) {
    reference = rest.slice(at + 1)
    rest = rest.slice(0, at)
    // `name:tag@digest`: the digest is the reference; the tag is informational
    // but must still be well formed.
    const colon = rest.lastIndexOf(':')
    if (colon > rest.lastIndexOf('/')) {
      if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(rest.slice(colon + 1))) throw bad()
      rest = rest.slice(0, colon)
    }
  } else {
    const slash = rest.lastIndexOf('/')
    const colon = rest.lastIndexOf(':')
    if (colon > slash) {
      reference = rest.slice(colon + 1)
      rest = rest.slice(0, colon)
    }
  }
  const parts = rest.split('/')
  let registry = DOCKER_HUB
  if (parts.length > 1 && /[.:]|^localhost$/.test(parts[0]!)) {
    registry = parts.shift()!
    if (registry === 'docker.io' || registry === 'index.docker.io') registry = DOCKER_HUB
  }
  if (registry === DOCKER_HUB && parts.length === 1) parts.unshift('library')
  const repository = parts.join('/')
  if (
    !/^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/.test(
      repository
    )
  )
    throw bad()
  if (!/^(?:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}|sha256:[0-9a-f]{64})$/.test(reference)) throw bad()
  if (!/^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/.test(registry)) throw bad()
  return { registry, repository, reference }
}

/** Normalize a registry host the way the cell runner does: Docker Hub's
 * aliases collapse to `docker.io`, everything else is lowercased. Returns
 * null for anything that is not `host[:port]`. */
export function normalizeRegistryHost(input: string): string | null {
  const host = input.trim().toLowerCase()
  if (host.length > 253 || !/^[a-z0-9.-]+(?::[0-9]{1,5})?$/.test(host)) return null
  if (!/[a-z0-9]/.test(host) || host.startsWith('.') || host.startsWith('-')) return null
  if (['docker.io', 'index.docker.io', 'registry-1.docker.io'].includes(host)) return 'docker.io'
  return host
}

/**
 * Address guard for one manifest-resolution request (image build pipeline
 * §7.4). The default is the same globally-routable-only rule every outbound
 * image lookup uses. Only an exact, normalized match against the configured
 * first-party registry host widens it to private-network addresses; every
 * other host — including an arbitrary private host named by a user image —
 * keeps the strict guard.
 */
export function registryAddressGuard(
  registryHost: string,
  allowedPrivateRegistryHosts: readonly string[] = []
): AddressGuard {
  const host = normalizeRegistryHost(registryHost)
  if (!host) return globallyRoutableIp
  for (const allowed of allowedPrivateRegistryHosts) {
    if (normalizeRegistryHost(allowed) === host) return privateNetworkOrPublicIp
  }
  return globallyRoutableIp
}

/** `{registry, repository}` as the runner's `normalized_image_identity` sees
 * it (Docker Hub = `docker.io`, `library/` for official images). */
export function imageIdentity(image: string): { registry: string; repository: string } {
  const parsed = parseImageReference(image)
  return {
    registry:
      parsed.registry === DOCKER_HUB ? 'docker.io' : (normalizeRegistryHost(parsed.registry) ?? ''),
    repository: parsed.repository,
  }
}

/** Fail closed when an image is outside a credential's scope; the runner
 * would refuse the pull anyway, so refuse the deploy up front. */
export function assertCredentialScope(image: string, credential: RegistryCredential): void {
  const identity = imageIdentity(image)
  if (
    identity.registry !== credential.registry ||
    !identity.repository.startsWith(credential.repositoryPrefix)
  )
    throw new OfControlError(
      422,
      `Image '${image}' is outside the registry credential's scope (${credential.registry}/${credential.repositoryPrefix})`,
      'OF_REGISTRY_CREDENTIAL_SCOPE'
    )
}

/** Canonical digest ref as stored/published: `<name>@sha256:<hex>` where
 * `<name>` is the user's spelling without tag. */
function digestRef(image: string, digest: string): string {
  const at = image.indexOf('@')
  let name = at >= 0 ? image.slice(0, at) : image
  const slash = name.lastIndexOf('/')
  const colon = name.lastIndexOf(':')
  if (colon > slash) name = name.slice(0, colon)
  return `${name}@${digest}`
}

interface HttpResult {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}

function pinnedHttps(
  url: URL,
  method: 'GET' | 'HEAD' | 'DELETE',
  headers: Record<string, string>,
  resolve: McpDnsLookup,
  timeoutMs: number,
  addressGuard: AddressGuard,
  maxBytes = 64 * 1024
): Promise<HttpResult> {
  return new Promise((done, fail) => {
    if (url.protocol !== 'https:') {
      fail(new Error('registry must be https'))
      return
    }
    // Node skips the custom lookup for IP literals, so the pinned guard never
    // runs for them — vet the literal against the same per-target guard here.
    // Covers the registry host in the image reference and the token realm a
    // malicious registry names in its bearer challenge alike.
    const literal = unbracketIpLiteral(url.hostname)
    if (isIP(literal) && !addressGuard(literal)) {
      fail(new Error('registry address is not permitted'))
      return
    }
    const req = httpsRequest(
      url,
      {
        method,
        agent: false,
        lookup: createPinnedLookup(resolve, 'registry', addressGuard),
        headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (chunk: Buffer) => {
          total += chunk.byteLength
          if (total > maxBytes) res.destroy(new Error('response too large'))
          else chunks.push(chunk)
        })
        res.on('end', () =>
          done({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        )
        res.on('error', fail)
      }
    )
    req.setTimeout(timeoutMs, () => req.destroy(new Error('registry request timed out')))
    req.on('error', fail)
    req.end()
  })
}

function parseBearerChallenge(header: string | undefined): Record<string, string> | null {
  if (!header || !/^bearer\s/i.test(header)) return null
  const out: Record<string, string> = {}
  for (const m of header.slice(7).matchAll(/([a-zA-Z]+)="([^"]*)"/g))
    out[m[1]!.toLowerCase()] = m[2]!
  return out.realm ? out : null
}

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ')

/** Largest manifest body a fetch buffers; mirrors the registry shim's cap. */
export const IMAGE_MANIFEST_MAX_BYTES = 16 * 1024 * 1024

type ManifestMethod = 'GET' | 'HEAD' | 'DELETE'

export interface ResolvedImageManifest {
  digestRef: string
  digest: string
  body: string
}

/** Fetch one manifest body (`GET`, never short-circuited by a digest ref). */
export type ResolveImageManifest = (
  image: string,
  opts?: { credentialRef?: string; credential?: RegistryCredential }
) => Promise<ResolvedImageManifest>

/** Delete one manifest by the reference the caller passes (a digest ref). */
export type DeleteImageManifest = (
  image: string,
  opts?: { credentialRef?: string; credential?: RegistryCredential }
) => Promise<void>

/** Token scope for one manifest request: reads pull, deletes delete. */
export function imageManifestTokenScope(repository: string, method: ManifestMethod): string {
  return `repository:${repository}:${method === 'DELETE' ? 'delete' : 'pull'}`
}

interface ManifestResolverOptions {
  resolve?: McpDnsLookup
  timeoutMs?: number
  /** Exact registry hosts allowed to resolve to a private address for
   * manifest resolution only (first-party build registry, §7.4). */
  allowedPrivateRegistryHosts?: readonly string[]
}

/**
 * One authenticated manifest request shared by digest resolution, manifest
 * fetch and manifest deletion: pinned DNS, the Basic fallback and the Bearer
 * token challenge run identically for every method, and the fallback token
 * scope follows the action the method needs. Failures throw plain Errors
 * with a short reason; each public wrapper shapes its own typed error.
 */
async function requestImageManifest(
  image: string,
  credential: RegistryCredential | undefined,
  method: ManifestMethod,
  opts: Required<Pick<ManifestResolverOptions, 'resolve' | 'timeoutMs'>> & {
    allowedPrivateRegistryHosts: readonly string[]
    maxBytes: number
  }
): Promise<HttpResult> {
  const parsed = parseImageReference(image)
  const basic = credential
    ? 'Basic ' +
      Buffer.from(`${credential.username}:${credential.password}`, 'utf8').toString('base64')
    : undefined
  const manifestUrl = new URL(
    `https://${parsed.registry}/v2/${parsed.repository}/manifests/${parsed.reference}`
  )
  const headers: Record<string, string> = { accept: MANIFEST_ACCEPT }
  const guardFor = (url: URL): AddressGuard =>
    registryAddressGuard(url.host, opts.allowedPrivateRegistryHosts)
  const call = (
    target: URL,
    callMethod: 'GET' | 'HEAD' | 'DELETE',
    callHeaders: Record<string, string>,
    maxBytes = 64 * 1024
  ) =>
    pinnedHttps(
      target,
      callMethod,
      callHeaders,
      opts.resolve,
      opts.timeoutMs,
      guardFor(target),
      maxBytes
    )
  let res = await call(manifestUrl, method, headers, opts.maxBytes)
  if (res.status === 401) {
    const header = String(res.headers['www-authenticate'] ?? '')
    const challenge = parseBearerChallenge(header || undefined)
    if (!challenge && basic && /^basic(\s|$)/i.test(header)) {
      res = await call(manifestUrl, method, { ...headers, authorization: basic }, opts.maxBytes)
      if (res.status === 401 || res.status === 403)
        throw new Error('registry rejected the credential')
    } else if (!challenge) throw new Error('registry requires credentials')
  }
  if (res.status === 401) {
    const challenge = parseBearerChallenge(
      String(res.headers['www-authenticate'] ?? '') || undefined
    )
    if (!challenge) throw new Error('registry requires credentials')
    const tokenUrl = new URL(challenge.realm!)
    if (challenge.service) tokenUrl.searchParams.set('service', challenge.service)
    tokenUrl.searchParams.set(
      'scope',
      challenge.scope ?? imageManifestTokenScope(parsed.repository, method)
    )
    const tokenRes = await call(tokenUrl, 'GET', basic ? { authorization: basic } : {})
    if (basic && (tokenRes.status === 401 || tokenRes.status === 403))
      throw new Error('registry rejected the credential')
    if (tokenRes.status !== 200) throw new Error('registry token request failed')
    const token = JSON.parse(tokenRes.body) as { token?: string; access_token?: string }
    const bearer = token.token ?? token.access_token
    if (!bearer) throw new Error('registry token missing')
    res = await call(
      manifestUrl,
      method,
      { ...headers, authorization: `Bearer ${bearer}` },
      opts.maxBytes
    )
  }
  return res
}

function manifestResolverOptions(opts: ManifestResolverOptions) {
  return {
    resolve: opts.resolve ?? (dnsLookup as unknown as McpDnsLookup),
    timeoutMs: opts.timeoutMs ?? 10_000,
    allowedPrivateRegistryHosts: opts.allowedPrivateRegistryHosts ?? [],
  }
}

function manifestStatusFailure(status: number, credential: RegistryCredential | undefined): string {
  if (status === 401 || status === 403)
    return credential ? 'registry rejected the credential' : 'registry requires credentials'
  if (status === 404) return 'not found'
  return `registry status ${status}`
}

export function createImageDigestResolver(opts: ManifestResolverOptions = {}): ResolveImageDigest {
  const resolved = manifestResolverOptions(opts)
  return async (image, resolveOpts) => {
    const credential = resolveOpts?.credential
    if (credential) assertCredentialScope(image, credential)
    if (validContainerImageDigestRef(image)) {
      // A digest ref needs no resolution fetch, but the registry it names is
      // still a pull destination the cell will dial — so it must pass the
      // same parse and address classification a resolved tag would (#982).
      // IP literals classify directly; names resolve once and every answer
      // must pass the guard. This is a deploy-time screen, not a pin of the
      // cell's own resolution: its job is to stop loopback, link-local,
      // metadata and arbitrary private literals or internal names from ever
      // entering the signed snapshot.
      const parsed = parseImageReference(image)
      const guard = registryAddressGuard(parsed.registry, resolved.allowedPrivateRegistryHosts)
      const host = parsed.registry.replace(/:\d+$/, '')
      const literal = unbracketIpLiteral(host)
      if (isIP(literal)) {
        if (!guard(literal)) {
          throw new OfControlError(
            422,
            `Could not resolve image '${image}' to a digest (registry address is not routable); pass an @sha256: digest`,
            'OF_IMAGE_UNRESOLVED'
          )
        }
      } else {
        // Names classify through resolution: localhost resolves to loopback,
        // .internal names to private answers, and every answer must pass the
        // same guard a manifest fetch would pin at connect time.
        try {
          const answers = await resolved.resolve(literal, { all: true, verbatim: true })
          const list = Array.isArray(answers) ? answers : []
          if (
            list.length === 0 ||
            !list.every((entry) => guard((entry as { address: string }).address))
          ) {
            throw new OfControlError(
              422,
              `Could not resolve image '${image}' to a digest (registry resolves outside the egress policy); pass an @sha256: digest`,
              'OF_IMAGE_UNRESOLVED'
            )
          }
        } catch (error) {
          if (error instanceof OfControlError) throw error
          throw new OfControlError(
            422,
            `Could not resolve image '${image}' to a digest (registry DNS resolution failed); pass an @sha256: digest`,
            'OF_IMAGE_UNRESOLVED'
          )
        }
      }
      return image
    }
    const failure = (why: string) =>
      new OfControlError(
        422,
        `Could not resolve image '${image}' to a digest (${why}); pass an @sha256: digest`,
        'OF_IMAGE_UNRESOLVED'
      )
    try {
      const res = await requestImageManifest(image, credential, 'HEAD', {
        ...resolved,
        maxBytes: 64 * 1024,
      })
      if (res.status !== 200) throw failure(manifestStatusFailure(res.status, credential))
      const digest = String(res.headers['docker-content-digest'] ?? '')
      if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw failure('registry returned no digest')
      return digestRef(image, digest)
    } catch (error) {
      if (error instanceof OfControlError) throw error
      throw failure(error instanceof Error ? error.message : 'network error')
    }
  }
}

/**
 * Fetch a manifest body with the same SSRF-pinned, credential-scoped lookup
 * as digest resolution. Build completion uses it to read the declared blob
 * sizes the image storage quota charges (§13.3).
 */
export function createImageManifestResolver(
  opts: ManifestResolverOptions = {}
): ResolveImageManifest {
  const resolved = manifestResolverOptions(opts)
  return async (image, resolveOpts) => {
    const credential = resolveOpts?.credential
    if (credential) assertCredentialScope(image, credential)
    let res: HttpResult
    try {
      res = await requestImageManifest(image, credential, 'GET', {
        ...resolved,
        maxBytes: IMAGE_MANIFEST_MAX_BYTES,
      })
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'network error'
      throw new OfControlError(
        422,
        `Could not fetch manifest for image '${image}' (${detail})`,
        'OF_IMAGE_UNRESOLVED'
      )
    }
    if (res.status !== 200)
      throw new OfControlError(
        422,
        `Could not fetch manifest for image '${image}' (${manifestStatusFailure(res.status, credential)})`,
        'OF_IMAGE_UNRESOLVED'
      )
    const digest = String(res.headers['docker-content-digest'] ?? '')
    if (!/^sha256:[0-9a-f]{64}$/.test(digest))
      throw new OfControlError(
        422,
        `Could not fetch manifest for image '${image}' (registry returned no digest)`,
        'OF_IMAGE_UNRESOLVED'
      )
    return { digestRef: digestRef(image, digest), digest, body: res.body }
  }
}

/**
 * Delete a manifest by digest reference (the OCI delete form). A manifest
 * that is already gone counts as deleted. Used to remove a pushed image
 * whose completion the storage quota refuses, so its tag no longer resolves.
 */
export function createImageManifestDeleter(
  opts: ManifestResolverOptions = {}
): DeleteImageManifest {
  const resolved = manifestResolverOptions(opts)
  return async (image, resolveOpts) => {
    const credential = resolveOpts?.credential
    if (credential) assertCredentialScope(image, credential)
    const res = await requestImageManifest(image, credential, 'DELETE', {
      ...resolved,
      maxBytes: 64 * 1024,
    })
    if (res.status === 200 || res.status === 202 || res.status === 204 || res.status === 404) return
    throw new Error(
      `could not delete manifest for image '${image}' (${manifestStatusFailure(res.status, credential)})`
    )
  }
}

/**
 * Delete one manifest tag from the first-party build registry (image build
 * pipeline §12.2): `DELETE /v2/<repository>/manifests/<tag>` over the same
 * pinned HTTPS transport and address guard as manifest resolution, so only
 * the configured registry host may resolve to a private address. The
 * caller supplies a push-purpose credential, which the registry contract
 * scopes to tag deletion inside its own team's prefix. A Basic credential
 * that the registry answers with a Bearer challenge is exchanged at the
 * token endpoint for a `delete`-scoped token, mirroring the resolver
 * flow above. Resolves `'gone'` for a missing tag and throws a
 * credential-free error for every other failure so the GC can retry.
 */
export function createBuildRegistryTagDeleter(
  opts: {
    resolve?: McpDnsLookup
    timeoutMs?: number
    /** Exact registry hosts allowed to resolve to a private address. */
    allowedPrivateRegistryHosts?: readonly string[]
  } = {}
): (input: {
  registry: string
  repository: string
  tag: string
  username: string
  password: string
}) => Promise<'deleted' | 'gone'> {
  const resolve = opts.resolve ?? (dnsLookup as unknown as McpDnsLookup)
  const timeoutMs = opts.timeoutMs ?? 10_000
  const allowedPrivateRegistryHosts = opts.allowedPrivateRegistryHosts ?? []
  const guardFor = (url: URL): AddressGuard =>
    registryAddressGuard(url.host, allowedPrivateRegistryHosts)
  return async (input) => {
    const registry = normalizeRegistryHost(input.registry)
    if (!registry) throw new Error('build registry hostname is invalid')
    const failure = (why: string) => new Error(`Could not delete build registry tag (${why})`)
    const basic =
      'Basic ' + Buffer.from(`${input.username}:${input.password}`, 'utf8').toString('base64')
    let url: URL
    try {
      url = new URL(
        `https://${registry}/v2/${input.repository}/manifests/${encodeURIComponent(input.tag)}`
      )
    } catch {
      throw failure('invalid registry path')
    }
    try {
      let res = await pinnedHttps(
        url,
        'DELETE',
        { authorization: basic },
        resolve,
        timeoutMs,
        guardFor(url)
      )
      if (res.status === 401) {
        const header = String(res.headers['www-authenticate'] ?? '')
        const challenge = parseBearerChallenge(header || undefined)
        if (!challenge) throw failure('registry rejected the credential')
        const tokenUrl = new URL(challenge.realm!)
        if (challenge.service) tokenUrl.searchParams.set('service', challenge.service)
        tokenUrl.searchParams.set(
          'scope',
          challenge.scope ?? `repository:${input.repository}:delete`
        )
        const tokenRes = await pinnedHttps(
          tokenUrl,
          'GET',
          { authorization: basic },
          resolve,
          timeoutMs,
          guardFor(tokenUrl)
        )
        if (tokenRes.status === 401 || tokenRes.status === 403)
          throw failure('registry rejected the credential')
        if (tokenRes.status !== 200) throw failure('registry token request failed')
        const token = JSON.parse(tokenRes.body) as { token?: string; access_token?: string }
        const bearer = token.token ?? token.access_token
        if (!bearer) throw failure('registry token missing')
        res = await pinnedHttps(
          url,
          'DELETE',
          { authorization: `Bearer ${bearer}` },
          resolve,
          timeoutMs,
          guardFor(url)
        )
      }
      if (res.status === 200 || res.status === 202 || res.status === 204) return 'deleted'
      if (res.status === 404) return 'gone'
      if (res.status === 401 || res.status === 403)
        throw failure('registry rejected the credential')
      throw failure(`registry status ${res.status}`)
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Could not delete build registry tag'))
        throw error
      throw failure(error instanceof Error ? error.message : 'network error')
    }
  }
}
