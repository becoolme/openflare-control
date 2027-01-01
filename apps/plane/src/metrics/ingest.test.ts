import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cellReportSchema, type CellReport } from '../cellReport.js'
import { bucketDefaults } from './config.js'
import {
  ingestCellReport,
  ingestCellReportAsync,
  reportToPoints,
  type BucketPoints,
} from './ingest.js'
import { MetricsStore } from './store.js'
import type { BucketName, Point } from './types.js'

const TS = 1_760_000_000_000

type Pod = CellReport['pods'][number]
type Worker = Pod['workers'][number]

const hist = (count: number, buckets: Array<[number, number]>, sumSeconds = count * 0.1) => ({
  count,
  sumSeconds,
  buckets: buckets.map(([le, n]) => ({ le, count: n })),
})

function worker(over: Partial<Worker> = {}): Worker {
  return {
    workerId: 'w1',
    requests: 0,
    errorRequests: 0,
    serverErrors: 0,
    exceptions: 0,
    requestBytes: 0,
    responseBytes: 0,
    inflight: 0,
    requestDuration: hist(0, []),
    ...over,
  }
}

function pod(podId: string, over: Partial<Pod> = {}): Pod {
  return {
    podId,
    bootId: `boot-${podId}`,
    windowMs: 30_000,
    firstSample: false,
    reset: false,
    workers: [],
    tenants: [],
    launches: { ready: 0, failed: 0 },
    wakes: { ok: 0, failed: 0 },
    wakeSeconds: hist(0, []),
    ...over,
  }
}

function report(over: Partial<CellReport> = {}): CellReport {
  return { schemaVersion: 1, cellId: 'c1', sampledAtMs: TS, windowMs: 30_000, pods: [], ...over }
}

const host = {
  node: 'node-a',
  sampledAtMs: TS - 500,
  cpuUsageRatio: 0.25,
  memTotalBytes: 8_000,
  memAvailableBytes: 3_000,
  load1: 1.5,
  disks: [{ mount: '/', totalBytes: 100, freeBytes: 40 }],
}

const container = {
  containerId: 'ct1',
  teamId: 't1',
  instance: 'i0',
  sampledAtMs: TS - 200,
  cpuSeconds: 1.5,
  memoryBytes: 512,
  memoryMaxBytes: 1024,
  netRxBytes: 10,
  netTxBytes: 20,
  blkReadBytes: 30,
  blkWriteBytes: 40,
}

function bucket(out: BucketPoints[], name: BucketName): Point[] {
  return out.find((b) => b.bucket === name)?.points ?? []
}

const find = (points: Point[], metric: string, labels: Record<string, string> = {}) =>
  points.filter(
    (p) => p.metric === metric && Object.entries(labels).every(([k, v]) => p.labels[k] === v)
  )

