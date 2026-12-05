import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import type { CellReport, CellReportResources } from './cellReport.js'
import { bucketDefaults } from './metrics/config.js'
import { ingestCellReport } from './metrics/ingest.js'
import { MetricsStore } from './metrics/store.js'
import type { BucketName } from './metrics/types.js'
import { observations, resourceHistory } from './resourceHistory.js'

const MIN = 60_000
const H = 60 * MIN
const D = 24 * H
const NOW = 400 * D + 7 * MIN + 1234 // unaligned
const CELL = 'c1'
const DB = '01jqqm3b4y6zq8f0v2w5x7k9ae'
const QUEUE = '01jqqm3b4y6zq8f0v2w5x7k9af'
const periods = {
  '1h': { window: H, step: 5 * MIN },
  '24h': { window: D, step: H },
  '7d': { window: 7 * D, step: 6 * H },
}
type Period = keyof typeof periods

function resources(ms: number, n: number): CellReportResources {
  return {
    sampledAtMs: ms,
    d1: {
      [DB]: {
        sizeBytes: 4096 * n,
        pageCount: n,
        pageSize: 4096,
        tableCount: 1,
        tables: ['t'],
        indexCount: n % 3,
        userVersion: 0,
      },
    },
    queues: {
      [QUEUE]: {
        backlog: n,
        backlogBytes: n % 2 ? -1 : 10 * n,
        oldestMessageTimestampMs: n % 3 ? ms - 500 * n : null,
        visible: n,
        inFlight: 0,
        delayed: 1,
        dead: -1,
      },
    },
    workflows: {},
    durableObjects: {
      'team:api': {
        Counter: {
          declared: true,
          instances: [],
          instanceCount: n,
          storageBytes: 100 * n,
          truncated: n % 2 === 1,
          sampledAtMs: ms - 42,
        },
      },
    },
    errors: [],
  }
}

const report = (ms: number, n: number): CellReport => ({
  schemaVersion: 1,
  cellId: CELL,
  sampledAtMs: ms,
  windowMs: 30_000,
  pods: [],
  resources: resources(ms, n),
})

/** The replaced SQL: per slot, the newest observation with sampled_ms in
 * [max(createdAt, since), until]; empty slots carry nulls. */
function expected(list: CellReport[], kind: string, id: string, createdAt: Date, period: Period) {
  const range = periods[period]
  const untilMs = NOW
  const sinceMs = untilMs - range.window
  const lo = Math.max(createdAt.getTime(), sinceMs)
  const latest = new Map<number, ReturnType<typeof observations>[number]>()
  for (const r of list) {
    for (const o of observations(r.resources!)) {
      if (o.kind !== kind || (o.owner ? `${o.owner}/${o.name}` : o.name) !== id) continue
      if (o.ms < lo || o.ms > untilMs) continue
      const slot = Math.floor(o.ms / range.step) * range.step
      if ((latest.get(slot)?.ms ?? -1) < o.ms) latest.set(slot, o)
    }
  }
  const points = []
  for (
    let startMs = Math.floor(sinceMs / range.step) * range.step;
    startMs <= untilMs;
    startMs += range.step
  ) {
    const o = latest.get(startMs)
    points.push({
      startMs,
      sampledAtMs: o ? o.ms : null,
      values: o ? o.values : null,
      partial: o ? o.partial : null,
    })
  }
  return { period, sinceMs, untilMs, intervalMs: range.step, points }
}

let dir: string
let metrics: MetricsStore
const pool = {} as Pool

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  dir = mkdtempSync(join(tmpdir(), 'resource-history-'))
  metrics = new MetricsStore(dir, { now: () => NOW, log: () => {} })
  for (const [name, opts] of Object.entries(bucketDefaults({}))) {
    metrics.registerBucket(name as BucketName, opts)
  }
})

afterEach(() => {
  metrics.close()
  rmSync(dir, { recursive: true, force: true })
  vi.useRealTimers()
})

describe('resourceHistory', () => {
  const offsets = [
    8 * D, // before every window
    6 * D + 5 * H,
    6 * D + 4 * H + 30 * MIN, // same 6h slot as the next, older
    2 * D,
    23 * H + 10 * MIN,
    3 * H,
    2 * H + 59 * MIN,
    50 * MIN,
    41 * MIN,
    40 * MIN, // same 5m slot as the previous one, newer
    12 * MIN,
    0, // the inclusive end
  ]

  const cases: Array<[string, string]> = [
    ['d1', DB],
    ['queue', QUEUE],
    ['do', 'team:api/Counter'],
  ]

  for (const period of Object.keys(periods) as Period[]) {
    it(`returns the newest sample per slot for ${period}`, async () => {
      const list = offsets.map((off, i) => report(NOW - off, i + 1))
      for (const r of list) ingestCellReport(metrics, r)
      const createdAt = new Date(0)
      for (const [kind, id] of cases) {
        const want = expected(list, kind, id, createdAt, period)
        expect(want.points.some((p) => p.values === null)).toBe(true)
        expect(want.points.some((p) => p.values !== null)).toBe(true)
        const actual = await resourceHistory(
          { pool, metrics },
          CELL,
          kind as 'd1',
          id,
          createdAt,
          period
        )
        expect(actual).toEqual(want)
      }
    })
  }

  it('drops samples from before the resource was created', async () => {
    const list = offsets.map((off, i) => report(NOW - off, i + 1))
    for (const r of list) ingestCellReport(metrics, r)
    const createdAt = new Date(NOW - 41 * MIN + 1)
    const actual = await resourceHistory({ pool, metrics }, CELL, 'd1', DB, createdAt, '1h')
    const want = expected(list, 'd1', DB, createdAt, '1h')
    expect(want.points.filter((p) => p.values !== null)).toHaveLength(3)
    expect(actual).toEqual(want)
  })

  it('returns empty slots for an unknown resource', async () => {
    const actual = await resourceHistory(
      { pool, metrics },
      CELL,
      'queue',
      'none',
      new Date(0),
      '1h'
    )
    expect(actual).toEqual(expected([], 'queue', 'none', new Date(0), '1h'))
    expect(actual.points).toHaveLength(13)
    expect(actual.points[0]).toEqual({
      startMs: actual.points[0]!.startMs,
      sampledAtMs: null,
      values: null,
      partial: null,
    })
  })

  it('rejects an unknown period', async () => {
    await expect(
      resourceHistory({ pool, metrics }, CELL, 'd1', DB, new Date(0), '2h')
    ).rejects.toThrow('history must be 1h, 24h or 7d')
  })
})
