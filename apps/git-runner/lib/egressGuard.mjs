import { lookup as systemDnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'

/**
 * Runner-side egress guard for self-hosted forge destinations. This mirrors
 * the plane's `private-network` policy: globally routable addresses plus RFC
 * 1918, CGNAT and ULA ranges are allowed, while loopback, link-local,
 * multicast, documentation/transition ranges and cloud metadata endpoints are
 * blocked. The runner is packaged independently of the plane, so the small
 * classifier is duplicated here rather than imported across the image
 * boundary.
 *
 * @typedef {{ address: string, family: number }} DnsLookupAddress
 * @typedef {(
 *   hostname: string,
 *   options: { all: true, verbatim?: boolean }
 * ) => Promise<DnsLookupAddress[]>} DnsLookup
 * @typedef {(
 *   error: Error | null,
 *   address: string | DnsLookupAddress[],
 *   family?: number
 * ) => void} PinnedLookupCallback
 * @typedef {(
 *   hostname: string,
 *   options: { all?: boolean },
 *   callback: PinnedLookupCallback
 * ) => void} PinnedLookup
 * @typedef {{ timeoutMs?: number, signal?: AbortSignal }} DnsResolutionOptions
 * @typedef {{
 *   addresses: DnsLookupAddress[] | null,
 *   error: Error | null,
 *   timedOut: boolean,
 * }} DnsLookupOutcome
 */

/** @param {string} hostname */
export function unbracketIpLiteral(hostname) {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

/** @param {string} address @returns {[number, number] | null} */
function ipv4Hextets(address) {
  const parts = address.split('.').map((part) => Number(part))
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255))
    return null
  const [a = 0, b = 0, c = 0, d = 0] = parts
  return [(a << 8) | b, (c << 8) | d]
}

/** @param {string} input @returns {number[] | null} */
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
  /** @param {string} side */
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

/** @param {string} address */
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

const CLOUD_METADATA_HOSTNAMES = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
])

/** @param {string} hostname */
export function normalizeHostname(hostname) {
  return unbracketIpLiteral(hostname.toLowerCase().replace(/(?<!\.)\.+$/, ''))
}

/** @param {string} hostname */
export function loopbackOrMetadataHostname(hostname) {
  const lower = normalizeHostname(hostname)
  return (
    lower === 'localhost' || lower.endsWith('.localhost') || CLOUD_METADATA_HOSTNAMES.has(lower)
  )
}

const AWS_IMDS_V6 = [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x254]

/** @param {string} address */
function cloudMetadataIp(address) {
  const literal = unbracketIpLiteral(address)
  const version = isIP(literal)
  if (version === 4) return literal === '169.254.169.254' || literal === '100.100.100.200'
  if (version !== 6) return false
  const hextets = ipv6Hextets(literal)
  return hextets !== null && hextets.every((part, index) => part === AWS_IMDS_V6[index])
}

/** @param {string} address */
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

/** @param {string} address */
export function privateNetworkOrPublicIp(address) {
  if (cloudMetadataIp(address)) return false
  return globallyRoutableIp(address) || privateNetworkIp(address)
}

const DEFAULT_DNS_RESOLUTION_TIMEOUT_MS = 10_000

/**
 * Resolve one hostname with a finite upper bound and retain enough failure
 * detail for connect-time diagnostics. Node's resolver API does not cancel
 * the underlying query, so the promise race is the cancellation boundary:
 * the runner continues while a blackholed resolver operation is left to
 * finish harmlessly in the background.
 *
 * @param {DnsLookup} resolve
 * @param {string} hostname normalized hostname, never an IP literal
 * @param {DnsResolutionOptions} [options]
 * @returns {Promise<DnsLookupOutcome>}
 */
async function lookupWithDeadlineOutcome(resolve, hostname, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_DNS_RESOLUTION_TIMEOUT_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new TypeError('DNS resolution timeout must be a positive integer number of milliseconds')
  }
  return await new Promise((resolvePromise) => {
    let settled = false
    /** @param {DnsLookupOutcome} outcome */
    const finish = (outcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      resolvePromise(outcome)
    }
    const failure = { addresses: null, error: null, timedOut: false }
    const onAbort = () => finish(failure)
    const timer = setTimeout(
      () =>
        finish({
          addresses: null,
          error: new Error('DNS resolution timed out'),
          timedOut: true,
        }),
      timeoutMs
    )
    if (options.signal?.aborted) {
      finish(failure)
      return
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    Promise.resolve()
      .then(() => resolve(hostname, { all: true, verbatim: true }))
      .then(
        (addresses) => finish({ addresses, error: null, timedOut: false }),
        (error) =>
          finish({
            addresses: null,
            error: error instanceof Error ? error : new Error(String(error)),
            timedOut: false,
          })
      )
  })
}

