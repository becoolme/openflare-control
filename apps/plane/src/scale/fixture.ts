import type { Pool, PoolClient } from 'pg'
import { type ScaleProfile, validateScaleProfile } from './profile.js'
import {
  buildTrafficRetentionProbe,
  writeTrafficRetentionProbe,
  type TrafficRetentionProbe,
} from './trafficRetentionProbe.js'

/**
 * Deterministic bulk fixture for the plane scale suite.
 *
 * Every row carries a fixed prefix so a disposable database can be reset
 * without touching unrelated data, and the insert statements use
 * `generate_series` rather than per-row round trips. The suite runs this in a
 * dedicated Postgres schema, so a failed run can be dropped as a unit.
 */
export const SCALE_PREFIX = 'scale'

export interface SeededScale {
  prefix: string
  cellIds: string[]
  teamIds: string[]
  workerIds: string[]
  /** Cell whose latest publication is inside its renewal window. */
  dueCellId: string
  /** A verified worker with at least one hostname. */
  sampleWorkerId: string
  sampleHostname: string
  trafficProbe: TrafficRetentionProbe
  counts: {
    cells: number
    teams: number
    workers: number
    hostnames: number
    logs: number
    oldLogs: number
    d1Ops: number
    cellOps: number
    auditEvents: number
    trafficRows: number
    meterBatches: number
    publications: number
    webhookDeliveries: number
  }
}

const pad = (value: number, width: number): string => String(value).padStart(width, '0')

