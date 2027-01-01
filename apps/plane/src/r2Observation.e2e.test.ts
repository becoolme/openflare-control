import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { applySchema } from './applySchema.js'
import { observeR2StatsOnce } from './r2Observation.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip

maybe('R2 stats observation e2e', () => {
  let pool: Pool
  const suffix = randomBytes(6).toString('hex')
  const cell = `r2obs-${suffix}`
  const team = `r2obs-team-${suffix}`
  const bucket = (prefix: 'of' | 'ofp' | 'vrt') => `${prefix}-${randomBytes(13).toString('hex')}`
  const valid = bucket('of')
  const invalid = bucket('vrt')
  const authFailed = bucket('of')
  const transient = bucket('of')
  const mounted = bucket('ofp')

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await applySchema(pool)
    await pool.query(
      `insert into plane_cells (cell_id, cluster_id, capabilities)
       values ($1,$1,'{"r2":true}'::jsonb)`,
      [cell]
    )
    await pool.query(
      `insert into plane_r2_buckets (bucket_name,bucket_id,team_id,cluster_id,shared_storage)
       values ($1,$2,$6,$7,true),($3,$4,$6,$7,true),($5,$8,$6,$7,true),
              ($9,$10,$6,$7,true),($11,$12,$6,$7,true)`,
      [
        `obs-valid-${suffix}`,
        valid,
        `obs-invalid-${suffix}`,
        invalid,
        `obs-auth-${suffix}`,
        team,
        cell,
        authFailed,
        `obs-transient-${suffix}`,
        transient,
        `obs-mounted-${suffix}`,
        mounted,
      ]
    )
    await pool.query(
      `insert into plane_r2_mounts
         (bucket_id,cell_id,team_id,namespace,target,version,state,checked_at,initialized)
       values ($1,$2,$3,$4,'{}'::jsonb,gen_random_uuid(),'ready',now(),true)`,
      [mounted, cell, team, `ns-${suffix}`]
    )
    await pool.query(
      `insert into plane_cell_ops
         (id,cell_id,worker_id,resource_key,kind,payload,status,error,created_at)
       values
         ($1,$2,'',$3,'R2_STATS','{}','FAILED','R2_PROVIDER_AUTH: upstream 401',now()-interval '2 hours'),
         ($4,$2,'',$5,'R2_STATS','{}','FAILED','R2_PROVIDER_UNAVAILABLE: upstream timeout',now()-interval '2 hours'),
         ($6,$2,'',$7,'R2_STATS','{}','FAILED','R2_PROVIDER_AUTH: upstream 401',now()-interval '2 hours')`,
      [
        `obs-auth-op-${suffix}`,
        cell,
        authFailed,
        `obs-transient-op-${suffix}`,
        transient,
        `obs-mount-op-${suffix}`,
        mounted,
      ]
    )
  })

  afterAll(async () => {
    if (pool) {
      await pool.query('delete from plane_cell_ops where cell_id=$1', [cell])
      await pool.query('delete from plane_r2_mounts where cell_id=$1', [cell])
      await pool.query('delete from plane_r2_buckets where cluster_id=$1', [cell])
      await pool.query('delete from plane_cells where cell_id=$1', [cell])
      await pool.end()
    }
  })

  it('filters unsupported and permanently failed buckets before the scan limit', async () => {
    const now = Date.now()
    // The observer is fleet-wide and the plane suite shares one database, so
    // buckets from other test files are candidates too. Assert only on this
    // cell, and roll back so no scans are queued for anyone else's cell.
    const client = await pool.connect()
    let report: Awaited<ReturnType<typeof observeR2StatsOnce>>
    let rows: { resource_key: string; n: number }[]
    try {
      await client.query('begin')
      report = await observeR2StatsOnce(client, {
        staleMs: 60_000,
        now,
        processStartedAtMs: now - 3 * 60 * 60_000,
        limit: 1000,
      })
      rows = (
        await client.query(
          `select resource_key, count(*)::int as n from plane_cell_ops
            where cell_id=$1 and kind='R2_STATS' and status='PENDING'
            group by resource_key order by resource_key`,
          [cell]
        )
      ).rows
    } finally {
      await client.query('rollback')
      client.release()
    }
    // Unsupported and permanently failed buckets are dropped in SQL, so none
    // of them ever occupies a slot of the scan limit.
    expect(report).toMatchObject({ unsupported: 0, suppressed: 0 })
    expect(report.enqueued).toBe(report.scanned)
    expect(report.scanned).toBeGreaterThanOrEqual(3)
    expect(rows.map((row) => row.resource_key).sort()).toEqual([valid, transient, mounted].sort())
    expect(rows.every((row) => row.n === 1)).toBe(true)
  })
})
