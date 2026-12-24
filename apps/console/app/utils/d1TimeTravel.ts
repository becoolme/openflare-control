/** D1 Time Travel types and pure helpers.
 *
 *  Semantics the UI is built around (of-sql `time_travel.rs`):
 *  - a restore resolves the target to a commit — `{atMs}` against the persisted
 *    commit timeline, `{bookmark}` exactly — then republishes that historical
 *    image as a NEW commit at `previousLsn + 1` under a fresh epoch. Queries
 *    stop seeing every write after the target; the pre-restore head stays
 *    addressable through `previousBookmark` (the undo path) as long as its
 *    segments are retained.
 *  - a dry run only resolves and reports — it never touches the database. Its
 *    `previousBookmark` is the current head bookmark, which makes a dry run
 *    aimed at "now" the only read path for the current bookmark. */

/** Restore target as the plane accepted it (zod-strict at enqueue). */
export interface TimeTravelPayload {
  atMs?: number
  bookmark?: string
  dryRun?: boolean
}

/** Cell-reported outcome of one TIME_TRAVEL op (of-sql, camelCase). */
export interface TimeTravelOutcome {
  databaseId: string
  /** Requested time when the target was time-based; null for bookmark targets. */
  targetMs: number | null
  resolvedEpoch: number
  resolvedLsn: number
  /** Wall clock of the resolved commit — the exact point the database returns to. */
  resolvedAtMs: number
  snapshotLsn: number | null
  segmentsReplayed: number
  previousEpoch: number
  previousLsn: number
  newEpoch: number
  newLsn: number
  /** Signed position of the pre-restore head — restoring to it undoes the restore. */
  previousBookmark: string | null
  /** Signed position of the restored head; null on dry runs. */
  newBookmark: string | null
  dryRun: boolean
}

/** One row of the database ops ledger as the console consumes it. */
export interface TimeTravelOp {
  id: string
  seq: number
  kind: string
  status: string
  result?: unknown
  error?: string | null
  createdAt?: string | null
  expiresAt?: string | null
  /** Present only for TIME_TRAVEL ops (server exposes target metadata only). */
  payload?: unknown
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** ECMAScript Date range: `new Date(ms)` throws for |ms| beyond ±8.64e15.
 *  Timestamps reaching the console travel through peers the plane cannot
 *  fully vouch for (a cell reports outcome fields), and ops stored before
 *  the plane-side cap still exist — so ms-of-epoch fields are range-checked
 *  here too instead of trusting any finite number. */
export const DATE_RANGE_MS = 8640000000000000
const inDateRange = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= DATE_RANGE_MS ? v : null

/** Tolerant parse of a cell-reported outcome; null when the shape is not an outcome. */
export function parseTimeTravelOutcome(result: unknown): TimeTravelOutcome | null {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null
  const r = result as Record<string, unknown>
  const resolvedLsn = num(r.resolvedLsn)
  // A resolvedAtMs outside the Date range cannot be rendered at all, so the
  // outcome is corrupt as a whole rather than merely missing an annotation.
  const resolvedAtMs = inDateRange(r.resolvedAtMs)
  const previousLsn = num(r.previousLsn)
  if (resolvedLsn === null || resolvedAtMs === null || previousLsn === null) return null
  return {
    databaseId: typeof r.databaseId === 'string' ? r.databaseId : '',
    targetMs: inDateRange(r.targetMs),
    resolvedEpoch: num(r.resolvedEpoch) ?? 0,
    resolvedLsn,
    resolvedAtMs,
    snapshotLsn: num(r.snapshotLsn),
    segmentsReplayed: num(r.segmentsReplayed) ?? 0,
    previousEpoch: num(r.previousEpoch) ?? 0,
    previousLsn,
    newEpoch: num(r.newEpoch) ?? 0,
    newLsn: num(r.newLsn) ?? 0,
    previousBookmark: typeof r.previousBookmark === 'string' ? r.previousBookmark : null,
    newBookmark: typeof r.newBookmark === 'string' ? r.newBookmark : null,
    dryRun: r.dryRun === true,
  }
}

/** Tolerant parse of the enqueue payload the plane exposes for TIME_TRAVEL ops. */
export function parseTimeTravelPayload(payload: unknown): TimeTravelPayload | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const p = payload as Record<string, unknown>
  const out: TimeTravelPayload = {}
  const atMs = inDateRange(p.atMs)
  if (atMs !== null) out.atMs = atMs
  if (typeof p.bookmark === 'string') out.bookmark = p.bookmark
  if (typeof p.dryRun === 'boolean') out.dryRun = p.dryRun
  return out
}

/** Commits a restore to the outcome's target would discard from the visible
 *  database: everything written after the resolved commit. Zero means the
 *  target IS the current head — the restore rewrites the same content. */
export function discardedCommits(outcome: TimeTravelOutcome): number {
  return Math.max(0, outcome.previousLsn - outcome.resolvedLsn)
}

/** `1700000000000` → `2023-11-14 22:13:20 UTC` — pinned, locale-independent. */
export function formatUtcMs(ms: number): string {
  // Out-of-range input renders as the same dash an absent value does: throwing
  // here would take the whole history view down for every console user.
  if (!Number.isFinite(ms) || Math.abs(ms) > DATE_RANGE_MS) return '—'
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + ' UTC'
}

/** Browser-local rendering for the "and locally" hint next to UTC instants;
 *  pass the console locale so month names follow the active language. */
export function formatLocalMs(ms: number, locale = 'en-US'): string {
  if (!Number.isFinite(ms) || Math.abs(ms) > DATE_RANGE_MS) return '—'
  return new Date(ms).toLocaleString(locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

/** Bookmarks are `{epoch:016x}-{lsn:016x}-{hmac16hex}` (50 chars) — truncating
 *  the middle keeps epoch/lsn legible while the copy button carries the original. */
export function truncateBookmark(bookmark: string, keep = 14): string {
  if (bookmark.length <= keep * 2 + 1) return bookmark
  return `${bookmark.slice(0, keep)}…${bookmark.slice(-keep)}`
}

/** One-line target description for the restore history: the requested input,
 *  not the resolution (payloads of pending/failed ops are all there is). */
export function targetText(payload: TimeTravelPayload | null): string {
  if (!payload) return '—'
  if (payload.atMs !== undefined) return formatUtcMs(payload.atMs)
  if (payload.bookmark) return truncateBookmark(payload.bookmark)
  return '—'
}

/** Milliseconds parsed from a UTC-pinned `datetime-local` value, or null when
 *  empty/unparseable. The console treats datetime inputs as UTC everywhere
 *  (same convention as the logs pages). */
export function parseUtcDatetimeLocal(value: string): number | null {
  if (!value) return null
  const ms = Date.parse(value.endsWith('Z') ? value : value + 'Z')
  return Number.isFinite(ms) ? ms : null
}

/** Inverse of {@link parseUtcDatetimeLocal} for prefill/test convenience. */
export function toUtcDatetimeLocal(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19)
}
