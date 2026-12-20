import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { describe, expect, it, vi } from 'vitest'
import { registerCellTelemetryRoutes } from './internal/cellTelemetryRoutes.js'
import { MAX_REPORT_AGE_MS, MAX_REPORT_FUTURE_SKEW_MS } from './cellReportScope.js'
import type { CellReport } from './cellReport.js'
import type { AppDeps } from './routes.js'
import { testMetricsStore } from './metrics/testing.js'
import { dayForTs, LogStore, TailHub, testLogStore } from './logstore/index.js'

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
  cellId?: string
  ownedWorkers?: string[]
  ownedTeams?: string[]
  ownedDatabases?: string[]
  ownedContainers?: Array<{ container_id: string; team_id: string }>
  placementSpans?: Array<{ worker_id: string; placed_at: unknown; removed_at: unknown }>
}

function harness(options: HarnessOptions = {}) {
  const cellId = options.cellId ?? CELL
  const app = new Hono()
  const metrics = testMetricsStore()
  const poolCalls: QueryCall[] = []
  const clientCalls: QueryCall[] = []
  const query = vi.fn(async (text: string, values: unknown[] = []) => {
    poolCalls.push({ text, values })
    if (text.includes('plane_worker_placements') && text.includes('split_part')) {
      const spans =
        options.placementSpans ??
        (options.ownedWorkers ?? []).map((worker_id) => ({
          worker_id,
          placed_at: new Date(0),
          removed_at: null,
        }))
      return { rows: spans }
    }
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
      return { rows: [], rowCount: text.startsWith('insert') ? 1 : 0 }
    }),
    release: vi.fn(),
  }
  const connect = vi.fn(async () => client)
  const deps = { pool: { connect, query }, metrics } as unknown as AppDeps
  registerCellTelemetryRoutes(
    app,
    deps,
    async () => cellId,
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
  return { app, connect, query, poolCalls, clientCalls, metrics, cellId }
}

async function post(report: Record<string, unknown>, h: ReturnType<typeof harness> = harness()) {
  const res = await h.app.request(`/api/internal/clusters/${h.cellId}/of/metrics`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(report),
  })
  return { status: res.status, body: await res.json(), ...h }
}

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

