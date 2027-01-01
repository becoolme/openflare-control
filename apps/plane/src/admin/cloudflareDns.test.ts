import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { describe, expect, it, vi } from 'vitest'
import { configureCloudflareDns, registerCloudflareDns } from './cloudflareDns.js'
import type { AdminDeps } from './context.js'

const TEAM = 'team-a'
const ADMIN = { authorization: 'Bearer test-admin-token', 'content-type': 'application/json' }

type Zone = { id: string; name: string; status: string }
type AuditRow = readonly unknown[]

function json(result: unknown, resultInfo?: Record<string, unknown>): Response {
  return Response.json({
    success: true,
    result,
    ...(resultInfo ? { result_info: resultInfo } : {}),
  })
}

function routeApp(
  deps: AdminDeps,
  pool: { query: (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }> },
  register: (app: Hono) => void
): Hono {
  const app = new Hono()
  app.onError((error, c) => {
    const status = error instanceof OfControlError ? error.status : 500
    return c.json({ error: error.message }, status as 400)
  })
  app.use('*', async (c, next) => {
    c.set('masterPrincipal', true)
    c.set('auditActor', { kind: 'admin', id: 'test' })
    c.set('auditPool', pool as never)
    await next()
  })
  register(app)
  return app
}

function tokenPool(options: { existing: string[]; audit: AuditRow[]; inserted?: unknown[][] }): {
  pool: { query: (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }> }
  client: unknown
} {
  const query = async (sql: string, values: unknown[] = []) => {
    if (sql.includes('select 1 from plane_teams')) return { rows: [{ '?column?': 1 }] }
    if (sql.includes('from plane_cloudflare_tokens'))
      return { rows: options.existing.map((name) => ({ name })) }
    if (sql.includes('insert into plane_cloudflare_tokens')) {
      options.inserted?.push(values)
      return { rows: [] }
    }
    if (sql.includes('insert into plane_audit_events')) {
      options.audit.push(values)
      return { rows: [] }
    }
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] }
    if (sql.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }] }
    throw new Error('unexpected query: ' + sql)
  }
  const client = { query, release: () => {} }
  const pool = {
    query,
    connect: async () => client,
  }
  return { pool, client }
}

function postDeps(
  pool: { query: (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }> },
  encrypt: (value: string, context: unknown) => string
): AdminDeps {
  return {
    pool,
    secrets: { encrypt },
  } as unknown as AdminDeps
}

