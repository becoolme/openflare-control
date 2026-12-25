import type { Pool } from 'pg'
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
 * Map metric-alert transitions onto notification events: user-defined rules,
 * cell liveness and host disk threshold crossings. The dedupe key pins one
 * notification per firing episode (startedAt).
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
    if (event.rule === 'disk_full' || event.rule === 'disk_critical') {
      const firing = event.state === 'firing'
      const critical = event.rule === 'disk_critical'
      const ratio = typeof event.detail.ratio === 'number' ? event.detail.ratio : undefined
      const threshold =
        typeof event.detail.threshold === 'number' ? event.detail.threshold : undefined
      const mount = typeof event.detail.mount === 'string' ? event.detail.mount : event.subject
      const percent = (value: number) => `${(value * 100).toFixed(1)}%`
      const reading =
        ratio === undefined
          ? 'usage above its threshold'
          : `${percent(ratio)} used (threshold ${threshold === undefined ? '?' : percent(threshold)})`
      await enqueueNotification(pool, {
        type: 'host.disk',
        teamId: null,
        severity: firing ? (critical ? 'error' : 'warning') : 'info',
        title: firing
          ? critical
            ? `Host disk critically full on ${mount}`
            : `Host disk usage high on ${mount}`
          : `Host disk usage recovered on ${mount}`,
        summary: firing
          ? `${event.subject} on the plane host is ${reading}.`
          : `${event.subject} on the plane host returned below its threshold (${reading}).`,
        data: {
          ...event.detail,
          subject: event.subject,
          mount,
          level: critical ? 'critical' : 'warning',
        },
        dedupeKey: `host.disk:${firing ? 'firing' : 'resolved'}:${event.rule}:${event.subject}:${event.startedAt}`,
      })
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
