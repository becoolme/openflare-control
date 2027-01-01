/**
 * Domain Connect (https://www.domainconnect.org/) discovery and signed apply
 * links for custom hostnames.
 *
 * Domain Connect replaces the manual TXT + CNAME copy/paste with a redirect to
 * the DNS provider's consent page. The provider discovers our template through
 * `_domainconnect.<zone>` TXT, and — because our template declares
 * `syncPubKeyDomain` — the apply URL must be signed with an RSA key whose
 * public half is published in DNS.
 *
 * Discovery is deliberately read-only: this module only queries the provider
 * and builds a URL. The DNS change itself happens on the provider's page after
 * the domain owner authenticates and consents, so the plane never stores DNS
 * credentials.
 */
import { createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto'
import { lookup as dnsLookup, Resolver } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { z } from 'zod'
import {
  blockedEgressHost,
  createPinnedLookup,
  normalizeHostname as normalizeOutboundHostname,
  unbracketIpLiteral,
  type OutboundDnsLookup,
} from './outboundUrl.js'

export const DOMAIN_CONNECT_TIMEOUT_MS = 4000
export const DOMAIN_CONNECT_MAX_RESPONSE_BYTES = 64 * 1024
/** Wall-clock budget for one whole offer lookup, across every candidate zone. */
export const DOMAIN_CONNECT_OFFER_DEADLINE_MS = 10_000
/** Discovery records consulted per offer; deeper parents are not walked. */
export const DOMAIN_CONNECT_MAX_DISCOVERY_ZONES = 4
const MAX_DISCOVERY_VALUE_LENGTH = 512

/** Why a one-click offer is unavailable. The manual TXT/CNAME flow always
 * remains the fallback, so none of these are errors the console must surface
 * as a failure. */
export type DomainConnectReason =
  | 'not_configured'
  | 'no_domain_connect'
  | 'no_synchronous_flow'
  | 'template_not_supported'
  | 'apex_not_supported'
  | 'no_cname_target'
  | 'verification_expired'
  | 'unavailable'

export interface DomainConnectOffer {
  supported: boolean
  /** Present only when `supported` is true. */
  applyUrl?: string
  /** DNS provider display name from its Domain Connect settings. */
  providerName?: string
  reason?: DomainConnectReason
}

export interface DomainConnectConfig {
  /** Template provider id — the Service Provider id, not the DNS provider. */
  providerId: string
  serviceId: string
  /** Domain whose TXT records publish the signing public key. */
  syncPubKeyDomain: string
  /** Label under `syncPubKeyDomain` carrying the public key (`_dcpubkeyv1`). */
  keyName: string
  privateKey: KeyObject
  /** Optional URL the provider returns the browser to after consent. */
  redirectUri?: string
}

export interface DomainConnectEnv {
  privateKey?: string
  providerId?: string
  serviceId?: string
  syncPubKeyDomain?: string
  keyName?: string
  redirectUri?: string
}

export interface DomainConnectHttpResponse {
  status: number
  text: string
}

export type DomainConnectHttp = (url: string) => Promise<DomainConnectHttpResponse>

export interface DomainConnectOfferInput {
  /** Canonical custom hostname, e.g. `shop.customer.example`. */
  hostname: string
  verificationToken: string
  /** Managed worker hostname the CNAME must point at. */
  cnameTarget: string
  config: DomainConnectConfig
  /** Injected in tests; production uses the system resolver. */
  resolveTxt?: (name: string) => Promise<string[][]>
  /** Injected in tests; production uses a pinned, redirect-free HTTPS GET. */
  http?: DomainConnectHttp
  /** Injected in tests; production uses the wall clock for the offer deadline. */
  now?: () => number
}

const settingsSchema = z.looseObject({
  providerId: z.string().min(1),
  providerName: z.string().min(1),
  providerDisplayName: z.string().min(1).optional(),
  urlSyncUX: z.string().min(1).optional(),
  urlAPI: z.string().min(1),
})

const serviceIdPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

function dnsName(value: string, env: string): string {
  const normalized = value.trim().toLowerCase().replace(/\.$/, '')
  if (!normalized || normalized.length > 253 || !normalized.includes('.')) {
    throw new Error(`${env} must be a fully qualified DNS name`)
  }
  for (const label of normalized.split('.')) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
      throw new Error(`${env} must be a fully qualified DNS name`)
    }
  }
  return normalized
}

function keyLabel(value: string): string {
  const normalized = value.trim().toLowerCase()
  if (!/^_?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(normalized)) {
    throw new Error('PLANE_DOMAIN_CONNECT_KEY_NAME must be one DNS label')
  }
  return normalized
}

