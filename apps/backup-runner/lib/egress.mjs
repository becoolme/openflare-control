import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'

/**
 * Connect-time egress guard for operator-configured backup destinations.
 *
 * The plane rejects a destination whose *hostname* is loopback, link-local or
 * a cloud metadata name (admin/backups.ts `assertBackupEndpoint`), but it
 * deliberately does not resolve DNS: an operator-chosen S3 host may live on a
 * private network, and the plane must stay independent of the runner's
 * network view. That leaves the runner as the only place where a later DNS
 * answer can be applied to the addresses actually dialled — a hostname that
 * passed registration can start answering 127.0.0.1 or 169.254.169.254 and
 * receive the next signed upload.
 *
 * This module mirrors the plane's `private-network` policy at connect time:
 * globally routable addresses and RFC 1918 / IPv6 unique-local addresses are
 * dialable (self-hosted MinIO on a LAN keeps working); loopback, link-local
 * (including 169.254.169.254), cloud metadata endpoints, multicast, CGNAT
 * metadata and malformed answers are refused for every request, retry and
 * multipart part. See apps/plane/src/outboundUrl.ts for the source policy.
 */

/**
 * Lower-case, drop trailing root dots and IPv6 brackets.
 * The lookbehind keeps a long run of dots linear to scan.
 */
export function normalizeHostname(hostname) {
  return unbracketIpLiteral(hostname.toLowerCase().replace(/(?<!\.)\.+$/, ''))
}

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
      : side.split(':').map((part) => {
          if (!/^[0-9a-f]{1,4}$/.test(part)) return -1
          return Number.parseInt(part, 16)
        })
  const left = parseSide(sides[0] ?? '')
  const right = parseSide(sides[1] ?? '')
  if (left.includes(-1) || right.includes(-1)) return null
  if (sides.length === 1) return left.length === 8 ? left : null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...Array.from({ length: missing }, () => 0), ...right]
}

/** Globally routable unicast, never a special-use range. */
export function globallyRoutableIp(address) {
  const normalizedAddress = unbracketIpLiteral(address)
  const version = isIP(normalizedAddress)
  if (version === 4) {
    const parts = normalizedAddress.split('.').map((part) => Number(part))
    const [a = 0, b = 0] = parts
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && [0, 2].includes(parts[2] ?? -1)) ||
      (a === 192 && b === 31 && parts[2] === 196) ||
      (a === 192 && b === 52 && parts[2] === 193) ||
      (a === 192 && b === 88 && parts[2] === 99) ||
      (a === 192 && b === 175 && parts[2] === 48) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && parts[2] === 100) ||
      (a === 203 && b === 0 && parts[2] === 113)
    )
  }
  if (version === 6) {
    const hextets = ipv6Hextets(normalizedAddress)
    if (!hextets) return false
    const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, g = 0, h = 0] = hextets
    const ipv4Mapped = a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0xffff
    // IANA global unicast is 2000::/3. Requiring it is deliberately stricter
    // than merely rejecting a few local ranges and fail-closes transition,
    // benchmarking, documentation, NAT64 and future non-unicast encodings.
    if ((a & 0xe000) !== 0x2000) return false
    return !(
      hextets.every((part) => part === 0) ||
      (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0 && g === 0 && h === 1) ||
      ipv4Mapped ||
      (a & 0xfe00) === 0xfc00 ||
      (a & 0xffc0) === 0xfe80 ||
      (a & 0xff00) === 0xff00 ||
      (a === 0x0064 && b === 0xff9b) ||
      a === 0x2002 ||
      (a === 0x2001 && b === 0) ||
      (a === 0x2001 && b === 0x0002) ||
      (a === 0x2001 && (b & 0xfff0) === 0x0020) ||
      (a === 0x2001 && b === 0x0db8)
    )
  }
  return false
}

/** Cloud instance-metadata hostnames. Blocked under every policy. */
export const CLOUD_METADATA_HOSTNAMES = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
])

/** Loopback names and cloud metadata hostnames: blocked under every policy. */
export function loopbackOrMetadataHostname(hostname) {
  const lower = normalizeHostname(hostname)
  return (
    lower === 'localhost' || lower.endsWith('.localhost') || CLOUD_METADATA_HOSTNAMES.has(lower)
  )
}

const AWS_IMDS_V6 = [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x254]

