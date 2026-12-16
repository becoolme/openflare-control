/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Team-deletion TOCTOU regression e2e. The deletion counts workers and
 * containers outside its transaction as a fast path; the authoritative check
 * is the in-transaction recount taken under the same advisory locks the
 * creation paths serialize on. These tests drive both interleavings
 * deterministically with session-level advisory locks:
 *
 *  - an insert landing between the fast-path count and the recount must make
 *    the deletion fail instead of orphaning the row, and
 *  - a creation whose critical section starts after a committed deletion
 *    must fail instead of inserting into the reusable team id.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool, type PoolClient } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import type { BundleStore } from 'openflare-control'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'team-deletion-race-token'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('team deletion creation race e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `race-${suffix}`
  const auth = { authorization: `Bearer ${TOKEN}` }
  const json = { ...auth, 'content-type': 'application/json' }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: createSecretsCipher('test-secrets-cipher-key-0001'),
      signing: resolvePlaneSigningKey('race-signing-secret-0123456789abcdef'),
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

  const createTeam = async (teamId: string) => {
    expect((await call('POST', '/api/v1/teams', { teamId, name: 'Race' })).status).toBe(201)
  }

  /** Hold the creation-serialization advisory locks at session scope. */
  async function holdCreationLocks(teamId: string): Promise<PoolClient> {
    const client = await pool.connect()
    await client.query('select pg_advisory_lock(hashtextextended($1, 0))', [
      `plane-worker-team:${teamId}`,
    ])
    await client.query('select pg_advisory_lock(hashtextextended($1, 0))', [`projects:${teamId}`])
    return client
  }

  async function releaseCreationLocks(client: PoolClient): Promise<void> {
    await client.query('select pg_advisory_unlock_all()')
    client.release()
  }

  /** Wait until at least one transaction-scoped advisory lock waiter exists. */
  async function waitForAdvisoryWaiter(): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const { rows: lockRows } = await pool.query(
        `select count(*)::int as n from pg_locks
           where locktype='advisory' and not granted`
      )
      if (Number(lockRows[0]?.n ?? 0) > 0) return
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error('Timed out waiting for the deletion/creation to block on the advisory lock')
  }

  it('refuses deletion when a worker lands between the count and the recount', async () => {
    const team = `race-w-${suffix}`
    await createTeam(team)
    const holder = await holdCreationLocks(team)
    const deletion = call('DELETE', `/api/v1/teams/${team}`)
    try {
      await waitForAdvisoryWaiter()
      // Mimics a creation that committed mid-deletion: the row appears after
      // the fast-path count but before the deletion can finish.
      await pool.query(
        `insert into plane_workers (id, team_id, cluster_id, name)
           values ($1,$2,$3,'late-worker')`,
        [`${team}:late-worker`, team, cell]
      )
    } finally {
      await releaseCreationLocks(holder)
    }
    const result = await deletion
    expect(result.status).toBe(409)
    expect(result.body?.error?.code ?? result.body?.code).toBe('OF_TEAM_NOT_EMPTY')
    const [surviving] = (
      await pool.query('select 1 as one from plane_teams where team_id=$1', [team])
    ).rows
    expect(surviving).toBeDefined()
    await pool.query('delete from plane_workers where team_id=$1', [team])
    expect((await call('DELETE', `/api/v1/teams/${team}`)).status).toBe(200)
  })

  it('refuses deletion when a container lands between the count and the recount', async () => {
    const team = `race-c-${suffix}`
    await createTeam(team)
    const projectId = randomUUID()
    const environmentId = randomUUID()
    await pool.query('insert into plane_projects (project_id, team_id, name) values ($1,$2,$3)', [
      projectId,
      team,
      'race',
    ])
    await pool.query(
      'insert into plane_project_environments (environment_id, project_id, name) values ($1,$2,$3)',
      [environmentId, projectId, 'production']
    )
    const holder = await holdCreationLocks(team)
    const deletion = call('DELETE', `/api/v1/teams/${team}`)
    try {
      await waitForAdvisoryWaiter()
      await pool.query(
        `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name)
           values ($1,$2,$3,$4,'late-container')`,
        [randomUUID(), team, cell, environmentId]
      )
    } finally {
      await releaseCreationLocks(holder)
    }
    const result = await deletion
    expect(result.status).toBe(409)
    expect(result.body?.error?.code ?? result.body?.code).toBe('OF_TEAM_NOT_EMPTY')
    const [surviving] = (
      await pool.query('select 1 as one from plane_teams where team_id=$1', [team])
    ).rows
    expect(surviving).toBeDefined()
    await pool.query('delete from plane_containers where team_id=$1', [team])
    expect((await call('DELETE', `/api/v1/teams/${team}`)).status).toBe(200)
  })

  it('fails a worker creation whose critical section starts after the deletion committed', async () => {
    const team = `race-case2-${suffix}`
    await createTeam(team)
    const holder = await holdCreationLocks(team)
    const creation = call('POST', `/api/v1/cells/${cell}/workers`, {
      teamId: team,
      name: 'orphan-candidate',
    })
    try {
      await waitForAdvisoryWaiter()
      // Mimic the committed deletion: the team row is gone before the
      // creation's locked critical section begins.
      await pool.query('delete from plane_teams where team_id=$1', [team])
    } finally {
      await releaseCreationLocks(holder)
    }
    const result = await creation
    expect(result.status).toBe(404)
    const [orphan] = (
      await pool.query('select 1 as one from plane_workers where team_id=$1', [team])
    ).rows
    expect(orphan).toBeUndefined()
  })
})
