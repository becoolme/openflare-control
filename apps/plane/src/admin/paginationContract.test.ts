/**
 * Capped management list endpoints must distinguish a complete page from a
 * truncated one. These route tests exercise the response markers without a
 * database by returning `cap + 1` rows from the fake pool.
 */
import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { describe, expect, it } from 'vitest'
import type { AdminDeps } from './context.js'
import { registerOps } from './ops.js'
import { registerKvService } from './services/kv.js'
import { registerR2Service } from './services/r2.js'
import { registerD1Service } from './services/d1.js'
import { registerWorkflowService } from './services/workflows.js'
import { registerAnalyticsService } from './services/analytics.js'
import { registerCacheService } from './services/cache.js'
import { registerBrowserRun } from './browserRun.js'
import { registerStandaloneContainers } from './standaloneContainers.js'
import { registerVolumeBackups } from './volumeBackups.js'
import { registerWorkers } from './workers.js'
import { registerExtensions } from './extensions.js'

type QueryHandler = (sql: string, values: unknown[]) => unknown[] | undefined

function harness(
  register: (app: Hono, deps: AdminDeps) => void,
  handler: QueryHandler,
  extras: Record<string, unknown> = {}
) {
  const queries: { sql: string; values: unknown[] }[] = []
  const pool = {
    query: async (sql: string, values: unknown[] = []) => {
      queries.push({ sql, values })
      const result = handler(sql, values) ?? []
      return { rows: result, rowCount: result.length }
    },
  }
  const deps = {
    pool,
    secrets: { encrypt: (v: string) => v, decrypt: (v: string) => v },
    ...extras,
  } as unknown as AdminDeps
  const app = new Hono()
  register(app, deps)
  app.onError((error, c) => {
    if (!(error instanceof OfControlError)) throw error
    return c.json({ error: { code: error.errorCode, message: error.message } }, error.status as 400)
  })
  return { app, queries, deps }
}

const opRow = (i: number) => ({
  id: `op-${i}`,
  seq: i,
  database_id: null,
  worker_id: null,
  resource_key: null,
  kind: 'KV_PUT',
  payload: {},
  status: 'DONE',
  result: null,
  error: null,
  expires_at: null,
  created_at: '2026-01-01T00:00:00.000Z',
  delivered_at: '2026-01-01T00:00:00.000Z',
})

const rowsOf = (count: number, row: (i: number) => unknown) =>
  Array.from({ length: count }, (_, index) => row(index + 1))

const navRow = (i: number) => {
  const id = `nav-${String(i).padStart(3, '0')}`
  return {
    id,
    display_name: 'Navigation extension',
    manifest: {
      features: [],
      navItems: [{ id: 'home', label: 'Home', path: `/ext/${id}` }],
      ui: { basePath: `/ext/${id}`, baseUrl: `http://127.0.0.1/ext/${id}/` },
    },
  }
}

describe('capped extension navigation carries truncated', () => {
  it('marks navigation truncated only past 200 live rows', async () => {
    for (const [count, expected] of [
      [200, false],
      [201, true],
    ] as const) {
      const { app, queries } = harness(registerExtensions, (sql) =>
        sql.includes('from plane_extensions') ? rowsOf(count, navRow) : undefined
      )
      const res = await app.request('/api/v1/extensions/nav')
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        data: { extensions: Array<{ id: string }>; truncated: boolean }
      }
      expect(body.data.extensions).toHaveLength(200)
      expect(body.data.truncated, `${count} live rows`).toBe(expected)
      expect(body.data.extensions.map((item) => item.id)).not.toContain('nav-201')
      const listQuery = queries.find((q) => q.sql.includes('from plane_extensions'))
      expect(listQuery?.values).toContain(201)
    }
  })
})

