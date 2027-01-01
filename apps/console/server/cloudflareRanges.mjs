/**
 * Cloudflare edge IP ranges for `clientIp()` in session.mjs.
 *
 * The ranges are configuration, not constants: they are fetched from
 * Cloudflare's published lists (https://www.cloudflare.com/ips-v4 and
 * ips-v6), cached in memory, and refreshed periodically. A failed
 * refresh keeps the last good snapshot; before the first successful
 * sync the built-in fallback ranges below are used, so the console
 * works offline and a stale list only degrades the CF-Connecting-IP
 * fast path (callers fall back to the last-hop address), never safety:
 * matching a range is what makes the header believable, and a miss
 * simply means "not proven to be a Cloudflare edge".
 *
 * Overrides (all optional):
 * - OPENFLARE_CLOUDFLARE_IPS_V4_URL / OPENFLARE_CLOUDFLARE_IPS_V6_URL
 *   alternative list endpoints (mirrors, tests).
 * - OPENFLARE_CLOUDFLARE_IPS_REFRESH_MS refresh interval (default 12h;
 *   invalid or non-positive values fall back to the default).
 */
import { isIP } from 'node:net'

export const DEFAULT_IPS_V4_URL = 'https://www.cloudflare.com/ips-v4'
export const DEFAULT_IPS_V6_URL = 'https://www.cloudflare.com/ips-v6'
export const DEFAULT_REFRESH_MS = 12 * 60 * 60 * 1000

/** Ranges as of 2026-12-16 (https://www.cloudflare.com/ips/). Used only
 *  until the first successful sync, and whenever sync keeps failing. */
export const FALLBACK_V4_RANGES = [
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '108.162.192.0/18',
  '131.0.72.0/22',
  '141.101.64.0/18',
  '162.158.0.0/15',
  '172.64.0.0/13',
  '173.245.48.0/20',
  '188.114.96.0/20',
  '190.93.240.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
]
export const FALLBACK_V6_RANGES = [
  '2400:cb00::/32',
  '2606:4700::/32',
  '2803:f800::/32',
  '2405:b500::/32',
  '2405:8100::/32',
  '2a06:98c0::/29',
  '2c0f:f248::/32',
]

function ipv4ToInt(ip) {
  return ip.split('.').reduce((acc, part) => ((acc << 8) | Number(part)) >>> 0, 0)
}

/** Parse an IPv6 literal to a 128-bit BigInt. Embedded-IPv4 tails are
 *  handled by expanding them to two hextets first. Assumes `isIP`
 *  already accepted the input. */
function ipv6ToBigInt(ip) {
  let addr = ip
  const embedded = /(\d+\.\d+\.\d+\.\d+)(?:%.*)?$/.exec(addr)
  if (embedded && isIP(embedded[1]) === 4) {
    const v4 = ipv4ToInt(embedded[1])
    const tail = `${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`
    addr = addr.slice(0, embedded.index) + tail
  }
  const halves = addr.split('::')
  let parts
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : []
    const right = halves[1] ? halves[1].split(':') : []
    parts = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
  } else {
    parts = addr.split(':')
  }
  return parts.reduce((acc, part) => (acc << 16n) | BigInt(parseInt(part || '0', 16)), 0n)
}

function compileV4(cidrs) {
  return cidrs.map((cidr) => {
    const [base, bits] = cidr.split('/')
    const width = Number(bits)
    return {
      base: ipv4ToInt(base),
      mask: width === 0 ? 0 : (0xffffffff << (32 - width)) >>> 0,
    }
  })
}

function compileV6(cidrs) {
  return cidrs.map((cidr) => {
    const [base, bits] = cidr.split('/')
    return { base: ipv6ToBigInt(base), shift: 128n - BigInt(bits) }
  })
}

/**
 * Parse a published list (one CIDR per line). Returns null when the body
 * is unusable (mostly invalid lines), so a truncated or HTML error page
 * can never replace the cached ranges with garbage.
 */
