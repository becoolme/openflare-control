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
import { lookup as dnsLookup } from 'node:dns/promises'
import { OfControlError, validContainerImageDigestRef } from 'openflare-control'
import type { McpDnsLookup } from './mcp/oauth.js'
import {
  createPinnedLookup,
  globallyRoutableIp,
  privateNetworkOrPublicIp,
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
  addressGuard: AddressGuard
): Promise<HttpResult> {
  return new Promise((done, fail) => {
    if (url.protocol !== 'https:') {
      fail(new Error('registry must be https'))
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
          if (total > 64 * 1024) res.destroy(new Error('response too large'))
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

export function createImageDigestResolver(
  opts: {
    resolve?: McpDnsLookup
    timeoutMs?: number
    /** Exact registry hosts allowed to resolve to a private address for
     * manifest resolution only (first-party build registry, §7.4). */
    allowedPrivateRegistryHosts?: readonly string[]
  } = {}
): ResolveImageDigest {
  const resolve = opts.resolve ?? (dnsLookup as unknown as McpDnsLookup)
  const timeoutMs = opts.timeoutMs ?? 10_000
  const allowedPrivateRegistryHosts = opts.allowedPrivateRegistryHosts ?? []
  const guardFor = (url: URL): AddressGuard =>
    registryAddressGuard(url.host, allowedPrivateRegistryHosts)
  return async (image, resolveOpts) => {
    const credential = resolveOpts?.credential
    if (credential) assertCredentialScope(image, credential)
    if (validContainerImageDigestRef(image)) return image
    const parsed = parseImageReference(image)
    const basic = credential
      ? 'Basic ' +
        Buffer.from(`${credential.username}:${credential.password}`, 'utf8').toString('base64')
      : undefined
    const failure = (why: string) =>
      new OfControlError(
        422,
        `Could not resolve image '${image}' to a digest (${why}); pass an @sha256: digest`,
        'OF_IMAGE_UNRESOLVED'
      )
    const manifestUrl = new URL(
      `https://${parsed.registry}/v2/${parsed.repository}/manifests/${parsed.reference}`
    )
    const headers: Record<string, string> = { accept: MANIFEST_ACCEPT }
    try {
      let res = await pinnedHttps(
        manifestUrl,
        'HEAD',
        headers,
        resolve,
        timeoutMs,
        guardFor(manifestUrl)
      )
      if (res.status === 401) {
        const header = String(res.headers['www-authenticate'] ?? '')
        const challenge = parseBearerChallenge(header || undefined)
        if (!challenge && basic && /^basic(\s|$)/i.test(header)) {
          res = await pinnedHttps(
            manifestUrl,
            'HEAD',
            { ...headers, authorization: basic },
            resolve,
            timeoutMs,
            guardFor(manifestUrl)
          )
          if (res.status === 401 || res.status === 403)
            throw failure('registry rejected the credential')
        } else if (!challenge) throw failure('registry requires credentials')
      }
      if (res.status === 401) {
        const challenge = parseBearerChallenge(
          String(res.headers['www-authenticate'] ?? '') || undefined
        )
        if (!challenge) throw failure('registry requires credentials')
        const tokenUrl = new URL(challenge.realm!)
        if (challenge.service) tokenUrl.searchParams.set('service', challenge.service)
        tokenUrl.searchParams.set(
          'scope',
          challenge.scope ?? `repository:${parsed.repository}:pull`
        )
        const tokenRes = await pinnedHttps(
          tokenUrl,
          'GET',
          basic ? { authorization: basic } : {},
          resolve,
          timeoutMs,
          guardFor(tokenUrl)
        )
        if (basic && (tokenRes.status === 401 || tokenRes.status === 403))
          throw failure('registry rejected the credential')
        if (tokenRes.status !== 200) throw failure('registry token request failed')
        const token = JSON.parse(tokenRes.body) as { token?: string; access_token?: string }
        const bearer = token.token ?? token.access_token
        if (!bearer) throw failure('registry token missing')
        res = await pinnedHttps(
          manifestUrl,
          'HEAD',
          { ...headers, authorization: `Bearer ${bearer}` },
          resolve,
          timeoutMs,
          guardFor(manifestUrl)
        )
      }
      if (res.status === 401 || res.status === 403)
        throw failure(basic ? 'registry rejected the credential' : 'registry requires credentials')
      if (res.status === 404) throw failure('not found')
      if (res.status !== 200) throw failure(`registry status ${res.status}`)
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