describe('reportToPoints', () => {
  it('sums a worker across pods into one point', () => {
    const out = reportToPoints(
      report({
        pods: [
          pod('a', { workers: [worker({ requests: 3, inflight: 1 })] }),
          pod('b', { workers: [worker({ requests: 4, inflight: 2 })] }),
        ],
      })
    )
    const requests = find(bucket(out, 'worker'), 'requests')
    expect(requests).toEqual([
      {
        metric: 'requests',
        kind: 'counter',
        labels: { cell: 'c1', worker_id: 'w1' },
        ts: TS,
        value: 7,
      },
    ])
    expect(find(bucket(out, 'worker'), 'inflight')).toMatchObject([{ kind: 'gauge', value: 3 }])
  })

  it('keeps only histogram bounds shared by every non-empty histogram', () => {
    const out = reportToPoints(
      report({
        pods: [
          pod('a', {
            workers: [
              worker({
                requests: 4,
                requestDuration: hist(4, [
                  [0.1, 1],
                  [1, 3],
                ]),
              }),
            ],
          }),
          pod('b', {
            workers: [
              worker({
                requests: 6,
                requestDuration: hist(6, [
                  [0.1, 2],
                  [0.5, 4],
                  [1, 5],
                ]),
              }),
            ],
          }),
          // An empty histogram must not erase the shared bounds.
          pod('c', { workers: [worker({ requestDuration: hist(0, [[2, 0]]) })] }),
        ],
      })
    )
    const buckets = find(bucket(out, 'worker'), 'request_duration_bucket')
    expect(Object.fromEntries(buckets.map((p) => [p.labels.le, p.value]))).toEqual({
      '0.1': 3,
      '1': 8,
      '+Inf': 10,
    })
    expect(find(bucket(out, 'worker'), 'request_duration_count')[0]?.value).toBe(10)
  })

  it('writes no bucket points when every histogram is empty', () => {
    const out = reportToPoints(report({ pods: [pod('a', { workers: [worker()] })] }))
    expect(find(bucket(out, 'worker'), 'request_duration_bucket')).toEqual([])
    expect(find(bucket(out, 'cell'), 'wake_seconds_bucket')).toEqual([])
  })

  it('maps tenants and cell counters, writing cell counters even when zero', () => {
    const tenant = (cpuSeconds: number, hibernatedSeconds?: number) => ({
      tenantId: 't1',
      cpuSeconds,
      memoryRssBytes: 100,
      doStorage: [],
      ...(hibernatedSeconds === undefined ? {} : { hibernatedSeconds }),
    })
    const out = reportToPoints(
      report({
        pods: [
          pod('a', { tenants: [tenant(0.25, 10)], launches: { ready: 1, failed: 2 } }),
          pod('b', { tenants: [tenant(0.5, 0)], wakeSeconds: hist(2, [[0.5, 2]]) }),
        ],
      })
    )
    const tenants = bucket(out, 'tenant')
    expect(find(tenants, 'cpu_seconds', { cell: 'c1', tenant_id: 't1' })).toMatchObject([
      { kind: 'counter', value: 0.75 },
    ])
    expect(find(tenants, 'hibernated_seconds')).toMatchObject([{ kind: 'counter', value: 10 }])
    expect(find(tenants, 'memory_rss_bytes')).toMatchObject([{ kind: 'gauge', value: 200 }])

    const cell = bucket(out, 'cell')
    const value = (metric: string) => find(cell, metric, { cell: 'c1' })[0]?.value
    expect(value('launches_ready')).toBe(1)
    expect(value('launches_failed')).toBe(2)
    expect(value('wakes_ok')).toBe(0)
    expect(value('wakes_failed')).toBe(0)
    expect(value('hibernated_tenants')).toBe(1)
    expect(value('wake_seconds_count')).toBe(2)
    expect(find(cell, 'wake_seconds_bucket').map((p) => p.labels.le)).toEqual(['0.5', '+Inf'])
  })

  it('omits hibernated_tenants when no pod reports hibernation', () => {
    const tenant = { tenantId: 't1', cpuSeconds: 0, memoryRssBytes: 0, doStorage: [] }
    const out = reportToPoints(report({ pods: [pod('a', { tenants: [tenant] })] }))
    expect(find(bucket(out, 'cell'), 'hibernated_tenants')).toEqual([])
    expect(find(bucket(out, 'cell'), 'launches_ready')).toHaveLength(1)
    expect(find(bucket(out, 'tenant'), 'hibernated_seconds')).toEqual([])
  })

  it('writes zero cell counters for a report without pods', () => {
    // An idle or scaled-to-zero cell still proves liveness every report.
    const cell = bucket(reportToPoints(report({ pods: [] })), 'cell')
    const zero = (metric: string) => ({
      metric,
      kind: 'counter',
      labels: { cell: 'c1' },
      ts: TS,
      value: 0,
    })
    expect(cell).toEqual(
      expect.arrayContaining([
        zero('launches_ready'),
        zero('launches_failed'),
        zero('wakes_ok'),
        zero('wakes_failed'),
        zero('wake_seconds_count'),
        zero('wake_seconds_sum'),
      ])
    )
    expect(find(cell, 'hibernated_tenants')).toEqual([])
    expect(find(cell, 'wake_seconds_bucket')).toEqual([])
  })

  it('records the report window as the observed cadence gauge, except on a first report', () => {
    const cell = bucket(reportToPoints(report({ windowMs: 45_000, pods: [] })), 'cell')
    expect(find(cell, 'report_window_ms', { cell: 'c1' })).toEqual([
      { metric: 'report_window_ms', kind: 'gauge', labels: { cell: 'c1' }, ts: TS, value: 45_000 },
    ])
    const first = bucket(reportToPoints(report({ windowMs: 0, pods: [] })), 'cell')
    expect(find(first, 'report_window_ms')).toEqual([])
    // The zero-window report still proves liveness via the cell counters.
    expect(find(first, 'wakes_ok')).toHaveLength(1)
  })

  it('maps host and container sections', () => {
    const out = reportToPoints(report({ host, containers: [container] }))
    const hostPoints = bucket(out, 'host')
    expect(find(hostPoints, 'cpu_usage_ratio')).toEqual([
      {
        metric: 'cpu_usage_ratio',
        kind: 'gauge',
        labels: { cell: 'c1', node: 'node-a' },
        ts: host.sampledAtMs,
        value: 0.25,
      },
    ])
    // An older runtime sends no CPU count: no point, never a zero.
    expect(find(hostPoints, 'cpu_count')).toEqual([])
    const counted = reportToPoints(report({ host: { ...host, cpuCount: 4 } }))
    expect(find(bucket(counted, 'host'), 'cpu_count')).toMatchObject([
      { kind: 'gauge', labels: { cell: 'c1', node: 'node-a' }, value: 4 },
    ])
    expect(find(hostPoints, 'mem_total_bytes')[0]?.value).toBe(8_000)
    expect(find(hostPoints, 'mem_available_bytes')[0]?.value).toBe(3_000)
    expect(find(hostPoints, 'load1')[0]?.value).toBe(1.5)
    expect(find(hostPoints, 'disk_total_bytes')).toMatchObject([
      { labels: { cell: 'c1', node: 'node-a', mount: '/' }, value: 100 },
    ])
    expect(find(hostPoints, 'disk_free_bytes')[0]?.value).toBe(40)

    const ct = bucket(out, 'container')
    const labels = { cell: 'c1', container_id: 'ct1', team_id: 't1', instance: 'i0' }
    const expected: Array<[string, string, number]> = [
      ['cpu_seconds', 'counter', 1.5],
      ['net_rx_bytes', 'counter', 10],
      ['net_tx_bytes', 'counter', 20],
      ['blk_read_bytes', 'counter', 30],
      ['blk_write_bytes', 'counter', 40],
      ['memory_bytes', 'gauge', 512],
      ['memory_max_bytes', 'gauge', 1024],
    ]
    expect(ct).toHaveLength(expected.length)
    for (const [metric, kind, value] of expected) {
      expect(find(ct, metric)).toEqual([{ metric, kind, labels, ts: TS, value }])
    }
  })

  it('clamps future host and container timestamps to now plus 5 minutes', () => {
    const now = TS - 60 * 60_000
    const out = reportToPoints(report({ host, containers: [container] }), now)
    const limit = now + 5 * 60_000
    expect(new Set(bucket(out, 'host').map((p) => p.ts))).toEqual(new Set([limit]))
    expect(new Set(bucket(out, 'container').map((p) => p.ts))).toEqual(new Set([limit]))
    // Timestamps inside the skew are kept as reported.
    const inSkew = reportToPoints(report({ host, containers: [container] }), TS)
    expect(new Set(bucket(inSkew, 'host').map((p) => p.ts))).toEqual(new Set([host.sampledAtMs]))
    expect(new Set(bucket(inSkew, 'container').map((p) => p.ts))).toEqual(new Set([TS]))
  })

  it('clamps future report and resource timestamps on every bucket', () => {
    const now = TS
    const future = now + 60 * 60_000
    const limit = now + 5 * 60_000
    const out = reportToPoints(
      report({
        sampledAtMs: future,
        pods: [
          pod('a', {
            workers: [worker({ requests: 1 })],
            tenants: [
              {
                tenantId: 't1',
                cpuSeconds: 1,
                memoryRssBytes: 2,
                doStorage: [],
                hibernatedSeconds: 0,
              },
            ],
          }),
        ],
        resources: {
          sampledAtMs: future,
          d1: {
            '01jqqm3b4y6zq8f0v2w5x7k9ae': {
              sizeBytes: 16384,
              pageCount: 4,
              pageSize: 4096,
              tableCount: 1,
              tables: ['t'],
              indexCount: 0,
              userVersion: 0,
              queries: {
                reads: 1,
                writes: 2,
                rowsRead: 3,
                rowsWritten: 4,
                errors: { constraint: 0, syntax: 0, timeout: 0, busy: 0, other: 0 },
                latency: { count: 1, sumSeconds: 0.1, buckets: [] },
              },
            },
          },
          queues: {},
          workflows: {},
          durableObjects: {
            'team:api': {
              Counter: {
                declared: true,
                instances: [],
                instanceCount: 1,
                storageBytes: 1,
                truncated: false,
                sampledAtMs: future,
                usage: {
                  rowsRead: 1,
                  rowsWritten: 1,
                  kvRowsReadEstimated: 0,
                  kvRowsWrittenEstimated: 0,
                  deleteAllCalls: 0,
                  requests: { http: 1, rpc: 0, alarm: 0, wsUpgrade: 0, wsMessagesIn: 0 },
                  activeSeconds: 1,
                  complete: true,
                },
              },
            },
          },
          errors: [],
        },
      }),
      now
    )
    for (const name of ['worker', 'tenant', 'cell', 'resource'] as const) {
      const pts = bucket(out, name)
      expect(pts.length).toBeGreaterThan(0)
      expect(
        new Set(pts.map((p) => p.ts)),
        `bucket ${name} must clamp every point to the skew ceiling`
      ).toEqual(new Set([limit]))
    }
  })

  it('omits absent optional host and container fields', () => {
    const out = reportToPoints(
      report({
        host: { node: 'n', sampledAtMs: TS, disks: [] },
        containers: [{ containerId: 'ct1', teamId: 't1', instance: 'i0', sampledAtMs: TS }],
      })
    )
    expect(bucket(out, 'host')).toEqual([])
    expect(bucket(out, 'container')).toEqual([])
  })

  it('produces no host or container points without those sections', () => {
    const out = reportToPoints(report({ pods: [pod('a')] }))
    expect(out.map((b) => b.bucket)).not.toContain('host')
    expect(out.map((b) => b.bucket)).not.toContain('container')
  })

  it('writes resource gauges and partial as 0/1', () => {
    const set = (truncated: boolean) => ({
      declared: true,
      instances: [],
      instanceCount: 3,
      storageBytes: 300,
      truncated,
      sampledAtMs: TS,
    })
    const out = reportToPoints(
      report({
        resources: {
          sampledAtMs: TS,
          d1: {
            '01jqqm3b4y6zq8f0v2w5x7k9ae': {
              sizeBytes: 16384,
              pageCount: 4,
              pageSize: 4096,
              tableCount: 1,
              tables: ['t'],
              indexCount: 0,
              userVersion: 0,
            },
          },
          queues: {},
          workflows: {},
          durableObjects: { 'team:api': { Counter: set(true), Other: set(false) } },
          errors: [],
        },
      })
    )
    const res = bucket(out, 'resource')
    const d1 = { cell: 'c1', kind: 'd1', id: '01jqqm3b4y6zq8f0v2w5x7k9ae' }
    expect(find(res, 'sizeBytes', d1)).toMatchObject([{ kind: 'gauge', value: 16384 }])
    expect(find(res, 'partial', d1)[0]?.value).toBe(0)
    expect(find(res, 'partial', { kind: 'do', id: 'team:api/Counter' })[0]?.value).toBe(1)
    expect(find(res, 'partial', { kind: 'do', id: 'team:api/Other' })[0]?.value).toBe(0)
    expect(find(res, 'instances', { kind: 'do', id: 'team:api/Counter' })[0]?.value).toBe(3)
  })

  it('stamps resource gauges with the observation time', () => {
    const out = reportToPoints(
      report({
        resources: {
          sampledAtMs: TS - 5,
          d1: {},
          queues: {},
          workflows: {},
          durableObjects: {
            'team:api': {
              Counter: {
                declared: true,
                instances: [],
                instanceCount: 1,
                storageBytes: 1,
                truncated: false,
                sampledAtMs: TS - 42,
              },
            },
          },
          errors: [],
        },
      })
    )
    const res = bucket(out, 'resource')
    expect(new Set(res.map((p) => p.ts))).toEqual(new Set([TS - 42]))
  })

  it('writes d1 query counters and the latency histogram into the resource bucket', () => {
    const d1stats = {
      sizeBytes: 16384,
      pageCount: 4,
      pageSize: 4096,
      tableCount: 1,
      tables: ['t'],
      indexCount: 0,
      userVersion: 0,
    }
    const out = reportToPoints(
      report({
        resources: {
          sampledAtMs: TS,
          d1: {
            '01jqqm3b4y6zq8f0v2w5x7k9ae': {
              ...d1stats,
              queries: {
                reads: 7,
                writes: 3,
                rowsRead: 20,
                rowsWritten: 4,
                errors: { constraint: 1, syntax: 2, timeout: 0, busy: 0, other: 0 },
                latency: hist(10, [
                  [0.01, 8],
                  [0.05, 10],
                ]),
              },
            },
            // A database the runtime does not count queries for contributes
            // nothing — the series must not even exist.
            '02jqqm3b4y6zq8f0v2w5x7k9ae': d1stats,
          },
          queues: {},
          workflows: {},
          durableObjects: {},
          errors: [],
        },
      })
    )
    const res = bucket(out, 'resource')
    const d1 = { cell: 'c1', kind: 'd1', id: '01jqqm3b4y6zq8f0v2w5x7k9ae' }
    const other = { cell: 'c1', kind: 'd1', id: '02jqqm3b4y6zq8f0v2w5x7k9ae' }
    expect(find(res, 'queryReads', d1)).toMatchObject([{ kind: 'counter', value: 7 }])
    expect(find(res, 'queryWrites', d1)).toMatchObject([{ kind: 'counter', value: 3 }])
    expect(find(res, 'rowsRead', d1)).toMatchObject([{ kind: 'counter', value: 20 }])
    expect(find(res, 'rowsWritten', d1)).toMatchObject([{ kind: 'counter', value: 4 }])
    expect(find(res, 'queryErrors', { ...d1, class: 'constraint' })).toMatchObject([
      { kind: 'counter', value: 1 },
    ])
    expect(find(res, 'queryErrors', { ...d1, class: 'syntax' })).toMatchObject([
      { kind: 'counter', value: 2 },
    ])
    expect(find(res, 'queryLatency_count', d1)).toMatchObject([{ kind: 'counter', value: 10 }])
    expect(find(res, 'queryLatency_bucket', { ...d1, le: '0.01' })).toMatchObject([
      { kind: 'counter', value: 8 },
    ])
    expect(find(res, 'queryLatency_bucket', { ...d1, le: '+Inf' })).toMatchObject([
      { kind: 'counter', value: 10 },
    ])
    // The implicit +Inf is the histogram count, and zero-count error classes
    // still write a point so a class that stops happening reads as zero.
    expect(find(res, 'queryErrors', { ...d1, class: 'busy' })).toMatchObject([
      { kind: 'counter', value: 0 },
    ])
    expect(find(res, 'queryReads', other)).toHaveLength(0)
    expect(find(res, 'queryLatency_count', other)).toHaveLength(0)
    // Same write batch as the resource gauges — one dedupe key per report.
    expect(res.every((p) => p.ts === TS)).toBe(true)
  })
})

