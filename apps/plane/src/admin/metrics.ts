import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import type { Series, SeriesPoint } from '../metrics/types.js'
import { type AdminDeps, isMaster, parse, readJson } from './context.js'
import { canDeployWithTeamRole } from '../teamRoles.js'
import { teamRole } from './members.js'
import { pgAlertStateStore } from '../metrics/alerts.js'
import { recordAudit } from '../audit.js'
import {
  alertRuleInput,
  alertRulePatch,
  createAlertRule,
  deleteAlertRule,
  getAlertRule,
  listAlertRules,
  patchAlertRule,
  type AlertRule,
} from '../metrics/userRules.js'

const DAY_MS = 86_400_000
const MAX_SPAN_MS = 365 * DAY_MS

export const hostQuery = z.object({
  node: z.string().min(1).max(128).optional(),
  from: z.number().int().nonnegative().safe().optional(),
  to: z.number().int().nonnegative().safe().optional(),
  step: z.number().int().min(1000).safe().optional(),
})

/** Samples only a real machine reports (cell host report or plane sampler). */
const HOST_MACHINE_METRICS = ['cpu_usage_ratio', 'mem_total_bytes', 'disk_total_bytes'] as const

/** HTTP query values arrive as strings; convert the numeric members before
 * the zod schema so bounds (and `null` rejection) stay authoritative. The
 * conversion is wire-equivalent to coercion for every string input. */
export function numericHostQuery(raw: Record<string, string | undefined>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw }
  for (const key of ['from', 'to', 'step'] as const) {
    if (raw[key] !== undefined) out[key] = Number(raw[key])
  }
  return out
}

