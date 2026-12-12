/**
 * Storage sizes for a Worker's active-version bindings.
 *
 * The bindings table is version state, while sizes are dynamic observations:
 * D1/DO/workflow sizes come from the periodic cell report snapshot and R2
 * sizes from the most recent bounded `R2_STATS` op the cell completed. Both
 * are read-only lookups, so opening the Bindings tab never starts a bucket
 * scan. A missing, malformed or cross-team observation is simply omitted and
 * the Console renders an em dash.
 */
import { parseR2Stats } from './r2Stats.js'

export interface BindingLike {
  name?: string
  type?: string
  resourceId?: string
}

export interface BindingSize {
  bytes: number
  sampledAtMs: number | null
}

export interface BindingSizeScope {
  cell: string
  team: string
  workerId: string
  bindings: readonly BindingLike[]
}

/** The subset of a pg client this resolver needs; tests can pass a fake. */
export interface SizeQueryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>
}

interface CellSnapshot {
  resources: Record<string, unknown>
  sampledAtMs: number | null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const sizeOf = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null

const sampleOf = (value: unknown): number | null =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value > 0 &&
  Number.isFinite(new Date(value).getTime())
    ? value
    : null

/** A worker id is `<team>:<name>`; DO binding ids append `:<className>`. */
function durableObjectRef(binding: BindingLike): { owner: string; className: string } | null {
  if (typeof binding.resourceId !== 'string') return null
  const split = binding.resourceId.lastIndexOf(':')
  if (split < 1 || split === binding.resourceId.length - 1) return null
  return {
    owner: binding.resourceId.slice(0, split),
    className: binding.resourceId.slice(split + 1),
  }
}

/**
 * A size source that cannot be read degrades to em dashes in the Console,
 * but a broken query must stay visible to operators rather than silently
 * blanking the column forever. Each catch logs with `console.warn` directly
 * so the catch audit sees the failure reported.
 */
function sizeSourceFailure(source: string, scope: BindingSizeScope, error: unknown) {
  return [
    `[openflare-plane] binding sizes: ${source} lookup failed`,
    {
      cell: scope.cell,
      worker: scope.workerId,
      error: error instanceof Error ? error.message : String(error),
    },
  ] as const
}

async function loadCellSnapshot(db: SizeQueryable, cell: string): Promise<CellSnapshot | null> {
  const result = await db.query(
    'select payload, sampled_at from plane_cell_resources where cell_id=$1',
    [cell]
  )
  const row = result.rows[0]
  if (!row || !isRecord(row.payload)) return null
  return {
    resources: row.payload,
    sampledAtMs: row.sampled_at ? new Date(String(row.sampled_at)).getTime() : null,
  }
}

/**
 * Resolve known sizes for `scope.bindings`, keyed by binding name. Queries
 * are grouped by resource kind and each group degrades independently, so one
 * unavailable data source never blanks the whole column.
 */
export async function resolveBindingSizes(
  db: SizeQueryable,
  scope: BindingSizeScope
): Promise<Record<string, BindingSize>> {
  const out = new Map<string, BindingSize>()
  const bindings = scope.bindings.filter(
    (binding): binding is BindingLike & { name: string; resourceId: string } =>
      typeof binding.name === 'string' &&
      binding.name.length > 0 &&
      typeof binding.resourceId === 'string' &&
      binding.resourceId.length > 0
  )
  if (bindings.length === 0) return Object.fromEntries(out)

  let snapshot: CellSnapshot | null = null
  try {
    snapshot = await loadCellSnapshot(db, scope.cell)
  } catch (error) {
    // The snapshot only feeds D1/DO/workflow sizes; R2 rows still resolve.
    console.warn(...sizeSourceFailure('cell resource snapshot', scope, error))
    snapshot = null
  }

  await Promise.all([
    resolveD1Sizes(db, scope, bindings, snapshot, out),
    resolveDurableObjectSizes(db, scope, bindings, snapshot, out),
    resolveWorkflowSizes(db, scope, bindings, snapshot, out),
    resolveR2Sizes(db, scope, bindings, out),
  ])
  return Object.fromEntries(out)
}

async function resolveD1Sizes(
  db: SizeQueryable,
  scope: BindingSizeScope,
  bindings: readonly (BindingLike & { name: string; resourceId: string })[],
  snapshot: CellSnapshot | null,
  out: Map<string, BindingSize>
): Promise<void> {
  const requested = bindings.filter((binding) => binding.type === 'D1')
  if (requested.length === 0 || !snapshot) return
  try {
    const ids = [...new Set(requested.map((binding) => binding.resourceId))]
    const owned = await db.query(
      `select database_id from plane_d1_databases
        where cluster_id=$1 and team_id=$2 and database_id = any($3::text[])`,
      [scope.cell, scope.team, ids]
    )
    const allowed = new Set(owned.rows.map((row) => String(row.database_id)))
    const databases = isRecord(snapshot.resources.d1) ? snapshot.resources.d1 : {}
    for (const binding of requested) {
      if (!allowed.has(binding.resourceId)) continue
      const stats = databases[binding.resourceId]
      const bytes = isRecord(stats) ? sizeOf(stats.sizeBytes) : null
      if (bytes === null) continue
      out.set(binding.name, { bytes, sampledAtMs: snapshot.sampledAtMs })
    }
  } catch (error) {
    // D1 observations are optional; keep the other rows.
    console.warn(...sizeSourceFailure('D1', scope, error))
  }
}

async function resolveDurableObjectSizes(
  db: SizeQueryable,
  scope: BindingSizeScope,
  bindings: readonly (BindingLike & { name: string; resourceId: string })[],
  snapshot: CellSnapshot | null,
  out: Map<string, BindingSize>
): Promise<void> {
  if (!snapshot) return
  const requested = bindings
    .filter((binding) => binding.type === 'DO')
    .map((binding) => ({ binding, ref: durableObjectRef(binding) }))
    .filter(
      (
        item
      ): item is {
        binding: BindingLike & { name: string; resourceId: string }
        ref: { owner: string; className: string }
      } => item.ref !== null
    )
  if (requested.length === 0) return
  try {
    const owners = [...new Set(requested.map((item) => item.ref.owner))]
    const owned = await db.query(
      `select id from plane_workers
        where cluster_id=$1 and team_id=$2 and id = any($3::text[])`,
      [scope.cell, scope.team, owners]
    )
    const allowed = new Set(owned.rows.map((row) => String(row.id)))
    const classes = isRecord(snapshot.resources.durableObjects)
      ? snapshot.resources.durableObjects
      : {}
    for (const { binding, ref } of requested) {
      if (!allowed.has(ref.owner)) continue
      const bucket = classes[ref.owner]
      const set = isRecord(bucket) ? bucket[ref.className] : null
      const bytes = isRecord(set) ? sizeOf(set.storageBytes) : null
      if (bytes === null) continue
      out.set(binding.name, {
        bytes,
        sampledAtMs: isRecord(set) ? (sampleOf(set.sampledAtMs) ?? snapshot.sampledAtMs) : null,
      })
    }
  } catch (error) {
    // Keep the other rows when the DO observation cannot be read.
    console.warn(...sizeSourceFailure('Durable Object', scope, error))
  }
}

async function resolveWorkflowSizes(
  db: SizeQueryable,
  scope: BindingSizeScope,
  bindings: readonly (BindingLike & { name: string; resourceId: string })[],
  snapshot: CellSnapshot | null,
  out: Map<string, BindingSize>
): Promise<void> {
  const requested = bindings.filter((binding) => binding.type === 'WORKFLOW')
  if (requested.length === 0 || !snapshot) return
  try {
    const refs = [...new Set(requested.map((binding) => binding.resourceId))]
    const workflows = await db.query(
      `select worker_id, coalesce(service_worker_id, worker_id) as service_worker_id, name, binding
         from plane_workflows
        where cluster_id=$1 and team_id=$2
          and (worker_id=$3 or service_worker_id=$3)
          and (binding = any($4::text[]) or name = any($4::text[]))`,
      [scope.cell, scope.team, scope.workerId, refs]
    )
    const byRef = new Map<string, Record<string, unknown>>()
    for (const row of workflows.rows) {
      byRef.set(String(row.binding ?? row.name), row)
      byRef.set(String(row.name), row)
    }
    const sets = isRecord(snapshot.resources.workflows) ? snapshot.resources.workflows : {}
    for (const binding of requested) {
      const row = byRef.get(binding.resourceId)
      if (!row) continue
      const owner = String(row.service_worker_id ?? row.worker_id)
      const bucket = sets[owner]
      const set = isRecord(bucket) ? bucket[String(row.name)] : null
      const bytes = isRecord(set) ? sizeOf(set.storageBytes) : null
      if (bytes === null) continue
      out.set(binding.name, {
        bytes,
        sampledAtMs: isRecord(set) ? (sampleOf(set.sampledAtMs) ?? snapshot.sampledAtMs) : null,
      })
    }
  } catch (error) {
    // Keep the other rows when workflow declarations cannot be read.
    console.warn(...sizeSourceFailure('workflow', scope, error))
  }
}

async function resolveR2Sizes(
  db: SizeQueryable,
  scope: BindingSizeScope,
  bindings: readonly (BindingLike & { name: string; resourceId: string })[],
  out: Map<string, BindingSize>
): Promise<void> {
  const requested = bindings.filter((binding) => binding.type === 'R2')
  if (requested.length === 0) return
  try {
    const names = [...new Set(requested.map((binding) => binding.resourceId))]
    // Latest bounded observation per bucket. Pending/failed scans are not a
    // size source, and this request never enqueues a new one.
    const observed = await db.query(
      `select b.bucket_name, o.result, o.created_at
         from plane_r2_buckets b
         left join lateral (
           select result, created_at
             from plane_cell_ops
            where cell_id=$1 and resource_key=b.bucket_id and kind='R2_STATS' and status='DONE'
            order by seq desc
            limit 1
         ) o on true
        where b.cluster_id=$1 and b.team_id=$2 and b.bucket_name = any($3::text[])`,
      [scope.cell, scope.team, names]
    )
    const byName = new Map(observed.rows.map((row) => [String(row.bucket_name), row]))
    for (const binding of requested) {
      const row = byName.get(binding.resourceId)
      if (!row) continue
      const stats = parseR2Stats(row.result, row.created_at)
      if (!stats) continue
      out.set(binding.name, { bytes: stats.sizeBytes, sampledAtMs: stats.sampledAtMs })
    }
  } catch (error) {
    // Keep the other rows when R2 observations cannot be read.
    console.warn(...sizeSourceFailure('R2', scope, error))
  }
}
