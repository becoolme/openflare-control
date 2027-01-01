import type { Pool } from 'pg'
import { z } from 'zod'
import type { TrafficReport } from './traffic/schema.js'

export const edgeAnalyticsQuery = z
  .object({
    window: z.enum(['24h', '7d']).optional(),
    resource: z.string().min(1).max(256).optional(),
    host: z.string().min(1).max(253).optional(),
  })
  .strict()

export const edgeAnalyticsRow = z.object({
  kind: z.enum(['hour', 'rule', 'host', 'country', 'asn']),
  key: z.string(),
  hits: z.number(),
  blocked: z.number(),
  limited: z.number(),
  simulated: z.number(),
  skipped: z.number(),
  logged: z.number(),
})

// The collector drains each interval once, separately from retryable traffic windows.
// Derive tenant ownership from the authenticated cell, never just the supplied team.
export async function storeEdgeCounts(
  db: Pool,
  cell: string,
  counts: NonNullable<TrafficReport['securityCounts']>
) {
  await db.query(
    `
 insert into plane_security_counts(team_id,bucket,resource,host,rule_id,country,asn,action,simulate,hits)
 select s.team,date_trunc('hour',to_timestamp(s.time/1000.0),'UTC'),s.resource,s.host,s.rule,
 coalesce(s.country,''),coalesce(s.asn,-1),s.action,s.simulate,sum(s.count)
 from jsonb_to_recordset($1::jsonb) as s(team text, time bigint, resource text, host text, rule text, country text, asn bigint, action text, simulate boolean,count int)
 where s.time between extract(epoch from now()-interval '7 days')*1000 and extract(epoch from now()+interval '5 minutes')*1000
 and (exists(select 1 from plane_workers w where w.team_id=s.team and w.id=s.resource and w.cluster_id=$2)
 or exists(select 1 from plane_containers a where a.team_id=s.team and a.container_id=s.resource and a.cluster_id=$2 and a.deleted_at is null))
 group by 1,2,3,4,5,6,7,8,9 order by 1,2,3,4,5,6,7,8,9
 on conflict(team_id,bucket,resource,host,rule_id,country,asn,action,simulate)
 do update set hits=plane_security_counts.hits+excluded.hits`,
    [JSON.stringify(counts), cell]
  )
}

export async function readEdgeAnalytics(
  db: Pool,
  team: string,
  q: z.infer<typeof edgeAnalyticsQuery>
) {
  const hours = q.window === '7d' ? 168 : 24
  const result = await db.query<z.infer<typeof edgeAnalyticsRow>>(
    `
 with totals as (
 select d.kind,d.key,sum(hits)::float8 hits,
 coalesce(sum(hits) filter(where action='block' and not simulate),0)::float8 blocked,
 coalesce(sum(hits) filter(where action='limit' and not simulate),0)::float8 limited,
 coalesce(sum(hits) filter(where simulate),0)::float8 simulated,
 coalesce(sum(hits) filter(where action='skip' and not simulate),0)::float8 skipped,
 coalesce(sum(hits) filter(where action='log' and not simulate),0)::float8 logged
 from plane_security_counts cross join lateral (values
 ('hour',((extract(epoch from bucket)*1000)::bigint)::text),('rule',rule_id),('host',host),
 ('country',country),('asn',case when asn=-1 then '' else asn::text end)
 ) d(kind,key)
 where team_id=$1 and bucket between date_trunc('hour',now(),'UTC')-($2::int-1)*interval '1 hour' and now()
 and ($3::text is null or resource=$3) and ($4::text is null or host=$4)
 group by d.kind,d.key
 ), ranked as (select *,row_number() over(partition by kind order by hits desc,key) as rank from totals)
 select kind,key,hits,blocked,limited,simulated,skipped,logged from ranked
 where kind='hour' or rank<=10 order by kind,rank`,
    [team, hours, q.resource ?? null, q.host ?? null]
  )
  return result.rows
}
