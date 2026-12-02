import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { applySchema } from './applySchema.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip

maybe('applySchema', () => {
  let pool: Pool

  beforeAll(() => {
    pool = new Pool({ connectionString: url })
  })
  afterAll(async () => {
    await pool.end()
  })

  it('serializes concurrent boots and leaves the schema usable', async () => {
    await Promise.all([applySchema(pool), applySchema(pool), applySchema(pool)])
    const { rows } = await pool.query('select count(*)::int as n from plane_cells')
    expect(rows[0]?.n).toBeGreaterThanOrEqual(0)

    const columns = await pool.query(
      `select column_name
         from information_schema.columns
        where table_name='plane_git_deployments'
          and column_name in ('lease_expires_at','heartbeat_at','cancel_requested_at')`
    )
    expect(columns.rows.map((row) => row.column_name).sort()).toEqual([
      'cancel_requested_at',
      'heartbeat_at',
      'lease_expires_at',
    ])
    const leaseIndex = await pool.query(
      `select 1
         from pg_indexes
        where tablename='plane_git_deployments'
          and indexname='plane_git_deployments_lease_expiry'`
    )
    expect(leaseIndex.rowCount).toBe(1)
  })
})
