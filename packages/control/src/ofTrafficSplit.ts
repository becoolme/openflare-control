/**
 * Gradual/percentage version deployments: one Worker's traffic is split
 * across several of its versions by integer weights summing to 100.
 *
 * The shape is shared by three layers that must never drift apart:
 * the management API (activation request body), the store row
 * (`plane_workers.traffic_split` jsonb) and the signed compute.desired
 * snapshot (`WorkerDesired.trafficSplit`, omitted when unsplit so old
 * cells — `deny_unknown_fields` — keep accepting every snapshot that
 * carries no split).
 */
import { validOfIdentifier } from './ofValidation.js'

/** Upper bound on versions in one weighted set. Cloudflare's gradual
 * deployments UI offers at most a handful of simultaneous versions; a
 * small bound keeps the signed snapshot proportional and the console
 * controls usable. */
export const OF_MAX_TRAFFIC_SPLIT_VERSIONS = 10

/** One weighted member of a traffic split, as accepted by the API and
 * persisted on the worker row. */
export interface OfTrafficSplitEntry {
  readonly versionId: string
  /** Integer percentage of requests routed to this version, 1..100.
   * Percentages across one set must total exactly 100. */
  readonly percentage: number
}

/** Snapshot-wire member: the control plane resolves the artifact digest
 * at publication time so the cell never trusts a client-supplied digest. */
export interface OfTrafficSplitMember extends OfTrafficSplitEntry {
  readonly artifactDigest: string
}

/**
 * Validate one weighted-version set. Returns a human-readable issue or
 * null when the set is well-formed. Shape only — membership in the
 * worker's version rowset is a store-level concern.
 */
export function trafficSplitIssue(entries: unknown): string | null {
  if (!Array.isArray(entries)) return 'versions must be an array'
  if (entries.length === 0) return 'versions must not be empty'
  if (entries.length > OF_MAX_TRAFFIC_SPLIT_VERSIONS)
    return `versions must not exceed ${OF_MAX_TRAFFIC_SPLIT_VERSIONS} entries`
  const seen = new Set<string>()
  let total = 0
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      return 'each version entry must be an object'
    const row = entry as Record<string, unknown>
    if (typeof row.versionId !== 'string' || !validOfIdentifier(row.versionId))
      return 'each version entry requires a valid versionId'
    if (seen.has(row.versionId)) return `duplicate versionId ${row.versionId}`
    seen.add(row.versionId)
    if (
      typeof row.percentage !== 'number' ||
      !Number.isInteger(row.percentage) ||
      row.percentage < 1 ||
      row.percentage > 100
    )
      return 'each percentage must be an integer between 1 and 100'
    total += row.percentage
  }
  if (total !== 100) return `percentages must total 100 (got ${total})`
  return null
}

/**
 * Normalize a validated set for persistence: a single entry at 100% is
 * semantically a plain activation, not a split, and is represented by the
 * absence of a split (null). Entries otherwise persist in input order.
 */
export function normalizeTrafficSplit(
  entries: readonly OfTrafficSplitEntry[]
): readonly OfTrafficSplitEntry[] | null {
  if (entries.length === 1 && entries[0]!.percentage === 100) return null
  return entries.map((entry) => ({ versionId: entry.versionId, percentage: entry.percentage }))
}

/**
 * Parse a persisted (untrusted jsonb) split back into entries, or null
 * when absent/invalid. Write paths validate before storing, so an invalid
 * row means manual database damage; readers must degrade to the primary
 * version rather than trust the shape.
 */
export function parseStoredTrafficSplit(value: unknown): readonly OfTrafficSplitEntry[] | null {
  if (value == null) return null
  if (trafficSplitIssue(value) !== null) return null
  const entries = value as readonly OfTrafficSplitEntry[]
  if (entries.length < 2) return null
  return entries.map((entry) => ({ versionId: entry.versionId, percentage: entry.percentage }))
}
