/**
 * Internal runtime poll rows.
 *
 * The cell runtime probes every wrapped worker through a platform-only
 * entrypoint on a private socket (`http://of-wu/of/waituntil` for pending
 * `waitUntil` work, `http://of-wu/of/do-usage` for Durable Object usage
 * counters). Those probes run outside tenant traffic, but their outcome
 * rows reach the plane with the same `kind: 'outcome'` as application
 * requests — and often an empty message — so default log listings fill
 * with blank internal chatter that consumers can only tell apart by
 * string-matching the request URL.
 *
 * Rows carrying one of these signals are reclassified to the distinct
 * `internal` kind at ingest, and log queries exclude them by default.
 * A caller that explicitly asks for them (`kind=internal`, or
 * `includeInternal=true`) gets them back with `kind: 'internal'`, so a
 * blank-message row is recognizable without inspecting its text.
 *
 * The host names and paths below are the runtime's probe surface; the
 * host must match too, because a tenant worker may legitimately serve
 * the same paths on its own domain.
 */
export const INTERNAL_LOG_KIND = 'internal'

/** Hosts of the runtime's private probe socket. */
export const INTERNAL_POLL_HOSTS = ['of-wu', 'of-wu-probe'] as const

/** Paths served by the probe entrypoint. */
export const INTERNAL_POLL_PATHS = ['/of/waituntil', '/of/do-usage'] as const

/** Platform entrypoint every probe invocation lands on. */
export const INTERNAL_PROBE_ENTRYPOINT = 'OfWaituntilProbe'

export function isInternalPollUrl(value: unknown): boolean {
  if (typeof value !== 'string' || !value || value.length > 2048) return false
  let url: URL
  try {
    url = new URL(value)
  } catch {
    // ignore: an unparsable URL is never an internal poll, so it stays visible.
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  // `url.hostname` drops any userinfo, so `http://of-wu@tenant.example/…`
  // correctly resolves to the tenant host instead of the probe host.
  const host = url.hostname.toLowerCase()
  if (!(INTERNAL_POLL_HOSTS as readonly string[]).includes(host)) return false
  return (INTERNAL_POLL_PATHS as readonly string[]).includes(url.pathname)
}

export interface InternalPollCandidate {
  kind?: string | null
  message?: string | null
  /** Stored URL column (reads) or absent (writes carry it in `meta`). */
  url?: string | null
  meta?: Record<string, unknown> | null
}

/**
 * Whether a record is a platform poll rather than tenant traffic. Polls
 * arrive as `outcome` rows (the platform tail worker's only probe
 * shape), so the URL/message/entrypoint signals are only trusted on
 * those rows: a tenant `console.log` line that merely mentions a probe
 * URL stays a log line. A captured non-probe entrypoint also settles
 * the question on its own (see the entrypoint gate below).
 */
export function isInternalPollRecord(candidate: InternalPollCandidate | null | undefined): boolean {
  if (!candidate) return false
  const kind = candidate.kind ?? ''
  if (kind === INTERNAL_LOG_KIND) return true
  if (kind !== 'outcome' && kind !== '') return false
  if (candidate.meta?.entrypoint === INTERNAL_PROBE_ENTRYPOINT) return true
  // A known non-probe entrypoint settles it: a tenant worker fetched over
  // a service binding with a probe-shaped URL is application traffic on
  // its own entrypoint, not a platform poll. The URL/message signals
  // below only decide when no entrypoint was captured.
  const entrypoint = candidate.meta?.entrypoint
  if (typeof entrypoint === 'string' && entrypoint) return false
  if (isInternalPollUrl(candidate.url) || isInternalPollUrl(candidate.meta?.url)) return true
  const message = candidate.message ?? ''
  if (message) {
    // Outcome messages are rendered as `<METHOD> <url>`; check each
    // whitespace-separated token so the method prefix cannot hide one.
    for (const token of message.split(/\s+/)) {
      if (isInternalPollUrl(token)) return true
    }
  }
  return false
}

/** The record's kind with poll rows relabelled as internal. */
export function internalPollKind(
  kind: string,
  candidate: Omit<InternalPollCandidate, 'kind'>
): string {
  return isInternalPollRecord({ ...candidate, kind }) ? INTERNAL_LOG_KIND : kind
}
