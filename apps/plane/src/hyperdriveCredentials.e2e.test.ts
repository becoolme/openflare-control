/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'hyperdrive-credentials-e2e-token'
const TEST_SECRETS_CIPHER = createSecretsCipher('test-secrets-cipher-key-0001')

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

/** Hermetic DNS for hyperdrive origin validation: every public-looking test
    name resolves to one globally routable address. */
const fakePublicDns: import('./outboundUrl.js').OutboundDnsLookup = async () => [
  { address: '93.184.215.14', family: 4 },
]

maybe('hyperdrive credential render-inputs e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `hd-${suffix}`
  const team = `team-${suffix}`
  const worker = 'w'
  const json = {
    authorization: `Bearer ${TOKEN}`,
    'content-type': 'application/json',
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    const store = createPlaneStore(pool)
    app = createApp({
      metrics: testMetricsStore(),
      store,
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: TEST_SECRETS_CIPHER,
      signing: resolvePlaneSigningKey('hyperdrive-signing-secret-0123456789abcdef'),
      resolveDns: fakePublicDns,
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cell, createHash('sha256').update(TOKEN).digest('hex')]
    )
  })

  afterAll(async () => {
    await pool.end()
  })

  async function call(method: string, path: string, body?: unknown): Promise<any> {
    const res = await app.request(path, {
      method,
      headers: json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  it('stores credentials write-only and renders them only to the cell provider channel', async () => {
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'HD' })).status).toBe(201)
    expect(
      (await call('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name: worker })).status
    ).toBe(201)

    const created = await call('POST', `/api/v1/cells/${cell}/hyperdrive`, {
      teamId: team,
      name: 'pg',
      origin: 'postgres://db.example.com:5432/app',
      credentials: { user: 'hduser', password: 'hd-pass-1' },
    })
    expect(created.status).toBe(201)
    const hyperdriveId = created.body.data.hyperdrive.hyperdrive_id as string
    expect(created.body.data.hyperdrive.credentialConfigured).toBe(true)
    expect(created.body.data.hyperdrive.credential_user).toBeUndefined()
    expect(created.body.data.hyperdrive.credential_password).toBeUndefined()
    expect(JSON.stringify(created.body)).not.toContain('hd-pass-1')
    const duplicate = await call('POST', `/api/v1/cells/${cell}/hyperdrive`, {
      teamId: team,
      name: 'pg',
      origin: 'postgres://db.example.com:5432/app',
      credentials: { user: 'hduser', password: 'hd-pass-1' },
    })
    expect(duplicate.status).toBe(409)

    const stored = await pool.query(
      'select credential_user, credential_password, credential_version from plane_hyperdrives where hyperdrive_id=$1',
      [hyperdriveId]
    )
    expect(stored.rows[0].credential_user).toBe('hduser')
    expect(stored.rows[0].credential_password).toMatch(/^enc:v1:/)
    expect(stored.rows[0].credential_password).not.toContain('hd-pass-1')

    const versionRow = {
      bindings: [
        {
          type: 'HYPERDRIVE',
          name: 'HD',
          resourceId: `ofdb:${hyperdriveId}`,
          permissionRead: true,
          permissionWrite: true,
        },
      ],
    }
    await pool.query(
      `insert into plane_versions (version_id, worker_id, bundle_sha256, bindings_fingerprint, row)
       values ($1,$2,$3,$4,$5)`,
      [
        `v-hd-${suffix}`,
        `${team}:${worker}`,
        'f'.repeat(64),
        'f'.repeat(64),
        JSON.stringify(versionRow),
      ]
    )
    await pool.query('update plane_workers set active_version_id=$2 where id=$1', [
      `${team}:${worker}`,
      `v-hd-${suffix}`,
    ])

    const render = await app.request(`/api/internal/clusters/${cell}/of/render-inputs`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(render.status).toBe(200)
    const inputs = (await render.json()) as any
    const credential = inputs.tenants[team].pg[`ofdbcred:${hyperdriveId}`]
    expect(credential).toMatchObject({
      tenantSlug: team,
      credentialVersion: 1,
      readOnly: false,
      tcp: {
        host: 'db.example.com',
        port: 5432,
        user: 'hduser',
        password: 'hd-pass-1',
        database: 'app',
      },
    })
    // An origin without a query string must render byte-identical to before
    // sslmode support — older runtimes fail closed on unknown tcp fields.
    expect(credential.tcp).not.toHaveProperty('sslmode')
    expect(credential.tcp).not.toHaveProperty('sslrootcert')

    const rotated = await call(
      'PUT',
      `/api/v1/cells/${cell}/hyperdrive/${hyperdriveId}/credential`,
      { user: 'hduser2', password: 'hd-pass-2' }
    )
    expect(rotated.status).toBe(200)
    const renderAfter = await app.request(`/api/internal/clusters/${cell}/of/render-inputs`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    const after = (await renderAfter.json()) as any
    expect(after.tenants[team].pg[`ofdbcred:${hyperdriveId}`].credentialVersion).toBe(2)
    expect(after.tenants[team].pg[`ofdbcred:${hyperdriveId}`].tcp.user).toBe('hduser2')
    expect(after.tenants[team].pg[`ofdbcred:${hyperdriveId}`].tcp.password).toBe('hd-pass-2')

    const source = {
      modules: [{ name: 'index.js', text: 'export default { fetch: () => new Response("ok") }' }],
      bindings: [
        {
          type: 'HYPERDRIVE',
          name: 'HD',
          resourceId: `ofdb:${hyperdriveId}`,
          permissionRead: true,
          permissionWrite: true,
        },
      ],
      publish: false,
    }
    expect(
      (
        await call(
          'POST',
          `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/deploy-source`,
          source
        )
      ).status
    ).toBe(201)
    const missing = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/deploy-source`,
      {
        ...source,
        bindings: [{ ...source.bindings[0], resourceId: `ofdb:${'f'.repeat(26)}` }],
      }
    )
    expect(missing.status).toBe(400)
    expect(JSON.stringify(missing.body)).toContain('Hyperdrive resource is not declared')
    expect((await call('DELETE', `/api/v1/cells/${cell}/hyperdrive/${hyperdriveId}`)).status).toBe(
      409
    )

    const list = await call('GET', `/api/v1/cells/${cell}/hyperdrive`)
    expect(JSON.stringify(list.body)).not.toContain('hd-pass-2')
    expect(JSON.stringify(list.body)).not.toContain('credential_password')
  })

  it('threads sslmode and sslrootcert from the origin into the rendered tcp credential', async () => {
    // The provider connection-string shape that motivated this support:
    // sslmode arrives in the query and must reach the runtime verbatim —
    // never stripped, never silently downgraded to the platform default.
    const verifyFull = await call('POST', `/api/v1/cells/${cell}/hyperdrive`, {
      teamId: team,
      name: 'verify-full-origin',
      origin: 'postgres://ep-x.tcp.pgcheap.app:15435/tenant_db?sslmode=verify-full',
      credentials: { user: 'u', password: 'p' },
    })
    expect(verifyFull.status).toBe(201)
    expect(verifyFull.body.data.hyperdrive.origin).toBe(
      'postgres://ep-x.tcp.pgcheap.app:15435/tenant_db?sslmode=verify-full'
    )
    const pem =
      '-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUEND2+8B8aEU+0OiLHlPK7b3ZQEwwCgYIKoZIzj0EAwIw\n-----END CERTIFICATE-----\n'
    const pinned = await call('POST', `/api/v1/cells/${cell}/hyperdrive`, {
      teamId: team,
      name: 'pinned-origin',
      origin: `postgres://db2.example.com/app2?sslmode=verify-ca&sslrootcert=${encodeURIComponent(pem)}`,
      credentials: { user: 'u2', password: 'p2' },
    })
    expect(pinned.status).toBe(201)

    const versionRow = {
      bindings: [
        {
          type: 'HYPERDRIVE',
          name: 'HDVF',
          resourceId: `ofdb:${verifyFull.body.data.hyperdrive.hyperdrive_id}`,
          permissionRead: true,
          permissionWrite: true,
        },
        {
          type: 'HYPERDRIVE',
          name: 'HDPIN',
          resourceId: `ofdb:${pinned.body.data.hyperdrive.hyperdrive_id}`,
          permissionRead: true,
          permissionWrite: true,
        },
      ],
    }
    await pool.query(
      `insert into plane_versions (version_id, worker_id, bundle_sha256, bindings_fingerprint, row)
       values ($1,$2,$3,$4,$5)`,
      [
        `v-hd-ssl-${suffix}`,
        `${team}:${worker}`,
        'e'.repeat(64),
        'e'.repeat(64),
        JSON.stringify(versionRow),
      ]
    )
    await pool.query('update plane_workers set active_version_id=$2 where id=$1', [
      `${team}:${worker}`,
      `v-hd-ssl-${suffix}`,
    ])

    const render = await app.request(`/api/internal/clusters/${cell}/of/render-inputs`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(render.status).toBe(200)
    const inputs = (await render.json()) as any
    const verifyFullCred =
      inputs.tenants[team].pg[`ofdbcred:${verifyFull.body.data.hyperdrive.hyperdrive_id}`]
    expect(verifyFullCred.tcp).toMatchObject({
      host: 'ep-x.tcp.pgcheap.app',
      port: 15435,
      database: 'tenant_db',
      sslmode: 'verify-full',
    })
    expect(verifyFullCred.tcp).not.toHaveProperty('sslrootcert')
    const pinnedCred =
      inputs.tenants[team].pg[`ofdbcred:${pinned.body.data.hyperdrive.hyperdrive_id}`]
    expect(pinnedCred.tcp.sslmode).toBe('verify-ca')
    expect(pinnedCred.tcp.sslrootcert).toBe(pem)
  })

  it('rejects credential-bearing invalid origins and omits undeliverable credentials', async () => {
    const bad = await call('POST', `/api/v1/cells/${cell}/hyperdrive`, {
      teamId: team,
      name: 'bad-origin',
      origin: 'db.internal:5432/app',
      credentials: { user: 'u', password: 'p' },
    })
    expect(bad.status).toBe(400)
    // Query parameters the runtime does not understand are rejected loudly at
    // creation — accepting and dropping them would pretend they apply.
    const query = await call('POST', `/api/v1/cells/${cell}/hyperdrive`, {
      teamId: team,
      name: 'query-origin',
      origin: 'postgres://db.example.com:5432/app?connect_timeout=10',
      credentials: { user: 'u', password: 'p' },
    })
    expect(query.status).toBe(400)
    expect(JSON.stringify(query.body)).toContain('connect_timeout')
    // An invalid sslmode fails validation rather than reaching the runtime,
    // where the posture would fail closed far from its cause.
    const badSslmode = await call('POST', `/api/v1/cells/${cell}/hyperdrive`, {
      teamId: team,
      name: 'bad-sslmode',
      origin: 'postgres://db.example.com:5432/app?sslmode=VERIFY-FULL',
      credentials: { user: 'u', password: 'p' },
    })
    expect(badSslmode.status).toBe(400)
    expect(JSON.stringify(badSslmode.body)).toContain('sslmode')
    // Contradictory duplicates are ambiguous about the TLS posture — loud too.
    const duplicate = await call('POST', `/api/v1/cells/${cell}/hyperdrive`, {
      teamId: team,
      name: 'dup-sslmode',
      origin: 'postgres://db.example.com:5432/app?sslmode=disable&sslmode=verify-full',
      credentials: { user: 'u', password: 'p' },
    })
    expect(duplicate.status).toBe(400)
    // sslrootcert is PEM content in the credential, not a client filesystem
    // path — a path value would fail closed at connect time instead.
    const pathRootcert = await call('POST', `/api/v1/cells/${cell}/hyperdrive`, {
      teamId: team,
      name: 'path-rootcert',
      origin: 'postgres://db.example.com:5432/app?sslrootcert=/etc/ssl/ca.crt',
      credentials: { user: 'u', password: 'p' },
    })
    expect(pathRootcert.status).toBe(400)
    expect(JSON.stringify(pathRootcert.body)).toContain('PEM')
    const invalidWithoutCredentials = await call('POST', `/api/v1/cells/${cell}/hyperdrive`, {
      teamId: team,
      name: 'invalid-no-credentials',
      origin: 'db.internal:5432/app',
    })
    expect(invalidWithoutCredentials.status).toBe(400)
    const legacyId = 'e'.repeat(26)
    await pool.query(
      `insert into plane_hyperdrives (hyperdrive_id, team_id, cluster_id, name, origin)
       values ($1,$2,$3,$4,$5)`,
      [legacyId, team, cell, 'legacy-invalid', 'db.internal:5432/app']
    )
    expect(
      (
        await call('PUT', `/api/v1/cells/${cell}/hyperdrive/${legacyId}/credential`, {
          user: 'u',
          password: 'p',
        })
      ).status
    ).toBe(409)

    const noCredentials = await call('POST', `/api/v1/cells/${cell}/hyperdrive`, {
      teamId: team,
      name: 'external',
      origin: 'postgres://db.example.com:5432/app',
    })
    expect(noCredentials.status).toBe(201)
    expect(noCredentials.body.data.hyperdrive.credentialConfigured).toBe(false)
    const noCredentialDeploy = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/deploy-source`,
      {
        modules: [{ name: 'index.js', text: 'export default { fetch: () => new Response("ok") }' }],
        bindings: [
          {
            type: 'HYPERDRIVE',
            name: 'HD',
            resourceId: `ofdb:${noCredentials.body.data.hyperdrive.hyperdrive_id}`,
            permissionRead: true,
            permissionWrite: true,
          },
        ],
        publish: false,
      }
    )
    expect(noCredentialDeploy.status).toBe(400)
    expect(JSON.stringify(noCredentialDeploy.body)).toContain(
      'Hyperdrive credential is not configured'
    )
    expect(
      (
        await call(
          'DELETE',
          `/api/v1/cells/${cell}/hyperdrive/${noCredentials.body.data.hyperdrive.hyperdrive_id}`
        )
      ).status
    ).toBe(200)
  })

  it('renders PG tenant credentials only through the provider credential channel', async () => {
    const pgTeam = `${team}-pg`
    const pgWorker = 'pgw'
    expect((await call('POST', '/api/v1/teams', { teamId: pgTeam, name: 'PG' })).status).toBe(201)
    expect(
      (await call('POST', `/api/v1/cells/${cell}/workers`, { teamId: pgTeam, name: pgWorker }))
        .status
    ).toBe(201)
    const created = await call('POST', `/api/v1/cells/${cell}/pg`, {
      teamId: pgTeam,
      name: 'main',
      endpoint: 'https://pg.example.com/query',
      tenantSlug: 'tenant-main',
      readOnly: true,
      token: 'pg-token-1',
    })
    expect(created.status).toBe(201)
    const pgId = created.body.data.pgTenant.pg_id as string
    expect(created.body.data.pgTenant.credential_token).toBeUndefined()
    expect(JSON.stringify(created.body)).not.toContain('pg-token-1')
    const stored = await pool.query(
      'select credential_token, credential_version from plane_pg_tenants where pg_id=$1',
      [pgId]
    )
    expect(stored.rows[0].credential_token).toMatch(/^enc:v1:/)
    expect(stored.rows[0].credential_token).not.toContain('pg-token-1')

    const versionRow = {
      bindings: [
        {
          type: 'PG',
          name: 'PG',
          resourceId: `ofpg:${pgId}`,
          permissionRead: true,
          permissionWrite: true,
        },
      ],
    }
    await pool.query(
      `insert into plane_versions (version_id, worker_id, bundle_sha256, bindings_fingerprint, row)
       values ($1,$2,$3,$4,$5)`,
      [
        `v-pg-${suffix}`,
        `${pgTeam}:${pgWorker}`,
        'f'.repeat(64),
        'f'.repeat(64),
        JSON.stringify(versionRow),
      ]
    )
    await pool.query('update plane_workers set active_version_id=$2 where id=$1', [
      `${pgTeam}:${pgWorker}`,
      `v-pg-${suffix}`,
    ])

    const render = await app.request(`/api/internal/clusters/${cell}/of/render-inputs`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(render.status).toBe(200)
    const inputs = (await render.json()) as any
    expect(inputs.tenants[pgTeam].pg[`ofpgcred:${pgId}`]).toMatchObject({
      token: 'pg-token-1',
      endpoint: 'https://pg.example.com/query',
      tenantSlug: 'tenant-main',
      credentialVersion: 1,
      readOnly: true,
    })
    expect(inputs.tenants[pgTeam].pg[`ofpgcred:${pgId}`].tcp).toBeUndefined()

    expect(
      (
        await call('PUT', `/api/v1/cells/${cell}/pg/${pgId}/credential`, {
          token: 'pg-token-2',
        })
      ).status
    ).toBe(200)
    const renderAfter = await app.request(`/api/internal/clusters/${cell}/of/render-inputs`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    const after = (await renderAfter.json()) as any
    expect(after.tenants[pgTeam].pg[`ofpgcred:${pgId}`]).toMatchObject({
      token: 'pg-token-2',
      credentialVersion: 2,
    })

    const patched = await call('PATCH', `/api/v1/cells/${cell}/pg/${pgId}`, {
      endpoint: 'https://pg2.example.com',
      tenantSlug: 'tenant-main-2',
      readOnly: false,
    })
    expect(patched.status).toBe(200)
    expect(patched.body.data.pgTenant.credential_version).toBeUndefined()
    expect(
      (
        await call('PATCH', `/api/v1/cells/${cell}/pg/${pgId}`, {
          endpoint: 'https://pg.example.com?x=1',
        })
      ).status
    ).toBe(400)
    const renderPatched = await app.request(`/api/internal/clusters/${cell}/of/render-inputs`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    const patchedInputs = (await renderPatched.json()) as any
    expect(patchedInputs.tenants[pgTeam].pg[`ofpgcred:${pgId}`]).toMatchObject({
      token: 'pg-token-2',
      endpoint: 'https://pg2.example.com',
      tenantSlug: 'tenant-main-2',
      credentialVersion: 3,
      readOnly: false,
    })
    expect((await call('DELETE', `/api/v1/cells/${cell}/pg/${pgId}`)).status).toBe(409)
  })
})