function scopingReport(sampledAtMs: number): CellReport {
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

  it('names an unrecognized top-level key instead of an empty suffix', async () => {
    const res = await post({ ...baseReport(), stray: 1 })
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({
      error: { message: 'Invalid cell report: unrecognized key(s) "stray"' },
    })
    expect(res.connect).not.toHaveBeenCalled()
  })

  it('drops identities the authenticated cell does not own before storage', async () => {
    const sampledAtMs = Date.now()
    const cellId = `${CELL}-scoping`
    const report = scopingReport(sampledAtMs)
    report.cellId = cellId
    const res = await post(
      report,
      harness({
        cellId,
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
    expect(res.metrics.latestTs('container', { cell: cellId, container_id: 'ctr-owned' })).toBe(
      sampledAtMs
    )
    expect(
      res.metrics.latestTs('container', { cell: cellId, container_id: 'ctr-foreign' })
    ).toBeNull()

    // Only the owned tenant and worker reach the metrics store.
    expect(res.metrics.latestTs('tenant', { cell: cellId, tenant_id: 'team-a' })).toBe(sampledAtMs)
    expect(res.metrics.latestTs('tenant', { cell: cellId, tenant_id: 'team-b' })).toBeNull()
    expect(res.metrics.latestTs('worker', { cell: cellId, worker_id: 'team-a:api' })).toBe(
      sampledAtMs
    )
    expect(res.metrics.latestTs('worker', { cell: cellId, worker_id: 'team-b:api' })).toBeNull()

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

  it('does not treat a current worker row as tenant ownership without a covering placement', async () => {
    const sampledAtMs = Date.now()
    const cellId = `${CELL}-placement-current`
    const report = scopingReport(sampledAtMs)
    report.cellId = cellId
    report.windowMs = 300_000
    report.pods[0]!.windowMs = 300_000
    const res = await post(
      report,
      harness({
        cellId,
        ownedWorkers: ['team-a:api'],
        ownedTeams: ['team-a', 'team-b'],
        ownedDatabases: [OWNED_D1],
        ownedContainers: [{ container_id: 'ctr-owned', team_id: 'team-a' }],
        placementSpans: [
          { worker_id: 'team-a:api', placed_at: new Date(0), removed_at: null },
          { worker_id: 'team-b:api', placed_at: new Date(sampledAtMs), removed_at: null },
        ],
      })
    )
    expect(res.status).toBe(200)
    expect(res.body.data.dropped.tenants).toBe(1)
    expect(res.metrics.latestTs('tenant', { cell: cellId, tenant_id: 'team-a' })).toBe(sampledAtMs)
    expect(res.metrics.latestTs('tenant', { cell: cellId, tenant_id: 'team-b' })).toBeNull()
    expect(res.poolCalls.some((call) => call.text.includes('from plane_workers'))).toBe(false)
  })

  it('accepts tenant usage covered by placement history after the worker row leaves', async () => {
    const sampledAtMs = Date.now() - 60_000
    const cellId = `${CELL}-placement-late`
    const report = scopingReport(sampledAtMs)
    report.cellId = cellId
    report.pods[0]!.workers = []
    report.pods[0]!.tenants = [tenant('team-a', 0.25)]
    report.containers = []
    report.resources = {
      sampledAtMs,
      d1: {},
      queues: {},
      workflows: {},
      durableObjects: {},
      errors: [],
    }
    const res = await post(
      report,
      harness({
        cellId,
        placementSpans: [
          {
            worker_id: 'team-a:api',
            placed_at: new Date(sampledAtMs - 60_000),
            removed_at: new Date(sampledAtMs + 1_000),
          },
        ],
      })
    )
    expect(res.status).toBe(200)
    expect(res.body.data.dropped.tenants).toBe(0)
    expect(res.metrics.latestTs('tenant', { cell: cellId, tenant_id: 'team-a' })).toBe(sampledAtMs)
  })

  it('does not let container ownership authorize worker-tenant metrics', async () => {
    const sampledAtMs = Date.now()
    const cellId = `${CELL}-container-only`
    const report = scopingReport(sampledAtMs)
    report.cellId = cellId
    report.pods[0]!.workers = []
    report.pods[0]!.tenants = [tenant('team-a', 0.25)]
    report.containers = [
      { containerId: 'ctr-owned', teamId: 'team-a', instance: 'i-0', sampledAtMs, cpuSeconds: 1 },
    ]
    report.resources = {
      sampledAtMs,
      d1: {},
      queues: {},
      workflows: {},
      durableObjects: {},
      errors: [],
    }
    const res = await post(
      report,
      harness({
        cellId,
        placementSpans: [],
        ownedContainers: [{ container_id: 'ctr-owned', team_id: 'team-a' }],
      })
    )
    expect(res.status).toBe(200)
    expect(res.body.data.dropped.tenants).toBe(1)
    expect(res.metrics.latestTs('tenant', { cell: cellId, tenant_id: 'team-a' })).toBeNull()
    expect(res.metrics.latestTs('container', { cell: cellId, container_id: 'ctr-owned' })).toBe(
      sampledAtMs
    )
  })

  it('derives an owned container team instead of trusting the report label', async () => {
    const sampledAtMs = Date.now()
    const report = scopingReport(sampledAtMs)
    report.containers![0]!.containerId = 'ctr-derived'
    report.containers![0]!.teamId = 'team-victim'
    const res = await post(
      report,
      harness({
        ownedWorkers: ['team-a:api'],
        ownedTeams: ['team-a'],
        ownedDatabases: [OWNED_D1],
        ownedContainers: [{ container_id: 'ctr-derived', team_id: 'team-a' }],
      })
    )
    expect(res.status).toBe(200)
    expect(res.body.data.dropped.containers).toBe(1)
    expect(
      res.metrics.latestTs('container', {
        cell: CELL,
        container_id: 'ctr-derived',
        team_id: 'team-victim',
      })
    ).toBeNull()
    expect(
      res.metrics.latestTs('container', {
        cell: CELL,
        container_id: 'ctr-derived',
        team_id: 'team-a',
      })
    ).toBe(sampledAtMs)
  })

  it('stores volume usage only for containers the cell owns', async () => {
    const sampledAtMs = Date.now()
    const report = scopingReport(sampledAtMs)
    report.containers = [
      {
        containerId: 'ctr-owned',
        teamId: 'team-a',
        instance: 'i-0',
        sampledAtMs,
        volumes: [{ volumeId: 'vol_data', usedBytes: 100 }],
      },
      {
        containerId: 'ctr-owned',
        teamId: 'team-a',
        instance: 'i-1',
        sampledAtMs,
        volumes: [{ volumeId: 'vol_data', usedBytes: 300 }],
      },
      {
        containerId: 'ctr-foreign',
        teamId: 'team-b',
        instance: 'i-0',
        sampledAtMs,
        volumes: [{ volumeId: 'vol_foreign', usedBytes: 999 }],
      },
    ]
    const res = await post(
      report,
      harness({
        ownedWorkers: ['team-a:api'],
        ownedTeams: ['team-a'],
        ownedDatabases: [OWNED_D1],
        ownedContainers: [{ container_id: 'ctr-owned', team_id: 'team-a' }],
      })
    )
    expect(res.status).toBe(200)
    const update = res.clientCalls.find((call) => call.text.includes('plane_container_volumes'))
    expect(update?.values[2]).toBe(CELL)
    expect(JSON.parse(update?.values[0] as string)).toEqual([
      { container_id: 'ctr-owned', volume_id: 'vol_data', used_bytes: 300 },
    ])
  })

  it('skips the volume update when no container reports volumes', async () => {
    const res = await post(scopingReport(Date.now()), harness({ ownedTeams: ['team-a'] }))
    expect(res.status).toBe(200)
    expect(res.clientCalls.some((call) => call.text.includes('plane_container_volumes'))).toBe(
      false
    )
  })

  it('rejects a malformed volume usage entry', async () => {
    const report = scopingReport(Date.now())
    report.containers = [
      {
        containerId: 'ctr-owned',
        teamId: 'team-a',
        instance: 'i-0',
        sampledAtMs: Date.now(),
        volumes: [{ volumeId: 'vol_data', usedBytes: -1 }],
      },
    ]
    const res = await post(report)
    expect(res.status).toBe(400)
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

describe('cell log ingest accounting and post-commit failures', () => {
  function logsHarness(
    options: {
      fastDrainQueryFails?: boolean
      logstore?: LogStore
      sourceMaps?: Array<{
        versionId: string
        workerId: string
        sourceMap: string
        sha256: string
      }>
      activeVersions?: Record<string, string | null>
      sourceMapQueryFails?: boolean
    } = {}
  ) {
    const app = new Hono()
    const logstore = options.logstore ?? testLogStore()
    const tailHub = new TailHub()
    const knownWorkers = new Set(['team-a:api'])
    const query = vi.fn(async (text: string, values: unknown[] = []) => {
      if (text.includes('plane_bundle_source_maps')) {
        if (options.sourceMapQueryFails) throw new Error('source map lookup failed')
        const workerIds = values[0] as string[]
        const versionIds = values[1] as string[]
        const pairs = new Set(
          workerIds.map((workerId, index) => `${workerId}\u0000${versionIds[index]}`)
        )
        return {
          rows: (options.sourceMaps ?? [])
            .filter((row) => pairs.has(`${row.workerId}\u0000${row.versionId}`))
            .map((row) => ({
              version_id: row.versionId,
              worker_id: row.workerId,
              source_map: row.sourceMap,
              sha256: row.sha256,
            })),
        }
      }
      if (text.includes('active_version_id')) {
        const ids = values[1] as string[]
        return {
          rows: ids
            .filter((id) => Object.hasOwn(options.activeVersions ?? {}, id))
            .map((id) => ({ id, active_version_id: options.activeVersions![id]! })),
        }
      }
      if (text.includes('select id,team_id from plane_workers')) {
        return {
          rows: (values[1] as string[])
            .filter((id) => knownWorkers.has(id))
            .map((id) => ({ id, team_id: id.split(':')[0] })),
        }
      }
      if (text.includes('from plane_workers')) {
        if (options.fastDrainQueryFails) throw new Error('postgres hiccup')
        return { rows: (values[1] as string[]).map((id) => ({ id })) }
      }
      return { rows: [] }
    })
    const deps = {
      pool: { query },
      logstore,
      tailHub,
      metrics: testMetricsStore(),
    } as unknown as AppDeps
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
    return { app, logstore, tailHub }
  }

  const logRecord = (seq: number, workerId = 'team-a:api') => ({
    workerId,
    seq,
    tsMs: Date.now(),
    level: 'info',
    kind: 'log',
    message: `record ${seq}`,
  })

  async function push(app: Hono, records: unknown[]) {
    const res = await app.request(`/api/internal/clusters/${CELL}/of/logs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bootId: 'boot-a', records }),
    })
    return {
      status: res.status,
      body: (await res.json()) as {
        data: { accepted: number; dropped: number; fastDrain?: string[] }
      },
    }
  }

  function legacyLogsHarness(
    options: { ownedWorkers?: string[]; ownedContainers?: string[] } = {}
  ) {
    const app = new Hono()
    const insertCalls: QueryCall[] = []
    const client = {
      query: vi.fn(async (text: string, values: unknown[] = []) => {
        if (text.includes('pg_try_advisory_lock')) {
          return { rows: [{ locked: true }], rowCount: 0 }
        }
        if (text.includes('pg_advisory_unlock')) {
          return { rows: [{ unlocked: true }], rowCount: 0 }
        }
        if (text.startsWith('insert into plane_logs')) {
          insertCalls.push({ text, values })
          return { rows: [], rowCount: Math.floor((values.length - 3) / 10) }
        }
        return { rows: [], rowCount: 0 }
      }),
      release: vi.fn(),
    }
    const connect = vi.fn(async () => client)
    const query = vi.fn(async (text: string, values: unknown[] = []) => {
      if (text.includes('select id,team_id from plane_workers')) {
        const owned = new Set(options.ownedWorkers ?? [])
        return {
          rows: (values[1] as string[])
            .filter((id) => owned.has(id))
            .map((id) => ({ id, team_id: id.split(':')[0] })),
        }
      }
      if (text.includes('select container_id,team_id from plane_containers')) {
        const owned = new Set(options.ownedContainers ?? [])
        return {
          rows: (values[1] as string[])
            .filter((id) => owned.has(id))
            .map((id) => ({ container_id: id, team_id: 'team-a' })),
        }
      }
      throw new Error(`unexpected query: ${text}`)
    })
    const deps = {
      pool: { connect, query },
      metrics: testMetricsStore(),
    } as unknown as AppDeps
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
    return { app, connect, insertCalls, query }
  }

  it('legacy PostgreSQL ingest ignores workers and containers outside the cell', async () => {
    const h = legacyLogsHarness({
      ownedWorkers: ['team-a:api'],
      ownedContainers: ['ctr-owned'],
    })
    const res = await push(h.app, [
      logRecord(1, 'team-a:api'),
      logRecord(2, 'team-b:api'),
      logRecord(3, 'ctr:ctr-owned'),
      logRecord(4, 'ctr:ctr-foreign'),
    ])
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ accepted: 2, dropped: 2 })
    expect(h.insertCalls).toHaveLength(1)
    const params = h.insertCalls[0]!.values
    expect(params).toHaveLength(23)
    expect(params).toContain('team-a:api')
    expect(params).toContain('ctr:ctr-owned')
    expect(params).not.toContain('team-b:api')
    expect(params).not.toContain('ctr:ctr-foreign')
    expect(h.query.mock.calls[0]?.[1]?.[0]).toBe(CELL)
  })

  it('legacy PostgreSQL ingest writes nothing when every worker is foreign', async () => {
    const h = legacyLogsHarness()
    const res = await push(h.app, [logRecord(1, 'team-b:api'), logRecord(2, 'ctr:ctr-foreign')])
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ accepted: 0, dropped: 2 })
    expect(h.insertCalls).toHaveLength(0)
    expect(h.connect).not.toHaveBeenCalled()
  })

  it('counts records past the 500-record slice as dropped', async () => {
    const h = logsHarness()
    const records = Array.from({ length: 501 }, (_, i) => logRecord(i + 1))
    const res = await push(h.app, records)
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ accepted: 500, dropped: 1 })
  })

  it('warns with grouped reasons when records are malformed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const h = logsHarness()
      const res = await push(h.app, [
        logRecord(1),
        logRecord(2, 'team-a:ghost'),
        { workerId: 'team-a:api', seq: -1 },
      ])
      expect(res.status).toBe(200)
      expect(res.body.data).toMatchObject({ accepted: 1, dropped: 2 })
      const line = warn.mock.calls
        .map((call) => String(call[0]))
        .find((l) => l.includes('malformed'))
      expect(line).toContain(CELL)
      expect(line).toContain('unknown or missing workerId')
      expect(line).toContain('seq must be a non-negative integer')
    } finally {
      warn.mockRestore()
    }
  })

  it('returns the accepted count when post-commit tail and fast-drain work fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const h = logsHarness({ fastDrainQueryFails: true })
      h.tailHub.subscribe({ workerIds: ['team-a:api'] }, () => {
        throw new Error('subscriber gone')
      })
      const res = await push(h.app, [logRecord(1)])
      expect(res.status).toBe(200)
      expect(res.body.data).toMatchObject({ accepted: 1, dropped: 0, fastDrain: [] })
      const stored = await h.logstore.query({ cellId: CELL, since: Date.now() - 60_000, limit: 10 })
      expect(stored.logs).toHaveLength(1)
      expect(warn.mock.calls.some((call) => String(call[0]).includes('subscriber failed'))).toBe(
        true
      )
      expect(warn.mock.calls.some((call) => String(call[0]).includes('fast-drain'))).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  it('remaps exception stack traces using the version source map', async () => {
    const h = logsHarness({
      sourceMaps: [
        {
          versionId: 'v1',
          workerId: 'team-a:api',
          sha256: 'a'.repeat(64),
          sourceMap: JSON.stringify({
            version: 3,
            file: 'worker.js',
            sources: ['src/foo.ts'],
            names: [],
            mappings: 'AAAA',
          }),
        },
      ],
    })
    const res = await push(h.app, [
      {
        ...logRecord(1),
        level: 'error',
        kind: 'exception',
        invocationId: 'inv-1',
        message: 'TypeError: boom\n    at handler (worker.js:1:5)',
      },
      {
        ...logRecord(2),
        kind: 'outcome',
        invocationId: 'inv-1',
        outcome: 'exception',
        meta: { scriptVersion: 'v1' },
      },
    ])
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ accepted: 2, dropped: 0 })
    const stored = await h.logstore.query({ cellId: CELL, since: Date.now() - 60_000, limit: 10 })
    const exception = stored.logs.find((row) => row.kind === 'exception')
    expect(exception?.message).toBe('TypeError: boom\n    at handler (src/foo.ts:1:1)')
  })

  it('falls back to the active version when the outcome row is missing', async () => {
    const h = logsHarness({
      activeVersions: { 'team-a:api': 'v-active' },
      sourceMaps: [
        {
          versionId: 'v-active',
          workerId: 'team-a:api',
          sha256: 'b'.repeat(64),
          sourceMap: JSON.stringify({
            version: 3,
            file: 'worker.js',
            sources: ['src/active.ts'],
            names: [],
            mappings: 'AAAA',
          }),
        },
      ],
    })
    const res = await push(h.app, [
      {
        ...logRecord(1),
        level: 'error',
        kind: 'exception',
        invocationId: 'inv-2',
        message: 'TypeError: boom\n    at handler (worker.js:1:5)',
      },
    ])
    expect(res.status).toBe(200)
    const stored = await h.logstore.query({ cellId: CELL, since: Date.now() - 60_000, limit: 10 })
    expect(stored.logs[0]?.message).toBe('TypeError: boom\n    at handler (src/active.ts:1:1)')
  })

  it('does not apply another worker source map to a tenant log', async () => {
    const h = logsHarness({
      activeVersions: { 'team-a:api': 'v-shared' },
      sourceMaps: [
        {
          versionId: 'v-shared',
          workerId: 'team-a:other',
          sha256: 'd'.repeat(64),
          sourceMap: JSON.stringify({
            version: 3,
            file: 'worker.js',
            sources: ['src/other.ts'],
            names: [],
            mappings: 'AAAA',
          }),
        },
      ],
    })
    const raw = 'TypeError: boom\n    at handler (worker.js:1:5)'
    const res = await push(h.app, [
      {
        ...logRecord(1),
        level: 'error',
        kind: 'exception',
        invocationId: 'inv-cross',
        message: raw,
      },
    ])
    expect(res.status).toBe(200)
    const stored = await h.logstore.query({ cellId: CELL, since: Date.now() - 60_000, limit: 10 })
    expect(stored.logs[0]?.message).toBe(raw)
  })

  it('stores the raw trace when the source map is corrupt or lookup fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const corrupt = logsHarness({
        activeVersions: { 'team-a:api': 'v-corrupt' },
        sourceMaps: [
          {
            versionId: 'v-corrupt',
            workerId: 'team-a:api',
            sha256: 'c'.repeat(64),
            sourceMap: '{"version":3,"sources":["src/foo.ts"],"mappings":"!!!"}',
          },
        ],
      })
      const raw = 'TypeError: boom\n    at handler (worker.js:1:5)'
      const res = await push(corrupt.app, [
        {
          ...logRecord(1),
          level: 'error',
          kind: 'exception',
          invocationId: 'inv-3',
          message: raw,
        },
      ])
      expect(res.status).toBe(200)
      expect(res.body.data).toMatchObject({ accepted: 1, dropped: 0 })
      const stored = await corrupt.logstore.query({
        cellId: CELL,
        since: Date.now() - 60_000,
        limit: 10,
      })
      expect(stored.logs[0]?.message).toBe(raw)

      const failing = logsHarness({
        activeVersions: { 'team-a:api': 'v-failing' },
        sourceMapQueryFails: true,
      })
      const failed = await push(failing.app, [
        {
          ...logRecord(1),
          level: 'error',
          kind: 'exception',
          invocationId: 'inv-4',
          message: raw,
        },
      ])
      expect(failed.status).toBe(200)
      expect(failed.body.data).toMatchObject({ accepted: 1, dropped: 0 })
      const storedFailing = await failing.logstore.query({
        cellId: CELL,
        since: Date.now() - 60_000,
        limit: 10,
      })
      expect(storedFailing.logs[0]?.message).toBe(raw)
    } finally {
      warn.mockRestore()
    }
  })

  it('keeps a cheap request responsive while a large log ingest is stalled in SQLite', async () => {
    const startedMs = Date.now()
    const dir = mkdtempSync(join(tmpdir(), 'plane-logs-nonblocking-'))
    const logstore = new LogStore(dir, { clientIpMode: 'full', retentionDays: 7, maxBytes: 0 })
    const h = logsHarness({ logstore })
    const blocker = new DatabaseSync(join(dir, `${dayForTs(startedMs)}.db`))
    blocker.exec('begin immediate')
    const releaseBlocker = () => {
      try {
        blocker.exec('rollback')
      } catch {
        // ignore: already rolled back
      }
      try {
        blocker.close()
      } catch {
        // ignore: already closed
      }
    }
    try {
      const records = Array.from({ length: 500 }, (_, i) => ({
        ...logRecord(i + 1),
        tsMs: startedMs,
      }))
      let ingestSettled = false
      const ingest = push(h.app, records).finally(() => {
        ingestSettled = true
      })
      const deadline = Date.now() + 2_000
      while (logstore.ingestWriterStatus().active === 0) {
        if (Date.now() > deadline) throw new Error('log ingest did not reach the writer worker')
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      // An invalid metrics report is a cheap real API request: authentication
      // and schema validation complete before any PostgreSQL or SQLite work.
      const cheap = await h.app.request(`/api/internal/clusters/${CELL}/of/metrics`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      expect(cheap.status).toBe(400)
      expect(ingestSettled).toBe(false)
      releaseBlocker()
      const res = await ingest
      expect(res.status).toBe(200)
      expect(res.body.data).toMatchObject({ accepted: 500, dropped: 0 })
    } finally {
      releaseBlocker()
      await logstore.closeAsync()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
