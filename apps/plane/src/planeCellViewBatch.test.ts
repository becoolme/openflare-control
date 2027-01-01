import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool, type PoolClient } from 'pg'
import { buildPlaneCellView } from './planeCellView.js'
import { applySchema } from './applySchema.js'
import type { Row } from './storeRows.js'

const versionRow = (jsonVars: Record<string, unknown> | null = null): Row =>
  ({
    tag: '',
    bundleSha256: 'd'.repeat(64),
    compatibilityDate: '2024-01-01',
    compatibilityFlags: [],
    crons: [],
    bindings: [],
    jsonVars,
    quotas: { cpuMs: 50, memoryMb: 128, subrequests: 50, outboundConnections: 16 },
  }) as unknown as Row

const workerRow = (
  id: string,
  jsonVars: Record<string, unknown> | null = null,
  capabilities: Record<string, unknown> = {}
): Row => ({
  id,
  team_id: 'team',
  name: id.split(':')[1],
  active_version_id: `v-${id}`,
  environment_id: null,
  kv_binding_routes: {},
  r2_binding_routes: {},
  capabilities,
  version_created_at: new Date('2025-01-01T00:00:00Z'),
  version_row: versionRow(jsonVars),
})

type Call = { sql: string; params: unknown[] }

/**
 * Fake client that emulates just enough of Postgres for buildPlaneCellView:
 * table-shaped replies, with `worker_id = any($1)` honoured by filtering the
 * fixture rows on the array parameter.
 */
function fakeClient(fixtures: {
  workers: Row[]
  hostnames?: Row[]
  workflows?: Row[]
  doClasses?: Row[]
}): { client: PoolClient; calls: Call[] } {
  const calls: Call[] = []
  const byWorkerParam = (rows: Row[] | undefined, params: unknown[]): Row[] => {
    const ids = params[0]
    if (!Array.isArray(ids)) return []
    return (rows ?? []).filter((row) => ids.includes(String(row.worker_id)))
  }
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params })
      let rows: Row[] = []
      if (sql.includes('from plane_workers w join plane_cells')) rows = fixtures.workers
      else if (sql.includes('from plane_hostnames'))
        rows = byWorkerParam(fixtures.hostnames, params)
      else if (sql.includes('from plane_workflows'))
        rows = byWorkerParam(fixtures.workflows, params)
      else if (sql.includes('from plane_do_classes'))
        rows = byWorkerParam(fixtures.doClasses, params)
      return { rows }
    },
  } as unknown as PoolClient
  return { client, calls }
}

const workflowRow = (workerId: string, name: string): Row => ({
  worker_id: workerId,
  name,
  binding: name.toUpperCase(),
  class_name: `${name}Class`,
  unique_key: `${workerId}:${name}`,
  limits_steps: null,
  service_worker_id: null,
  success_retention_ms: null,
  error_retention_ms: null,
  concurrency_limit: null,
  admission_mode: null,
  queue_depth_limit: null,
})

