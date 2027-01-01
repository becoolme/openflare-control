/**
 * Ownership scoping for the runtime's periodic cell report.
 *
 * A cell controller authenticates with its own bearer token, but the report
 * body is otherwise trusted: it names tenants, workers and D1 databases. Every
 * identity in it must belong to the reporting cell before the report reaches
 * storage, or one cell could write another team's CPU usage and D1 query
 * shapes.
 *
 * Entries that do not resolve to the cell are dropped, never stored, and
 * counted in the response so the caller (and the plane log) can see the loss.
 */
import type { Pool } from 'pg'
import type { CellReport } from './cellReport.js'
import {
  CONTAINER_MIGRATION_SOURCE_SHADOW_STATES,
  CONTAINER_MIGRATION_TARGET_EVIDENCE_STATES,
} from './containerMigrationShadow.js'

/**
 * How far a report timestamp may lag the plane's clock. A report is a window
 * sample of live usage; an older one cannot describe it, and accepting it
 * would let a cell backdate CPU usage into a closed month.
 */
export const MAX_REPORT_AGE_MS = 6 * 3_600_000

/** Tolerated clock skew for a report timestamp ahead of the plane. */
export const MAX_REPORT_FUTURE_SKEW_MS = 5 * 60_000

/** Tolerated skew when matching a report timestamp to a worker placement. */
const PLACEMENT_SKEW_MS = 120_000

/** Per-field number of entries removed from the report. `doStorage` only
 * counts entries removed from a tenant that was kept; a dropped tenant is
 * counted once. */
export interface CellReportDrops {
  workers: number
  tenants: number
  doStorage: number
  d1: number
  durableObjects: number
  workflows: number
  containers: number
}

export interface ScopedCellReport {
  report: CellReport
  dropped: CellReportDrops
}

/** Worker ids the cell held at `sampledAt`, per the append-only placement
 * history. */
async function placedWorkerIds(
  pool: Pool,
  cellId: string,
  ids: string[],
  sampledAt: Date
): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const { rows } = await pool.query<{ worker_id: string }>(
    `select distinct worker_id from plane_worker_placements
      where cell_id=$1 and worker_id=any($2::text[])
        and placed_at <= $3 and (removed_at is null or removed_at >= $4)`,
    [
      cellId,
      ids,
      new Date(sampledAt.getTime() + PLACEMENT_SKEW_MS),
      new Date(sampledAt.getTime() - PLACEMENT_SKEW_MS),
    ]
  )
  return new Set(rows.map((row) => row.worker_id))
}

/** `ctr:<containerId>` references resolve against the cell's containers,
 * including migration target evidence (shadows and rollback proof) or a
 * retained stopped source shadow, exactly like container status. */
async function ownedContainers(
  pool: Pool,
  cellId: string,
  ids: string[]
): Promise<Array<{ container_id: string; team_id: string }>> {
  if (ids.length === 0) return []
  const { rows } = await pool.query<{ container_id: string; team_id: string }>(
    `select c.container_id, c.team_id
       from plane_containers c
      where c.container_id = any($2::text[])
        and (
          c.cluster_id=$1
          or exists (
            select 1 from plane_container_migrations mig
             where mig.container_id=c.container_id
               and (
                 (mig.target_cell_id=$1 and mig.state = any($3::text[]))
                 or (
                   mig.source_cell_id=$1 and c.cluster_id <> $1 and mig.state = any($4::text[])
                   and mig.source_cleanup_state='retained'
                   and (
                     mig.source_retain_until is not null
                     or (mig.origin_kind='lost-cell-restore' and mig.source_retain_until is null)
                   )
                 )
               )
          )
        )`,
    [
      cellId,
      ids,
      [...CONTAINER_MIGRATION_TARGET_EVIDENCE_STATES],
      [...CONTAINER_MIGRATION_SOURCE_SHADOW_STATES],
    ]
  )
  return rows
}

interface WorkerPlacementSpan {
  worker_id: string
  placed_at: unknown
  removed_at: unknown
}

/** node-pg represents infinite timestamptz values as numbers in some rows and
 * strings in handcrafted fixtures; every comparison below is in milliseconds. */
function timestampMs(value: unknown): number {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number') return value
  if (typeof value === 'string') {
    if (value === '-infinity') return -Infinity
    if (value === 'infinity') return Infinity
    return new Date(value).getTime()
  }
  return Number.NaN
}

function teamOfWorker(workerId: string): string {
  const separator = workerId.indexOf(':')
  return separator > 0 ? workerId.slice(0, separator) : ''
}

/** Placement rows for the reported tenants that overlap the outermost report
 * window. Tenant CPU is a window counter, so the current Worker row is not
 * evidence enough: the team must have belonged to this cell for the pod's
 * whole window. Rows are evaluated per pod because their windows can differ. */
async function tenantPlacementSpans(
  pool: Pool,
  cellId: string,
  tenantIds: string[],
  earliestStartMs: number,
  latestEndMs: number
): Promise<WorkerPlacementSpan[]> {
  if (tenantIds.length === 0) return []
  const { rows } = await pool.query<WorkerPlacementSpan>(
    `select worker_id, placed_at, removed_at from plane_worker_placements
      where cell_id=$1
        and split_part(worker_id, ':', 1)=any($2::text[])
        and placed_at <= $3
        and (removed_at is null or removed_at >= $4)`,
    [
      cellId,
      tenantIds,
      new Date(latestEndMs + PLACEMENT_SKEW_MS),
      new Date(earliestStartMs - PLACEMENT_SKEW_MS),
    ]
  )
  return rows
}

