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
    const tlsSweepIndex = await pool.query(
      `select indexdef
         from pg_indexes
        where tablename='plane_hostnames'
          and indexname='plane_hostnames_tls_sweep'`
    )
    expect(tlsSweepIndex.rowCount).toBe(1)
    expect(tlsSweepIndex.rows[0]?.indexdef).toContain('tls_checked_at')
    expect(tlsSweepIndex.rows[0]?.indexdef).toContain('NULLS FIRST')
    expect(tlsSweepIndex.rows[0]?.indexdef).toContain(`kind = 'CUSTOM'::text`)
    expect(tlsSweepIndex.rows[0]?.indexdef).toContain(`status = 'VERIFIED'::text`)
    expect(tlsSweepIndex.rows[0]?.indexdef).toContain('route_enabled')
  })

  it('serves TLS sweep selection from the partial hostname index', async () => {
    // enable_seqscan=off proves the index shape is usable without depending on
    // the small shared test database making a sequential scan look cheaper.
    const client = await pool.connect()
    try {
      await client.query('set enable_seqscan=off')
      const stale = await client.query<{ 'QUERY PLAN': string }>(
        `explain select id, hostname, verified_at, tls_status
           from plane_hostnames
          where kind='CUSTOM' and status='VERIFIED' and route_enabled
            and tls_checked_at is not null and tls_checked_at < $1
          order by tls_checked_at asc nulls first
          limit 10`,
        [new Date()]
      )
      expect(stale.rows.map((row) => row['QUERY PLAN']).join('\n')).toContain(
        'plane_hostnames_tls_sweep'
      )
      const neverProbed = await client.query<{ 'QUERY PLAN': string }>(
        `explain select id, hostname, verified_at, tls_status
           from plane_hostnames
          where kind='CUSTOM' and status='VERIFIED' and route_enabled
            and tls_checked_at is null
          limit 10`
      )
      expect(neverProbed.rows.map((row) => row['QUERY PLAN']).join('\n')).toContain(
        'plane_hostnames_tls_sweep'
      )
    } finally {
      await client.query('reset enable_seqscan').catch(() => {})
      client.release()
    }
  })

  it('adds the stage-log size constraint without validating legacy rows', async () => {
    // A pre-constraint row above the 2 MiB cap must not block boot: the
    // constraint is added NOT VALID, so apply still succeeds and only new rows
    // are checked. The foreign key is dropped around the fixture insert
    // because no real build exists for the oversized legacy row.
    const legacyBuild = `bld_${'0'.repeat(24)}`
    const client = await pool.connect()
    let foreignKey: string | undefined
    try {
      await client.query('begin')
      const fk = await client.query(
        `select conname from pg_constraint
          where conrelid='plane_build_stage_logs'::regclass and contype='f'`
      )
      foreignKey = fk.rows[0]?.conname as string | undefined
      if (foreignKey) {
        await client.query(`alter table plane_build_stage_logs drop constraint "${foreignKey}"`)
      }
      await client.query(
        'alter table plane_build_stage_logs drop constraint if exists plane_build_stage_logs_output_bytes'
      )
      await client.query(
        `insert into plane_build_stage_logs(build_id,attempt,stage,stdout,stderr,truncated)
         values ($1,1,'build',repeat('x',2097153),'',false)`,
        [legacyBuild]
      )
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
    try {
      await applySchema(pool)
      const constraint = await pool.query(
        `select convalidated, pg_get_constraintdef(oid) as definition
           from pg_constraint where conname='plane_build_stage_logs_output_bytes'`
      )
      expect(constraint.rows[0]?.convalidated).toBe(false)
      expect(constraint.rows[0]?.definition).toContain('2097152')
    } finally {
      await pool.query('delete from plane_build_stage_logs where build_id=$1', [legacyBuild])
      if (foreignKey) {
        await pool.query(
          `alter table plane_build_stage_logs add constraint "${foreignKey}"
             foreign key (build_id) references plane_image_builds(build_id) on delete cascade`
        )
      }
    }
  })

  it('deduplicates legacy cli auth codes before enforcing one per challenge', async () => {
    // Before the unique index, concurrent approvals could store two codes for
    // one PKCE challenge. Simulate such a database and prove that boot keeps
    // one row and then enforces the constraint.
    const suffix = Math.random().toString(16).slice(2, 10)
    const challenge = `legacy-challenge-${suffix}`
    await pool.query('drop index if exists plane_cli_auth_codes_challenge')
    try {
      await pool.query(
        `insert into plane_cli_auth_codes (code_hash,challenge,label,expires_at)
         values ($1,$2,'of legacy',$3), ($4,$2,'of legacy',$5)`,
        [
          `${suffix}-older`,
          challenge,
          new Date(Date.now() + 60_000).toISOString(),
          `${suffix}-newer`,
          new Date(Date.now() + 120_000).toISOString(),
        ]
      )

      await applySchema(pool)

      const kept = await pool.query(
        'select code_hash from plane_cli_auth_codes where challenge=$1',
        [challenge]
      )
      expect(kept.rows.map((row) => row.code_hash)).toEqual([`${suffix}-newer`])
      const index = await pool.query(
        `select 1 from pg_indexes
          where tablename='plane_cli_auth_codes'
            and indexname='plane_cli_auth_codes_challenge'`
      )
      expect(index.rowCount).toBe(1)
    } finally {
      await pool.query('delete from plane_cli_auth_codes where challenge=$1', [challenge])
      // Restore the index if an assertion failed before applySchema could.
      await applySchema(pool)
    }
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
