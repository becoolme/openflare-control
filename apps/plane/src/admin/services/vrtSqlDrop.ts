import { randomUUID } from 'node:crypto'
import { VrtControlError } from 'openflare-control'
import { type AdminDeps, rows } from '../context.js'

export type VrtSqlDropKind = 'd1' | 'queue' | 'k2'

/** Enqueue (or reuse) a kind-scoped vrt-sql DROP op. The caller must already
 * hold the resource's advisory lock and must have proven that no version
 * references the resource. Catalog rows are retired only by the DROP ack path
 * after a successful storage result. */
export async function enqueueVrtSqlDrop(
  deps: AdminDeps,
  cell: string,
  resource: { kind: VrtSqlDropKind; id: string; tenantId: string }
): Promise<{ opId: string; seq: number }> {
  const caps = await deps.store.cellCapabilities(cell)
  if (!caps?.d1 || !caps.d1CellOps) {
    throw new VrtControlError(409, `Cell does not support ${resource.kind} storage purge`)
  }
  const [pending] = await rows(
    deps,
    `select id, seq from plane_cell_ops
      where cell_id=$1 and kind='DROP' and status='PENDING' and resource_key=$2
        and payload->>'kind'=$3
      order by seq limit 1`,
    [cell, resource.id, resource.kind]
  )
  if (pending) return { opId: String(pending.id), seq: Number(pending.seq) }
  const opId = randomUUID()
  const inserted = await deps.pool.query(
    `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at)
     values ($1,$2,'',$3,'DROP',$4,null)
     returning seq`,
    [opId, cell, resource.id, { kind: resource.kind, tenantId: resource.tenantId }]
  )
  return { opId, seq: Number(inserted.rows[0]!.seq) }
}
