import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { OfControlError } from 'openflare-control'
import type { AdminDeps } from './admin/context.js'
import type { OutboundDnsLookup } from './outboundUrl.js'
import { registerHyperdriveService } from './admin/services/hyperdrive.js'
import { registerPgService } from './admin/services/pg.js'

function testApp(hyperdriveDnsLookup?: OutboundDnsLookup) {
  const app = new Hono()
  app.onError((err, c) => {
    if (err instanceof OfControlError) {
      return c.json({ error: { message: err.message } }, err.status as 400)
    }
    return c.json({ error: { message: String(err) } }, 500)
  })
  const query = vi.fn(
    async (_sql: unknown, _params?: unknown): Promise<{ rows: unknown[]; rowCount: number }> => ({
      rows: [],
      rowCount: 0,
    })
  )
  const lockClient = {
    query: async (sql: unknown, params?: unknown) => {
      if (String(sql).includes('pg_try_advisory_lock')) {
        return { rows: [{ locked: true }], rowCount: 1 }
      }
      return query(sql, params)
    },
    release: vi.fn(),
  }
  const deps = {
    pool: { query, connect: vi.fn(async () => lockClient) },
    secrets: { encrypt: (v: string) => v },
    hyperdriveDnsLookup,
  } as unknown as AdminDeps
  registerHyperdriveService(app, deps)
  registerPgService(app, deps)
  return { app, query }
}