/**
 * Read the signing identity from the environment. The feature stays disabled
 * unless a private key is configured: a partial configuration must fail at
 * boot rather than produce URLs providers will reject.
 */
export function parseDomainConnectConfig(env: DomainConnectEnv): DomainConnectConfig | undefined {
  if (!env.privateKey) {
    if (env.providerId || env.serviceId || env.syncPubKeyDomain || env.keyName || env.redirectUri) {
      throw new Error(
        'PLANE_DOMAIN_CONNECT_PRIVATE_KEY is required when other Domain Connect settings are set'
      )
    }
    return undefined
  }
  if (!env.providerId) throw new Error('PLANE_DOMAIN_CONNECT_PROVIDER_ID is required')
  if (!env.serviceId) throw new Error('PLANE_DOMAIN_CONNECT_SERVICE_ID is required')
  if (!env.syncPubKeyDomain) throw new Error('PLANE_DOMAIN_CONNECT_SYNC_PUB_KEY_DOMAIN is required')

  const providerId = dnsName(env.providerId, 'PLANE_DOMAIN_CONNECT_PROVIDER_ID')
  const serviceId = env.serviceId.trim().toLowerCase()
  if (!serviceIdPattern.test(serviceId)) {
    throw new Error('PLANE_DOMAIN_CONNECT_SERVICE_ID must be one lower-case DNS label')
  }
  const syncPubKeyDomain = dnsName(env.syncPubKeyDomain, 'PLANE_DOMAIN_CONNECT_SYNC_PUB_KEY_DOMAIN')
  const keyName = keyLabel(env.keyName ?? '_dcpubkeyv1')

  let privateKey: KeyObject
  try {
    privateKey = createPrivateKey(env.privateKey)
  } catch {
    throw new Error('PLANE_DOMAIN_CONNECT_PRIVATE_KEY must be a PEM-encoded private key')
  }
  if (privateKey.asymmetricKeyType !== 'rsa') {
    throw new Error('PLANE_DOMAIN_CONNECT_PRIVATE_KEY must be an RSA private key')
  }
  const modulusLength = privateKey.asymmetricKeyDetails?.modulusLength ?? 0
  if (modulusLength < 2048) {
    throw new Error('PLANE_DOMAIN_CONNECT_PRIVATE_KEY must be at least 2048 bits')
  }

  let redirectUri: string | undefined
  if (env.redirectUri) {
    let parsed: URL
    try {
      parsed = new URL(env.redirectUri)
    } catch {
      throw new Error('PLANE_DOMAIN_CONNECT_REDIRECT_URI must be an absolute URL')
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
      throw new Error(
        'PLANE_DOMAIN_CONNECT_REDIRECT_URI must be an https URL without credentials or fragment'
      )
    }
    redirectUri = parsed.toString()
  }

  return { providerId, serviceId, syncPubKeyDomain, keyName, privateKey, redirectUri }
}

/**
 * Publishable public-key TXT records, split so each character-string stays
 * inside the DNS 255-byte limit. Providers reassemble them by the `p` index.
 */
export function domainConnectPublicKeyRecords(publicKey: KeyObject, maxLength = 255): string[] {
  if (!Number.isInteger(maxLength) || maxLength < 64) {
    throw new Error('maxLength must be an integer of at least 64')
  }
  const data = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const records: string[] = []
  let offset = 0
  let index = 1
  while (offset < data.length) {
    const prefix = `p=${index},a=RS256,d=`
    const size = Math.min(maxLength - prefix.length, data.length - offset)
    records.push(prefix + data.slice(offset, offset + size))
    offset += size
    index += 1
  }
  return records
}

/** Public-key TXT records for a configured signing identity. */
export function domainConnectConfigPublicKeyRecords(config: DomainConnectConfig): string[] {
  return domainConnectPublicKeyRecords(createPublicKey(config.privateKey))
}

function providerBaseUrl(value: string): string | null {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    // ignore: an unparsable provider URL is treated as no usable provider
    return null
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    return null
  }
  return url.toString().replace(/\/+$/, '')
}