describe('buildPlaneCellView batched lookups', () => {
  it('fetches hostnames, workflows and DO classes set-based and groups them per worker', async () => {
    const { client, calls } = fakeClient({
      workers: [workerRow('team:w1'), workerRow('team:w2'), workerRow('team:w3')],
      // Deliberately interleaved across workers: grouping must key on
      // worker_id, not on result position.
      hostnames: [
        { worker_id: 'team:w2', hostname: 'c.example.com' },
        { worker_id: 'team:w1', hostname: 'a.example.com' },
        { worker_id: 'team:w1', hostname: 'b.example.com' },
        { worker_id: 'team:other', hostname: 'outsider.example.com' },
      ],
      workflows: [workflowRow('team:w2', 'zeta'), workflowRow('team:w1', 'alpha')],
      doClasses: [
        {
          worker_id: 'team:w1',
          class_name: 'Counter',
          unique_key: 'k1',
          enable_sql: true,
          transfer_from_worker_id: null,
        },
        {
          worker_id: 'team:w3',
          class_name: 'Session',
          unique_key: 'k3',
          enable_sql: false,
          transfer_from_worker_id: 'team:w1',
        },
      ],
    })

    const view = await buildPlaneCellView(client, 'cell-1')

    expect(view.map((worker) => worker.workerId)).toEqual(['team:w1', 'team:w2', 'team:w3'])
    expect(view[0]?.hostnames).toEqual(['a.example.com', 'b.example.com'])
    expect(view[1]?.hostnames).toEqual(['c.example.com'])
    expect(view[2]?.hostnames).toEqual([])
    expect(view[0]?.workflows?.map((workflow) => workflow.name)).toEqual(['alpha'])
    expect(view[1]?.workflows?.map((workflow) => workflow.name)).toEqual(['zeta'])
    expect(view[2]?.workflows).toEqual([])
    expect(view[0]?.durableObjectClasses?.map((cls) => cls.className)).toEqual(['Counter'])
    expect(view[0]?.durableObjectClasses?.[0]?.enableSql).toBe(true)
    expect(view[2]?.durableObjectClasses?.[0]).toMatchObject({
      className: 'Session',
      transferFromWorkerId: 'team:w1',
    })

    // One outer query, the two env-key queries, D1 writers, container
    // targets, the cell-wide mTLS certificate revision lookup, then exactly
    // one batched query per dependent table (inbound TCP routes included) —
    // the count does not grow with the number of workers in the cell.
    expect(calls).toHaveLength(11)
    const mtls = calls.filter((call) => call.sql.includes('from plane_mtls_certificates'))
    expect(mtls).toHaveLength(1)
    // Keyed by the view's worker ids, so a worker arriving through a move
    // brings its team's certificates along with it.
    expect(mtls[0]!.sql).toContain('id = any($1::text[])')
    expect(mtls[0]!.params[0]).toEqual(['team:w1', 'team:w2', 'team:w3'])
    const batched = calls.filter((call) =>
      /plane_(hostnames|workflows|do_classes|worker_tcp_routes)/.test(call.sql)
    )
    expect(batched).toHaveLength(4)
    for (const call of batched) {
      expect(call.sql).toContain('worker_id = any($1::text[])')
      expect(call.params[0]).toEqual(['team:w1', 'team:w2', 'team:w3'])
    }
    // The gradual-deployment member lookup is batched the same way: one
    // lateral jsonb expansion keyed by the cell's worker ids.
    const splitLookups = calls.filter((call) => call.sql.includes('jsonb_array_elements'))
    expect(splitLookups).toHaveLength(1)
    expect(splitLookups[0]!.sql).toContain('w.id = any($1::text[])')
    expect(splitLookups[0]!.params[0]).toEqual(['team:w1', 'team:w2', 'team:w3'])
    expect(calls.some((call) => /where worker_id=\$1/.test(call.sql))).toBe(false)
  })

  it('issues the same number of queries for a single-worker cell', async () => {
    const { client, calls } = fakeClient({
      workers: [workerRow('team:only')],
      hostnames: [{ worker_id: 'team:only', hostname: 'only.example.com' }],
    })

    const view = await buildPlaneCellView(client, 'cell-1')

    expect(view).toHaveLength(1)
    expect(view[0]?.hostnames).toEqual(['only.example.com'])
    expect(calls).toHaveLength(11)
  })

  it('returns an empty view for an empty cell without issuing the batched queries', async () => {
    const { client, calls } = fakeClient({ workers: [] })

    const view = await buildPlaneCellView(client, 'cell-1')

    expect(view).toEqual([])
    expect(calls.some((call) => /plane_(hostnames|workflows|do_classes)/.test(call.sql))).toBe(
      false
    )
  })

  it('fails closed on queued workflow admission fields without the cell capability', async () => {
    const workflow = {
      ...workflowRow('team:w1', 'alpha'),
      admission_mode: 'queue',
      queue_depth_limit: 250,
    }
    const { client } = fakeClient({
      workers: [workerRow('team:w1')],
      workflows: [workflow],
    })
    const error = await buildPlaneCellView(client, 'cell-1').catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      status: 409,
      errorCode: 'OF_CELL_CAPABILITY_MISSING',
    })
    expect((error as Error).message).toContain('workflowsQueueAdmission')

    const supported = fakeClient({
      workers: [workerRow('team:w1', null, { workflowsQueueAdmission: true })],
      workflows: [workflow],
    })
    const view = await buildPlaneCellView(supported.client, 'cell-1')
    expect(view[0]?.workflows?.[0]).toMatchObject({
      name: 'alpha',
      admissionMode: 'queue',
      queueDepthLimit: 250,
    })
  })

  it('still rejects a worker that requires the jsonBindings cell capability', async () => {
    const { client } = fakeClient({
      workers: [workerRow('team:w1', { JSON_VAR: 1 })],
    })

    const error = await buildPlaneCellView(client, 'cell-1').catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      status: 409,
      errorCode: 'OF_CELL_CAPABILITY_MISSING',
    })
  })
})

