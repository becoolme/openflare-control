import { describe, expect, it, vi } from 'vitest'
import type { Pool, PoolClient } from 'pg'
import { ingestTraffic, pruneTraffic, queryTraffic, rollupTrafficDay } from './store.js'

const NOW = new Date(Date.UTC(2026, 3, 13, 6, 0, 0))

interface FakeRollupClient {
  query: ReturnType<typeof vi.fn>
  release: ReturnType<typeof vi.fn>
  queries: string[]
}

function rollupPool(opts: {
  hosts: Array<{ cell_id: string; hostname: string; claim_id?: string; day?: string }>
  locked?: boolean
  /** Throw on the Nth path-day insert (1-based across the whole rollup). */
  failOnPathInsert?: number
}) {
  const queries: string[] = []
  let pathInserts = 0
  const client: FakeRollupClient = {
    queries,
    release: vi.fn(),
    query: vi.fn(async (text: string) => {
      queries.push(text)
      if (text.includes('pg_try_advisory_lock')) return { rows: [{ locked: opts.locked ?? true }] }
      if (text.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }] }
      if (text.includes('select distinct cell_id')) return { rows: opts.hosts }
      if (text.includes('insert into plane_traffic_path_day')) {
        pathInserts += 1
        if (pathInserts === opts.failOnPathInsert) throw new Error('insert failed')
        return { rowCount: 2 }
      }
      if (text.includes('insert into plane_traffic_country_day')) return { rowCount: 1 }
      return { rowCount: 0 }
    }),
  }
  const connect = vi.fn(async () => client as unknown as PoolClient)
  return { pool: { connect } as unknown as Pool, client, queries }
}

const hosts = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    cell_id: 'cell-1',
    hostname: `h${i}.example.com`,
    claim_id: `claim-${i}`,
    day: '2026-04-12',
  }))

const emptyStatus = () => ({ '1xx': 0, '2xx': 1, '3xx': 0, '4xx': 0, '5xx': 0 })
const emptyMethods = () => ({
  GET: 1,
  HEAD: 0,
  POST: 0,
  PUT: 0,
  PATCH: 0,
  DELETE: 0,
  OPTIONS: 0,
  OTHER: 0,
})
const trafficWindow = (bucketStartMs: number, hostname = 'app.example.com') => ({
  hostname,
  bucketStartMs,
  requests: 1,
  bytesIn: 10,
  bytesOut: 20,
  status: emptyStatus(),
  methods: emptyMethods(),
  visitors: ['abc123'],
  approximate: false,
  paths: [],
  countries: [],
})

function ingestPool(opts: { host?: string; failOnMinuteInsert?: number } = {}) {
  const host = opts.host ?? 'app.example.com'
  const queries: Array<{ text: string; values?: unknown[] }> = []
  let minuteInserts = 0
  const client = {
    release: vi.fn(),
    query: vi.fn(async (text: string, values?: unknown[]) => {
      queries.push({ text, values })
      if (text.includes('greatest(h.claimed_at')) {
        return {
          rows: [
            {
              hostname: host,
              project_id: 'project-1',
              top_paths_enabled: false,
              status: 'VERIFIED',
              claim_id: 'claim-1',
              traffic_start: new Date(0),
            },
          ],
        }
      }
      if (text.includes('as cluster_id'))
        return { rows: [{ hostname: host, cluster_id: 'cell-1' }] }
      if (text.includes('insert into plane_traffic_minute')) {
        minuteInserts += 1
        if (minuteInserts === opts.failOnMinuteInsert) throw new Error('minute insert failed')
      }
      return { rows: [], rowCount: 0 }
    }),
  }
  const connect = vi.fn(async () => client as unknown as PoolClient)
  return { pool: { connect } as unknown as Pool, client, queries }
}

