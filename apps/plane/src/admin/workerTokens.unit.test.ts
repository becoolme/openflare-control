import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { describe, expect, it } from 'vitest'
import { type AdminDeps } from './context.js'
import { registerLogs } from './logs.js'
import { authorizeWorkerToken, registerWorkerTokens } from './workerTokens.js'

const CELL = 'cell-1'
const TEAM = 'team-a'
const NAME = 'app'
const WORKER_ID = `${TEAM}:${NAME}`
const workerBase = `/api/v1/cells/${CELL}/teams/${TEAM}/workers/${NAME}`

/**
 * Fake pool backing both authorizers under test: the worker-token grant
 * lookup (mutable scopes) and, for the SQL log fallback, the worker
 * existence check plus an empty log page. Unknown workers have no row.
 */
function makeApp(scopes: string[]) {
  const queries: Array<{ sql: string; values: unknown[] }> = []
  const deps = {
    pool: {
      query: async (sql: string, values: unknown[] = []) => {
        queries.push({ sql, values })
        if (sql.includes('plane_worker_tokens')) {
          return {
            rows: [
              {
                id: 'token-1',
                worker_id: WORKER_ID,
                cell_id: CELL,
                team_id: TEAM,
                name: NAME,
                scopes,
              },
            ],
          }
        }
        if (sql.includes('from plane_workers')) return { rows: [{ '?column?': 1 }] }
        if (sql.includes('from plane_logs')) return { rows: [] }
        return { rows: [] }
      },
    },
  } as unknown as AdminDeps
  const app = new Hono()
  app.onError((err, c) =>
    c.json(
      { error: { message: err.message } },
      (err instanceof OfControlError ? err.status : 500) as 400
    )
  )
  app.use('*', async (c, next) => {
    await authorizeWorkerToken(c, deps, 'ofw_test')
    await next()
  })
  registerLogs(app, deps)
  app.get('*', (c) => c.json({ data: { ok: true } }))
  return { app, queries }
}

describe('worker token log scopes', () => {
  it('grants the per-worker logs route under logs:read', async () => {
    const { app, queries } = makeApp(['logs:read'])
    const res = await app.request(`${workerBase}/logs?limit=5&workerId=${TEAM}:forged`)
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ logs: [], hasMore: false })
    // The owner is pinned to the path worker: the forged query workerId must
    // not reach the log query.
    const logQuery = queries.find((q) => q.sql.includes('from plane_logs'))
    expect(logQuery?.values).toContain(WORKER_ID)
    expect(logQuery?.values).not.toContain(`${TEAM}:forged`)
  })

  it('names logs:read when a token without it hits the per-worker logs route', async () => {
    const { app } = makeApp(['metrics:read'])
    const res = await app.request(`${workerBase}/logs`)
    expect(res.status).toBe(403)
    expect(JSON.stringify(await res.json())).toContain('requires logs:read')
  })

  it('grants the cell logs route only narrowed to the token workerId', async () => {
    const { app } = makeApp(['logs:read'])
    const own = await app.request(`/api/v1/cells/${CELL}/logs?workerId=${WORKER_ID}`)
    expect(own.status).toBe(200)

    for (const path of [
      `/api/v1/cells/${CELL}/logs`,
      `/api/v1/cells/${CELL}/logs?workerId=${TEAM}:other`,
      `/api/v1/cells/${CELL}/logs?workerId=${WORKER_ID}&workerId=${TEAM}:other`,
    ]) {
      const res = await app.request(path)
      expect(res.status, path).toBe(403)
      const bodyText = JSON.stringify(await res.json())
      expect(bodyText).toContain('logs:read')
      expect(bodyText).toContain(`workerId=${WORKER_ID}`)
    }
  })

  it('still grants metrics and observability logs under their own scopes only', async () => {
    const { app: metrics } = makeApp(['metrics:read'])
    expect((await metrics.request(`${workerBase}/metrics`)).status).toBe(200)
    const metricsOnLogs = await metrics.request(`${workerBase}/logs`)
    expect(metricsOnLogs.status).toBe(403)

    const { app: logs } = makeApp(['logs:read'])
    expect((await logs.request('/api/v1/observability/logs')).status).toBe(200)
    const logsOnMetrics = await logs.request(`${workerBase}/metrics`)
    expect(logsOnMetrics.status).toBe(403)
    expect(JSON.stringify(await logsOnMetrics.json())).toContain('requires metrics:read')
  })

  it('refuses routes no worker-token scope grants', async () => {
    const { app } = makeApp(['logs:read', 'metrics:read', 'code:deploy'])
    const res = await app.request(workerBase)
    expect(res.status).toBe(403)
    expect(JSON.stringify(await res.json())).toContain('no worker-token scope grants this route')
  })
})

describe('worker token inventory route', () => {
  it('bounds the list query explicitly', async () => {
    const queries: Array<{ sql: string; values: unknown[] }> = []
    const deps = {
      adminToken: 'worker-tokens-admin',
      pool: {
        query: async (sql: string, values: unknown[] = []) => {
          queries.push({ sql, values })
          if (sql.includes('from plane_workers'))
            return { rows: [{ active_version_id: 'v1' }], rowCount: 1 }
          if (sql.includes('from plane_worker_tokens')) return { rows: [], rowCount: 0 }
          return { rows: [], rowCount: 0 }
        },
      },
    } as unknown as AdminDeps
    const app = new Hono()
    app.onError((err, c) =>
      c.json(
        { error: { message: err.message } },
        (err instanceof OfControlError ? err.status : 500) as 400
      )
    )
    registerWorkerTokens(app, deps)
    const res = await app.request(`${workerBase}/api-tokens`, {
      headers: { authorization: 'Bearer worker-tokens-admin' },
    })
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ tokens: [] })
    const list = queries.find((q) => q.sql.includes('from plane_worker_tokens'))
    expect(list?.sql).toMatch(/order by created_at desc,id limit \d+/)
  })
})