describe('configureCloudflareDns', () => {
  it('looks up only the hostname labels per token and uses the closest zone', async () => {
    const hostname = 'app.deep.example.com'
    const target = 'app.workers.test'
    const challenge = 'txt-challenge'
    const audit: AuditRow[] = []
    const stored = [
      { id: 'parent-id', sealed: 'sealed:parent-token' },
      { id: 'child-id', sealed: 'sealed:child-token' },
    ]
    const query = async (sql: string, values: unknown[] = []) => {
      if (sql.includes('from plane_cloudflare_tokens')) return { rows: stored }
      if (sql.includes('insert into plane_audit_events')) {
        audit.push(values)
        return { rows: [] }
      }
      throw new Error('unexpected query: ' + sql)
    }
    const pool = { query }
    const deps = {
      pool,
      secrets: {
        decrypt: (value: string) => value.replace(/^sealed:/, ''),
      },
    } as unknown as AdminDeps

    const zones: Record<string, Zone[]> = {
      'parent-token': [
        { id: 'parent-zone', name: 'example.com', status: 'active' },
        ...Array.from({ length: 500 }, (_, i) => ({
          id: 'other-' + i,
          name: `other-${i}.example.net`,
          status: 'active',
        })),
      ],
      'child-token': [
        { id: 'child-zone', name: 'deep.example.com', status: 'active' },
        ...Array.from({ length: 500 }, (_, i) => ({
          id: 'child-other-' + i,
          name: `other-${i}.example.net`,
          status: 'active',
        })),
      ],
    }
    const zoneRequests: Array<{ token: string; name: string; perPage: string | null }> = []
    const dnsPaths: string[] = []
    const writes: Array<Record<string, unknown>> = []
    const saved = globalThis.fetch
    globalThis.fetch = (async (input, init) => {
      const url = new URL(String(input))
      const auth = new Headers(init?.headers).get('authorization') ?? ''
      const token = auth.replace(/^Bearer /, '')
      if (url.pathname === '/client/v4/zones') {
        const name = url.searchParams.get('name') ?? ''
        zoneRequests.push({ token, name, perPage: url.searchParams.get('per_page') })
        return json(
          (zones[token] ?? []).filter((z) => z.name === name),
          { total_pages: 1 }
        )
      }
      if (url.pathname.endsWith('/dns_records')) {
        dnsPaths.push(url.pathname)
        if (init?.method === 'POST') {
          const row = JSON.parse(String(init.body)) as Record<string, unknown>
          writes.push(row)
          return json(row)
        }
        return json([], { total_pages: 1 })
      }
      throw new Error('unexpected request: ' + url.pathname)
    }) as typeof fetch

    try {
      let result: unknown
      const app = routeApp(deps, pool, (app) => {
        app.post('/run', async (c) => {
          result = await configureCloudflareDns(c, deps, TEAM, hostname, challenge, target)
          return c.json({ data: result })
        })
      })
      const res = await app.request('/run', { method: 'POST', headers: ADMIN })
      expect(res.status).toBe(200)
      expect(result).toEqual({ cloudflareDns: 'configured' })
    } finally {
      globalThis.fetch = saved
    }

    // Three label suffixes for the parent token and two for the child token,
    // which stops at its closest zone instead of continuing to the root label.
    expect(zoneRequests).toEqual([
      { token: 'parent-token', name: 'app.deep.example.com', perPage: '50' },
      { token: 'parent-token', name: 'deep.example.com', perPage: '50' },
      { token: 'parent-token', name: 'example.com', perPage: '50' },
      { token: 'child-token', name: 'app.deep.example.com', perPage: '50' },
      { token: 'child-token', name: 'deep.example.com', perPage: '50' },
    ])
    expect(dnsPaths).toEqual(Array(4).fill('/client/v4/zones/child-zone/dns_records'))
    expect(writes).toEqual([
      expect.objectContaining({
        type: 'TXT',
        name: '_openflare.' + hostname,
        content: '"' + challenge + '"',
      }),
      expect.objectContaining({ type: 'CNAME', name: hostname, content: target }),
    ])
    expect(audit.length).toBeGreaterThan(0)
  })

  it('reports unavailable when a provider response exceeds the size cap', async () => {
    const hostname = 'app.example.com'
    const query = async (sql: string) => {
      if (sql.includes('from plane_cloudflare_tokens'))
        return { rows: [{ id: 'token-id', sealed: 'sealed:token-value' }] }
      if (sql.includes('insert into plane_audit_events')) return { rows: [] }
      throw new Error('unexpected query: ' + sql)
    }
    const pool = { query }
    const deps = {
      pool,
      secrets: { decrypt: () => 'token-value' },
    } as unknown as AdminDeps
    const saved = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response('x'.repeat(1024 * 1024 + 1), { status: 200 })) as typeof fetch
    try {
      let result: unknown
      const app = routeApp(deps, pool, (app) => {
        app.post('/run', async (c) => {
          result = await configureCloudflareDns(c, deps, TEAM, hostname, 'challenge', 'target.test')
          return c.json({ data: result })
        })
      })
      const res = await app.request('/run', { method: 'POST', headers: ADMIN })
      expect(res.status).toBe(200)
      expect(result).toEqual({ cloudflareDns: 'unavailable' })
    } finally {
      globalThis.fetch = saved
    }
  })
})

