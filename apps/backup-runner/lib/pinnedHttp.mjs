/**
 * Connect-time DNS pinning for the signed S3 channel. The destination
 * endpoint is operator-configured but its DNS answers are not trusted: a
 * party controlling the zone can answer a public address at registration
 * time and loopback/link-local/cloud-metadata answers when the runner
 * actually dials, receiving the signed artifact PUT. Resolution happens once
 * per connection inside the lookup callback — validate-then-fetch cannot be
 * raced because there is no second resolution — and every answer must pass
 * the guard.
 *
 * The guard mirrors the plane's `private-network` egress policy: globally
 * routable and RFC-1918/ULA addresses are fine (internal MinIO is a
 * legitimate destination), loopback, link-local and the cloud metadata
 * endpoints never are. IP literals are classified directly, never resolved.
 */
import { isIP } from 'node:net'
import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpRequest$1 } from 'node:http'
import { request as httpsRequest } from 'node:https'

const unbracketIpLiteral = (hostname) =>
  hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname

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
    const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = hextets
    const ipv4Mapped = a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0xffff
    // IANA global unicast is 2000::/3 — deliberately stricter than rejecting
    // a few local ranges, so transition/documentation/NAT64 and future
    // non-unicast encodings fail closed.
    if ((a & 0xe000) !== 0x2000) return false
    return !(
      hextets.every((part) => part === 0) ||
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

/** Lower-case, drop one trailing root dot and IPv6 brackets. */
export const normalizeHostname = (hostname) =>
  unbracketIpLiteral(hostname.toLowerCase().replace(/\.$/, ''))

/** Loopback names and cloud metadata hostnames: blocked under every policy. */
export function loopbackOrMetadataHostname(hostname) {
  const lower = normalizeHostname(hostname)
  return (
    lower === 'localhost' || lower.endsWith('.localhost') || CLOUD_METADATA_HOSTNAMES.has(lower)
  )
}

const AWS_IMDS_V6 = [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x254]

/** Cloud metadata endpoints inside otherwise-allowed private ranges
 *  (169.254.169.254 is already link-local and never allowed). */
function cloudMetadataIp(address) {
  const literal = unbracketIpLiteral(address)
  const version = isIP(literal)
  if (version === 4) return literal === '169.254.169.254' || literal === '100.100.100.200'
  if (version !== 6) return false
  const hextets = ipv6Hextets(literal)
  return hextets !== null && hextets.every((part, index) => part === AWS_IMDS_V6[index])
}

/** RFC 1918, shared address space 100.64.0.0/10 and IPv6 unique-local fc00::/7. */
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

/** The backup-destination guard: globally routable or private-network, never
 *  loopback, link-local or a cloud metadata endpoint. */
export function backupDestinationIp(address) {
  if (cloudMetadataIp(address)) return false
  return globallyRoutableIp(address) || privateNetworkIp(address)
}

/**
 * A `dns.lookup`-compatible pinning lookup in the shape node:http accepts.
 * `resolve` is injectable for tests; the guard defaults to the backup
 * destination policy.
 */
export function createPinnedLookup(
  resolve = (hostname, options) => dnsLookup(hostname, options),
  label = 'backup-s3',
  isAllowed = backupDestinationIp
) {
  return (hostname, options, callback) => {
    const literal = unbracketIpLiteral(hostname)
    const literalVersion = isIP(literal)
    if (literalVersion) {
      if (isAllowed(literal)) callback(null, literal, literalVersion)
      else callback(new Error(`${label} IP literal is not a permitted destination`), '', 0)
      return
    }
    if (loopbackOrMetadataHostname(literal)) {
      callback(new Error(`${label} hostname is loopback or cloud metadata`), '', 0)
      return
    }
    void resolve(literal, { all: true, verbatim: true }).then(
      (addresses) => {
        if (addresses.length === 0 || !addresses.every((entry) => isAllowed(entry.address))) {
          callback(new Error(`${label} hostname resolves to a denied address`), '', 0)
          return
        }
        const selected = addresses.find((entry) => entry.family === 4) ?? addresses[0]
        if (!selected) {
          callback(new Error(`${label} hostname has no usable address`), '', 0)
          return
        }
        if (options?.all) {
          callback(null, [selected])
        } else {
          callback(null, selected.address, selected.family)
        }
      },
      (error) => {
        callback(error instanceof Error ? error : new Error(String(error)), '', 0)
      }
    )
  }
}

/** Small response-shape subset of what the S3 channel consumes. */
const readBounded = (res, cap = 64 * 1024) =>
  new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    res.on('data', (chunk) => {
      total += chunk.length
      if (total > cap) {
        res.destroy(new Error('response body too large'))
        return
      }
      chunks.push(chunk)
    })
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    res.on('error', reject)
  })

/**
 * One HTTP(S) request through the pinned lookup, with a streaming or empty
 * body. Redirects are NOT followed: a redirect target would arrive unpinned,
 * and a correct destination configuration never redirects — the 3xx surfaces
 * as the loud failure it is.
 */
export function pinnedRequest(
  url,
  { method, headers = {}, body, lookup, timeoutMs = 60_000, signal, isAllowed }
) {
  const target = new URL(url)
  const transport = target.protocol === 'https:' ? httpsRequest : httpRequest$1
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('The operation was aborted'))
      return
    }
    // node:http dials IP literals without ever invoking the lookup callback,
    // so literals must be classified here, before the transport — the lookup
    // pinning only governs names that actually resolve. The same guard the
    // lookup applies decides.
    const literal = unbracketIpLiteral(normalizeHostname(target.hostname))
    if (isIP(literal) && !(isAllowed ?? backupDestinationIp)(literal)) {
      reject(new Error(`backup-s3 IP literal is not a permitted destination`))
      return
    }
    const req = transport(target, { method, headers, lookup, timeout: timeoutMs }, (res) => {
      // The body is small (XML errors at most) and always consumed here so
      // the socket never leaks whether the caller reads it or not.
      readBounded(res).then(
        (text) =>
          resolve({
            status: res.statusCode ?? 0,
            ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
            headers: {
              get: (name) => {
                const value = res.headers[String(name).toLowerCase()]
                return Array.isArray(value) ? value.join(', ') : (value ?? null)
              },
            },
            text: () => Promise.resolve(text),
          }),
        reject
      )
    })
    req.on('timeout', () => req.destroy(new Error(`${method} ${target.host}: connect timed out`)))
    req.on('error', reject)
    signal?.addEventListener('abort', () => req.destroy(new Error('The operation was aborted')), {
      once: true,
    })
    if (body && typeof body.pipe === 'function') {
      body.on('error', (error) => req.destroy(error))
      body.pipe(req)
    } else if (body) {
      req.end(body)
    } else {
      req.end()
    }
  })
}

/**
 * fetch-signature-compatible wrapper over pinnedRequest, so the signed S3
 * channel can keep its injectable `fetchImpl` seam while the production
 * default dials through the pinned lookup instead of undici's unpinned
 * resolution. Only the small response surface the channel consumes is
 * implemented: ok, status, text() and headers.get(). Redirects are not
 * followed — a redirect target would leave the pinned host, and a correct
 * destination never redirects; the caller sees the 3xx as a failure.
 */
export function pinnedFetch({ isAllowed = backupDestinationIp, resolve } = {}) {
  const lookup = createPinnedLookup(resolve, 'backup-s3', isAllowed)
  return (url, init = {}) =>
    pinnedRequest(url, {
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      body: init.body,
      lookup,
      signal: init.signal,
      isAllowed,
    })
}
