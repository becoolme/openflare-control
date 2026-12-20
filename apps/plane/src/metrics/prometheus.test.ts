import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

    expect(out).toContain('# TYPE openflare_worker_requests_window_sum gauge')
    expect(out).toContain('openflare_worker_requests_window_sum{route="a\\"b",worker="hello"} 3')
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
    expect(out).not.toContain('openflare_worker_requests_window_sum{')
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

  it('exports a counter as the sum of its deltas over the window, not a fake monotonic counter', () => {
    store.write('worker', [
      { metric: 'requests', kind: 'counter', labels: { worker: 'a' }, ts: NOW - 3 * MIN, value: 4 },
      { metric: 'requests', kind: 'counter', labels: { worker: 'a' }, ts: NOW - 2 * MIN, value: 5 },
      { metric: 'requests', kind: 'counter', labels: { worker: 'a' }, ts: NOW - 30_000, value: 1 },
      // Outside the window: not part of the sum.
      {
        metric: 'requests',
        kind: 'counter',
        labels: { worker: 'a' },
        ts: NOW - 30 * MIN,
        value: 100,
      },
    ])

    const out = renderPrometheus(store, { now: NOW, windowMs: 10 * MIN })
    expect(out).toContain('openflare_worker_requests_window_sum{worker="a"} 10')
    expect(out).not.toMatch(/_total/)
    expect(out).not.toMatch(/# TYPE \S+ counter/)
  })

  it('emits each metric family once, as one contiguous group', () => {
    store.registerBucket('tenant', opts())
    for (const bucket of ['worker', 'tenant'] as const) {
      store.write(bucket, [
        { metric: 'in_flight', kind: 'gauge', labels: { id: 'x' }, ts: NOW - 30_000, value: 1 },
        // Sanitizes onto the same name and label set as `in_flight`.
        { metric: 'in.flight', kind: 'gauge', labels: { id: 'x' }, ts: NOW - 30_000, value: 2 },
      ])
    }

    const out = renderPrometheus(store, { now: NOW })
    const lines = out.trim().split('\n')
    const helps = lines.filter((l) => l.startsWith('# HELP ')).map((l) => l.split(' ')[2])
    expect(new Set(helps).size).toBe(helps.length)
    // Every sample line sits under its own family's HELP/TYPE header.
    let current = ''
    for (const line of lines) {
      if (line.startsWith('# HELP ')) {
        current = line.split(' ')[2] ?? ''
        continue
      }
      if (line.startsWith('#')) continue
      const name = line.split(/[{ ]/)[0] ?? ''
      expect(name).toBe(current)
    }
    expect(out).toContain('openflare_metrics_store_series{bucket="worker"} 2')
    expect(out).toContain('openflare_metrics_store_series{bucket="tenant"} 2')
    expect(out.match(/openflare_worker_in_flight\{id="x"\}/g)).toHaveLength(1)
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
    expect(out.match(/openflare_worker_requests_window_sum\{/g)).toHaveLength(1)
  })

  it('bounds metric input selection by the remaining scrape series budget', () => {
    store.write('worker', [
      {
        metric: 'requests',
        kind: 'counter',
        labels: { worker: 'a' },
        ts: NOW - 30_000,
        value: 1,
      },
      {
        metric: 'inflight',
        kind: 'gauge',
        labels: { worker: 'a' },
        ts: NOW - 30_000,
        value: 1,
      },
    ])
    const spy = vi.spyOn(store, 'queryDetailed')
    renderPrometheus(store, { now: NOW, maxSeries: 3 })
    expect(spy).toHaveBeenCalled()
    for (const call of spy.mock.calls) {
      expect(call[1].seriesLimit).toBeLessThanOrEqual(4)
    }
  })

  it('renders ingest writer operational state', () => {
    const out = renderPrometheus(store, { now: NOW }, [
      {
        writer: 'metrics',
        state: 'running',
        pending: 2,
        active: 1,
        maxPending: 16,
        crashes: 3,
        rejectedOverflow: 4,
        lastCrashAtMs: NOW - 1_000,
      },
      {
        writer: 'logs',
        state: 'restarting',
        pending: 0,
        active: 0,
        maxPending: 16,
        crashes: 1,
        rejectedOverflow: 0,
        lastCrashAtMs: NOW - 2_000,
      },
    ])

    expect(out).toContain('openflare_ingest_writer_pending{writer="metrics"} 2')
    expect(out).toContain('openflare_ingest_writer_active{writer="metrics"} 1')
    expect(out).toContain('openflare_ingest_writer_max_pending{writer="logs"} 16')
    expect(out).toContain('openflare_ingest_writer_crashes{writer="metrics"} 3')
    expect(out).toContain('openflare_ingest_writer_rejected_overflow{writer="metrics"} 4')
    expect(out).toContain('openflare_ingest_writer_state{state="running",writer="metrics"} 1')
    expect(out).toContain('openflare_ingest_writer_state{state="restarting",writer="logs"} 1')
    expect(out).toContain('openflare_ingest_writer_state{state="running",writer="logs"} 0')
  })

  it('renders log reader operational state as separate series', () => {
    const out = renderPrometheus(
      store,
      { now: NOW },
      [
        {
          writer: 'logs',
          state: 'running',
          pending: 1,
          active: 1,
          maxPending: 16,
          crashes: 0,
          rejectedOverflow: 0,
          lastCrashAtMs: null,
        },
      ],
      [
        {
          reader: 'logs',
          state: 'running',
          pending: 2,
          active: 1,
          maxPending: 32,
          crashes: 3,
          rejectedOverflow: 4,
          lastCrashAtMs: NOW - 1_000,
        },
      ]
    )

    expect(out).toContain('openflare_ingest_writer_pending{writer="logs"} 1')
    expect(out).not.toContain('openflare_ingest_reader_pending{writer=')
    expect(out).toContain('openflare_ingest_reader_pending{reader="logs"} 2')
    expect(out).toContain('openflare_ingest_reader_active{reader="logs"} 1')
    expect(out).toContain('openflare_ingest_reader_max_pending{reader="logs"} 32')
    expect(out).toContain('openflare_ingest_reader_crashes{reader="logs"} 3')
    expect(out).toContain('openflare_ingest_reader_rejected_overflow{reader="logs"} 4')
    expect(out).toContain('openflare_ingest_reader_state{state="running",reader="logs"} 1')
    expect(out).toContain('openflare_ingest_reader_state{state="restarting",reader="logs"} 0')
    expect(out).not.toContain('openflare_ingest_writer_state{state="running",reader=')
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
    const app = createPrometheusApp(
      store,
      { token: 't'.repeat(32), windowMs: 5 * MIN },
      () => [
        {
          writer: 'metrics',
          state: 'running',
          pending: 1,
          active: 1,
          maxPending: 16,
          crashes: 0,
          rejectedOverflow: 0,
          lastCrashAtMs: null,
        },
      ],
      () => [
        {
          reader: 'logs',
          state: 'restarting',
          pending: 0,
          active: 0,
          maxPending: 32,
          crashes: 2,
          rejectedOverflow: 5,
          lastCrashAtMs: Date.now() - 1_000,
        },
      ]
    )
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
    const body = await ok.text()
    expect(body).toContain('openflare_worker_requests_window_sum{worker="hello"} 3')
    expect(body).toContain('openflare_ingest_writer_pending{writer="metrics"} 1')
    expect(body).toContain('openflare_ingest_reader_rejected_overflow{reader="logs"} 5')
  })
})
