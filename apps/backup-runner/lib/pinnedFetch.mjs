import http from 'node:http'
import https from 'node:https'
import dns from 'node:dns'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'

/**
 * Connect-time DNS pinning for backup offsite uploads (#1010). This is the
 * zero-dependency port of the plane's outboundUrl egress guard under the
 * `private-network` policy — the same policy the plane applies when the
 * destination is registered: private ranges and public unicast may dial,
 * loopback, link-local, multicast and cloud metadata endpoints never do.
 * The important property is WHERE the validation runs: inside the connect-
 * time lookup callback, so a DNS answer cannot validate as public and then
 * re-resolve to 127.0.0.1 or 169.254.169.254 for the actual connection.
 */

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

const AWS_IMDS_V6 = [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x254]

function cloudMetadataIp(address) {
  const literal = unbracketIpLiteral(address)
  const version = isIP(literal)
  if (version === 4) return literal === '169.254.169.254' || literal === '100.100.100.200'
  if (version !== 6) return false
  const hextets = ipv6Hextets(literal)
  return hextets !== null && hextets.every((part, index) => part === AWS_IMDS_V6[index])
}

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

/** Address guard of the `private-network` policy: globally routable or a
 *  private-network address, never a cloud metadata endpoint. */
export function privateNetworkOrPublicIp(address) {
  if (cloudMetadataIp(address)) return false
  return globallyRoutableIp(address) || privateNetworkIp(address)
}

const CLOUD_METADATA_HOSTNAMES = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
])

const normalizeHostname = (hostname) =>
  unbracketIpLiteral(String(hostname).toLowerCase().replace(/\.$/, ''))

function loopbackOrMetadataHostname(hostname) {
  const lower = normalizeHostname(hostname)
  return (
    lower === 'localhost' || lower.endsWith('.localhost') || CLOUD_METADATA_HOSTNAMES.has(lower)
  )
}

const defaultResolve = (hostname, options) => dns.promises.lookup(hostname, options)

/** Node `lookup` callback that resolves fresh on every connect and validates
 *  every answer against the egress guard. Re-resolution is deliberate: a
 *  pinned single answer would go stale, while validating each dial keeps
 *  retries, multipart parts and keep-alive reconnects inside the policy. */
export function createPinnedLookup(
  resolve = defaultResolve,
  label = 's3 backup',
  isAllowed = privateNetworkOrPublicIp
) {
  return (hostname, options, callback) => {
    const literal = unbracketIpLiteral(hostname)
    const literalVersion = isIP(literal)
    if (literalVersion) {
      if (isAllowed(literal)) callback(null, literal, literalVersion)
      else callback(new Error(`${label} IP literal is not routable under the egress policy`))
      return
    }
    if (loopbackOrMetadataHostname(literal)) {
      callback(new Error(`${label} hostname is loopback or cloud metadata`))
      return
    }
    resolve(literal, { all: true, verbatim: true }).then(
      (addresses) => {
        if (!Array.isArray(addresses) || addresses.length === 0) {
          callback(new Error(`${label} hostname resolved to no addresses`))
          return
        }
        if (!addresses.every((entry) => isAllowed(entry.address))) {
          callback(new Error(`${label} hostname resolves outside the egress policy`))
          return
        }
        if (options?.all) callback(null, addresses)
        else {
          const first = addresses[0]
          callback(null, first.address, first.family)
        }
      },
      (error) => callback(error instanceof Error ? error : new Error(String(error)))
    )
  }
}

/** Minimal fetch-compatible response over a node ClientResponse. Only the
 *  surface the S3 client consumes: ok/status, headers.get, text() and a
 *  WHATWG body stream. */
class PinnedResponse {
  constructor(res) {
    this._res = res
    this.status = res.statusCode ?? 0
    this.ok = this.status >= 200 && this.status < 300
    this.headers = {
      get: (name) => {
        const value = res.headers[String(name).toLowerCase()]
        return Array.isArray(value) ? value[0] : (value ?? null)
      },
    }
    this._webBody = null
  }

  get body() {
    if (!this._webBody) this._webBody = Readable.toWeb(this._res)
    return this._webBody
  }

  async text() {
    const chunks = []
    for await (const chunk of this._res) chunks.push(Buffer.from(chunk))
    return Buffer.concat(chunks).toString('utf8')
  }
}

/** A fetch replacement for the backup S3 client that dials through the
 *  pinned lookup. Because pinning happens inside name resolution, the TLS
 *  servername and the signed Host header both stay the operator-configured
 *  endpoint host — only the addresses actually dialled are vetted. */
export function createPinnedFetch({ resolve, isAllowed, label } = {}) {
  const lookup = createPinnedLookup(resolve, label, isAllowed)
  return function pinnedFetch(url, init = {}) {
    return new Promise((resolvePromise, rejectPromise) => {
      let target
      try {
        target = new URL(url)
      } catch {
        rejectPromise(new Error(`invalid URL: ${url}`))
        return
      }
      const transport = target.protocol === 'https:' ? https : http
      const req = transport.request(
        target,
        {
          method: init.method ?? 'GET',
          headers: init.headers ?? {},
          lookup,
        },
        (res) => resolvePromise(new PinnedResponse(res))
      )
      req.on('error', rejectPromise)
      const signal = init.signal
      if (signal) {
        const onAbort = () => req.destroy(new Error('The operation was aborted'))
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
        req.on('close', () => signal.removeEventListener('abort', onAbort))
      }
      const body = init.body
      if (body === undefined || body === null) {
        req.end()
      } else if (typeof body === 'string' || body instanceof Uint8Array) {
        req.end(body)
      } else if (typeof body.pipe === 'function') {
        body.pipe(req)
        body.once('error', (error) => req.destroy(error))
      } else {
        req.destroy(new Error('unsupported request body type'))
      }
    })
  }
}
