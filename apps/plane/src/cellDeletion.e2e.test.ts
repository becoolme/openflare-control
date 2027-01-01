/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Cell-deletion cleanup regression e2e: rows keyed only by the cell id must
 * not survive the deletion, because a re-created cell id would otherwise
 * inherit state the previous incarnation planted.
 */
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import type { BundleStore } from 'openflare-control'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'cell-deletion-token'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('cell deletion cleanup e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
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
      signing: resolvePlaneSigningKey('cell-del-signing-secret-0123456789ab'),
    })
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

  it('removes the cell alarm snapshot when the cell is deleted', async () => {
    const cell = `alarm-${suffix}`
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    // The snapshot write path is the cell-authenticated internal push; the
    // row shape is what matters here, so seed it exactly as that route does.
    await pool.query(
      `insert into plane_cell_alarm_snapshots (cell_id, updated_at, payload)
         values ($1, now(), $2::jsonb)`,
      [cell, JSON.stringify({ entries: [], unknown: [], truncated: [], observed: [] })]
    )
    expect((await call('DELETE', `/api/v1/cells/${cell}`)).status).toBe(200)
    const [orphan] = (
      await pool.query('select 1 as one from plane_cell_alarm_snapshots where cell_id=$1', [cell])
    ).rows
    expect(orphan).toBeUndefined()
  })
})
