/** Internal-network target validation for console extensions.
 *
 * This mirrors the plane's outbound-url classification, but lives in the
 * console because the console is the component that dials the extension.
 * Validation happens on the exact DNS answer selected for the connection;
 * a validate-then-connect sequence would be vulnerable to DNS rebinding.
 */
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

export const EXTENSION_TARGET_BLOCKED = 'ERR_EXTENSION_TARGET_BLOCKED'

export function unbracketIpLiteral(hostname) {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

function ipv4Hextets(address) {
  const parts = address.split('.').map((part) => Number(part))
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255))
    return null
  const [a = 0, b = 0, c = 0, d = 0] = parts
  return [(a << 8) | b, (c << 8) | d]
}

function ipv6Hextets(input) {
  if (input.includes('%')) return null
  let address = input.toLowerCase()
  const lastColon = address.lastIndexOf(':')
  const lastPart = address.slice(lastColon + 1)
  if (lastPart.includes('.')) {
    const ipv4 = ipv4Hextets(lastPart)
    if (!ipv4) return null
    address = `${address.slice(0, lastColon + 1)}${ipv4[0].toString(16)}:${ipv4[1].toString(16)}`
  }
  const sides = address.split('::')
  if (sides.length > 2) return null
  const parseSide = (side) =>
    side.length === 0
      ? []
      : side
          .split(':')
          .map((part) => (/^[0-9a-f]{1,4}$/.test(part) ? Number.parseInt(part, 16) : -1))
  const left = parseSide(sides[0] ?? '')
  const right = parseSide(sides[1] ?? '')
  if (left.includes(-1) || right.includes(-1)) return null
  if (sides.length === 1) return left.length === 8 ? left : null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...Array.from({ length: missing }, () => 0), ...right]
}

function ipv4FromMappedHextets(hextets) {
  if (
    hextets.length !== 8 ||
    !hextets.slice(0, 5).every((part) => part === 0) ||
    hextets[5] !== 0xffff
  )
    return null
  const high = hextets[6] ?? 0
  const low = hextets[7] ?? 0
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.')
}

export function normalizeHostname(hostname) {
  return unbracketIpLiteral(
    String(hostname)
      .toLowerCase()
      .replace(/(?<!\.)\.+$/, '')
  )
}

const CLOUD_METADATA_HOSTNAMES = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
])
const AWS_IMDS_V6 = [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x254]

function cloudMetadataIp(address) {
  const literal = unbracketIpLiteral(address)
  const version = isIP(literal)
  if (version === 4) return literal === '169.254.169.254' || literal === '100.100.100.200'
  if (version !== 6) return false
  const hextets = ipv6Hextets(literal)
  if (!hextets) return false
  const mapped = ipv4FromMappedHextets(hextets)
  if (mapped) return cloudMetadataIp(mapped)
  return hextets.every((part, index) => part === AWS_IMDS_V6[index])
}

function privateNetworkIp(address) {
  const literal = unbracketIpLiteral(address)
  const version = isIP(literal)
  if (version === 4) {
    const [a = 0, b = 0] = literal.split('.').map((part) => Number(part))
    return (
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    )
  }
  if (version === 6) {
    const hextets = ipv6Hextets(literal)
    return hextets !== null && ((hextets[0] ?? 0) & 0xfe00) === 0xfc00
  }
  return false
}

/** True only for loopback, RFC1918/CGNAT or IPv6 ULA, never metadata. */
export function internalNetworkOnlyIp(address) {
  if (cloudMetadataIp(address)) return false
  if (privateNetworkIp(address)) return true
  const literal = unbracketIpLiteral(address)
  const version = isIP(literal)
  if (version === 4) return literal.startsWith('127.')
  if (version !== 6) return false
  const hextets = ipv6Hextets(literal)
  if (!hextets) return false
  const mapped = ipv4FromMappedHextets(hextets)
  if (mapped) return internalNetworkOnlyIp(mapped)
  return hextets.every((part, index) => part === (index === 7 ? 1 : 0))
}

export function blockedInternalNetworkHost(hostname) {
  const host = normalizeHostname(hostname)
  if (!host || CLOUD_METADATA_HOSTNAMES.has(host)) return true
  if (isIP(host)) return !internalNetworkOnlyIp(host)
  return host.includes(':') || host.includes('%')
}

function blockedError(hostname, reason = 'target is outside the internal network') {
  const error = new Error(`extension ${hostname} ${reason}`)
  error.code = EXTENSION_TARGET_BLOCKED
  return error
}

/** Resolve one extension host and reject unless every answer is internal.
 *  Returning the first vetted address lets the HTTP client pin the connection
 *  to exactly what was validated instead of resolving a second time. */
export async function resolveInternalExtensionHost(hostname, resolve = lookup) {
  const host = normalizeHostname(hostname)
  if (blockedInternalNetworkHost(host)) throw blockedError(host)
  const literal = unbracketIpLiteral(host)
  if (isIP(literal)) return [{ address: literal, family: isIP(literal) }]
  let addresses
  try {
    addresses = await resolve(host, { all: true, verbatim: true })
  } catch (error) {
    throw blockedError(host, `cannot resolve: ${error?.code ?? 'DNS failure'}`)
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw blockedError(host, 'cannot resolve')
  }
  if (!addresses.every((entry) => entry && internalNetworkOnlyIp(entry.address))) {
    throw blockedError(host)
  }
  const seen = new Set()
  return addresses.filter((entry) => {
    const key = `${entry.address}/${entry.family}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