export function parseCidrList(text, version) {
  const lines = String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
  if (lines.length === 0) return null
  const valid = []
  for (const line of lines) {
    const match = /^([^/\s]+)\/(\d{1,3})$/.exec(line)
    if (!match) continue
    const base = match[1].replace(/^\[|\]$/g, '')
    const bits = Number(match[2])
    if (isIP(base) !== version) continue
    if (version === 4 && bits > 32) continue
    if (version === 6 && bits > 128) continue
    valid.push(line)
  }
  // Require at least half the lines (and at least one) to be real CIDRs.
  return valid.length >= Math.ceil(lines.length / 2) && valid.length > 0 ? valid : null
}

function refreshMsFromEnv(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_REFRESH_MS
}

export class CloudflareRangeCache {
  constructor({ fetchImpl, urls, refreshMs, timeoutMs = 10_000 } = {}) {
    this.fetchImpl = fetchImpl ?? ((...args) => fetch(...args))
    this.urls = urls ?? {
      4: process.env.OPENFLARE_CLOUDFLARE_IPS_V4_URL || DEFAULT_IPS_V4_URL,
      6: process.env.OPENFLARE_CLOUDFLARE_IPS_V6_URL || DEFAULT_IPS_V6_URL,
    }
    this.refreshMs = refreshMs ?? refreshMsFromEnv(process.env.OPENFLARE_CLOUDFLARE_IPS_REFRESH_MS)
    this.timeoutMs = timeoutMs
    this.v4 = compileV4(FALLBACK_V4_RANGES)
    this.v6 = compileV6(FALLBACK_V6_RANGES)
    this.lastSyncAt = null
    this.inflight = null
    this.timer = null
  }

  /** True when `ip` (already unmapped) sits inside a known Cloudflare range. */
  isCloudflareIp(ip) {
    if (isIP(ip) === 4) {
      const value = ipv4ToInt(ip)
      return this.v4.some(({ base, mask }) => (value & mask) === (base & mask))
    }
    if (isIP(ip) === 6) {
      const value = ipv6ToBigInt(ip)
      return this.v6.some(({ base, shift }) => value >> shift === base >> shift)
    }
    return false
  }

  async #fetchList(url, version) {
    const response = await this.fetchImpl(url, {
      headers: { accept: 'text/plain' },
      signal: AbortSignal.timeout(this.timeoutMs),
      redirect: 'error',
    })
    if (!response.ok) throw new Error(`HTTP ${response.status} fetching ${url}`)
    const cidrs = parseCidrList(await response.text(), version)
    if (!cidrs) throw new Error(`unusable range list from ${url}`)
    return cidrs
  }

  /**
   * Refresh both families. Each family updates independently: a failure
   * in one leaves that family's previous ranges in place. Concurrent
   * callers share one in-flight refresh. Returns per-family success.
   */
  refresh() {
    if (this.inflight) return this.inflight
    this.inflight = (async () => {
      const result = { v4: false, v6: false }
      try {
        const v4 = await this.#fetchList(this.urls[4], 4).catch(() => null)
        if (v4) {
          this.v4 = compileV4(v4)
          result.v4 = true
        }
        const v6 = await this.#fetchList(this.urls[6], 6).catch(() => null)
        if (v6) {
          this.v6 = compileV6(v6)
          result.v6 = true
        }
        if (result.v4 || result.v6) this.lastSyncAt = Date.now()
        return result
      } finally {
        this.inflight = null
      }
    })()
    return this.inflight
  }

  /** Kick off an initial sync and keep refreshing on the interval.
   *  Returns a stop function. The timer is unref'd so it never keeps
   *  the process alive on its own. */
  start() {
    void this.refresh()
    this.timer = setInterval(() => void this.refresh(), this.refreshMs)
    this.timer.unref?.()
    return () => this.stop()
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}

/** Process-wide cache used by the console server. */
export const cloudflareRanges = new CloudflareRangeCache()

export function isCloudflareIp(ip) {
  return cloudflareRanges.isCloudflareIp(ip)
}

/** Start periodic sync on the shared cache. Called once at server boot. */
export function startCloudflareRangeSync() {
  return cloudflareRanges.start()
}
