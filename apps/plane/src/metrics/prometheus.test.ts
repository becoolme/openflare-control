import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MetricsStore } from './store.js'
import { renderPrometheus } from './prometheus.js'
import { createPrometheusApp } from './prometheusRoute.js'
import type { BucketOptions } from './types.js'

const MIN = 60_000
const NOW = 400 * 24 * 60 * MIN

const opts = (over: Partial<BucketOptions> = {}): BucketOptions => ({
  retention: { rawHours: 48, fiveMinDays: 30, hourDays: 365 },
  maxSeries: 100,
  overflowLabel: 'overflow',
  ...over,
})

let dir: string
let store: MetricsStore

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'metrics-prometheus-'))
  store = new MetricsStore(dir, { now: () => NOW })
  store.registerBucket('worker', opts())
})

afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('renderPrometheus', () => {
  it('renders counters, gauges and escaped labels in a stable exposition format', () => {
    store.write('worker', [
      {
        metric: 'requests',
        kind: 'counter',
        labels: { worker: 'hello', route: 'a"b' },
        ts: NOW - 30_000,
        value: 3,
      },
      {
        metric: 'inflight',
        kind: 'gauge',
        labels: { worker: 'hello' },
        ts: NOW - 30_000,
        value: 2,
      },
    ])

    const out = renderPrometheus(store, { now: NOW })

    expect(out).toContain('# TYPE openflare_worker_requests_total counter')
    expect(out).toContain('openflare_worker_requests_total{route="a\\"b",worker="hello"} 3')
    expect(out).toContain('# TYPE openflare_worker_inflight gauge')
    expect(out).toContain('openflare_worker_inflight{worker="hello"} 2')
    expect(out).toContain('openflare_metrics_store_series{bucket="worker"} 2')
  })

  it('does not export a series with no sample inside the lookback window', () => {
    store.write('worker', [
      {
        metric: 'requests',
        kind: 'counter',
        labels: { worker: 'hello' },
        ts: NOW - 60 * MIN,
        value: 3,
      },
    ])

    const out = renderPrometheus(store, { now: NOW, windowMs: 5 * MIN })
    expect(out).not.toContain('openflare_worker_requests_total{')
    expect(out).toContain('openflare_metrics_store_series{bucket="worker"} 1')
  })

  it('sanitizes label names and values without breaking the exposition format', () => {
    store.write('worker', [
      {
        metric: 'requests',
        kind: 'counter',
        labels: { 'weird-label': 'line\nbreak', worker: 'hello' },
        ts: NOW - 30_000,
        value: 1,
      },
    ])

    const out = renderPrometheus(store, { now: NOW })
    expect(out).toContain('weird_label="line\\nbreak"')
    expect(out).not.toContain('\nbreak"')
  })

  it('marks a scrape truncated when the series cap is reached', () => {
    store.write('worker', [
      {
        metric: 'requests',
        kind: 'counter',
        labels: { worker: 'a' },
        ts: NOW - 30_000,
        value: 1,
      },
      {
        metric: 'requests',
        kind: 'counter',
        labels: { worker: 'b' },
        ts: NOW - 30_000,
        value: 2,
      },
    ])

    const out = renderPrometheus(store, { now: NOW, maxSeries: 1 })
    expect(out).toContain('openflare_metrics_truncated 1')
    expect(out.match(/openflare_worker_requests_total\{/g)).toHaveLength(1)
  })

  it('serves the endpoint only with the configured bearer token', async () => {
    // The route uses the wall clock, not the store's injected `now`, so seed a
    // sample relative to the real clock for this case.
    store.write('worker', [
      {
        metric: 'requests',
        kind: 'counter',
        labels: { worker: 'hello' },
        ts: Date.now() - 30_000,
        value: 3,
      },
    ])
    const app = createPrometheusApp(store, { token: 't'.repeat(32), windowMs: 5 * MIN })
    const denied = await app.request('/metrics')
    expect(denied.status).toBe(401)
    expect(await denied.json()).toMatchObject({
      error: { code: 'OF_METRICS_UNAUTHORIZED' },
    })

    const ok = await app.request('/metrics', {
      headers: { authorization: `Bearer ${'t'.repeat(32)}` },
    })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('content-type')).toContain('text/plain')
    expect(await ok.text()).toContain('openflare_worker_requests_total{worker="hello"} 3')
  })
})
