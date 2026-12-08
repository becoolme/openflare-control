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

/** The published Cloudflare edge ranges. These are the CIDRs traefik must
 *  trust in proxied mode so tenant client IPs survive the proxy hop. */
export async function fetchCloudflareEdgeCidrs(fetchImpl) {
  const ranges = []
  for (const path of ['https://cloudflare.com/ips-v4/', 'https://cloudflare.com/ips-v6/']) {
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
      ranges.push(cidr)
    }
  }
  if (ranges.length === 0)
    fail('E_CLOUDFLARE_UNAVAILABLE', 'Cloudflare edge range lists were empty')
  return ranges
}
