/**
 * Hot statements exercised against the seeded fixture.
 *
 * These are intentionally copies of the production SQL, with the source
 * function named next to each entry. A plan assertion is only meaningful for
 * the exact access path the plane runs; when a production query changes, its
 * scale case must change with it. The suite keeps the copies small and
 * comments point reviewers at the canonical site.
 */
import { PREVIEW_LIVE_SQL } from '../gitPreviews.js'
import { VERSION_PREVIEW_LIVE_SQL } from '../versionPreviews.js'

/** routes.ts: GET /api/internal/edge/route-index (route snapshot). */
export const ROUTE_INDEX_SQL = `
  select h.hostname, h.worker_id, h.container_id,
         coalesce(w.cluster_id, ct.cluster_id) as cell_id,
         coalesce(pv.access_token_sha256, vpv.access_token_sha256) as preview_token_sha256
    from plane_hostnames h
    left join plane_workers w on w.id=h.worker_id
    left join plane_containers ct on ct.container_id=h.container_id and ct.deleted_at is null
    join plane_cells c on c.cell_id=coalesce(w.cluster_id, ct.cluster_id)
    left join plane_git_previews pv
      on pv.access_mode='TOKEN'
     and (pv.worker_id=h.worker_id or pv.preview_container_id=h.container_id)
     and pv.status in ${PREVIEW_LIVE_SQL}
    left join plane_version_previews vpv
      on vpv.access_mode='TOKEN'
     and vpv.preview_worker_id=h.worker_id
     and vpv.status in ${VERSION_PREVIEW_LIVE_SQL}
   where (w.id is not null or ct.container_id is not null)
     and h.status='VERIFIED' and h.route_enabled
   order by h.hostname`

/** planeCellView.ts: active workers that make up one cell snapshot. */
export const CELL_VIEW_WORKER_SQL = `
  select w.*, v.row as version_row, v.created_at as version_created_at,
         v.kv_binding_routes, v.r2_binding_routes, c.capabilities
    from plane_workers w
    join plane_cells c on c.cluster_id=w.cluster_id
    join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
   where w.cluster_id=$1 and w.runtime='OF' and w.status='ACTIVE'`

/** planeCellView.ts: hostnames attached to one worker in a snapshot. */
export const WORKER_HOSTNAMES_SQL = `
  select hostname from plane_hostnames
   where worker_id=$1 and status='VERIFIED' and route_enabled`

/** tlsVerification.ts: runTlsVerificationSweep candidate batch. */
export const TLS_SWEEP_SQL = `
  select id, hostname, verified_at, tls_status
    from plane_hostnames
   where kind='CUSTOM' and status='VERIFIED' and route_enabled
   order by tls_checked_at asc nulls first
   limit $1`

/** admin/stats.ts: GET /api/v1/cells/:cellId/usage batch expansion. */
export const CELL_USAGE_SQL = `
  with batches as materialized (
    select window_start,window_end,payload->'entries' as entries from plane_meter_batches
    where cell_id=$1 and window_start between now()-$2::bigint*interval '1 millisecond' and now()
  ), entries as materialized (
    select e->>'workerId' as worker_id,e from batches
    cross join lateral jsonb_array_elements(batches.entries) e
    where jsonb_typeof(e->'workerId')='string' and e->>'workerId'<>''
      and ($3::text is null or starts_with(e->>'workerId',$3 || ':'))
  ), totals as (
    select worker_id,sum(coalesce((e->>'requests')::numeric,0)) as requests,
      sum(coalesce((e->>'errors')::numeric,0)) as errors,
      sum(coalesce((e->>'requestBytes')::numeric,0)) as request_bytes,
      sum(coalesce((e->>'responseBytes')::numeric,0)) as response_bytes,
      sum(coalesce((e->>'cronInvocations')::numeric,0)) as crons
    from entries group by worker_id
  ), calls as (
    select worker_id,k,sum(v::numeric) as total from entries
    cross join lateral jsonb_each_text(e->'subrequests') s(k,v) group by worker_id,k
  ), kinds as (
    select worker_id,jsonb_object_agg(k,total) as subrequests from calls group by worker_id
  )
  select count(*)::int as batches,(select count(*)::int from entries) as entries,
    min(window_start) as "oldestWindow",max(window_end) as "newestWindow",
    coalesce((select jsonb_agg(jsonb_build_object('workerId',worker_id,'requests',requests,
      'errors',errors,'requestBytes',request_bytes,'responseBytes',response_bytes,
      'cronInvocations',crons,'subrequests',coalesce(kinds.subrequests,'{}')) order by requests desc,worker_id)
      from totals left join kinds using(worker_id)),'[]') as workers from batches`