describe('Hyperdrive & PG HTTP endpoint egress policy', () => {
  it('rejects loopback, link-local, IMDS, and RFC1918 Hyperdrive origins on create and connection update', async () => {
    const { app, query } = testApp()
    const badOrigins = [
      'postgres://127.0.0.1:5432/db',
      'postgres://[::1]:5432/db',
      'postgres://localhost:5432/db',
      'postgres://169.254.169.254:80/db',
      'postgres://10.0.0.1:5432/db',
      'postgres://172.16.0.1:5432/db',
      'postgres://192.168.1.1:5432/db',
      'postgres://postgres:5432/of_plane',
      'postgres://metadata.google.internal:80/db',
    ]
    for (const origin of badOrigins) {
      const res = await app.request('/api/v1/cells/c1/hyperdrive', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ teamId: 'acme', name: 'db', origin }),
      })
      expect(res.status, `POST hyperdrive ${origin}`).toBe(400)

      const put = await app.request(
        '/api/v1/cells/c1/hyperdrive/0123456789abcdef0123456789abcdef/connection',
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ origin, user: 'u', password: 'p' }),
        }
      )
      expect(put.status, `PUT hyperdrive connection ${origin}`).toBe(400)
    }
    expect(query).not.toHaveBeenCalled()
  })

  it('refuses a CNPG Postgres target in another tenant namespace before allocating the binding', async () => {
    const { app, query } = testApp()
    // A CNPG cluster's read-write Service is `<cluster>-rw.<namespace>.svc`,
    // so an in-cluster target always carries the victim tenant's namespace.
    // The cell pod's NetworkPolicy only admits opted-in clusters in the data
    // namespace, and the plane refuses cluster-shaped origins first.
    const crossNamespace = [
      'postgres://app-db-rw.tenant-a.svc.cluster.local:5432/app',
      'postgres://app-db-rw.tenant-a.svc:5432/app',
      'postgres://app-db-rw.tenant-a.svc.cluster.local.:5432/app',
      'postgres://app-db-rw.tenant-a.svc.cluster.local:5432/app?sslmode=require',
    ]
    for (const origin of crossNamespace) {
      const res = await app.request('/api/v1/cells/c1/hyperdrive', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ teamId: 'tenant-a', name: 'db', origin }),
      })
      expect(res.status, `POST hyperdrive ${origin}`).toBe(400)

      const put = await app.request(
        '/api/v1/cells/c1/hyperdrive/0123456789abcdef0123456789abcdef/connection',
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ origin, user: 'u', password: 'p' }),
        }
      )
      expect(put.status, `PUT hyperdrive connection ${origin}`).toBe(400)
    }
    expect(query).not.toHaveBeenCalled()
  })

  it('rejects Hyperdrive origins whose DNS answers include a non-public address before any database lookup or write', async () => {
    const hyperdriveDnsLookup = vi.fn(async () => [
      { address: '93.184.215.14', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ])
    const { app, query } = testApp(hyperdriveDnsLookup)
    const origin = 'postgres://db.example.com:5432/db'

    const created = await app.request('/api/v1/cells/c1/hyperdrive', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ teamId: 'acme', name: 'db', origin }),
    })
    expect(created.status).toBe(400)
    expect(await created.text()).toContain('globally routable')

    const updated = await app.request(
      '/api/v1/cells/c1/hyperdrive/0123456789abcdef0123456789/connection',
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ origin, user: 'u', password: 'p' }),
      }
    )
    expect(updated.status).toBe(400)
    expect(await updated.text()).toContain('globally routable')
    expect(hyperdriveDnsLookup).toHaveBeenCalledTimes(2)
    expect(hyperdriveDnsLookup).toHaveBeenCalledWith('db.example.com', {
      all: true,
      verbatim: true,
    })
    expect(query).not.toHaveBeenCalled()
  })

  it('accepts Hyperdrive origins when every DNS answer is globally routable', async () => {
    const hyperdriveDnsLookup = vi.fn(async () => [
      { address: '93.184.215.14', family: 4 },
      { address: '2606:2800:21f:cb07:6820:80da:af6b:1167', family: 6 },
    ])
    const { app, query } = testApp(hyperdriveDnsLookup)
    const origin = 'postgres://db.example.com:5432/db'
    const row = {
      hyperdrive_id: '0123456789abcdef0123456789',
      team_id: 'acme',
      cluster_id: 'c1',
      name: 'db',
      origin,
      caching: true,
      credential_user: 'u',
    }
    query.mockImplementation(async (sql: unknown) => {
      const text = String(sql)
      if (text.includes('from plane_teams')) return { rows: [{ one: 1 }], rowCount: 1 }
      if (
        text.startsWith('insert into plane_hyperdrives') ||
        text.startsWith('update plane_hyperdrives')
      ) {
        return { rows: [], rowCount: 1 }
      }
      if (text.includes('select * from plane_hyperdrives')) return { rows: [row], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    })

    const created = await app.request('/api/v1/cells/c1/hyperdrive', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ teamId: 'acme', name: 'db', origin }),
    })
    expect(created.status).toBe(201)

    const updated = await app.request(
      '/api/v1/cells/c1/hyperdrive/0123456789abcdef0123456789/connection',
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ origin, user: 'u', password: 'p' }),
      }
    )
    expect(updated.status, await updated.text()).toBe(200)
    expect(hyperdriveDnsLookup).toHaveBeenCalledTimes(2)
  })

  it('rejects unresolvable Hyperdrive origin hostnames before any database lookup or write', async () => {
    const hyperdriveDnsLookup = vi.fn(async () => {
      throw new Error('ENOTFOUND')
    })
    const { app, query } = testApp(hyperdriveDnsLookup)
    const origin = 'postgres://missing.example.com:5432/db'

    for (const [method, path, body] of [
      ['POST', '/api/v1/cells/c1/hyperdrive', { teamId: 'acme', name: 'db', origin }],
      [
        'PUT',
        '/api/v1/cells/c1/hyperdrive/0123456789abcdef0123456789/connection',
        { origin, user: 'u', password: 'p' },
      ],
    ] as const) {
      const res = await app.request(path, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      expect(res.status).toBe(400)
    }
    expect(query).not.toHaveBeenCalled()
  })

  it('revalidates the stored Hyperdrive origin before credential rotation', async () => {
    const hyperdriveDnsLookup = vi.fn(async () => [
      { address: '93.184.215.14', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ])
    const { app, query } = testApp(hyperdriveDnsLookup)
    const origin = 'postgres://db.example.com:5432/db'
    query.mockImplementation(async (sql: unknown) => {
      const text = String(sql)
      if (text.includes('select origin from plane_hyperdrives')) {
        return { rows: [{ origin }], rowCount: 1 }
      }
      if (text.startsWith('update plane_hyperdrives')) return { rows: [], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    })

    const res = await app.request(
      '/api/v1/cells/c1/hyperdrive/0123456789abcdef0123456789/credential',
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ user: 'u', password: 'p' }),
      }
    )

    expect(res.status).toBe(400)
    expect(await res.text()).toContain('globally routable')
    expect(hyperdriveDnsLookup).toHaveBeenCalledWith('db.example.com', {
      all: true,
      verbatim: true,
    })
    expect(
      query.mock.calls.filter(([sql]) => String(sql).startsWith('update plane_hyperdrives'))
    ).toHaveLength(0)
  })

  it('accepts credential rotation when the stored Hyperdrive origin resolves publicly', async () => {
    const hyperdriveDnsLookup = vi.fn(async () => [{ address: '93.184.215.14', family: 4 }])
    const { app, query } = testApp(hyperdriveDnsLookup)
    const origin = 'postgres://db.example.com:5432/db'
    query.mockImplementation(async (sql: unknown) => {
      const text = String(sql)
      if (text.includes('select origin from plane_hyperdrives')) {
        return { rows: [{ origin }], rowCount: 1 }
      }
      if (text.startsWith('update plane_hyperdrives')) return { rows: [], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    })

    const res = await app.request(
      '/api/v1/cells/c1/hyperdrive/0123456789abcdef0123456789/credential',
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ user: 'u', password: 'p' }),
      }
    )

    expect(res.status, await res.text()).toBe(200)
    expect(hyperdriveDnsLookup).toHaveBeenCalledTimes(1)
    expect(
      query.mock.calls.filter(([sql]) => String(sql).startsWith('update plane_hyperdrives'))
    ).toHaveLength(1)
  })

  it('rejects PG HTTP endpoints whose DNS answers include a non-public address before any database lookup or write', async () => {
    const hyperdriveDnsLookup = vi.fn(async () => [
      { address: '93.184.215.14', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ])
    const { app, query } = testApp(hyperdriveDnsLookup)
    const endpoint = 'https://pg.example.com/query'

    const created = await app.request('/api/v1/cells/c1/pg', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ teamId: 'acme', name: 'pg1', endpoint, tenantSlug: 'slug' }),
    })
    expect(created.status).toBe(400)
    expect(await created.text()).toContain('globally routable')

    const patched = await app.request('/api/v1/cells/c1/pg/0123456789abcdef0123456789', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint }),
    })
    expect(patched.status).toBe(400)
    expect(await patched.text()).toContain('globally routable')
    expect(hyperdriveDnsLookup).toHaveBeenCalledTimes(2)
    expect(hyperdriveDnsLookup).toHaveBeenCalledWith('pg.example.com', {
      all: true,
      verbatim: true,
    })
    expect(query).not.toHaveBeenCalled()
  })

  it('revalidates the stored PG endpoint before credential rotation', async () => {
    const hyperdriveDnsLookup = vi.fn(async () => [
      { address: '93.184.215.14', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ])
    const { app, query } = testApp(hyperdriveDnsLookup)
    query.mockImplementation(async (sql: unknown) => {
      const text = String(sql)
      if (text.includes('select endpoint from plane_pg_tenants')) {
        return { rows: [{ endpoint: 'https://pg.example.com/query' }], rowCount: 1 }
      }
      if (text.startsWith('update plane_pg_tenants')) return { rows: [], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    })

    const res = await app.request('/api/v1/cells/c1/pg/0123456789abcdef0123456789/credential', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'token' }),
    })

    expect(res.status).toBe(400)
    expect(await res.text()).toContain('globally routable')
    expect(hyperdriveDnsLookup).toHaveBeenCalledWith('pg.example.com', {
      all: true,
      verbatim: true,
    })
    expect(
      query.mock.calls.filter(([sql]) => String(sql).startsWith('update plane_pg_tenants'))
    ).toHaveLength(0)
  })

  it('revalidates the stored PG endpoint when a patch leaves it unchanged', async () => {
    const hyperdriveDnsLookup = vi.fn(async () => [
      { address: '93.184.215.14', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ])
    const { app, query } = testApp(hyperdriveDnsLookup)
    query.mockImplementation(async (sql: unknown) => {
      const text = String(sql)
      if (text.includes('select endpoint from plane_pg_tenants')) {
        return { rows: [{ endpoint: 'https://pg.example.com/query' }], rowCount: 1 }
      }
      if (text.startsWith('update plane_pg_tenants')) return { rows: [], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    })

    const res = await app.request('/api/v1/cells/c1/pg/0123456789abcdef0123456789', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ readOnly: true }),
    })

    expect(res.status).toBe(400)
    expect(await res.text()).toContain('globally routable')
    expect(hyperdriveDnsLookup).toHaveBeenCalledWith('pg.example.com', {
      all: true,
      verbatim: true,
    })
    expect(
      query.mock.calls.filter(([sql]) => String(sql).startsWith('update plane_pg_tenants'))
    ).toHaveLength(0)
  })

  it('accepts a non-endpoint PG patch when the stored endpoint resolves publicly', async () => {
    const hyperdriveDnsLookup = vi.fn(async () => [{ address: '93.184.215.14', family: 4 }])
    const { app, query } = testApp(hyperdriveDnsLookup)
    query.mockImplementation(async (sql: unknown) => {
      const text = String(sql)
      if (text.includes('select endpoint from plane_pg_tenants')) {
        return { rows: [{ endpoint: 'https://pg.example.com/query' }], rowCount: 1 }
      }
      if (text.startsWith('update plane_pg_tenants')) return { rows: [], rowCount: 1 }
      if (text.includes('select * from plane_pg_tenants')) {
        return {
          rows: [
            {
              pg_id: '0123456789abcdef0123456789',
              endpoint: 'https://pg.example.com/query',
              credential_token: 'token',
            },
          ],
          rowCount: 1,
        }
      }
      return { rows: [], rowCount: 0 }
    })

    const res = await app.request('/api/v1/cells/c1/pg/0123456789abcdef0123456789', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ readOnly: true }),
    })

    expect(res.status, await res.text()).toBe(200)
    expect(hyperdriveDnsLookup).toHaveBeenCalledTimes(1)
    expect(
      query.mock.calls.filter(([sql]) => String(sql).startsWith('update plane_pg_tenants'))
    ).toHaveLength(1)
  })

  it('accepts PG credential rotation when the stored endpoint resolves publicly', async () => {
    const hyperdriveDnsLookup = vi.fn(async () => [{ address: '93.184.215.14', family: 4 }])
    const { app, query } = testApp(hyperdriveDnsLookup)
    query.mockImplementation(async (sql: unknown) => {
      const text = String(sql)
      if (text.includes('select endpoint from plane_pg_tenants')) {
        return { rows: [{ endpoint: 'https://pg.example.com/query' }], rowCount: 1 }
      }
      if (text.startsWith('update plane_pg_tenants')) return { rows: [], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    })

    const res = await app.request('/api/v1/cells/c1/pg/0123456789abcdef0123456789/credential', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'token' }),
    })

    expect(res.status, await res.text()).toBe(200)
    expect(hyperdriveDnsLookup).toHaveBeenCalledTimes(1)
    expect(
      query.mock.calls.filter(([sql]) => String(sql).startsWith('update plane_pg_tenants'))
    ).toHaveLength(1)
  })

  it('rejects loopback, link-local, IMDS, and RFC1918 PG HTTP endpoints on create and patch', async () => {
    const { app, query } = testApp()
    const badEndpoints = [
      'http://127.0.0.1:8787',
      'http://[::1]:8787',
      'http://localhost:8787',
      'http://169.254.169.254',
      'http://10.0.0.1:8080',
      'http://192.168.1.1:8080',
      'http://metadata.google.internal',
      'http://of-sql.openflare.svc:8082',
    ]
    for (const endpoint of badEndpoints) {
      const res = await app.request('/api/v1/cells/c1/pg', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ teamId: 'acme', name: 'pg1', endpoint, tenantSlug: 'slug' }),
      })
      expect(res.status, `POST pg ${endpoint}`).toBe(400)

      const patch = await app.request('/api/v1/cells/c1/pg/0123456789abcdef0123456789abcdef', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint }),
      })
      expect(patch.status, `PATCH pg ${endpoint}`).toBe(400)
    }
    expect(query).not.toHaveBeenCalled()
  })
})
