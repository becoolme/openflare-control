/**
 * Validation for operator-supplied self-hosted forge base URLs (GitLab,
 * Gitea). The base URL becomes the clone remote prefix and the API origin the
 * git-runner calls with a stored access token, so it must not be able to point
 * that token at cloud metadata services, loopback or link-local addresses, or
 * smuggle credentials or extra request parts.
 *
 * Limits (documented, not enforced here): hostnames are not resolved, so a
 * DNS name that resolves to a blocked address (or rebinds later) is not
 * caught by this check. Private RFC1918 ranges are allowed on purpose because
 * self-hosted forges commonly live on internal networks.
 */
import { isIP } from 'node:net'

export type BaseUrlResult = { ok: true; baseUrl: string } | { ok: false; reason: string }

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
])

function ipv4Octets(address: string): number[] | null {
  const parts = address.split('.')
  if (parts.length !== 4) return null
  const octets = parts.map((p) => (/^[0-9]{1,3}$/.test(p) ? Number(p) : NaN))
  return octets.every((o) => Number.isInteger(o) && o >= 0 && o <= 255) ? octets : null
}

function blockedIpv4(octets: number[]): boolean {
  const [a, b, c, d] = octets as [number, number, number, number]
  return (
    a === 0 || // unspecified / "this network"
    a === 127 || // loopback
    (a === 169 && b === 254) || // link-local, incl. 169.254.169.254 metadata
    a >= 224 || // multicast, reserved and broadcast
    (a === 100 && b === 100 && c === 100 && d === 200) // Alibaba Cloud metadata
  )
}

/** Expand an IPv6 literal (no brackets, no zone) into 8 16-bit groups. */
function ipv6Groups(address: string): number[] | null {
  let text = address.toLowerCase()
  let tail: number[] = []
  const lastColon = text.lastIndexOf(':')
  if (text.slice(lastColon + 1).includes('.')) {
    const v4 = ipv4Octets(text.slice(lastColon + 1))
    if (!v4) return null
    tail = [(v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!]
    const prefix = text.slice(0, lastColon + 1)
    text = prefix.endsWith('::') ? prefix : prefix.slice(0, -1)
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const parse = (part: string) =>
    part === ''
      ? []
      : part.split(':').map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN))
  const head = parse(halves[0] ?? '')
  const rest = halves.length === 2 ? parse(halves[1] ?? '') : []
  const explicit = head.length + rest.length + tail.length
  if ([...head, ...rest].some((g) => Number.isNaN(g))) return null
  if (halves.length === 1 && explicit !== 8) return null
  if (halves.length === 2 && explicit > 7) return null
  const zeros = new Array<number>(8 - explicit).fill(0)
  return halves.length === 2 ? [...head, ...zeros, ...rest, ...tail] : [...head, ...tail]
}

function blockedIpv6(groups: number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ]
  const prefixZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0
  if (prefixZero && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true // :: and ::1
  if (prefixZero && (g5 === 0xffff || g5 === 0)) {
    // IPv4-mapped (::ffff:a.b.c.d) and deprecated IPv4-compatible (::a.b.c.d)
    return blockedIpv4([g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff])
  }
  if ((g0 & 0xffc0) === 0xfe80) return true // link-local fe80::/10
  if ((g0 & 0xff00) === 0xff00) return true // multicast ff00::/8
  // AWS IMDS IPv6 endpoint fd00:ec2::254
  return (
    g0 === 0xfd00 &&
    g1 === 0x0ec2 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0 &&
    g6 === 0 &&
    g7 === 0x254
  )
}

/** True when the URL hostname is a blocked name or a blocked IP literal. */
export function isBlockedForgeHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  if (BLOCKED_HOSTNAMES.has(host) || host.endsWith('.localhost')) return true
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  const family = isIP(bare)
  if (family === 4) {
    const octets = ipv4Octets(bare)
    return octets === null || blockedIpv4(octets)
  }
  if (family === 6 || bare.includes(':')) {
    if (bare.includes('%')) return true
    const groups = ipv6Groups(bare)
    return groups === null || blockedIpv6(groups)
  }
  return false
}

/**
 * Validate and normalize a forge base URL. The result has no trailing slash,
 * e.g. `https://gitlab.example.com` or `https://code.example.com/gitea`.
 */
export function validateForgeBaseUrl(input: unknown): BaseUrlResult {
  if (typeof input !== 'string' || input.length === 0 || input.length > 2048) {
    return { ok: false, reason: 'base URL must be a non-empty string up to 2048 characters' }
  }
  if (!/^[!-~]+$/.test(input) || /[\\%]/.test(input)) {
    return { ok: false, reason: 'base URL contains whitespace, control or escaped characters' }
  }
  let url: URL
  try {
    url = new URL(input)
  } catch {
    return { ok: false, reason: 'base URL is not a valid URL' }
  }
  if (url.protocol !== 'https:' || !/^https:\/\//i.test(input)) {
    return { ok: false, reason: 'base URL must use https' }
  }
  if (url.username || url.password || input.slice(8).split('/')[0]?.includes('@')) {
    return { ok: false, reason: 'base URL must not contain credentials' }
  }
  if (url.search || url.hash || input.includes('?') || input.includes('#')) {
    return { ok: false, reason: 'base URL must not contain a query or fragment' }
  }
  const rawPath = input.slice(8).replace(/^[^/]*/, '')
  if (rawPath.split('/').some((segment) => segment === '.' || segment === '..')) {
    return { ok: false, reason: 'base URL path must not contain dot segments' }
  }
  if (!url.hostname || isBlockedForgeHost(url.hostname)) {
    return { ok: false, reason: 'base URL host is not allowed' }
  }
  const path = url.pathname.replace(/\/+$/, '')
  return { ok: true, baseUrl: `https://${url.host}${path}` }
}