/**
 * Resolve one hostname with a finite upper bound. Node's resolver API does not
 * cancel the underlying query, so the promise race is the cancellation
 * boundary: the runner continues while the blackholed resolver operation is
 * left to finish harmlessly in the background. Lookup errors, timeout and
 * caller abort all collapse to `null`; callers already fail closed for every
 * resolution failure.
 *
 * @param {DnsLookup} resolve
 * @param {string} hostname normalized hostname, never an IP literal
 * @param {DnsResolutionOptions} [options]
 * @returns {Promise<DnsLookupAddress[] | null>}
 */
async function lookupWithDeadline(resolve, hostname, options = {}) {
  return (await lookupWithDeadlineOutcome(resolve, hostname, options)).addresses
}

/**
 * Resolve a forge host once and return the single address a connection may
 * use. Every answer must satisfy the private-network policy, and DNS failure
 * is fail-closed because the runner cannot distinguish it from a
 * policy-evasion attempt before connecting. IPv4 is preferred, matching the
 * family order libcurl uses when a host has both kinds of record.
 *
 * Callers that can force a connection to an address (for example git via
 * `http.curloptResolve`) use the returned value, so a later DNS answer cannot
 * redirect the connection after this check.
 *
 * @param {string} hostname
 * @param {DnsLookup} [resolve]
 * @param {DnsResolutionOptions} [options]
 * @returns {Promise<DnsLookupAddress | null>}
 */
export async function resolvePrivateNetworkAddress(
  hostname,
  resolve = /** @type {DnsLookup} */ (systemDnsLookup),
  options = {}
) {
  const literal = unbracketIpLiteral(hostname)
  if (!literal || loopbackOrMetadataHostname(literal)) return null
  const literalVersion = isIP(literal)
  if (literalVersion) {
    return privateNetworkOrPublicIp(literal) ? { address: literal, family: literalVersion } : null
  }
  if (literal.includes(':') || literal.includes('%')) return null
  const addresses = await lookupWithDeadline(resolve, literal, options)
  if (addresses === null || addresses.length === 0) return null
  if (!addresses.every((entry) => privateNetworkOrPublicIp(entry.address))) return null
  return addresses.find((entry) => entry.family === 4) ?? addresses[0] ?? null
}

/**
 * Resolve a forge host and require every answer to satisfy the
 * private-network policy. Used where a connection cannot pin the address.
 *
 * @param {string} hostname
 * @param {DnsLookup} [resolve]
 * @param {DnsResolutionOptions} [options]
 */
export async function resolvesUnderPrivateNetworkPolicy(
  hostname,
  resolve = /** @type {DnsLookup} */ (systemDnsLookup),
  options = {}
) {
  return (await resolvePrivateNetworkAddress(hostname, resolve, options)) !== null
}

/**
 * Connect-time DNS lookup for forge status requests. Every answer is vetted
 * in the same callback that supplies the address to the socket, so a DNS
 * response cannot be swapped between validation and connection.
 *
 * @param {DnsLookup} resolve
 * @param {string} label
 * @param {DnsResolutionOptions} [options]
 * @returns {PinnedLookup}
 */
export function createPrivateNetworkPinnedLookup(resolve, label, options = {}) {
  return (hostname, _options, callback) => {
    const literal = unbracketIpLiteral(hostname)
    const literalVersion = isIP(literal)
    if (literalVersion) {
      if (privateNetworkOrPublicIp(literal)) callback(null, literal, literalVersion)
      else callback(new Error(`${label} IP literal is blocked by the egress policy`), '', 0)
      return
    }
    if (loopbackOrMetadataHostname(literal)) {
      callback(new Error(`${label} hostname is blocked by the egress policy`), '', 0)
      return
    }
    void lookupWithDeadlineOutcome(resolve, literal, options).then(
      (outcome) => {
        const addresses = outcome.addresses
        if (addresses === null) {
          const error = outcome.timedOut
            ? new Error(`${label} DNS resolution timed out`)
            : (outcome.error ?? new Error(`${label} hostname resolution was canceled`))
          callback(error, '', 0)
          return
        }
        if (
          addresses.length === 0 ||
          !addresses.every((entry) => privateNetworkOrPublicIp(entry.address))
        ) {
          callback(new Error(`${label} hostname resolves to a blocked address`), '', 0)
          return
        }
        const selected = addresses.find((entry) => entry.family === 4) ?? addresses[0]
        if (!selected) {
          callback(new Error(`${label} hostname has no usable address`), '', 0)
          return
        }
        if (_options.all) callback(null, [selected])
        else callback(null, selected.address, selected.family)
      },
      (error) => {
        callback(error instanceof Error ? error : new Error(String(error)), '', 0)
      }
    )
  }
}

export { systemDnsLookup }
