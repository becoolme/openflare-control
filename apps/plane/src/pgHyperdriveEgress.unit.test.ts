import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { OfControlError } from 'openflare-control'
import type { AdminDeps } from './admin/context.js'
import { registerHyperdriveService } from './admin/services/hyperdrive.js'
import { registerPgService } from './admin/services/pg.js'

function testApp() {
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
