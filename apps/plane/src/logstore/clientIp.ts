import { isIP } from 'node:net'
import type { ClientIpMode } from './types.js'

function parseIPv6(input: string): number[] | null {
  let value = input.toLowerCase()
  const zone = value.indexOf('%')
  if (zone >= 0) value = value.slice(0, zone)
  const v4 = value.match(/^(.*):(\d+\.\d+\.\d+\.\d+)$/)
  let embedded: number[] = []
  if (v4) {
    const parts = v4[2]!.split('.').map(Number)
    if (parts.some((part) => part < 0 || part > 255)) return null
    embedded = [((parts[0]! << 8) | parts[1]!) >>> 0, ((parts[2]! << 8) | parts[3]!) >>> 0]
    value = v4[1]!
  }
  const sides = value.split('::')
  if (sides.length > 2) return null
  const read = (part: string) =>
    part
      .split(':')
      .filter(Boolean)
      .map((piece) => {
        if (!/^[0-9a-f]{1,4}$/.test(piece)) return Number.NaN
        return Number.parseInt(piece, 16)
      })
  const left = read(sides[0] ?? '')
  const right = sides.length === 2 ? read(sides[1] ?? '') : []
  if ([...left, ...right].some(Number.isNaN)) return null
  const missing = 8 - embedded.length - left.length - right.length
  if (missing < 0 || (sides.length === 1 && missing !== 0) || (sides.length === 2 && missing < 1))
    return null
  return [...left, ...Array(Math.max(0, missing)).fill(0), ...right, ...embedded].slice(0, 8)
}

/** Apply the instance client-IP privacy mode before a row reaches disk. */
export function applyClientIpMode(value: string | null, mode: ClientIpMode): string | null {
  if (!value || mode === 'off') return null
  const ip = value.trim()
  if (mode === 'full') return isIP(ip) ? ip.slice(0, 64) : null
  if (isIP(ip) === 4) {
    const parts = ip.split('.').map(Number)
    return `${parts[0]}.${parts[1]}.${parts[2]}.0`
  }
  if (isIP(ip) === 6) {
    const hextets = parseIPv6(ip)
    if (!hextets) return null
    return `${hextets[0]!.toString(16)}:${hextets[1]!.toString(16)}:${hextets[2]!.toString(16)}::`
  }
  return null
}

/** The forwarding headers whose values are end-user IP addresses. They are
 * on the meta header allowlist for operational value, but in any privacy
 * mode other than `full` they must not carry a raw IP to disk. */
const IP_VALUED_HEADERS = ['cf-connecting-ip', 'x-real-ip'] as const

/** One x-forwarded-for chain hop after the privacy mode: valid IPs are
 * truncated or dropped by the mode; segments that are not IPs at all carry
 * no address privacy value, only chain structure, and are kept verbatim. */
function sanitizeChainHop(segment: string, mode: ClientIpMode): string | null {
  const trimmed = segment.trim()
  if (!trimmed) return null
  if (!isIP(trimmed)) return trimmed.slice(0, 64)
  return applyClientIpMode(trimmed, mode)
}

/**
 * The privacy mode applied to the meta object itself. The dedicated
 * client_ip column is already mode-applied at extraction, but the same
 * addresses reach the serialized meta JSON verbatim — as `meta.clientIp`
 * and inside the allowlisted forwarding headers — and from there the log
 * API and the SSE tail, bypassing the control entirely. `full` keeps the
 * object unchanged; `truncate` rewrites every IP to its truncated form;
 * `off` removes them. Returns a copy — the caller's record is never
 * mutated — so the unsanitized input cannot leak into either consumer.
 */
export function sanitizeMetaClientIp(
  meta: Record<string, unknown> | null,
  mode: ClientIpMode
): Record<string, unknown> | null {
  if (!meta || mode === 'full') return meta
  const out: Record<string, unknown> = { ...meta }
  if (typeof out.clientIp === 'string') {
    const applied = applyClientIpMode(out.clientIp, mode)
    if (applied === null) delete out.clientIp
    else out.clientIp = applied
  }
  if (out.headers && typeof out.headers === 'object' && !Array.isArray(out.headers)) {
    const headers = { ...(out.headers as Record<string, unknown>) }
    for (const name of IP_VALUED_HEADERS) {
      const value = headers[name]
      if (typeof value !== 'string') continue
      const applied = applyClientIpMode(value, mode)
      if (applied === null) delete headers[name]
      else headers[name] = applied
    }
    const chain = headers['x-forwarded-for']
    if (typeof chain === 'string') {
      const hops = chain
        .split(',')
        .map((hop) => sanitizeChainHop(hop, mode))
        .filter((hop): hop is string => hop !== null)
      if (hops.length === 0) delete headers['x-forwarded-for']
      else headers['x-forwarded-for'] = hops.join(', ')
    }
    out.headers = headers
  }
  return out
}
