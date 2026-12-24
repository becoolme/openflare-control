/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Cell delete cleanup: the handler locks the cell row before touching any
 * cluster-scoped table, removes encrypted R2 remote mounts, and purges the
 * soft-deleted container state that a re-created cell id would otherwise
 * inherit.
 *
 * Requires DATABASE_URL (CI provides Postgres); skipped otherwise.
 */
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool, type PoolClient } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { RETENTION_DELETE_BATCH_SIZE } from './retentionBatch.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'cells-delete-e2e-token'
const auth = { authorization: `Bearer ${TOKEN}` }
const json = { ...auth, 'content-type': 'application/json' }

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('cell delete cleanup e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const orphanCell = `missing-${suffix}`
  const r2Cell = `r2-${suffix}`
  const containerCell = `ctr-${suffix}`
  const raceCell = `race-${suffix}`
  const team = `team-${suffix}`

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: createSecretsCipher('test-secrets-cipher-key-0001'),
      signing: resolvePlaneSigningKey('cells-delete-signing-0123456789abcdef'),
    })
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [team, team])
  })
  afterAll(async () => {
    await pool.end()
  })

  async function call(
    method: string,
    path: string,
    body?: unknown
  ): Promise<{ status: number; body: any }> {
    const res = await app.request(path, {
      method,
      headers: json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  it('returns 404 before committing cleanup for a nonexistent cell', async () => {
    await pool.query(
      `insert into plane_kv_namespaces (namespace_id, physical_id, team_id, cluster_id, title)
       values ($1,$2,$3,$4,'orphan')`,
      [`orphan-${suffix}`, `ofkv_orphan-${suffix}`, team, orphanCell]
    )
    await pool.query(
      `insert into plane_r2_mounts
         (bucket_id, cell_id, team_id, namespace, target, credentials, version, state)
       values ($1,$2,$3,$4,$5,$6,$7,'pending')`,
      [
        `orphan-bucket-${suffix}`,
        orphanCell,
        team,
        `orphan/${suffix}`,
        { type: 's3', bucket: 'orphan', region: 'us-east-1', prefix: 'orphan/' },
        'enc:v1:orphan',
        randomUUID(),
      ]
    )

    const missing = await call('DELETE', `/api/v1/cells/${orphanCell}`)
    expect(missing.status).toBe(404)
    expect(missing.body.error.code).toBe('OF_CELL_NOT_FOUND')

    const left = await pool.query(
      `select
         (select count(*)::int from plane_kv_namespaces where cluster_id=$1) as namespaces,
         (select count(*)::int from plane_r2_mounts where cell_id=$1) as mounts`,
      [orphanCell]
    )
    expect(left.rows[0]).toMatchObject({ namespaces: 1, mounts: 1 })

    await pool.query('delete from plane_kv_namespaces where cluster_id=$1', [orphanCell])
    await pool.query('delete from plane_r2_mounts where cell_id=$1', [orphanCell])
  })

  it('removes an R2 remote mount and its credentials with the cell', async () => {
    expect((await call('POST', '/api/v1/cells', { cellId: r2Cell })).status).toBe(201)
    const bucketName = `cb-${suffix}`.slice(0, 63).toLowerCase()
    const created = await call('POST', `/api/v1/cells/${r2Cell}/r2/buckets`, {
      teamId: team,
      bucketName,
      backend: {
        type: 's3',
        bucket: 'remote-fixture',
        region: 'us-east-1',
        prefix: `tests/${suffix}/`,
        credentials: { accessKeyId: 'fixture-id', secretAccessKey: 'fixture-secret' },
      },
    })
    expect(created.status).toBe(201)

    const mounted = await pool.query('select credentials from plane_r2_mounts where cell_id=$1', [
      r2Cell,
    ])
    expect(mounted.rows).toHaveLength(1)
    expect(mounted.rows[0].credentials).toContain('enc:v2:')

    expect((await call('DELETE', `/api/v1/cells/${r2Cell}`)).status).toBe(200)
    const remaining = await pool.query(
      `select
         (select count(*)::int from plane_r2_mounts where cell_id=$1) as mounts,
         (select count(*)::int from plane_r2_buckets where cluster_id=$1) as buckets`,
      [r2Cell]
    )
    expect(remaining.rows[0]).toMatchObject({ mounts: 0, buckets: 0 })
  })

  it('purges soft-deleted containers, volumes and status so a re-created cell is empty', async () => {
    expect((await call('POST', '/api/v1/cells', { cellId: containerCell })).status).toBe(201)
    const container = `ctr-${suffix}`
    const volume = `vol-${suffix}`
    await pool.query(
      `insert into plane_containers
         (container_id, team_id, cluster_id, environment_id, name, status, deleted_at)
       values ($1,$2,$3,null,'web','DELETED',now())`,
      [container, team, containerCell]
    )
    await pool.query(
      `insert into plane_container_volumes
         (volume_id, container_id, team_id, cluster_id, name, size_gb, deleted_at, retain_until)
       values ($1,$2,$3,$4,'data',1,now(),now()+interval '7 days')`,
      [volume, container, team, containerCell]
    )
    await pool.query(
      `insert into plane_cell_container_status (cluster_id, revision, observed_at)
       values ($1,1,now())`,
      [containerCell]
    )
    await pool.query(
      `insert into plane_container_deletions
         (team_id, cluster_id, container_id, volume_id, revision)
       values ($1,$2,$3,$4,1)`,
      [team, containerCell, container, volume]
    )

    expect((await call('DELETE', `/api/v1/cells/${containerCell}`)).status).toBe(200)

    const leftovers = async () =>
      (
        await pool.query(
          `select
             (select count(*)::int from plane_containers where cluster_id=$1) as containers,
             (select count(*)::int from plane_container_volumes where cluster_id=$1) as volumes,
             (select count(*)::int from plane_cell_container_status where cluster_id=$1) as status,
             (select count(*)::int from plane_container_deletions where cluster_id=$1) as tombstones`,
          [containerCell]
        )
      ).rows[0]
    expect(await leftovers()).toMatchObject({ containers: 0, volumes: 0, status: 0, tombstones: 0 })

    expect((await call('POST', '/api/v1/cells', { cellId: containerCell })).status).toBe(201)
    expect(await leftovers()).toMatchObject({ containers: 0, volumes: 0, status: 0, tombstones: 0 })
  })

  it('deletes large log, publication and op backlogs in bounded batches', async () => {
    const batchCell = `batch-${suffix}`
    expect((await call('POST', '/api/v1/cells', { cellId: batchCell })).status).toBe(201)
    // One row over the shared retention batch size forces a second batch in
    // each large-table delete. Keeping the rows otherwise minimal makes the
    // regression about the loop shape rather than fixture size.
    await pool.query(
      `insert into plane_logs (cell_id, worker_id, seq, ts_ms)
       select $1, 'w', g, g from generate_series(1, ${RETENTION_DELETE_BATCH_SIZE + 1}) g`,
      [batchCell]
    )
    await pool.query(
      `insert into plane_publications
         (cell_id, revision, envelope, payload_digest, envelope_digest, cause, issued_at, expires_at)
       select $1, g, '{}'::jsonb, 'p', 'e', 'TEST', now(), now() + interval '1 hour'
         from generate_series(900000, 900000 + ${RETENTION_DELETE_BATCH_SIZE}) g`,
      [batchCell]
    )
    await pool.query(
      `insert into plane_cell_ops (id, cell_id, kind, payload)
       select 'co-' || $1 || '-' || g, $1, 'TEST', '{}'::jsonb from generate_series(1, ${RETENTION_DELETE_BATCH_SIZE + 1}) g`,
      [batchCell]
    )
    await pool.query(
      `insert into plane_d1_ops (id, cell_id, database_id, kind, payload)
       select 'd1-' || $1 || '-' || g, $1, 'db', 'TEST', '{}'::jsonb from generate_series(1, ${RETENTION_DELETE_BATCH_SIZE + 1}) g`,
      [batchCell]
    )

    // Statement-level transition-table triggers make the regression test
    // sensitive to the statement shape, not just the final rows: the pre-fix
    // single unbounded DELETE would exceed the batch ceiling and fail here,
    // while the required bounded DELETE batches pass.
    await pool.query(`
      create or replace function plane_cell_delete_test_batch_limit()
      returns trigger language plpgsql as $$
      begin
        if (select count(*) from old_rows where cell_id = '${batchCell}')
          > ${RETENTION_DELETE_BATCH_SIZE}
        then
          raise exception 'unbounded cell delete batch';
        end if;
        return null;
      end
      $$`)
    const batchedTables = [
      'plane_logs',
      'plane_publications',
      'plane_cell_ops',
      'plane_d1_ops',
    ] as const
    for (const table of batchedTables) {
      await pool.query(`drop trigger if exists plane_cell_delete_test_batch_limit on ${table}`)
      await pool.query(`
        create trigger plane_cell_delete_test_batch_limit
        after delete on ${table}
        referencing old table as old_rows
        for each statement execute function plane_cell_delete_test_batch_limit()`)
    }
    let deleteStatus: number
    try {
      deleteStatus = (await call('DELETE', `/api/v1/cells/${batchCell}`)).status
    } finally {
      for (const table of batchedTables) {
        await pool.query(`drop trigger if exists plane_cell_delete_test_batch_limit on ${table}`)
      }
      await pool.query('drop function if exists plane_cell_delete_test_batch_limit()')
    }
    expect(deleteStatus).toBe(200)
    const remaining = await pool.query(
      `select
         (select count(*)::int from plane_logs where cell_id=$1) as logs,
         (select count(*)::int from plane_publications where cell_id=$1) as publications,
         (select count(*)::int from plane_cell_ops where cell_id=$1) as cell_ops,
         (select count(*)::int from plane_d1_ops where cell_id=$1) as d1_ops`,
      [batchCell]
    )
    expect(remaining.rows[0]).toMatchObject({ logs: 0, publications: 0, cell_ops: 0, d1_ops: 0 })
  })

  it('serialises with a resource create that holds the cell lock', async () => {
    expect((await call('POST', '/api/v1/cells', { cellId: raceCell })).status).toBe(201)
    const namespace = `race-ns-${suffix}`
    const creator: PoolClient = await pool.connect()
    try {
      await creator.query('begin')
      await creator.query(
        'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict do nothing',
        [raceCell]
      )
      // Cooperating writers lock the cell row before inserting catalog rows.
      await creator.query('select 1 from plane_cells where cluster_id=$1 for update', [raceCell])
      await creator.query(
        `insert into plane_kv_namespaces (namespace_id, physical_id, team_id, cluster_id, title)
         values ($1,$2,$3,$4,'race')`,
        [namespace, `ofkv_${namespace}`, team, raceCell]
      )

      const deleting = call('DELETE', `/api/v1/cells/${raceCell}`)
      await waitForCellLockWait()

      await creator.query('commit')
      expect((await deleting).status).toBe(200)

      const after = await pool.query(
        `select
           (select count(*)::int from plane_kv_namespaces where cluster_id=$1) as namespaces,
           (select count(*)::int from plane_cells where cell_id=$1) as cells`,
        [raceCell]
      )
      expect(after.rows[0]).toMatchObject({ namespaces: 0, cells: 0 })
    } finally {
      await creator.query('rollback').catch(() => {})
      creator.release()
    }
  })

  async function waitForCellLockWait(): Promise<void> {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const waiting = await pool.query(
        `select 1 from pg_stat_activity
          where datname = current_database()
            and wait_event_type = 'Lock'
            and query like '%select 1 from plane_cells where cell_id=$1 for update%'
          limit 1`
      )
      if (waiting.rowCount) return
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error('cell delete did not block on the cell row lock')
  }
})
