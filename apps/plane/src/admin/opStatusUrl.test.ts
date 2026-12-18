/**
 * Every op-acceptance response (202, plus the generic 201 cell/d1-op
 * submissions) must carry a `statusUrl` a scripting client can poll for the
 * terminal result — the unified `GET /api/v1/cells/{cell}/ops/{opId}` read —
 * without reading console source to discover the path. Also covers the
 * queue-send shape error: a bare `{"body": ...}` POST must fail naming the
 * expected `{"messages":[...]}` envelope, not just `Invalid request: messages`.
 *
 * Uses a fake pool (same pattern as listLimits.test.ts) so the assertions run
 * without a Postgres database.
 */
import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { describe, expect, it } from 'vitest'
import type { AdminDeps } from './context.js'
import { registerOps } from './ops.js'
import { registerCronRun } from './cronRun.js'
import { registerAnalyticsService } from './services/analytics.js'
import { registerCacheService } from './services/cache.js'
import { registerD1Service } from './services/d1.js'
import { registerK2Service } from './services/k2.js'
import { registerKvService } from './services/kv.js'
import { registerQueueService } from './services/queues.js'
import { registerR2Service } from './services/r2.js'
import { registerVectorizeService } from './services/vectorize.js'
import { registerWorkflowService } from './services/workflows.js'

const CELL = 'cell-1'
const TEAM = 'team-a'
const DATABASE_ID = 'a'.repeat(26)
const RESOURCE_ID = 'b'.repeat(26)
const NAMESPACE_ID = 'c'.repeat(26)
const STREAM_ID = 'd'.repeat(32)
const CAPS = {
  analyticsEngine: true,
  cachePurge: true,
  queueHttpPull: true,
  queueHttpDlq: true,
  d1: true,
  d1CellOps: true,
  d1Transfer: true,
  storagePurge: true,
  vectorizePurge: true,
  kv: true,
  r2: true,
}
const QUEUE_ROW = {
  queue_id: RESOURCE_ID,
  team_id: TEAM,
  http_pull: true,
  http_max_retries: 3,
  http_dead_letter_queue: null,
  http_dead_letter_queue_id: null,
  name: 'jobs',
}

type QueryResult = { rows: Record<string, unknown>[]; rowCount: number }

function respond(sql: string, values: unknown[] = []): QueryResult {
  const s = sql.toLowerCase()
  if (s.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }], rowCount: 1 }
  if (s.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }], rowCount: 1 }
  if (s === 'begin' || s === 'commit' || s === 'rollback') return { rows: [], rowCount: 0 }
  if (s.includes('select capabilities from plane_cells')) {
    return { rows: [{ capabilities: CAPS }], rowCount: 1 }
  }
  if (s.includes('select bucket_id from plane_r2_buckets')) {
    return { rows: [{ bucket_id: 'bucket-1' }], rowCount: 1 }
  }
  if (s.includes('select * from plane_r2_buckets')) {
    return {
      rows: [{ bucket_id: 'bucket-1', team_id: TEAM, shared_storage: true, bucket_name: 'bkt' }],
      rowCount: 1,
    }
  }
  if (s.includes('detach_op from plane_r2_mounts')) {
    return { rows: [{ initialized: true, detach_op: null }], rowCount: 1 }
  }
  if (s.includes('from plane_r2_mounts m join')) {
    return { rows: [{ bucket_id: 'bucket-1', team_id: TEAM }], rowCount: 1 }
  }
  if (s.includes('from plane_d1_transfer_artifacts') && s.trim().startsWith('select')) {
    return {
      rows: [{ artifact_id: values[1], sha256: '0'.repeat(64), bytes: 3, op_id: null }],
      rowCount: 1,
    }
  }
  if (s.includes('select database_id, team_id from plane_d1_databases')) {
    return { rows: [{ database_id: values[0], team_id: TEAM }], rowCount: 1 }
  }
  if (s.includes('select 1 from plane_d1_databases')) return { rows: [{}], rowCount: 1 }
  if (s.includes('select * from plane_queues') || s.includes('select team_id from plane_queues')) {
    return { rows: [QUEUE_ROW], rowCount: 1 }
  }
  if (s.includes('from plane_teams')) return { rows: [{ team_id: TEAM }], rowCount: 1 }
  if (s.includes('from plane_workflows')) return { rows: [{}], rowCount: 1 }
  if (s.includes('from plane_k2_streams')) return { rows: [{ team_id: TEAM }], rowCount: 1 }
  if (s.includes('select physical_id,team_id,shared_storage from plane_kv_namespaces')) {
    return {
      rows: [{ physical_id: `ofkv_${NAMESPACE_ID}`, team_id: TEAM, shared_storage: true }],
      rowCount: 1,
    }
  }
  if (s.includes('from plane_vectorize_indexes')) {
    return { rows: [{ index_id: values[0], team_id: TEAM }], rowCount: 1 }
  }
  if (s.includes('select active_version_id from plane_workers')) {
    return { rows: [{ active_version_id: 'version-1' }], rowCount: 1 }
  }
  if (s.includes('returning seq')) return { rows: [{ seq: 42 }], rowCount: 1 }
  if (s.includes('select seq from plane_cell_ops')) return { rows: [{ seq: 42 }], rowCount: 1 }
  if (s.trim().startsWith('select')) return { rows: [], rowCount: 0 }
  return { rows: [], rowCount: 1 }
}

