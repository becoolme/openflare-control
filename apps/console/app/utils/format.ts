/**
 * Compact display formatting for values that can grow large (request
 * counts, CPU milliseconds, bytes). Each `format*` helper returns a short
 * label for the UI; `exact*` returns the full value for a `title` tooltip so
 * the precise number is never lost. Missing values render as an em dash.
 *
 * Formatters follow the reactive console locale: reading the locale inside
 * each function makes callers re-render when the language changes.
 */
import { activeLocale } from '../composables/useI18n'

export type NumericInput = number | bigint | string | null | undefined
export type DateInput = number | string | Date | null | undefined

const DASH = '—'
/** Below this, counts are shown exactly (with grouping) instead of compact. */
const COMPACT_FROM = 10_000

const numberFormatters = new Map<string, Intl.NumberFormat>()
const dateFormatters = new Map<string, Intl.DateTimeFormat>()

function numberFormatter(options?: Intl.NumberFormatOptions): Intl.NumberFormat {
  const locale = activeLocale.value
  const key = locale + ':' + JSON.stringify(options ?? {})
  let formatter = numberFormatters.get(key)
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, options)
    numberFormatters.set(key, formatter)
  }
  return formatter
}

function dateFormatter(options?: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const locale = activeLocale.value
  const key = locale + ':' + JSON.stringify(options ?? {})
  let formatter = dateFormatters.get(key)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, options)
    dateFormatters.set(key, formatter)
  }
  return formatter
}

function toNumber(value: NumericInput): number | null {
  if (value === null || value === undefined || value === '') return null
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : null
}

/** Locale-aware grouped number. Integer strings and bigints keep full precision. */
export function formatNumber(value: NumericInput, options?: Intl.NumberFormatOptions): string {
  const formatter = numberFormatter(options)
  if (typeof value === 'bigint') return formatter.format(value)
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return formatter.format(BigInt(value))
  const n = toNumber(value)
  return n === null ? DASH : formatter.format(n)
}

/** `toLocaleString()`-style default: numeric date plus wall-clock time. */
const DATE_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  second: '2-digit',
}

/** Locale-aware date-time rendering in the browser's local time zone. */
export function formatDate(
  value: DateInput,
  options: Intl.DateTimeFormatOptions = DATE_TIME_OPTIONS
): string {
  if (value === null || value === undefined || value === '') return DASH
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? DASH : dateFormatter(options).format(date)
}

/** Locale-aware date without a time, matching the browser's date-only style. */
export function formatDateOnly(
  value: DateInput,
  options: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'numeric', day: 'numeric' }
): string {
  return formatDate(value, options)
}

/** Locale-aware time of day, matching the browser's time-only style. */
export function formatTime(
  value: DateInput,
  options: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit', second: '2-digit' }
): string {
  return formatDate(value, options)
}

/** Short name of the browser's local time zone, for chart axis captions. */
export function localTimeZoneName(): string {
  const parts = new Intl.DateTimeFormat(activeLocale.value, {
    timeZoneName: 'short',
  }).formatToParts()
  return (
    parts.find((part) => part.type === 'timeZoneName')?.value ??
    Intl.DateTimeFormat().resolvedOptions().timeZone ??
    ''
  )
}

/** Locale-aware value with an Intl unit, for example a narrow `24h` in English or the localized hour unit in zh-CN. */
export function formatUnit(
  value: NumericInput,
  unit: Intl.NumberFormatOptions['unit'],
  options: Omit<Intl.NumberFormatOptions, 'style' | 'unit'> = {}
): string {
  const n = toNumber(value)
  if (n === null || !unit) return DASH
  return numberFormatter({ ...options, style: 'unit', unit }).format(n)
}

/** Exact, grouped rendering; integer strings/bigints keep full precision. */
function exact(value: NumericInput): string | null {
  if (value === null || value === undefined || value === '') return null
  if (!Number.isFinite(Number(value))) return null
  return formatNumber(value)
}

/** `1,234` → `1,234`; `1,389,730` → `1.39M`. */
export function formatCount(value: NumericInput): string {
  const n = toNumber(value)
  if (n === null) return DASH
  return Math.abs(n) < COMPACT_FROM
    ? formatNumber(n, { maximumFractionDigits: 2 })
    : formatNumber(n, { notation: 'compact', maximumSignificantDigits: 3 })
}

/** `1389730` → `1,389,730`; for tooltips next to {@link formatCount}. */
export function exactCount(value: NumericInput): string {
  return exact(value) ?? DASH
}

const DURATION_STEPS: [limit: number, size: number, unit: string][] = [
  [60_000, 1_000, 's'],
  [3_600_000, 60_000, 'min'],
  [86_400_000, 3_600_000, 'h'],
  [Infinity, 86_400_000, 'd'],
]

export type DurationUnit = 'ms' | 's' | 'min' | 'h' | 'd'

