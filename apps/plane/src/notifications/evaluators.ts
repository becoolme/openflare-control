import type { Pool } from 'pg'
import type { NotificationEventInput } from './events.js'
import { enqueueNotification } from './outbox.js'

/**
 * Periodic producers for state-based events. Each check is idempotent: the
 * dedupe key names the condition instance (hostname + certificate expiry,
 * team + metric + month + level), so re-running the check every few minutes
 * enqueues a given notification at most once per channel.
 */

export const DEFAULT_CERT_EXPIRY_WARN_DAYS = 14

export async function checkCertificateExpiry(
  pool: Pick<Pool, 'query'>,
  warnDays = DEFAULT_CERT_EXPIRY_WARN_DAYS,
  now = new Date()
): Promise<number> {
  const { rows } = await pool.query<{
    id: string
    hostname: string
    team_id: string
    worker_name: string
    cert_expires_at: Date
  }>(
    `select h.id, h.hostname, w.team_id, w.name as worker_name, h.cert_expires_at
       from plane_hostnames h join plane_workers w on w.id = h.worker_id
      where h.kind = 'CUSTOM' and h.status = 'VERIFIED' and h.route_enabled
        and h.tls_status = 'ACTIVE' and h.cert_expires_at is not null
        and h.cert_expires_at > $1
        and h.cert_expires_at <= $1 + make_interval(days => $2::int)`,
    [now, warnDays]
  )
  let enqueued = 0
  for (const row of rows) {
    const expires = new Date(row.cert_expires_at)
    const daysLeft = Math.max(0, Math.floor((expires.getTime() - now.getTime()) / 86_400_000))
    enqueued += await enqueueNotification(pool, {
      type: 'cert.expiring',
      teamId: row.team_id,
      title: `Certificate for ${row.hostname} expires in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`,
      summary:
        `The certificate served for ${row.hostname} expires at ${expires.toISOString()}. ` +
        'Automatic renewal normally replaces it well before this; check the edge ACME logs and DNS if it does not.',
      data: {
        hostname: row.hostname,
        worker: row.worker_name,
        certExpiresAt: expires.toISOString(),
        daysLeft,
      },
      dedupeKey: `cert.expiring:${row.id}:${expires.toISOString()}`,
    })
  }
  return enqueued
}

/** Minimal shape of metrics/alerts AlertEvent (kept structural to avoid a cycle). */
export interface AlertTransition {
  rule: string
  subject: string
  state: 'firing' | 'resolved'
  startedAt: number
  detail: Record<string, unknown>
  teamId?: string | null
}

/**
 * Map metric-alert transitions onto notification events: user rules, cell
 * liveness and the host disk (warning and critical) and memory rules. Container memory stays on the
 * alerts page (it is per team workload, not an operator page).
 * The dedupe key pins one notification per firing episode (startedAt).
 */
export function alertNotifier(pool: Pick<Pool, 'query'>) {
  return async (event: AlertTransition): Promise<void> => {
    if (event.rule.startsWith('user:')) {
      const firing = event.state === 'firing'
      const ruleName =
        typeof event.detail.ruleName === 'string' ? event.detail.ruleName : 'Alert rule'
      const value = typeof event.detail.value === 'number' ? event.detail.value : undefined
      const comparison = event.detail.comparison === 'lt' ? '<' : '>'
      const threshold = typeof event.detail.threshold === 'number' ? event.detail.threshold : '?'
      await enqueueNotification(pool, {
        type: firing ? 'alert.firing' : 'alert.resolved',
        teamId: event.teamId ?? null,
        title: firing ? `${ruleName} is firing` : `${ruleName} resolved`,
        summary: firing
          ? `${ruleName}: ${event.subject} reads ${value ?? '?'} (${comparison} ${threshold}).`
          : `${ruleName}: ${event.subject} is back within its threshold.`,
        data: { ...event.detail, subject: event.subject },
        dedupeKey: `${firing ? 'alert.firing' : 'alert.resolved'}:${event.rule}:${event.subject}:${event.startedAt}`,
      })
      return
    }
    if (event.rule === 'disk_full' || event.rule === 'disk_critical' || event.rule === 'mem_low') {
      await enqueueNotification(pool, hostAlertNotification(event))
      return
    }
    if (event.rule !== 'cell_silent') return
    const cell = typeof event.detail.cell === 'string' ? event.detail.cell : event.subject
    const firing = event.state === 'firing'
    const since = new Date(event.startedAt).toISOString()
    await enqueueNotification(pool, {
      type: firing ? 'cell.offline' : 'cell.recovered',
      teamId: null,
      title: firing ? `Cell ${cell} stopped reporting` : `Cell ${cell} is reporting again`,
      summary: firing
        ? `Cell ${cell} has not sent a report since ${since}. Workers on it may be unreachable or running stale configuration.`
        : `Cell ${cell} resumed reporting (silent since ${since}).`,
      data: { ...event.detail, cell, since },
      dedupeKey: `${firing ? 'cell.offline' : 'cell.recovered'}:${cell}:${event.startedAt}`,
    })
  }
}

function percent(value: unknown): string | null {
  return typeof value === 'number' && Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : null
}

/** Notification for a `disk_full`, `disk_critical` or `mem_low` transition.
 *  Both disk tiers share the host.disk_* events: `disk_full` (warning tier,
 *  default 85%) fires at warning severity, `disk_critical` (default 95%) at
 *  error severity, and `data.level` names the tier. `detail` carries
 *  `node`, optional `cell`/`mount`, `threshold`, `forMs` and the last `ratio`
 *  (disk: used fraction; memory: available fraction). */
