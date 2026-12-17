import { readFileSync } from 'node:fs'
import * as nodeTls from 'node:tls'
import { RunnerError } from 'openflare-runner-core'
import { HttpResponseTooLargeError, readBoundedResponseBody } from './httpResponse.mjs'
import { SECRET_SCAN_ERROR_CODE } from './secretLeak.mjs'

/**
 * Minimal OCI Distribution client for the post-push secret-leak scan
 * (docs/build-cache.md §6.3). It only needs to read one manifest, its image
 * configuration blob and delete the candidate tag; it is not a general
 * registry client.
 *
 * Credentials come from the one-claim push credential. They are sent in an
 * Authorization header and never copied into an error message or log.
 */

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
].join(', ')

const INDEX_MEDIA_TYPES = new Set([
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
])
const DIGEST = /^sha256:[0-9a-f]{64}$/
const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024
/**
 * Client-side deadline for one registry request, headers and body together.
 * The scan runs inside the runner's only sequential build loop, so a
 * registry that accepts the connection and then stalls or trickles must not
 * hold that loop while plane heartbeats on another connection renew the
 * lease.
 */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const MAX_INDEX_DEPTH = 2
const ATTACHMENT_TYPE = 'vnd.docker.reference.type'
const ATTESTATION_TYPE = 'attestation-manifest'

/**
 * @typedef {{
 *   registry: string,
 *   repository: string,
 *   reference: string,
 *   username: string,
 *   password: string,
 *   signal?: AbortSignal,
 * }} RegistryImageRequest
 * @typedef {{
 *   registry: string,
 *   repository: string,
 *   tag: string,
 *   digest?: string | null,
 *   username: string,
 *   password: string,
 *   signal?: AbortSignal,
 * }} RegistryDeleteRequest
 * @typedef {{
 *   readImageConfiguration(input: RegistryImageRequest): Promise<{
 *     imageConfig: unknown,
 *     manifest: unknown,
 *     configDigest: string,
 *     manifestDigest: string | null,
 *   }>,
 *   deleteCandidateTag(input: RegistryDeleteRequest): Promise<'tag' | 'digest' | null>,
 * }} RegistryClientPort
 */

/**
 * @param {string} message
 * @returns {RunnerError}
 */
function scanError(message) {
  return new RunnerError(SECRET_SCAN_ERROR_CODE, message, { step: 'push' })
}

/**
 * Parse one `WWW-Authenticate: Bearer ...` challenge. Returns null for a
 * missing or non-Bearer header.
 *
 * @param {string | null} header
 * @returns {{ realm: string, service: string | null, scope: string | null } | null}
 */
export function parseBearerChallenge(header) {
  if (typeof header !== 'string' || !/^Bearer\s+/i.test(header)) return null
  /** @type {Record<string, string>} */
  const params = {}
  const pattern = /([A-Za-z][A-Za-z0-9_-]*)=(?:"([^"]*)"|([^,\s]+))/g
  let match
  while ((match = pattern.exec(header)) !== null) {
    params[match[1].toLowerCase()] = match[2] ?? match[3] ?? ''
  }
  if (!params.realm) return null
  return {
    realm: params.realm,
    service: params.service || null,
    scope: params.scope || null,
  }
}

/**
 * The build registry on loopback is the documented plain-HTTP development
 * profile; every other registry is reached over TLS.
 *
 * @param {string} registry
 * @returns {string}
 */
export function registryBaseUrl(registry) {
  const host = registry.toLowerCase()
  const loopback =
    host === 'localhost' ||
    host.startsWith('localhost:') ||
    host === '127.0.0.1' ||
    host.startsWith('127.0.0.1:') ||
    host === '[::1]' ||
    host.startsWith('[::1]:')
  return `${loopback ? 'http' : 'https'}://${registry}`
}

/**
 * A Bearer realm is trusted only on the exact registry origin the scan
 * already uses. HTTPS is mandatory everywhere except the documented loopback
 * plain-HTTP development profile. There is no implicit cross-origin token
 * service: the first-party build registry serves `/token` on the same origin.
 *
 * @param {URL} realm
 * @param {RegistryImageRequest | RegistryDeleteRequest} input
 * @returns {boolean}
 */
