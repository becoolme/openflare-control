/**
 * Destination-name locking and conflict lookup for D1 databases.
 *
 * A database name is unique within (team, cell). Takeovers reserve the
 * destination name on the target cell while active, so create, rename and
 * takeover requests for the same destination name take one advisory lock and
 * check both the database catalog and active takeover reservations.
 */
import type { PoolClient } from 'pg'
import { OfControlError } from 'openflare-control'
import type { Row } from './storeRows.js'

type Queryable = Pick<PoolClient, 'query'>

export function d1NameLockKey(teamId: string, cellId: string, name: string): string {
  return `d1-name:${cellId}:${teamId}:${name}`
}

/** Acquire the destination-name advisory lock inside an existing transaction. */
export async function lockD1Name(
  client: Queryable,
  teamId: string,
  cellId: string,
  name: string
): Promise<void> {
  await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
    d1NameLockKey(teamId, cellId, name),
  ])
}

export function d1NameConflictError(message: string): OfControlError {
  return new OfControlError(409, message, 'OF_D1_TAKEOVER_NAME_CONFLICT')
}

/** Reject source-side changes (rename, delete) while a takeover owns the database. */
export async function assertNoActiveD1Takeover(
  client: Queryable,
  databaseId: string
): Promise<void> {
  const { rows: active } = await client.query(
    `select takeover_id from plane_d1_takeovers
      where database_id=$1 and state in ('PENDING','RUNNING') limit 1`,
    [databaseId]
  )
  const takeover = active[0] as Row | undefined
  if (takeover) {
    throw new OfControlError(
      409,
      `D1 database has an active takeover: ${String(takeover.takeover_id)}`,
      'OF_D1_TAKEOVER_ACTIVE'
    )
  }
}

export interface D1DestinationConflict {
  kind: 'database' | 'takeover'
  id: string
}

/** Existing database or active takeover reservation for the destination name. */
export async function findD1DestinationConflict(
  client: Queryable,
  input: {
    teamId: string
    cellId: string
    name: string
    exceptDatabaseId?: string | null
    exceptTakeoverId?: string | null
  }
): Promise<D1DestinationConflict | null> {
  const { rows: databases } = await client.query(
    `select database_id
       from plane_d1_databases
      where team_id=$1 and cluster_id=$2 and name=$3
        and ($4::text is null or database_id<>$4)
      limit 1`,
    [input.teamId, input.cellId, input.name, input.exceptDatabaseId ?? null]
  )
  const database = databases[0] as Row | undefined
  if (database) return { kind: 'database', id: String(database.database_id) }
  const { rows: reservations } = await client.query(
    `select takeover_id
       from plane_d1_takeovers
      where team_id=$1 and target_cell_id=$2 and database_name=$3
        and state in ('PENDING','RUNNING')
        and ($4::text is null or database_id<>$4)
        and ($5::text is null or takeover_id<>$5)
      limit 1`,
    [
      input.teamId,
      input.cellId,
      input.name,
      input.exceptDatabaseId ?? null,
      input.exceptTakeoverId ?? null,
    ]
  )
  const reservation = reservations[0] as Row | undefined
  if (reservation) return { kind: 'takeover', id: String(reservation.takeover_id) }
  return null
}
