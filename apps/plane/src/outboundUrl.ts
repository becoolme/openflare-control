import type { LookupAddress } from 'node:dns'
import { isIP, type LookupFunction } from 'node:net'

/**
 * The plane's single SSRF guard for outbound destinations chosen by an
 * operator or tenant. Every egress path classifies hosts here, under one of
 * two policies:
 *
 *  - `public` (`globallyRoutableIp` + `internalHostname`): notification
 *    webhooks, MCP client metadata documents, image registries. Only globally
 *    routable unicast is dialed; private, loopback, link-local (incl.
 *    169.254.169.254), CGNAT, documentation, benchmarking and transition
 *    ranges all fail.
 *  - `private-network` (`privateNetworkOrPublicIp` + `loopbackOrMetadataHostname`):
 *    self-hosted forge base URLs (gitProviders/baseUrl.ts), which commonly
 *    live on RFC 1918 / ULA networks. The public rules apply, widened only by
 *    the private ranges themselves; loopback, link-local (fe80::/10),
 *    multicast and cloud metadata endpoints (169.254.169.254,
 *    100.100.100.200, fd00:ec2::254, metadata.google.internal …) stay blocked.
 *
 * `blockedEgressHost` applies a policy synchronously to a URL hostname (names
 * are not resolved); `resolvesGloballyRoutable` and `createPinnedLookup`
 * additionally vet DNS answers, the latter at connect time.
 */

export type OutboundDnsLookup = (
  hostname: string,
  options: { all: true; verbatim?: boolean }
) => Promise<LookupAddress[]>

/** Decides whether a resolved address may be dialed. Production always uses
 *  `globallyRoutableIp`; tests inject a loopback-permitting guard. */
export type AddressGuard = (address: string) => boolean

export function unbracketIpLiteral(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

function ipv4Hextets(address: string): [number, number] | null {
  const parts = address.split('.').map((part) => Number(part))
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255))
    return null
  const [a = 0, b = 0, c = 0, d = 0] = parts
  return [(a << 8) | b, (c << 8) | d]
}

function ipv6Hextets(input: string): number[] | null {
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
  const parseSide = (side: string): number[] =>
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

export function globallyRoutableIp(address: string): boolean {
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
export const CLOUD_METADATA_HOSTNAMES: ReadonlySet<string> = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
])

/**
 * Lower-case, drop trailing root dots and IPv6 brackets.
 * The lookbehind keeps a long run of dots linear to scan.
 */
export function normalizeHostname(hostname: string): string {
  return unbracketIpLiteral(hostname.toLowerCase().replace(/(?<!\.)\.+$/, ''))
}

/** Loopback names and cloud metadata hostnames: blocked under every policy. */
export function loopbackOrMetadataHostname(hostname: string): boolean {
  const lower = normalizeHostname(hostname)
  return (
    lower === 'localhost' || lower.endsWith('.localhost') || CLOUD_METADATA_HOSTNAMES.has(lower)
  )
}

/** Names that only resolve inside a private network; blocked under the
 *  `public` policy in addition to loopback and metadata names. */
export function internalHostname(hostname: string): boolean {
  const lower = normalizeHostname(hostname)
  return (
    loopbackOrMetadataHostname(lower) ||
    lower.endsWith('.internal') ||
    lower.endsWith('.local') ||
    lower.endsWith('.lan') ||
    lower.endsWith('.home.arpa')
  )
}

const AWS_IMDS_V6 = [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x254]

/** Cloud metadata endpoints that sit inside otherwise-allowed private ranges
 *  (169.254.169.254 is already link-local and never allowed). */