function trustedTokenRealm(realm, input) {
  const registry = new URL(registryBaseUrl(input.registry))
  if (realm.protocol === 'http:' && registry.protocol !== 'http:') return false
  if (realm.protocol !== 'http:' && realm.protocol !== 'https:') return false
  return realm.origin === registry.origin
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {Response} response */
async function discardBody(response) {
  try {
    await response.body?.cancel()
  } catch {
    // A consumed or errored body has nothing left to cancel.
  }
}

const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g

/**
 * Trust the operator's private registry CA in this process as well.
 * BUILD_RUNNER_REGISTRY_CA_FILE is pinned into the BuildKit daemon for the
 * push, but the post-push secret-leak scan reads the manifest from the
 * runner itself; without this the scan cannot verify the registry and every
 * build with a secret fails closed. The bundle is added to Node's default
 * trust (system roots and NODE_EXTRA_CA_CERTS stay), so it also applies to
 * the runner's other outbound TLS, the same scope NODE_EXTRA_CA_CERTS has.
 *
 * @param {string} caFile absolute path validated by loadConfig
 * @param {{
 *   readFile?: (path: string) => string,
 *   tls?: {
 *     getCACertificates?: ((kind: 'default') => string[]) | undefined,
 *     setDefaultCACertificates?: ((certificates: string[]) => void) | undefined,
 *   },
 * }} [deps]
 * @returns {number} the number of certificates added
 */
export function trustRegistryCa(caFile, deps = {}) {
  const readFile = deps.readFile ?? ((path) => readFileSync(path, 'utf8'))
  const tls = deps.tls ?? nodeTls
  const certificates = readFile(caFile).match(PEM_CERTIFICATE) ?? []
  if (certificates.length === 0) {
    throw new Error('BUILD_RUNNER_REGISTRY_CA_FILE contains no PEM certificate')
  }
  if (
    typeof tls.setDefaultCACertificates !== 'function' ||
    typeof tls.getCACertificates !== 'function'
  ) {
    throw new Error(
      'BUILD_RUNNER_REGISTRY_CA_FILE needs a Node.js runtime with tls.setDefaultCACertificates'
    )
  }
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), ...certificates])
  return certificates.length
}

