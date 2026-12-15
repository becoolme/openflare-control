import { describe, expect, it, vi } from 'vitest'
import type { Point } from './types.js'
import {
  boundedJobName,
  type GrowthQueryable,
  type GrowthSink,
  JOB_DURATION_BUCKETS_SECONDS,
  jobRunPoints,
  MIN_TABLE_GROWTH_INTERVAL_MS,
  readTableSizes,
  startTableGrowthSampler,
  TABLE_GROWTH_TABLES,
  tableGrowthPoints,
  writeTableGrowth,
} from './growth.js'

function fakeDb(rows: Array<Record<string, unknown>>): GrowthQueryable {
  return {
    async query<T extends Record<string, unknown>>() {
      return { rows: rows as unknown as T[] }
    },
  }
}

describe('table growth metrics', () => {
  it('emits row and byte gauges for table sizes', () => {
    const points = tableGrowthPoints(
      [
        { table: 'plane_logs', rows: 1_500_000, bytes: 900_000_000 },
        { table: 'plane_hostnames', rows: 50_000, bytes: 12_000_000 },
      ],
      1_700_000_000_000
    )
    expect(points).toEqual([
      {
        metric: 'plane_table_rows',
        kind: 'gauge',
        labels: { cell: 'plane', node: 'plane', table: 'plane_logs' },
        ts: 1_700_000_000_000,
        value: 1_500_000,
      },
      {
        metric: 'plane_table_bytes',
        kind: 'gauge',
        labels: { cell: 'plane', node: 'plane', table: 'plane_logs' },
        ts: 1_700_000_000_000,
        value: 900_000_000,
      },
      {
        metric: 'plane_table_rows',
        kind: 'gauge',
        labels: { cell: 'plane', node: 'plane', table: 'plane_hostnames' },
        ts: 1_700_000_000_000,
        value: 50_000,
      },
      {
        metric: 'plane_table_bytes',
        kind: 'gauge',
        labels: { cell: 'plane', node: 'plane', table: 'plane_hostnames' },
        ts: 1_700_000_000_000,
        value: 12_000_000,
      },
    ])
  })

  it('keeps labels bounded to the allowlist and skips invalid samples', () => {
    const points = tableGrowthPoints(
      [
        { table: 'plane_logs', rows: Number.NaN, bytes: -1 },
        { table: 'not_a_plane_table', rows: 1, bytes: 1 },
      ],
      1
    )
    expect(points).toEqual([])
  })

  it('reads only the allowlisted tables from pg_stat_user_tables', async () => {
    const rows = await readTableSizes(
      fakeDb([
        { relname: 'plane_logs', rows: '42', bytes: '4096' },
        { relname: 'unexpected', rows: '1', bytes: '1' },
      ]),
      ['plane_logs']
    )
    expect(rows).toEqual([{ table: 'plane_logs', rows: 42, bytes: 4096 }])
  })

  it('writes one host sample for all size gauges', async () => {
    const written: Array<{ bucket: string; points: Point[] }> = []
    const sink: GrowthSink = {
      write(bucket, points) {
        written.push({ bucket, points })
        return points.length
      },
    }
    const count = await writeTableGrowth(
      fakeDb([
        { relname: 'plane_logs', rows: '42', bytes: '4096' },
        { relname: 'plane_workers', rows: '7', bytes: '1024' },
      ]),
      sink,
      { now: 10 }
    )
    expect(count).toBe(2)
    expect(written).toHaveLength(1)
    expect(written[0]?.bucket).toBe('host')
    expect(written[0]?.points).toHaveLength(4)
  })

  it('samples on its interval and stops on request', async () => {
    vi.useFakeTimers()
    try {
      const written: Point[][] = []
      const sink: GrowthSink = {
        write(_bucket, points) {
          written.push(points)
          return points.length
        },
      }
      const sampler = startTableGrowthSampler(
        fakeDb([{ relname: 'plane_logs', rows: '42', bytes: '4096' }]),
        sink,
        { intervalMs: MIN_TABLE_GROWTH_INTERVAL_MS }
      )
      await vi.advanceTimersByTimeAsync(MIN_TABLE_GROWTH_INTERVAL_MS)
      expect(written).toHaveLength(1)
      sampler.stop()
      await vi.advanceTimersByTimeAsync(MIN_TABLE_GROWTH_INTERVAL_MS)
      expect(written).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports a failed sample instead of throwing from the timer', async () => {
    vi.useFakeTimers()
    try {
      const errors: unknown[] = []
      const db: GrowthQueryable = {
        async query<T extends Record<string, unknown>>(): Promise<{ rows: T[] }> {
          throw new Error('database unavailable')
        },
      }
      const sampler = startTableGrowthSampler(
        db,
        { write: () => 0 },
        {
          intervalMs: MIN_TABLE_GROWTH_INTERVAL_MS,
          reportError: (error) => errors.push(error),
        }
      )
      await vi.advanceTimersByTimeAsync(MIN_TABLE_GROWTH_INTERVAL_MS)
      expect(errors).toHaveLength(1)
      sampler.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects intervals below the sane minimum', () => {
    expect(() =>
      startTableGrowthSampler(fakeDb([]), { write: () => 0 }, { intervalMs: 1 })
    ).toThrow(/at least 60000/)
    expect(() =>
      startTableGrowthSampler(fakeDb([]), { write: () => 0 }, { intervalMs: 0 })
    ).toThrow(/at least 60000/)
  })

  it('skips ticks while a sample is still in flight', async () => {
    vi.useFakeTimers()
    try {
      let queries = 0
      let releaseQuery: (() => void) | undefined
      const db: GrowthQueryable = {
        async query<T extends Record<string, unknown>>(): Promise<{ rows: T[] }> {
          queries += 1
          await new Promise<void>((resolve) => {
            releaseQuery = resolve
          })
          return { rows: [{ relname: 'plane_logs', rows: '1', bytes: '1' }] as unknown as T[] }
        },
      }
      const sampler = startTableGrowthSampler(db, { write: () => 0 }, {})
      const first = sampler.runOnce()
      // Overlapping runOnce calls share the in-flight sample.
      expect(sampler.runOnce()).toBe(first)
      await vi.advanceTimersByTimeAsync(MIN_TABLE_GROWTH_INTERVAL_MS)
      await vi.advanceTimersByTimeAsync(MIN_TABLE_GROWTH_INTERVAL_MS)
      expect(queries).toBe(1)
      releaseQuery?.()
      await first
      // The slot frees after completion, so the next tick samples again.
      const second = sampler.runOnce()
      expect(second).not.toBe(first)
      releaseQuery?.()
      await second
      expect(queries).toBe(2)
      sampler.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps sampling after the error reporter throws, and stop() ends manual runs too', async () => {
    let queries = 0
    const db: GrowthQueryable = {
      async query<T extends Record<string, unknown>>(): Promise<{ rows: T[] }> {
        queries += 1
        throw new Error('database unavailable')
      },
    }
    const sampler = startTableGrowthSampler(
      db,
      { write: () => 0 },
      {
        reportError: () => {
          throw new Error('reporter broken')
        },
      }
    )
    await expect(sampler.runOnce()).resolves.toBeUndefined()
    await expect(sampler.runOnce()).resolves.toBeUndefined()
    expect(queries).toBe(2)
    sampler.stop()
    await expect(sampler.runOnce()).resolves.toBeUndefined()
    expect(queries).toBe(2)
  })

  it('covers the append-only tables that drive the scale suite', () => {
    for (const table of [
      'plane_logs',
      'plane_d1_ops',
      'plane_meter_batches',
      'plane_publications',
      'plane_traffic_minute',
      'plane_workers',
    ]) {
      expect(TABLE_GROWTH_TABLES).toContain(table)
    }
  })
})

describe('background job metrics', () => {
  it('emits duration sum, count and cumulative buckets for one run', () => {
    const points = jobRunPoints({ job: 'retention', durationMs: 5_000, overlapped: false }, 1000)
    const byMetric = new Map(points.map((point) => [point.metric, point.value]))
    expect(byMetric.get('plane_job_duration_seconds_sum')).toBe(5)
    expect(byMetric.get('plane_job_duration_seconds_count')).toBe(1)
    const buckets = points.filter((point) => point.metric === 'plane_job_duration_seconds_bucket')
    expect(buckets.map((point) => point.labels.le)).toEqual(
      JOB_DURATION_BUCKETS_SECONDS.filter((le) => le >= 5).map((le) => String(le))
    )
    expect(points.every((point) => point.labels.job === 'retention')).toBe(true)
    expect(points.every((point) => point.ts === 1000)).toBe(true)
  })

  it('counts an overlapping tick separately', () => {
    const points = jobRunPoints({ job: 'preview-sweep', durationMs: 10, overlapped: true }, 1)
    expect(points.find((point) => point.metric === 'plane_job_overlap_total')?.value).toBe(1)
  })

  it('bounds job label cardinality', () => {
    expect(boundedJobName('TLS Verification Sweep!')).toBe('tls-verification-sweep')
    expect(boundedJobName('   ')).toBe('other')
  })
})
