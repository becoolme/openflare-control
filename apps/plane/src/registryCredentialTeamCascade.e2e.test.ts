/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Registry credentials are team owned and must not outlive their team. A
 * recycled team id used to inherit the deleted team's rows, which exposed the
 * previous owner's decrypted private-registry username and password to the new
 * owner through the list, lookup and render-input paths.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { applySchema } from './applySchema.js'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { resolvePlaneSigningKey } from './signing.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'registry-credential-cascade-token'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('registry credential team cascade', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await applySchema(pool)
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('registry-cascade-signing-secret-0123456789abcdef'),
      secrets: createSecretsCipher('registry-cascade-secrets-key'),
    })
  })

  afterAll(async () => {
    await pool.query('delete from plane_registry_credentials where team_id like $1', [`%${suffix}`])
    await pool.query('delete from plane_teams where team_id like $1', [`%${suffix}`])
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

  async function createTeam(team: string): Promise<void> {
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: team })).status).toBe(201)
  }

  async function createCredential(team: string): Promise<string> {
    const created = await call('POST', `/api/v1/teams/${team}/registry-credentials`, {
      name: 'private',
      registry: 'ghcr.io',
      username: 'previous-owner',
      password: 'previous-owner-password',
      repositoryPrefix: 'previous-owner/',
    })
    expect(created.status).toBe(201)
    return created.body.data.credentialRef as string
  }

  it('deletes credentials with their team so a recycled team id starts empty', async () => {
    const team = `registry-recycle-${suffix}`
    await createTeam(team)
    const ref = await createCredential(team)

    expect((await call('DELETE', `/api/v1/teams/${team}`)).status).toBe(200)
    const stored = await pool.query(
      'select 1 from plane_registry_credentials where credential_ref=$1',
      [ref]
    )
    expect(stored.rowCount).toBe(0)

    await createTeam(team)
    const listed = await call('GET', `/api/v1/teams/${team}/registry-credentials`)
    expect(listed.status).toBe(200)
    expect(listed.body.data.credentials).toEqual([])
    expect((await call('GET', `/api/v1/teams/${team}/registry-credentials/${ref}`)).status).toBe(
      404
    )
  })

  it('purges credentials orphaned by an older schema during migration', async () => {
    const team = `registry-orphan-${suffix}`
    await createTeam(team)
    const ref = await createCredential(team)

    // Simulate a pre-fix database: the team was deleted without the cascade,
    // leaving its credential row addressable by the reused team id.
    await pool.query(
      'alter table plane_registry_credentials drop constraint plane_registry_credentials_team_id_fkey'
    )
    await pool.query('delete from plane_teams where team_id=$1', [team])
    const orphan = await pool.query(
      'select team_id from plane_registry_credentials where credential_ref=$1',
      [ref]
    )
    expect(orphan.rows).toEqual([{ team_id: team }])

    try {
      await applySchema(pool)
      const stored = await pool.query(
        'select 1 from plane_registry_credentials where credential_ref=$1',
        [ref]
      )
      expect(stored.rowCount).toBe(0)
      const constraint = await pool.query(
        `select 1 from pg_constraint
          where conname='plane_registry_credentials_team_id_fkey'
            and conrelid='plane_registry_credentials'::regclass`
      )
      expect(constraint.rowCount).toBe(1)

      await createTeam(team)
      expect(
        (await call('GET', `/api/v1/teams/${team}/registry-credentials`)).body.data.credentials
      ).toEqual([])
      expect((await call('GET', `/api/v1/teams/${team}/registry-credentials/${ref}`)).status).toBe(
        404
      )
    } finally {
      // Never leave the shared test database without the cascade constraint.
      await applySchema(pool)
    }
  })

  it('purges credentials from a team id recycled before the migration', async () => {
    const team = `registry-reused-${suffix}`
    await createTeam(team)
    const ref = await createCredential(team)

    // Simulate a pre-fix database whose team id was already reused: the
    // credential is not an orphan, but it predates the current team row.
    await pool.query(
      'alter table plane_registry_credentials drop constraint plane_registry_credentials_team_id_fkey'
    )
    await pool.query('delete from plane_teams where team_id=$1', [team])
    await createTeam(team)
    const survivor = await pool.query(
      'select team_id from plane_registry_credentials where credential_ref=$1',
      [ref]
    )
    expect(survivor.rows).toEqual([{ team_id: team }])

    try {
      await applySchema(pool)
      const stored = await pool.query(
        'select 1 from plane_registry_credentials where credential_ref=$1',
        [ref]
      )
      expect(stored.rowCount).toBe(0)
      expect(
        (await call('GET', `/api/v1/teams/${team}/registry-credentials`)).body.data.credentials
      ).toEqual([])
      expect((await call('GET', `/api/v1/teams/${team}/registry-credentials/${ref}`)).status).toBe(
        404
      )
    } finally {
      await applySchema(pool)
    }
  })
})
