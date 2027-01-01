import type { Pool } from 'pg'

/**
 * The database clock as an ISO timestamp. A declare-lost freshness fence is
 * compared with `last_poll_at`, which the database stamps, and a fence later
 * than the database clock is refused, so tests take "now" from the same clock.
 */
export async function databaseNow(pool: Pool): Promise<string> {
  const { rows } = await pool.query<{ now: Date }>('select now() as now')
  return rows[0]!.now.toISOString()
}
