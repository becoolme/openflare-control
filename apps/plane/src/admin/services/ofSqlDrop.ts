import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { OfCellCapabilities } from 'openflare-control'
import { type AdminDeps, opSubmitterValues, rows, type OpSubmitter } from '../context.js'
import { cellCapabilityMissingError } from '../../capabilityMissing.js'

export type OfSqlDropKind = 'd1' | 'queue' | 'k2'

/** Enqueue (or reuse) a kind-scoped of-sql DROP op. The caller must already
 * hold the resource's advisory lock and must have proven that no version
 * references the resource. Catalog rows are retired only by the DROP ack path
 * after a successful storage result. */
export async function enqueueOfSqlDrop(
  deps: AdminDeps,
  cell: string,
  resource: { kind: OfSqlDropKind; id: string; tenantId: string },
  client?: PoolClient,
  beforeInsert?: () => Promise<void>,
  submitter: OpSubmitter = { kind: 'system', id: null, label: null }
): Promise<{ opId: string; seq: number }> {
  const runner = client ?? deps
  const [capabilityRow] = await rows(
    runner,
    'select capabilities from plane_cells where cluster_id=$1',
    [cell]
  )
  const caps = (capabilityRow?.capabilities as OfCellCapabilities | null) ?? null
  if (!caps?.d1 || !caps.d1CellOps) {
    const missing = [
      caps?.d1 === true ? null : 'd1',
      caps?.d1CellOps === true ? null : 'd1CellOps',
    ].filter(Boolean) as string[]
    throw cellCapabilityMissingError(
      cell,
      missing,
      caps,
      `Cell does not support ${resource.kind} storage purge`
    )
  }
  const [pending] = await rows(
    runner,
    `select id, seq from plane_cell_ops
      where cell_id=$1 and kind='DROP' and status='PENDING' and resource_key=$2
        and payload->>'kind'=$3
      order by seq limit 1`,
    [cell, resource.id, resource.kind]
  )
  if (pending) return { opId: String(pending.id), seq: Number(pending.seq) }
  if (beforeInsert) await beforeInsert()
  const opId = randomUUID()
  const inserted = await rows(
    runner,
    `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at, team_id, submitter_kind, submitter_id, submitter_label)
     values ($1,$2,'',$3,'DROP',$4,null,$5,$6,$7,$8)
     returning seq`,
    [
      opId,
      cell,
      resource.id,
      { kind: resource.kind, tenantId: resource.tenantId },
      resource.tenantId,
      ...opSubmitterValues(submitter),
    ]
  )
  return { opId, seq: Number(inserted[0]!.seq) }
}
