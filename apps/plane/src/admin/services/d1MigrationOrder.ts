/**
 * Cloudflare-compatible D1 migration path ordering.
 *
 * The runtime discovery comparator treats the leading ASCII-digit run of each
 * path segment as an arbitrary-precision integer: zero padding is stripped and
 * magnitudes compare by (digit length, digits). Numerically equal prefixes then
 * fall back to lexicographic comparison of the complete segment, numbered
 * segments sort before unnumbered ones, and parent paths sort before their
 * children. Keep this in lockstep with `compare_migration_paths` in the
 * runtime (`vrt-local/src/project_cfg.rs`).
 */

type LeadingMigrationNumber = {
  negative: boolean
  magnitude: string
}

// Rust's `trim_start` uses the Unicode White_Space property. JavaScript's
// `trimStart` differs at the edges (notably U+FEFF), so keep the exact class
// explicit rather than widening what counts as a numeric migration prefix.
function isRustWhitespace(codePoint: number): boolean {
  return (
    (codePoint >= 0x0009 && codePoint <= 0x000d) ||
    codePoint === 0x0020 ||
    codePoint === 0x0085 ||
    codePoint === 0x00a0 ||
    codePoint === 0x1680 ||
    (codePoint >= 0x2000 && codePoint <= 0x200a) ||
    codePoint === 0x2028 ||
    codePoint === 0x2029 ||
    codePoint === 0x202f ||
    codePoint === 0x205f ||
    codePoint === 0x3000
  )
}

function trimRustWhitespaceStart(value: string): string {
  let index = 0
  for (const char of value) {
    if (!isRustWhitespace(char.codePointAt(0) ?? 0)) break
    index += char.length
  }
  return value.slice(index)
}

function leadingMigrationNumber(segment: string): LeadingMigrationNumber | null {
  const trimmed = trimRustWhitespaceStart(segment)
  let negative = false
  let rest = trimmed
  if (rest.startsWith('-')) {
    negative = true
    rest = rest.slice(1)
  } else if (rest.startsWith('+')) {
    rest = rest.slice(1)
  }
  const digits = /^[0-9]+/.exec(rest)?.[0]
  if (!digits) return null
  const magnitude = digits.replace(/^0+/, '') || '0'
  return { negative, magnitude }
}

// Rust orders strings by their UTF-8 bytes. For valid Unicode text that order
// is identical to Unicode code-point order; comparing code points here avoids
// JavaScript's UTF-16 ordering edge cases for non-ASCII migration names.
function compareLexicographic(a: string, b: string): number {
  if (a === b) return 0
  const aChars = Array.from(a)
  const bChars = Array.from(b)
  const shared = Math.min(aChars.length, bChars.length)
  for (let i = 0; i < shared; i += 1) {
    const aChar = aChars[i]
    const bChar = bChars[i]
    if (aChar === undefined || bChar === undefined || aChar === bChar) continue
    const aPoint = aChar.codePointAt(0) ?? 0
    const bPoint = bChar.codePointAt(0) ?? 0
    return aPoint < bPoint ? -1 : 1
  }
  if (aChars.length === bChars.length) return 0
  return aChars.length < bChars.length ? -1 : 1
}

function compareMagnitudes(a: string, b: string): number {
  // Both inputs are zero-stripped ASCII digit strings, so longer is larger;
  // equal lengths order lexicographically. This is exact at any width and
  // never passes through a float or fixed-width integer.
  if (a.length !== b.length) return a.length < b.length ? -1 : 1
  return compareLexicographic(a, b)
}

function compareSegments(a: string, b: string): number {
  const aNumber = leadingMigrationNumber(a)
  const bNumber = leadingMigrationNumber(b)
  if (aNumber && bNumber) {
    if (aNumber.negative !== bNumber.negative) return aNumber.negative ? -1 : 1
    const magnitude = compareMagnitudes(aNumber.magnitude, bNumber.magnitude)
    const cmp = aNumber.negative ? -magnitude : magnitude
    if (cmp !== 0) return cmp
  } else if (aNumber) {
    return -1
  } else if (bNumber) {
    return 1
  }
  return compareLexicographic(a, b)
}

/** Compare two migration paths using the runtime's numeric-aware ordering. */
export function compareD1MigrationPaths(a: string, b: string): number {
  const aSegments = a.split('/')
  const bSegments = b.split('/')
  const shared = Math.min(aSegments.length, bSegments.length)
  for (let i = 0; i < shared; i += 1) {
    const cmp = compareSegments(aSegments[i] ?? '', bSegments[i] ?? '')
    if (cmp !== 0) return cmp
  }
  if (aSegments.length === bSegments.length) return 0
  return aSegments.length < bSegments.length ? -1 : 1
}

/** Return ledger rows in canonical migration order without mutating the input. */
export function orderD1MigrationRows<T extends Record<string, unknown>>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => compareD1MigrationPaths(String(a.name), String(b.name)))
}
