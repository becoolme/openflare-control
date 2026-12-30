import { workerLatencySeries } from '../workerLatency.js'
import { d1QuerySeries, d1QueryTotals } from '../d1QueryMetrics.js'
import { resourceHistory } from '../resourceHistory.js'
import { randomUUID } from 'node:crypto'
import type { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import type { CellReportInstanceSet, CellReportResources } from '../cellReport.js'
import { latestReportTs, metricsAggregateFromStore } from '../metrics/aggregate.js'
import { latestReportIntervalMs, sampleFreshness } from '../metrics/freshness.js'
import { type AdminDeps, rows, withAdvisoryLocks, workerId } from './context.js'
import { parseR2Stats, R2_STATS_TTL_MS } from './r2Stats.js'
import { reauthorizeApiKeyAfterWait } from './apiKeys.js'
import { isR2DataScope } from '../r2Scope.js'
import { filterRowsForTeamFeature } from '../featureGates.js'

/**
 * Meter rollups are per-minute buckets, so the bucket interval is the
 * sampling cadence the usage series exposes: `sampledAt` is the start of
 * the newest bucket contributing to the series and the next sample is due
 * one bucket later. (Batches inside a bucket arrive more often; the bucket
 * is the unit this API reads.)
 */
const METER_BUCKET_INTERVAL_MS = 60_000

/** Query-metrics chart windows, the same periods resource history offers. */
const queryPeriods = new Map([
  ['1h', { window: 3_600_000, step: 300_000 }],
  ['24h', { window: 24 * 3_600_000, step: 3_600_000 }],
  ['7d', { window: 168 * 3_600_000, step: 6 * 3_600_000 }],
])

/**
 * Stats surfaces. Values are real wherever the runtime reports them:
 * - request/error/latency/CPU/cold-start metrics come from the periodic
 *   cell report (falling back to ingested logs only when no report exists);
 * - D1 size/tables, queue backlog, workflow/DO instances come from the
 *   report's data-plane snapshot;
 * - R2 object counts are fetched on demand with an `R2_STATS` cell op
 *   (bucket ids are control-plane knowledge, so they cannot ride the
 *   desired-driven periodic report).
 * A value the runtime cannot measure is `null` with an explicit note, never
 * a fabricated number.
 */
/** Notes of the queue stats response. `noteCode` is the stable id the console
 * translates; `note` stays as the English fallback. */
export const QUEUE_STATS_NOTES = {
  queue_data_plane: 'queue depth and cumulative successful ACKs from the queue data plane',
  not_reported:
    'the runtime has not reported queue stats yet (it reports with each cell report; see sampleIntervalMs)',
} as const

export function registerStats(app: Hono, deps: AdminDeps): void {
  const windowFrom = (raw: string | null | undefined): number =>
    Math.min(Math.max(Math.trunc(Number(raw ?? '86400000')) || 86_400_000, 1000), 30 * 86_400_000)

  /**
   * Creation time of a team, the lower bound for every per-worker read
   * keyed by the deterministic worker id: series from a previous team
   * incarnation must not reattach to a recycled team id (the same guard
   * the team usage route applies). A team row that is somehow absent
   * bounds the read to empty instead of leaking an unbounded window.
   */
  const teamCreatedMs = async (team: string): Promise<number> => {
    const [row] = await rows(deps, 'select created_at from plane_teams where team_id=$1', [team])
    const createdMs = row?.created_at ? new Date(String(row.created_at)).getTime() : NaN
    return Number.isFinite(createdMs) ? createdMs : Date.now()
  }

  const clampedFrom = (untilMs: number, windowMs: number, notBeforeMs?: number): number =>
    Math.max(
      untilMs - windowMs,
      notBeforeMs !== undefined && Number.isFinite(notBeforeMs)
        ? notBeforeMs
        : Number.NEGATIVE_INFINITY
    )

  /** Null when the cell sent no report inside the window. */
  const reportMetrics = (
    cell: string,
    windowMs: number,
    worker?: string | null,
    notBeforeMs?: number,
    team?: string | null
  ) => {
    const untilMs = Date.now()
    // The window includes both ends; the store reads [from, to).
    const range = { cell, from: clampedFrom(untilMs, windowMs, notBeforeMs), to: untilMs + 1 }
    if (latestReportTs(deps.metrics, range.cell, range.from, range.to) === null) return null
    const aggregate = metricsAggregateFromStore(deps.metrics, {
      ...range,
      ...(worker ? { workerId: worker } : {}),
      ...(team ? { teamId: team } : {}),
    })
    return { ...aggregate, windowMs }
  }

  const loadResources = async (
    cell: string
  ): Promise<{ resources: CellReportResources; sampledAt: string | null } | null> => {
    const [row] = await rows(
      deps,
      'select payload, sampled_at from plane_cell_resources where cell_id=$1',
      [cell]
    )
    if (!row) return null
    return {
      resources: row.payload as CellReportResources,
      // pg hands timestamptz back as a Date; String(Date) drops milliseconds.
      sampledAt: row.sampled_at
        ? (row.sampled_at instanceof Date
            ? row.sampled_at
            : new Date(String(row.sampled_at))
          ).toISOString()
        : null,
    }
  }

  const metrics = async (
    cell: string,
    worker?: string | null,
    window?: string | null,
    notBeforeMs?: number,
    team?: string | null
  ) => {
    const windowMs = windowFrom(window)
    const recorded = reportMetrics(cell, windowMs, worker, notBeforeMs, team)
    if (recorded) return recorded
    // Older cells before the report channel existed: logs are the only
    // source of request/error counts.
    const since = clampedFrom(Date.now(), windowMs, notBeforeMs)
    const [row] = await rows(
      deps,
      `select
         count(*) filter (where kind='request')::int as requests,
         count(*) filter (where kind='request' and coalesce(outcome,'') <> 'ok')::int as errors,
         count(*) filter (where status >= 500)::int as server_errors,
         max(ts_ms) as last_event_ms
       from plane_logs
       where cell_id=$1 and ($2::text is null or worker_id=$2) and ts_ms >= $3
         and ($4::text is null or left(worker_id, length($4) + 1) = $4 || ':')`,
      [cell, worker ?? null, since, team ?? null]
    )
    return {
      windowMs,
      requests: Number(row?.requests ?? 0),
      errors: Number(row?.errors ?? 0),
      serverErrors: Number(row?.server_errors ?? 0),
      exceptions: 0,
      requestBytes: 0,
      responseBytes: 0,
      inflight: 0,
      cpuMs: null,
      coldStarts: null,
      hibernatedTenants: null,
      launches: null,
      latency: { p50: null, p99: null },
      durationCount: 0,
      durationSumSeconds: 0,
      lastEventAt: row?.last_event_ms ? new Date(Number(row.last_event_ms)).toISOString() : null,
      // Logs arrive continuously, not on the cell-report cadence, so there
      // is no sampling interval to report; `sampledAt` is the newest log.
      sampledAt: row?.last_event_ms ? new Date(Number(row.last_event_ms)).toISOString() : null,
      sampleIntervalMs: null,
      nextExpectedSampleAt: null,
      source: 'logs' as const,
      note: team
        ? 'fallback: request/error counts come from ingested logs for this team; the runtime report has not arrived yet, so CPU, cold starts and latency are unavailable'
        : 'fallback: request/error counts come from ingested logs; the runtime report has not arrived yet, so per-worker CPU, cold starts and latency are unavailable',
      workers: [],
    }
  }

  /**
   * Per-worker usage aggregates from the per-minute rollups folded in at
   * meter ingest (plane_meter_usage_rollups, counted from
   * plane_meter_batches). Entries are delta windows already — summing the
   * rollup buckets over the requested window yields totals without double
   * counting, and the (cell,pod,boot,seq) dedupe at ingestion keeps replays
   * idempotent. Window bounds apply to the minute bucket holding the lower
   * bound, so an edge may include up to 59s before the exact bound.
   */
  app.get('/api/v1/cells/:cellId/usage', async (c) => {
    const windowMs = windowFrom(c.req.query('windowMs'))
    const team = c.req.query('teamId') ?? null
    const [usage] = await rows(
      deps,
      `
      with batches as materialized (
        select coalesce(sum(batches),0)::int as batches,
          min(first_window_start) as "oldestWindow",max(last_window_end) as "newestWindow"
        from plane_meter_batch_rollups
        where cell_id=$1
          and bucket_start>=date_trunc('minute',(now()-$2::bigint*interval '1 millisecond') at time zone 'UTC') at time zone 'UTC'
          and bucket_start<=date_trunc('minute',now() at time zone 'UTC') at time zone 'UTC'
      ), entries as materialized (
        select worker_id,requests,errors,request_bytes,response_bytes,cron_invocations,subrequests,entries as entry_count
        from plane_meter_usage_rollups
        where cell_id=$1
          and bucket_start>=date_trunc('minute',(now()-$2::bigint*interval '1 millisecond') at time zone 'UTC') at time zone 'UTC'
          and bucket_start<=date_trunc('minute',now() at time zone 'UTC') at time zone 'UTC'
          and ($3::text is null or team_id=$3)
      ), totals as (
        select worker_id,sum(requests) as requests,
          sum(errors) as errors,
          sum(request_bytes) as request_bytes,
          sum(response_bytes) as response_bytes,
          sum(cron_invocations) as crons
        from entries group by worker_id
      ), calls as (
        select worker_id,k,sum(v::numeric) as total from entries
        cross join lateral jsonb_each_text(subrequests) s(k,v) group by worker_id,k
      ), kinds as (
        select worker_id,jsonb_object_agg(k,total) as subrequests from calls group by worker_id
      )
      select batches.batches,coalesce((select sum(entry_count)::int from entries),0) as entries,
        batches."oldestWindow",batches."newestWindow",
        coalesce((select jsonb_agg(jsonb_build_object('workerId',worker_id,'requests',requests,
          'errors',errors,'requestBytes',request_bytes,'responseBytes',response_bytes,
          'cronInvocations',crons,'subrequests',coalesce(kinds.subrequests,'{}')) order by requests desc,worker_id)
          from totals left join kinds using(worker_id)),'[]') as workers from batches`,
      [c.req.param('cellId'), windowMs, team]
    )
    return c.json({ data: { windowMs, ...usage } })
  })

  app.get('/api/v1/cells/:cellId/teams/:teamId/workers/:name/usage/series', async (c) => {
    const { cellId, teamId, name } = c.req.param()
    const windowMs = windowFrom(c.req.query('windowMs'))
    const stepMs = windowMs <= 3_600_000 ? 60_000 : windowMs <= 86_400_000 ? 3_600_000 : 86_400_000
    const metric = c.req.query('metric') ?? 'traffic'
    if (metric === 'latency') {
      return c.json({
        data: workerLatencySeries(
          deps.metrics,
          cellId,
          workerId(teamId, name),
          windowMs,
          stepMs,
          await teamCreatedMs(teamId)
        ),
      })
    }
    if (metric !== 'traffic') throw new OfControlError(400, 'metric must be traffic or latency')
    // Subrequest counts ride the same meter entries as a binding_type->count
    // map (scraped from of-provider's own exposition via the cell's
    // meter_sources). Fold them per bucket with the same delta-sum semantics
    // as the sibling counters; a point with no binding traffic carries {}.
    // Per-worker CPU milliseconds and cold-start counts are optional meter
    // entry fields: summing only reported values keeps a bucket with none
    // reported as null, distinct from a reported zero.
    // The team row bounds the window from below (as in teamUsage and the
    // quota evaluator): rollups key on the deterministic worker id with no
    // FK to plane_teams, so buckets from a previous owner of a recycled team
    // id must not become readable by a same-named worker under the new team.
    // A missing team row yields no points rather than unguarded history.
    const samples = await rows(
      deps,
      `with entries as materialized (
        select floor(extract(epoch from r.bucket_start) * 1000 / $4::bigint)::bigint * $4::bigint as start_ms,
          r.bucket_start,r.requests,r.errors,r.response_bytes,r.cron_invocations,r.subrequests,
          r.cpu_ms,r.cold_starts
        from plane_meter_usage_rollups r
        join plane_teams t on t.team_id=$5
        where r.cell_id=$1 and r.worker_id=$3
          and r.bucket_start>=date_trunc('minute',(greatest(now() - $2::bigint * interval '1 millisecond', t.created_at)) at time zone 'UTC') at time zone 'UTC'
          and r.bucket_start<=date_trunc('minute',now() at time zone 'UTC') at time zone 'UTC'
      ), totals as (
        select start_ms,max(bucket_start) as last_bucket_start,
          sum(requests) as requests, sum(errors) as errors,
          sum(response_bytes) as response_bytes,
          sum(cron_invocations) as crons,
          case when count(cpu_ms) > 0 then sum(cpu_ms) end as cpu_ms,
          case when count(cold_starts) > 0 then sum(cold_starts) end as cold_starts
        from entries group by 1
      ), calls as (
        select start_ms,k,sum(v::numeric) as total from entries
        cross join lateral jsonb_each_text(subrequests) s(k,v) group by 1,2
      ), kinds as (
        select start_ms,jsonb_object_agg(k,total) as subrequests from calls group by 1
      )
      select totals.start_ms,totals.last_bucket_start,requests,errors,response_bytes,crons,
        coalesce(kinds.subrequests,'{}') as subrequests,cpu_ms,cold_starts
      from totals left join kinds using(start_ms) order by 1`,
      [cellId, windowMs, workerId(teamId, name), stepMs, teamId]
    )
    const newestBucketMs = samples.reduce<number | null>((latest, row) => {
      const ms = row.last_bucket_start ? new Date(String(row.last_bucket_start)).getTime() : NaN
      return Number.isFinite(ms) && (latest === null || ms > latest) ? ms : latest
    }, null)
    return c.json({
      data: {
        windowMs,
        stepMs,
        source: 'meter',
        ...sampleFreshness(newestBucketMs, METER_BUCKET_INTERVAL_MS),
        points: samples.map((row) => ({
          startMs: Number(row.start_ms),
          requests: Number(row.requests),
          errors: Number(row.errors),
          responseBytes: Number(row.response_bytes),
          cronInvocations: Number(row.crons),
          subrequests: Object.fromEntries(
            Object.entries(row.subrequests ?? {}).map(([k, v]) => [k, Number(v)])
          ),
          // Null means no meter entry in this bucket reported the measurement
          // (an older runtime, or a bucket before instrumentation); 0 is a
          // reported zero.
          cpuMs: row.cpu_ms === null ? null : Number(row.cpu_ms),
          coldStarts: row.cold_starts === null ? null : Number(row.cold_starts),
        })),
      },
    })
  })

  app.get('/api/v1/cells/:cellId/metrics', async (c) => {
    const team = c.req.query('teamId') || null
    const data = await metrics(
      c.req.param('cellId'),
      c.req.query('workerId'),
      c.req.query('windowMs'),
      team ? await teamCreatedMs(team) : undefined,
      team
    )
    return c.json({ data })
  })

  app.get('/api/v1/cells/:cellId/teams/:teamId/workers/:name/metrics', async (c) => {
    const { cellId, teamId, name } = c.req.param()
    const data = await metrics(
      cellId,
      workerId(teamId, name),
      c.req.query('windowMs'),
      await teamCreatedMs(teamId)
    )
    return c.json({ data })
  })

  app.get('/api/v1/cells/:cellId/d1/databases/:databaseId/stats', async (c) => {
    const cell = c.req.param('cellId')
    const id = c.req.param('databaseId')
    const [db] = await rows(
      deps,
      'select database_id,created_at from plane_d1_databases where database_id=$1 and cluster_id=$2',
      [id, cell]
    )
    if (!db) throw new OfControlError(404, 'D1 database not found')
    if (c.req.query('history') !== undefined)
      return c.json({
        data: await resourceHistory(
          deps,
          cell,
          'd1',
          id,
          db.created_at as Date,
          c.req.query('history')!
        ),
      })
    if (c.req.query('queryHistory') !== undefined) {
      const range = queryPeriods.get(c.req.query('queryHistory')!)
      if (!range) throw new OfControlError(400, 'queryHistory must be 1h, 24h or 7d')
      return c.json({
        data: d1QuerySeries(deps.metrics, cell, id, range.window, range.step),
      })
    }
    const [ops] = await rows(
      deps,
      `select count(*)::int as total,
              count(*) filter (where status='PENDING')::int as pending,
              count(*) filter (where status='FAILED')::int as failed,
              count(*) filter (
                where kind='MIGRATIONS_APPLY' and status='PENDING'
                  and (expires_at is null or expires_at > now())
              )::int as pending_migrations,
              max(created_at) as last_op_at
         from plane_d1_ops where cell_id=$1 and database_id=$2`,
      [cell, id]
    )
    const snapshot = await loadResources(cell)
    const stats = snapshot?.resources.d1[id]
    // Whole-window query totals for the overview cards; null when the runtime
    // is too old to count queries or none were observed in the window.
    const queries24h = d1QueryTotals(deps.metrics, cell, id, 24 * 3_600_000)
    return c.json({
      data: {
        databaseId: id,
        ops: Number(ops?.total ?? 0),
        pendingOps: Number(ops?.pending ?? 0),
        failedOps: Number(ops?.failed ?? 0),
        lastOpAt: ops?.last_op_at ?? null,
        pendingMigrations: Number(ops?.pending_migrations ?? 0),
        sizeBytes: stats?.sizeBytes ?? null,
        pageCount: stats?.pageCount ?? null,
        pageSize: stats?.pageSize ?? null,
        tableCount: stats?.tableCount ?? null,
        tables: stats?.tables ?? null,
        indexCount: stats?.indexCount ?? null,
        userVersion: stats?.userVersion ?? null,
        queries24h,
        sampledAt: stats ? snapshot?.sampledAt : null,
        note: stats
          ? 'size/tables from the D1 data plane; op counts from the control-plane ledger; query counters measure statements executed on the cell (reads are SQLite readonly-verdict statements, rows read are result rows not rows examined)'
          : 'the runtime has not reported D1 stats yet (it reports every collection interval)',
      },
    })
  })

  app.get('/api/v1/cells/:cellId/r2/buckets/:bucketName/stats', async (c) => {
    const cell = c.req.param('cellId')
    const name = c.req.param('bucketName')
    const [bucket] = await rows(
      deps,
      `select b.*, (m.bucket_id is null or (m.initialized and m.detach_op is null)) as backend_ready
       from plane_r2_buckets b left join plane_r2_mounts m using(bucket_id)
       where bucket_name=$1 and cluster_id=$2`,
      [name, cell]
    )
    if (!bucket) throw new OfControlError(404, 'R2 bucket not found')
    if (c.req.query('history') !== undefined)
      return c.json({
        data: await resourceHistory(
          deps,
          cell,
          'r2',
          String(bucket.bucket_id),
          bucket.created_at as Date,
          c.req.query('history')!
        ),
      })
    if (!bucket.backend_ready) throw new OfControlError(409, 'R2 proxy backend is not ready')
    const [ops] = await rows(
      deps,
      `select count(*)::int as total,
              count(*) filter (where status='PENDING')::int as pending,
              count(*) filter (where status='FAILED')::int as failed,
              count(*) filter (
                where kind in ('R2_LIST','R2_PUT')
                  and created_at >= now() - interval '24 hours'
              )::int as class_a,
              count(*) filter (
                where kind in ('R2_GET','R2_HEAD')
                  and created_at >= now() - interval '24 hours'
              )::int as class_b,
              max(created_at) as last_op_at
         from plane_cell_ops
        where cell_id=$1 and resource_key=$2
          and kind in ('R2_LIST','R2_HEAD','R2_GET','R2_PUT','R2_DELETE')`,
      [cell, bucket.bucket_id]
    )
    const waitMs = Math.min(Math.max(Number(c.req.query('waitMs') ?? '5000') || 0, 0), 15_000)
    const refresh = c.req.query('refresh') === '1'
    const [cached] = await rows(
      deps,
      `select result, status, created_at from plane_cell_ops
        where cell_id=$1 and resource_key=$2 and kind='R2_STATS' and status='DONE'
        order by seq desc limit 1`,
      [cell, bucket.bucket_id]
    )
    let stats = parseR2Stats(cached?.result, cached?.created_at)
    const stale = !stats || Date.now() - stats.sampledAtMs > R2_STATS_TTL_MS
    let pending = false
    let opError: string | null = null
    let waited = false
    if ((refresh || stale) && waitMs > 0) {
      const [cellRow] = await rows(deps, 'select capabilities from plane_cells where cell_id=$1', [
        cell,
      ])
      const caps = (cellRow?.capabilities ?? {}) as Record<string, unknown>
      if (caps.r2 === true && !isR2DataScope(String(bucket.team_id), String(bucket.bucket_id))) {
        opError =
          'bucket identity is not supported by this cell runtime; migrate or recreate the bucket'
      } else if (caps.r2 === true) {
        // Coalesce concurrent refreshes: wait on an in-flight op instead of
        // enqueueing one scan per console request. The pending-select and the
        // insert must be one critical section — separate awaits let every
        // concurrent refresher see no pending op and mint its own scan.
        const opId = await withAdvisoryLocks(
          deps,
          [`r2-stats:${cell}:${String(bucket.bucket_id)}`],
          async (client) => {
            const {
              rows: [pendingOp],
            } = await client.query<{ id: string }>(
              `select id from plane_cell_ops
                where cell_id=$1 and resource_key=$2 and kind='R2_STATS' and status='PENDING'
                  and (expires_at is null or expires_at > now())
                order by seq desc limit 1`,
              [cell, bucket.bucket_id]
            )
            if (pendingOp) return pendingOp.id
            const created = randomUUID()
            await client.query(
              `insert into plane_cell_ops
                 (id, cell_id, worker_id, resource_key, kind, payload, expires_at, team_id)
               values ($1,$2,'',$3,'R2_STATS',$4, now() + interval '30 seconds', $5)`,
              [
                created,
                cell,
                bucket.bucket_id,
                { tenantId: bucket.team_id, bucketId: bucket.bucket_id },
                bucket.team_id,
              ]
            )
            return created
          }
        )
        pending = true
        // Any outcome of the wait path (completed, failed or still
        // pending) is re-authorized below before it is returned.
        waited = true
        const deadline = Date.now() + waitMs
        while (Date.now() < deadline) {
          const [op] = await rows(
            deps,
            'select status, result, error, created_at from plane_cell_ops where id=$1',
            [opId]
          )
          if (op?.status === 'DONE') {
            const completed = parseR2Stats(op.result, op.created_at)
            if (completed) stats = completed
            else opError = 'cell returned invalid bucket stats'
            pending = false
            break
          }
          if (op?.status === 'FAILED' || op?.status === 'EXPIRED') {
            pending = false
            opError = String(op.error ?? op.status)
            break
          }
          await new Promise((r) => setTimeout(r, 100))
        }
      } else if (!stats) {
        opError = 'cell does not advertise the r2 capability'
      }
    }
    // A scan result learned only after waiting must not reach a key that
    // was revoked, narrowed or expired while the handler waited on the
    // cell (the same recheck the unified ops poll applies).
    if (waited) await reauthorizeApiKeyAfterWait(c, deps)
    const sampleIsStale = stats ? Date.now() - stats.sampledAtMs > R2_STATS_TTL_MS : null
    return c.json({
      data: {
        bucketName: name,
        ops: Number(ops?.total ?? 0),
        pendingOps: Number(ops?.pending ?? 0),
        failedOps: Number(ops?.failed ?? 0),
        classAOps: Number(ops?.class_a ?? 0),
        classBOps: Number(ops?.class_b ?? 0),
        lastOpAt: ops?.last_op_at ?? null,
        objects: stats?.objects ?? null,
        sizeBytes: stats?.sizeBytes ?? null,
        truncated: stats?.truncated ?? null,
        sampledAt: stats ? new Date(stats.sampledAtMs).toISOString() : null,
        stale: sampleIsStale,
        pending,
        error: opError,
        note: stats
          ? sampleIsStale
            ? 'cached R2 stats; refresh with refresh=1&waitMs=... to rescan the bucket'
            : 'object/size counts from a bounded R2 list scan; class A/B from the control-plane op ledger'
          : opError
            ? `bucket stats unavailable: ${opError}`
            : pending
              ? 'the R2 stats op is still pending on the cell'
              : 'no R2 stats yet; request one with waitMs (add refresh=1 to bypass the cache)',
      },
    })
  })

  app.get('/api/v1/cells/:cellId/queues/:queueId/stats', async (c) => {
    const cell = c.req.param('cellId')
    const id = c.req.param('queueId')
    const [queue] = await rows(
      deps,
      'select * from plane_queues where queue_id=$1 and cluster_id=$2',
      [id, cell]
    )
    if (!queue) throw new OfControlError(404, 'Queue not found')
    if (c.req.query('history') !== undefined)
      return c.json({
        data: await resourceHistory(
          deps,
          cell,
          'queue',
          id,
          queue.created_at as Date,
          c.req.query('history')!
        ),
      })
    // Only the ACTIVE version of workers on this cell binds the queue;
    // inactive versions must not inflate the producer/consumer lists.
    const consumerWorkers = await rows(
      deps,
      `select w.id as "workerId", w.team_id as "teamId", w.name,
              c->'maxBatchSize' as "maxBatchSize",
              c->'maxBatchTimeoutMs' as "maxBatchTimeoutMs",
              c->'maxRetries' as "maxRetries",
              c->'retryDelaySeconds' as "retryDelaySeconds",
              c->'maxConcurrency' as "maxConcurrency",
              c->>'deadLetterQueueId' as "deadLetterQueueId"
         from plane_workers w
         join plane_versions v on v.version_id = w.active_version_id,
              jsonb_array_elements(
                case when jsonb_typeof(v.row->'queueConsumers')='array'
                  then v.row->'queueConsumers' else '[]'::jsonb end
              ) c
        where w.cluster_id=$1 and c->>'queueId'=$2
        order by w.team_id, w.name`,
      [cell, id]
    )
    // Producer bindings are typed 'QUEUE' (bindingSchema); one row per Worker
    // with the binding names it uses for this queue.
    const producerWorkers = await rows(
      deps,
      `select w.id as "workerId", w.team_id as "teamId", w.name,
              array_agg(b->>'name' order by b->>'name') as bindings
         from plane_workers w
         join plane_versions v on v.version_id = w.active_version_id,
              jsonb_array_elements(
                case when jsonb_typeof(v.row->'bindings')='array'
                  then v.row->'bindings' else '[]'::jsonb end
              ) b
        where w.cluster_id=$1 and b->>'type'='QUEUE' and b->>'resourceId'=$2
        group by w.id, w.team_id, w.name
        order by w.team_id, w.name`,
      [cell, id]
    )
    const snapshot = await loadResources(cell)
    const stats = snapshot?.resources.queues[id]
    const oldest = stats?.oldestMessageTimestampMs ?? null
    // Queue gauges ride the periodic cell report, so their cadence is the
    // cell's observed report interval: anchored at this snapshot's sample
    // time when one exists, otherwise the cell's latest observed interval
    // (with no sample yet there is no due time to anchor, only the cadence
    // a reader can expect the first sample on).
    const sampledMs = stats && snapshot?.sampledAt ? new Date(snapshot.sampledAt).getTime() : NaN
    const lookbackMs = 30 * 86_400_000
    const sampleIntervalMs = Number.isFinite(sampledMs)
      ? latestReportIntervalMs(deps.metrics, cell, sampledMs - lookbackMs, sampledMs + 1, sampledMs)
      : latestReportIntervalMs(deps.metrics, cell, Date.now() - lookbackMs, Date.now() + 1)
    return c.json({
      data: {
        queueId: id,
        deliveryDelaySeconds: queue.delivery_delay_seconds,
        messageRetentionMs: stats?.messageRetentionMs ?? null,
        consumers: consumerWorkers.length,
        producers: producerWorkers.length,
        consumerWorkers,
        producerWorkers,
        backlog: stats?.backlog ?? null,
        backlogBytes: stats?.backlogBytes ?? null,
        visible: stats?.visible ?? null,
        inFlight: stats?.inFlight ?? null,
        delayed: stats?.delayed ?? null,
        oldestMessageAgeMs: oldest === null ? null : Math.max(0, Date.now() - oldest),
        deadLetterDepth: stats?.dead ?? null,
        delivered: stats?.delivered ?? null,
        ...sampleFreshness(Number.isFinite(sampledMs) ? sampledMs : null, sampleIntervalMs),
        noteCode: stats ? 'queue_data_plane' : 'not_reported',
        note: QUEUE_STATS_NOTES[stats ? 'queue_data_plane' : 'not_reported'],
      },
    })
  })

  app.get(
    '/api/v1/cells/:cellId/teams/:teamId/workers/:name/workflows/:workflowName/stats',
    async (c) => {
      const cell = c.req.param('cellId')
      const id = workerId(c.req.param('teamId'), c.req.param('name'))
      const workflowName = c.req.param('workflowName')
      const [workflow] = await rows(
        deps,
        'select * from plane_workflows where worker_id=$1 and name=$2 and cluster_id=$3',
        [id, workflowName, cell]
      )
      if (!workflow) throw new OfControlError(404, 'Workflow not found')
      if (c.req.query('history') !== undefined)
        return c.json({
          data: await resourceHistory(
            deps,
            cell,
            'workflow',
            // Resource series are keyed by execution Worker and workflow name.
            `${String(workflow.service_worker_id ?? id)}/${workflowName}`,
            workflow.created_at as Date,
            c.req.query('history')!
          ),
        })
      const [ops] = await rows(
        deps,
        `select count(*)::int as total,
                count(*) filter (where status='PENDING')::int as pending,
                count(*) filter (where status='FAILED')::int as failed
           from plane_cell_ops
          where cell_id=$1 and worker_id=$2 and resource_key=$3 and kind like 'WF\\_%'`,
        [cell, id, workflowName]
      )
      const snapshot = await loadResources(cell)
      const wfSets = snapshot?.resources.workflows[String(workflow.service_worker_id ?? id)]
      // `__proto__` is a legal identifier here — index with hasOwn so a
      // class name can't read Object.prototype and turn counts into NaN.
      const set = wfSets && Object.hasOwn(wfSets, workflowName) ? wfSets[workflowName] : undefined
      return c.json({
        data: {
          workflow: workflowName,
          className: workflow.class_name,
          ops: Number(ops?.total ?? 0),
          pendingOps: Number(ops?.pending ?? 0),
          failedOps: Number(ops?.failed ?? 0),
          instances: set?.instanceCount ?? null,
          storageBytes: set?.storageBytes ?? null,
          truncated: set?.truncated ?? null,
          sampledAt:
            set && Number.isFinite(new Date(set.sampledAtMs).getTime())
              ? new Date(set.sampledAtMs).toISOString()
              : null,
          runningInstances: set?.workflowStates?.running ?? null,
          waitingInstances: set?.workflowStates?.waiting ?? null,
          completedInstances: set?.workflowStates?.completed ?? null,
          erroredInstances: set?.workflowStates?.errored ?? null,
          note: set
            ? 'instance storage and committed engine workflow states from the class directory'
            : 'the runtime has not reported workflow instances yet',
        },
      })
    }
  )

  app.get('/api/v1/cells/:cellId/durable-objects/:className/stats', async (c) => {
    const cell = c.req.param('cellId')
    const className = c.req.param('className')
    const owner = c.req.query('workerId') ?? null
    // Classes of paused or never-deployed Workers stay visible (the class
    // list does not filter them either); `active` tells the console why no
    // instance data arrives for them.
    const declaredRows = await rows(
      deps,
      `select w.id,w.team_id,c.created_at,
              (w.status='ACTIVE' and w.active_version_id is not null) as active
         from plane_workers w
         join plane_do_classes c on c.worker_id = w.id
        where w.cluster_id=$1 and c.class_name=$2 and ($3::text is null or w.id=$3)
        order by w.id`,
      [cell, className, owner]
    )
    const declared = filterRowsForTeamFeature(
      deps.featureFlags,
      'durableObjects',
      declaredRows,
      (row) => (typeof row.team_id === 'string' ? row.team_id : null)
    )
    if (declared.length === 0) {
      throw new OfControlError(404, 'Durable Object class not found')
    }
    if (c.req.query('history') !== undefined) {
      // Unpinned: a single ACTIVE declaration still resolves (paused or
      // undeployed declarations no longer hide it); 409 only if still ambiguous.
      const active = declared.filter((w) => w.active === true)
      const pick = declared.length === 1 ? declared : active
      if (pick.length !== 1) throw new OfControlError(409, 'Select a workerId for this class')
      const cls = pick[0]!
      return c.json({
        data: await resourceHistory(
          deps,
          cell,
          'do',
          // Resource series are keyed by owning Worker and class name.
          `${String(cls.id)}/${className}`,
          cls.created_at as Date,
          c.req.query('history')!
        ),
      })
    }
    // Only bindings that target one of the declaring Workers' class, from
    // Workers of that declaring Worker's own team: refs never leak other
    // teams' worker ids or binding names, and the count matches the refs.
    const bindingRows = await rows(
      deps,
      `select w.id as "workerId", b->>'name' as name, b->>'resourceId' as "resourceId"
         from plane_workers w join plane_versions v on v.worker_id=w.id and v.version_id = w.active_version_id,
              jsonb_array_elements(coalesce(v.row->'bindings','[]'::jsonb)) b,
              plane_workers o
        where w.cluster_id=$1 and b->>'type'='DO'
          and o.id = any($2::text[]) and b->>'resourceId' = o.id || ':' || $3
          and w.team_id = o.team_id
        order by w.id, b->>'name'`,
      [cell, declared.map((w) => String(w.id)), className]
    )
    const snapshot = await loadResources(cell)
    const sets = declared
      .map((w) => {
        const bucket = snapshot?.resources.durableObjects[w.id as string]
        return bucket && Object.hasOwn(bucket, className) ? bucket[className] : undefined
      })
      .filter((s): s is CellReportInstanceSet => Boolean(s))
    const instances = sets.reduce((n, s) => n + s.instanceCount, 0)
    const storageBytes = sets.reduce((n, s) => n + s.storageBytes, 0)
    return c.json({
      data: {
        className,
        workers: declared.length,
        bindings: bindingRows.length,
        declarations: declared.map((w) => ({ workerId: String(w.id), active: w.active === true })),
        bindingRefs: bindingRows.map((b) => ({
          workerId: String(b.workerId),
          name: String(b.name ?? ''),
          classWorkerId: String(b.resourceId ?? '').replace(/:[^:]*$/, ''),
        })),
        instances: sets.length > 0 ? instances : null,
        activeInstances:
          sets.length === declared.length && sets.every((s) => s.activeInstances !== undefined)
            ? sets.reduce((n, s) => n + s.activeInstances!, 0)
            : null,
        storageBytes: sets.length > 0 ? storageBytes : null,
        truncated: sets.some((s) => s.truncated),
        sampledAt: snapshot?.sampledAt ?? null,
        note:
          sets.length > 0
            ? 'instances/storage from declared class dirs; active instances have open stores in the serving engine'
            : 'the runtime has not reported DO instances yet',
      },
    })
  })

  const instanceList = async (
    cell: string,
    kind: 'workflow' | 'durableObject',
    name: string,
    owner: string | null
  ): Promise<{
    instances: { id: string; bytes: number; workerId: string }[]
    total: number
    storageBytes: number
    truncated: boolean
    sampledAt: string | null
    waiting: boolean
  }> => {
    const snapshot = await loadResources(cell)
    const pairs: { workerId: string; set: CellReportInstanceSet | undefined }[] = []
    if (kind === 'workflow') {
      const workflowRows = await rows(
        deps,
        'select worker_id,service_worker_id,team_id from plane_workflows where cluster_id=$1 and name=$2 and ($3::text is null or worker_id=$3)',
        [cell, name, owner]
      )
      const workflows = filterRowsForTeamFeature(
        deps.featureFlags,
        'workflows',
        workflowRows,
        (row) => (typeof row.team_id === 'string' ? row.team_id : null)
      )
      for (const w of workflows) {
        const wfSets = snapshot?.resources.workflows[String(w.service_worker_id ?? w.worker_id)]
        // `__proto__` is a legal identifier here — index with hasOwn.
        const set = wfSets && Object.hasOwn(wfSets, name) ? wfSets[name] : undefined
        pairs.push({ workerId: w.worker_id as string, set })
      }
    } else {
      const workerRows = await rows(
        deps,
        `select w.id,w.team_id
           from plane_workers w
           join plane_do_classes c on c.worker_id=w.id
          where w.cluster_id=$1 and c.class_name=$2 and ($3::text is null or w.id=$3)`,
        [cell, name, owner]
      )
      const workers = filterRowsForTeamFeature(
        deps.featureFlags,
        'durableObjects',
        workerRows,
        (row) => (typeof row.team_id === 'string' ? row.team_id : null)
      )
      for (const w of workers) {
        const bucket = snapshot?.resources.durableObjects[w.id as string]
        const set = bucket && Object.hasOwn(bucket, name) ? bucket[name] : undefined
        pairs.push({ workerId: w.id as string, set })
      }
    }
    const instances = pairs.flatMap(({ workerId, set }) =>
      (set?.instances ?? []).map((i) => ({ id: i.id, bytes: i.bytes, workerId }))
    )
    return {
      instances,
      total: pairs.reduce((n, { set }) => n + (set?.instanceCount ?? 0), 0),
      storageBytes: pairs.reduce((n, { set }) => n + (set?.storageBytes ?? 0), 0),
      truncated: pairs.some(({ set }) => set?.truncated === true),
      sampledAt: snapshot?.sampledAt ?? null,
      waiting: pairs.length === 0 || pairs.every(({ set }) => !set),
    }
  }

  app.get('/api/v1/cells/:cellId/workflows/:name/instances', async (c) => {
    const cell = c.req.param('cellId')
    const name = c.req.param('name')
    const owner = c.req.query('workerId') ?? null
    const workflowRows = await rows(
      deps,
      'select worker_id,service_worker_id,team_id from plane_workflows where cluster_id=$1 and name=$2 and ($3::text is null or worker_id=$3)',
      [cell, name, owner]
    )
    const workflows = filterRowsForTeamFeature(
      deps.featureFlags,
      'workflows',
      workflowRows,
      (row) => (typeof row.team_id === 'string' ? row.team_id : null)
    )
    if (workflows.length === 0) throw new OfControlError(404, 'Workflow not found')
    const list = await instanceList(cell, 'workflow', name, owner)
    return c.json({
      data: {
        workflow: name,
        ...list,
        note: list.waiting
          ? 'the runtime has not reported instances yet (collection runs every interval)'
          : 'instance ids are the engine class-dir file stems',
      },
    })
  })

  app.get('/api/v1/cells/:cellId/durable-objects/:className/instances', async (c) => {
    const cell = c.req.param('cellId')
    const className = c.req.param('className')
    const owner = c.req.query('workerId') ?? null
    const declaredRows = await rows(
      deps,
      `select w.id,w.team_id
         from plane_workers w
         join plane_do_classes c on c.worker_id = w.id
        where w.cluster_id=$1 and c.class_name=$2 and ($3::text is null or w.id=$3)`,
      [cell, className, owner]
    )
    const declared = filterRowsForTeamFeature(
      deps.featureFlags,
      'durableObjects',
      declaredRows,
      (row) => (typeof row.team_id === 'string' ? row.team_id : null)
    )
    if (declared.length === 0) {
      throw new OfControlError(404, 'Durable Object class not found')
    }
    const list = await instanceList(cell, 'durableObject', className, owner)
    return c.json({
      data: {
        className,
        ...list,
        note: list.waiting
          ? 'the runtime has not reported instances yet (collection runs every interval)'
          : 'instance ids are the DO class-dir sqlite stems',
      },
    })
  })
}