/** admin/teamUsage.ts: GET /api/v1/teams/:teamId/usage. */
export const TEAM_USAGE_SQL = `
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
  ), cpu_samples as (
    select a.cell_id,a.sampled_at,a.cpu_ms from team join plane_team_cpu_usage a using(team_id)
    where a.sampled_at>=greatest(team.created_at,$2) and a.sampled_at<$3 and a.sampled_at<=$4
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
  from team`

/** teamQuotas.ts: readTeamWorkerQuota worker limit evaluation. */
export const TEAM_WORKER_QUOTA_SQL = `
  select q.team_id is not null as configured, q.workers_max,
         (select count(*)::int from plane_workers w where w.team_id=$1)::int as used
    from (select $1::text as team_id) t
    left join plane_team_quotas q on q.team_id=t.team_id`

/** retention.ts: batched log delete selection. */
export const LOG_RETENTION_SELECT_SQL = `
  select id from plane_logs
   where created_at < now() - ($1::int * interval '1 day')
   order by id limit $2`

/** retention.ts: batched D1 op delete selection. */
export const D1_OPS_RETENTION_SELECT_SQL = `
  select id from plane_d1_ops
   where status <> 'PENDING'
     and created_at < now() - ($1::int * interval '1 day')
   order by seq limit $2`

/** retention.ts: batched cell op delete selection. */
export const CELL_OPS_RETENTION_SELECT_SQL = `
  select id from plane_cell_ops
   where status <> 'PENDING'
     and created_at < now() - ($1::int * interval '1 day')
   order by seq limit $2`

/** retention.ts: batched audit-event delete selection. */
export const AUDIT_RETENTION_SELECT_SQL = `
  select id from plane_audit_events
   where occurred_at < now() - ($1::int * interval '1 day')
   order by id limit $2`

/** traffic/store.ts: batched minute-bucket retention delete selection. */
export const TRAFFIC_RETENTION_SQL = `
  delete from plane_traffic_minute where (cell_id, hostname, bucket) in (
    select cell_id, hostname, bucket from plane_traffic_minute m
     where bucket < coalesce($3::timestamptz, now()) - ($1::int * interval '1 hour')
       and not exists (
         select 1 from plane_traffic_rollup_dirty dirty
          where dirty.cell_id = m.cell_id and dirty.hostname = m.hostname
            and dirty.day = (m.bucket at time zone 'UTC')::date
       )
       and (m.bucket at time zone 'UTC')::date < ((coalesce($3::timestamptz, now()) at time zone 'UTC')::date - 2)
       and exists (
         select 1 from plane_traffic_day d
          where d.cell_id = m.cell_id and d.hostname = m.hostname
            and d.day = (m.bucket at time zone 'UTC')::date
       )
     order by bucket limit $2)`

/** jobSweeper.ts: expire unacknowledged publications. */
export const PUBLICATION_EXPIRY_SQL = `
  update plane_publications p set
    ack_status = case when newer.revision is null then 'EXPIRED' else 'SUPERSEDED' end,
    ack_reason = case when newer.revision is null then $1
                 else 'superseded by revision ' || newer.revision || ', which the cell acknowledged' end
   from plane_publications stale
   left join lateral (
     select max(n.revision) as revision from plane_publications n
      where n.cell_id = stale.cell_id and n.revision > stale.revision
        and n.ack_status in ('APPLIED','REJECTED','PARTIAL')
   ) newer on true
  where p.id = stale.id
    and stale.ack_status = 'PENDING' and stale.expires_at <= now()
    and p.ack_status = 'PENDING'`

/** Existing indexes whose loss would silently turn a hot path into a scan. */
export const REQUIRED_INDEXES = [
  'idx_plane_oauth_codes_expires_at',
  'plane_audit_events_time',
  'plane_cell_ops_status_created',
  'plane_cli_auth_codes_expiry',
  'plane_d1_ops_status_created',
  'plane_git_deployments_queue',
  'plane_hostnames_hostname_unique',
  'plane_logs_cell_ts',
  'plane_logs_created',
  'plane_meter_batches_cell_window',
  'plane_meter_batches_usage_time',
  'plane_mfa_challenges_expiry',
  'plane_notification_deliveries_due',
  'plane_publications_cell_rev',
  'plane_publications_worker_rev',
  'plane_r2_buckets_cluster_team',
  'plane_r2_buckets_team',
  'plane_traffic_country_day_claim',
  'plane_traffic_day_claim',
  'plane_traffic_minute_bucket',
  'plane_traffic_minute_claim',
  'plane_traffic_minute_host_bucket',
  'plane_traffic_path_day_claim',
  'plane_workers_team_id_cluster_id_name_key',
] as const
