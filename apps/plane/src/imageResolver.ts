/**
 * Tag → digest resolution for standalone container images.
 *
 * The cell only accepts digest-pinned images, so the plane resolves a tag at
 * deploy time with an anonymous OCI distribution `HEAD /v2/<repo>/manifests/
 * <tag>` (following the standard Bearer token challenge). Every outbound
 * connection — the registry and its token realm — goes over HTTPS through the
 * SSRF-pinned DNS lookup shared with the MCP CIMD fetcher, so a user-supplied
 * registry name can never reach loopback, RFC 1918, link-local or metadata
 * addresses, including via DNS rebinding.
 */
import { request as httpsRequest } from 'node:https'
import { lookup as dnsLookup } from 'node:dns/promises'
import { VrtControlError, validContainerImageDigestRef } from 'openflare-control'
import { createCimdPinnedLookup, type McpDnsLookup } from './mcp/oauth.js'

export type ResolveImageDigest = (
  image: string,
  opts?: { credentialRef?: string }
) => Promise<string>

interface ParsedImage {
  registry: string
  repository: string
  reference: string
}

const DOCKER_HUB = 'registry-1.docker.io'

export function parseImageReference(image: string): ParsedImage {
  const bad = () =>
    new VrtControlError(422, `Invalid image reference '${image}'`, 'VRT_IMAGE_INVALID')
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
  method: 'GET' | 'HEAD',
  headers: Record<string, string>,
  resolve: McpDnsLookup,
  timeoutMs: number
): Promise<HttpResult> {
  return new Promise((done, fail) => {
    if (url.protocol !== 'https:') {
      fail(new Error('registry must be https'))
      return
    }
    const req = httpsRequest(
      url,
      { method, agent: false, lookup: createCimdPinnedLookup(resolve), headers },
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
  opts: { resolve?: McpDnsLookup; timeoutMs?: number } = {}
): ResolveImageDigest {
  const resolve = opts.resolve ?? (dnsLookup as unknown as McpDnsLookup)
  const timeoutMs = opts.timeoutMs ?? 10_000
  return async (image) => {
    if (validContainerImageDigestRef(image)) return image
    const parsed = parseImageReference(image)
    const failure = (why: string) =>
      new VrtControlError(
        422,
        `Could not resolve image '${image}' to a digest (${why}); pass an @sha256: digest`,
        'VRT_IMAGE_UNRESOLVED'
      )
    const manifestUrl = new URL(
      `https://${parsed.registry}/v2/${parsed.repository}/manifests/${parsed.reference}`
    )
    const headers: Record<string, string> = { accept: MANIFEST_ACCEPT }
    try {
      let res = await pinnedHttps(manifestUrl, 'HEAD', headers, resolve, timeoutMs)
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
        const tokenRes = await pinnedHttps(tokenUrl, 'GET', {}, resolve, timeoutMs)
        if (tokenRes.status !== 200) throw failure('registry token request failed')
        const token = JSON.parse(tokenRes.body) as { token?: string; access_token?: string }
        const bearer = token.token ?? token.access_token
        if (!bearer) throw failure('registry token missing')
        res = await pinnedHttps(
          manifestUrl,
          'HEAD',
          { ...headers, authorization: `Bearer ${bearer}` },
          resolve,
          timeoutMs
        )
      }
      if (res.status === 404) throw failure('not found')
      if (res.status !== 200) throw failure(`registry status ${res.status}`)
      const digest = String(res.headers['docker-content-digest'] ?? '')
      if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw failure('registry returned no digest')
      return digestRef(image, digest)
    } catch (error) {
      if (error instanceof VrtControlError) throw error
      throw failure(error instanceof Error ? error.message : 'network error')
    }
  }
}
