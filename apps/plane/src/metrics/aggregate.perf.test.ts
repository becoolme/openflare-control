import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CellReport } from '../cellReport.js'
import { latestReportTs, metricsAggregateFromStore } from './aggregate.js'
import { bucketDefaults } from './config.js'
import { ingestCellReport } from './ingest.js'
import { maintainStore } from './maintain.js'
import { MetricsStore } from './store.js'
import type { BucketName } from './types.js'

const MIN = 60_000
const H = 60 * MIN
const D = 24 * H
const NOW = 400 * D + 2 * MIN + 17_000 // mid-window, like a live plane
const CELL = 'perf'
const WORKERS = 100

/** Budget for the default 24h stats read (`/stats` of a cell). Measured on an
 * M-series laptop: ~2.6 s when every raw row was read and materialised, ~60 ms
 * reading rolled tiers by step; generous for CI. */
const BUDGET_MS = 500

function report(sampledAtMs: number, i: number): CellReport {
  const workers = Array.from({ length: WORKERS }, (_, w) => {
    const n = (i + w) % 17
    return {
      workerId: `team:w${w}`,
      requests: n,
      errorRequests: n % 3,
      serverErrors: n % 2,
      exceptions: 0,
      requestBytes: 10 * n,
      responseBytes: 100 * n,
      inflight: n % 4,
      requestDuration: {
        count: n,
        sumSeconds: n * 0.05,
        buckets: [
          { le: 0.01, count: Math.floor(n / 4) },
          { le: 0.1, count: Math.floor(n / 2) },
          { le: 1, count: n },
        ],
      },
    }
  })
  return {
    schemaVersion: 1,
    cellId: CELL,
    sampledAtMs,
    windowMs: MIN,
    pods: [
      {
        podId: 'p1',
        bootId: 'b1',
        windowMs: MIN,
        firstSample: false,
        reset: false,
        workers,
        tenants: [{ tenantId: 'team', cpuSeconds: 0.5, memoryRssBytes: 1000, doStorage: [] }],
        launches: { ready: 0, failed: 0 },
        wakes: { ok: 1, failed: 0 },
        wakeSeconds: { count: 1, sumSeconds: 0.2, buckets: [{ le: 1, count: 1 }] },
      },
    ],
  }
}

let dir: string
let store: MetricsStore
let now = NOW - D

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'metrics-perf-'))
  store = new MetricsStore(dir, { now: () => now, log: () => {} })
  for (const [name, opts] of Object.entries(bucketDefaults({}))) {
    store.registerBucket(name as BucketName, opts)
  }
  // One report a minute for 24h. Ingesting all of them takes ~30 s, so the
  // first hour and the last 10 minutes are ingested and hours 1..23 copy the
  // first hour's raw rows; maintenance then rolls the day as the runner would.
  const start = NOW - D
  const ingest = (i: number) => {
    now = start + i * MIN
    ingestCellReport(store, report(now, i))
  }
  for (let i = 0; i < 60; i++) ingest(i)
  for (const name of store.bucketNames()) {
    const copy = store.bucketHandle(name).db.prepare(
      `insert or ignore into samples_raw (series_id, ts, value)
         select series_id, ts + ?, value from samples_raw where ts >= ? and ts < ?`
    )
    for (let h = 1; h < 24; h++) copy.run(h * H, start, start + Math.min(H, D - 10 * MIN - h * H))
  }
  for (let i = 24 * 60 - 10; i < 24 * 60; i++) ingest(i)
  now = NOW
  await maintainStore(store)
}, 120_000)

afterAll(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('24h stats read', () => {
  it(`aggregates ${WORKERS} workers x 24h within ${BUDGET_MS} ms`, () => {
    const from = NOW - D
    const to = NOW + 1
    const timings: number[] = []
    let result: ReturnType<typeof metricsAggregateFromStore> | undefined
    for (let run = 0; run < 3; run++) {
      const started = performance.now()
      expect(latestReportTs(store, CELL, from, to)).not.toBeNull()
      result = metricsAggregateFromStore(store, { cell: CELL, from, to })
      timings.push(performance.now() - started)
    }
    const best = Math.min(...timings)
    console.info(`24h stats read: ${timings.map((t) => t.toFixed(0)).join(' / ')} ms`)
    expect(result?.workers).toHaveLength(WORKERS)
    expect(best).toBeLessThan(BUDGET_MS)
  })
})
