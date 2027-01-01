import { storeEdgeCounts } from '../edgeAnalytics.js'
import { storeCellReport } from '../resourceHistory.js'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { cellReportSchema } from '../cellReport.js'
import { MAX_REPORT_AGE_MS, MAX_REPORT_FUTURE_SKEW_MS } from '../cellReportScope.js'
import { containerStatusPushSchema, storeContainerStatus } from '../containerStatus.js'
import { trafficReportSchema } from '../traffic/schema.js'
import { ingestTraffic } from '../traffic/store.js'
import type { Pool } from 'pg'
import { validationIssueDetail, withAdvisoryLocks } from '../admin/context.js'
import { readJson } from '../requestJson.js'
import { INTERNAL_LOG_KIND, isInternalPollRecord } from '../logstore/internal.js'
import { parsePushRecords } from '../logstore/push.js'
import type { LogWriteRecord } from '../logstore/types.js'
import { remapExceptionLogRecords } from '../sourceMapIngest.js'

import type { AppDeps } from '../routes.js'
import { sqlFragment } from '../sqlFragment.js'

type ErrorResponder = (c: Context, error: unknown) => Response
type CellAuthenticator = (c: Context, deps: AppDeps) => Promise<string>

const meterBatchSchema = z
  .object({
    schemaVersion: z.number().int().min(1),
    podId: z.string().min(1).max(256),
    bootId: z.string().min(1).max(256),
    seq: z.number().int().min(0),
    windowStart: z.string().min(1).max(64),
    windowEnd: z.string().min(1).max(64),
    entries: z
      .array(
        z
          .object({
            workerId: z.string().min(1).max(512),
            requests: z.number().int().min(0),
            requestBytes: z.number().int().min(0),
            responseBytes: z.number().int().min(0),
            subrequests: z.record(z.string(), z.number().int().min(0)),
            cronInvocations: z.number().int().min(0),
            errors: z.number().int().min(0),
            // Optional so older cells keep validating. Absent means the
            // runtime did not measure the field for this entry, which the
            // usage series exposes as null rather than a fabricated zero.
            cpuMs: z.number().int().min(0).optional(),
            coldStarts: z.number().int().min(0).optional(),
          })
          .strict()
      )
      .max(4096),
  })
  .strict()

/**
 * Tolerated clock skew between a cell and the plane when matching a meter
 * window against a worker placement. It bounds how far outside its tenure a
 * cell can attribute usage to a worker it owned.
 */
const METER_PLACEMENT_SKEW_MS = 120_000

/**
 * Worker ids the cell owned for the whole of [windowStart, windowEnd] (within
 * the skew allowance), per the append-only plane_worker_placements history.
 * Usage is attributed to windowStart, so a window that merely overlaps a
 * placement could backdate usage into a period the cell never owned.
 */
async function ownedMeterWorkers(
  pool: Pool,
  cellId: string,
  workerIds: string[],
  windowStart: Date,
  windowEnd: Date
): Promise<Set<string>> {
  const ids = [...new Set(workerIds)]
  if (ids.length === 0) return new Set()
  const { rows } = await pool.query<{ worker_id: string }>(
    `select distinct worker_id from plane_worker_placements
      where cell_id=$1 and worker_id=any($2::text[])
        and placed_at <= $3 and (removed_at is null or removed_at >= $4)`,
    [
      cellId,
      ids,
      new Date(windowStart.getTime() + METER_PLACEMENT_SKEW_MS),
      new Date(windowEnd.getTime() - METER_PLACEMENT_SKEW_MS),
    ]
  )
  return new Set(rows.map((r) => r.worker_id))
}

async function logWorkerTeams(
  pool: Pool,
  cellId: string,
  workerIds: string[]
): Promise<Map<string, string>> {
  const teams = new Map<string, string>()
  if (!workerIds.length) return teams
  const workers = await pool.query<{ id: string; team_id: string }>(
    'select id,team_id from plane_workers where cluster_id=$1 and id=any($2::text[])',
    [cellId, workerIds]
  )
  for (const row of workers.rows) teams.set(row.id, row.team_id)
  const containerIds = workerIds.filter((id) => id.startsWith('ctr:')).map((id) => id.slice(4))
  if (containerIds.length) {
    const containers = await pool.query<{ container_id: string; team_id: string }>(
      'select container_id,team_id from plane_containers where cluster_id=$1 and container_id=any($2::text[])',
      [cellId, containerIds]
    )
    for (const row of containers.rows) teams.set(`ctr:${row.container_id}`, row.team_id)
  }
  return teams
}

