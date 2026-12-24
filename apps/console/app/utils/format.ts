/**
 * Compact display formatting for values that can grow large (request
 * counts, CPU milliseconds, bytes). Each `format*` helper returns a short
 * label for the UI; `exact*` returns the full value for a `title` tooltip so
 * the precise number is never lost. Missing values render as an em dash.
 *
 * Locale is pinned to en-US so labels are stable across browsers and tests.
 */
export type NumericInput = number | bigint | string | null | undefined

const DASH = '—'
/** Below this, counts are shown exactly (with grouping) instead of compact. */
const COMPACT_FROM = 10_000

const grouped = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })
const compact = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumSignificantDigits: 3,
})
const oneDecimal = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
})
const upToOneDecimal = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 })

function toNumber(value: NumericInput): number | null {
  if (value === null || value === undefined || value === '') return null
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : null
}

/** Exact, grouped rendering; integer strings/bigints keep full precision. */
function exact(value: NumericInput): string | null {
  if (typeof value === 'bigint') return value.toLocaleString('en-US')
  if (typeof value === 'string' && /^-?\d+$/.test(value))
    return BigInt(value).toLocaleString('en-US')
  const n = toNumber(value)
  return n === null ? null : grouped.format(n)
}

/** `1,234` → `1,234`; `1,389,730` → `1.39M`. */
export function formatCount(value: NumericInput): string {
  const n = toNumber(value)
  if (n === null) return DASH
  return Math.abs(n) < COMPACT_FROM ? grouped.format(n) : compact.format(n)
}

/** `1389730` → `1,389,730`; for tooltips next to {@link formatCount}. */
export function exactCount(value: NumericInput): string {
  return exact(value) ?? DASH
}

const DURATION_STEPS: [limit: number, size: number, unit: 's' | 'min' | 'h' | 'd'][] = [
  [60_000, 1_000, 's'],
  [3_600_000, 60_000, 'min'],
  [86_400_000, 3_600_000, 'h'],
  [Infinity, 86_400_000, 'd'],
]

export type DurationUnit = 'ms' | 's' | 'min' | 'h' | 'd'
export type DurationUnits = Record<DurationUnit, string>
export const DEFAULT_DURATION_UNITS: DurationUnits = {
  ms: 'ms',
  s: 's',
  min: 'min',
  h: 'h',
  d: 'd',
}

export type ByteUnit = 'B' | 'KiB' | 'MiB' | 'GiB' | 'TiB' | 'PiB'
export interface ByteUnits extends Record<ByteUnit, string> {
  byteOne: string
  byteMany: string
}
export const DEFAULT_BYTE_UNITS: ByteUnits = {
  B: 'B',
  KiB: 'KiB',
  MiB: 'MiB',
  GiB: 'GiB',
  TiB: 'TiB',
  PiB: 'PiB',
  byteOne: 'byte',
  byteMany: 'bytes',
}

export interface SampleUnits {
  second: string
  minute: string
}
export const DEFAULT_SAMPLE_UNITS: SampleUnits = { second: 's', minute: 'm' }

/** Structured form of a compact duration, for callers that localize units. */
export function durationParts(ms: NumericInput): { value: string; unit: DurationUnit } | null {
  const n = toNumber(ms)
  if (n === null) return null
  const abs = Math.abs(n)
  if (abs < 1_000) return { value: upToOneDecimal.format(n), unit: 'ms' }
  for (const [limit, size, unit] of DURATION_STEPS) {
    // promote when rounding would print e.g. "60.0 s"
    if (abs / size < limit / size - 0.05)
      return { value: oneDecimal.format(n / size), unit: unit as DurationUnit }
  }
  return null
}

/** Compact sampling cadence for freshness labels: `30000` → `30s`,
 *  `120000` → `2m`. Whole minutes roll up; anything else rounds to seconds. */
export function formatSampleInterval(
  ms: number,
  units: SampleUnits = DEFAULT_SAMPLE_UNITS
): string {
  return ms >= 60_000 && ms % 60_000 === 0
    ? `${ms / 60_000}${units.minute}`
    : `${Math.round(ms / 1000)}${units.second}`
}

/** Milliseconds scaled to ms / s / min / h / d: `1389730` → `23.2 min`. */
export function formatDuration(
  ms: NumericInput,
  units: DurationUnits = DEFAULT_DURATION_UNITS
): string {
  const parts = durationParts(ms)
  return parts ? `${parts.value} ${units[parts.unit]}` : DASH
}

/** `1389730` → `1,389,730 ms`. */
export function exactDuration(
  ms: NumericInput,
  units: DurationUnits = DEFAULT_DURATION_UNITS
): string {
  const e = exact(ms)
  return e === null ? DASH : e + ' ' + units.ms
}

const BYTE_UNITS: ByteUnit[] = ['KiB', 'MiB', 'GiB', 'TiB', 'PiB']

/** Bytes scaled by 1024: `38` → `38 B`, `2048` → `2.0 KiB`, `5e9` → `4.7 GiB`. */
export function formatBytes(bytes: NumericInput, units: ByteUnits = DEFAULT_BYTE_UNITS): string {
  const n = toNumber(bytes)
  if (n === null) return DASH
  if (Math.abs(n) < 1024) return grouped.format(n) + ' ' + units.B
  let v = n
  let i = -1
  // promote when rounding would print e.g. "1024.0 KiB"
  while (Math.abs(v) >= 1024 - 0.05 && i < BYTE_UNITS.length - 1) {
    v /= 1024
    i++
  }
  return oneDecimal.format(v) + ' ' + units[BYTE_UNITS[i]!]
}

/** `2048` → `2,048 bytes`. */
export function exactBytes(bytes: NumericInput, units: ByteUnits = DEFAULT_BYTE_UNITS): string {
  const e = exact(bytes)
  return e === null ? DASH : e + ' ' + (e === '1' ? units.byteOne : units.byteMany)
}
