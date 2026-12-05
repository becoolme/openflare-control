/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/** Resource lifecycle critical sections must reuse the connection that holds
 * their advisory lock. This suite intentionally runs on a one-connection pool:
 * before the fix, the first delete waited forever for a second pool connection. */
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'resource-locks-token'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('resource advisory lock connection reuse', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `lock-${suffix}`.slice(0, 63)
  const team = `lockteam-${suffix}`.slice(0, 63)
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  let databaseId = ''

  beforeAll(async () => {
    pool = new Pool({ connectionString: url, max: 1 })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: createSecretsCipher('resource-locks-secrets-key'),
    })
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'Locks' })).status).toBe(201)
    await pool.query('update plane_cells set capabilities=$2 where cluster_id=$1', [
      cell,
      JSON.stringify({ d1: true, d1CellOps: true }),
    ])
    const database = await call('POST', `/api/v1/cells/${cell}/d1/databases`, {
      teamId: team,
      name: 'main',
    })
    expect(database.status).toBe(201)
    databaseId = database.body.data.database.database_id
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

  it('completes concurrent same-resource deletes on a one-connection pool', async () => {
    const responses = await Promise.all(
      Array.from({ length: 4 }, () =>
        call('DELETE', `/api/v1/cells/${cell}/d1/databases/${databaseId}`)
      )
    )
    expect(responses.map((response) => response.status)).toEqual([202, 202, 202, 202])
    expect(new Set(responses.map((response) => response.body.data.opId)).size).toBe(1)

    const normal = await pool.query('select 1::int as ok')
    expect(normal.rows[0]?.ok).toBe(1)
  })
})