describe('ingestTraffic', () => {
  it('commits bounded batches and marks every accepted host-day dirty', async () => {
    const { pool, queries } = ingestPool()
    const report = {
      schemaVersion: 1 as const,
      cellId: 'cell-1',
      generatedAtMs: NOW.getTime(),
      windows: Array.from({ length: 5 }, (_, i) =>
        trafficWindow(Date.UTC(2026, 3, 11, 23, 59) + i * 60_000)
      ),
    }
    const result = await ingestTraffic(pool, 'cell-1', report, {
      batchSize: 2,
      now: () => Date.UTC(2026, 3, 12, 6),
    })
    expect(result.windows).toBe(5)
    expect(queries.filter(({ text }) => text === 'begin')).toHaveLength(3)
    expect(queries.filter(({ text }) => text === 'begin read only')).toHaveLength(1)
    expect(queries.filter(({ text }) => text === 'commit')).toHaveLength(4)
    expect(queries.filter(({ text }) => text === 'rollback')).toHaveLength(0)
    expect(
      queries.filter(({ text }) => text.includes('insert into plane_traffic_minute'))
    ).toHaveLength(5)
    expect(
      queries.filter(({ text }) => text.includes('insert into plane_traffic_rollup_dirty'))
    ).toHaveLength(3)
    const markerInsert = queries.find(({ text }) =>
      text.includes('insert into plane_traffic_rollup_dirty')
    )
    expect(markerInsert?.text).toContain('unnest')
    expect(markerInsert?.values?.[1]).toEqual(['app.example.com', 'app.example.com'])
    expect(markerInsert?.values?.[2]).toEqual(['2026-04-11', '2026-04-12'])
    expect(
      queries.filter(({ text }) => text.includes("set_config('statement_timeout'"))
    ).toHaveLength(4)
    expect(queries.filter(({ text }) => text.includes("set_config('lock_timeout'"))).toHaveLength(4)
  })

  it('keeps earlier batches committed when a later batch fails', async () => {
    const { pool, queries } = ingestPool({ failOnMinuteInsert: 3 })
    const report = {
      schemaVersion: 1 as const,
      cellId: 'cell-1',
      generatedAtMs: NOW.getTime(),
      windows: Array.from({ length: 5 }, (_, i) => trafficWindow(Date.UTC(2026, 3, 12, 0, i))),
    }
    await expect(
      ingestTraffic(pool, 'cell-1', report, {
        batchSize: 2,
        now: () => Date.UTC(2026, 3, 12, 6),
      })
    ).rejects.toThrow('minute insert failed')
    expect(queries.filter(({ text }) => text === 'commit')).toHaveLength(2)
    expect(queries.filter(({ text }) => text === 'rollback')).toHaveLength(1)
  })
})

function analyticsPool(hostnames: string[]) {
  const queries: Array<{ text: string; values?: unknown[] }> = []
  const client = {
    release: vi.fn(),
    query: vi.fn(async (text: string, values?: unknown[]) => {
      queries.push({ text, values })
      if (text.includes('select distinct h.hostname as hostname')) {
        return { rows: hostnames.map((hostname) => ({ hostname })) }
      }
      return { rows: [], rowCount: 0 }
    }),
  }
  const connect = vi.fn(async () => client as unknown as PoolClient)
  return { pool: { connect } as unknown as Pool, client, queries }
}

describe('queryTraffic', () => {
  it('bounds hostname-less fan-out inside a read-only transaction with a local timeout', async () => {
    const { pool, client, queries } = analyticsPool([
      'a.example.com',
      'b.example.com',
      'c.example.com',
    ])
    await expect(
      queryTraffic(
        pool,
        {
          teamId: 'team-1',
          from: Date.UTC(2026, 3, 12),
          to: Date.UTC(2026, 3, 13),
          granularity: 'day',
          top: 10,
        },
        { maxHosts: 2 }
      )
    ).rejects.toMatchObject({
      status: 400,
      errorCode: 'OF_TRAFFIC_TOO_MANY_HOSTS',
    })
    expect(queries[0]?.text).toBe('begin read only')
    expect(queries.some(({ text }) => text.includes("set_config('statement_timeout'"))).toBe(true)
    expect(queries.some(({ text }) => text.includes('from plane_traffic_minute'))).toBe(false)
    expect(queries.at(-1)?.text).toBe('rollback')
    expect(client.release).toHaveBeenCalledTimes(1)
  })
})

describe('rollupTrafficDay', () => {
  it('commits per batch instead of one transaction for the whole day', async () => {
    const { pool, client, queries } = rollupPool({ hosts: hosts(5) })
    const result = await rollupTrafficDay(pool, NOW, { batchSize: 2 })
    expect(result).toEqual({ hosts: 5, paths: 10, countries: 5 })
    expect(queries.filter((q) => q === 'begin')).toHaveLength(3)
    expect(queries.filter((q) => q === 'commit')).toHaveLength(3)
    expect(queries.filter((q) => q === 'rollback')).toHaveLength(0)
    expect(queries.some((q) => q.includes('pg_try_advisory_lock'))).toBe(true)
    expect(queries.some((q) => q.includes('pg_advisory_unlock'))).toBe(true)
    expect(client.release).toHaveBeenCalledWith(undefined)
  })

  it('skips without touching rows when another process holds the rollup lock', async () => {
    const { pool, client, queries } = rollupPool({ hosts: hosts(3), locked: false })
    const result = await rollupTrafficDay(pool, NOW, { batchSize: 2 })
    expect(result).toEqual({ hosts: 0, paths: 0, countries: 0, skipped: true })
    expect(queries.filter((q) => q === 'begin')).toHaveLength(0)
    expect(client.release).toHaveBeenCalledTimes(1)
  })

  it('keeps earlier batches committed when a later batch fails', async () => {
    // Batch 1 covers hosts 0-1 (path inserts 1-2); host 2 is batch 2 and fails.
    const { pool, queries } = rollupPool({ hosts: hosts(3), failOnPathInsert: 3 })
    await expect(rollupTrafficDay(pool, NOW, { batchSize: 2 })).rejects.toThrow('insert failed')
    expect(queries.filter((q) => q === 'commit')).toHaveLength(1)
    expect(queries.filter((q) => q === 'rollback')).toHaveLength(1)
    expect(queries.some((q) => q.includes('pg_advisory_unlock'))).toBe(true)
  })

  it('rejects a non-positive batch size', async () => {
    const { pool } = rollupPool({ hosts: [] })
    await expect(rollupTrafficDay(pool, NOW, { batchSize: 0 })).rejects.toThrow('batchSize')
  })
})

