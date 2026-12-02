import type { Hono } from 'hono'
import { VrtControlError } from 'openflare-control'
import { type AdminDeps } from './context.js'

// Each source supplies window deltas. Attribute requests by window start and
// tenant CPU by collection time. Read both ledgers in one database snapshot.
export function registerTeamUsage(app: Hono, deps: AdminDeps) {
  app.get('/api/v1/teams/:teamId/usage', async (c) => {
    const id = c.req.param('teamId')
    const now = new Date()
    const currentMonth = now.toISOString().slice(0, 7)
    const month = c.req.query('month') ?? currentMonth
    if (!/^[1-9][0-9]{3}-(0[1-9]|1[0-2])$/.test(month) || month > currentMonth) {
      throw new VrtControlError(400, 'Select a current or past UTC month (YYYY-MM)')
    }
    const start = new Date(month + '-01T00:00:00.000Z')
    const end = new Date(start)
    end.setUTCMonth(end.getUTCMonth() + 1)
    const {
      rows: [row],
    } = await deps.pool.query(
      `
      with team as (
        select t.team_id,t.created_at,q.requests_month,q.cpu_ms_month,q.workers_max
        from plane_teams t left join plane_team_quotas q using(team_id)
        where t.team_id=$1 and ($5::text is null or exists (
          select 1 from plane_team_members m where m.team_id=t.team_id and m.login=$5))
      ), entries as materialized (
        select b.cell_id,b.window_start,e from team
        join plane_meter_batches b on b.window_start>=greatest(team.created_at,$2::timestamptz)
          and b.window_start<$3 and b.window_start<=$4
        cross join lateral jsonb_array_elements(b.payload->'entries') e
        where split_part(e->>'workerId',':',1)=team.team_id and strpos(e->>'workerId',':')>1
      ), workers as (
        select cell_id,e->>'workerId' as worker_id,sum((e->>'requests')::numeric) requests,
          sum((e->>'errors')::numeric) errors,sum((e->>'responseBytes')::numeric) response_bytes,
          sum((e->>'cronInvocations')::numeric) crons
        from entries group by 1,2
      ), calls as (
        select k,sum(v::numeric)::text as total from entries
        cross join lateral jsonb_each_text(e->'subrequests') s(k,v) group by k
      ), archived as (
        select a.cell_id,a.sampled_at,a.cpu_ms from team join plane_team_cpu_usage a using(team_id)
        where a.sampled_at>=greatest(team.created_at,$2) and a.sampled_at<$3 and a.sampled_at<=$4
      ), cpu_samples as (
        select * from archived union all
        select r.cell_id,r.sampled_at,s.cpu_ms from team
        join plane_cell_metrics r on r.sampled_at>=greatest(team.created_at,$2) and r.sampled_at<$3 and r.sampled_at<=$4
        cross join lateral plane_usage_report_cpu(r.payload) s
        where s.team_id=team.team_id and not exists (
          select 1 from archived a where a.cell_id=r.cell_id and a.sampled_at=r.sampled_at)
      )
      select team.*, (select count(*) from plane_workers w where w.team_id=team.team_id) as worker_count,
        (select sum(requests)::text from workers) as requests,
        (select round(sum(cpu_ms))::text from cpu_samples) as cpu_ms,
        (select min(window_start) from entries) as first_meter,(select max(window_start) from entries) as last_meter,
        (select min(sampled_at) from cpu_samples) as first_cpu,(select max(sampled_at) from cpu_samples) as last_cpu,
        coalesce((select jsonb_agg(jsonb_build_object('cellId',cell_id,'workerId',worker_id,
          'requests',requests::text,'errors',errors::text,'responseBytes',response_bytes::text,'cronInvocations',crons::text)
          order by requests desc,cell_id,worker_id) from workers),'[]') as workers,
        coalesce((select jsonb_object_agg(k,total) from calls),'{}') as subrequests
      from team
    `,
      [id, start, end, now, c.get('member')?.login ?? null]
    )
    if (!row) throw new VrtControlError(404, 'Team not found')
    const status = (
      usage: string | null,
      limit: string | null,
      compare = month === currentMonth
    ) => {
      if (usage === null || limit === null || !compare) return null
      const used = BigInt(usage),
        max = BigInt(limit)
      if (used > max) return 'over'
      if (used === max) return 'at_limit'
      return used * 5n >= max * 4n ? 'near' : 'below'
    }
    const requestsLimit = row.requests_month === null ? null : String(row.requests_month)
    const cpuLimit = row.cpu_ms_month === null ? null : String(row.cpu_ms_month)
    const workerLimit = row.workers_max === null ? null : String(row.workers_max)
    return c.json({
      data: {
        teamId: id,
        month,
        start: start.toISOString(),
        end: end.toISOString(),
        asOf: now.toISOString(),
        requests: {
          used: row.requests,
          limit: requestsLimit,
          status: status(row.requests, requestsLimit),
          firstSample: row.first_meter,
          lastSample: row.last_meter,
        },
        cpuMs: {
          used: row.cpu_ms,
          limit: cpuLimit,
          status: status(row.cpu_ms, cpuLimit),
          firstSample: row.first_cpu,
          lastSample: row.last_cpu,
        },
        currentWorkers: {
          used: row.worker_count,
          limit: workerLimit,
          status: status(row.worker_count, workerLimit, true),
        },
        workers: row.workers,
        subrequests: row.subrequests,
      },
    })
  })
}