export async function seedScaleFixture(
  pool: Pool,
  profile: ScaleProfile,
  opts: { prefix?: string; progress?: (message: string) => void } = {}
): Promise<SeededScale> {
  validateScaleProfile(profile)
  const prefix = opts.prefix ?? SCALE_PREFIX
  const client = await pool.connect()
  const progress = opts.progress ?? (() => {})
  try {
    await client.query('begin')
    // A seed is a few million rows in one transaction; durability is irrelevant
    // for a disposable fixture and fsync per statement dominates otherwise.
    await client.query('set local synchronous_commit = off')
    await client.query('set local statement_timeout = 0')

    progress('cells and teams')
    await client.query(
      `insert into plane_cells (cell_id, cluster_id, capabilities)
       select $1||'-cell-'||lpad(i::text,2,'0'), $1||'-cell-'||lpad(i::text,2,'0'), '{}'::jsonb
         from generate_series(1,$2::int) i`,
      [prefix, profile.cells]
    )
    await client.query(
      `insert into plane_teams (team_id, name)
       select $1||'-team-'||lpad(i::text,5,'0'), 'Scale team '||i
         from generate_series(1,$2::int) i`,
      [prefix, profile.teams]
    )

    progress('workers and versions')
    await client.query(
      `insert into plane_workers (id, team_id, cluster_id, name, status, active_version_id, runtime)
       select $1||'-w-'||lpad(i::text,6,'0'),
              $1||'-team-'||lpad((((i-1)%$2::int)+1)::text,5,'0'),
              $1||'-cell-'||lpad((((i-1)%$3::int)+1)::text,2,'0'),
              'worker-'||i, 'ACTIVE', $1||'-v-'||lpad(i::text,6,'0'), 'OF'
         from generate_series(1,$4::int) i`,
      [prefix, profile.teams, profile.cells, profile.workers]
    )
    await client.query(
      `insert into plane_versions (version_id, worker_id, bundle_sha256, bindings_fingerprint, status, row)
       select $1||'-v-'||lpad(i::text,6,'0'), $1||'-w-'||lpad(i::text,6,'0'),
              repeat('a',64), repeat('b',64), 'ACTIVE',
              jsonb_build_object(
                'bindings','[]'::jsonb, 'crons','[]'::jsonb,
                'compatibilityDate','2025-01-01', 'compatibilityFlags','[]'::jsonb,
                'quotas',jsonb_build_object(
                  'cpuMs',10000,'memoryMb',128,'subrequests',50,'outboundConnections',6))
         from generate_series(1,$2::int) i`,
      [prefix, profile.workers]
    )

    progress('hostnames')
    await client.query(
      `insert into plane_hostnames
         (id, hostname, worker_id, status, kind, claimed_at, verified_at, route_enabled,
          tls_status, tls_checked_at, cert_expires_at, team_id)
       select $1||'-host-'||lpad(i::text,6,'0'), $1||'-'||i||'.scale.example',
              $1||'-w-'||lpad(i::text,6,'0'), 'VERIFIED', 'CUSTOM',
              now()-interval '41 days', now()-interval '40 days', true,
              case when i%10=0 then 'FAILED' else 'ACTIVE' end,
              now() - ((i%720)::text||' hours')::interval,
              now() + interval '60 days',
              $1||'-team-'||lpad((((i-1)%$2::int)+1)::text,5,'0')
         from generate_series(1,$3::int) i`,
      [prefix, profile.teams, Math.min(profile.hostnames, profile.workers)]
    )

    progress('logs, ops and audit events')
    const logHours = profile.logDays * 24
    const logsPerCell = logHours * profile.logsPerCellHour
    const totalLogs = profile.cells * logsPerCell
    await client.query(
      `insert into plane_logs
         (cell_id, pod_id, boot_id, worker_id, seq, ts_ms, level, kind, message, outcome, status, created_at)
       select $1||'-cell-'||lpad((1+((n-1)/$2::int)%$3::int)::text,2,'0'),
              'pod-'||(1+((n-1)/$2::int)%$3::int),
              'boot-'||(((n-1)%$2::int)/24)::text,
              $1||'-w-'||lpad((((n-1)%$4::int)+1)::text,6,'0'),
              n,
              (extract(epoch from date_trunc('hour', now()) - (((n-1)%$2::int)*interval '1 hour'))*1000)::bigint + (n%1000),
              'info', 'request', 'scale log '||n,
              case when n%20=0 then 'error' else 'ok' end,
              case when n%20=0 then 500 else 200 end,
              date_trunc('hour', now()) - (((n-1)%$2::int)*interval '1 hour')
         from generate_series(1,$5::bigint) n`,
      [prefix, logHours, profile.cells, profile.workers, totalLogs]
    )
    await client.query(
      `insert into plane_d1_ops (id, cell_id, database_id, kind, payload, status, created_at)
       select $1||'-d1op-'||i,
              $1||'-cell-'||lpad((1+(i%$2::int))::text,2,'0'),
              $1||'-db-'||(i%100), 'EXECUTE', '{}'::jsonb, 'DONE',
              now() - interval '40 days' + (i*interval '1 second')
         from generate_series(1,$3::int) i`,
      [prefix, profile.cells, profile.d1Ops]
    )
    await client.query(
      `insert into plane_cell_ops (id, cell_id, worker_id, kind, payload, status, created_at)
       select $1||'-cellop-'||i,
              $1||'-cell-'||lpad((1+(i%$2::int))::text,2,'0'),
              $1||'-w-'||lpad((((i-1)%$3::int)+1)::text,6,'0'),
              'EXEC', '{}'::jsonb, 'DONE',
              now() - interval '40 days' + (i*interval '1 second')
         from generate_series(1,$4::int) i`,
      [prefix, profile.cells, profile.workers, profile.cellOps]
    )
    await client.query(
      `insert into plane_audit_events
         (occurred_at, actor_kind, actor_id, action, resource_kind, resource_id)
       select now() - interval '400 days' + (i*interval '1 second'),
              'system', '', $1||'.scale-action', 'scale', i::text
         from generate_series(1,$2::int) i`,
      [prefix, profile.auditEvents]
    )

    const trafficBuckets = profile.trafficHours * profile.trafficMinutesPerHour
    const trafficRows = profile.trafficHosts * trafficBuckets
    progress(`traffic minutes (${trafficRows} rows)`)
    await client.query(
      `insert into plane_traffic_minute
         (cell_id, hostname, bucket, requests, bytes_in, bytes_out,
          status_2xx, status_4xx, status_5xx, method_get, method_post, visitors, claim_id, received_at)
       select $1||'-cell-'||lpad((1+((h-1)%$2::int))::text,2,'0'),
              $1||'-'||h||'.scale.example',
              date_trunc('hour', now()) - (b * $3::int * interval '1 minute'),
              10+b, 1000+b, 5000+b, 9, 1, 0, 10, 0, 5,
              $1||'-host-'||lpad(h::text,6,'0'), now()
         from generate_series(1,$4::int) h
         cross join generate_series(0,$5::int - 1) b`,
      [
        prefix,
        profile.cells,
        Math.floor(60 / profile.trafficMinutesPerHour),
        profile.trafficHosts,
        trafficBuckets,
      ]
    )

    // The volume rows are deliberately clock-relative. The small probe set is
    // instead classified against fixed reference instants, so the retention
    // assertions can distinguish eligible rows from rows protected by the UTC
    // rollup window, a dirty marker or a missing daily aggregate.
    const trafficProbe = buildTrafficRetentionProbe(prefix, profile)
    progress('traffic retention probes')
    await writeTrafficRetentionProbe(client, trafficProbe)

    const meterBatches = profile.cells * profile.meterBatchesPerCell
    progress(`meter batches (${meterBatches} batches)`)
    await client.query(
      `insert into plane_meter_batches
         (cell_id, pod_id, boot_id, seq, window_start, window_end, payload, created_at)
       select $1||'-cell-'||lpad(c::text,2,'0'), 'pod-'||c, 'sb', h, ws, ws+interval '1 hour',
              jsonb_build_object('entries',(
                select jsonb_agg(jsonb_build_object(
                  'workerId', $1||'-team-'||lpad((((((c-1)*$2::int+w-1)%$3::int)%$4::int)+1)::text,5,'0')
                              ||':worker-'||((((c-1)*$2::int+w-1)%$3::int)+1),
                  'requests',100+w, 'errors',w%7, 'requestBytes',1000+w, 'responseBytes',5000+w,
                  'cronInvocations',0, 'subrequests',jsonb_build_object('kv',w)))
                from generate_series(1,$2::int) w)),
              ws
         from generate_series(1,$5::int) c
         cross join generate_series(1,$6::int) h
         cross join lateral (
           select date_trunc('hour', now()) - (($6::int-h) * interval '1 hour') as ws
         ) t`,
      [
        prefix,
        profile.meterEntriesPerBatch,
        profile.workers,
        profile.teams,
        profile.cells,
        profile.meterBatchesPerCell,
      ]
    )

    progress('publications')
    await client.query(
      `insert into plane_publications
         (cell_id, revision, envelope, payload_digest, envelope_digest, cause,
          published_by_source, issued_at, expires_at, ack_status, acked_at, ack_revision)
       select $1||'-cell-'||lpad(c::text,2,'0'), r, '{}'::jsonb, repeat('c',64), repeat('d',64),
              'DEPLOY', 'SYSTEM_RENEWAL',
              now() - (interval '30 days' * ((($2::int-r)::numeric)/$2::int)),
              now() - (interval '30 days' * ((($2::int-r)::numeric)/$2::int)) + interval '7 days',
              'APPLIED',
              now() - (interval '30 days' * ((($2::int-r)::numeric)/$2::int)),
              r
         from generate_series(1,$3::int) c
         cross join generate_series(1,$2::int) r`,
      [prefix, profile.publicationsPerCell, profile.cells]
    )

    // Allocate the next publication revision above the seeded history so a
    // renewal does not collide with an existing (cell, revision) row.
    await client.query(`update plane_cells set revision = $2::bigint where cell_id like $1`, [
      `${prefix}-cell-%`,
      profile.publicationsPerCell,
    ])

    progress('renewal cell')
    const dueCellId = prefix + '-renew-cell'
    await client.query(
      `insert into plane_cells (cell_id, cluster_id, capabilities)
       values ($1, $1, '{}'::jsonb)`,
      [dueCellId]
    )
    await client.query(
      `insert into plane_workers (id, team_id, cluster_id, name, status, active_version_id, runtime)
       values ($1, $2, $3, 'renew-worker', 'ACTIVE', $4, 'OF')`,
      [prefix + '-renew-w', prefix + '-team-00001', dueCellId, prefix + '-renew-v']
    )
    await client.query(
      `insert into plane_versions (version_id, worker_id, bundle_sha256, bindings_fingerprint, status, row)
       values ($1, $2, repeat('a',64), repeat('b',64), 'ACTIVE', $3::jsonb)`,
      [
        prefix + '-renew-v',
        prefix + '-renew-w',
        JSON.stringify({
          bindings: [],
          crons: [],
          compatibilityDate: '2025-01-01',
          compatibilityFlags: [],
          quotas: { cpuMs: 10_000, memoryMb: 128, subrequests: 50, outboundConnections: 6 },
        }),
      ]
    )
    await client.query(`update plane_cells set revision = 1 where cell_id = $1`, [dueCellId])
    await client.query(
      `insert into plane_publications
         (cell_id, revision, envelope, payload_digest, envelope_digest, cause,
          published_by_source, issued_at, expires_at, ack_status, acked_at, ack_revision)
       values ($1, 1, '{}'::jsonb, repeat('c',64), repeat('d',64), 'DEPLOY',
               'SYSTEM_RENEWAL', now() - interval '2 hours', now() + interval '1 hour',
               'APPLIED', now() - interval '90 minutes', 1)`,
      [dueCellId]
    )

    progress('webhook deliveries')
    await client.query(
      `insert into plane_git_webhook_deliveries
         (delivery_id, event_type, repo_owner, repo_name, ref, branch, commit_sha,
          outcome, received_at, processed_at)
       select $1||'-delivery-'||lpad(i::text,7,'0'), 'push', 'scale-owner', 'scale-repo',
              'refs/heads/main', 'main', repeat('e',40), 'RECEIVED',
              now() - ((i%720)::text||' hours')::interval, now()
         from generate_series(1,$2::int) i`,
      [prefix, profile.webhookDeliveries]
    )

    progress('analyze')
    await client.query('analyze')
    const counts = await readSeedCounts(client, prefix, profile)
    await client.query('commit')

    return {
      prefix,
      cellIds: Array.from(
        { length: profile.cells },
        (_, index) => `${prefix}-cell-${pad(index + 1, 2)}`
      ),
      teamIds: Array.from(
        { length: profile.teams },
        (_, index) => `${prefix}-team-${pad(index + 1, 5)}`
      ),
      workerIds: Array.from(
        { length: profile.workers },
        (_, index) => `${prefix}-w-${pad(index + 1, 6)}`
      ),
      dueCellId,
      sampleWorkerId: `${prefix}-w-000001`,
      sampleHostname: `${prefix}-1.scale.example`,
      trafficProbe,
      counts,
    }
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

async function readSeedCounts(
  client: PoolClient,
  prefix: string,
  profile: ScaleProfile
): Promise<SeededScale['counts']> {
  const one = async (sql: string, params: unknown[] = []): Promise<number> => {
    const { rows } = await client.query<{ n: string }>(sql, params)
    return Number(rows[0]?.n ?? 0)
  }
  return {
    cells: profile.cells + 1,
    teams: profile.teams,
    workers: profile.workers + 1,
    hostnames: Math.min(profile.hostnames, profile.workers),
    logs: await one('select count(*)::text as n from plane_logs where cell_id like $1', [
      `${prefix}-%`,
    ]),
    oldLogs: await one(
      `select count(*)::text as n from plane_logs
        where cell_id like $1 and created_at < now() - interval '7 days'`,
      [`${prefix}-%`]
    ),
    d1Ops: await one('select count(*)::text as n from plane_d1_ops where cell_id like $1', [
      `${prefix}-%`,
    ]),
    cellOps: await one('select count(*)::text as n from plane_cell_ops where cell_id like $1', [
      `${prefix}-%`,
    ]),
    auditEvents: await one(
      'select count(*)::text as n from plane_audit_events where action like $1',
      [`${prefix}.%`]
    ),
    trafficRows: await one(
      'select count(*)::text as n from plane_traffic_minute where cell_id like $1',
      [`${prefix}-%`]
    ),
    meterBatches: await one(
      'select count(*)::text as n from plane_meter_batches where cell_id like $1',
      [`${prefix}-%`]
    ),
    publications: await one(
      'select count(*)::text as n from plane_publications where cell_id like $1',
      [`${prefix}-%`]
    ),
    webhookDeliveries: await one(
      'select count(*)::text as n from plane_git_webhook_deliveries where delivery_id like $1',
      [`${prefix}-%`]
    ),
  }
}

/**
 * Remove fixture rows from a shared database. The scale test runs in a
 * dedicated schema and drops it instead; this exists for the standalone
 * `seed:scale` command, which may target a disposable database's public
 * schema.
 */
export async function resetScaleFixture(pool: Pool, prefix = SCALE_PREFIX): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query('begin')
    await client.query("select set_config('openflare.audit_prune', 'on', true)")
    const like = `${prefix}-%`
    await client.query('delete from plane_git_webhook_deliveries where delivery_id like $1', [like])
    await client.query('delete from plane_publications where cell_id like $1', [like])
    await client.query('delete from plane_meter_batches where cell_id like $1', [like])
    await client.query('delete from plane_traffic_rollup_dirty where cell_id like $1', [like])
    await client.query('delete from plane_traffic_path_day where cell_id like $1', [like])
    await client.query('delete from plane_traffic_country_day where cell_id like $1', [like])
    await client.query('delete from plane_traffic_day where cell_id like $1', [like])
    await client.query('delete from plane_traffic_minute where cell_id like $1', [like])
    await client.query('delete from plane_logs where cell_id like $1', [like])
    await client.query('delete from plane_d1_ops where cell_id like $1', [like])
    await client.query('delete from plane_cell_ops where cell_id like $1', [like])
    await client.query('delete from plane_audit_events where action like $1', [`${prefix}.%`])
    await client.query('delete from plane_hostnames where id like $1', [`${prefix}-host-%`])
    await client.query('delete from plane_versions where version_id like $1', [`${prefix}-%`])
    await client.query('delete from plane_workers where id like $1', [`${prefix}-%`])
    await client.query('delete from plane_teams where team_id like $1', [like])
    await client.query('delete from plane_cells where cell_id like $1', [like])
    await client.query('commit')
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}
