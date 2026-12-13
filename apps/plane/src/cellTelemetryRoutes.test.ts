import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { describe, expect, it, vi } from 'vitest'
import {
  MAX_TRAFFIC_BUCKET_AGE_MS,
  registerCellTelemetryRoutes,
} from './internal/cellTelemetryRoutes.js'
import { MAX_REPORT_AGE_MS, MAX_REPORT_FUTURE_SKEW_MS } from './cellReportScope.js'
import type { AppDeps } from './routes.js'
import { testMetricsStore } from './metrics/testing.js'

const CELL = 'cell-a'
const OWNED_D1 = '0123456789abcdefghijklmnop'
const FOREIGN_D1 = '0123456789abcdefghijklmnoq'

function baseReport() {
  return {
    schemaVersion: 1 as const,
    cellId: CELL,
    sampledAtMs: 1_000,
    windowMs: 30_000,
    pods: [],
    host: {
      node: 'node-a',
      sampledAtMs: 1_000,
      disks: [{ mount: '/', totalBytes: 1_000, freeBytes: 100 }],
    },
    containers: [
      {
        containerId: 'ctr-a',
        teamId: 'tenant-a',
        instance: 'i-0',
        sampledAtMs: 1_000,
      },
    ],
  }
}

interface QueryCall {
  text: string
  values: unknown[]
}

interface HarnessOptions {
  ownedWorkers?: string[]
  ownedTeams?: string[]
  ownedDatabases?: string[]
  ownedContainers?: Array<{ container_id: string; team_id: string }>
  ownedHostnames?: string[]
}

function harness(options: HarnessOptions = {}) {
  const app = new Hono()
  const metrics = testMetricsStore()
  const poolCalls: QueryCall[] = []
  const clientCalls: QueryCall[] = []
  const query = vi.fn(async (text: string, values: unknown[] = []) => {
    poolCalls.push({ text, values })
    if (text.includes('plane_worker_placements')) {
      return { rows: (options.ownedWorkers ?? []).map((worker_id) => ({ worker_id })) }
    }
    if (text.includes('plane_containers')) {
      return { rows: options.ownedContainers ?? [] }
    }
    if (text.includes('plane_d1_databases')) {
      return { rows: (options.ownedDatabases ?? []).map((database_id) => ({ database_id })) }
    }
    if (text.includes('plane_workers')) {
      return { rows: (options.ownedTeams ?? []).map((team_id) => ({ team_id })) }
    }
    throw new Error(`unexpected query: ${text}`)
  })
  const client = {
    query: vi.fn(async (text: string, values: unknown[] = []) => {
      clientCalls.push({ text, values })
      if (text.includes('select distinct h.hostname')) {
        const rows = (options.ownedHostnames ?? []).map((hostname) => ({ hostname }))
        return { rows, rowCount: rows.length }
      }
      return { rows: [], rowCount: text.startsWith('insert') ? 1 : 0 }
    }),
    release: vi.fn(),
  }
  const connect = vi.fn(async () => client)
  const deps = { pool: { connect, query }, metrics } as unknown as AppDeps
  registerCellTelemetryRoutes(
    app,
    deps,
    async () => CELL,
    (c, error) => {
      const status = error instanceof OfControlError ? error.status : 500
      return c.json(
        {
          data: null,
          error: { message: error instanceof Error ? error.message : 'internal error' },
        },
        status as 400
      )
    }
  )
  return { app, connect, query, poolCalls, clientCalls, metrics }
}

async function post(report: Record<string, unknown>, h: ReturnType<typeof harness> = harness()) {
  const res = await h.app.request(`/api/internal/clusters/${CELL}/of/metrics`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(report),
  })
  return { status: res.status, body: await res.json(), ...h }
}

async function postTraffic(
  report: Record<string, unknown>,
  h: ReturnType<typeof harness> = harness()
) {
  const res = await h.app.request(`/api/internal/clusters/${CELL}/of/traffic`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(report),
  })
  return { status: res.status, body: await res.json(), ...h }
}

const trafficBucket = (offsetMs = 0) => Math.floor((Date.now() + offsetMs) / 60_000) * 60_000

const trafficWindow = (
  hostname: string,
  bucketStartMs: number,
  overrides: Record<string, unknown> = {}
) => ({
  hostname,
  bucketStartMs,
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
  paths: [{ path: '/', requests: 10, bytesOut: 2_000 }],
  countries: [{ country: 'US', requests: 10 }],
  ...overrides,
})

const trafficReport = (windows: unknown[]) => ({
  schemaVersion: 1,
  cellId: CELL,
  generatedAtMs: Date.now(),
  windows,
})

const histogram = (count: number) => ({
  count,
  sumSeconds: count ? 0.01 : 0,
  buckets: count ? [{ le: 0.01, count }] : [],
})

const worker = (workerId: string) => ({
  workerId,
  requests: 1,
  errorRequests: 0,
  serverErrors: 0,
  exceptions: 0,
  requestBytes: 0,
  responseBytes: 0,
  inflight: 0,
  requestDuration: histogram(1),
})

