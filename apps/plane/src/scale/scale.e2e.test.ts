import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { renewCellPublicationIfDue } from 'openflare-control'
import { applySchema } from '../applySchema.js'
import { buildPlaneCellView } from '../planeCellView.js'
import { pruneRetention, retentionFromEnv } from '../retention.js'
import { resolvePlaneSigningKey } from '../signing.js'
import { createPlaneStore } from '../store.js'
import { runTlsVerificationSweep } from '../tlsVerification.js'
import { writeTableGrowth } from '../metrics/growth.js'
import type { Point } from '../metrics/types.js'
import { pruneTraffic } from '../traffic/store.js'
import { seedScaleFixture, type SeededScale } from './fixture.js'
import { explainJson, nestedSeqScans, seqScans } from './plans.js'
import { resolveScaleProfile } from './profile.js'
import {
  trafficRetentionProbeHostname,
  writeTrafficRetentionProbe,
  type TrafficRetentionProbeGroup,
  type TrafficRetentionProbeScenario,
} from './trafficRetentionProbe.js'
import {
  AUDIT_RETENTION_SELECT_SQL,
  CELL_OPS_RETENTION_SELECT_SQL,
  CELL_USAGE_SQL,
  CELL_VIEW_WORKER_SQL,
  D1_OPS_RETENTION_SELECT_SQL,
  LOG_RETENTION_SELECT_SQL,
  PUBLICATION_EXPIRY_SQL,
  REQUIRED_INDEXES,
  ROUTE_INDEX_SQL,
  TEAM_USAGE_SQL,
  TEAM_WORKER_QUOTA_SQL,
  TLS_SWEEP_SQL,
  TRAFFIC_RETENTION_SQL,
  WORKER_HOSTNAMES_SQL,
} from './queries.js'

/**
 * Seeded-volume scale and soak checks for the Postgres-backed plane paths.
 *
 * The ordinary suite runs against a near-empty database, so a dropped index,
 * a new N+1, an unbatched delete or an unbounded read only shows up after
 * weeks of production growth. This file loads a profile-sized fixture into a
 * dedicated Postgres schema, asserts the access paths of the hot statements
 * with EXPLAIN, and runs one sweep of each background job against that data.
 *
 * It is deliberately not part of per-PR CI: it takes minutes and needs a few
 * million rows. The nightly workflow sets PLANE_SCALE_TEST=1 and
 * DATABASE_URL; locally the same command works with a disposable database:
 *
 *   PLANE_SCALE_TEST=1 DATABASE_URL=postgresql://... pnpm --filter openflare-plane test:scale
 *
 * PLANE_SCALE_PROFILE=smoke keeps the same shape at a size that finishes in
 * seconds while developing the suite.
 */
const databaseUrl = process.env.DATABASE_URL ?? ''
const enabled = databaseUrl !== '' && process.env.PLANE_SCALE_TEST === '1'
const maybe = enabled ? describe : describe.skip
const TEST_TIMEOUT = 20 * 60_000
const SCHEMA = 'openflare_scale_fixture'

