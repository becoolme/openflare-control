/** Bucketing and axis helpers for the log volume chart. */

export interface LogVolumeBucket {
  startMs: number
  total: number
  levels: Record<string, number>
}
export interface LogVolumeSlot extends LogVolumeBucket {
  endMs: number
  errors: number
}
export interface LogVolumeWindow {
  sinceMs: number
  untilMs: number
  intervalMs: number
}

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const STEPS = [
  SECOND,
  2 * SECOND,
  5 * SECOND,
  10 * SECOND,
  15 * SECOND,
  30 * SECOND,
  MINUTE,
  2 * MINUTE,
  5 * MINUTE,
  10 * MINUTE,
  15 * MINUTE,
  30 * MINUTE,
  HOUR,
  2 * HOUR,
  3 * HOUR,
  6 * HOUR,
  12 * HOUR,
  DAY,
]
/** Enough bars to fill a wide card, few enough to stay readable on a phone. */
const MAX_BARS = 90

/** Smallest round interval that keeps the window within MAX_BARS buckets. */
export function logVolumeInterval(sinceMs: number, untilMs: number): number {
  const span = untilMs - sinceMs
  if (!Number.isFinite(span) || span <= 0) return 5 * MINUTE
  return STEPS.find((step) => span / step <= MAX_BARS) ?? DAY
}

/** The stats API omits empty buckets; put them back so the axis is to scale.
 *  Buckets are epoch-aligned, so the first one can start before `sinceMs`. */
export function logVolumeSlots(
  buckets: readonly LogVolumeBucket[],
  { sinceMs, untilMs, intervalMs }: LogVolumeWindow
): LogVolumeSlot[] {
  if (!(intervalMs > 0) || !(untilMs > sinceMs)) return []
  const byStart = new Map(buckets.map((bucket) => [bucket.startMs, bucket]))
  const slots: LogVolumeSlot[] = []
  for (
    let startMs = Math.floor(sinceMs / intervalMs) * intervalMs;
    startMs < untilMs && slots.length < 2000;
    startMs += intervalMs
  ) {
    const bucket = byStart.get(startMs)
    const total = bucket?.total ?? 0
    slots.push({
      startMs,
      endMs: startMs + intervalMs,
      total,
      levels: bucket?.levels ?? {},
      errors: Math.min(total, bucket?.levels.error ?? 0),
    })
  }
  return slots
}

/** Round axis maximum (1, 2, 4, 6, 10, 20, …): even above 1, so the half-way
 *  gridline is a whole count. */
export function logVolumeAxisMax(peak: number): number {
  if (!Number.isFinite(peak) || peak <= 1) return 1
  for (let scale = 1; ; scale *= 10) {
    const top = [2, 4, 6, 10].find((factor) => factor * scale >= peak)
    if (top) return top * scale
  }
}

/** `[1, 'minute']` for 60 000 ms; units are Intl.NumberFormat unit names. */
export function logVolumeIntervalUnit(
  intervalMs: number
): [number, 'second' | 'minute' | 'hour' | 'day'] {
  if (intervalMs % DAY === 0) return [intervalMs / DAY, 'day']
  if (intervalMs % HOUR === 0) return [intervalMs / HOUR, 'hour']
  if (intervalMs % MINUTE === 0) return [intervalMs / MINUTE, 'minute']
  return [intervalMs / SECOND, 'second']
}
