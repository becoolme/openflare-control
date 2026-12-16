/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Team Worker quota e2e: `workersMax` is a hard limit on the team catalog.
 * The check runs with the caller inside a transaction, so concurrent creates
 * must observe the same serialized slot.
 */
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { resolvePlaneSigningKey } from './signing.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'team-quotas-token'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('team worker quota', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `quota-${suffix}`
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('team-quotas-signing-secret-0123456789abcdef'),
      secrets: createSecretsCipher('team-quotas-secrets-key'),
    })
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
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

  async function createTeam(name: string): Promise<string> {
    const team = `${name}-${suffix}`
    expect((await call('POST', '/api/v1/teams', { teamId: team, name })).status).toBe(201)
    return team
  }

  async function createWorker(team: string, name: string): Promise<any> {
    return call('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name })
  }

  it('refuses a create over workersMax and allows the one below it', async () => {
    const team = await createTeam('limit')
    expect(
      (await call('PATCH', `/api/v1/teams/${team}`, { quotas: { workersMax: 1 } })).status
    ).toBe(200)

    expect((await createWorker(team, 'first')).status).toBe(201)
    const refused = await createWorker(team, 'second')
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('OF_TEAM_QUOTA_WORKERS')

    expect((await call('GET', `/api/v1/teams/${team}`)).body.data.team.workers).toBe(1)
  })

  it('serializes concurrent creates so exactly one succeeds', async () => {
    const team = await createTeam('race')
    expect(
      (await call('PATCH', `/api/v1/teams/${team}`, { quotas: { workersMax: 1 } })).status
    ).toBe(200)

    const responses = await Promise.all(
      Array.from({ length: 6 }, (_, index) => createWorker(team, `w${index}`))
    )
    expect(responses.filter((response) => response.status === 201)).toHaveLength(1)
    expect(
      responses.filter(
        (response) =>
          response.status === 409 && response.body.error.code === 'OF_TEAM_QUOTA_WORKERS'
      )
    ).toHaveLength(5)
    expect((await call('GET', `/api/v1/teams/${team}`)).body.data.team.workers).toBe(1)
  })

  it('treats a null workersMax as unlimited', async () => {
    const team = await createTeam('unlimited')
    const cleared = await call('PATCH', `/api/v1/teams/${team}`, { quotas: { workersMax: null } })
    expect(cleared.status).toBe(200)
    expect(cleared.body.data.team.quotas.workersMax).toBeNull()

    for (const name of ['one', 'two', 'three']) {
      expect((await createWorker(team, name)).status).toBe(201)
    }
    expect((await call('GET', `/api/v1/teams/${team}`)).body.data.team.workers).toBe(3)
  })
})
