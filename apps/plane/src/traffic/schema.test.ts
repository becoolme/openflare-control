import { describe, expect, it } from 'vitest'
import {
  analyticsQuery,
  MAX_PATHS_PER_WINDOW,
  MAX_VISITORS_PER_WINDOW,
  trafficReportSchema,
  trafficWindowSchema,
} from './schema.js'

const minute = 1_776_000_000_000 // 2026-04-13T12:00:00Z, a whole minute

const baseWindow = {
  hostname: 'app.example.com',
  bucketStartMs: minute,
  requests: 10,
  bytesIn: 100,
  bytesOut: 2_000,
  status: { '1xx': 0, '2xx': 9, '3xx': 0, '4xx': 1, '5xx': 0 },
  methods: {
    GET: 9,
    HEAD: 0,
    POST: 1,
    PUT: 0,
    PATCH: 0,
    DELETE: 0,
    OPTIONS: 0,
    OTHER: 0,
  },
  visitors: ['a1', 'b2'],
  approximate: false,
  paths: [{ path: '/users/:id', requests: 4, bytesOut: 500 }],
  countries: [
    { country: 'US', requests: 7 },
    { country: 'unknown', requests: 3 },
  ],
}

const report = (window: unknown = baseWindow) => ({
  schemaVersion: 1,
  cellId: 'cell-a',
  generatedAtMs: minute + 60_000,
  windows: [window],
})

describe('traffic report schema', () => {
  it('accepts the bounded cell snapshot and defaults approximate to false', () => {
    const parsed = trafficReportSchema.parse(report())
    expect(parsed.windows[0]?.approximate).toBe(false)
    expect(parsed.windows[0]?.paths[0]?.path).toBe('/users/:id')
  })

  it('rejects unknown dimensions so a new field cannot silently grow cardinality', () => {
    expect(
      trafficReportSchema.safeParse(report({ ...baseWindow, ip: '203.0.113.1' })).success
    ).toBe(false)
    expect(
      trafficReportSchema.safeParse(report({ ...baseWindow, userAgent: 'agent' })).success
    ).toBe(false)
    expect(trafficReportSchema.safeParse({ ...report(), salt: 'secret' }).success).toBe(false)
  })

  it('rejects paths that still carry a query or a control character', () => {
    for (const path of ['/search?q=1', '/a#fragment', '/bad\npath', 'relative']) {
      expect(
        trafficWindowSchema.safeParse({
          ...baseWindow,
          paths: [{ path, requests: 1, bytesOut: 1 }],
        }).success
      ).toBe(false)
    }
  })

  it('enforces the cardinality caps from the contract', () => {
    const tooManyPaths = Array.from({ length: MAX_PATHS_PER_WINDOW + 1 }, (_, index) => ({
      path: `/p/${index}`,
      requests: 1,
      bytesOut: 1,
    }))
    expect(trafficWindowSchema.safeParse({ ...baseWindow, paths: tooManyPaths }).success).toBe(
      false
    )
    const tooManyVisitors = Array.from({ length: MAX_VISITORS_PER_WINDOW + 1 }, (_, index) =>
      index.toString(16)
    )
    expect(
      trafficWindowSchema.safeParse({ ...baseWindow, visitors: tooManyVisitors }).success
    ).toBe(false)
  })

  it('rejects non-minute buckets and non-hash visitor values', () => {
    expect(
      trafficWindowSchema.safeParse({ ...baseWindow, bucketStartMs: minute + 1 }).success
    ).toBe(false)
    expect(
      trafficWindowSchema.safeParse({ ...baseWindow, visitors: ['203.0.113.1'] }).success
    ).toBe(false)
    expect(trafficWindowSchema.safeParse({ ...baseWindow, visitors: ['AA'] }).success).toBe(false)
  })

  it('accepts only canonical country codes or unknown', () => {
    expect(
      trafficWindowSchema.safeParse({
        ...baseWindow,
        countries: [{ country: 'us', requests: 1 }],
      }).success
    ).toBe(false)
  })

  it('bounds an analytics query without inventing an unbounded top list', () => {
    expect(analyticsQuery.parse({})).toEqual({ top: 10 })
    expect(analyticsQuery.parse({ granularity: 'day', top: 5 }).top).toBe(5)
    expect(analyticsQuery.safeParse({ top: 51 }).success).toBe(false)
  })
})
