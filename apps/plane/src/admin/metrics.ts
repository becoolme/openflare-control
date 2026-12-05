import type { Hono } from 'hono'
import { z } from 'zod'
import { VrtControlError } from 'openflare-control'
import type { Series, SeriesPoint } from '../metrics/types.js'
import { type AdminDeps, isAdminToken, parse } from './context.js'
import { teamRole } from './members.js'
import { pgAlertStateStore } from '../metrics/alerts.js'

const DAY_MS = 86_400_000
const MAX_SPAN_MS = 365 * DAY_MS

const hostQuery = z.object({
  node: z.string().min(1).max(128).optional(),
  from: z.coerce.number().int().nonnegative().safe().optional(),
  to: z.coerce.number().int().nonnegative().safe().optional(),
  step: z.coerce.number().int().min(1000).safe().optional(),
})

const alertsQuery = z.object({ state: z.enum(['firing', 'all']).default('firing') })

const byKey = (s: Series) =>
  `${s.labels.cell ?? ''}\u0000${s.labels.node ?? ''}\u0000${s.labels.mount ?? ''}`

/** `1 - numerator / total`, null wherever either side is missing. */
function ratioSeries(
  metric: string,
  total: Series,
  other: Series | undefined,
  used: (total: number, other: number) => number
): Series {
  const otherAt = new Map(other?.points.map((p) => [p.t, p.v]))
  const points = total.points.map((p): SeriesPoint => {
    const o = otherAt.get(p.t)
    if (p.v === null || o === null || o === undefined || p.v <= 0) return { t: p.t, v: null }
    return { t: p.t, v: Math.min(1, Math.max(0, used(p.v, o))) }
  })
  return { metric, labels: total.labels, points }
}

export function registerMetricsRoutes(app: Hono, deps: AdminDeps): void {
  // Platform-admin surface: a scoped key or member session is authenticated by
  // the /api/v1/* middleware and then refused here.
  app.use('/api/v1/metrics/host', async (c, next) => {
    const header = c.req.header('authorization') ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (!isAdminToken(token, deps.adminToken ?? '')) {
      throw new VrtControlError(
        403,
        'Host metrics require the master admin token',
        'VRT_METRICS_HOST_ADMIN_ONLY'
      )
    }
    await next()
  })

  app.get('/api/v1/metrics/host', (c) => {
    const q = parse(hostQuery, c.req.query())
    const to = q.to ?? Date.now()
    const from = q.from ?? to - DAY_MS
    if (from >= to) throw new VrtControlError(400, 'Invalid request: from must be before to')
    if (to - from > MAX_SPAN_MS) {
      throw new VrtControlError(400, 'Invalid request: time range is limited to 365 days')
    }
    const stored = deps.metrics.query('host', {
      metric: [
        'cpu_usage_ratio',
        'load1',
        'mem_total_bytes',
        'mem_available_bytes',
        'disk_total_bytes',
        'disk_free_bytes',
      ],
      ...(q.node ? { match: { node: q.node } } : {}),
      from,
      to,
      ...(q.step ? { step: q.step } : {}),
      // Per cell too: two cells reporting the same node name must not sum.
      groupBy: ['cell', 'node', 'mount'],
    })
    const pick = (metric: string) => stored.filter((s) => s.metric === metric)
    const find = (list: Series[], like: Series) => list.find((s) => byKey(s) === byKey(like))

    const memAvailable = pick('mem_available_bytes')
    const diskFree = pick('disk_free_bytes')
    const series: Series[] = [
      ...pick('cpu_usage_ratio'),
      ...pick('mem_total_bytes').map((s) =>
        ratioSeries('mem_used_ratio', s, find(memAvailable, s), (t, a) => 1 - a / t)
      ),
      ...pick('load1'),
      ...pick('disk_total_bytes').map((s) =>
        ratioSeries('disk_used_ratio', s, find(diskFree, s), (t, f) => 1 - f / t)
      ),
    ]
    const nodes = [...new Set(stored.map((s) => s.labels.node).filter((n): n is string => !!n))]
    return c.json({ data: { nodes: nodes.sort(), series } })
  })

  // Admin token: everything. Member credential: only alerts of a team it is a
  // member of; host and cell alerts (no team) are admin-only. API keys never
  // reach this route (no `metrics` resource scope, so the key gate refuses).
  app.get('/api/v1/metrics/alerts', async (c) => {
    const q = parse(alertsQuery, c.req.query())
    const header = c.req.header('authorization') ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    const admin = isAdminToken(token, deps.adminToken ?? '')
    const login = admin ? undefined : (c.get('member') as { login?: string } | undefined)?.login
    // Neither the admin token nor a member session (e.g. a worker token):
    // refuse outright instead of falling through to the unfiltered list.
    if (!admin && !login) {
      throw new VrtControlError(
        403,
        'Metric alerts require the admin token or a member session',
        'VRT_METRICS_ALERTS_FORBIDDEN'
      )
    }
    let alerts = [...(await pgAlertStateStore(deps.pool).load()).values()]
    if (q.state === 'firing') alerts = alerts.filter((a) => a.state === 'firing')
    if (login) {
      const allowed = new Map<string, boolean>()
      for (const team of new Set(alerts.flatMap((a) => (a.teamId ? [a.teamId] : [])))) {
        allowed.set(team, (await teamRole(deps, login, team)) !== null)
      }
      alerts = alerts.filter((a) => a.teamId !== null && allowed.get(a.teamId) === true)
    }
    alerts.sort((a, b) => b.startedAt - a.startedAt)
    return c.json({ data: { alerts } })
  })
}