describe('Cloudflare token creation', () => {
  it('refuses an 11th token without contacting Cloudflare', async () => {
    const audit: AuditRow[] = []
    const existing = Array.from({ length: 10 }, (_, i) => `token-${i}`)
    const { pool } = tokenPool({ existing, audit })
    const deps = postDeps(pool, () => 'sealed')
    const fetchSpy = vi.fn(() => {
      throw new Error('Cloudflare must not be contacted')
    })
    const saved = globalThis.fetch
    globalThis.fetch = fetchSpy as unknown as typeof fetch
    try {
      const app = routeApp(deps, pool, (app) => registerCloudflareDns(app, deps))
      const res = await app.request(`/api/v1/teams/${TEAM}/cloudflare-tokens`, {
        method: 'POST',
        headers: ADMIN,
        body: JSON.stringify({ name: 'eleventh', token: 'token-eleven' }),
      })
      expect(res.status).toBe(409)
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      globalThis.fetch = saved
    }
  })

  it('refuses a duplicate token name without contacting Cloudflare', async () => {
    const audit: AuditRow[] = []
    const { pool } = tokenPool({ existing: ['existing'], audit })
    const deps = postDeps(pool, () => 'sealed')
    const fetchSpy = vi.fn(() => {
      throw new Error('Cloudflare must not be contacted')
    })
    const saved = globalThis.fetch
    globalThis.fetch = fetchSpy as unknown as typeof fetch
    try {
      const app = routeApp(deps, pool, (app) => registerCloudflareDns(app, deps))
      const res = await app.request(`/api/v1/teams/${TEAM}/cloudflare-tokens`, {
        method: 'POST',
        headers: ADMIN,
        body: JSON.stringify({ name: 'existing', token: 'another-token' }),
      })
      expect(res.status).toBe(409)
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      globalThis.fetch = saved
    }
  })

  it('validates a token with a single per_page=1 zone request', async () => {
    const audit: AuditRow[] = []
    const inserted: unknown[][] = []
    const { pool } = tokenPool({ existing: [], audit, inserted })
    const deps = postDeps(pool, (value, context) => value + ':' + JSON.stringify(context))
    const requests: string[] = []
    const saved = globalThis.fetch
    globalThis.fetch = (async (input) => {
      const url = new URL(String(input))
      requests.push(url.search)
      return json([{ id: 'zone-1', name: 'example.com', status: 'active' }], {
        total_pages: 1,
        total_count: 42,
      })
    }) as typeof fetch
    try {
      const app = routeApp(deps, pool, (app) => registerCloudflareDns(app, deps))
      const res = await app.request(`/api/v1/teams/${TEAM}/cloudflare-tokens`, {
        method: 'POST',
        headers: ADMIN,
        body: JSON.stringify({ name: 'primary', token: 'token-value' }),
      })
      expect(res.status).toBe(201)
      expect(requests).toHaveLength(1)
      const search = new URLSearchParams(requests[0])
      expect(search.get('per_page')).toBe('1')
      expect(search.get('status')).toBe('active')
      expect(inserted).toHaveLength(1)
    } finally {
      globalThis.fetch = saved
    }
  })

  it('fails a provider response above the size cap cleanly', async () => {
    const audit: AuditRow[] = []
    const { pool } = tokenPool({ existing: [], audit })
    const deps = postDeps(pool, () => 'sealed')
    const fetchSpy = vi.fn(async () => new Response('x'.repeat(1024 * 1024 + 1), { status: 200 }))
    const saved = globalThis.fetch
    globalThis.fetch = fetchSpy as unknown as typeof fetch
    try {
      const app = routeApp(deps, pool, (app) => registerCloudflareDns(app, deps))
      const res = await app.request(`/api/v1/teams/${TEAM}/cloudflare-tokens`, {
        method: 'POST',
        headers: ADMIN,
        body: JSON.stringify({ name: 'oversized', token: 'token-value' }),
      })
      expect(res.status).toBe(400)
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    } finally {
      globalThis.fetch = saved
    }
  })

  it('rejects a response whose declared length exceeds the cap without reading it', async () => {
    const audit: AuditRow[] = []
    const { pool } = tokenPool({ existing: [], audit })
    const deps = postDeps(pool, () => 'sealed')
    const saved = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response('{"success":true,"result":[]}', {
        status: 200,
        headers: { 'content-length': String(1024 * 1024 + 1) },
      })) as typeof fetch
    try {
      const app = routeApp(deps, pool, (app) => registerCloudflareDns(app, deps))
      const res = await app.request(`/api/v1/teams/${TEAM}/cloudflare-tokens`, {
        method: 'POST',
        headers: ADMIN,
        body: JSON.stringify({ name: 'declared-large', token: 'token-value' }),
      })
      expect(res.status).toBe(400)
    } finally {
      globalThis.fetch = saved
    }
  })
})
