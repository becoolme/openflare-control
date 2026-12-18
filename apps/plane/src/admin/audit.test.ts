/**
 * The audit-report route (`POST /api/v1/audit-events`) trusts caller-supplied
 * actor identity, so it requires the master bearer token specifically: an
 * admin console session (the master principal) may read the log but must not
 * plant reported rows. The bare app below reproduces the management auth
 * middleware's principal resolution (`Session …` and the master bearer both
 * set `masterPrincipal`) without a database.
 */
import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { describe, expect, it } from 'vitest'
import { registerAudit } from './audit.js'
import type { AdminDeps } from './context.js'

const ADMIN = 'audit-route-admin-token-0123456789'
const SESSION = `ofs_${'a'.repeat(64)}`

interface Insert {
  sql: string
  values: unknown[]
}

function harness() {
  const inserts: Insert[] = []
  const pool = {
    query: async (sql: string, values: unknown[] = []) => {
      inserts.push({ sql, values })
      return { rows: [] }
    },
  }
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('auditPool', pool as never)
    const header = c.req.header('authorization') ?? ''
    if (header.startsWith('Session ') || header === `Bearer ${ADMIN}`) {
      c.set('masterPrincipal', true)
    }
    if (header.startsWith('Session ')) {
      c.set('consoleSession', {
        idHash: 'x',
        kind: 'admin',
        login: 'alice',
        aal: 1,
        pending: false,
        hasFactor: false,
        stepUpAgeSeconds: null,
        enrollmentRequired: false,
        ip: null,
      })
    }
    await next()
  })
  registerAudit(app, { pool, adminToken: ADMIN } as unknown as AdminDeps)
  app.onError((error, c) => {
    if (!(error instanceof OfControlError)) throw error
    return c.json({ error: { code: error.errorCode, message: error.message } }, error.status as 400)
  })
  return { app, inserts }
}

const reportBody = JSON.stringify({
  action: 'console.login.failed',
  outcome: 'failed',
  actorId: 'someone-else',
})

describe('POST /api/v1/audit-events', () => {
  it('rejects an admin console session even though it is the master principal', async () => {
    const { app, inserts } = harness()
    const res = await app.request('/api/v1/audit-events', {
      method: 'POST',
      headers: { authorization: `Session ${SESSION}`, 'content-type': 'application/json' },
      body: reportBody,
    })
    expect(res.status).toBe(403)
    const body = (await res.json()) as { error: { code?: string } }
    expect(body.error.code).toBe('OF_AUDIT_MASTER_ONLY')
    expect(inserts).toEqual([])
  })

  it('accepts the console server master-bearer report', async () => {
    const { app, inserts } = harness()
    const res = await app.request('/api/v1/audit-events', {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
      body: reportBody,
    })
    expect(res.status).toBe(201)
    expect(inserts).toHaveLength(1)
    expect(inserts[0]!.sql).toContain('plane_audit_events')
  })

  it('rejects a wrong bearer token', async () => {
    const { app, inserts } = harness()
    const res = await app.request('/api/v1/audit-events', {
      method: 'POST',
      headers: { authorization: 'Bearer not-the-master-token', 'content-type': 'application/json' },
      body: reportBody,
    })
    expect(res.status).toBe(403)
    expect(inserts).toEqual([])
  })
})

describe('GET /api/v1/audit-events', () => {
  it('still admits an admin console session', async () => {
    const { app } = harness()
    const res = await app.request('/api/v1/audit-events', {
      headers: { authorization: `Session ${SESSION}` },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: { events: unknown[] } }
    expect(body.data.events).toEqual([])
  })

  it('accepts a cursor at the i64 maximum but rejects one above it with a 400', async () => {
    // 9223372036854775807 is the largest Postgres bigint; one more overflows
    // the `id < $n::bigint` cast and used to surface as a 500.
    const { app, inserts } = harness()
    const atMax = await app.request('/api/v1/audit-events?cursor=9223372036854775807', {
      headers: { authorization: `Session ${SESSION}` },
    })
    expect(atMax.status).toBe(200)
    expect(inserts).toHaveLength(1)
    expect(inserts[0]!.values).toContain('9223372036854775807')

    inserts.length = 0
    for (const cursor of ['9223372036854775808', '9999999999999999999']) {
      const res = await app.request(`/api/v1/audit-events?cursor=${cursor}`, {
        headers: { authorization: `Session ${SESSION}` },
      })
      expect(res.status, cursor).toBe(400)
    }
    expect(inserts).toEqual([])
  })

  it('refuses a caller with no master principal', async () => {
    const { app } = harness()
    const res = await app.request('/api/v1/audit-events', {
      headers: { authorization: 'Bearer ofk_0123456789abcdef0123456789abcdef0123456789abcdef' },
    })
    expect(res.status).toBe(403)
  })
})
