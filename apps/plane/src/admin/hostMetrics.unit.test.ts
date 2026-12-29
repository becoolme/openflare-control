import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bucketDefaults } from '../metrics/config.js'
import { MetricsStore } from '../metrics/store.js'
import type { BucketName, Series } from '../metrics/types.js'
import type { AdminDeps } from './context.js'
import { registerMetricsRoutes } from './metrics.js'

const TS = Date.now() - 60_000

describe('GET /api/v1/metrics/host capacity', () => {
  let dir: string
  let store: MetricsStore
  let app: Hono

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'host-metrics-'))
    store = new MetricsStore(dir, { log: () => {} })
    for (const [name, opts] of Object.entries(bucketDefaults({}))) {
      store.registerBucket(name as BucketName, opts)
    }
    app = new Hono()
    registerMetricsRoutes(app, { metrics: store } as unknown as AdminDeps)
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const write = (node: string, values: Record<string, number>, mount?: string) =>
    store.write(
      'host',
      Object.entries(values).map(([metric, value]) => ({
        metric,
        kind: 'gauge' as const,
        labels: { cell: `cell-${node}`, node, ...(mount ? { mount } : {}) },
        ts: TS,
        value,
      }))
    )
  const read = async (node: string) => {
    const res = await app.request(
      `/api/v1/metrics/host?node=${node}&from=${TS - 60_000}&to=${TS + 60_000}`
    )
    expect(res.status).toBe(200)
    const { data } = (await res.json()) as { data: { series: Series[] } }
    return data.series.map((s) => ({
      metric: s.metric,
      labels: s.labels,
      v: s.points.find((p) => p.v !== null)?.v,
    }))
  }

  it('returns the CPU count, memory size and the size of every disk with the ratios', async () => {
    write('a', { cpu_usage_ratio: 0.25, cpu_count: 4 })
    write('a', { mem_total_bytes: 1000, mem_available_bytes: 400 })
    write('a', { disk_total_bytes: 2000, disk_free_bytes: 500 }, '/')
    write('a', { disk_total_bytes: 9000, disk_free_bytes: 9000 }, '/data')
    write('b', { cpu_usage_ratio: 0.5, cpu_count: 16 })

    const labels = { cell: 'cell-a', node: 'a' }
    const series = await read('a')
    expect(series).toHaveLength(8)
    expect(series).toEqual(
      expect.arrayContaining([
        { metric: 'cpu_count', labels, v: 4 },
        { metric: 'mem_total_bytes', labels, v: 1000 },
        { metric: 'disk_total_bytes', labels: { ...labels, mount: '/' }, v: 2000 },
        { metric: 'disk_total_bytes', labels: { ...labels, mount: '/data' }, v: 9000 },
        { metric: 'disk_used_ratio', labels: { ...labels, mount: '/data' }, v: 0 },
      ])
    )
  })

  it('omits the CPU count of a host whose runtime never reported one', async () => {
    write('old', { cpu_usage_ratio: 0.25 })
    expect((await read('old')).map((s) => s.metric)).toEqual(['cpu_usage_ratio'])
  })
})