function cloudMetadataIp(address: string): boolean {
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

function ipv4MappedHextets(hextets: readonly number[]): boolean {
  return (
    hextets.length === 8 && hextets.slice(0, 5).every((part) => part === 0) && hextets[5] === 0xffff
  )
}

function ipv4FromMappedHextets(hextets: readonly number[]): string | null {
  if (!ipv4MappedHextets(hextets)) return null
  const high = hextets[6] ?? 0
  const low = hextets[7] ?? 0
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.')
}

/** RFC 1918, shared address space 100.64.0.0/10 (CGNAT, mesh VPNs) and IPv6
 *  unique-local fc00::/7. IPv4-mapped forms are deliberately not included. */
export function privateNetworkIp(address: string): boolean {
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

/** Internal-network-only destinations for console extensions. Unlike the
 *  `private-network` egress policy, globally routable addresses are not
 *  allowed. Loopback is included because extensions commonly run beside the
 *  console in a development or single-host deployment; link-local, multicast,
 *  unspecified and cloud metadata addresses remain blocked. */
export function internalNetworkOnlyIp(address: string): boolean {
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

/** Synchronous host check for an extension UI base URL. DNS names are not
 *  resolved here; connect-time lookup must apply `internalNetworkOnlyIp` to
 *  every answer. Metadata names and malformed IP literals fail closed. */
export function blockedInternalNetworkHost(hostname: string): boolean {
  const host = normalizeHostname(hostname)
  if (!host || CLOUD_METADATA_HOSTNAMES.has(host)) return true
  if (isIP(host)) return !internalNetworkOnlyIp(host)
  return host.includes(':') || host.includes('%')
}

/** Address guard of the `private-network` policy: globally routable or a
 *  private-network address, never a cloud metadata endpoint. */
export function privateNetworkOrPublicIp(address: string): boolean {
  if (cloudMetadataIp(address)) return false
  return globallyRoutableIp(address) || privateNetworkIp(address)
}

export type EgressPolicy = 'public' | 'private-network'

export function addressGuardFor(policy: EgressPolicy): AddressGuard {
  return policy === 'public' ? globallyRoutableIp : privateNetworkOrPublicIp
}

/**
 * Synchronous check of a URL hostname under `policy`: true for a blocked
 * name, a blocked IP literal, or an IPv6-looking value that does not parse
 * (zone ids included). DNS names are not resolved here; callers that dial
 * use `createPinnedLookup`.
 */
export function blockedEgressHost(hostname: string, policy: EgressPolicy): boolean {
  const host = normalizeHostname(hostname)
  if (!host) return true
  if (policy === 'public' ? internalHostname(host) : loopbackOrMetadataHostname(host)) return true
  if (isIP(host)) return !addressGuardFor(policy)(host)
  return host.includes(':') || host.includes('%')
}

export async function resolvesGloballyRoutable(
  hostname: string,
  resolve: OutboundDnsLookup,
  isAllowed: AddressGuard = globallyRoutableIp
): Promise<boolean> {
  const literal = unbracketIpLiteral(hostname)
  if (isIP(literal)) return isAllowed(literal)
  if (internalHostname(literal)) return false
  try {
    const addresses = await resolve(literal, { all: true, verbatim: true })
    return addresses.length > 0 && addresses.every((entry) => isAllowed(entry.address))
  } catch {
    return false
  }
}

/**
 * DNS lookup for outbound requests to operator/tenant-supplied URLs. Validating inside the
 * connect-time lookup callback is the important property: unlike a validate-
 * then-fetch sequence, attacker-controlled DNS cannot answer with a public IP
 * for validation and a private IP for the actual connection.
 */
export function createPinnedLookup(
  resolve: OutboundDnsLookup,
  label = 'outbound',
  isAllowed: AddressGuard = globallyRoutableIp,
  /** Hostnames refused without resolving. Defaults to the `public` policy's
      internal names; the `private-network` policy passes
      `loopbackOrMetadataHostname` so names such as `minio.internal` that
      resolve to private addresses stay dialable, matching
      `blockedEgressHost(hostname, 'private-network')`. */
  isBlockedHostname: (hostname: string) => boolean = internalHostname
): LookupFunction {
  return (hostname, _options, callback) => {
    const literal = unbracketIpLiteral(hostname)
    const literalVersion = isIP(literal)
    if (literalVersion) {
      if (isAllowed(literal)) callback(null, literal, literalVersion)
      else callback(new Error(`${label} IP literal is not globally routable`), '', 0)
      return
    }
    if (isBlockedHostname(literal) || literal.includes(':') || literal.includes('%')) {
      callback(new Error(`${label} hostname is internal`), '', 0)
      return
    }
    // The async boundary matters: a resolver that throws synchronously
    // would otherwise escape Node's lookup invocation as an uncaught
    // exception and crash the process instead of failing this request.
    void (async () => {
      const addresses = await resolve(literal, { all: true, verbatim: true })
      if (addresses.length === 0 || !addresses.every((entry) => isAllowed(entry.address))) {
        callback(new Error(`${label} hostname resolves to a non-public address`), '', 0)
        return
      }
      const selected = addresses.find((entry) => entry.family === 4) ?? addresses[0]
      if (!selected) {
        callback(new Error(`${label} hostname has no usable address`), '', 0)
        return
      }
      if (_options.all) {
        const allCallback = callback as unknown as (error: null, addresses: LookupAddress[]) => void
        allCallback(null, [selected])
      } else {
        callback(null, selected.address, selected.family)
      }
    })().catch((error) => {
      callback(error instanceof Error ? error : new Error(String(error)), '', 0)
    })
  }
}
