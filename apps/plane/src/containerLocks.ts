/** Advisory lock ordering shared by every mutation of one standalone container. */
import type { PoolClient } from 'pg'

/** Serialize mutations of one container before the containing cell row lock.
 * Keeping this order fixed avoids deadlocks between deployments, rollbacks,
 * secret updates and build completion. */
export const containerLock =
  (team: string, cell: string, name: string) => async (client: PoolClient) => {
    await client.query('select pg_advisory_xact_lock(hashtext($1))', [
      `plane-container:${team}:${cell}:${name}`,
    ])
  }
