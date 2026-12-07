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

  it('migrates the pre-rename runtime column default and rows on boot', async () => {
    // Simulate a database created before the vrt→of rename: plane_workers
    // already existed, so `create table if not exists` never re-applied and
    // the column default stayed 'VRT'. Every worker row written before the
    // upgrade — and every row written after it, since inserts rely on the
    // default — carries the old label, which the runtime='OF' cell
    // projection filters out of compute.desired entirely.
    const suffix = Math.random().toString(16).slice(2, 10)
    const team = `mig-team-${suffix}`
    const cell = `mig-cell-${suffix}`
    const workerId = `${team}:w`
    await pool.query(`alter table plane_workers alter column runtime set default 'VRT'`)
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [workerId, team, cell, 'w']
    )
    try {
      const before = await pool.query('select runtime from plane_workers where id=$1', [workerId])
      expect(before.rows[0]?.runtime).toBe('VRT')

      // Boot re-applies the schema; the migration must re-pin the column
      // default and relabel the legacy rows.
      await applySchema(pool)

      const defaultExpr = await pool.query(
        `select pg_get_expr(a.adbin, a.adrelid) as expr
           from pg_attrdef a
           join pg_attribute at on at.attrelid = a.adrelid and at.attnum = a.adnum
          where a.adrelid = 'plane_workers'::regclass and at.attname = 'runtime'`
      )
      expect(defaultExpr.rows[0]?.expr).toBe(`'OF'::text`)
      const row = await pool.query('select runtime from plane_workers where id=$1', [workerId])
      expect(row.rows[0]?.runtime).toBe('OF')

      // Inserts never write the column explicitly, so the re-pinned default
      // is what makes post-upgrade workers visible again.
      const newWorkerId = `${team}:w2`
      await pool.query(
        'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
        [newWorkerId, team, cell, 'w2']
      )
      const inserted = await pool.query('select runtime from plane_workers where id=$1', [
        newWorkerId,
      ])
      expect(inserted.rows[0]?.runtime).toBe('OF')

      // The migration is idempotent: a second boot is a no-op.
      await applySchema(pool)
      const again = await pool.query('select runtime from plane_workers where id=$1', [workerId])
      expect(again.rows[0]?.runtime).toBe('OF')
    } finally {
      // The test database is shared across files; never leak the pre-rename
      // default or the rows into unrelated suites when assertions fail.
      await pool.query(`alter table plane_workers alter column runtime set default 'OF'`)
      await pool.query('delete from plane_workers where team_id=$1', [team])
    }
  })
})
