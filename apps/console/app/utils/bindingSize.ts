import { exactBytes, formatBytes } from './format'

/** A storage observation for one binding, as returned by the Plane. */
export interface BindingSizeInfo {
  bytes: number
  sampledAt: string | null
}

/** Human-readable size, or an em dash when no observation exists. */
export function bindingSizeLabel(size: BindingSizeInfo | null | undefined): string {
  return formatBytes(size?.bytes)
}

/** Tooltip with the exact byte count and, when known, the observation time. */
export function bindingSizeTitle(size: BindingSizeInfo | null | undefined): string | undefined {
  if (!size) return undefined
  const exact = exactBytes(size.bytes)
  if (!size.sampledAt) return exact
  const sampled = new Date(size.sampledAt)
  if (!Number.isFinite(sampled.getTime())) return exact
  return `${exact} · sampled ${sampled.toISOString()}`
}
