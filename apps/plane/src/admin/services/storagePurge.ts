import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { OfCellCapabilities } from 'openflare-control'
import { opSubmitterValues, rows, type OpSubmitter } from '../context.js'
import { cellCapabilityMissingError } from '../../capabilityMissing.js'

export type StoragePurgeKind = 'kv' | 'r2' | 'vectorize'

function backendCapability(kind: StoragePurgeKind): 'kv' | 'r2' | 'vectorizePurge' {
  if (kind === 'kv') return 'kv'
  if (kind === 'r2') return 'r2'
  return 'vectorizePurge'
}

function label(kind: StoragePurgeKind): string {
  if (kind === 'kv') return 'KV'
  if (kind === 'r2') return 'R2'
  return 'Vectorize'
}

/** Enqueue (or reuse) a bounded STORAGE_PURGE op. The caller must already
 * hold the resource lifecycle lock and must have proven that no serving
 * version references the resource. Catalog rows stay in place — with new
 * admissions blocked — until an ack proves the physical purge complete, so a
 * failed purge always has a retry path. */
export async function enqueueStoragePurge(
  cell: string,
  resource: { kind: StoragePurgeKind; id: string; tenantId: string },
  client: PoolClient,
  beforeInsert?: () => Promise<void>,
  submitter: OpSubmitter = { kind: 'system', id: null, label: null }
): Promise<{ opId: string; seq: number }> {
  const [capabilityRow] = await rows(
    client,
    'select capabilities from plane_cells where cluster_id=$1',
    [cell]
  )
  const caps = (capabilityRow?.capabilities as OfCellCapabilities | null) ?? null
  const capability = backendCapability(resource.kind)
  if (caps?.storagePurge !== true || caps[capability] !== true) {
    const missing = [
      caps?.storagePurge === true ? null : 'storagePurge',
      caps?.[capability] === true ? null : capability,
    ].filter(Boolean) as string[]
    throw cellCapabilityMissingError(
      cell,
      missing,
      caps,
      `Cell does not support ${label(resource.kind)} storage purge`
    )
  }
  // Only a still-deliverable op is reusable. An expired one is never
  // offered again (the pull scan filters on expires_at), so treating it as
  // the purge's reuse target would wedge the resource behind a zombie op id
  // until ops retention reclaims the row a day later; a repeated DELETE must
  // instead submit a fresh pass. Expired rows are left for that retention
  // sweep: one may still be executing on the cell, and its late ack performs
  // the same idempotent retirement the fresh pass does.
  const [pending] = await rows(
    client,
    `select id, seq
       from plane_cell_ops
      where cell_id=$1 and kind='STORAGE_PURGE' and status='PENDING'
        and resource_key=$2 and payload->>'storage'=$3 and payload->>'storageId'=$2
        and payload->>'tenantId'=$4
        and (expires_at is null or expires_at > now())
      order by seq limit 1`,
    [cell, resource.id, resource.kind, resource.tenantId]
  )
  if (pending) return { opId: String(pending.id), seq: Number(pending.seq) }
  if (beforeInsert) await beforeInsert()
  const opId = randomUUID()
  const inserted = await rows(
    client,
    `insert into plane_cell_ops
       (id, cell_id, worker_id, resource_key, kind, payload, expires_at, team_id, submitter_kind, submitter_id, submitter_label)
     values ($1,$2,'',$3,'STORAGE_PURGE',$4,now() + interval '1 hour',$5,$6,$7,$8)
     returning seq`,
    [
      opId,
      cell,
      resource.id,
      { storage: resource.kind, storageId: resource.id, tenantId: resource.tenantId },
      resource.tenantId,
      ...opSubmitterValues(submitter),
    ]
  )
  return { opId, seq: Number(inserted[0]!.seq) }
}