describe('DO usage counters', () => {
  const set = (over: object = {}) => ({
    declared: true,
    instances: [{ id: 'b'.repeat(64), bytes: 8192 }],
    instanceCount: 1,
    storageBytes: 8192,
    truncated: false,
    sampledAtMs: TS - 42,
    ...over,
  })
  const usage = {
    rowsRead: 812,
    rowsWritten: 26,
    kvRowsReadEstimated: 120,
    kvRowsWrittenEstimated: 40,
    deleteAllCalls: 1,
    requests: { http: 40, rpc: 12, alarm: 2, wsUpgrade: 1, wsMessagesIn: 3 },
    activeSeconds: 12.5,
    complete: false,
  }
  const out = () =>
    bucket(
      reportToPoints(
        report({
          resources: {
            sampledAtMs: TS,
            d1: {},
            queues: {},
            workflows: {},
            durableObjects: {
              'team:api': { Counter: set({ usage }), Room: set() },
            },
            errors: [],
          },
        })
      ),
      'resource'
    )

  it('writes per worker x class counters into the resource bucket', () => {
    const labels = { cell: 'c1', kind: 'do', id: 'team:api/Counter' }
    const usagePoints = out().filter((p) => p.metric.startsWith('do'))
    expect(
      Object.fromEntries(usagePoints.map((p) => [p.metric, p.value])),
      'one point per metric'
    ).toEqual({
      doRowsRead: 812,
      doRowsWritten: 26,
      doKvRowsReadEstimated: 120,
      doKvRowsWrittenEstimated: 40,
      doDeleteAllCalls: 1,
      doRequestsHttp: 40,
      doRequestsRpc: 12,
      doRequestsAlarm: 2,
      doRequestsWsUpgrade: 1,
      doWsMessagesIn: 3,
      doActiveSeconds: 12.5,
      doUsageIncomplete: 1,
    })
    expect(usagePoints).toHaveLength(12)
    for (const p of usagePoints) {
      // Counters, stamped with the class observation time like its gauges,
      // and keyed by worker x class only: never an instance label.
      expect(p).toMatchObject({ kind: 'counter', ts: TS - 42 })
      expect(p.labels).toEqual(labels)
    }
  })

  it('writes nothing for a class whose usage the runtime did not report', () => {
    const room = out().filter((p) => p.labels.id === 'team:api/Room')
    expect(room.map((p) => p.metric).sort()).toEqual(['instances', 'partial', 'storageBytes'])
  })

  it('writes a complete window as zero incomplete windows', () => {
    const points = bucket(
      reportToPoints(
        report({
          resources: {
            sampledAtMs: TS,
            d1: {},
            queues: {},
            workflows: {},
            durableObjects: {
              'team:api': { Counter: set({ usage: { ...usage, complete: true } }) },
            },
            errors: [],
          },
        })
      ),
      'resource'
    )
    expect(find(points, 'doUsageIncomplete')).toMatchObject([{ kind: 'counter', value: 0 }])
  })
})