export const alertsQuery = z.object({ state: z.enum(['firing', 'all']).default('firing') })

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
  // Host metrics follow the observability key scope (`observability:read`);
  // members and worker tokens remain refused by their own allow-lists.
  app.get('/api/v1/metrics/host', (c) => {
    const q = parse(hostQuery, numericHostQuery(c.req.query()))
    const to = q.to ?? Date.now()
    const from = q.from ?? to - DAY_MS
    if (from >= to) throw new OfControlError(400, 'Invalid request: from must be before to')
    if (to - from > MAX_SPAN_MS) {
      throw new OfControlError(400, 'Invalid request: time range is limited to 365 days')
    }
    const stored = deps.metrics.query('host', {
      metric: [
        'cpu_usage_ratio',
        'cpu_count',
        'load1',
        'mem_total_bytes',
        'mem_available_bytes',
        'disk_total_bytes',
        'disk_free_bytes',
        'plane_error_export_overflow_total',
        'plane_table_rows',
        'plane_table_bytes',
        'plane_job_duration_seconds_sum',
        'plane_job_duration_seconds_count',
        'plane_job_duration_seconds_bucket',
        'plane_job_skipped_total',
      ],
      ...(q.node ? { match: { node: q.node } } : {}),
      from,
      to,
      ...(q.step ? { step: q.step } : {}),
      // Per cell too: two cells reporting the same node name must not sum.
      // table/job/le/outcome are absent on the machine metrics and present on
      // growth and job series, so one query can return both without
      // collapsing labels (histogram buckets by le, skips by outcome).
      groupBy: ['cell', 'node', 'mount', 'table', 'job', 'le', 'outcome'],
    })
    const pick = (metric: string) => stored.filter((s) => s.metric === metric)
    const find = (list: Series[], like: Series) => list.find((s) => byKey(s) === byKey(like))

    const memAvailable = pick('mem_available_bytes')
    const diskFree = pick('disk_free_bytes')
    const series: Series[] = [
      ...pick('cpu_usage_ratio'),
      // Capacity next to each ratio, so a reader can show absolute usage
      // (ratio x total). Absent for samples that never recorded it.
      ...pick('cpu_count'),
      ...pick('mem_total_bytes'),
      ...pick('disk_total_bytes'),
      ...pick('mem_total_bytes').map((s) =>
        ratioSeries('mem_used_ratio', s, find(memAvailable, s), (t, a) => 1 - a / t)
      ),
      ...pick('load1'),
      ...pick('plane_error_export_overflow_total'),
      ...pick('disk_total_bytes').map((s) =>
        ratioSeries('disk_used_ratio', s, find(diskFree, s), (t, f) => 1 - f / t)
      ),
      ...pick('plane_table_rows'),
      ...pick('plane_table_bytes'),
      ...pick('plane_job_duration_seconds_sum'),
      ...pick('plane_job_duration_seconds_count'),
      ...pick('plane_job_duration_seconds_bucket'),
      ...pick('plane_job_skipped_total'),
    ]
    // The node picker lists machines that report host samples in the window,
    // whatever `node` narrowed the series to, so a pick can be switched back.
    // Plane growth/job series carry node=plane without being a machine; they
    // must not add a node with empty CPU/memory/disk charts.
    const machines = deps.metrics.query('host', {
      metric: [...HOST_MACHINE_METRICS],
      from,
      to,
      ...(q.step ? { step: q.step } : {}),
      groupBy: ['node'],
    })
    const nodes = [...new Set(machines.map((s) => s.labels.node).filter((n): n is string => !!n))]
    return c.json({ data: { nodes: nodes.sort(), series } })
  })

  // Admin token: everything. Member credential: only alerts of a team it is a
  // member of; host and cell alerts (no team) are admin-only. API keys never
  // reach this route (no `metrics` resource scope, so the key gate refuses).
  app.get('/api/v1/metrics/alerts', async (c) => {
    const q = parse(alertsQuery, c.req.query())
    const admin = isMaster(c)
    const login = admin ? undefined : (c.get('member') as { login?: string } | undefined)?.login
    // Neither the admin token nor a member session (e.g. a worker token):
    // refuse outright instead of falling through to the unfiltered list.
    if (!admin && !login) {
      throw new OfControlError(
        403,
        'Metric alerts require the admin token or a member session',
        'OF_METRICS_ALERTS_FORBIDDEN'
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
      const keyTeams = c.get('memberApiKey')?.teams
      if (keyTeams) alerts = alerts.filter((a) => a.teamId !== null && keyTeams.includes(a.teamId))
    }
    alerts.sort((a, b) => b.startedAt - a.startedAt)
    // `notified` is internal delivery state (pending-notification retry), not
    // part of the public alert shape; keep the response fields unchanged.
    return c.json({
      data: {
        alerts: alerts.map(({ rule, subject, teamId, state, startedAt, detail }) => ({
          rule,
          subject,
          teamId,
          state,
          startedAt,
          detail,
        })),
      },
    })
  })

  /* ------------------------------------------------------ user-defined rules
   * Same credential model as the alerts list: the master principal (admin
   * token or admin console session) or a member (session or credential); API keys are refused by the missing `metrics` scope. Members
   * read the rules of teams they belong to and write them as deployers;
   * platform-global rules (teamId null) belong to the admin token alone.
   */
  type Actor = { admin: boolean; login: string | undefined }
  const actor = (c: Context): Actor => {
    // The master principal is resolved by the /api/v1/* auth middleware
    // (master token or admin console session), like the alerts list above.
    const admin = isMaster(c)
    const login = admin ? undefined : (c.get('member') as { login?: string } | undefined)?.login
    if (!admin && !login)
      throw new OfControlError(
        403,
        'Alert rules require the admin token or a member session',
        'OF_ALERT_RULES_FORBIDDEN'
      )
    return { admin, login }
  }
  const visibleTo = async (
    c: Context,
    rule: AlertRule,
    a: Actor
  ): Promise<'read' | 'write' | null> => {
    if (a.admin) return 'write'
    if (!rule.teamId || !a.login) return null
    const keyTeams = c.get('memberApiKey')?.teams
    if (keyTeams && !keyTeams.includes(rule.teamId)) return null
    const role = await teamRole(deps, a.login, rule.teamId)
    if (role === null) return null
    return canDeployWithTeamRole(role) ? 'write' : 'read'
  }

  app.get('/api/v1/metrics/alert-rules', async (c) => {
    const a = actor(c)
    let rules = await listAlertRules(deps.pool)
    if (!a.admin) {
      const roles = new Map<string, string | null>()
      for (const team of new Set(rules.flatMap((r) => (r.teamId ? [r.teamId] : []))))
        roles.set(team, a.login ? await teamRole(deps, a.login, team) : null)
      rules = rules.filter((r) => r.teamId !== null && roles.get(r.teamId) != null)
      const keyTeams = c.get('memberApiKey')?.teams
      if (keyTeams) rules = rules.filter((r) => r.teamId !== null && keyTeams.includes(r.teamId))
    }
    return c.json({ data: { rules } })
  })

  app.post('/api/v1/metrics/alert-rules', async (c) => {
    const a = actor(c)
    const input = parse(alertRuleInput, await readJson(c))
    const keyTeams = c.get('memberApiKey')?.teams
    if (!a.admin && input.teamId && keyTeams && !keyTeams.includes(input.teamId)) {
      throw new OfControlError(
        403,
        'Member API key does not include this team',
        'OF_MEMBER_API_KEY_SCOPE'
      )
    }
    if (input.teamId == null) {
      if (!a.admin)
        throw new OfControlError(
          403,
          'Platform-global alert rules require the admin token',
          'OF_ALERT_RULES_GLOBAL_ADMIN_ONLY'
        )
    } else if (!a.admin) {
      // The admin token writes rules for any team; members need a
      // deploy-capable role on the rule's own team.
      if (!a.login) throw forbiddenMemberRuleWrite()
      const role = await teamRole(deps, a.login, input.teamId)
      if (!role || !canDeployWithTeamRole(role)) throw forbiddenMemberRuleWrite()
    }
    const rule = await createAlertRule(deps.pool, input)
    await writeAlertRuleAudit(deps, c, 'alert_rule.create', rule)
    return c.json({ data: { rule } }, 201)
  })

  const loadWritable = async (c: Context, write: boolean) => {
    const a = actor(c)
    const rule = await getAlertRule(deps.pool, c.req.param('ruleId')!)
    if (!rule) throw new OfControlError(404, 'Alert rule not found', 'OF_ALERT_RULE_NOT_FOUND')
    const level = await visibleTo(c, rule, a)
    if (level === null || (write && level !== 'write')) {
      // Existence of an invisible rule is not leaked: reads and writes both
      // answer 404, matching the rest of the member surface.
      throw new OfControlError(404, 'Alert rule not found', 'OF_ALERT_RULE_NOT_FOUND')
    }
    return rule
  }

  app.patch('/api/v1/metrics/alert-rules/:ruleId', async (c) => {
    await loadWritable(c, true)
    const patch = parse(alertRulePatch, await readJson(c))
    const rule = await patchAlertRule(deps.pool, c.req.param('ruleId')!, patch)
    await writeAlertRuleAudit(deps, c, 'alert_rule.update', rule)
    return c.json({ data: { rule } })
  })

  app.delete('/api/v1/metrics/alert-rules/:ruleId', async (c) => {
    const rule = await loadWritable(c, true)
    await deleteAlertRule(deps.pool, rule.ruleId)
    await writeAlertRuleAudit(deps, c, 'alert_rule.delete', rule)
    return c.json({ data: { deleted: true } })
  })
}

function forbiddenMemberRuleWrite(): OfControlError {
  return new OfControlError(
    403,
    'Team alert rules are written by team deployers',
    'OF_ALERT_RULES_DEPLOYER_ONLY'
  )
}

async function writeAlertRuleAudit(
  deps: AdminDeps,
  c: Context,
  action: string,
  rule: AlertRule
): Promise<void> {
  await recordAudit(
    c,
    {
      teamId: rule.teamId,
      action,
      resourceKind: 'alert_rule',
      resourceId: rule.ruleId,
      details: { name: rule.name, bucket: rule.bucket, metric: rule.metric },
    },
    deps.pool
  )
}