const tenant = (tenantId: string, cpuSeconds: number, storage: string[] = []) => ({
  tenantId,
  cpuSeconds,
  memoryRssBytes: 1024,
  doStorage: storage.map((workerId) => ({ workerId, objects: 1, storageBytes: 1 })),
})

const d1Stats = (queryShapes: boolean) => ({
  sizeBytes: 4096,
  pageCount: 1,
  pageSize: 4096,
  tableCount: 1,
  tables: ['t'],
  indexCount: 0,
  userVersion: 0,
  ...(queryShapes
    ? {
        queryShapes: {
          captureEnabled: true,
          intervalMs: 60_000,
          buckets: [
            {
              bucketStartMs: 1_767_225_600_000,
              complete: true,
              droppedShapes: 0,
              shapes: [
                {
                  shape: 'SELECT * FROM t WHERE id = ?',
                  source: 'worker' as const,
                  count: 1,
                  errors: 0,
                  rowsRead: 1,
                  rowsWritten: 0,
                  totalSeconds: 0.001,
                  maxSeconds: 0.001,
                  lastSeenMs: 1_767_225_600_000,
                  latencyBuckets: [{ le: 0.005, count: 1 }],
                },
              ],
            },
          ],
        },
      }
    : {}),
})

const instances = (workerId: string, sampledAtMs: number) => ({
  declared: true,
  instances: [{ id: `${workerId}/i`, bytes: 1 }],
  instanceCount: 1,
  storageBytes: 1,
  truncated: false,
  sampledAtMs,
})

function scopingReport(sampledAtMs: number) {
  return {
    schemaVersion: 1 as const,
    cellId: CELL,
    sampledAtMs,
    windowMs: 30_000,
    pods: [
      {
        podId: 'pod-a',
        bootId: 'boot-a',
        windowMs: 30_000,
        firstSample: false,
        reset: false,
        workers: [worker('team-a:api'), worker('team-b:api')],
        tenants: [
          tenant('team-a', 0.25, ['team-a:api', 'team-b:api']),
          tenant('team-b', 9, ['team-b:api']),
        ],
        launches: { ready: 0, failed: 0 },
        wakes: { ok: 0, failed: 0 },
        wakeSeconds: histogram(0),
      },
    ],
    containers: [
      { containerId: 'ctr-owned', teamId: 'team-a', instance: 'i-0', sampledAtMs, cpuSeconds: 1 },
      { containerId: 'ctr-foreign', teamId: 'team-b', instance: 'i-0', sampledAtMs, cpuSeconds: 1 },
    ],
    resources: {
      sampledAtMs,
      d1: { [OWNED_D1]: d1Stats(true), [FOREIGN_D1]: d1Stats(false) },
      queues: {},
      workflows: {
        'team-a:api': { OrderWorkflow: instances('team-a:api', sampledAtMs) },
        'team-b:api': { OrderWorkflow: instances('team-b:api', sampledAtMs) },
      },
      durableObjects: {
        'team-a:api': { Counter: instances('team-a:api', sampledAtMs) },
        'team-b:api': { Counter: instances('team-b:api', sampledAtMs) },
      },
      errors: [],
    },
  }
}