describe('capped operation lists carry truncated', () => {
  it('marks cell-ops and d1-ops truncated only past 200 rows', async () => {
    for (const kind of ['cell-ops', 'd1-ops']) {
      for (const [count, expected] of [
        [200, false],
        [201, true],
      ] as const) {
        const { app, queries } = harness(registerOps, (sql) =>
          sql.includes('from plane_cell_ops') || sql.includes('from plane_d1_ops')
            ? rowsOf(count, opRow)
            : undefined
        )
        const res = await app.request(`/api/v1/cells/cell-1/${kind}`)
        expect(res.status).toBe(200)
        const body = (await res.json()) as { data: { ops: unknown[]; truncated: boolean } }
        expect(body.data.ops).toHaveLength(200)
        expect(body.data.truncated, `${kind} with ${count} rows`).toBe(expected)
        const listQuery = queries.find((q) =>
          q.sql.includes(`from plane_${kind.replace('-', '_')}`)
        )
        expect(listQuery?.values).toContain(201)
      }
    }
  })

  it('marks KV and R2 resource operations truncated past 100 rows', async () => {
    const namespaceId = 'a'.repeat(26)
    const kv = harness(registerKvService, (sql) => {
      if (sql.includes('from plane_kv_namespaces')) return [{ physical_id: 'ofkv_1' }]
      if (sql.includes('from plane_cell_ops')) return rowsOf(101, opRow)
      return undefined
    })
    const kvRes = await kv.app.request(`/api/v1/cells/cell-1/kv/namespaces/${namespaceId}/ops`)
    expect(kvRes.status).toBe(200)
    const kvBody = (await kvRes.json()) as { data: { ops: unknown[]; truncated: boolean } }
    expect(kvBody.data.ops).toHaveLength(100)
    expect(kvBody.data.truncated).toBe(true)

    const r2 = harness(registerR2Service, (sql) => {
      if (sql.includes('from plane_r2_buckets')) return [{ bucket_id: 'bucket-1' }]
      if (sql.includes('from plane_cell_ops')) return rowsOf(101, opRow)
      return undefined
    })
    const r2Res = await r2.app.request('/api/v1/cells/cell-1/r2/buckets/my-bucket/ops')
    expect(r2Res.status).toBe(200)
    const r2Body = (await r2Res.json()) as { data: { ops: unknown[]; truncated: boolean } }
    expect(r2Body.data.ops).toHaveLength(100)
    expect(r2Body.data.truncated).toBe(true)
  })

  it('marks D1 database ops, analytics ops, workflow ops and cache purges truncated', async () => {
    const databaseId = 'a'.repeat(26)
    const d1 = harness(registerD1Service, (sql) =>
      sql.includes('from plane_d1_ops') ? rowsOf(101, opRow) : undefined
    )
    const d1Res = await d1.app.request(`/api/v1/cells/cell-1/d1/databases/${databaseId}/ops`)
    expect(d1Res.status).toBe(200)
    const d1Body = (await d1Res.json()) as { data: { ops: unknown[]; truncated: boolean } }
    expect(d1Body.data.ops).toHaveLength(100)
    expect(d1Body.data.truncated).toBe(true)

    const analytics = harness(registerAnalyticsService, (sql) =>
      sql.includes('from plane_cell_ops') ? rowsOf(101, opRow) : undefined
    )
    const aRes = await analytics.app.request('/api/v1/cells/cell-1/analytics/ops')
    expect(aRes.status).toBe(200)
    expect(await aRes.json()).toMatchObject({ data: { truncated: true } })

    const workflows = harness(registerWorkflowService, (sql) =>
      sql.includes('from plane_cell_ops') ? rowsOf(101, opRow) : undefined
    )
    const wRes = await workflows.app.request(
      '/api/v1/cells/cell-1/teams/team-1/workers/worker-1/workflows/wf-1/ops'
    )
    expect(wRes.status).toBe(200)
    expect(await wRes.json()).toMatchObject({ data: { truncated: true } })

    const cache = harness(registerCacheService, (sql) =>
      sql.includes('from plane_cell_ops')
        ? rowsOf(21, (i) => ({ ...opRow(i), payload: { tenantId: 'team-1' } }))
        : undefined
    )
    const cRes = await cache.app.request('/api/v1/cells/cell-1/teams/team-1/cache/purges')
    expect(cRes.status).toBe(200)
    const cBody = (await cRes.json()) as { data: { purges: unknown[]; truncated: boolean } }
    expect(cBody.data.purges).toHaveLength(20)
    expect(cBody.data.truncated).toBe(true)
  })

  it('marks workflow instances, D1 promotions, browser runs and container exec truncated', async () => {
    const databaseId = 'a'.repeat(26)
    const workflowInstances = harness(registerWorkflowService, (sql) => {
      if (sql.includes('from plane_workflows')) return [{ '?column?': 1 }]
      if (sql.includes('from plane_cell_ops')) {
        return rowsOf(101, (i) => ({
          id: `inst-${i}`,
          status: 'running',
          lastSeen: '2026-01-01T00:00:00.000Z',
        }))
      }
      return undefined
    })
    const wiRes = await workflowInstances.app.request(
      '/api/v1/cells/cell-1/teams/team-1/workers/worker-1/workflows/wf-1/instances'
    )
    expect(wiRes.status).toBe(200)
    const wiBody = (await wiRes.json()) as {
      data: { instances: unknown[]; truncated: boolean }
    }
    expect(wiBody.data.instances).toHaveLength(100)
    expect(wiBody.data.truncated).toBe(true)

    const promotions = harness(registerD1Service, (sql) => {
      if (sql.includes('select 1 from plane_d1_databases')) return [{ '?column?': 1 }]
      if (sql.includes('select database_id, writer_epoch')) {
        return [{ database_id: databaseId, writer_epoch: 1, writer_addr: null, writer_lsn: 0 }]
      }
      if (sql.includes("kind='PROMOTE'")) return rowsOf(51, opRow)
      return undefined
    })
    const pRes = await promotions.app.request(
      `/api/v1/cells/cell-1/d1/databases/${databaseId}/promotions`
    )
    expect(pRes.status).toBe(200)
    const pBody = (await pRes.json()) as {
      data: { promotions: unknown[]; truncated: boolean }
    }
    expect(pBody.data.promotions).toHaveLength(50)
    expect(pBody.data.truncated).toBe(true)

    const browser = harness(registerBrowserRun, (sql) => {
      if (sql.includes('from plane_teams')) return [{ '?column?': 1 }]
      if (sql.includes("kind='BROWSER_RUN'")) {
        return rowsOf(51, (i) => ({
          id: `run-${i}`,
          status: 'DONE',
          payload: { action: 'content' },
          result: null,
          error: null,
          expires_at: null,
          created_at: '2026-01-01T00:00:00.000Z',
        }))
      }
      return undefined
    })
    const bRes = await browser.app.request('/api/v1/cells/cell-1/teams/team-1/browser-run/runs')
    expect(bRes.status).toBe(200)
    const bBody = (await bRes.json()) as { data: { runs: unknown[]; truncated: boolean } }
    expect(bBody.data.runs).toHaveLength(50)
    expect(bBody.data.truncated).toBe(true)

    const exec = harness(registerStandaloneContainers, (sql) => {
      if (sql.includes('from plane_containers')) return [{ container_id: 'ctr-1' }]
      if (sql.includes('from plane_container_execs') && sql.includes('order by created_at desc')) {
        return rowsOf(51, (i) => ({
          id: `exec-${i}`,
          op_id: `op-${i}`,
          container_id: 'ctr-1',
          container_name: 'app',
          command: { kind: 'list' },
          replica: null,
          timeout_ms: 1000,
          status: 'DONE',
          error: null,
          created_by: 'admin',
          created_at: '2026-01-01T00:00:00.000Z',
          started_at: null,
          finished_at: null,
        }))
      }
      return undefined
    })
    const eRes = await exec.app.request('/api/v1/cells/cell-1/teams/team-1/containers/app/exec')
    expect(eRes.status).toBe(200)
    const eBody = (await eRes.json()) as { data: { execs: unknown[]; truncated: boolean } }
    expect(eBody.data.execs).toHaveLength(50)
    expect(eBody.data.truncated).toBe(true)
  })
})

