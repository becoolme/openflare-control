/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Cell report e2e: the runtime's periodic report is ingested over the internal
 * channel and every console stats/instance surface reads it back. The wire
 * fixture is the vendored runtime contract, so this test also proves the two
 * sides agree on the shape.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import type { BundleStore } from 'openflare-control'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'cell-report-token'
const TEST_SECRETS_CIPHER = createSecretsCipher('test-secrets-cipher-key-0001')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('cell report e2e', () => {
  let pool: Pool
  let store: ReturnType<typeof createPlaneStore>
  let app: ReturnType<typeof createApp>
  const metricsStore = testMetricsStore()
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `report-${suffix}`
  const provisionCellToken = async (cellId: string) => {
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cellId]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cellId, createHash('sha256').update(TOKEN).digest('hex')]
    )
  }
  /** Tests backdate report samples before the Worker row exists; ownership is
   * checked against the placement history at the sample time, so move the
   * open placement back to cover them. */
  const backdatePlacement = async (
    workerId: string,
    cellId: string,
    placedAt: Date | '-infinity'
  ) => {
    await pool.query(
      'update plane_worker_placements set removed_at=now() where worker_id=$1 and removed_at is null',
      [workerId]
    )
    await pool.query(
      'insert into plane_worker_placements (worker_id, cell_id, placed_at) values ($1,$2,$3)',
      [workerId, cellId, placedAt]
    )
  }
  const team = `team-${suffix}`
  const worker = 'w'
  const workerId = `${team}:${worker}`
  const base = `/api/v1/cells/${cell}`
  const auth = { authorization: `Bearer ${TOKEN}` }
  const json = { ...auth, 'content-type': 'application/json' }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    store = createPlaneStore(pool)
    app = createApp({
      store,
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: TEST_SECRETS_CIPHER,
      signing: resolvePlaneSigningKey('cell-report-signing-secret-0123456789abcdef'),
      metrics: metricsStore,
      activationAckTimeoutMs: 0,
    })
    await provisionCellToken(cell)
  })
  afterAll(async () => {
    await pool.end()
  })

  async function call(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = json
  ): Promise<any> {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function fixtureReport(): Promise<any> {
    const raw = await readFile(
      new URL('../../../packages/control/test/fixtures/cell-report.json', import.meta.url),
      'utf8'
    )
    const report = JSON.parse(raw)
    const now = Date.now()
    report.cellId = cell
    report.sampledAtMs = now
    report.windowMs = 30_000
    report.pods[0].podId = 'pod-0'
    report.pods[0].workers[0].workerId = workerId
    report.pods[0].tenants[0].tenantId = team
    report.pods[0].tenants[0].doStorage[0].workerId = workerId
    report.resources.sampledAtMs = now
    const d1Key = Object.keys(report.resources.d1)[0]!
    report.resources.d1[databaseId] = report.resources.d1[d1Key]
    delete report.resources.d1[d1Key]
    const minute = Math.floor(now / 60_000) * 60_000
    report.resources.d1[databaseId].queryShapes = {
      captureEnabled: true,
      enabledUntilMs: now + 180_000,
      intervalMs: 60_000,
      buckets: [
        {
          bucketStartMs: minute,
          complete: false,
          // Bucket-level overflow count deliberately nonzero with two shapes
          // present: the API must report it once per bucket, never multiplied
          // by the bucket's shape count.
          droppedShapes: 5,
          shapes: [
            {
              shape: 'SELECT * FROM t WHERE id IN (?)',
              source: 'console',
              count: 2,
              errors: 0,
              rowsRead: 8,
              rowsWritten: 0,
              totalSeconds: 0.006,
              maxSeconds: 0.004,
              lastSeenMs: now,
              latencyBuckets: [
                { le: 0.005, count: 2 },
                { le: 0.05, count: 2 },
              ],
            },
            {
              shape: 'INSERT INTO t VALUES (?)',
              source: 'migration',
              count: 3,
              errors: 0,
              rowsRead: 0,
              rowsWritten: 3,
              totalSeconds: 0.002,
              maxSeconds: 0.001,
              lastSeenMs: now,
              latencyBuckets: [{ le: 0.005, count: 3 }],
            },
          ],
        },
      ],
    }
    const queueKey = Object.keys(report.resources.queues)[0]!
    report.resources.queues[queueId] = report.resources.queues[queueKey]
    delete report.resources.queues[queueKey]
    report.resources.workflows[workerId] = {
      OrderWorkflow: report.resources.workflows['team-001:api'].order,
    }
    report.resources.durableObjects[workerId] = {
      MyDO: report.resources.durableObjects['team-001:api'].Counter,
    }
    return report
  }

  let databaseId = ''
  let queueId = ''
  let bucket = ''

  it('ingests the report and serves real metrics + resources + instances', async () => {
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'E2E' })).status).toBe(201)
    expect((await call('POST', `${base}/workers`, { teamId: team, name: worker })).status).toBe(201)

    // Version: DO class declared, queue consumer bound.
    const queue = await call('POST', `${base}/queues`, {
      teamId: team,
      name: 'jobs',
      deliveryDelaySeconds: 5,
    })
    expect(queue.status).toBe(201)
    queueId = queue.body.data.queue.queue_id
    // The cell has acked with its inventory; null capabilities fail closed
    // (#911), so the queue-consumer and D1 versions need the reported bits.
    await store.recordCellCapabilities(cell, { cron: true, assets: true, queue: true, d1: true })
    const bundleA = new TextEncoder().encode('report-a')
    const bundleB = new TextEncoder().encode('report-b')
    const digestA = createHash('sha256').update(bundleA).digest('hex')
    const digestB = createHash('sha256').update(bundleB).digest('hex')
    for (const [digest, body] of [
      [digestA, bundleA],
      [digestB, bundleB],
    ] as const) {
      expect(
        (
          await app.request(`/api/v1/cells/${cell}/bundles/${digest}`, {
            method: 'PUT',
            headers: auth,
            body,
          })
        ).status
      ).toBe(201)
    }
    const version = await call('POST', `${base}/teams/${team}/workers/${worker}/versions`, {
      versionId: `report-${suffix}`,
      bundleSha256: digestA,
      bundleBytes: bundleA.byteLength,
      vars: {},
      queueConsumers: [{ queueId, queueName: 'jobs', maxBatchSize: 10 }],
      exportedClassNames: ['MyDO'],
    })
    expect(version.status).toBe(201)
    expect(
      (
        await call(
          'POST',
          `${base}/teams/${team}/workers/${worker}/versions/report-${suffix}/activate`,
          {}
        )
      ).status
    ).toBe(202)
    // An inactive version must not inflate the queue consumer count.
    expect(
      (
        await call('POST', `${base}/teams/${team}/workers/${worker}/versions`, {
          versionId: `inactive-${suffix}`,
          bundleSha256: digestB,
          bundleBytes: bundleB.byteLength,
          vars: {},
          queueConsumers: [{ queueId, queueName: 'jobs', maxBatchSize: 10 }],
          exportedClassNames: ['MyDO'],
        })
      ).status
    ).toBe(201)

    const d1 = await call('POST', `${base}/d1/databases`, { teamId: team, name: 'main' })
    expect(d1.status).toBe(201)
    databaseId = d1.body.data.database.database_id
    // Bind the database in the active version so the insights toggle must
    // propagate through signed desired state (not a side channel).
    expect(
      (
        await call('POST', `${base}/teams/${team}/workers/${worker}/versions`, {
          versionId: `insights-${suffix}`,
          bundleSha256: digestA,
          bundleBytes: bundleA.byteLength,
          vars: {},
          bindings: [{ type: 'D1', name: 'DB', resourceId: databaseId }],
          queueConsumers: [{ queueId, queueName: 'jobs', maxBatchSize: 10 }],
          exportedClassNames: ['MyDO'],
        })
      ).status
    ).toBe(201)
    expect(
      (
        await call(
          'POST',
          `${base}/teams/${team}/workers/${worker}/versions/insights-${suffix}/activate`,
          {}
        )
      ).status
    ).toBe(202)
    // A pending migration is real control-plane state (not in the report).
    expect(
      (
        await call('POST', `${base}/d1/databases/${databaseId}/migrations`, {
          migrations: [{ name: '0001_init', sql: 'create table t(a text)' }],
        })
      ).status
    ).toBe(202)
    await store.recordCellCapabilities(cell, {
      cron: true,
      assets: true,
      workflows: true,
      workflowsCrossWorker: true,
    })
    const wf = await call('POST', `${base}/teams/${team}/workers/${worker}/workflows`, {
      name: 'OrderWorkflow',
      className: 'OrderWorkflow',
    })
    expect(wf.status).toBe(201)
    const r2 = await call('POST', `${base}/r2/buckets`, {
      teamId: team,
      bucketName: `b-${suffix}`,
    })
    expect(r2.status).toBe(201)
    bucket = r2.body.data.bucket.bucket_name
    await pool.query(`update plane_cells set capabilities=$1 where cell_id=$2`, [
      { r2: true },
      cell,
    ])

    // Wire validation: auth, cell binding, schema.
    expect((await call('POST', `/api/internal/clusters/${cell}/of/metrics`, {}, {})).status).toBe(
      401
    )
    const report = await fixtureReport()
    const crossCell = { ...report, cellId: 'someone-else' }
    expect(
      (await call('POST', `/api/internal/clusters/${cell}/of/metrics`, crossCell)).status
    ).toBe(403)
    expect(
      (
        await call('POST', `/api/internal/clusters/${cell}/of/metrics`, {
          ...report,
          schemaVersion: 2,
        })
      ).status
    ).toBe(400)
    const ingested = await call('POST', `/api/internal/clusters/${cell}/of/metrics`, report)
    expect(ingested.status).toBe(200)
    expect(ingested.body.data).toMatchObject({ stored: true, duplicate: false, pods: 1 })
    // A retried push is idempotent: same (cell, sampledAt) never double-counts.
    const retried = await call('POST', `/api/internal/clusters/${cell}/of/metrics`, report)
    expect(retried.status).toBe(200)
    expect(retried.body.data).toMatchObject({ stored: false, duplicate: true })
    // Billing CPU lands once in Postgres; metrics never touch the legacy tables.
    const cpuRows = await pool.query(
      'select cpu_ms from plane_team_cpu_usage where team_id=$1 and cell_id=$2',
      [team, cell]
    )
    expect(cpuRows.rows.map((r) => Number(r.cpu_ms))).toEqual([250])
    for (const table of ['plane_cell_metrics', 'plane_resource_history']) {
      const { rows } = await pool.query(
        `select count(*)::int as n from ${table} where cell_id=$1`,
        [cell]
      )
      expect(rows[0].n).toBe(0)
    }
    const snapshot = await pool.query(
      'select sampled_at,payload from plane_cell_resources where cell_id=$1',
      [cell]
    )
    expect(snapshot.rows[0]?.sampled_at.getTime()).toBe(report.resources.sampledAtMs)
    expect(Object.keys(snapshot.rows[0]?.payload.d1)).toEqual([databaseId])
    expect(metricsStore.latestTs('worker', { cell, worker_id: workerId })).toBe(report.sampledAtMs)

    // Query Insights buckets are ingested once and retried upserts do not double-count.
    const shapeRows = await pool.query(
      `select count(*)::int as n, max(count)::int as max_count
         from plane_d1_query_shape_buckets where cell_id=$1 and database_id=$2`,
      [cell, databaseId]
    )
    expect(shapeRows.rows[0]).toMatchObject({ n: 2, max_count: 3 })
    const beforeToggle = await call('GET', `${base}/d1/databases/${databaseId}/insights?window=1h`)
    expect(beforeToggle.status).toBe(200)
    expect(beforeToggle.body.data.enabled).toBe(false)
    expect(beforeToggle.body.data.queries).toEqual([
      expect.objectContaining({
        shape: 'SELECT * FROM t WHERE id IN (?)',
        source: 'console',
        count: 2,
        rowsRead: 8,
        avgDurationMs: 3,
        p99Ms: 4,
      }),
      expect.objectContaining({
        shape: 'INSERT INTO t VALUES (?)',
        source: 'migration',
        count: 3,
        rowsWritten: 3,
      }),
    ])
    expect(beforeToggle.body.data.partial).toBe(true)
    // Bucket-level overflow is counted once per bucket, not once per shape.
    expect(beforeToggle.body.data.droppedStatements).toBe(5)
    expect(beforeToggle.body.data.approximate).toBe(true)
    const toggle = await call('PUT', `${base}/d1/databases/${databaseId}/insights/settings`, {
      enabled: true,
    })
    expect(toggle.status).toBe(200)
    expect(toggle.body.data.enabled).toBe(true)
    const publication = await pool.query(
      'select envelope from plane_publications where cell_id=$1 order by revision desc limit 1',
      [cell]
    )
    const payloadText = JSON.stringify(publication.rows[0]?.envelope?.payload ?? {})
    expect(payloadText).toContain('"queryInsights":true')
    expect(payloadText).toContain(databaseId)
    const afterToggle = await call(
      'GET',
      `${base}/d1/databases/${databaseId}/insights?window=1h&source=console&sort=rows_read`
    )
    expect(afterToggle.body.data.enabled).toBe(true)
    expect(afterToggle.body.data.queries).toHaveLength(1)
    const filteredOut = await call(
      'GET',
      `${base}/d1/databases/${databaseId}/insights?window=1h&source=worker`
    )
    expect(filteredOut.body.data.queries).toEqual([])
    for (const sort of ['duration', 'rows_read', 'count', 'rows_written']) {
      const sorted = await call(
        'GET',
        `${base}/d1/databases/${databaseId}/insights?window=24h&sort=${sort}`
      )
      expect(sorted.status).toBe(200)
      expect(sorted.body.data.queries).toHaveLength(2)
    }

    // Cell metrics: deltas + CPU + cold starts + latency.
    const metrics = await call('GET', `${base}/metrics`)
    expect(metrics.status).toBe(200)
    expect(metrics.body.data).toMatchObject({
      source: 'runtime',
      requests: 10,
      errors: 1,
      serverErrors: 1,
      cpuMs: 250,
      coldStarts: 0,
      launches: { ready: 1, failed: 0 },
      durationCount: 10,
    })
    expect(metrics.body.data.latency.p50).toBe(50)
    expect(metrics.body.data.latency.p99).toBe(500)
    expect(metrics.body.data.workers).toEqual([
      {
        workerId,
        requests: 10,
        errors: 1,
        serverErrors: 1,
        exceptions: 0,
        requestBytes: 120,
        responseBytes: 2048,
        inflight: 0,
        latency: { p50: 50, p99: 500 },
      },
    ])

    // Worker metrics: request/latency real, CPU explicitly null.
    const workerMetrics = await call('GET', `${base}/teams/${team}/workers/${worker}/metrics`)
    expect(workerMetrics.body.data.requests).toBe(10)
    expect(workerMetrics.body.data.cpuMs).toBeNull()
    expect(workerMetrics.body.data.coldStarts).toBeNull()
    expect(workerMetrics.body.data.note).toContain('not currently attributed')
    expect(workerMetrics.body.data.latency.p99).toBe(500)
    // Freshness: the fixture report's window is the observed cadence.
    expect(workerMetrics.body.data.sampleIntervalMs).toBe(30_000)
    expect(Date.parse(workerMetrics.body.data.sampledAt)).toBe(report.sampledAtMs)
    expect(Date.parse(workerMetrics.body.data.nextExpectedSampleAt)).toBe(
      report.sampledAtMs + 30_000
    )

    // An out-of-order older report must never regress the resource snapshot.
    const staleReport = await fixtureReport()
    staleReport.sampledAtMs = report.sampledAtMs - 10_000
    staleReport.resources.sampledAtMs = staleReport.sampledAtMs
    staleReport.resources.d1[databaseId].sizeBytes = 1
    expect(
      (await call('POST', `/api/internal/clusters/${cell}/of/metrics`, staleReport)).status
    ).toBe(200)
    const stillFresh = await call('GET', `${base}/d1/databases/${databaseId}/stats`)
    expect(stillFresh.body.data.sizeBytes).toBe(16384)

    // D1: real size/tables from the report + pending migration from the ledger.
    const d1Stats = await call('GET', `${base}/d1/databases/${databaseId}/stats`)
    expect(d1Stats.body.data).toMatchObject({
      sizeBytes: 16384,
      pageCount: 4,
      tableCount: 1,
      tables: ['t'],
      pendingMigrations: 1,
    })
    expect(d1Stats.body.data.sampledAt).toBeTruthy()

    // Queue: backlog/visible/dead from the data plane.
    const qStats = await call('GET', `${base}/queues/${queueId}/stats`)
    expect(qStats.body.data).toMatchObject({
      backlog: 1,
      backlogBytes: 2,
      visible: 1,
      inFlight: 0,
      delayed: 0,
      deadLetterDepth: 0,
      consumers: 1,
    })
    expect(qStats.body.data.oldestMessageAgeMs).toBeGreaterThanOrEqual(0)
    // Queue gauges ride the same 30s cell report as the metrics above.
    expect(qStats.body.data.sampledAt).toBe(new Date(report.sampledAtMs).toISOString())
    expect(qStats.body.data.sampleIntervalMs).toBe(30_000)
    expect(qStats.body.data.nextExpectedSampleAt).toBe(
      new Date(report.sampledAtMs + 30_000).toISOString()
    )

    // Workflow: instance count/storage real; per-state counters stay null.
    const wfStats = await call(
      'GET',
      `${base}/teams/${team}/workers/${worker}/workflows/OrderWorkflow/stats`
    )
    expect(wfStats.body.data).toMatchObject({
      instances: 1,
      storageBytes: 4096,
      truncated: false,
      runningInstances: null,
    })

    // DO: declared/bindings + instances/storage real.
    expect(
      (
        await call('POST', `${base}/teams/${team}/workers/${worker}/durable-object-classes`, {
          className: 'MyDO',
        })
      ).status
    ).toBe(201)
    const doStats = await call('GET', `${base}/durable-objects/MyDO/stats`)
    expect(doStats.body.data).toMatchObject({
      workers: 1,
      instances: 1,
      storageBytes: 8192,
      activeInstances: null,
      declarations: [{ workerId, active: true }],
      bindingRefs: [],
    })
    // A paused Worker's class stays readable (flagged inactive) instead of 404ing.
    await pool.query(`update plane_workers set status='SUSPENDED' where id=$1`, [workerId])
    const pausedStats = await call('GET', `${base}/durable-objects/MyDO/stats`)
    expect(pausedStats.status).toBe(200)
    expect(pausedStats.body.data.declarations).toEqual([{ workerId, active: false }])
    expect((await call('GET', `${base}/durable-objects/MyDO/instances`)).status).toBe(200)
    await pool.query(`update plane_workers set status='ACTIVE' where id=$1`, [workerId])

    // Binding refs only list same-team Workers: another team binding the
    // class never leaks its worker id or binding name, and the count matches.
    const otherTeam = `other-${suffix}`
    const binders = [
      { id: `${team}:binder`, team, name: 'binder', binding: 'COUNTER' },
      { id: `${otherTeam}:spy`, team: otherTeam, name: 'spy', binding: 'SECRET_NAME' },
    ]
    for (const b of binders) {
      await pool.query(
        `insert into plane_workers (id, team_id, cluster_id, name, active_version_id)
         values ($1,$2,$3,$4,$5)`,
        [b.id, b.team, cell, b.name, `v-${b.name}-${suffix}`]
      )
      await pool.query(
        `insert into plane_versions (version_id, worker_id, bundle_sha256, bindings_fingerprint, status, row)
         values ($1,$2,'sha','fp','ACTIVE',$3)`,
        [
          `v-${b.name}-${suffix}`,
          b.id,
          { bindings: [{ type: 'DO', name: b.binding, resourceId: `${workerId}:MyDO` }] },
        ]
      )
    }
    const boundStats = (await call('GET', `${base}/durable-objects/MyDO/stats`)).body.data
    expect(boundStats.bindingRefs).toEqual([
      { workerId: `${team}:binder`, name: 'COUNTER', classWorkerId: workerId },
    ])
    expect(boundStats.bindings).toBe(1)
    expect(JSON.stringify(boundStats)).not.toContain('SECRET_NAME')

    // Unpinned history still resolves to the single ACTIVE declaration when
    // a paused Worker declares the same class name; it stays 409 once both are active.
    await pool.query(
      `insert into plane_do_classes (worker_id, class_name, unique_key) values ($1,'MyDO',$2)`,
      [`${team}:binder`, `uk-binder-${suffix}`]
    )
    await pool.query(`update plane_workers set status='SUSPENDED' where id=$1`, [`${team}:binder`])
    expect((await call('GET', `${base}/durable-objects/MyDO/stats?history=1h`)).status).toBe(200)
    await pool.query(`update plane_workers set status='ACTIVE' where id=$1`, [`${team}:binder`])
    expect((await call('GET', `${base}/durable-objects/MyDO/stats?history=1h`)).status).toBe(409)
    await pool.query('delete from plane_workers where id = any($1::text[])', [
      binders.map((b) => b.id),
    ])

    // Instance listings are now live (no 501).
    const wfInstances = await call('GET', `${base}/workflows/OrderWorkflow/instances`)
    expect(wfInstances.status).toBe(200)
    expect(wfInstances.body.data.instances).toEqual([{ id: 'a'.repeat(64), bytes: 4096, workerId }])
    expect(wfInstances.body.data.total).toBe(1)
    const doInstances = await call('GET', `${base}/durable-objects/MyDO/instances`)
    expect(doInstances.status).toBe(200)
    expect(doInstances.body.data.instances).toEqual([{ id: 'b'.repeat(64), bytes: 8192, workerId }])
    expect(doInstances.body.data.storageBytes).toBe(8192)

    // Unknown resources still fail closed.
    expect((await call('GET', `${base}/workflows/Nope/instances`)).status).toBe(404)
    expect((await call('GET', `${base}/durable-objects/Nope/instances`)).status).toBe(404)

    // Additive upgraded-runtime facts replace legacy nulls; the old report
    // above still proves rolling compatibility. Counters remain resource scoped.
    const upgraded = await fixtureReport()
    upgraded.sampledAtMs = Math.max(Date.now(), report.sampledAtMs + 1)
    upgraded.resources.sampledAtMs = upgraded.sampledAtMs
    upgraded.resources.queues[queueId].delivered = 7
    upgraded.resources.workflows[workerId].OrderWorkflow.workflowStates = {
      running: 1,
      waiting: 1,
      completed: 1,
      errored: 1,
    }
    // A transport-truncated list still carries complete collected counts.
    upgraded.resources.workflows[workerId].OrderWorkflow.instanceCount = 4
    upgraded.resources.workflows[workerId].OrderWorkflow.truncated = true
    upgraded.resources.durableObjects[workerId].MyDO.activeInstances = 1
    expect((await call('POST', `/api/internal/clusters/${cell}/of/metrics`, upgraded)).status).toBe(
      200
    )
    expect((await call('GET', `${base}/queues/${queueId}/stats`)).body.data.delivered).toBe(7)
    expect(
      (await call('GET', `${base}/teams/${team}/workers/${worker}/workflows/OrderWorkflow/stats`))
        .body.data
    ).toMatchObject({
      runningInstances: 1,
      waitingInstances: 1,
      completedInstances: 1,
      erroredInstances: 1,
    })
    expect(
      (await call('GET', `${base}/durable-objects/MyDO/stats`)).body.data.activeInstances
    ).toBe(1)

    // R2 stats: the API enqueues R2_STATS; ack it while the request waits.
    const waiting = call('GET', `${base}/r2/buckets/${bucket}/stats?waitMs=5000`)
    let op: any = null
    for (let i = 0; i < 40 && !op; i++) {
      await sleep(50)
      const found = await pool.query(
        `select id, seq from plane_cell_ops
          where cell_id=$1 and kind='R2_STATS' and status='PENDING'
          order by seq desc limit 1`,
        [cell]
      )
      op = found.rows[0] ?? null
    }
    expect(op).toBeTruthy()
    expect(
      (
        await call('POST', `/api/internal/clusters/${cell}/of/cell-ops/ack`, {
          acks: [
            {
              seq: Number(op.seq),
              status: 'DONE',
              result: { objects: 3, sizeBytes: 11, truncated: false, sampledAtMs: Date.now() },
            },
          ],
        })
      ).body.data.acked
    ).toBe(1)
    const r2Stats = await waiting
    expect(r2Stats.status).toBe(200)
    expect(r2Stats.body.data).toMatchObject({
      objects: 3,
      sizeBytes: 11,
      truncated: false,
      pending: false,
      error: null,
    })
    expect(r2Stats.body.data.sampledAt).toBeTruthy()

    // A second read hits the cached DONE result without enqueueing.
    const cached = await call('GET', `${base}/r2/buckets/${bucket}/stats?waitMs=0`)
    expect(cached.body.data).toMatchObject({
      objects: 3,
      sizeBytes: 11,
      pending: false,
      stale: false,
    })

    // refresh=1 bypasses a fresh cache and rescans.
    const refreshing = call('GET', `${base}/r2/buckets/${bucket}/stats?refresh=1&waitMs=5000`)
    let refreshOp: any = null
    for (let i = 0; i < 40 && !refreshOp; i++) {
      await sleep(50)
      const found = await pool.query(
        `select id, seq from plane_cell_ops
          where cell_id=$1 and kind='R2_STATS' and status='PENDING'
          order by seq desc limit 1`,
        [cell]
      )
      refreshOp = found.rows[0] ?? null
    }
    expect(refreshOp).toBeTruthy()
    expect(
      (
        await call('POST', `/api/internal/clusters/${cell}/of/cell-ops/ack`, {
          acks: [
            {
              seq: Number(refreshOp.seq),
              status: 'DONE',
              result: { objects: 4, sizeBytes: 15, truncated: false, sampledAtMs: Date.now() },
            },
          ],
        })
      ).body.data.acked
    ).toBe(1)
    const refreshed = await refreshing
    expect(refreshed.body.data).toMatchObject({
      objects: 4,
      sizeBytes: 15,
      pending: false,
      stale: false,
    })

    // A pre-rename physical id cannot be addressed by the current cell. The
    // read reports the migration gap instead of enqueueing a scan that can
    // only fail with "invalid bucket scope".
    const legacyName = `legacy-${suffix}`
    const legacyId = `vrt-${'a'.repeat(26)}`
    await pool.query(
      `insert into plane_r2_buckets (bucket_name,bucket_id,team_id,cluster_id)
       values ($1,$2,$3,$4)`,
      [legacyName, legacyId, team, cell]
    )
    const legacyStats = await call(
      'GET',
      `${base}/r2/buckets/${legacyName}/stats?refresh=1&waitMs=100`
    )
    expect(legacyStats.status).toBe(200)
    expect(legacyStats.body.data).toMatchObject({
      objects: null,
      sizeBytes: null,
      pending: false,
    })
    expect(legacyStats.body.data.error).toContain('not supported by this cell runtime')
    const { rows: legacyOps } = await pool.query(
      "select count(*)::int as n from plane_cell_ops where resource_key=$1 and kind='R2_STATS'",
      [legacyId]
    )
    expect(legacyOps[0].n).toBe(0)

    // Class A/B counters are a 24h window, not all-time.
    await pool.query(
      `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, status, created_at)
       values
         ($1,$3,'',$4,'R2_PUT','{}','DONE', now() - interval '2 days'),
         ($2,$3,'',$4,'R2_PUT','{}','DONE', now())`,
      [`r2-old-${suffix}`, `r2-new-${suffix}`, cell, r2.body.data.bucket.bucket_id]
    )
    const withOps = await call('GET', `${base}/r2/buckets/${bucket}/stats?waitMs=0`)
    expect(withOps.body.data.classAOps).toBe(1)
  })

  it('serves scoped gauge history with source timestamps, missing intervals and idempotent retries', async () => {
    const now = Date.now()
    const slot = Math.floor(now / 300_000) * 300_000 - 600_000
    const firstMs = slot + 1_000
    const latestMs = slot + 10_000
    const source = await fixtureReport()
    const otherTeam = 'qh-' + suffix
    await call('POST', '/api/v1/teams', { teamId: otherTeam, name: otherTeam })
    const other = await call('POST', base + '/queues', { teamId: otherTeam, name: 'jobs' })
    expect(other.status).toBe(201)
    const otherId = other.body.data.queue.queue_id
    const earlier = new Date(slot - 300_000)
    await pool.query('update plane_queues set created_at=$1 where queue_id=any($2)', [
      earlier,
      [queueId, otherId],
    ])
    await pool.query('update plane_d1_databases set created_at=$1 where database_id=$2', [
      earlier,
      databaseId,
    ])
    await pool.query('update plane_do_classes set created_at=$1 where worker_id=$2', [
      earlier,
      workerId,
    ])
    const target = 'execute-' + suffix
    await call('POST', base + '/workers', { teamId: team, name: target })
    const executionWorker = team + ':' + target
    await backdatePlacement(workerId, cell, earlier)
    await backdatePlacement(executionWorker, cell, earlier)
    await pool.query(
      'update plane_workflows set created_at=$1,service_worker_id=$3 where worker_id=$2',
      [earlier, workerId, executionWorker]
    )
    const ingest = async (ms: number, backlog: number) => {
      const resources = structuredClone(source.resources)
      resources.sampledAtMs = ms
      resources.queues[otherId] = { ...resources.queues[queueId], backlog: 843 }
      Object.assign(resources.queues[queueId], {
        backlog,
        delayed: -1,
        oldestMessageTimestampMs: ms - 123,
      })
      resources.workflows = {
        [executionWorker]: {
          OrderWorkflow: {
            ...resources.workflows[workerId].OrderWorkflow,
            sampledAtMs: ms - 12,
            truncated: true,
          },
        },
      }
      resources.durableObjects[workerId].MyDO.sampledAtMs = ms - 42
      // Per-window DO usage (becoolme/openflare#525 wire shape).
      resources.durableObjects[workerId].MyDO.usage = {
        rowsRead: 812,
        rowsWritten: 26,
        kvRowsReadEstimated: 120,
        kvRowsWrittenEstimated: 40,
        deleteAllCalls: 1,
        requests: { http: 40, rpc: 12, alarm: 2, wsUpgrade: 1, wsMessagesIn: 3 },
        activeSeconds: 12.5,
        complete: ms !== latestMs,
      }
      const res = await call('POST', `/api/internal/clusters/${cell}/of/metrics`, {
        ...source,
        sampledAtMs: ms,
        pods: [],
        resources,
      })
      expect(res.status).toBe(200)
      return res.body.data
    }
    await ingest(firstMs, 1)
    await ingest(latestMs, 0)
    await ingest(firstMs + 5, 999)
    expect((await ingest(latestMs, 999)).duplicate).toBe(true)
    async function history(path: string, period = '1h') {
      const res = await call(
        'GET',
        base + path + (path.includes('?') ? '&' : '?') + 'history=' + period
      )
      expect(res.status).toBe(200)
      return res.body.data.points as {
        startMs: number
        sampledAtMs: number | null
        values: Record<string, number | null> | null
        partial: boolean | null
      }[]
    }
    const queues = await history('/queues/' + queueId + '/stats')
    expect(queues.find((p) => p.startMs === slot)).toMatchObject({
      sampledAtMs: latestMs,
      values: { backlog: 0, delayed: null, oldestMessageAgeMs: 123 },
    })
    expect(
      queues.some((p) => p.values === null && p.sampledAtMs === null && p.partial === null)
    ).toBe(true)
    expect(
      (await history('/queues/' + otherId + '/stats')).find((p) => p.startMs === slot)?.values
        ?.backlog
    ).toBe(843)
    expect(
      (await history('/d1/databases/' + databaseId + '/stats')).find((p) => p.startMs === slot)
        ?.values
    ).toEqual({ sizeBytes: 16384, pageCount: 4, pageSize: 4096, tableCount: 1, indexCount: 0 })
    expect(
      (await history('/durable-objects/MyDO/stats?workerId=' + encodeURIComponent(workerId))).find(
        (p) => p.startMs === slot
      )
    ).toMatchObject({
      sampledAtMs: latestMs - 42,
      // Gauges read the newest sample; usage counters sum the slot's three
      // distinct windows, and the deduped retry adds nothing.
      values: {
        instances: 1,
        storageBytes: 8192,
        doRowsRead: 3 * 812,
        doRowsWritten: 3 * 26,
        doKvRowsReadEstimated: 3 * 120,
        doKvRowsWrittenEstimated: 3 * 40,
        doDeleteAllCalls: 3,
        doRequestsHttp: 3 * 40,
        doRequestsRpc: 3 * 12,
        doRequestsAlarm: 3 * 2,
        doRequestsWsUpgrade: 3,
        doWsMessagesIn: 3 * 3,
        doActiveSeconds: 3 * 12.5,
        doUsageIncomplete: 1,
      },
    })
    expect(
      (
        await history('/teams/' + team + '/workers/' + worker + '/workflows/OrderWorkflow/stats')
      ).find((p) => p.startMs === slot)
    ).toMatchObject({
      sampledAtMs: latestMs - 12,
      partial: true,
      values: { instances: 1, storageBytes: 4096 },
    })
    expect((await call('GET', base + '/queues/' + queueId + '/stats?history=bogus')).status).toBe(
      400
    )
    const countScans = async () =>
      (
        await pool.query(
          "select count(*) from plane_cell_ops where cell_id=$1 and kind='R2_STATS'",
          [cell]
        )
      ).rows[0].count
    const before = await countScans()
    const scans = await history('/r2/buckets/' + bucket + '/stats', '7d')
    expect(scans.filter((p) => p.values).at(-1)?.values).toEqual({ objects: 4, sizeBytes: 15 })
    expect(await countScans()).toBe(before)
    await pool.query('update plane_queues set created_at=now() where queue_id=$1', [queueId])
    expect((await history('/queues/' + queueId + '/stats')).every((p) => p.values === null)).toBe(
      true
    )
  })

  it('drops a report naming a foreign tenant, worker and database', async () => {
    const other = 'forged-' + suffix
    await provisionCellToken(other)
    const forged = await fixtureReport()
    forged.cellId = other
    forged.sampledAtMs = Date.now()
    forged.resources.sampledAtMs = forged.sampledAtMs
    const res = await call('POST', `/api/internal/clusters/${other}/of/metrics`, forged)
    expect(res.status).toBe(200)
    // Everything the report names belongs to `cell`, except the fixture's own
    // legacy ids, so nothing survives (queues are not identity-checked here).
    expect(res.body.data.dropped).toEqual({
      workers: 1,
      tenants: 1,
      doStorage: 0,
      d1: 1,
      durableObjects: 2,
      workflows: 2,
      containers: 0,
    })
    // No billing row and no query-shape bucket is attributed to the intruder.
    const cpu = await pool.query(
      'select 1 from plane_team_cpu_usage where team_id=$1 and cell_id=$2',
      [team, other]
    )
    expect(cpu.rows).toHaveLength(0)
    const shapes = await pool.query('select 1 from plane_d1_query_shape_buckets where cell_id=$1', [
      other,
    ])
    expect(shapes.rows).toHaveLength(0)
  })

  it('merges latency histograms across pods and UTC windows without mixing teams or inferring missing samples', async () => {
    const other = 'latency-' + suffix
    await provisionCellToken(other)
    // The report may only name Workers the receiving cell hosts: give `other`
    // its own Worker of the same team instead of reusing the one in `cell`.
    const otherName = 'latency'
    const otherWorker = `${team}:${otherName}`
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [otherWorker, team, other, otherName]
    )
    const report = await fixtureReport()
    const raw = report.pods[0]
    const minute = 60_000
    const start = Math.floor(Date.now() / minute) * minute - 5 * minute
    // The latency read clamps to the team's creation time, so the backdated
    // reports need a team that predates them.
    await pool.query('update plane_teams set created_at=$2 where team_id=$1', [
      team,
      new Date(start - minute),
    ])
    await backdatePlacement(otherWorker, other, new Date(start - minute))
    const hist = (count: number, sumSeconds: number, bounds: number[][]) => ({
      count,
      sumSeconds,
      buckets: bounds.map(([le, n]) => ({ le, count: n })),
    })
    const makePod = (
      podId: string,
      id: string,
      requestDuration: ReturnType<typeof hist>,
      inflight = 1
    ) => ({
      ...raw,
      podId,
      workers: [
        {
          ...raw.workers[0],
          workerId: id,
          requests: requestDuration.count,
          inflight,
          requestDuration,
        },
      ],
    })
    const push = async (offset: number, pods: unknown[]) => {
      const res = await call('POST', `/api/internal/clusters/${other}/of/metrics`, {
        schemaVersion: 1,
        cellId: other,
        sampledAtMs: start + offset,
        windowMs: 30000,
        pods,
      })
      expect(res.status).toBe(200)
      return res.body.data
    }
    const first = [
      makePod(
        'a',
        otherWorker,
        hist(8, 0.08, [
          [0.002, 2],
          [0.01, 8],
          [0.1, 8],
        ])
      ),
      makePod(
        'b',
        otherWorker,
        hist(2, 0.4, [
          [0.01, 0],
          [0.1, 0],
        ])
      ),
      makePod('z', 'foreign:' + worker, hist(900, 900, [[1, 900]])),
    ]
    await push(1000, first)
    expect((await push(1000, first)).duplicate).toBe(true)
    await push(500, [makePod('older', otherWorker, hist(0, 0, []), 0)])
    await push(minute + 1, [makePod('a', otherWorker, hist(0, 0, []), 0)])
    await push(2 * minute + 5, [makePod('a', otherWorker, hist(1, 0.5, []), 0)])
    const prefix = '/api/v1/cells/' + other + '/teams/' + team + '/workers/' + otherName
    const query = await call('GET', prefix + '/usage/series?windowMs=3600000&metric=latency')
    expect(query.status).toBe(200)
    expect(query.body.data).toMatchObject({ source: 'runtime', stepMs: minute })
    const point = (ms: number) =>
      query.body.data.points.find((p: { startMs: number }) => p.startMs === ms)
    expect(point(start)).toMatchObject({
      sampledAtMs: start + 1000,
      count: 10,
      meanMs: 48,
      p50Ms: 10,
      p99Ms: null,
      largestBoundMs: 100,
    })
    expect(point(start + minute)).toMatchObject({
      count: 0,
      meanMs: null,
      p99Ms: null,
      sampledAtMs: start + minute + 1,
    })
    expect(point(start + 2 * minute)).toMatchObject({
      count: 1,
      meanMs: 500,
      p50Ms: null,
      largestBoundMs: null,
    })
    expect(point(start + 3 * minute)).toMatchObject({
      count: null,
      meanMs: null,
      p99Ms: null,
      sampledAtMs: null,
    })
    expect((await call('GET', prefix + '/usage/series?metric=invalid')).status).toBe(400)
    const agg = (await call('GET', prefix + '/metrics?windowMs=3600000')).body.data
    expect(agg).toMatchObject({
      requests: 11,
      // Gauges come from the newest report: pod b last reported in-flight
      // work two reports ago, and the store keeps no per-pod state.
      inflight: 0,
      durationCount: 11,
      latency: { p50: null, p99: null },
    })
    expect(agg.workers).toHaveLength(1)
  })

  it('includes the newest report after more than ten thousand samples in one window', async () => {
    const other = 'busy-lat-' + suffix
    await provisionCellToken(other)
    const busyName = 'busy'
    const busyWorker = `${team}:${busyName}`
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [busyWorker, team, other, busyName]
    )
    const r = await fixtureReport()
    r.pods[0].workers[0].workerId = busyWorker
    r.pods[0].tenants[0].doStorage = []
    const now = Date.now()
    const start = now - 10020
    const samples = Array.from({ length: 10001 }, (_, n) => ({
      kind: 'counter' as const,
      ts: start + n,
      value: 0,
    }))
    metricsStore.write(
      'cell',
      samples.map((p) => ({ ...p, metric: 'wakes_ok', labels: { cell: other } }))
    )
    metricsStore.write(
      'worker',
      samples.map((p) => ({
        ...p,
        metric: 'requests',
        labels: { cell: other, worker_id: busyWorker },
      }))
    )
    expect(
      (
        await call('POST', `/api/internal/clusters/${other}/of/metrics`, {
          schemaVersion: 1,
          cellId: other,
          sampledAtMs: now,
          windowMs: 30_000,
          pods: r.pods,
        })
      ).status
    ).toBe(200)
    const response = await call('GET', '/api/v1/cells/' + other + '/metrics?windowMs=3600000')
    expect(response.status).toBe(200)
    expect(response.body.data).toMatchObject({
      requests: 10,
      durationCount: 10,
      lastEventAt: new Date(now).toISOString(),
    })
  })
  it('reports an idle cell with pod-less reports as runtime zeros', async () => {
    const other = `idle-${suffix}`
    await provisionCellToken(other)
    const now = Date.now()
    for (const sampledAtMs of [now - 60_000, now - 30_000]) {
      const pushed = await call('POST', `/api/internal/clusters/${other}/of/metrics`, {
        schemaVersion: 1,
        cellId: other,
        sampledAtMs,
        windowMs: 30_000,
        pods: [],
      })
      expect(pushed.status).toBe(200)
    }
    const metrics = await call('GET', `/api/v1/cells/${other}/metrics`)
    expect(metrics.status).toBe(200)
    expect(metrics.body.data).toMatchObject({
      source: 'runtime',
      requests: 0,
      errors: 0,
      cpuMs: 0,
      coldStarts: 0,
      launches: { ready: 0, failed: 0 },
      hibernatedTenants: null,
      workers: [],
      lastEventAt: new Date(now - 30_000).toISOString(),
    })
  })
  it('falls back to logs before the first report arrives', async () => {
    const other = `logs-${suffix}`
    const logTeam = `logs-team-${suffix}`
    const logWorker = `${logTeam}:w`
    expect((await call('POST', '/api/v1/cells', { cellId: other })).status).toBe(201)
    await provisionCellToken(other)
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [logTeam, logTeam])
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [logWorker, logTeam, other, 'w']
    )
    await call('POST', `/api/internal/clusters/${other}/of/logs`, {
      podId: 'p',
      bootId: 'b',
      records: [
        { seq: 1, workerId: logWorker, tsMs: Date.now(), kind: 'request', outcome: 'ok' },
        { seq: 2, workerId: logWorker, tsMs: Date.now(), kind: 'request', outcome: 'exception' },
      ],
    })
    const metrics = await call('GET', `/api/v1/cells/${other}/metrics`)
    expect(metrics.body.data).toMatchObject({
      source: 'logs',
      requests: 2,
      errors: 1,
      cpuMs: null,
      coldStarts: null,
      // Logs have no sampling cadence: freshness is the newest log only.
      sampleIntervalMs: null,
      nextExpectedSampleAt: null,
    })
    expect(metrics.body.data.sampledAt).toBe(metrics.body.data.lastEventAt)
    expect(Number.isFinite(Date.parse(metrics.body.data.sampledAt))).toBe(true)
    expect((await call('DELETE', `/api/v1/cells/${other}`)).status).toBe(200)
  })

  it('strips team labels and tenant usage the reporting cell does not own', async () => {
    const scopedCell = `scope-${suffix}`
    const victim = `victim-${suffix}`
    const ctrId = `ctr-${suffix}`
    const scopedWorker = `${team}:scope-${suffix}`
    const victimWorker = `${victim}:late-${suffix}`
    const emptyHistogram = { count: 0, sumSeconds: 0, buckets: [] }
    await provisionCellToken(scopedCell)
    await pool.query(
      'insert into plane_teams (team_id, name) values ($1,$2) on conflict do nothing',
      [team, team]
    )
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [victim, victim])
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [scopedWorker, team, scopedCell, 'scope']
    )
    await backdatePlacement(scopedWorker, scopedCell, '-infinity')
    // The victim Worker is currently assigned to this cell, but its placement
    // starts now and therefore cannot cover the longer report window below.
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [victimWorker, victim, scopedCell, 'late']
    )
    await pool.query(`insert into plane_projects (project_id, team_id, name) values ($1,$2,$3)`, [
      `prj_${suffix}`,
      team,
      'metrics-fixture',
    ])
    await pool.query(
      `insert into plane_project_environments (environment_id, project_id, name) values ($1,$2,$3)`,
      [`env_${suffix}`, `prj_${suffix}`, 'production']
    )
    await pool.query(
      `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name)
       values ($1,$2,$3,$4,$5)`,
      [ctrId, team, scopedCell, `env_${suffix}`, 'fixture']
    )
    try {
      const sampledAtMs = Date.now()
      const report = {
        schemaVersion: 1,
        cellId: scopedCell,
        sampledAtMs,
        windowMs: 300_000,
        pods: [
          {
            podId: 'pod-scope',
            bootId: 'boot-scope',
            windowMs: 300_000,
            firstSample: false,
            reset: false,
            workers: [
              {
                workerId: scopedWorker,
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
              { tenantId: team, cpuSeconds: 0.25, memoryRssBytes: 1024, doStorage: [] },
              { tenantId: victim, cpuSeconds: 42, memoryRssBytes: 1024, doStorage: [] },
            ],
            launches: { ready: 0, failed: 0 },
            wakes: { ok: 0, failed: 0 },
            wakeSeconds: emptyHistogram,
          },
        ],
        containers: [
          {
            containerId: ctrId,
            teamId: victim,
            instance: 'i-1',
            sampledAtMs,
            cpuSeconds: 3,
          },
          {
            containerId: 'ctr-never-existed',
            teamId: victim,
            instance: 'i-2',
            sampledAtMs,
            cpuSeconds: 3,
          },
        ],
      }
      const ingested = await call('POST', `/api/internal/clusters/${scopedCell}/of/metrics`, report)
      expect(ingested.status).toBe(200)
      expect(ingested.body.data.stored).toBe(true)
      expect(ingested.body.data.dropped).toEqual({
        workers: 0,
        tenants: 1,
        doStorage: 0,
        d1: 0,
        durableObjects: 0,
        workflows: 0,
        containers: 1,
      })

      expect(metricsStore.latestTs('tenant', { cell: scopedCell, tenant_id: victim })).toBeNull()
      expect(metricsStore.latestTs('tenant', { cell: scopedCell, tenant_id: team })).toBe(
        sampledAtMs
      )
      expect(
        metricsStore.latestTs('container', {
          cell: scopedCell,
          container_id: ctrId,
          team_id: victim,
        })
      ).toBeNull()
      expect(
        metricsStore.latestTs('container', { cell: scopedCell, container_id: ctrId, team_id: team })
      ).toBe(sampledAtMs)
      expect(
        metricsStore.latestTs('container', { cell: scopedCell, container_id: 'ctr-never-existed' })
      ).toBeNull()
      const billing = await pool.query(
        'select count(*)::int as n from plane_team_cpu_usage where team_id=$1 and cell_id=$2',
        [victim, scopedCell]
      )
      expect(billing.rows[0].n).toBe(0)
    } finally {
      await pool.query('delete from plane_containers where container_id=$1', [ctrId])
      await pool.query('delete from plane_projects where project_id=$1', [`prj_${suffix}`])
      await pool.query('delete from plane_workers where id=any($1::text[])', [
        [scopedWorker, victimWorker],
      ])
      await pool.query('delete from plane_teams where team_id=$1', [victim])
    }
  })
})