describe('cell telemetry metrics report validation', () => {
  it.each([
    [
      'host.node',
      (raw: ReturnType<typeof baseReport>) => {
        raw.host.node = 'bad\u0000node'
      },
    ],
    [
      'host.disks.0.mount',
      (raw: ReturnType<typeof baseReport>) => {
        raw.host.disks[0]!.mount = '/bad\u0000mount'
      },
    ],
    [
      'containers.0.containerId',
      (raw: ReturnType<typeof baseReport>) => {
        raw.containers[0]!.containerId = 'ctr\u0000a'
      },
    ],
    [
      'containers.0.teamId',
      (raw: ReturnType<typeof baseReport>) => {
        raw.containers[0]!.teamId = 'tenant\u0000a'
      },
    ],
    [
      'containers.0.instance',
      (raw: ReturnType<typeof baseReport>) => {
        raw.containers[0]!.instance = 'i\u00000'
      },
    ],
  ])('refuses a report with NUL in %s before storage', async (path, mutate) => {
    const raw = baseReport()
    mutate(raw)
    const res = await post(raw)
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ error: { message: `Invalid cell report: ${path}` } })
    expect(res.connect).not.toHaveBeenCalled()
    expect(res.metrics.latestTs('host', { cell: CELL })).toBeNull()
    expect(res.metrics.latestTs('container', { cell: CELL })).toBeNull()
  })

  it.each(['containerId', 'teamId', 'instance'] as const)(
    'refuses an overlong container %s before storage',
    async (field) => {
      const raw = baseReport()
      raw.containers[0]![field] = 'x'.repeat(257)
      const res = await post(raw)
      expect(res.status).toBe(400)
      expect(res.body).toMatchObject({
        error: { message: `Invalid cell report: containers.0.${field}` },
      })
      expect(res.connect).not.toHaveBeenCalled()
      expect(res.metrics.latestTs('container', { cell: CELL })).toBeNull()
    }
  )

  it('drops identities the authenticated cell does not own before storage', async () => {
    const sampledAtMs = Date.now()
    const res = await post(
      scopingReport(sampledAtMs),
      harness({
        ownedWorkers: ['team-a:api'],
        ownedTeams: ['team-a'],
        ownedDatabases: [OWNED_D1],
        ownedContainers: [{ container_id: 'ctr-owned', team_id: 'team-a' }],
      })
    )
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({
      stored: true,
      dropped: {
        workers: 1,
        tenants: 1,
        doStorage: 1,
        d1: 1,
        durableObjects: 1,
        workflows: 1,
        containers: 1,
      },
    })
    expect(res.metrics.latestTs('container', { cell: CELL, container_id: 'ctr-owned' })).toBe(
      sampledAtMs
    )
    expect(
      res.metrics.latestTs('container', { cell: CELL, container_id: 'ctr-foreign' })
    ).toBeNull()

    // Only the owned tenant and worker reach the metrics store.
    expect(res.metrics.latestTs('tenant', { cell: CELL, tenant_id: 'team-a' })).toBe(sampledAtMs)
    expect(res.metrics.latestTs('tenant', { cell: CELL, tenant_id: 'team-b' })).toBeNull()
    expect(res.metrics.latestTs('worker', { cell: CELL, worker_id: 'team-a:api' })).toBe(
      sampledAtMs
    )
    expect(res.metrics.latestTs('worker', { cell: CELL, worker_id: 'team-b:api' })).toBeNull()

    // Billing CPU is written from the filtered report only.
    const cpu = res.clientCalls.find((call) => call.text.includes('plane_team_cpu_usage'))
    expect(cpu?.values[0]).toMatchObject({ pods: [{ tenants: [{ tenantId: 'team-a' }] }] })

    // The resource snapshot and D1 query shapes carry only owned ids.
    const snapshot = res.clientCalls.find((call) => call.text.includes('plane_cell_resources'))
    const payload = snapshot?.values[2] as
      | {
          d1: Record<string, unknown>
          durableObjects: Record<string, unknown>
          workflows: Record<string, unknown>
        }
      | undefined
    expect(Object.keys(payload?.d1 ?? {})).toEqual([OWNED_D1])
    expect(Object.keys(payload?.durableObjects ?? {})).toEqual(['team-a:api'])
    expect(Object.keys(payload?.workflows ?? {})).toEqual(['team-a:api'])
    const shape = res.clientCalls.find((call) => call.text.includes('plane_d1_query_shape_buckets'))
    expect(shape?.values[1]).toBe(OWNED_D1)
  })

  it('refuses a report sampled in the future before any lookup or write', async () => {
    const res = await post({
      ...scopingReport(Date.now() + MAX_REPORT_FUTURE_SKEW_MS + 1_000),
    })
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({
      error: { message: 'Invalid cell report: sampledAtMs is in the future' },
    })
    expect(res.query).not.toHaveBeenCalled()
    expect(res.connect).not.toHaveBeenCalled()
  })

  it('refuses a report older than the accepted window before any lookup or write', async () => {
    const res = await post({
      ...scopingReport(Date.now() - MAX_REPORT_AGE_MS - 1_000),
    })
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({
      error: { message: 'Invalid cell report: sampledAtMs is too old' },
    })
    expect(res.query).not.toHaveBeenCalled()
    expect(res.connect).not.toHaveBeenCalled()
  })
})

describe('cell telemetry traffic report validation', () => {
  it('refuses a bucket older than the accepted retry window before any lookup or write', async () => {
    const start = trafficBucket(-MAX_TRAFFIC_BUCKET_AGE_MS - 60_000)
    const res = await postTraffic(trafficReport([trafficWindow('app.example.com', start)]))
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({
      error: { message: `Invalid traffic report: bucket ${start} is too old` },
    })
    expect(res.query).not.toHaveBeenCalled()
    expect(res.connect).not.toHaveBeenCalled()
  })

  it('drops windows for hostnames outside the authenticated cell before writing them', async () => {
    const start = trafficBucket(-120_000)
    const h = harness({ ownedHostnames: ['owned.example.com'] })
    const res = await postTraffic(
      trafficReport([
        trafficWindow('owned.example.com', start),
        trafficWindow('foreign.example.com', start, { requests: 999 }),
      ]),
      h
    )
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ windows: 1, windowsDropped: 1, visitors: 2 })

    const ownership = res.clientCalls.find((call) =>
      call.text.includes('select distinct h.hostname')
    )
    expect(ownership?.text).toContain('w.cluster_id')
    expect(ownership?.text).toContain('c.cluster_id')
    expect(ownership?.values).toEqual([['owned.example.com', 'foreign.example.com'], CELL])

    const minuteWrites = res.clientCalls.filter((call) =>
      call.text.includes('insert into plane_traffic_minute')
    )
    expect(minuteWrites).toHaveLength(1)
    expect(minuteWrites[0]?.values[1]).toBe('owned.example.com')
    const foreignWrites = res.clientCalls.filter(
      (call) =>
        (call.text.startsWith('insert') || call.text.startsWith('delete')) &&
        call.values.includes('foreign.example.com')
    )
    expect(foreignWrites).toEqual([])
  })
})