describe('cell snapshot indexes in schema.sql', () => {
  it('defines a cluster-led workers index and a worker-led hostnames index', async () => {
    const sql = await readFile(new URL('./schema.sql', import.meta.url), 'utf8')
    expect(sql).toMatch(
      /create index if not exists plane_workers_cluster\s+on plane_workers\s*\(cluster_id\)\s+where runtime='OF' and status='ACTIVE'/
    )
    expect(sql).toMatch(
      /create index if not exists plane_hostnames_worker\s+on plane_hostnames\s*\(worker_id\)/
    )
  })
})

const url = process.env.DATABASE_URL
const maybeDb = url ? describe : describe.skip

maybeDb('cell snapshot indexes on a live database', () => {
  let pool: Pool

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await applySchema(pool)
  })
  afterAll(async () => {
    await pool.end()
  })

  it('creates both supporting indexes', async () => {
    const { rows } = await pool.query<{ indexname: string; indexdef: string }>(
      `select indexname, indexdef from pg_indexes
        where tablename in ('plane_workers', 'plane_hostnames')
          and indexname in ('plane_workers_cluster', 'plane_hostnames_worker')`
    )
    expect(rows.map((row) => row.indexname).sort()).toEqual([
      'plane_hostnames_worker',
      'plane_workers_cluster',
    ])
    const hostnames = rows.find((row) => row.indexname === 'plane_hostnames_worker')
    expect(hostnames?.indexdef).toContain('plane_hostnames')
    expect(hostnames?.indexdef).toContain('(worker_id)')
    const workers = rows.find((row) => row.indexname === 'plane_workers_cluster')
    expect(workers?.indexdef).toContain('plane_workers')
    expect(workers?.indexdef).toContain('(cluster_id)')
  })

  it('serves the worker and hostname lookups from those indexes', async () => {
    // enable_seqscan=off proves the indexes are usable for these shapes
    // without depending on table size making a sequential scan cheaper.
    await pool.query('set enable_seqscan=off')
    try {
      const workers = await pool.query<{ 'QUERY PLAN': string }>(
        `explain select id from plane_workers
          where cluster_id=$1 and runtime='OF' and status='ACTIVE'`,
        ['no-such-cell']
      )
      expect(workers.rows.map((row) => row['QUERY PLAN']).join('\n')).toContain(
        'plane_workers_cluster'
      )

      // The view's id set: workers placed on the cell plus workers moving
      // onto it, each side from its own index.
      const viewIds = await pool.query<{ 'QUERY PLAN': string }>(
        `explain select id from plane_workers
          where cluster_id=$1 and runtime='OF' and status='ACTIVE'
         union all
         select worker_id from plane_worker_moves
          where target_cell_id=$1 and state in ('PENDING','TARGET_APPLIED')`,
        ['no-such-cell']
      )
      const viewPlan = viewIds.rows.map((row) => row['QUERY PLAN']).join('\n')
      expect(viewPlan).toContain('plane_workers_cluster')
      // Both active-move partial indexes (`plane_worker_moves_active` and
      // `plane_worker_moves_one_active`) carry the same state predicate and
      // neither keys on target_cell_id, so on near-empty tables the planner's
      // pick between them is arbitrary. Either keeps the scan bounded to
      // active moves; the property under test is that no full scan is used.
      expect(viewPlan).toMatch(/plane_worker_moves_(one_)?active/)

      const hostnames = await pool.query<{ 'QUERY PLAN': string }>(
        `explain select worker_id, hostname from plane_hostnames
          where worker_id = any($1::text[]) and status='VERIFIED' and route_enabled
          order by worker_id, hostname`,
        [['no-such-worker']]
      )
      expect(hostnames.rows.map((row) => row['QUERY PLAN']).join('\n')).toContain(
        'plane_hostnames_worker'
      )
    } finally {
      await pool.query('set enable_seqscan=on')
    }
  })
})
