import { Hono } from 'hono'
import type { Pool } from 'pg'
import { describe, expect, it } from 'vitest'
import {
  REDACTED,
  auditHint,
  auditMiddleware,
  deriveAuditAction,
  recordAudit,
  sanitizeDetails,
} from './audit.js'
import { csvCell } from './admin/audit.js'

const SECRET = 'ofk_' + 'a'.repeat(48)

/** Captures inserts; answers credential lookups with no rows. */
function fakePool() {
  const inserts: unknown[][] = []
  const pool = {
    async query(text: string, values?: unknown[]) {
      if (text.includes('insert into plane_audit_events')) inserts.push(values ?? [])
      return { rows: [], rowCount: 0 }
    },
  }
  const events = () =>
    inserts.map((v) => ({
      actorKind: v[0],
      actorId: v[1],
      teamId: v[2],
      action: v[3],
      resourceKind: v[4],
      resourceId: v[5],
      outcome: v[6],
      requestId: v[7],
      sourceIp: v[8],
      details: JSON.parse(String(v[9])) as Record<string, unknown>,
    }))
  return { pool: pool as unknown as Pool, events }
}

describe('sanitizeDetails', () => {
  it('redacts credential keys and credential-shaped values, keeps identifiers', () => {
    const out = sanitizeDetails({
      password: 'hunter2',
      token: 'x',
      apiKey: 'y',
      value: 'plain',
      tokenId: 'tok_1',
      secretKeys: ['A', 'B'],
      note: `Bearer ${SECRET}`,
      nested: { authorization: 'Basic abc', label: 'ok' },
      raw: SECRET,
    })
    expect(out).toMatchObject({
      password: REDACTED,
      token: REDACTED,
      apiKey: REDACTED,
      value: REDACTED,
      tokenId: 'tok_1',
      secretKeys: ['A', 'B'],
      note: REDACTED,
      nested: { authorization: REDACTED, label: 'ok' },
      raw: REDACTED,
    })
    expect(JSON.stringify(out)).not.toContain(SECRET)
  })

  it('bounds strings, depth and total size', () => {
    const long = sanitizeDetails({ s: 'x'.repeat(1000) })
    expect(String(long.s).length).toBeLessThan(300)
    const deep = sanitizeDetails({ a: { b: { c: { d: { e: 1 } } } } })
    expect(JSON.stringify(deep)).toContain('[truncated]')
    const big = sanitizeDetails(
      Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, 'y'.repeat(200)]))
    )
    expect(big).toEqual({ truncated: true })
    expect(sanitizeDetails(null)).toEqual({})
    expect(sanitizeDetails(['a'])).toEqual({})
  })
})

describe('deriveAuditAction', () => {
  const cases: [string, string, string, string, string][] = [
    [
      'PUT',
      '/api/v1/cells/:cellId/teams/:teamId/workers/:name/secrets/:key',
      '/api/v1/cells/c1/teams/t1/workers/app/secrets/API',
      'worker.secret.set',
      'worker.secret',
    ],
    [
      'POST',
      '/api/v1/cells/:cellId/teams/:teamId/workers/:name/deploy',
      '/api/v1/cells/c1/teams/t1/workers/app/deploy',
      'worker.deploy',
      'worker',
    ],
    ['POST', '/api/v1/api-keys', '/api/v1/api-keys', 'api_key.create', 'api_key'],
    ['DELETE', '/api/v1/api-keys/:id', '/api/v1/api-keys/k1', 'api_key.revoke', 'api_key'],
    [
      'PUT',
      '/api/v1/teams/:teamId/members/:login',
      '/api/v1/teams/t1/members/alice',
      'team.member.grant',
      'member',
    ],
    ['POST', '/api/v1/backups', '/api/v1/backups', 'backup.create', 'backup'],
  ]
  it.each(cases)('%s %s', (method, template, path, action, kind) => {
    const derived = deriveAuditAction(method, template, path)
    expect(derived.action).toBe(action)
    expect(derived.resourceKind).toBe(kind)
  })

  it('decodes path parameters', () => {
    const derived = deriveAuditAction(
      'DELETE',
      '/api/v1/cells/:cellId/teams/:teamId/workers/:name',
      '/api/v1/cells/c1/teams/t1/workers/a%20b'
    )
    expect(derived.params).toEqual({ cellId: 'c1', teamId: 't1', name: 'a b' })
    expect(derived.action).toBe('worker.delete')
  })
})

describe('csvCell', () => {
  it('quotes and neutralizes spreadsheet formulas', () => {
    expect(csvCell('plain')).toBe('plain')
    expect(csvCell(null)).toBe('')
    expect(csvCell('a,b')).toBe('"a,b"')
    expect(csvCell('say "hi"')).toBe('"say ""hi"""')
    expect(csvCell('=HYPERLINK("x")')).toBe('"\'=HYPERLINK(""x"")"')
    expect(csvCell('+1')).toBe(`"'+1"`)
    expect(csvCell('@SUM(A1)')).toBe(`"'@SUM(A1)"`)
  })
})