const DURATION_UNITS: Record<DurationUnit, Intl.NumberFormatOptions['unit']> = {
  ms: 'millisecond',
  s: 'second',
  min: 'minute',
  h: 'hour',
  d: 'day',
}

function durationPartsRaw(ms: NumericInput): { value: number; unit: DurationUnit } | null {
  const n = toNumber(ms)
  if (n === null) return null
  const abs = Math.abs(n)
  if (abs < 1_000) return { value: n, unit: 'ms' }
  for (const [limit, size, unit] of DURATION_STEPS) {
    // promote when rounding would print e.g. "60.0 s"
    if (abs / size < limit / size - 0.05) return { value: n / size, unit: unit as DurationUnit }
  }
  return null
}

/** Structured form of a compact duration, for callers that localize units. */
export function durationParts(ms: NumericInput): { value: string; unit: DurationUnit } | null {
  const parts = durationPartsRaw(ms)
  if (!parts) return null
  return {
    value:
      parts.unit === 'ms'
        ? formatNumber(parts.value, { maximumFractionDigits: 1 })
        : formatNumber(parts.value, { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
    unit: parts.unit,
  }
}

/** English keeps the console's established compact symbols (`ms`/`s`/`min`/
 *  `h`/`d`); every other locale gets the proper narrow unit from `Intl`,
 *  which renders e.g. 23.2 with the localized minute unit for zh-CN. */
function localizedDuration(
  value: number,
  unit: DurationUnit,
  numberOptions: Intl.NumberFormatOptions,
  enTemplate: (formatted: string) => string
): string {
  if (activeLocale.value === 'en') return enTemplate(formatNumber(value, numberOptions))
  return formatUnit(value, DURATION_UNITS[unit]!, { unitDisplay: 'narrow', ...numberOptions })
}

/** Compact sampling cadence for freshness labels: `30000` → `30s`,
 *  `120000` → `2m` in English, localized narrow units elsewhere. Whole
 *  minutes roll up; anything else rounds to seconds. */
export function formatSampleInterval(ms: number): string {
  return ms >= 60_000 && ms % 60_000 === 0
    ? localizedDuration(ms / 60_000, 'min', { maximumFractionDigits: 0 }, (v) => `${v}m`)
    : localizedDuration(Math.round(ms / 1000), 's', {}, (v) => `${v}s`)
}

/** Milliseconds scaled to ms / s / min / h / d: `1389730` → `23.2 min` in
 *  English, 23.2 with the localized minute unit in zh-CN. */
export function formatDuration(ms: NumericInput): string {
  const parts = durationPartsRaw(ms)
  if (!parts) return DASH
  const numberOptions: Intl.NumberFormatOptions =
    parts.unit === 'ms'
      ? { maximumFractionDigits: 1 }
      : { minimumFractionDigits: 1, maximumFractionDigits: 1 }
  return localizedDuration(parts.value, parts.unit, numberOptions, (v) => `${v} ${parts.unit}`)
}

/** `1389730` → `1,389,730 ms`. */
export function exactDuration(ms: NumericInput): string {
  const n = toNumber(ms)
  return n === null
    ? DASH
    : formatUnit(n, 'millisecond', { unitDisplay: 'short', maximumFractionDigits: 2 })
}

const BYTE_UNITS = ['KiB', 'MiB', 'GiB', 'TiB', 'PiB']

/** Bytes scaled by 1024: `38` → `38 B`, `2048` → `2.0 KiB`, `5e9` → `4.7 GiB`. */
export function formatBytes(bytes: NumericInput): string {
  const n = toNumber(bytes)
  if (n === null) return DASH
  const { value, unit } = scaleBytes(n)
  return `${value} ${unit}`
}

/** `5.7e9` of `8.2e9` → `5.3 / 7.6 GiB`; both units when they differ. */
export function formatBytesOf(used: number, total: number): string {
  const u = scaleBytes(used)
  const t = scaleBytes(total)
  return `${u.unit === t.unit ? u.value : `${u.value} ${u.unit}`} / ${t.value} ${t.unit}`
}

function scaleBytes(n: number): { value: string; unit: string } {
  if (Math.abs(n) < 1024) {
    return { value: formatNumber(n, { maximumFractionDigits: 2 }), unit: 'B' }
  }
  let v = n
  let i = -1
  // promote when rounding would print e.g. "1024.0 KiB"
  while (Math.abs(v) >= 1024 - 0.05 && i < BYTE_UNITS.length - 1) {
    v /= 1024
    i++
  }
  return {
    value: formatNumber(v, { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
    unit: BYTE_UNITS[i]!,
  }
}

/** `2048` → `2,048 bytes`, with the unit pluralized by the active locale. */
export function exactBytes(bytes: NumericInput): string {
  const n = toNumber(bytes)
  return n === null
    ? DASH
    : formatUnit(n, 'byte', { unitDisplay: 'long', maximumFractionDigits: 2 })
}
