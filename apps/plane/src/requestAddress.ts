/**
 * The limiter's name for a client address.
 *
 * IPv6 clients are grouped by their /64: one end site usually holds a whole
 * /64, so per-address keys would be free to rotate. IPv4-mapped IPv6 is the
 * IPv4 address. Shared by every per-address limiter (sign-in, ingress).
 */
import { isIP } from 'node:net'

/** Expand an IPv6 address to its eight 16-bit groups, or null. */
function ipv6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase()
  const v4 = text.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/)
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number]
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const groups = (part: string | undefined) =>
    part ? part.split(':').map((group) => parseInt(group, 16)) : []
  const head = groups(halves[0])
  const tail = groups(halves[1])
  const fill = 8 - head.length - tail.length
  if (halves.length === 1 ? fill !== 0 : fill < 0) return null
  const all = [...head, ...new Array<number>(fill).fill(0), ...tail]
  return all.some((group) => !Number.isInteger(group) || group < 0 || group > 0xffff) ? null : all
}

export function limiterAddress(ip: string): string {
  const bare = ip.split('%')[0]!
  if (isIP(bare) !== 6) return ip
  const groups = ipv6Groups(bare)
  if (!groups) return ip
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff].join('.')
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(':')}::/64`
}
