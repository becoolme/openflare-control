import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { Row } from './storeRows.js'

async function queryRows(client: PoolClient, sql: string, params: unknown[] = []): Promise<Row[]> {
  const res = await client.query(sql, params)
  return res.rows as Row[]
}

/** Ledger rule for MIGRATIONS_APPLY acks: the cell executes migrations in
 * payload order and stops at the first failure, so only the reported prefix of
 * names declared by that op may be recorded. Undeclared or skipped reports are
 * dropped fail-closed; FAILED acks still carry their committed prefix. */
export function migrationLedgerNames(
  payload: unknown,
  result: unknown
): { names: string[]; dropped: number } {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return { names: [], dropped: 0 }
  }
  const applied = (result as { applied?: unknown }).applied
  if (
    !Array.isArray(applied) ||
    applied.length > 512 ||
    applied.some((name) => typeof name !== 'string')
  ) {
    return { names: [], dropped: 0 }
  }
  const declared = Array.isArray((payload as { migrations?: unknown })?.migrations)
    ? ((payload as { migrations: Array<{ name?: unknown }> }).migrations
        .map((migration) => migration.name)
        .filter((name): name is string => typeof name === 'string') ?? [])
    : []
  const reported = new Set(applied)
  const names: string[] = []
  for (const name of declared) {
    if (!reported.has(name)) break
    names.push(name)
  }
  return { names, dropped: Math.max(0, applied.length - names.length) }
}

export interface PlaneCellAckD1OpInput {
  seq: number
  status: string
  result: unknown
  error: string | null
  bookmark?: string | null
}

export interface PlaneCellApplyD1WriterInput {
  databaseId: string
  epoch: number
  writerAddr?: string | null
  lsn?: number | null
}

export async function planeCellAckD1Op(
  client: PoolClient,
  clusterId: string,
  input: PlaneCellAckD1OpInput
): Promise<{ id: string; databaseId: string; kind: string; payload: unknown } | null> {
  const [r] = await queryRows(
    client,
    `update plane_d1_ops set status=$1, result=$2::jsonb, error=$3,
        bookmark=coalesce($6, bookmark), finished_at=clock_timestamp()
      where cell_id=$4 and seq=$5 and status='PENDING'
      returning id, database_id, kind, payload`,
    [input.status, input.result ?? null, input.error, clusterId, input.seq, input.bookmark ?? null]
  )
  if (!r) return null
  const op = {
    id: String(r.id),
    databaseId: String(r.database_id),
    kind: String(r.kind),
    payload: r.payload,
  }
  if (op.kind === 'MIGRATIONS_APPLY' && (input.status === 'DONE' || input.status === 'FAILED')) {
    // Serialize with migration dispatch, which takes the same database row
    // lock while it filters the ledger and inserts/reuses an op. The row may
    // already be gone after a successful DROP; then there is no database left
    // whose future incarnation could reuse this ledger.
    const locked = await queryRows(
      client,
      'select 1 from plane_d1_databases where database_id=$1 and cluster_id=$2 for update',
      [op.databaseId, clusterId]
    )
    if (locked.length > 0) {
      const ledger = migrationLedgerNames(op.payload, input.result)
      if (ledger.dropped > 0) {
        console.warn('[openflare-plane] d1 migration ack outside payload prefix dropped', {
          cellId: clusterId,
          opId: op.id,
          databaseId: op.databaseId,
          dropped: ledger.dropped,
        })
      }
      for (const name of ledger.names) {
        await queryRows(
          client,
          `insert into plane_d1_migrations (id, cell_id, database_id, name, op_id)
           values ($1,$2,$3,$4,$5)
           on conflict (database_id, name) do nothing`,
          [randomUUID(), clusterId, op.databaseId, name, op.id]
        )
      }
    }
  }
  return op
}

export async function planeCellApplyD1Writer(
  client: PoolClient,
  clusterId: string,
  input: PlaneCellApplyD1WriterInput
): Promise<boolean> {
  const rows = await queryRows(
    client,
    `update plane_d1_databases
        set writer_epoch=$2,
            writer_addr=coalesce($3, writer_addr),
            writer_lsn=coalesce($4, writer_lsn),
            writer_updated_at=now()
      where cluster_id=$1 and database_id=$5 and writer_epoch < $2
      returning database_id`,
    [clusterId, input.epoch, input.writerAddr ?? null, input.lsn ?? null, input.databaseId]
  )
  return rows.length > 0
}
