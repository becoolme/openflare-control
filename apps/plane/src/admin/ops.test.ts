/**
 * The generic `POST /api/v1/cells/:cellId/cell-ops` endpoint used to mint ops
 * without the team/submitter columns every per-resource op insert records.
 * Pin the durable attribution here without a database.
 */
import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { describe, expect, it } from 'vitest'
import type { AdminDeps } from './context.js'
import { registerOps } from './ops.js'

const CELL = 'cell-1'
const BASE = `/api/v1/cells/${CELL}`

type Query = { sql: string; values: unknown[] }

function harness(workerTeam: string | null, withApiKey = true) {
  const queries: Query[] = []
  const pool = {
    query: async (sql: string, values: unknown[] = []) => {
      queries.push({ sql, values })
      const normalized = sql.toLowerCase()
      if (normalized.includes('from plane_workers')) {
        return workerTeam === null
          ? { rows: [], rowCount: 0 }
          : { rows: [{ team_id: workerTeam }], rowCount: 1 }
      }
      if (normalized.includes('select seq from plane_cell_ops')) {
        return { rows: [{ seq: 7 }], rowCount: 1 }
      }
      if (normalized.includes('insert into plane_cell_ops')) {
        return { rows: [], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    },
  }
  const app = new Hono()
  app.use('*', async (c, next) => {
    if (withApiKey) {
      c.set('apiKey', {
        id: 'key-1',
        label: 'deploy key',
        scopes: ['*'],
        createdAt: null,
        expiresAt: null,
        lastUsedAt: null,
      } as never)
    }
    await next()
  })
  app.onError((error, c) => {
    if (!(error instanceof OfControlError)) throw error
    return c.json({ error: { code: error.errorCode, message: error.message } }, error.status as 400)
  })
  registerOps(app, { pool } as unknown as AdminDeps)
  return { app, queries }
}

async function post(app: Hono, body: unknown) {
  const res = await app.request(`${BASE}/cell-ops`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

function cellOpInsert(queries: Query[]): Query {
  const insert = queries.find((query) =>
    query.sql.toLowerCase().includes('insert into plane_cell_ops')
  )
  expect(insert).toBeDefined()
  return insert!
}

describe('generic cell-ops attribution', () => {
  it("records the target worker's team and the authenticated submitter", async () => {
    const { app, queries } = harness('team-a')
    const res = await post(app, {
      kind: 'WF_GET',
      workerId: 'team-a:hello',
      resourceKey: 'wf-1',
      payload: { workflow: 'hello', instanceId: 'i-1' },
    })
    expect(res.status).toBe(201)
    const insert = cellOpInsert(queries)
    for (const column of ['team_id', 'submitter_kind', 'submitter_id', 'submitter_label']) {
      expect(insert.sql).toContain(column)
    }
    expect(insert.values.slice(7)).toEqual(['team-a', 'api_key', 'key-1', 'deploy key'])
  })

  it('records a null team and the submitter when no workerId is supplied', async () => {
    const { app, queries } = harness('team-a')
    const res = await post(app, { kind: 'CRON_RUN', payload: { scheduleId: 'five' } })
    expect(res.status).toBe(201)
    const insert = cellOpInsert(queries)
    expect(insert.values.slice(7)).toEqual([null, 'api_key', 'key-1', 'deploy key'])
  })

  it('does not accept the server-built DO failover fence kind', async () => {
    const { app, queries } = harness('team-a')
    const res = await post(app, {
      kind: 'DO_FAILOVER_FENCE',
      workerId: 'team-a:hello',
      payload: {
        workerId: 'team-a:hello',
        className: 'Counter',
        expectEpoch: 1,
        reservedFor: 'cell-b',
      },
    })
    expect(res.status).toBe(400)
    expect(
      queries.some((query) => query.sql.toLowerCase().includes('insert into plane_cell_ops'))
    ).toBe(false)
  })

  it('rejects an unresolved workerId without minting an op row', async () => {
    const { app, queries } = harness(null)
    const res = await post(app, {
      kind: 'WF_GET',
      workerId: 'team-a:gone',
      payload: { workflow: 'hello' },
    })
    expect(res.status).toBe(404)
    expect(
      queries.some((query) => query.sql.toLowerCase().includes('insert into plane_cell_ops'))
    ).toBe(false)
  })
})
