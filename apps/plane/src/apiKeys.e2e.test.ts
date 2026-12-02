/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * API key lifecycle: master-only management, one-time plaintext, scope
 * enforcement matrix across the management surface, revoke/expiry semantics.
 */
import { readFile } from 'node:fs/promises'
import { beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import type { BundleStore } from 'openflare-control'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'apikey-admin-token-0123456789abcdef0'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('api keys e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const json = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }

  async function call(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = json
  ): Promise<any> {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      signingKey: resolvePlaneSigningKey('apikey-signing-secret-test-000000001'),
      secrets: createSecretsCipher('apikey-secrets-key-test-000000000001'),
      bundleStore: new NoBundles(),
    })
  })

  it('issues keys with one-time plaintext and master-only management', async () => {
    const created = await call('POST', '/api/v1/api-keys', {
      label: 'ci deployer',
      scopes: ['workers:write', 'workers:read'],
    })
    expect(created.status).toBe(201)
    expect(created.body.data.key.token).toMatch(/^ofk_[0-9a-f]{48}$/)
    // list output never carries the plaintext or the hash
    const listed = await call('GET', '/api/v1/api-keys')
    expect(JSON.stringify(listed.body)).not.toContain(created.body.data.key.token)
    expect(listed.body.data.keys[0].label).toBe('ci deployer')

    // a scoped key may not manage keys — not even read them
    const keyAuth = {
      authorization: `Bearer ${created.body.data.key.token}`,
      'content-type': 'application/json',
    }
    expect((await call('GET', '/api/v1/api-keys', undefined, keyAuth)).status).toBe(403)
    expect(
      (await call('POST', '/api/v1/api-keys', { label: 'x', scopes: ['*'] }, keyAuth)).status
    ).toBe(403)
  })

  it('enforces scopes per resource and method', async () => {
    const created = await call('POST', '/api/v1/api-keys', {
      label: 'kv reader',
      scopes: ['kv:read'],
    })
    const auth = {
      authorization: `Bearer ${created.body.data.key.token}`,
      'content-type': 'application/json',
    }
    // kv read passes scope enforcement (404/200 downstream of authz is fine —
    // the point is it is NOT a 401/403)
    const kvRead = await call('GET', '/api/v1/cells/cell-a/teams/t/kv/namespaces', undefined, auth)
    expect([200, 404, 400]).toContain(kvRead.status)
    // kv write is forbidden for a read-only key
    expect(
      (await call('POST', '/api/v1/cells/cell-a/teams/t/kv/namespaces', { title: 'x' }, auth))
        .status
    ).toBe(403)
    // other resources forbidden even for read
    expect((await call('GET', '/api/v1/backups', undefined, auth)).status).toBe(403)
    // surface with no resource segment is master-only
    expect((await call('GET', '/api/v1/api-keys', undefined, auth)).status).toBe(403)
    // garbage tokens stay unauthorized
    expect(
      (
        await call('GET', '/api/v1/backups', undefined, {
          authorization: 'Bearer ofk_' + '0'.repeat(48),
        })
      ).status
    ).toBe(401)
  })

  it('wildcard scope covers resources but never key management', async () => {
    const created = await call('POST', '/api/v1/api-keys', { label: 'ops', scopes: ['*'] })
    const auth = {
      authorization: `Bearer ${created.body.data.key.token}`,
      'content-type': 'application/json',
    }
    const backups = await call('GET', '/api/v1/backups', undefined, auth)
    expect([200, 404]).toContain(backups.status)
    expect((await call('GET', '/api/v1/api-keys', undefined, auth)).status).toBe(403)
  })

  it('revocation and expiry cut access immediately', async () => {
    const created = await call('POST', '/api/v1/api-keys', { label: 'temp', scopes: ['*'] })
    const id = created.body.data.key.id
    const auth = {
      authorization: `Bearer ${created.body.data.key.token}`,
      'content-type': 'application/json',
    }
    expect((await call('DELETE', `/api/v1/api-keys/${id}`)).status).toBe(200)
    expect((await call('GET', '/api/v1/backups', undefined, auth)).status).toBe(401)

    const expiring = await call('POST', '/api/v1/api-keys', {
      label: 'expired',
      scopes: ['*'],
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    })
    expect(
      (
        await call('GET', '/api/v1/backups', undefined, {
          authorization: `Bearer ${expiring.body.data.key.token}`,
        })
      ).status
    ).toBe(401)
  })
})