describe('cellReportSchema host/containers', () => {
  const base = report({ pods: [] })

  it('accepts reports with and without the new sections', () => {
    expect(cellReportSchema.safeParse(base).success).toBe(true)
    expect(cellReportSchema.safeParse({ ...base, host, containers: [container] }).success).toBe(
      true
    )
  })

  it('accepts an optional positive integer CPU count', () => {
    const ok = (cpuCount: unknown) =>
      cellReportSchema.safeParse({ ...base, host: { ...host, cpuCount } }).success
    expect([ok(1), ok(128)]).toEqual([true, true])
    expect([ok(0), ok(2.5), ok(null)]).toEqual([false, false, false])
  })

  it('rejects unknown fields and out-of-range values', () => {
    expect(cellReportSchema.safeParse({ ...base, host: { ...host, foo: 1 } }).success).toBe(false)
    expect(
      cellReportSchema.safeParse({ ...base, containers: [{ ...container, foo: 1 }] }).success
    ).toBe(false)
    expect(
      cellReportSchema.safeParse({ ...base, host: { ...host, cpuUsageRatio: 1.5 } }).success
    ).toBe(false)
    expect(
      cellReportSchema.safeParse({ ...base, host: { ...host, sampledAtMs: -1 } }).success
    ).toBe(false)
    expect(
      cellReportSchema.safeParse({
        ...base,
        host: { ...host, disks: [{ mount: '/', totalBytes: 1, freeBytes: 1, foo: 1 }] },
      }).success
    ).toBe(false)
  })
})

