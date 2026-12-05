import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cellReportSchema, type CellReport } from '../cellReport.js'
import { bucketDefaults } from './config.js'
import { ingestCellReport, reportToPoints, type BucketPoints } from './ingest.js'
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

  it('maps host and container sections', () => {
    const out = reportToPoints(report({ host, containers: [container] }))
    const hostPoints = bucket(out, 'host')
    expect(find(hostPoints, 'cpu_usage_ratio')).toEqual([
      {
        metric: 'cpu_usage_ratio',
        kind: 'gauge',
        labels: { node: 'node-a' },
        ts: host.sampledAtMs,
        value: 0.25,
      },
    ])
    expect(find(hostPoints, 'mem_total_bytes')[0]?.value).toBe(8_000)
    expect(find(hostPoints, 'mem_available_bytes')[0]?.value).toBe(3_000)
    expect(find(hostPoints, 'load1')[0]?.value).toBe(1.5)
    expect(find(hostPoints, 'disk_total_bytes')).toMatchObject([
      { labels: { node: 'node-a', mount: '/' }, value: 100 },
    ])
    expect(find(hostPoints, 'disk_free_bytes')[0]?.value).toBe(40)

    const ct = bucket(out, 'container')
    const labels = { container_id: 'ct1', team_id: 't1', instance: 'i0' }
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
})

describe('cellReportSchema host/containers', () => {
  const base = report({ pods: [] })

  it('accepts reports with and without the new sections', () => {
    expect(cellReportSchema.safeParse(base).success).toBe(true)
    expect(cellReportSchema.safeParse({ ...base, host, containers: [container] }).success).toBe(
      true
    )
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

  it('uses the cell id as host node when the node is empty', () => {
    const out = reportToPoints(report({ host: { ...host, node: '' } }))
    expect(bucket(out, 'host')[0]?.labels.node).toBe('c1')
  })
})
