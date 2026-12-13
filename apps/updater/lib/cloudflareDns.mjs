import { readBoundedResponseJson, readBoundedResponseText } from './httpResponse.mjs'
// Minimal Cloudflare API client for the edge-mode switch. Only the three
// operations the switch needs: zone resolution by progressive suffix, exact
// wildcard A-record lookup, and proxied-state mutation. Plus the published
// edge-range fetch used to render traefik trustedIPs. All functions take an
// injectable fetch implementation so tests never touch the network.

export class CloudflareApiError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'CloudflareApiError'
    this.code = code
  }
}

function fail(code, message) {
  throw new CloudflareApiError(code, message)
}

async function cfApi(fetchImpl, token, method, path, body) {
  let response
  try {
    response = await fetchImpl(`https://api.cloudflare.com/client/v4${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  } catch (error) {
    fail('E_CLOUDFLARE_UNAVAILABLE', `unable to reach the Cloudflare API: ${error.message}`)
  }
  let payload
  try {
    payload = await readBoundedResponseJson(response, 1024 * 1024, 'Cloudflare API response')
  } catch {
    fail(
      'E_CLOUDFLARE_API',
      `Cloudflare API returned a non-JSON response (HTTP ${response.status})`
    )
  }
  if (!response.ok || payload?.success !== true) {
    const detail =
      Array.isArray(payload?.errors) && payload.errors.length
        ? payload.errors.map((e) => e.message).join('; ')
        : `HTTP ${response.status}`
    fail('E_CLOUDFLARE_API', `Cloudflare API ${method} ${path} failed: ${detail}`)
  }
  return payload.result
}

/** Resolve the zone that owns `name` by trying progressively shorter suffixes
 *  — the worker base domain may itself be a zone apex or a deeper subdomain. */
export async function resolveZoneForName(fetchImpl, token, name) {
  const labels = String(name).toLowerCase().split('.').filter(Boolean)
  for (let index = 0; index <= labels.length - 2; index += 1) {
    const candidate = labels.slice(index).join('.')
    const zones = await cfApi(
      fetchImpl,
      token,
      'GET',
      `/zones?name=${encodeURIComponent(candidate)}&status=active&per_page=5`
    )
    if (Array.isArray(zones) && zones.length > 0) return zones[0]
  }
  fail('E_CLOUDFLARE_ZONE', `no active Cloudflare zone found for ${name}`)
}

/** Find the exact wildcard A record `*.<baseDomain>`. Returns null when absent
 *  and fails closed on ambiguity — a duplicate wildcard is operator state the
 *  switch must never guess at. */
export async function findWildcardRecord(fetchImpl, token, zoneId, baseDomain) {
  const name = `*.${baseDomain}`.toLowerCase()
  const records = await cfApi(
    fetchImpl,
    token,
    'GET',
    `/zones/${zoneId}/dns_records?type=A&name.exact=${encodeURIComponent(name)}&per_page=100`
  )
  if (!Array.isArray(records) || records.length === 0) return null
  if (records.length > 1) {
    fail(
      'E_CLOUDFLARE_DNS',
      `multiple A records exist for ${name}; refusing to choose between them`
    )
  }
  return records[0]
}

export async function setRecordProxied(fetchImpl, token, zoneId, record, proxied) {
  return cfApi(fetchImpl, token, 'PATCH', `/zones/${zoneId}/dns_records/${record.id}`, {
    type: 'A',
    name: record.name,
    content: record.content,
    ttl: record.ttl,
    proxied,
  })
}

const IPV4_CIDR =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\/(?:3[0-2]|[12]?\d)$/
const IPV6_CIDR = /^[0-9a-fA-F:]{2,39}\/(?:12[0-8]|1[01]\d|[1-9]?\d)$/
const EDGE_RANGES_MAX_BYTES = 1024 * 1024

/** True for a bare IPv4/IPv6 CIDR with nothing else on the line. */
export function isPlainCidr(value) {
  if (IPV4_CIDR.test(value)) return true
  return IPV6_CIDR.test(value) && value.includes(':')
}

/** Pinned expected Cloudflare edge ranges (the ranges published at
 *  cloudflare.com/ips-v4 and ips-v6; refresh these lists when Cloudflare
 *  publishes new ranges). Fetched ranges become traefik forwardedHeaders
 *  trustedIPs, so syntax validation alone is not enough: a hostile or
 *  corrupted fetch response could otherwise install an attacker-chosen CIDR
 *  (down to a single /32 or /128 host) as a trusted forwarding-header proxy
 *  and let direct-to-origin connections from that range spoof
 *  X-Forwarded-For client IPs. Every fetched range must therefore be a
 *  member of the pinned set for its family, duplicates are refused, and the
 *  distinct pinned counts must clear a floor (10 IPv4 / 5 IPv6 of the 15 / 7
 *  pinned) so a truncated response cannot shrink the trusted set to a token
 *  entry. Prefix floors match the downstream client-IP contract (/8 IPv4,
 *  /16 IPv6). */
export const CLOUDFLARE_EDGE_IPV4_CIDRS = Object.freeze([
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
])
export const CLOUDFLARE_EDGE_IPV6_CIDRS = Object.freeze([
  '2400:cb00::/32',
  '2606:4700::/32',
  '2803:f800::/32',
  '2405:b500::/32',
  '2405:8100::/32',
  '2a06:98c0::/29',
  '2c0f:f248::/32',
])

const EXPECTED_IPV4_CIDRS = new Set(CLOUDFLARE_EDGE_IPV4_CIDRS)
const EXPECTED_IPV6_CIDRS = new Set(CLOUDFLARE_EDGE_IPV6_CIDRS)
const MIN_IPV4_EDGE_RANGES = 10
const MIN_IPV6_EDGE_RANGES = 5

/** The published Cloudflare edge ranges. These are the CIDRs traefik must
 *  trust in proxied mode so tenant client IPs survive the proxy hop. */
export async function fetchCloudflareEdgeCidrs(fetchImpl) {
  const ranges = []
  const seen = new Set()
  let countV4 = 0
  let countV6 = 0
  const lists = [
    {
      path: 'https://cloudflare.com/ips-v4/',
      version: 4,
      expected: EXPECTED_IPV4_CIDRS,
      minPrefix: 8,
    },
    {
      path: 'https://cloudflare.com/ips-v6/',
      version: 6,
      expected: EXPECTED_IPV6_CIDRS,
      minPrefix: 16,
    },
  ]
  for (const { path, version, expected, minPrefix } of lists) {
    let response
    try {
      response = await fetchImpl(path)
    } catch (error) {
      fail('E_CLOUDFLARE_UNAVAILABLE', `unable to fetch ${path}: ${error.message}`)
    }
    if (!response.ok) fail('E_CLOUDFLARE_UNAVAILABLE', `${path} returned HTTP ${response.status}`)
    let text
    try {
      text = await readBoundedResponseText(
        response,
        EDGE_RANGES_MAX_BYTES,
        `${path} edge range list`
      )
    } catch (error) {
      fail(
        'E_CLOUDFLARE_UNAVAILABLE',
        `${path} response rejected: ${error instanceof Error ? error.message : String(error)}`
      )
    }
    for (const line of text.split('\n')) {
      const cidr = line.trim()
      if (!cidr) continue
      // The list lands unquoted in .env, so a hostile or corrupted response
      // must never get anything but a plain CIDR through.
      if (!isPlainCidr(cidr))
        fail('E_CLOUDFLARE_UNAVAILABLE', `${path} returned a malformed CIDR line`)
      const normalized = version === 6 ? cidr.toLowerCase() : cidr
      const isV6 = normalized.includes(':')
      if ((version === 6) !== isV6)
        fail(
          'E_CLOUDFLARE_UNAVAILABLE',
          `${path} returned an unexpected-family CIDR line: ${normalized}`
        )
      const prefix = Number(normalized.split('/')[1])
      if (prefix < minPrefix)
        fail(
          'E_CLOUDFLARE_UNAVAILABLE',
          `${path} returned an over-broad CIDR below the /${minPrefix} floor for IPv${version}: ${normalized}`
        )
      if (!expected.has(normalized))
        fail(
          'E_CLOUDFLARE_UNAVAILABLE',
          `${path} returned unexpected CIDR ${normalized} outside the pinned expected Cloudflare range set; refusing to trust it as a forwarded-headers proxy`
        )
      if (seen.has(normalized))
        fail('E_CLOUDFLARE_UNAVAILABLE', `${path} returned a duplicate CIDR line: ${normalized}`)
      seen.add(normalized)
      ranges.push(normalized)
      if (version === 6) countV6 += 1
      else countV4 += 1
    }
  }
  if (countV4 < MIN_IPV4_EDGE_RANGES || countV6 < MIN_IPV6_EDGE_RANGES)
    fail(
      'E_CLOUDFLARE_UNAVAILABLE',
      `Cloudflare edge range lists were incomplete: got ${countV4} IPv4 and ${countV6} IPv6 pinned ranges, expected at least ${MIN_IPV4_EDGE_RANGES} IPv4 and ${MIN_IPV6_EDGE_RANGES} IPv6`
    )
  return ranges
}
