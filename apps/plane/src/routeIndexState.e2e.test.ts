/**
 * Route-index revision state: per-table counters keep concurrent writers to
 * different route tables off one hot row, and the database epoch keeps an
 * ETag from repeating after a restore rewinds the counters.
 *
 * The suite owns a scratch database so it can rewind counters and the epoch
 * exactly as a restored dump would, without disturbing the shared test DB.
 */
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool, type PoolClient } from 'pg'
import { applySchema } from './applySchema.js'
import {
  formatRouteIndexRevision,
  readRouteIndexVersion,
  routeIndexEtag,
  rotateRouteIndexEpoch,
} from './edgeRouteIndex.js'

const databaseUrl = process.env.DATABASE_URL
const maybe = databaseUrl ? describe : describe.skip

const SOURCES = [
  'plane_cell_endpoints',
  'plane_cells',
  'plane_containers',
  'plane_git_previews',
  'plane_hostnames',
  'plane_workers',
]

function connectionFor(database: string) {
  const url = new URL(databaseUrl ?? 'postgresql://skipped/')
  url.pathname = `/${database}`
  return url.toString()
}

function databaseName() {
  return `ofrouteState${randomBytes(6).toString('hex')}`.toLowerCase()
}

async function counters(db: Pool | PoolClient): Promise<Record<string, number>> {
  const { rows } = await db.query<{ source: string; version: string }>(
    'select source, version::text as version from plane_route_index_state order by source'
  )
  return Object.fromEntries(rows.map((row) => [row.source, Number(row.version)]))
}

function allAt(version: number): Record<string, number> {
  return Object.fromEntries(SOURCES.map((source) => [source, version]))
}

maybe('route-index revision state', () => {
  const admin = new Pool({ connectionString: connectionFor('postgres') })
  const database = databaseName()
  let pool: Pool

  beforeAll(async () => {
    await admin.query(`create database ${database}`)
    pool = new Pool({ connectionString: connectionFor(database) })
    await applySchema(pool)
  }, 60_000)

  afterAll(async () => {
    await pool?.end().catch(() => {})
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        await admin.query(`drop database if exists ${database}`)
        break
      } catch {
        // ignore: the dropped pool may still hold a connection for a moment; retry
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
    await admin.end()
  })

  it('bumps only the counter of the table that changed', async () => {
    const client = await pool.connect()
    try {
      // Repeatable read keeps unrelated suites on the shared server from
      // changing the deltas while the transaction is open.
      await client.query('begin isolation level repeatable read')
      const before = await counters(client)
      expect(Object.keys(before).sort()).toEqual(SOURCES)

      await client.query(
        `insert into plane_cells (cell_id, cluster_id) values ('ri-cells','ri-cells')`
      )
      const after = await counters(client)
      expect(after.plane_cells).toBe((before.plane_cells ?? 0) + 1)
      for (const source of SOURCES) {
        if (source !== 'plane_cells') expect(after[source]).toBe(before[source])
      }
    } finally {
      await client.query('rollback').catch(() => {})
      client.release()
    }
  })

  it('does not serialize writers that touch different route tables', async () => {
    const first = await pool.connect()
    const second = await pool.connect()
    const probe = await pool.connect()
    try {
      await first.query('begin')
      await first.query(
        `insert into plane_cells (cell_id, cluster_id) values ('ri-lock','ri-lock')`
      )

      await second.query('begin')
      await second.query("set local lock_timeout = '750ms'")
      // With one singleton counter row this insert would wait for `first`
      // (which keeps its transaction open) and fail the lock timeout.
      await second.query(
        `insert into plane_workers (id, team_id, cluster_id, name)
         values ('ri-lock-team:w','ri-lock-team','ri-lock','w')`
      )
      const during = await counters(probe)
      expect(during.plane_cells).toBeGreaterThanOrEqual(1)
      expect(during.plane_workers).toBeGreaterThanOrEqual(1)
      await second.query('commit')
    } finally {
      await first.query('rollback').catch(() => {})
      first.release()
      second.release()
      probe.release()
    }
  })

  it('never reuses a served ETag after a restore rewinds the counters', async () => {
    const oldEpoch = '00000000-0000-4000-8000-000000000001'

    // The dump was taken by an earlier database incarnation: counters at 40
    // under the epoch that was current at backup time.
    await pool.query('update plane_route_index_state set version = 40')
    await pool.query('update plane_route_index_epoch set epoch=$1 where id=1', [oldEpoch])

    // Before the disaster the counters reached 100, and that ETag was served.
    await pool.query('update plane_route_index_state set version = 100')
    const servedBeforeRestore = routeIndexEtag(await readRouteIndexVersion(pool))
    expect(servedBeforeRestore).toBe(routeIndexEtag(formatRouteIndexRevision(oldEpoch, allAt(100))))

    // Restore the dump, then boot: the counters rewind to 40 and the boot
    // rotates the epoch, because the row (including its epoch) came back from
    // an earlier incarnation.
    await pool.query('update plane_route_index_state set version = 40')
    const beforeBoot = await readRouteIndexVersion(pool)
    expect(beforeBoot).toBe(formatRouteIndexRevision(oldEpoch, allAt(40)))
    const bootedEpoch = await rotateRouteIndexEpoch(pool)
    expect(bootedEpoch).not.toBe(oldEpoch)

    // Writes in the restored database climb back to the same counters that
    // were served before the disaster. The new epoch is what keeps the ETag
    // unique; without it the router would answer a stale 304.
    await pool.query('update plane_route_index_state set version = 100')
    const afterRestore = await readRouteIndexVersion(pool)
    expect(afterRestore).not.toBe(formatRouteIndexRevision(oldEpoch, allAt(100)))
    expect(routeIndexEtag(afterRestore)).not.toBe(servedBeforeRestore)
    expect(afterRestore).toBe(formatRouteIndexRevision(bootedEpoch, allAt(100)))

    // Every later boot rotates again, so an old validator never comes back
    // into service even if the counters stand still.
    const nextBootEpoch = await rotateRouteIndexEpoch(pool)
    expect(nextBootEpoch).not.toBe(bootedEpoch)
    const afterNextBoot = await readRouteIndexVersion(pool)
    expect(routeIndexEtag(afterNextBoot)).not.toBe(routeIndexEtag(afterRestore))
  })

  it('upgrades a database that still has the single-row revision table', async () => {
    // A database that ran the earlier conditional-poll schema has one
    // (id, version) row and no epoch-aware counters. Re-applying the schema
    // must replace it instead of failing the boot migration.
    await pool.query('drop table plane_route_index_state')
    await pool.query(
      `create table plane_route_index_state (
         id smallint primary key default 1 check (id = 1),
         version bigint not null check (version >= 0))`
    )
    await pool.query('insert into plane_route_index_state (id, version) values (1, 42)')

    await applySchema(pool)

    expect(await counters(pool)).toEqual(allAt(1))
    await pool.query(
      `insert into plane_cells (cell_id, cluster_id) values ('ri-upgrade','ri-upgrade')`
    )
    expect(await counters(pool)).toEqual({ ...allAt(1), plane_cells: 2 })
    const { rows } = await pool.query<{ epoch: string }>(
      'select epoch::text as epoch from plane_route_index_epoch where id=1'
    )
    expect(await readRouteIndexVersion(pool)).toBe(
      formatRouteIndexRevision(rows[0]!.epoch, { ...allAt(1), plane_cells: 2 })
    )
  })
})