describe('auditMiddleware', () => {
  function app(options: { trustProxy?: boolean; failureBudget?: number } = {}) {
    const { pool, events } = fakePool()
    const hono = new Hono()
    hono.use('/api/v1/*', auditMiddleware({ pool, ...options }))
    hono.use('/api/v1/*', async (c, next) => {
      const auth = c.req.header('authorization')
      if (!auth) return c.json({ error: 'unauthorized' }, 401)
      if (auth === 'Bearer master') c.set('auditActor', { kind: 'admin', id: 'master' })
      if (auth === 'Bearer viewer') return c.json({ error: 'forbidden' }, 403)
      if (auth === 'Bearer refused') {
        auditHint(c, { action: 'auth.member_credential.refused', budgeted: true })
        return c.json({ error: 'forbidden' }, 403)
      }
      await next()
    })
    hono.get('/api/v1/teams', (c) => c.json({ ok: true }))
    hono.post('/api/v1/teams/:teamId/things', (c) => {
      auditHint(c, { resourceId: 'thing-1', details: { label: 'x', password: 'p' } })
      return c.json({ ok: true }, 201)
    })
    hono.post('/api/v1/teams/:teamId/recorded', async (c) => {
      await recordAudit(c, { action: 'custom.done', teamId: c.req.param('teamId') })
      return c.json({ ok: true })
    })
    hono.post('/api/v1/widgets', () => {
      throw Object.assign(new Error('nope'), { status: 409, errorCode: 'OF_CONFLICT' })
    })
    hono.onError((error, c) =>
      c.json({ error: error.message }, ((error as { status?: number }).status ?? 500) as 409)
    )
    return { hono, events }
  }
  const master = { authorization: 'Bearer master' }

  it('records mutations with actor, team, hint details and a request id', async () => {
    const { hono, events } = app()
    const res = await hono.request('/api/v1/teams/t1/things', {
      method: 'POST',
      headers: { ...master, 'x-request-id': 'req-123' },
    })
    expect(res.status).toBe(201)
    const requestId = res.headers.get('x-request-id')
    expect(requestId).toMatch(/^[0-9a-f]{24}$/)
    expect(requestId).not.toBe('req-123')
    expect(events()).toEqual([
      expect.objectContaining({
        actorKind: 'admin',
        actorId: 'master',
        teamId: 't1',
        action: 'thing.create',
        resourceId: 'thing-1',
        outcome: 'success',
        requestId,
        details: expect.objectContaining({
          label: 'x',
          password: REDACTED,
          status: 201,
          parentRequestId: 'req-123',
        }),
      }),
    ])
  })

  it('mints a request id when the inbound one is malformed', async () => {
    const { hono } = app()
    const res = await hono.request('/api/v1/teams', {
      headers: { ...master, 'x-request-id': 'bad id with spaces' },
    })
    expect(res.headers.get('x-request-id')).toMatch(/^[0-9a-f]{24}$/)
  })

  it('does not record reads, nor double-record handler events', async () => {
    const { hono, events } = app()
    await hono.request('/api/v1/teams', { headers: master })
    await hono.request('/api/v1/teams/t1/recorded', { method: 'POST', headers: master })
    expect(events().map((e) => e.action)).toEqual(['custom.done'])
  })

  it('records 403 as denied and 401 as auth.failed without the credential', async () => {
    const { hono, events } = app()
    await hono.request('/api/v1/teams', { headers: { authorization: 'Bearer viewer' } })
    await hono.request('/api/v1/teams', { method: 'GET' })
    await hono.request('/api/v1/teams', {
      headers: { authorization: `Bearer ${SECRET}` },
    })
    const list = events()
    expect(list[0]).toMatchObject({ action: 'team.read', outcome: 'denied' })
    expect(list[1]).toMatchObject({
      action: 'auth.failed',
      outcome: 'failed',
      actorKind: 'system',
      details: expect.objectContaining({ reason: 'missing_credential' }),
    })
    expect(JSON.stringify(list)).not.toContain(SECRET)
  })

  it('records failed mutations with the error code and rethrows', async () => {
    const { hono, events } = app()
    const res = await hono.request('/api/v1/widgets', { method: 'POST', headers: master })
    expect(res.status).toBe(409)
    expect(events()[0]).toMatchObject({
      action: 'widget.create',
      outcome: 'failed',
      details: expect.objectContaining({ status: 409, errorCode: 'OF_CONFLICT' }),
    })
  })

  it('rate-limits credential failures', async () => {
    const { hono, events } = app({ failureBudget: 2 })
    for (let i = 0; i < 5; i++) await hono.request('/api/v1/teams')
    expect(events()).toHaveLength(2)
  })

  it('caps budgeted refusals like credential failures, but not other denials', async () => {
    const { hono, events } = app({ failureBudget: 2 })
    for (let i = 0; i < 5; i++)
      await hono.request('/api/v1/teams', { headers: { authorization: 'Bearer refused' } })
    expect(events()).toHaveLength(2)
    expect(events()[0]).toMatchObject({
      action: 'auth.member_credential.refused',
      outcome: 'denied',
    })
    for (let i = 0; i < 3; i++)
      await hono.request('/api/v1/teams', { headers: { authorization: 'Bearer viewer' } })
    expect(events()).toHaveLength(5)
  })

  it('honors X-Forwarded-For only behind a trusted proxy', async () => {
    const headers = { ...master, 'x-forwarded-for': '203.0.113.7, 10.0.0.1' }
    const direct = app()
    await direct.hono.request('/api/v1/teams/t1/things', { method: 'POST', headers })
    expect(direct.events()[0]!.sourceIp).toBeNull()
    const proxied = app({ trustProxy: true })
    await proxied.hono.request('/api/v1/teams/t1/things', { method: 'POST', headers })
    expect(proxied.events()[0]!.sourceIp).toBe('203.0.113.7')
  })

  it('attributes in-process MCP calls to the MCP client', async () => {
    const { hono, events } = app()
    await hono.request(
      '/api/v1/teams/t1/things',
      { method: 'POST', headers: master },
      {
        auditVia: {
          kind: 'mcp',
          clientId: 'client-9',
          principal: 'admin:master',
          ip: '198.51.100.4',
        },
      }
    )
    expect(events()[0]).toMatchObject({
      actorKind: 'mcp',
      actorId: 'client-9',
      sourceIp: '198.51.100.4',
      details: expect.objectContaining({ via: 'admin:master' }),
    })
  })
})