function coversWindow(span: WorkerPlacementSpan, tenantId: string, startMs: number, endMs: number) {
  if (teamOfWorker(span.worker_id) !== tenantId) return false
  const placed = timestampMs(span.placed_at)
  const removed = span.removed_at === null ? null : timestampMs(span.removed_at)
  return (
    placed <= startMs + PLACEMENT_SKEW_MS &&
    (removed === null || removed >= endMs - PLACEMENT_SKEW_MS)
  )
}

/** D1 databases the cell may report on (a database lives in exactly one
 * cell). */
async function ownedDatabaseIds(pool: Pool, cellId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const { rows } = await pool.query<{ database_id: string }>(
    'select database_id from plane_d1_databases where cluster_id=$1 and database_id=any($2::text[])',
    [cellId, ids]
  )
  return new Set(rows.map((row) => row.database_id))
}

function scopedRecord<T>(
  record: Record<string, T>,
  keep: (key: string) => boolean
): { kept: Record<string, T>; dropped: number } {
  const kept: Record<string, T> = {}
  let dropped = 0
  for (const [key, value] of Object.entries(record)) {
    if (keep(key)) kept[key] = value
    else dropped++
  }
  return { kept, dropped }
}

/**
 * Drop every identity in `report` that the authenticated cell does not own at
 * `sampledAt`. Ownership comes from the placement history (not the current
 * Worker row, so a late report for a Worker that just moved still resolves),
 * the container assignments, and the cell's D1 database records.
 */
export async function scopeCellReport(
  pool: Pool,
  cellId: string,
  report: CellReport
): Promise<ScopedCellReport> {
  const workerIds = new Set<string>()
  const tenantIds = new Set<string>()
  for (const pod of report.pods) {
    for (const worker of pod.workers) workerIds.add(worker.workerId)
    for (const tenant of pod.tenants) {
      tenantIds.add(tenant.tenantId)
      for (const storage of tenant.doStorage) workerIds.add(storage.workerId)
    }
  }
  const resources = report.resources
  for (const owner of Object.keys(resources?.durableObjects ?? {})) workerIds.add(owner)
  for (const owner of Object.keys(resources?.workflows ?? {})) workerIds.add(owner)
  const databaseIds = Object.keys(resources?.d1 ?? {})

  const dropped: CellReportDrops = {
    workers: 0,
    tenants: 0,
    doStorage: 0,
    d1: 0,
    durableObjects: 0,
    workflows: 0,
    containers: 0,
  }
  if (
    workerIds.size === 0 &&
    tenantIds.size === 0 &&
    databaseIds.length === 0 &&
    (report.containers?.length ?? 0) === 0
  ) {
    return { report, dropped }
  }

  const containerRefs = new Set(
    [...workerIds].filter((id) => id.startsWith('ctr:')).map((id) => id.slice(4))
  )
  for (const container of report.containers ?? []) containerRefs.add(container.containerId)
  const directWorkers = [...workerIds].filter((id) => !id.startsWith('ctr:'))
  const sampledAt = new Date(report.sampledAtMs)
  const windowStart = (windowMs: number) => Math.max(0, report.sampledAtMs - windowMs)
  const tenantWindowStarts = report.pods.flatMap((pod) =>
    pod.tenants.length === 0 ? [] : [windowStart(pod.windowMs)]
  )
  const earliestTenantStartMs = tenantWindowStarts.length
    ? Math.min(...tenantWindowStarts)
    : report.sampledAtMs
  const [placed, containers, databases, tenantPlacements] = await Promise.all([
    placedWorkerIds(pool, cellId, directWorkers, sampledAt),
    ownedContainers(pool, cellId, [...containerRefs]),
    ownedDatabaseIds(pool, cellId, databaseIds),
    tenantPlacementSpans(pool, cellId, [...tenantIds], earliestTenantStartMs, report.sampledAtMs),
  ])

  const ownedWorkers = new Set(placed)
  for (const container of containers) ownedWorkers.add('ctr:' + container.container_id)

  const pods = report.pods.map((pod) => {
    const workers = pod.workers.filter((worker) => ownedWorkers.has(worker.workerId))
    dropped.workers += pod.workers.length - workers.length
    const startMs = windowStart(pod.windowMs)
    const tenants = pod.tenants.flatMap((tenant) => {
      const owned = tenantPlacements.some((span) =>
        coversWindow(span, tenant.tenantId, startMs, report.sampledAtMs)
      )
      if (!owned) {
        dropped.tenants++
        return []
      }
      const doStorage = tenant.doStorage.filter((storage) => ownedWorkers.has(storage.workerId))
      dropped.doStorage += tenant.doStorage.length - doStorage.length
      return [{ ...tenant, doStorage }]
    })
    return { ...pod, workers, tenants }
  })

  let scoped: CellReport = { ...report, pods }
  if (report.containers) {
    const containerTeams = new Map(containers.map((row) => [row.container_id, row.team_id]))
    const kept = report.containers.flatMap((container) => {
      const teamId = containerTeams.get(container.containerId)
      return teamId === undefined ? [] : [{ ...container, teamId }]
    })
    dropped.containers += report.containers.length - kept.length
    scoped = { ...scoped, containers: kept }
  }
  if (resources) {
    const d1 = scopedRecord(resources.d1, (id) => databases.has(id))
    const durableObjects = scopedRecord(resources.durableObjects, (owner) =>
      ownedWorkers.has(owner)
    )
    const workflows = scopedRecord(resources.workflows, (owner) => ownedWorkers.has(owner))
    dropped.d1 += d1.dropped
    dropped.durableObjects += durableObjects.dropped
    dropped.workflows += workflows.dropped
    scoped = {
      ...scoped,
      resources: {
        ...resources,
        d1: d1.kept,
        durableObjects: durableObjects.kept,
        workflows: workflows.kept,
      },
    }
  }
  return { report: scoped, dropped }
}