describe('ingestCellReport', () => {
  let dir: string
  let store: MetricsStore

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'metrics-ingest-'))
    store = new MetricsStore(dir, { now: () => TS })
    for (const [name, opts] of Object.entries(bucketDefaults({})))
      store.registerBucket(name as BucketName, opts)
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('writes every bucket once and dedupes a retried report', () => {
    const r = report({
      pods: [pod('a', { workers: [worker({ requests: 5 })] })],
      host,
      containers: [container],
    })
    expect(ingestCellReport(store, r)).toEqual({ deduped: false })
    expect(ingestCellReport(store, r)).toEqual({ deduped: true })
    const [series] = store.query('worker', {
      metric: 'requests',
      from: TS - 60_000,
      to: TS + 60_000,
      step: 60_000,
      agg: 'sum',
    })
    expect(series?.points.reduce((n, p) => n + (p.v ?? 0), 0)).toBe(5)
    expect(store.latestTs('cell', { cell: 'c1' })).toBe(TS)
    expect(store.latestTs('host', { node: 'node-a' })).toBe(host.sampledAtMs)
  })

  it('async ingest chunks writes, yields between them, and dedupes retries', async () => {
    const containers = Array.from({ length: 30 }, (_, n) => ({
      ...container,
      instance: `i${n}`,
    }))
    const r = report({ pods: [pod('a')], containers })
    let yields = 0
    const opts = {
      chunkSize: 10,
      yieldToEventLoop: async () => {
        yields += 1
      },
    }
    expect(await ingestCellReportAsync(store, r, opts)).toEqual({ deduped: false })
    // 30 containers x 8 fields = 240 container points in chunks of 10, plus
    // at least one yield between buckets: the write was not one sync block.
    expect(yields).toBeGreaterThan(10)
    const cpu = store.query('container', {
      metric: 'cpu_seconds',
      match: { cell: 'c1' },
      from: TS - 60_000,
      to: TS + 60_000,
      agg: 'sum',
    })
    const written = cpu.reduce(
      (total, s) => total + s.points.reduce((sum, p) => sum + (p.v ?? 0), 0),
      0
    )
    expect(written).toBe(30 * container.cpuSeconds)

    yields = 0
    expect(await ingestCellReportAsync(store, r, opts)).toEqual({ deduped: true })
    const afterRetry = store.query('container', {
      metric: 'cpu_seconds',
      match: { cell: 'c1' },
      from: TS - 60_000,
      to: TS + 60_000,
      agg: 'sum',
    })
    expect(
      afterRetry.reduce((total, s) => total + s.points.reduce((sum, p) => sum + (p.v ?? 0), 0), 0)
    ).toBe(30 * container.cpuSeconds)
  })

  it('async ingest resumes after a failed chunk without losing or double-counting points', async () => {
    const containers = Array.from({ length: 30 }, (_, n) => ({
      ...container,
      instance: `i${n}`,
    }))
    const r = report({ pods: [pod('a')], containers })
    const opts = { chunkSize: 10, yieldToEventLoop: async () => {} }
    const originalWrite = store.writeAsync.bind(store)
    let containerWrites = 0
    const writeSpy = vi
      .spyOn(store, 'writeAsync')
      .mockImplementation((bucket, points, writeOpts) => {
        if (bucket === 'container') {
          containerWrites += 1
          if (containerWrites === 2) throw new Error('simulated chunk failure')
        }
        return originalWrite(bucket, points, writeOpts)
      })
    try {
      await expect(ingestCellReportAsync(store, r, opts)).rejects.toThrow('simulated chunk failure')
    } finally {
      writeSpy.mockRestore()
    }
    // Retry: landed chunks dedupe-skip, the failed and remaining chunks
    // land exactly once, so additive counters are neither lost nor doubled.
    expect(await ingestCellReportAsync(store, r, opts)).toEqual({ deduped: false })
    const cpu = store.query('container', {
      metric: 'cpu_seconds',
      match: { cell: 'c1' },
      from: TS - 60_000,
      to: TS + 60_000,
      agg: 'sum',
    })
    expect(
      cpu.reduce((total, s) => total + s.points.reduce((sum, p) => sum + (p.v ?? 0), 0), 0)
    ).toBe(30 * container.cpuSeconds)
    expect(await ingestCellReportAsync(store, r, opts)).toEqual({ deduped: true })
  })

  it("deleting a cell's series clears its host and container series only", () => {
    const of = (cellId: string) =>
      report({
        cellId,
        pods: [pod('a')],
        host,
        containers: [{ ...container, containerId: cellId }],
      })
    ingestCellReport(store, of('c1'))
    ingestCellReport(store, of('c2'))
    // What cell delete does (admin/cells.ts).
    for (const b of store.bucketNames()) store.deleteSeries(b, { cell: 'c1' })
    expect(store.latestTs('host', { cell: 'c1' })).toBeNull()
    expect(store.latestTs('container', { container_id: 'c1' })).toBeNull()
    expect(store.latestTs('host', { cell: 'c2' })).toBe(host.sampledAtMs)
    expect(store.latestTs('container', { container_id: 'c2' })).toBe(TS)
  })

  it('keeps two cells reporting the same node apart', () => {
    ingestCellReport(store, report({ cellId: 'c1', host }))
    ingestCellReport(store, report({ cellId: 'c2', host: { ...host, memTotalBytes: 2_000 } }))
    const series = store.query('host', {
      metric: 'mem_total_bytes',
      match: { node: 'node-a' },
      from: TS - 60_000,
      to: TS + 60_000,
      agg: 'last',
      groupBy: ['cell', 'node'],
    })
    expect(series.map((s) => [s.labels.cell, s.points.find((p) => p.v !== null)?.v])).toEqual([
      ['c1', 8_000],
      ['c2', 2_000],
    ])
  })

  it('bounds container series when overflow labels co-vary', () => {
    store.close()
    store = new MetricsStore(dir, { now: () => TS, log: () => {} })
    for (const [name, bucketOpts] of Object.entries(bucketDefaults({}))) {
      store.registerBucket(
        name as BucketName,
        name === 'container' ? { ...bucketOpts, maxSeries: 7 } : bucketOpts
      )
    }
    const containers = Array.from({ length: 50 }, (_, n) => ({
      ...container,
      instance: `i${n}`,
    }))
    ingestCellReport(store, report({ containers }))

    const rows = store
      .bucketHandle('container')
      .db.prepare('select labels from series order by id')
      .all() as Array<{ labels: string }>
    const labels = rows.map((row) => JSON.parse(row.labels) as Record<string, string>)
    expect(labels).toHaveLength(14)
    const overflow = labels.filter((l) => l.container_id === '_overflow')
    expect(overflow).toHaveLength(7)
    expect(overflow.every((l) => l.cell === 'c1')).toBe(true)
    expect(overflow.every((l) => !('team_id' in l) && !('instance' in l))).toBe(true)
    expect(new Set(labels.map((l) => l.instance).filter(Boolean))).toEqual(new Set(['i0']))

    const grouped = store.query('container', {
      metric: 'cpu_seconds',
      match: { cell: 'c1' },
      from: TS - 60_000,
      to: TS + 60_000,
      groupBy: ['container_id'],
    })
    expect(
      grouped.find((s) => s.labels.container_id === '_overflow')?.points.find((p) => p.v !== null)
        ?.v
    ).toBe(49 * container.cpuSeconds)
  })

  it('uses the cell id as host node when the node is empty', () => {
    const out = reportToPoints(report({ host: { ...host, node: '' } }))
    expect(bucket(out, 'host')[0]?.labels.node).toBe('c1')
  })
})
