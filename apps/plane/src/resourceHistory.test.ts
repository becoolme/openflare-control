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
import { observations, resourceHistory, storeCellReport } from './resourceHistory.js'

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

const usage = (n: number) => ({
  rowsRead: 10 * n,
  rowsWritten: n,
  kvRowsReadEstimated: 3 * n,
  kvRowsWrittenEstimated: 2 * n,
  deleteAllCalls: n % 2,
  requests: { http: 4 * n, rpc: n, alarm: 1, wsUpgrade: n % 2, wsMessagesIn: 5 * n },
  activeSeconds: n / 4,
  complete: n % 4 !== 0,
})

/** History keys for the DO usage counters, read from one usage block. */
const usageValues = (u: ReturnType<typeof usage>): Record<string, number> => ({
  doRowsRead: u.rowsRead,
  doRowsWritten: u.rowsWritten,
  doKvRowsReadEstimated: u.kvRowsReadEstimated,
  doKvRowsWrittenEstimated: u.kvRowsWrittenEstimated,
  doDeleteAllCalls: u.deleteAllCalls,
  doRequestsHttp: u.requests.http,
  doRequestsRpc: u.requests.rpc,
  doRequestsAlarm: u.requests.alarm,
  doRequestsWsUpgrade: u.requests.wsUpgrade,
  doWsMessagesIn: u.requests.wsMessagesIn,
  doActiveSeconds: u.activeSeconds,
  doUsageIncomplete: u.complete ? 0 : 1,
})
const usageKeys = Object.keys(usageValues(usage(1)))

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
          // Every third sample comes from a host that does not meter usage.
          ...(n % 3 ? { usage: usage(n) } : {}),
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
 * [max(createdAt, since), until]; empty slots carry nulls. DO usage counters
 * are window deltas, so a DO slot carries their sum over the slot instead
 * (null when no observation in it reported usage). */
function expected(list: CellReport[], kind: string, id: string, createdAt: Date, period: Period) {
  const range = periods[period]
  const untilMs = NOW
  const sinceMs = untilMs - range.window
  const lo = Math.max(createdAt.getTime(), sinceMs)
  const latest = new Map<number, ReturnType<typeof observations>[number]>()
  const sums = new Map<number, Record<string, number>>()
  for (const r of list) {
    for (const o of observations(r.resources!)) {
      if (o.kind !== kind || (o.owner ? `${o.owner}/${o.name}` : o.name) !== id) continue
      if (o.ms < lo || o.ms > untilMs) continue
      const slot = Math.floor(o.ms / range.step) * range.step
      if ((latest.get(slot)?.ms ?? -1) < o.ms) latest.set(slot, o)
      const u = kind === 'do' ? r.resources!.durableObjects[o.owner]?.[o.name]?.usage : undefined
      if (!u) continue
      const acc = sums.get(slot) ?? {}
      for (const [key, v] of Object.entries(usageValues(u))) acc[key] = (acc[key] ?? 0) + v
      sums.set(slot, acc)
    }
  }
  const withUsage = (slot: number, o: ReturnType<typeof observations>[number]) =>
    kind === 'do'
      ? {
          ...o.values,
          ...Object.fromEntries(usageKeys.map((k) => [k, sums.get(slot)?.[k] ?? null])),
        }
      : o.values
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
      values: o ? withUsage(startMs, o) : null,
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
        if (kind === 'do') {
          // Both shapes occur: summed usage and a slot with no metered sample.
          expect(want.points.some((p) => p.values?.doRowsRead)).toBe(true)
          expect(want.points.some((p) => p.values && p.values.doRowsRead === null)).toBe(true)
        }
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

describe('storeCellReport ownership scoping', () => {
  it('scopes tenants and containers to the reporting cell before writing any series', async () => {
    // The persistence boundary scopes the report itself: a caller that hands
    // storeCellReport an unscoped report naming a foreign tenant — or its own
    // container relabelled to a foreign team — must not get `tenant_id` /
    // `team_id` series (and so container/tenant alerts) under that team.
    const clientCalls: Array<{ text: string; values: unknown[] }> = []
    const client = {
      query: vi.fn(async (text: string, values: unknown[] = []) => {
        clientCalls.push({ text, values })
        return { rows: [], rowCount: 1 }
      }),
      release: vi.fn(),
    }
    const fakePool = {
      query: vi.fn(async (text: string) => {
        if (text.includes('plane_worker_placements')) {
          return { rows: [{ worker_id: 'team-a:api' }] }
        }
        if (text.includes('plane_containers')) {
          return { rows: [{ container_id: 'ctr-owned', team_id: 'team-a' }] }
        }
        if (text.includes('plane_d1_databases')) return { rows: [] }
        if (text.includes('plane_workers')) return { rows: [{ team_id: 'team-a' }] }
        throw new Error(`unexpected query: ${text}`)
      }),
      connect: vi.fn(async () => client),
    } as unknown as Pool

    const emptyHistogram = { count: 0, sumSeconds: 0, buckets: [] }
    const unscoped: CellReport = {
      schemaVersion: 1,
      cellId: CELL,
      sampledAtMs: NOW,
      windowMs: 30_000,
      pods: [
        {
          podId: 'pod-a',
          bootId: 'boot-a',
          windowMs: 30_000,
          firstSample: false,
          reset: false,
          workers: [
            {
              workerId: 'team-a:api',
              requests: 1,
              errorRequests: 0,
              serverErrors: 0,
              exceptions: 0,
              requestBytes: 0,
              responseBytes: 0,
              inflight: 0,
              requestDuration: emptyHistogram,
            },
          ],
          tenants: [
            { tenantId: 'team-a', cpuSeconds: 0.25, memoryRssBytes: 1024, doStorage: [] },
            { tenantId: 'team-victim', cpuSeconds: 9, memoryRssBytes: 1024, doStorage: [] },
          ],
          launches: { ready: 0, failed: 0 },
          wakes: { ok: 0, failed: 0 },
          wakeSeconds: emptyHistogram,
        },
      ],
      containers: [
        {
          containerId: 'ctr-owned',
          teamId: 'team-victim',
          instance: 'i-0',
          sampledAtMs: NOW,
          cpuSeconds: 1,
          memoryBytes: 512,
          memoryMaxBytes: 1024,
        },
        {
          containerId: 'ctr-owned',
          teamId: 'team-a',
          instance: 'i-0',
          sampledAtMs: NOW,
          cpuSeconds: 1,
          memoryBytes: 512,
          memoryMaxBytes: 1024,
        },
      ],
    }

    const result = await storeCellReport(fakePool, metrics, unscoped, new Date(NOW))
    expect(result).toMatchObject({
      stored: true,
      dropped: { workers: 0, tenants: 1, containers: 1 },
    })
    expect(metrics.latestTs('container', { cell: CELL, team_id: 'team-victim' })).toBeNull()
    expect(metrics.latestTs('tenant', { cell: CELL, tenant_id: 'team-victim' })).toBeNull()
    expect(
      metrics.latestTs('container', { cell: CELL, container_id: 'ctr-owned', team_id: 'team-a' })
    ).toBe(NOW)
    expect(metrics.latestTs('tenant', { cell: CELL, tenant_id: 'team-a' })).toBe(NOW)
    const cpu = clientCalls.find((call) => call.text.includes('plane_team_cpu_usage'))
    expect(cpu?.values[0]).toMatchObject({ pods: [{ tenants: [{ tenantId: 'team-a' }] }] })
  })
})