maybe('seeded plane scale suite', () => {
  let admin: Pool
  let pool: Pool
  let seeded: SeededScale
  const profile = resolveScaleProfile()

  beforeAll(async () => {
    admin = new Pool({ connectionString: databaseUrl })
    await admin.query(`drop schema if exists ${SCHEMA} cascade`)
    await admin.query(`create schema ${SCHEMA}`)
    pool = new Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${SCHEMA}`,
    })
    await applySchema(pool)
    seeded = await seedScaleFixture(pool, profile, {
      progress: (message) => console.log(`[scale] ${message}`),
    })
    console.log(
      `[scale] profile=${profile.name} cells=${seeded.counts.cells} workers=${seeded.counts.workers} ` +
        `hostnames=${seeded.counts.hostnames} logs=${seeded.counts.logs} traffic=${seeded.counts.trafficRows}`
    )
  }, TEST_TIMEOUT)

  afterAll(async () => {
    await pool?.end().catch(() => {})
    if (admin) {
      await admin.query(`drop schema if exists ${SCHEMA} cascade`).catch(() => {})
      await admin.end()
    }
  }, TEST_TIMEOUT)

  it(
    'keeps every index the hot paths depend on',
    async () => {
      const { rows } = await pool.query<{ indexname: string }>(
        `select indexname from pg_indexes
          where schemaname = current_schema() and indexname = any($1::text[])`,
        [REQUIRED_INDEXES]
      )
      const present = new Set(rows.map((row) => row.indexname))
      const missing = REQUIRED_INDEXES.filter((name) => !present.has(name))
      expect(missing, `missing indexes: ${missing.join(', ')}`).toEqual([])
    },
    TEST_TIMEOUT
  )

  it(
    'finds a cell snapshot worker projection through an index',
    async () => {
      const plan = await explainJson(pool, CELL_VIEW_WORKER_SQL, [seeded.cellIds[0]!])
      expect(seqScans(plan).filter((scan) => scan.relation === 'plane_workers')).toEqual([])
    },
    TEST_TIMEOUT
  )

  it(
    'finds one worker hostname through an index',
    async () => {
      const plan = await explainJson(pool, WORKER_HOSTNAMES_SQL, [seeded.sampleWorkerId])
      expect(seqScans(plan).filter((scan) => scan.relation === 'plane_hostnames')).toEqual([])
    },
    TEST_TIMEOUT
  )

  it(
    'reads cell usage through the meter batch window index',
    async () => {
      const plan = await explainJson(pool, CELL_USAGE_SQL, [
        seeded.cellIds[0]!,
        24 * 60 * 60 * 1000,
        null,
      ])
      expect(seqScans(plan).filter((scan) => scan.relation === 'plane_meter_batches')).toEqual([])
    },
    TEST_TIMEOUT
  )

  it(
    'evaluates the team worker quota from an index',
    async () => {
      const plan = await explainJson(pool, TEAM_WORKER_QUOTA_SQL, [seeded.teamIds[0]!])
      expect(seqScans(plan).filter((scan) => scan.relation === 'plane_workers')).toEqual([])
    },
    TEST_TIMEOUT
  )

  it(
    'selects retention victims through indexes instead of full scans',
    async () => {
      const cases: Array<{ label: string; sql: string; params: unknown[]; relation: string }> = [
        {
          label: 'logs',
          sql: LOG_RETENTION_SELECT_SQL,
          params: [7, 5_000],
          relation: 'plane_logs',
        },
        {
          label: 'd1 ops',
          sql: D1_OPS_RETENTION_SELECT_SQL,
          params: [30, 5_000],
          relation: 'plane_d1_ops',
        },
        {
          label: 'cell ops',
          sql: CELL_OPS_RETENTION_SELECT_SQL,
          params: [30, 5_000],
          relation: 'plane_cell_ops',
        },
        {
          label: 'audit events',
          sql: AUDIT_RETENTION_SELECT_SQL,
          params: [365, 5_000],
          relation: 'plane_audit_events',
        },
      ]
      for (const testCase of cases) {
        const plan = await explainJson(pool, testCase.sql, testCase.params)
        const scans = seqScans(plan).filter((scan) => scan.relation === testCase.relation)
        expect(scans, `${testCase.label}: ${JSON.stringify(scans)}`).toEqual([])
      }
    },
    TEST_TIMEOUT
  )

  it(
    'keeps the full route index set-based rather than one lookup per hostname',
    async () => {
      const plan = await explainJson(pool, ROUTE_INDEX_SQL)
      expect(nestedSeqScans(plan, ['plane_hostnames', 'plane_workers', 'plane_cells'])).toEqual([])
    },
    TEST_TIMEOUT
  )

  it(
    'builds the full route index inside its poll budget',
    async () => {
      const started = Date.now()
      const { rows } = await pool.query(ROUTE_INDEX_SQL)
      const elapsed = Date.now() - started
      expect(rows).toHaveLength(seeded.counts.hostnames)
      expect(
        elapsed,
        `route index over ${seeded.counts.hostnames} hostnames took ${elapsed}ms`
      ).toBeLessThan(profile.budgets.routeIndexMs)
    },
    TEST_TIMEOUT
  )

  it(
    'serves a cell usage window inside its endpoint budget',
    async () => {
      const started = Date.now()
      await pool.query(CELL_USAGE_SQL, [seeded.cellIds[0]!, 24 * 60 * 60 * 1000, null])
      const elapsed = Date.now() - started
      expect(elapsed, `cell usage took ${elapsed}ms`).toBeLessThan(profile.budgets.usageMs)
    },
    TEST_TIMEOUT
  )

  it(
    'serves a team usage month inside its endpoint budget',
    async () => {
      const now = new Date()
      const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
      const end = new Date(start)
      end.setUTCMonth(end.getUTCMonth() + 1)
      const started = Date.now()
      await pool.query(TEAM_USAGE_SQL, [seeded.teamIds[0]!, start, end, now, null])
      const elapsed = Date.now() - started
      expect(elapsed, `team usage took ${elapsed}ms`).toBeLessThan(profile.budgets.usageMs)
    },
    TEST_TIMEOUT
  )

  it(
    'probes one TLS batch inside its sweep budget',
    async () => {
      const deps = {
        pool,
        probe: async () => ({
          ok: true as const,
          certExpiresAt: new Date(Date.now() + 60 * 86_400_000),
        }),
        probeConfig: { timeoutMs: 1_000, port: 443 },
        pendingWindowMs: 86_400_000,
        intervalMs: 60 * 60_000,
      }
      const started = Date.now()
      const candidate = await pool.query(TLS_SWEEP_SQL, [200])
      expect(candidate.rows).toHaveLength(200)
      const report = await runTlsVerificationSweep(deps, { batchSize: 200, concurrency: 4 })
      const elapsed = Date.now() - started
      expect(report.scanned).toBe(200)
      expect(report.active).toBe(200)
      expect(elapsed, `TLS sweep took ${elapsed}ms`).toBeLessThan(profile.budgets.tlsSweepMs)
    },
    TEST_TIMEOUT
  )

  it(
    'rebuilds a cell snapshot without a query per worker',
    async () => {
      const client = await pool.connect()
      try {
        const started = Date.now()
        const view = await buildPlaneCellView(client, seeded.cellIds[0]!)
        const elapsed = Date.now() - started
        expect(view.length).toBeGreaterThan(0)
        expect(elapsed, `cell snapshot with ${view.length} workers took ${elapsed}ms`).toBeLessThan(
          profile.budgets.cellViewMs
        )
      } finally {
        client.release()
      }
    },
    TEST_TIMEOUT
  )

  it(
    'renews only the due cell and finishes inside the heartbeat interval',
    async () => {
      const store = createPlaneStore(pool)
      const signing = resolvePlaneSigningKey('scale-suite-signing-secret-0123456789abcdef')
      const { rows } = await pool.query<{ cluster_id: string }>(
        'select cluster_id from plane_cells order by cluster_id'
      )
      const started = Date.now()
      let renewed = 0
      for (const row of rows) {
        const outcome = await store.runCellTransaction(row.cluster_id, (tx) =>
          renewCellPublicationIfDue(tx, { now: new Date(), signing })
        )
        if (outcome.renewed) renewed += 1
      }
      const elapsed = Date.now() - started
      expect(renewed).toBe(1)
      expect(elapsed, `publication renewal pass took ${elapsed}ms`).toBeLessThan(
        profile.budgets.renewalMs
      )
    },
    TEST_TIMEOUT
  )

  it(
    'reports the seeded table sizes as growth gauges',
    async () => {
      const points: Point[] = []
      const count = await writeTableGrowth(
        pool,
        {
          write(_bucket, written) {
            points.push(...written)
            return written.length
          },
        },
        { now: 1_000 }
      )
      expect(count).toBeGreaterThan(0)
      const rows = new Map(
        points
          .filter((point) => point.metric === 'plane_table_rows')
          .map((point) => [point.labels.table, point.value])
      )
      for (const table of [
        'plane_logs',
        'plane_d1_ops',
        'plane_traffic_minute',
        'plane_meter_batches',
        'plane_publications',
        'plane_workers',
      ]) {
        expect(rows.has(table), `missing growth gauge for ${table}`).toBe(true)
      }
      expect(rows.get('plane_logs')).toBeGreaterThanOrEqual(seeded.counts.logs * 0.9)
      expect(rows.get('plane_hostnames')).toBeGreaterThanOrEqual(seeded.counts.hostnames * 0.9)
      expect(points.some((point) => point.metric === 'plane_table_bytes' && point.value > 0)).toBe(
        true
      )
    },
    TEST_TIMEOUT
  )

  it(
    'drains the retention backlog inside one scheduled pass',
    async () => {
      const store = createPlaneStore(pool)
      const cfg = {
        ...retentionFromEnv({}),
        logRetentionDays: 7,
        opsRetentionDays: 30,
        auditRetentionDays: 365,
        trafficMinuteHours: 48,
        trafficDayDays: 400,
        budgetMs: 0,
        keepPerCell: 20,
      }
      const retentionReference = (
        await pool.query<{ reference_time: Date }>('select now() as reference_time')
      ).rows[0]!.reference_time
      const started = Date.now()
      const report = await pruneRetention(pool, store, cfg)
      const elapsed = Date.now() - started
      expect(report.logsDeleted).toBeGreaterThanOrEqual(seeded.counts.oldLogs)
      expect(report.d1OpsDeleted).toBe(seeded.counts.d1Ops)
      expect(report.cellOpsDeleted).toBe(seeded.counts.cellOps)
      expect(report.auditEventsDeleted).toBe(seeded.counts.auditEvents)
      const eligibleProbeRows = seeded.trafficProbe.minutes.filter(
        (row) => row.group === 'eligible'
      ).length
      expect(report.trafficMinuteDeleted).toBeGreaterThanOrEqual(eligibleProbeRows)
      expect(report.publicationsDeleted).toBeGreaterThan(0)
      expect(report.truncated, `truncated tables: ${report.truncatedTables.join(', ')}`).toBe(false)
      // Use the pre-pass reference for both remaining-row checks. Eligibility
      // only grows while the pass runs, while rows inside the protected UTC
      // window, rows with dirty rollups and rows without a daily aggregate are
      // deliberate survivors rather than backlog.
      const remaining = await Promise.all([
        pool.query(
          `select count(*)::int as n from plane_logs
            where cell_id like $1 and created_at < $2::timestamptz - interval '7 days'`,
          [`${seeded.prefix}-%`, retentionReference]
        ),
        pool.query(
          `select count(*)::int as n from plane_traffic_minute m
            where m.cell_id like $1
              and m.bucket < $2::timestamptz - ($3::int * interval '1 hour')
              and not exists (
                select 1 from plane_traffic_rollup_dirty dirty
                 where dirty.cell_id = m.cell_id and dirty.hostname = m.hostname
                   and dirty.day = (m.bucket at time zone 'UTC')::date
              )
              and (m.bucket at time zone 'UTC')::date < (($2::timestamptz at time zone 'UTC')::date - 2)
              and exists (
                select 1 from plane_traffic_day d
                 where d.cell_id = m.cell_id and d.hostname = m.hostname
                   and d.day = (m.bucket at time zone 'UTC')::date
              )`,
          [`${seeded.prefix}-%`, retentionReference, 48]
        ),
      ])
      expect(remaining.map((result) => result.rows[0]?.n)).toEqual([0, 0])
      expect(elapsed, `retention pass took ${elapsed}ms`).toBeLessThan(profile.budgets.retentionMs)
    },
    TEST_TIMEOUT
  )

  it(
    'prunes only eligible traffic minutes on both sides of UTC midnight',
    async () => {
      const client = await pool.connect()
      const scenarios: TrafficRetentionProbeScenario[] = ['beforeMidnight', 'afterMidnight']
      const protectedGroups: TrafficRetentionProbeGroup[] = [
        'utcProtected',
        'dirty',
        'missingAggregate',
      ]
      try {
        await client.query('begin')
        for (const scenario of scenarios) {
          // The drain pass deliberately rolls up and prunes some probe rows;
          // rewrite the tiny classified set so each reference-time scenario
          // starts with all four safeguard groups in their seeded state.
          await writeTrafficRetentionProbe(client, seeded.trafficProbe)
          const host = (group: TrafficRetentionProbeGroup) =>
            trafficRetentionProbeHostname(seeded.trafficProbe, scenario, group)
          const hosts = (['eligible', ...protectedGroups] as TrafficRetentionProbeGroup[]).map(host)

          const beforeCounts = await client.query<{ hostname: string; n: number }>(
            `select hostname, count(*)::int as n from plane_traffic_minute
              where hostname = any($1::text[]) group by hostname`,
            [hosts]
          )
          const before = new Map(beforeCounts.rows.map((row) => [row.hostname, row.n]))
          for (const hostname of hosts) {
            expect(before.get(hostname)).toBe(seeded.trafficProbe.rowsPerGroup)
          }
          const aggregateCounts = await client.query<{ hostname: string; n: number }>(
            `select hostname, count(*)::int as n from plane_traffic_day
              where hostname = any($1::text[]) group by hostname`,
            [hosts]
          )
          const aggregates = new Map(aggregateCounts.rows.map((row) => [row.hostname, row.n]))
          expect(aggregates.get(host('eligible'))).toBe(1)
          expect(aggregates.get(host('utcProtected'))).toBe(1)
          expect(aggregates.get(host('dirty'))).toBe(1)
          expect(aggregates.get(host('missingAggregate')) ?? 0).toBe(0)
          const dirtyCounts = await client.query<{ hostname: string; n: number }>(
            `select hostname, count(*)::int as n from plane_traffic_rollup_dirty
              where hostname = any($1::text[]) group by hostname`,
            [hosts]
          )
          const dirty = new Map(dirtyCounts.rows.map((row) => [row.hostname, row.n]))
          expect(dirty.get(host('dirty'))).toBe(1)
          expect(dirty.get(host('eligible')) ?? 0).toBe(0)
          expect(dirty.get(host('utcProtected')) ?? 0).toBe(0)
          expect(dirty.get(host('missingAggregate')) ?? 0).toBe(0)

          const result = await pruneTraffic(client, 48, 400, {
            budgetMs: 0,
            referenceTime: seeded.trafficProbe.references[scenario],
          })
          expect(result.truncated).toBe(false)
          expect(result.minuteDeleted).toBeGreaterThanOrEqual(seeded.trafficProbe.rowsPerGroup)

          const afterCounts = await client.query<{ hostname: string; n: number }>(
            `select hostname, count(*)::int as n from plane_traffic_minute
              where hostname = any($1::text[]) group by hostname`,
            [hosts]
          )
          const after = new Map(afterCounts.rows.map((row) => [row.hostname, row.n]))
          expect(after.get(host('eligible')) ?? 0).toBe(0)
          for (const group of protectedGroups) {
            expect(after.get(host(group)), `${scenario}/${group} must be preserved`).toBe(
              seeded.trafficProbe.rowsPerGroup
            )
          }
        }
        await client.query('rollback')
      } catch (error) {
        await client.query('rollback').catch(() => {})
        throw error
      } finally {
        client.release()
      }
    },
    TEST_TIMEOUT
  )

  it(
    'runs the publication expiry sweep inside its endpoint budget',
    async () => {
      const started = Date.now()
      await pool.query(PUBLICATION_EXPIRY_SQL, ['expired'])
      const elapsed = Date.now() - started
      expect(elapsed, `publication expiry took ${elapsed}ms`).toBeLessThan(profile.budgets.usageMs)
    },
    TEST_TIMEOUT
  )

  it(
    'deletes old traffic minutes through the bucket index',
    async () => {
      const plan = await explainJson(pool, TRAFFIC_RETENTION_SQL, [
        48,
        5_000,
        seeded.trafficProbe.references.beforeMidnight,
      ])
      const scans = seqScans(plan).filter((scan) => scan.relation === 'plane_traffic_minute')
      expect(scans).toEqual([])
    },
    TEST_TIMEOUT
  )
})
