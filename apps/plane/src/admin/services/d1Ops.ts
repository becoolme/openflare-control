import type { PoolClient } from 'pg'
import { OfControlError } from 'openflare-control'
import { type AdminDeps, rows } from '../context.js'

export async function withD1OpTransaction<T>(
  deps: AdminDeps,
  cell: string,
  id: string,
  fn: (client: PoolClient, database: { database_id: string; team_id: string }) => Promise<T>,
  existingClient?: PoolClient
): Promise<T> {
  const client = existingClient ?? (await deps.pool.connect())
  try {
    await client.query('begin')
    const locked = await client.query(
      `select database_id, team_id from plane_d1_databases
        where database_id=$1 and cluster_id=$2 for update`,
      [id, cell]
    )
    const database = locked.rows[0] as { database_id: string; team_id: string } | undefined
    if (!database) throw new OfControlError(404, 'D1 database not found')
    const result = await fn(client, database)
    await client.query('commit')
    return result
  } catch (error) {
    await client.query('rollback').catch(() => undefined)
    throw error
  } finally {
    if (!existingClient) client.release()
  }
}

export async function assertNoPendingD1Work(
  client: PoolClient,
  cell: string,
  database: string,
  options: { exceptLegacyOpId?: string; exceptKinds?: readonly string[] } = {}
): Promise<void> {
  // An expired PENDING op is no longer offered to the cell (the d1-ops feed
  // and the generic ops feed both filter on expires_at), so it must not
  // wedge new work either: the reads below ignore it. Its row is left
  // PENDING on purpose. A cell that started the op before the deadline may
  // still be running it and will ack it later; flipping the row terminal
  // here would drop that ack (acks match status='PENDING' only) and, for
  // MIGRATIONS_APPLY, skip the ledger update so a retry re-applies
  // migrations. Retention reaps expired PENDING rows a day after expiry.
  const [legacy] = await rows(
    client,
    `select id from plane_d1_ops
      where cell_id=$1 and database_id=$2 and status='PENDING'
        and (expires_at is null or expires_at > now())
        and ($3::text is null or id<>$3::text)
        and ($4::text[] is null or kind<>all($4::text[])) limit 1`,
    [cell, database, options.exceptLegacyOpId ?? null, options.exceptKinds ?? null]
  )
  if (legacy) throw new OfControlError(409, 'OF_D1_OPS_PENDING')
  const [generic] = await rows(
    client,
    `select id from plane_cell_ops
      where cell_id=$1 and resource_key=$2 and status='PENDING'
        and (expires_at is null or expires_at > now())
        and kind in ('EXPORT','IMPORT','DROP') limit 1`,
    [cell, database]
  )
  if (generic) throw new OfControlError(409, 'OF_D1_OPS_PENDING')
}
