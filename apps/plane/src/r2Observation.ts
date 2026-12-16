import { randomUUID } from 'node:crypto'

/** The subset of a pg client this observer needs; tests can pass a fake. */
export interface ObservationQueryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>
}

export interface R2ObservationReport {
  enqueued: number
  scanned: number
}

export interface R2ObservationOptions {
  /** A completed observation younger than this is reused. */
  staleMs: number
  /** Upper bound for one pass, keeping a large catalog from flooding cells. */
  limit?: number
  now?: number
}

interface R2Candidate {
  cell_id: string
  bucket_id: string
  team_id: string
}

/**
 * Enqueue the existing bounded `R2_STATS` cell op for buckets whose last
 * completed observation is stale or missing. This is the periodic source of
 * the R2 size shown next to bindings; page loads only read the result and
 * never scan a bucket. Pending and fresh observations are skipped, so
 * overlapping passes or concurrent refreshes coalesce.
 */
export async function observeR2StatsOnce(
  db: ObservationQueryable,
  options: R2ObservationOptions
): Promise<R2ObservationReport> {
  const staleMs = Math.max(1, Math.trunc(options.staleMs))
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 200), 1), 1000)
  const now = options.now ?? Date.now()
  const candidates = await db.query(
    `select b.cluster_id as cell_id, b.bucket_id, b.team_id
       from plane_r2_buckets b
       join plane_cells c on c.cell_id=b.cluster_id
       left join plane_r2_mounts m using(bucket_id)
      where c.capabilities @> '{"r2": true}'::jsonb
        and (m.bucket_id is null or (m.initialized and m.detach_op is null))
        and not exists (
          select 1 from plane_cell_ops o
           where o.cell_id=b.cluster_id and o.resource_key=b.bucket_id and o.kind='R2_STATS'
             and (
               (o.status='PENDING' and (o.expires_at is null or o.expires_at > now()))
               or (o.status='DONE' and o.created_at > to_timestamp($1::double precision/1000))
             )
        )
      order by b.created_at, b.bucket_id
      limit $2`,
    [now - staleMs, limit]
  )
  let enqueued = 0
  for (const row of candidates.rows as unknown as R2Candidate[]) {
    const inserted = await db.query(
      `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at)
       values ($1,$2,'',$3,'R2_STATS',$4, now() + interval '30 seconds')
       on conflict (id) do nothing`,
      [
        randomUUID(),
        String(row.cell_id),
        String(row.bucket_id),
        { tenantId: String(row.team_id), bucketId: String(row.bucket_id) },
      ]
    )
    if ((inserted as { rowCount?: number }).rowCount !== 0) enqueued++
  }
  return { scanned: candidates.rows.length, enqueued }
}