export function registerCellTelemetryRoutes(
  app: Hono,
  deps: AppDeps,
  auth: CellAuthenticator,
  respondError: ErrorResponder
): void {
  // Log ingest: dedupe by (cell, worker, boot, seq), never fail the cell's
  // push because of one malformed record.
  app.post('/api/internal/clusters/:clusterId/of/logs', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const body = (await readJson(c, 2 * 1024 * 1024)) as {
        podId?: unknown
        bootId?: unknown
        records?: unknown
      }
      // The 500-record slice is a storage bound, not a way to forget the
      // excess: `dropped` is computed from the whole submitted batch so a
      // cell that clears its buffer on a successful response knows records
      // past the slice were not stored.
      const submitted = Array.isArray(body.records) ? body.records : []
      const records = submitted.slice(0, 500)
      const bootId = typeof body.bootId === 'string' ? body.bootId.slice(0, 128) : ''
      // Production writes the plane-local observability store; the PostgreSQL
      // fallback remains only for legacy unit tests that construct AppDeps
      // without the new dependency.
      if (deps.logstore) {
        const workerIds = [
          ...new Set(
            records
              .filter((raw) => raw && typeof raw === 'object')
              .map((raw) => String((raw as Record<string, unknown>).workerId ?? ''))
              .filter(Boolean)
          ),
        ]
        const teams = await logWorkerTeams(deps.pool, cellId, workerIds)
        const settings = deps.logstore.observabilitySettings()
        const parsed = parsePushRecords(records, (workerId) => teams.get(workerId), {
          requestBodyMode: settings.requestBody,
          retentionDays: settings.logRetentionDays,
        })
        // A whole batch can be malformed (offline past retention, oversize,
        // unknown worker). The response only carries a count, so operators
        // would otherwise have no plane-side record of why a cell's logs
        // vanished. Group by reason instead of logging per record.
        if (parsed.malformed.length > 0) {
          const reasons: Record<string, number> = {}
          for (const entry of parsed.malformed) {
            reasons[entry.reason] = (reasons[entry.reason] ?? 0) + 1
          }
          console.warn(
            `[openflare-plane] log ingest from ${cellId} dropped ${parsed.malformed.length} malformed records: ${JSON.stringify(reasons)}`
          )
        }
        let recordsToWrite: readonly LogWriteRecord[] = parsed.records
        try {
          recordsToWrite = await remapExceptionLogRecords(deps.pool, cellId, parsed.records)
        } catch (error) {
          // Remapping is best-effort: a lookup or decoder failure must still
          // persist the event with its raw stack trace.
          console.warn('[openflare-plane] source map remap failed; storing raw traces', {
            cellId,
            error: error instanceof Error ? error.message : String(error),
          })
        }
        const written = await deps.logstore.writeBatch(cellId, bootId, recordsToWrite)
        // The batch is committed. Live-tail fanout and fast-drain enrichment
        // are best-effort post-commit work: a secondary failure must not turn
        // a stored ingest into a failed push the cell retries forever.
        try {
          deps.tailHub?.publish(written)
        } catch (error) {
          console.warn('[openflare-plane] log tail fanout failed after a stored batch', {
            cellId,
            error: error instanceof Error ? error.message : String(error),
          })
        }
        let fastDrain: string[] = []
        try {
          const drainCandidates = deps.tailHub?.fastDrain() ?? []
          if (drainCandidates.length) {
            const owned: string[] = []
            const direct = drainCandidates.filter((worker) => !worker.startsWith('ctr:'))
            const containers = drainCandidates
              .filter((worker) => worker.startsWith('ctr:'))
              .map((worker) => worker.slice(4))
            if (direct.length) {
              const rows = await deps.pool.query<{ id: string }>(
                'select id from plane_workers where cluster_id=$1 and id=any($2::text[])',
                [cellId, direct]
              )
              owned.push(...rows.rows.map((row) => row.id))
            }
            if (containers.length) {
              const rows = await deps.pool.query<{ container_id: string }>(
                'select container_id from plane_containers where cluster_id=$1 and container_id=any($2::text[])',
                [cellId, containers]
              )
              owned.push(...rows.rows.map((row) => `ctr:${row.container_id}`))
            }
            fastDrain = owned.sort()
          }
        } catch (error) {
          console.warn('[openflare-plane] fast-drain enrichment failed after a stored batch', {
            cellId,
            error: error instanceof Error ? error.message : String(error),
          })
        }
        return c.json({
          data: {
            accepted: written.length,
            dropped: submitted.length - written.length,
            fastDrain,
          },
        })
      }
      const podId = typeof body.podId === 'string' ? body.podId.slice(0, 128) : null
      const candidateWorkerIds = [
        ...new Set(
          records
            .filter((raw) => raw && typeof raw === 'object')
            .map((raw) => (raw as Record<string, unknown>).workerId)
            .filter(
              (workerId): workerId is string =>
                typeof workerId === 'string' && workerId.length > 0 && !workerId.includes('\0')
            )
        ),
      ]
      const ownedWorkers = await logWorkerTeams(deps.pool, cellId, candidateWorkerIds)
      const params: (string | number | boolean | null)[] = [cellId, podId, bootId]
      const values: string[] = []
      const bind = (value: string | number | boolean | null) => '$' + params.push(value)
      // PostgreSQL text cannot contain NUL, including runtime console.log output.
      const field = (value: string, max: number) => value.slice(0, max).replaceAll('\0', '�')
      for (const raw of records) {
        if (!raw || typeof raw !== 'object') continue
        const r = raw as Record<string, unknown>
        const worker = typeof r.workerId === 'string' ? r.workerId : ''
        const seq = Number(r.seq)
        if (
          !worker ||
          worker.includes('\0') ||
          !ownedWorkers.has(worker) ||
          !Number.isSafeInteger(seq) ||
          seq < 0
        ) {
          continue
        }
        const ts = Math.trunc(Number(r.tsMs))
        const status = Number(r.status)
        const kind = field(String(r.kind ?? ''), 32)
        const message = field(String(r.message ?? ''), 4096)
        const row = [
          worker,
          seq,
          Number.isSafeInteger(ts) ? ts : Date.now(),
          field(String(r.level ?? 'info'), 16),
          // Same ingest relabelling as the log-store parser: internal
          // runtime polls are stored under the distinct internal kind.
          // This fallback table carries no meta, so the rendered
          // outcome message is the available poll signal.
          isInternalPollRecord({ kind, message }) ? INTERNAL_LOG_KIND : kind,
          message,
          typeof r.outcome === 'string' ? field(r.outcome, 32) : null,
          Number.isInteger(status) && status >= -2147483648 && status <= 2147483647 ? status : null,
          typeof r.code === 'string' ? field(r.code, 64) : null,
          r.truncated === true,
        ]
        values.push('($1,$2,$3,' + row.map(bind).join(',') + ')')
      }
      // A live reader advances by id across all pods in a cell. Allocate ids
      // only after the preceding batch commits, including on multiple plane replicas.
      const accepted = values.length
        ? await withAdvisoryLocks(deps, ['log-ingest:' + cellId], async (client) => {
            const insert = await client.query(
              `insert into plane_logs
               (cell_id, pod_id, boot_id, worker_id, seq, ts_ms, level, kind, message, outcome, status, code, truncated)
               values ${sqlFragment(values.join(','))}
               on conflict (cell_id, worker_id, boot_id, seq) do nothing`,
              params
            )
            return insert.rowCount ?? 0
          })
        : 0
      return c.json({ data: { accepted, dropped: submitted.length - accepted } })
    } catch (error) {
      return respondError(c, error)
    }
  })

  // Periodic cell report: pod metrics deltas + data-plane resource stats +
  // Workflow/DO instance listings. Strict schema; unknown fields fail closed.
  app.post('/api/internal/clusters/:clusterId/of/metrics', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const parsed = cellReportSchema.safeParse(await readJson(c, 8 * 1024 * 1024))
      if (!parsed.success) {
        throw new OfControlError(
          400,
          `Invalid cell report: ${validationIssueDetail(parsed.error.issues[0])}`
        )
      }
      const report = parsed.data
      if (report.cellId !== cellId) {
        throw new OfControlError(
          403,
          'report cellId does not match the authenticated cell',
          'OF_CELL_MISMATCH'
        )
      }
      const sampledAt = new Date(report.sampledAtMs)
      if (!Number.isFinite(sampledAt.getTime())) {
        throw new OfControlError(400, 'Invalid cell report: sampledAtMs')
      }
      // A report is a live window sample. A future or stale timestamp would
      // let a cell book CPU into a month that is not the current one.
      const now = Date.now()
      if (sampledAt.getTime() > now + MAX_REPORT_FUTURE_SKEW_MS) {
        throw new OfControlError(400, 'Invalid cell report: sampledAtMs is in the future')
      }
      if (sampledAt.getTime() < now - MAX_REPORT_AGE_MS) {
        throw new OfControlError(400, 'Invalid cell report: sampledAtMs is too old')
      }
      const { stored, dropped } = await storeCellReport(deps.pool, deps.metrics, report, sampledAt)
      if (Object.values(dropped).some((count) => count > 0)) {
        console.warn(
          `[openflare-plane] cell report from ${cellId} dropped entries it does not own: ${JSON.stringify(dropped)}`
        )
      }
      return c.json({
        data: {
          stored,
          duplicate: !stored,
          pods: report.pods.length,
          dropped,
        },
      })
    } catch (error) {
      return respondError(c, error)
    }
  })

  // Per-hostname traffic snapshots from the cell runtime. The runtime counts
  // completed requests in memory, exports read-and-delete minute buckets and
  // retries replacement windows on transport failure. Security counts arrive
  // separately, once per collection, and accumulate across hosts.
  app.post('/api/internal/clusters/:clusterId/of/traffic', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const parsed = trafficReportSchema.safeParse(await readJson(c, 8 * 1024 * 1024))
      if (!parsed.success) {
        throw new OfControlError(
          400,
          `Invalid traffic report: ${validationIssueDetail(parsed.error.issues[0])}`
        )
      }
      const report = parsed.data
      if (report.cellId !== cellId) {
        throw new OfControlError(
          403,
          'traffic report cellId does not match the authenticated cell',
          'OF_CELL_MISMATCH'
        )
      }
      const now = Date.now()
      const tooFarAhead = report.windows.find((window) => window.bucketStartMs > now + 5 * 60_000)
      if (tooFarAhead) {
        throw new OfControlError(
          400,
          `Invalid traffic report: bucket ${tooFarAhead.bucketStartMs} is in the future`
        )
      }
      if (report.securityCounts?.length)
        await storeEdgeCounts(deps.pool, cellId, report.securityCounts)
      if (report.securityEvents?.length) {
        // Only accept samples for resources assigned to this authenticated cell.
        await deps.pool.query(
          `
          insert into plane_security_events(team_id,sample)
          select s->>'team',s from jsonb_array_elements($1::jsonb) s
          where exists(select 1 from plane_workers w where w.team_id=s->>'team' and w.id=s->>'resource' and w.cluster_id=$2)
          or exists(select 1 from plane_containers a where a.team_id=s->>'team' and a.container_id=s->>'resource' and a.cluster_id=$2 and a.deleted_at is null)`,
          [JSON.stringify(report.securityEvents), cellId]
        )
      }
      const stored = await ingestTraffic(deps.pool, cellId, report)
      return c.json({ data: stored })
    } catch (error) {
      return respondError(c, error)
    }
  })

  // Standalone container runtime status (design §4.7): the runner's full
  // view of the cell, relayed by cell-controller. Replaces per-cell state;
  // an older push than the stored one is acknowledged but ignored.
  app.post('/api/internal/clusters/:clusterId/of/containers/status', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const parsed = containerStatusPushSchema.safeParse(await readJson(c, 4 * 1024 * 1024))
      if (!parsed.success) {
        throw new OfControlError(
          400,
          `Invalid container status: ${validationIssueDetail(parsed.error.issues[0])}`
        )
      }
      const result = await withAdvisoryLocks(deps, ['container-status:' + cellId], (client) =>
        storeContainerStatus(client, cellId, parsed.data)
      )
      return c.json({ data: result })
    } catch (error) {
      return respondError(c, error)
    }
  })

  app.post('/api/internal/clusters/:clusterId/of/meter/batch', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const parsed = meterBatchSchema.safeParse(await readJson(c, 4 * 1024 * 1024))
      if (!parsed.success) {
        throw new OfControlError(
          400,
          `Invalid meter batch: ${validationIssueDetail(parsed.error.issues[0])}`
        )
      }
      const batch = parsed.data
      const windowStart = new Date(batch.windowStart)
      const windowEnd = new Date(batch.windowEnd)
      if (!Number.isFinite(windowStart.getTime()) || !Number.isFinite(windowEnd.getTime())) {
        throw new OfControlError(400, 'Invalid meter batch: windowStart/windowEnd')
      }
      if (windowEnd.getTime() < windowStart.getTime()) {
        throw new OfControlError(400, 'Invalid meter batch: windowEnd precedes windowStart')
      }
      const owned = await ownedMeterWorkers(
        deps.pool,
        cellId,
        batch.entries.map((e) => e.workerId),
        windowStart,
        windowEnd
      )
      const entries = batch.entries.filter((e) => owned.has(e.workerId))
      const rejected = batch.entries.length - entries.length
      if (rejected > 0) {
        console.warn(
          `[openflare-plane] meter batch from cell ${cellId} dropped ${rejected} entries for workers the cell did not own in the window`
        )
      }
      const inserted = await deps.pool.query(
        `insert into plane_meter_batches
           (cell_id, pod_id, boot_id, seq, window_start, window_end, payload)
         values ($1,$2,$3,$4,$5,$6,$7)
         on conflict (cell_id, pod_id, boot_id, seq) do nothing`,
        [
          cellId,
          batch.podId,
          batch.bootId,
          batch.seq,
          windowStart,
          windowEnd,
          { ...batch, entries },
        ]
      )
      return c.json({
        data: {
          stored: (inserted.rowCount ?? 0) > 0,
          duplicate: (inserted.rowCount ?? 0) === 0,
          entries: batch.entries.length,
          accepted: entries.length,
          rejected,
        },
      })
    } catch (error) {
      return respondError(c, error)
    }
  })
}