/** Cloud metadata endpoints that sit inside otherwise-allowed private ranges
 *  (169.254.169.254 is already link-local and never allowed). */
export function cloudMetadataIp(address) {
  const literal = unbracketIpLiteral(address)
  const version = isIP(literal)
  if (version === 4) return literal === '169.254.169.254' || literal === '100.100.100.200'
  if (version !== 6) return false
  const hextets = ipv6Hextets(literal)
  return hextets !== null && hextets.every((part, index) => part === AWS_IMDS_V6[index])
}

/** RFC 1918, shared address space 100.64.0.0/10 (CGNAT, mesh VPNs) and IPv6
 *  unique-local fc00::/7. IPv4-mapped forms are deliberately not included. */
export function privateNetworkIp(address) {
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

/** Globally routable or a private-network address, never a cloud metadata endpoint. */
export function privateNetworkOrPublicIp(address) {
  if (cloudMetadataIp(address)) return false
  return globallyRoutableIp(address) || privateNetworkIp(address)
}

export const BLOCKED_EGRESS_HOST_MESSAGE =
  'host is not allowed — loopback, link-local and cloud metadata endpoints are rejected'

/**
 * Synchronous verdict for a URL hostname under the private-network policy.
 * DNS names are not resolved here; every dial additionally goes through
 * `createPinnedLookup`.
 */
export function blockedEgressHost(hostname) {
  const host = normalizeHostname(hostname)
  if (!host) return true
  if (loopbackOrMetadataHostname(host)) return true
  if (isIP(host)) return !privateNetworkOrPublicIp(host)
  return host.includes(':') || host.includes('%')
}

/**
 * DNS lookup for outbound requests to operator-supplied destinations.
 * Validating inside the connect-time callback is the important property:
 * unlike a validate-then-fetch sequence, attacker-controlled DNS cannot answer
 * with a private IP for validation and a loopback/metadata IP for the actual
 * connection.
 *
 * The whole answer set must pass: a round-robin or rebinding answer that mixes
 * an allowed address with a blocked one is refused instead of raced.
 *
 * @param {(hostname: string, options: { all: true, verbatim?: boolean }) =>
 *   Promise<Array<{ address: string, family: number }>>} resolve
 * @param {{ label?: string, isAllowed?: (address: string) => boolean,
 *   blockedHostname?: (hostname: string) => boolean }} [policy]
 */
export function createPinnedLookup(
  resolve,
  {
    label = 'backup destination',
    isAllowed = privateNetworkOrPublicIp,
    blockedHostname = loopbackOrMetadataHostname,
  } = {}
) {
  return (hostname, options, callback) => {
    const literal = unbracketIpLiteral(hostname)
    const literalVersion = isIP(literal)
    if (literalVersion) {
      if (isAllowed(literal)) callback(null, literal, literalVersion)
      else callback(new Error(`${label} ${BLOCKED_EGRESS_HOST_MESSAGE}`), '', 0)
      return
    }
    if (blockedHostname(literal)) {
      callback(new Error(`${label} ${BLOCKED_EGRESS_HOST_MESSAGE}`), '', 0)
      return
    }
    // A colon or zone id that is not a parseable IP literal is never a real
    // DNS name; fail closed instead of handing it to the resolver.
    if (literal.includes(':') || literal.includes('%')) {
      callback(new Error(`${label} ${BLOCKED_EGRESS_HOST_MESSAGE}`), '', 0)
      return
    }
    void Promise.resolve(resolve(literal, { all: true, verbatim: true })).then(
      (addresses) => {
        if (addresses.length === 0) {
          callback(new Error(`${label} hostname has no usable address`), '', 0)
          return
        }
        if (!addresses.every((entry) => isAllowed(entry.address))) {
          callback(
            new Error(`${label} hostname resolves to a loopback, link-local or metadata address`),
            '',
            0
          )
          return
        }
        const selected = addresses.find((entry) => entry.family === 4) ?? addresses[0]
        if (!selected) {
          callback(new Error(`${label} hostname has no usable address`), '', 0)
          return
        }
        if (options?.all) callback(null, [selected])
        else callback(null, selected.address, selected.family)
      },
      (error) => {
        callback(error instanceof Error ? error : new Error(String(error)), '', 0)
      }
    )
  }
}

/** Default resolver used by the transport; injectable so tests stay local. */
export const defaultResolve = (hostname, options) => dnsLookup(hostname, options)