function hostAlertNotification(event: AlertTransition): NotificationEventInput {
  const critical = event.rule === 'disk_critical'
  const disk = event.rule === 'disk_full' || critical
  const firing = event.state === 'firing'
  const d = event.detail
  const node = typeof d.node === 'string' && d.node ? d.node : event.subject
  const cell = typeof d.cell === 'string' && d.cell && d.cell !== node ? d.cell : null
  const host = cell ? `${cell}/${node}` : node
  const mount = typeof d.mount === 'string' ? d.mount : null
  const ratio = percent(d.ratio)
  const threshold = percent(d.threshold)
  const minutes =
    typeof d.forMs === 'number' && Number.isFinite(d.forMs) ? Math.round(d.forMs / 60_000) : null
  const type = disk
    ? firing
      ? 'host.disk_full'
      : 'host.disk_recovered'
    : firing
      ? 'host.memory_low'
      : 'host.memory_recovered'
  const what = disk ? `Disk ${mount ?? '/'} on ${host}` : `Memory on ${host}`
  const title = firing
    ? disk
      ? critical
        ? `${what} is critically full`
        : `${what} is almost full`
      : `${what} is running low`
    : `${what} recovered`
  const reading = ratio ? (disk ? `${ratio} used` : `${ratio} available`) : null
  const limit = threshold
    ? disk
      ? `above ${threshold} used${minutes ? ` for ${minutes} min` : ''}`
      : `below ${threshold} available${minutes ? ` for ${minutes} min` : ''}`
    : null
  const summary = firing
    ? `${what} has stayed ${limit ?? 'past its alert threshold'}${reading ? ` (now ${reading})` : ''}. ` +
      (disk
        ? 'When it fills, databases and Durable Objects on this host stop accepting writes; free space before that happens.'
        : 'Processes on this host may be killed by the kernel when memory runs out.')
    : `${what} is back within its threshold${reading ? ` (now ${reading})` : ''}.`
  return {
    type,
    teamId: null,
    ...(disk ? { severity: firing ? (critical ? 'error' : 'warning') : 'info' } : {}),
    title,
    summary,
    data: {
      ...d,
      subject: event.subject,
      host,
      since: new Date(event.startedAt).toISOString(),
      ...(disk ? { level: critical ? 'critical' : 'warning' } : {}),
    },
    dedupeKey: critical
      ? `${type}:critical:${event.subject}:${event.startedAt}`
      : `${type}:${event.subject}:${event.startedAt}`,
  }
}

export type QuotaLevel = 80 | 100

/** Highest threshold reached, or null. Integer math (BigInt) — usage can exceed 2^53. */
export function quotaLevel(used: bigint, limit: bigint): QuotaLevel | null {
  if (limit <= 0n) return used > 0n ? 100 : null
  if (used >= limit) return 100
  if (used * 5n >= limit * 4n) return 80
  return null
}

export async function checkQuotaThresholds(
  pool: Pick<Pool, 'query'>,
  now = new Date()
): Promise<number> {
  const month = now.toISOString().slice(0, 7)
  const start = new Date(`${month}-01T00:00:00.000Z`)
  const { rows } = await pool.query<{
    team_id: string
    requests_month: string
    cpu_ms_month: string
    requests: string | null
    cpu_ms: string | null
  }>(
    `with q as (
       select t.team_id, greatest(t.created_at, $1::timestamptz) as since,
              q.requests_month, q.cpu_ms_month
         from plane_teams t join plane_team_quotas q using (team_id)
     )
     select q.team_id, q.requests_month::text, q.cpu_ms_month::text,
       (select sum(r.requests)::text
          from plane_meter_usage_rollups r
         where r.team_id = q.team_id
           and r.bucket_start >= date_trunc('minute', q.since at time zone 'UTC') at time zone 'UTC'
           and r.bucket_start <= $2) as requests,
       (select round(sum(a.cpu_ms))::text
          from plane_team_cpu_usage a
         where a.team_id = q.team_id and a.sampled_at >= q.since and a.sampled_at <= $2) as cpu_ms
     from q`,
    [start, now]
  )
  let enqueued = 0
  for (const row of rows) {
    const metrics: Array<[string, string, string | null, string]> = [
      ['requests', 'requests', row.requests, row.requests_month],
      ['cpuMs', 'CPU milliseconds', row.cpu_ms, row.cpu_ms_month],
    ]
    for (const [metric, label, usedText, limitText] of metrics) {
      if (usedText === null) continue
      const used = BigInt(usedText.split('.')[0] ?? '0')
      const limit = BigInt(limitText)
      const level = quotaLevel(used, limit)
      if (level === null) continue
      enqueued += await enqueueNotification(pool, {
        type: 'quota.threshold',
        teamId: row.team_id,
        severity: level === 100 ? 'error' : 'warning',
        title:
          level === 100
            ? `Team ${row.team_id} reached its monthly ${label} quota`
            : `Team ${row.team_id} used 80% of its monthly ${label} quota`,
        summary: `${label}: ${used.toString()} of ${limit.toString()} used in ${month} (UTC).`,
        data: { metric, month, level, used: used.toString(), limit: limit.toString() },
        dedupeKey: `quota:${row.team_id}:${metric}:${month}:${level}`,
      })
    }
  }
  return enqueued
}