function harness() {
  const client = { query: respond, release: () => {} }
  const pool = { query: respond, connect: async () => client }
  const deps = {
    pool,
    store: { cellCapabilities: async () => CAPS },
    secrets: { encrypt: (value: string) => value, decrypt: (value: string) => value },
  } as unknown as AdminDeps
  const app = new Hono()
  for (const register of [
    registerOps,
    registerD1Service,
    registerKvService,
    registerR2Service,
    registerQueueService,
    registerWorkflowService,
    registerAnalyticsService,
    registerCronRun,
    registerCacheService,
    registerK2Service,
    registerVectorizeService,
  ]) {
    register(app, deps)
  }
  app.onError((error, c) => {
    if (!(error instanceof OfControlError)) throw error
    return c.json(
      { data: null, error: { code: error.errorCode, message: error.message } },
      error.status as 400
    )
  })
  return app
}

async function call(app: Hono, method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

/** The acceptance contract: 202 (or the stated status) whose `statusUrl`
 *  points at the unified op read for exactly the returned op id. */
function expectStatusUrl(
  res: { status: number; body: { data: Record<string, unknown> & { opId: string } } },
  status = 202
) {
  expect(res.status).toBe(status)
  const data = res.body.data
  expect(typeof data.opId).toBe('string')
  expect(data.statusUrl).toBe(`/api/v1/cells/${CELL}/ops/${data.opId}`)
  return data
}

const base = `/api/v1/cells/${CELL}`

describe('op-acceptance responses carry a statusUrl', () => {
  it('D1 query, migrations, promote, time-travel, export and import', async () => {
    const app = harness()
    const db = `${base}/d1/databases/${DATABASE_ID}`
    expectStatusUrl(await call(app, 'POST', `${db}/query`, { sql: 'select 1' }))
    expectStatusUrl(
      await call(app, 'POST', `${db}/migrations`, {
        migrations: [{ name: '0001_init', sql: 'create table t (id integer)' }],
      })
    )
    expectStatusUrl(await call(app, 'POST', `${db}/promote`, {}))
    expectStatusUrl(await call(app, 'POST', `${db}/time-travel`, { atMs: 1_700_000_000_000 }))
    expectStatusUrl(await call(app, 'POST', `${db}/export`, {}))
    expectStatusUrl(await call(app, 'POST', `${db}/import`, { assetId: 'e'.repeat(26) }))
  })

  it('generic d1-ops and cell-ops submissions (201, id + opId + statusUrl)', async () => {
    const app = harness()
    const d1 = expectStatusUrl(
      await call(app, 'POST', `${base}/d1-ops`, {
        databaseId: DATABASE_ID,
        kind: 'EXECUTE',
        payload: { sql: 'select 1' },
      }),
      201
    )
    expect(d1.channel).toBe('d1')
    const cell = expectStatusUrl(
      await call(app, 'POST', `${base}/cell-ops`, {
        kind: 'WF_GET',
        payload: { workflow: 'w', instanceId: 'i-1' },
      }),
      201
    )
    expect(cell.channel).toBe('cell')
    expect(cell.id).toBe(cell.opId)
  })

  it('KV and R2 data ops, R2 backend test / probe / proxy detach', async () => {
    const app = harness()
    expectStatusUrl(
      await call(app, 'POST', `${base}/kv/namespaces/${NAMESPACE_ID}/ops`, {
        kind: 'KV_GET',
        payload: { key: 'k' },
      })
    )
    expectStatusUrl(
      await call(app, 'POST', `${base}/r2/buckets/bkt/ops`, {
        kind: 'R2_LIST',
        payload: { prefix: 'a' },
      })
    )
    expectStatusUrl(
      await call(app, 'POST', `${base}/r2/backend-tests`, {
        teamId: TEAM,
        backend: {
          type: 's3',
          bucket: 'remote-bucket',
          region: 'us-east-1',
          credentials: { accessKeyId: 'ak', secretAccessKey: 'sk' },
        },
      })
    )
    expectStatusUrl(await call(app, 'POST', `${base}/r2/buckets/bkt/probe`, {}))
    expectStatusUrl(await call(app, 'DELETE', `${base}/r2/buckets/bkt`))
  })

  it('queue send, HTTP pull, and the PURGE_PENDING deletes', async () => {
    const app = harness()
    expectStatusUrl(
      await call(app, 'POST', `${base}/queues/${RESOURCE_ID}/messages`, {
        messages: [{ body: 'hello' }],
        idempotencyKey: 'send-1',
      })
    )
    expectStatusUrl(await call(app, 'POST', `${base}/queues/${RESOURCE_ID}/messages/pull`, {}))
    expectStatusUrl(await call(app, 'DELETE', `${base}/queues/${RESOURCE_ID}`))
    expectStatusUrl(await call(app, 'DELETE', `${base}/d1/databases/${DATABASE_ID}`))
    expectStatusUrl(await call(app, 'DELETE', `${base}/k2/streams/${STREAM_ID}`))
    expectStatusUrl(await call(app, 'DELETE', `${base}/kv/namespaces/${NAMESPACE_ID}`))
    expectStatusUrl(await call(app, 'DELETE', `${base}/vectorize/indexes/${RESOURCE_ID}`))
  })

  it('workflow ops, analytics query, cron run, cache purge', async () => {
    const app = harness()
    expectStatusUrl(
      await call(app, 'POST', `${base}/teams/${TEAM}/workers/hello/workflows/order/ops`, {
        kind: 'WF_GET',
        instanceId: 'i-1',
      })
    )
    expectStatusUrl(
      await call(app, 'POST', `${base}/analytics/query`, {
        teamId: TEAM,
        dataset: 'events',
        sql: 'select 1',
      })
    )
    expectStatusUrl(
      await call(app, 'POST', `${base}/teams/${TEAM}/workers/hello/cron/run`, {
        expression: '* * * * *',
      })
    )
    expectStatusUrl(
      await call(app, 'POST', `${base}/teams/${TEAM}/cache/purge`, { workerName: 'hello' })
    )
  })
})

describe('queue-send validation names the expected shape', () => {
  const path = `${base}/queues/${RESOURCE_ID}/messages`

  it('a bare {"body": ...} POST fails naming the messages envelope', async () => {
    const app = harness()
    const res = await call(app, 'POST', path, { body: 'hello' })
    expect(res.status).toBe(400)
    const message = res.body.error.message as string
    expect(message).toContain('messages')
    expect(message).toContain('{"messages":[{"body"')
    expect(message).toContain('idempotencyKey')
  })

  it('a message without a body fails naming messages.0.body and the envelope', async () => {
    const app = harness()
    const res = await call(app, 'POST', path, { messages: [{ delaySecs: 5 }] })
    expect(res.status).toBe(400)
    const message = res.body.error.message as string
    expect(message).toContain('messages.0.body')
    expect(message).toContain('{"messages"')
  })

  it('an empty messages array fails naming the envelope', async () => {
    const app = harness()
    const res = await call(app, 'POST', path, { messages: [] })
    expect(res.status).toBe(400)
    expect(res.body.error.message).toContain('{"messages"')
  })

  it('an unexpected top-level field is named alongside the expected envelope', async () => {
    const app = harness()
    const res = await call(app, 'POST', path, {
      messages: [{ body: 'hello' }],
      message: 'stray',
    })
    expect(res.status).toBe(400)
    const message = res.body.error.message as string
    expect(message).toContain('unexpected field(s): message')
    expect(message).toContain('{"messages"')
  })

  it('an unexpected field inside a message names that field', async () => {
    const app = harness()
    const res = await call(app, 'POST', path, { messages: [{ body: 'hello', bogus: 1 }] })
    expect(res.status).toBe(400)
    const message = res.body.error.message as string
    expect(message).toContain('messages.0')
    expect(message).toContain('unexpected field(s): bogus')
  })

  it('an unrelated field failure keeps the plain field-path error', async () => {
    const app = harness()
    const res = await call(app, 'POST', path, {
      messages: [{ body: 'hello' }],
      idempotencyKey: 'x'.repeat(257),
    })
    expect(res.status).toBe(400)
    expect(res.body.error.message).toBe('Invalid request: idempotencyKey')
  })
})
