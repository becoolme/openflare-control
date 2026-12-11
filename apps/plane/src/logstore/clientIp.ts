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