/** Decode one `_domainconnect` TXT answer into an https base URL. */
export function domainConnectDiscoveryBase(records: string[][]): string | null {
  for (const record of records) {
    const value = record.join('').trim()
    if (!value || value.length > MAX_DISCOVERY_VALUE_LENGTH) continue
    // The record carries an authority plus optional path — never a scheme.
    if (/^[a-z][a-z0-9+.-]*:/i.test(value) || /[?#\s]/.test(value)) continue
    let url: URL
    try {
      url = new URL(`https://${value}`)
    } catch {
      // ignore: a malformed discovery record is skipped; later records may still be valid
      continue
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      continue
    }
    const host = unbracketIpLiteral(url.hostname)
    if (!host || isIP(host) || blockedEgressHost(host, 'public')) continue
    return url.toString().replace(/\/+$/, '')
  }
  return null
}

/**
 * Zone candidates for discovery, most specific first. Domain Connect defines
 * discovery on the zone apex; without a public-suffix list, walking the labels
 * and accepting the first settings response is the standard practical
 * approximation and also handles explicitly delegated sub-zones.
 */
export function domainConnectZoneCandidates(hostname: string): string[] {
  const labels = normalizeOutboundHostname(hostname).split('.').filter(Boolean)
  const candidates: string[] = []
  for (let index = 0; index <= labels.length - 2; index += 1) {
    candidates.push(labels.slice(index).join('.'))
  }
  return candidates
}

/**
 * HTTPS GET for provider endpoints. Tenant-controlled DNS chooses the host, so
 * the DNS answer is vetted at connect time through the shared SSRF guard and
 * redirects are never followed.
 */
export function createDomainConnectHttp(
  resolve: OutboundDnsLookup = dnsLookup as unknown as OutboundDnsLookup,
  options: { timeoutMs?: number; maxBytes?: number } = {}
): DomainConnectHttp {
  const timeoutMs = options.timeoutMs ?? DOMAIN_CONNECT_TIMEOUT_MS
  const maxBytes = options.maxBytes ?? DOMAIN_CONNECT_MAX_RESPONSE_BYTES
  const lookup = createPinnedLookup(resolve, 'Domain Connect')

  return (raw: string) =>
    new Promise<DomainConnectHttpResponse>((resolvePromise, reject) => {
      const url = new URL(raw)
      if (url.protocol !== 'https:') {
        reject(new Error('Domain Connect endpoints must use https'))
        return
      }
      const literal = unbracketIpLiteral(url.hostname)
      if (isIP(literal) && blockedEgressHost(literal, 'public')) {
        reject(new Error('Domain Connect endpoint address is not public'))
        return
      }
      const request = httpsRequest(
        url,
        {
          method: 'GET',
          agent: false,
          lookup,
          headers: {
            accept: 'application/json',
            'user-agent': 'openflare-plane',
          },
        },
        (response) => {
          const status = response.statusCode ?? 0
          // Redirects are refused: a provider answer is final, and following
          // one would bypass the pinned address decision.
          if (status < 200 || status >= 300) {
            // The body is never read; destroying the socket stops a hostile
            // endpoint from streaming into the plane after the answer is known.
            clearTimeout(deadline)
            response.destroy()
            resolvePromise({ status, text: '' })
            return
          }
          const chunks: Buffer[] = []
          let total = 0
          response.on('data', (chunk: Buffer) => {
            total += chunk.byteLength
            if (total > maxBytes) {
              response.destroy(new Error('Domain Connect response too large'))
              return
            }
            chunks.push(chunk)
          })
          response.on('end', () => {
            clearTimeout(deadline)
            resolvePromise({ status, text: Buffer.concat(chunks).toString('utf8') })
          })
          response.on('error', (error) => {
            clearTimeout(deadline)
            reject(error)
          })
        }
      )
      // Absolute deadline: an idle timeout alone lets a slow-drip endpoint hold
      // the request open indefinitely while staying under the byte cap.
      const deadline = setTimeout(
        () => request.destroy(new Error('Domain Connect request timed out')),
        timeoutMs
      )
      request.on('error', (error) => {
        clearTimeout(deadline)
        reject(error)
      })
      request.end()
    })
}

/** Production default; tests inject their own transport. */
export const defaultDomainConnectHttp = createDomainConnectHttp()

const defaultResolveTxt = (name: string): Promise<string[][]> =>
  new Resolver({ timeout: 2000, tries: 2 }).resolveTxt(name)

async function resolveTxtSafely(
  resolveTxt: (name: string) => Promise<string[][]>,
  name: string
): Promise<string[][]> {
  try {
    return await resolveTxt(name)
  } catch {
    // ignore: a DNS failure means no discovery record, so one-click setup is offered as unavailable
    return []
  }
}

async function readSettings(
  http: DomainConnectHttp,
  discoveryBase: string,
  zone: string
): Promise<z.infer<typeof settingsSchema> | null> {
  let response: DomainConnectHttpResponse
  try {
    response = await http(`${discoveryBase}/v2/${encodeURIComponent(zone)}/settings`)
  } catch {
    // ignore: an unreachable settings endpoint means the provider is unavailable
    return null
  }
  if (response.status !== 200) return null
  let body: unknown
  try {
    body = JSON.parse(response.text)
  } catch {
    // ignore: a non-JSON settings body means the provider is unavailable
    return null
  }
  const parsed = settingsSchema.safeParse(body)
  return parsed.success ? parsed.data : null
}

/**
 * The signature covers the URL-encoded query string in the order it is sent,
 * excluding `key` and `sig`; providers append the key name and expect `sig`
 * last (Cloudflare rejects it anywhere else).
 */
export function domainConnectApplyUrl(input: {
  syncUx: string
  zone: string
  host: string
  verificationToken: string
  cnameTarget: string
  config: DomainConnectConfig
}): string {
  const { config } = input
  const params = new URLSearchParams({
    domain: input.zone,
    host: input.host,
    verificationToken: input.verificationToken,
    cnameTarget: input.cnameTarget,
  })
  if (config.redirectUri) params.set('redirect_uri', config.redirectUri)
  const unsignedQuery = params.toString()
  const signature = sign('RSA-SHA256', Buffer.from(unsignedQuery, 'utf8'), config.privateKey)
    .toString('base64')
    .trim()
  const path =
    `/v2/domainTemplates/providers/${encodeURIComponent(config.providerId)}` +
    `/services/${encodeURIComponent(config.serviceId)}/apply`
  return `${input.syncUx}${path}?${unsignedQuery}&key=${encodeURIComponent(
    config.keyName
  )}&sig=${encodeURIComponent(signature)}`
}

/**
 * Discover the DNS provider and return a signed one-click apply URL when the
 * provider supports our template. Any non-actionable condition is reported as
 * `supported: false` with a reason so the console can keep showing the manual
 * instructions instead of an error.
 */
export async function domainConnectOffer(
  input: DomainConnectOfferInput
): Promise<DomainConnectOffer> {
  const resolveTxt = input.resolveTxt ?? defaultResolveTxt
  const http = input.http ?? defaultDomainConnectHttp
  const { config } = input
  const now = input.now ?? Date.now
  const deadline = now() + DOMAIN_CONNECT_OFFER_DEADLINE_MS
  let sawDiscovery = false
  let sawUnavailable = false
  let discoveryZones = 0

  for (const zone of domainConnectZoneCandidates(input.hostname)) {
    // A wildcard `_domainconnect` record must not fan one console request out
    // into a long walk of outbound calls: bound both time and discovery hits.
    if (now() >= deadline || discoveryZones >= DOMAIN_CONNECT_MAX_DISCOVERY_ZONES) {
      sawUnavailable = sawUnavailable || sawDiscovery
      break
    }
    const records = await resolveTxtSafely(resolveTxt, `_domainconnect.${zone}`)
    if (records.length === 0) continue
    const discoveryBase = domainConnectDiscoveryBase(records)
    if (!discoveryBase) continue
    sawDiscovery = true
    discoveryZones += 1
    const settings = await readSettings(http, discoveryBase, zone)
    if (!settings) {
      sawUnavailable = true
      continue
    }
    const providerName = settings.providerDisplayName ?? settings.providerName
    if (input.hostname === zone) {
      return { supported: false, providerName, reason: 'apex_not_supported' }
    }
    const syncUx = settings.urlSyncUX ? providerBaseUrl(settings.urlSyncUX) : null
    const api = providerBaseUrl(settings.urlAPI)
    if (!settings.urlSyncUX) {
      return { supported: false, providerName, reason: 'no_synchronous_flow' }
    }
    if (!syncUx || !api) {
      sawUnavailable = true
      continue
    }
    const templateUrl =
      `${api}/v2/domainTemplates/providers/${encodeURIComponent(config.providerId)}` +
      `/services/${encodeURIComponent(config.serviceId)}`
    let support: DomainConnectHttpResponse
    try {
      support = await http(templateUrl)
    } catch {
      // ignore: recorded as an unavailable provider and the next candidate is tried
      sawUnavailable = true
      continue
    }
    if (support.status === 404) {
      return { supported: false, providerName, reason: 'template_not_supported' }
    }
    if (support.status < 200 || support.status >= 300) {
      sawUnavailable = true
      continue
    }
    const host = input.hostname.slice(0, -(zone.length + 1))
    if (!host) return { supported: false, providerName, reason: 'apex_not_supported' }
    return {
      supported: true,
      providerName,
      applyUrl: domainConnectApplyUrl({
        syncUx,
        zone,
        host,
        verificationToken: input.verificationToken,
        cnameTarget: input.cnameTarget,
        config,
      }),
    }
  }

  if (sawUnavailable) return { supported: false, reason: 'unavailable' }
  if (sawDiscovery) return { supported: false, reason: 'no_synchronous_flow' }
  return { supported: false, reason: 'no_domain_connect' }
}
