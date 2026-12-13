import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { OfControlError } from 'openflare-control'
import type { AdminDeps } from './admin/context.js'
import { registerHyperdriveService } from './admin/services/hyperdrive.js'
import { registerPgService } from './admin/services/pg.js'

function testApp(resolveDns?: AdminDeps['resolveDns']) {
  const app = new Hono()
  app.onError((err, c) => {
    if (err instanceof OfControlError) {
      return c.json({ error: { message: err.message } }, err.status as 400)
    }
    return c.json({ error: { message: String(err) } }, 500)
  })
  const query = vi.fn(async () => ({ rows: [], rowCount: 0 }))
  const deps = {
    pool: { query },
    secrets: { encrypt: (v: string) => v },
    resolveDns,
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
  it('rejects origin names whose DNS answers are not globally routable (#1024/#926)', async () => {
    const poisoned: AdminDeps['resolveDns'] = async () =>
      [
        { address: '93.184.215.14', family: 4 },
        { address: '192.168.1.1', family: 4 },
      ] as never
    const { app, query } = testApp(poisoned)
    for (const origin of ['postgres://db.example.com:5432/db', 'postgres://db2.example.com/db']) {
      const res = await app.request('/api/v1/cells/c1/hyperdrive', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ teamId: 'acme', name: 'db', origin }),
      })
      expect(res.status, `POST hyperdrive ${origin}`).toBe(400)
      const body = (await res.json()) as { error: { message: string } }
      expect(body.error.message).toContain('not globally routable')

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

  it('rejects origin names that do not resolve at all', async () => {
    const nxdomain: AdminDeps['resolveDns'] = async () => {
      throw new Error('ENOTFOUND')
    }
    const { app, query } = testApp(nxdomain)
    const res = await app.request('/api/v1/cells/c1/hyperdrive', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ teamId: 'acme', name: 'db', origin: 'postgres://db.example.com/db' }),
    })
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: { message: string } }
    expect(body.error.message).toContain('does not resolve')
    expect(query).not.toHaveBeenCalled()
  })

  it('admits origin names resolving only to globally routable addresses', async () => {
    const clean: AdminDeps['resolveDns'] = async () =>
      [{ address: '93.184.215.14', family: 4 }] as never
    const { app, query } = testApp(clean)
    const res = await app.request('/api/v1/cells/c1/hyperdrive', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ teamId: 'acme', name: 'db', origin: 'postgres://db.example.com/db' }),
    })
    // Past the egress screen the request fails later (unknown team), proving
    // validation did not stop it.
    expect(res.status).not.toBe(400)
    expect(query).toHaveBeenCalled()
  })
})
