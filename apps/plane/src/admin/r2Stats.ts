/** Reuse a bucket scan for a minute; a refresh (or a stale result) rescans. */
export const R2_STATS_TTL_MS = 60_000

export interface R2Aggregate {
  objects: number
  sizeBytes: number
  truncated: boolean
  sampledAtMs: number
}

/** Validate the cell's `R2_STATS` op result before exposing it; a malformed
 * result is treated as "no stats", never rendered as a huge/negative
 * number. A successful op that predates `sampledAtMs` uses its completion
 * time, so caches written by older cells still carry a sample instant. */
export function parseR2Stats(value: unknown, createdAt: unknown): R2Aggregate | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  const { objects, sizeBytes } = v
  const sampledAtMs =
    v.sampledAtMs === undefined && createdAt instanceof Date ? createdAt.getTime() : v.sampledAtMs
  if (typeof objects !== 'number' || !Number.isSafeInteger(objects) || objects < 0) return null
  if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0)
    return null
  if (
    typeof sampledAtMs !== 'number' ||
    !Number.isSafeInteger(sampledAtMs) ||
    sampledAtMs <= 0 ||
    !Number.isFinite(new Date(sampledAtMs).getTime())
  )
    return null
  return { objects, sizeBytes, truncated: v.truncated === true, sampledAtMs }
}