export class RegistryClient {
  /**
   * @param {{
   *   fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>,
   *   timeoutMs?: number,
   * }} [options]
   */
  constructor(options = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error('registry request timeout must be a positive integer')
    }
  }

  /**
   * @param {RegistryImageRequest} input
   * @returns {Promise<{ imageConfig: unknown, manifest: unknown, configDigest: string, manifestDigest: string | null }>}
   */
  async readImageConfiguration(input) {
    const { manifest, manifestDigest } = await this.readManifest(input, input.reference)
    const configDigest = configDigestOf(manifest)
    const opened = await this.authorizedFetch(
      this.blobUrl(input, configDigest),
      { method: 'GET', headers: { accept: 'application/json' } },
      input,
      `repository:${input.repository}:pull`
    )
    /** @type {string} */
    let configText
    try {
      const { response } = opened
      if (response.status !== 200) {
        await discardBody(response)
        throw scanError(
          `the pushed image configuration could not be read (registry status ${response.status})`
        )
      }
      configText = await this.readBounded(
        response,
        'the pushed image configuration',
        opened.timedOut
      )
    } finally {
      opened.release()
    }
    /** @type {unknown} */
    let imageConfig
    try {
      imageConfig = JSON.parse(configText)
    } catch {
      throw scanError('the pushed image configuration is not valid JSON')
    }
    if (!isRecord(imageConfig)) {
      throw scanError('the pushed image configuration has an invalid shape')
    }
    return { imageConfig, manifest, configDigest, manifestDigest }
  }

  /**
   * Delete the candidate tag. Distribution registries accept a tag on some
   * versions and only a digest on others; try the tag first, then the pushed
   * digest. A failure is returned, never thrown, so it cannot hide the leak.
   *
   * @param {RegistryDeleteRequest} input
   * @returns {Promise<'tag' | 'digest' | null>}
   */
  async deleteCandidateTag(input) {
    const scope = `repository:${input.repository}:pull,push,delete`
    const tag = await this.authorizedFetch(
      this.manifestUrl(input, input.tag),
      { method: 'DELETE', headers: { accept: MANIFEST_ACCEPT } },
      input,
      scope
    )
    try {
      await discardBody(tag.response)
      if (tag.response.status >= 200 && tag.response.status < 300) return 'tag'
    } finally {
      tag.release()
    }
    if (typeof input.digest === 'string' && DIGEST.test(input.digest)) {
      const digest = await this.authorizedFetch(
        this.manifestUrl(input, input.digest),
        { method: 'DELETE', headers: { accept: MANIFEST_ACCEPT } },
        input,
        scope
      )
      try {
        await discardBody(digest.response)
        if (digest.response.status >= 200 && digest.response.status < 300) return 'digest'
      } finally {
        digest.release()
      }
    }
    return null
  }

  /**
   * @param {RegistryImageRequest} input
   * @param {string} reference
   * @param {number} [depth]
   * @returns {Promise<{ manifest: Record<string, unknown>, manifestDigest: string | null }>}
   */
  async readManifest(input, reference, depth = 0) {
    const opened = await this.authorizedFetch(
      this.manifestUrl(input, reference),
      { method: 'GET', headers: { accept: MANIFEST_ACCEPT } },
      input,
      `repository:${input.repository}:pull`
    )
    /** @type {string} */
    let text
    /** @type {string | null} */
    let digestHeader
    try {
      const { response } = opened
      if (response.status !== 200) {
        await discardBody(response)
        throw scanError(
          `the pushed image manifest could not be read (registry status ${response.status})`
        )
      }
      digestHeader = response.headers.get('docker-content-digest')
      text = await this.readBounded(response, 'the pushed image manifest', opened.timedOut)
    } finally {
      opened.release()
    }
    /** @type {unknown} */
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      throw scanError('the pushed image manifest is not valid JSON')
    }
    if (!isRecord(parsed)) throw scanError('the pushed image manifest has an invalid shape')

    const mediaType = typeof parsed.mediaType === 'string' ? parsed.mediaType : ''
    if (INDEX_MEDIA_TYPES.has(mediaType) || Array.isArray(parsed.manifests)) {
      if (depth >= MAX_INDEX_DEPTH) {
        throw scanError('the pushed image index nests deeper than the scan limit')
      }
      const descriptors = Array.isArray(parsed.manifests) ? parsed.manifests.filter(isRecord) : []
      const child = chooseIndexChild(descriptors)
      if (child === null || typeof child.digest !== 'string' || !DIGEST.test(child.digest)) {
        throw scanError('the pushed image index has no readable image manifest')
      }
      return this.readManifest(input, child.digest, depth + 1)
    }
    return {
      manifest: parsed,
      manifestDigest:
        typeof digestHeader === 'string' && DIGEST.test(digestHeader) ? digestHeader : null,
    }
  }

  /**
   * @param {RegistryImageRequest | RegistryDeleteRequest} input
   * @param {string} reference
   * @returns {string}
   */
  manifestUrl(input, reference) {
    const suffix = DIVERGENT_REFERENCE.test(reference) ? encodeURIComponent(reference) : reference
    return `${registryBaseUrl(input.registry)}/v2/${input.repository}/manifests/${suffix}`
  }

  /**
   * @param {RegistryImageRequest} input
   * @param {string} digest
   * @returns {string}
   */
  blobUrl(input, digest) {
    return `${registryBaseUrl(input.registry)}/v2/${input.repository}/blobs/${digest}`
  }

  /**
   * Start one registry request under a client-side deadline. The timer stays
   * armed until the caller releases the response, so a registry that answers
   * the headers and then stalls or trickles the body is aborted too. The
   * caller signal is composed so cancellation and lease loss still abort
   * promptly.
   *
   * @param {string} url
   * @param {{ method: string, headers: Record<string, string>, redirect?: RequestRedirect }} init
   * @param {AbortSignal | undefined} signal
   * @returns {Promise<{ response: Response, release: () => void, timedOut: () => boolean }>}
   */
  async open(url, init, signal) {
    const controller = new AbortController()
    let timedOut = false
    const onAbort = () => controller.abort()
    if (signal?.aborted) controller.abort()
    else signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, this.timeoutMs)
    let released = false
    const release = () => {
      if (released) return
      released = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    try {
      const response = await this.fetchImpl(url, { ...init, signal: controller.signal })
      return { response, release, timedOut: () => timedOut }
    } catch (cause) {
      release()
      if (timedOut) throw scanError('the registry request timed out')
      throw cause
    }
  }

  /**
   * @param {string} url
   * @param {{ method: string, headers: Record<string, string> }} init
   * @param {RegistryImageRequest | RegistryDeleteRequest} input
   * @param {string} requestedScope
   * @returns {Promise<{ response: Response, release: () => void, timedOut: () => boolean }>}
   */
  async authorizedFetch(url, init, input, requestedScope) {
    const basic = `Basic ${Buffer.from(`${input.username}:${input.password}`, 'utf8').toString('base64')}`
    const first = await this.open(
      url,
      { ...init, headers: { ...init.headers, authorization: basic } },
      input.signal
    )
    if (first.response.status !== 401) return first
    const challenge = parseBearerChallenge(first.response.headers.get('www-authenticate'))
    if (challenge === null) return first
    // The 401 body is never read; release its connection before the token
    // round trip so repeated challenges cannot fill the pool.
    await discardBody(first.response)
    first.release()
    const token = await this.requestToken(challenge, requestedScope, input)
    return this.open(
      url,
      { ...init, headers: { ...init.headers, authorization: `Bearer ${token}` } },
      input.signal
    )
  }

  /**
   * @param {{ realm: string, service: string | null, scope: string | null }} challenge
   * @param {string} requestedScope
   * @param {RegistryImageRequest | RegistryDeleteRequest} input
   * @returns {Promise<string>}
   */
  async requestToken(challenge, requestedScope, input) {
    /** @type {URL} */
    let url
    try {
      url = new URL(challenge.realm)
    } catch {
      throw scanError('the registry returned an invalid token realm')
    }
    if (!trustedTokenRealm(url, input)) {
      throw scanError('the registry returned an untrusted token realm')
    }
    if (challenge.service !== null) url.searchParams.set('service', challenge.service)
    const scope = challenge.scope ?? requestedScope
    if (scope !== '') url.searchParams.set('scope', scope)
    const basic = `Basic ${Buffer.from(`${input.username}:${input.password}`, 'utf8').toString('base64')}`
    const opened = await this.open(
      url.toString(),
      {
        method: 'GET',
        headers: { authorization: basic, accept: 'application/json' },
        redirect: 'manual',
      },
      input.signal
    )
    /** @type {string} */
    let text
    try {
      if (opened.response.status >= 300 && opened.response.status < 400) {
        await discardBody(opened.response)
        throw scanError('the registry token request tried to redirect')
      }
      if (opened.response.status !== 200) {
        await discardBody(opened.response)
        throw scanError(`the registry token request failed (status ${opened.response.status})`)
      }
      text = await this.readBounded(opened.response, 'the registry token response', opened.timedOut)
    } finally {
      opened.release()
    }
    let body
    try {
      body = JSON.parse(text)
    } catch {
      throw scanError('the registry token response is not valid JSON')
    }
    const token = isRecord(body) ? (body.token ?? body.access_token) : null
    if (typeof token !== 'string' || token.length === 0) {
      throw scanError('the registry token response did not contain a token')
    }
    return token
  }

  /**
   * Read a bounded response body. The cap is enforced while streaming, so a
   * registry that omits or lies about Content-Length cannot make the runner
   * buffer an enormous manifest, config or token document in memory.
   *
   * @param {Response} response
   * @param {string} label noun phrase used in the error, for example
   *   `the pushed image manifest`
   * @param {() => boolean} [timedOut]
   * @returns {Promise<string>}
   */
  async readBounded(response, label, timedOut = () => false) {
    try {
      const body = await readBoundedResponseBody(response, MAX_DOCUMENT_BYTES, label)
      return body.toString('utf8')
    } catch (error) {
      if (error instanceof HttpResponseTooLargeError) {
        throw scanError(`${label} exceeds the scan size limit`)
      }
      if (timedOut()) throw scanError('the registry response timed out')
      throw error
    }
  }
}

const DIVERGENT_REFERENCE = /[^A-Za-z0-9_.:-]/

/**
 * @param {Record<string, unknown>} manifest
 * @returns {string}
 */
function configDigestOf(manifest) {
  const config = manifest.config
  if (!isRecord(config) || typeof config.digest !== 'string' || !DIGEST.test(config.digest)) {
    throw scanError('the pushed image manifest has no readable configuration digest')
  }
  return config.digest
}

/**
 * Choose one runnable image from an index, skipping BuildKit attestation
 * manifests. The runner builds a single platform, so any non-attestation
 * Linux entry is representative.
 *
 * @param {Record<string, unknown>[]} descriptors
 * @returns {Record<string, unknown> | null}
 */
function chooseIndexChild(descriptors) {
  const runnable = descriptors.filter((descriptor) => {
    const annotations = descriptor.annotations
    return !(isRecord(annotations) && annotations[ATTACHMENT_TYPE] === ATTESTATION_TYPE)
  })
  const linux = runnable.find((descriptor) => {
    const platform = descriptor.platform
    return isRecord(platform) && platform.os === 'linux'
  })
  return linux ?? runnable[0] ?? null
}