describe('pruneTraffic', () => {
  it('deletes in bounded batches with a limit per table', async () => {
    const counts = [5, 2, 5, 1, 0, 4]
    const queries: Array<{ text: string; values: unknown[] }> = []
    const pool = {
      query: vi.fn(async (text: string, values: unknown[]) => {
        queries.push({ text, values })
        return { rowCount: counts.shift() ?? 0 }
      }),
    } as unknown as Pool
    const referenceTime = new Date('2026-01-06T00:30:00.000Z')
    const result = await pruneTraffic(pool, 48, 400, {
      batchSize: 5,
      budgetMs: 30_000,
      now: () => 0,
      referenceTime,
    })
    expect(result).toEqual({
      minuteDeleted: 7,
      dayDeleted: 10,
      truncated: false,
      truncatedTables: [],
    })
    expect(queries).toHaveLength(6)
    for (const q of queries) expect(q.text).toContain('limit $2')
    expect(queries[0]?.text).toContain('(cell_id, hostname, bucket) in')
    expect(queries[0]?.text).toContain("::date < (($3::timestamptz at time zone 'UTC')::date - 2")
    expect(queries[0]?.text).toContain('plane_traffic_day d')
    expect(queries[0]?.text).toContain('plane_traffic_rollup_dirty dirty')
    expect(queries[0]?.values).toEqual([48, 5, referenceTime])
    expect(queries[2]?.text).toContain('delete from plane_traffic_day where')
    expect(queries[2]?.values).toEqual([400, 5, referenceTime])
    // The day table needed two batches, so path/country start at index 4.
    expect(queries[3]?.text).toContain('delete from plane_traffic_day where')
    expect(queries[4]?.text).toContain('plane_traffic_path_day')
    expect(queries[5]?.text).toContain('plane_traffic_country_day')
  })

  it('reports truncated tables when the per-table budget expires', async () => {
    let t = 0
    const pool = {
      query: vi.fn(async () => {
        t += 10_000
        return { rowCount: 5 }
      }),
    } as unknown as Pool
    const result = await pruneTraffic(pool, 48, 400, {
      batchSize: 5,
      budgetMs: 25_000,
      now: () => t,
      referenceTime: new Date('2026-01-06T00:30:00.000Z'),
    })
    expect(result.truncated).toBe(true)
    expect(result.truncatedTables).toContain('plane_traffic_minute')
    expect(result.minuteDeleted).toBe(15)
    expect(result.dayDeleted).toBe(45)
  })

  it('reads the database clock once when no reference time is injected', async () => {
    const referenceTime = new Date('2026-01-06T00:30:00.000Z')
    const queries: Array<{ text: string; values?: unknown[] }> = []
    const rowCounts = [0, 0, 0, 0]
    const pool = {
      query: vi.fn(async (text: string, values?: unknown[]) => {
        queries.push({ text, values })
        if (queries.length === 1) return { rows: [{ reference_time: referenceTime }], rowCount: 0 }
        return { rows: [], rowCount: rowCounts.shift() ?? 0 }
      }),
    } as unknown as Pool

    await pruneTraffic(pool, 48, 400, { batchSize: 5, budgetMs: 0 })

    expect(queries[0]?.text).toBe('select now() as reference_time')
    expect(queries).toHaveLength(5)
    expect(queries[1]?.values).toEqual([48, 5, referenceTime])
    expect(queries[2]?.values).toEqual([400, 5, referenceTime])
    expect(queries[3]?.values).toEqual([400, 5, referenceTime])
    expect(queries[4]?.values).toEqual([400, 5, referenceTime])
  })

  it('rejects an invalid injected reference time', async () => {
    const query = vi.fn(async () => ({ rowCount: 0 }))
    const pool = { query } as unknown as Pool
    await expect(
      pruneTraffic(pool, 48, 400, { referenceTime: new Date(Number.NaN) })
    ).rejects.toThrow('referenceTime')
    expect(query).not.toHaveBeenCalled()
  })

  it('runs no statements when both windows keep rows forever', async () => {
    const query = vi.fn(async () => ({ rowCount: 9 }))
    const pool = { query } as unknown as Pool
    await expect(pruneTraffic(pool, 0, 0)).resolves.toEqual({
      minuteDeleted: 0,
      dayDeleted: 0,
      truncated: false,
      truncatedTables: [],
    })
    expect(query).not.toHaveBeenCalled()
  })
})
