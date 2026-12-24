import { createHash, timingSafeEqual } from 'node:crypto'
import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import {
  renderPrometheus,
  type IngestReaderSnapshot,
  type IngestWriterSnapshot,
} from './prometheus.js'
import type { MetricsStore } from './store.js'

export interface PrometheusRouteConfig {
  token: string
  windowMs?: number
  maxSeries?: number
}

/** Constant-time comparison for bearer credentials of arbitrary length. */
const secretsEqual = (got: string, expected: string): boolean => {
  const a = createHash('sha256').update(got).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

/**
 * Standalone `/metrics` app. The plane mounts it only when a token is
 * configured; a stock installation therefore has no scrape surface at all.
 */
export function createPrometheusApp(
  store: MetricsStore,
  config: PrometheusRouteConfig,
  ingestWriters: () => IngestWriterSnapshot[] = () => [],
  ingestReaders: () => IngestReaderSnapshot[] = () => []
): Hono {
  const app = new Hono()
  app.onError((error, c) => {
    if (error instanceof OfControlError) {
      return c.json(
        {
          data: null,
          error: { code: error.errorCode ?? 'REQUEST_REJECTED', message: error.message },
        },
        error.status as 400
      )
    }
    throw error
  })
  app.get('/metrics', (c) => {
    const header = c.req.header('authorization') ?? ''
    const got = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (!secretsEqual(got, config.token)) {
      throw new OfControlError(401, 'Invalid metrics token', 'OF_METRICS_UNAUTHORIZED')
    }
    c.header('content-type', 'text/plain; version=0.0.4; charset=utf-8')
    c.header('cache-control', 'no-store')
    return c.body(
      renderPrometheus(
        store,
        {
          now: Date.now(),
          ...(config.windowMs !== undefined ? { windowMs: config.windowMs } : {}),
          ...(config.maxSeries !== undefined ? { maxSeries: config.maxSeries } : {}),
        },
        ingestWriters(),
        ingestReaders()
      )
    )
  })
  return app
}