describe('capped version and backup lists carry truncated', () => {
  const version = (i: number) => ({
    id: `row-${i}`,
    workerId: 'team-1:worker-1',
    versionId: `v-${i}`,
    bundleSha256: 'a'.repeat(64),
    bundleKey: `workers/v1/bundles/${'a'.repeat(64)}`,
    bundleBytes: 1,
    mainModule: 'index.js',
    modules: [],
    compatibilityDate: '2026-01-01',
    compatibilityFlags: [],
    crons: [],
    tailConsumers: null,
    streamingTailConsumers: null,
    versionMetadata: null,
    jsonVars: null,
    quotas: { cpuMs: 1, memoryMb: 1, subrequests: 1, outboundConnections: 1 },
    varValues: {},
    bindingsFingerprint: 'b'.repeat(32),
    runtimeConfigDigest: null,
    assetsRouting: null,
    assetsRunWorkerFirst: [],
    assetsBasePath: null,
    exportedClassNames: [],
    status: 'UPLOADED',
    statusReason: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    bindings: [],
  })

  it('flags worker version lists only when the page omits a version', async () => {
    const versions = Array.from({ length: 102 }, (_, index) => version(index + 1))
    const pageFor = async (total: number, activeIndex: number) => {
      const subset = versions.slice(0, total)
      const active = subset[activeIndex]!
      const { app } = harness(
        registerWorkers,
        (sql) =>
          sql.includes('from plane_workers')
            ? [
                {
                  id: 'team-1:worker-1',
                  team_id: 'team-1',
                  cluster_id: 'cell-1',
                  name: 'worker-1',
                  runtime: 'OF',
                  status: 'ACTIVE',
                  active_version_id: active.versionId,
                  entrypoint: 'index.js',
                  compatibility_date: '2026-01-01',
                },
              ]
            : undefined,
        {
          store: {
            listVersions: async (
              _workerId: string,
              opts: { limit?: number; alwaysIncludeVersionId?: string | null } = {}
            ) => {
              const listed = subset.slice(0, opts.limit ?? 20)
              if (
                opts.alwaysIncludeVersionId &&
                !listed.some((v) => v.versionId === opts.alwaysIncludeVersionId)
              )
                listed.push(active)
              return listed
            },
            getVersionByVersionId: async () => active,
          },
        }
      )
      const res = await app.request('/api/v1/cells/cell-1/teams/team-1/workers/worker-1/versions')
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        data: { versions: { versionId: string }[]; truncated: boolean }
      }
      return body
    }

    const hundred = await pageFor(100, 99)
    expect(hundred.data.truncated).toBe(false)
    expect(hundred.data.versions).toHaveLength(100)

    // 101 total versions with the active version last: every row fits once the
    // force-included active version is appended, so the page is complete.
    const forcedFull = await pageFor(101, 100)
    expect(forcedFull.data.truncated).toBe(false)
    expect(forcedFull.data.versions).toHaveLength(101)
    expect(forcedFull.data.versions.at(-1)?.versionId).toBe(versions[100]!.versionId)

    // 101 total versions with the active version inside the newest 100 still
    // hide the 101st version.
    const oneHidden = await pageFor(101, 0)
    expect(oneHidden.data.truncated).toBe(true)
    expect(oneHidden.data.versions).toHaveLength(100)

    const many = await pageFor(102, 101)
    expect(many.data.truncated).toBe(true)
    expect(many.data.versions).toHaveLength(101)
    expect(many.data.versions.at(-1)?.versionId).toBe(versions[101]!.versionId)
  })

  it('flags the worker detail embedded version list past 50 rows', async () => {
    const versions = Array.from({ length: 52 }, (_, index) => version(index + 1))
    const active = versions.at(-1)!
    const { app } = harness(
      registerWorkers,
      (sql) => {
        if (sql.includes('from plane_workers')) {
          return [
            {
              id: 'team-1:worker-1',
              team_id: 'team-1',
              cluster_id: 'cell-1',
              name: 'worker-1',
              runtime: 'OF',
              status: 'ACTIVE',
              active_version_id: active.versionId,
              entrypoint: 'index.js',
              compatibility_date: '2026-01-01',
            },
          ]
        }
        return []
      },
      {
        store: {
          listVersions: async (
            _workerId: string,
            opts: { limit?: number; alwaysIncludeVersionId?: string | null } = {}
          ) => {
            const listed = versions.slice(0, opts.limit ?? 20)
            if (
              opts.alwaysIncludeVersionId &&
              !listed.some((v) => v.versionId === opts.alwaysIncludeVersionId)
            )
              listed.push(active)
            return listed
          },
          getVersionByVersionId: async () => active,
        },
      }
    )
    const res = await app.request('/api/v1/cells/cell-1/teams/team-1/workers/worker-1')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      data: { versions: { versionId: string }[]; versionsTruncated: boolean }
    }
    expect(body.data.versionsTruncated).toBe(true)
    expect(body.data.versions).toHaveLength(51)
    expect(body.data.versions.at(-1)?.versionId).toBe(active.versionId)
  })

  it('marks staged restore history truncated past 100 rows', async () => {
    const restoreRow = (i: number) => ({
      id: `vres_${i.toString(16)}`,
      backup_id: 'vbk_1',
      volume_id: 'vol_pg',
      team_id: 'team-1',
      source_cell_id: 'cell-1',
      target_cell_id: 'cell-1',
      container_id: 'ctr-1',
      volume_name: 'pgdata',
      container_name: 'pg',
      status: 'READY',
      destination_id: 'dest1',
      object_key: 'ofb/1',
      bytes: 1,
      sha256: 'a'.repeat(64),
      payload_kind: 'volume-tar',
      validation: 'volume-shape',
      apply_mode: 'swap-existing',
      recipient_public_key: `age1${'q'.repeat(58)}`,
      pre_restore_grace_days: 7,
      prepare_op_id: 'op-1',
      apply_op_id: null,
      stage_id: null,
      prepare_result: null,
      apply_result: null,
      confirmed_by: null,
      confirmed_at: null,
      error: null,
      created_at: '2026-01-01T00:00:00.000Z',
    })
    for (const [count, expected] of [
      [100, false],
      [101, true],
    ] as const) {
      const { app } = harness(registerVolumeBackups, (sql) =>
        sql.includes('from plane_volume_restores') ? rowsOf(count, restoreRow) : undefined
      )
      const res = await app.request('/api/v1/backups/volumes/vol_pg/restores')
      expect(res.status).toBe(200)
      const body = (await res.json()) as { data: { restores: unknown[]; truncated: boolean } }
      expect(body.data.restores).toHaveLength(100)
      expect(body.data.truncated, `restores with ${count} rows`).toBe(expected)
    }
  })
})
