/**
 * CELL_BOOTSTRAP publication: a fresh cell's first desired pull signs an
 * initial publication inside the cell row lock, so the controller has a
 * revision to ack and its capabilities reach the control plane. Without it
 * capability-gated deploys (e.g. containers) deadlock on fresh cells.
 *
 * Stability contract:
 *  - exactly one bootstrap publication no matter how many concurrent pulls
 *  - repeat pulls never create more publications
 *  - a cell that already has publications is untouched
 *  - signing disabled -> legacy 404, no writes
 */
import { createHash } from 'node:crypto'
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
const TOKEN = 'bootstrap-e2e-token'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('cell bootstrap publication e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `boot-${suffix}`
  const auth = { authorization: `Bearer ${TOKEN}` }

  const desiredPath = (cellId: string) => `/api/internal/clusters/${cellId}/vrt/desired`

  async function provisionCell(cellId: string) {
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cellId]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cellId, createHash('sha256').update(TOKEN).digest('hex')]
    )
  }

  const publicationRows = async (cellId: string) =>
    (
      await pool.query(
        'select revision, cause from plane_publications where cell_id=$1 order by revision',
        [cellId]
      )
    ).rows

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
      signing: resolvePlaneSigningKey('bootstrap-signing-secret-0123456789abcdef'),
    })
    await provisionCell(cell)
  })
  afterAll(async () => {
    await pool.end()
  })

  it('signs exactly one bootstrap under concurrent first pulls and never again', async () => {
    // Ten concurrent first pulls race the bootstrap; the cell row lock and
    // the in-lock existence check must produce exactly one publication.
    const first = await Promise.all(
      Array.from({ length: 10 }, () => app.request(desiredPath(cell), { headers: auth }))
    )
    for (const res of first) expect(res.status).toBe(200)
    const rows = await publicationRows(cell)
    expect(rows.length).toBe(1)
    expect(rows[0].cause).toBe('CELL_BOOTSTRAP')

    // Repeat pulls never write again.
    const again = await app.request(desiredPath(cell), { headers: auth })
    expect(again.status).toBe(200)
    expect((await publicationRows(cell)).length).toBe(1)
  })

  it('bootstrap envelope is ackable and carries capabilities end to end', async () => {
    const res = await app.request(desiredPath(cell), { headers: auth })
    expect(res.status).toBe(200)
    const envelope = (await res.json()) as { revision: number }
    expect(envelope.revision).toBe(1)

    // The digests the cell echoes are the server-recorded publication fields.
    const pub = await pool.query(
      'select payload_digest, envelope_digest from plane_publications where cell_id=$1 and revision=$2',
      [cell, envelope.revision]
    )
    const { payload_digest: payloadDigest, envelope_digest: envelopeDigest } = pub.rows[0]

    const ack = await app.request(`${desiredPath(cell)}/ack`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        revision: envelope.revision,
        payloadDigest,
        envelopeDigest,
        fenceRevision: envelope.revision,
        status: 'APPLIED',
        capabilities: { cron: true, assets: true, containers: true },
        podsApplied: true,
      }),
    })
    expect(ack.status).toBe(200)

    const rows = await pool.query('select capabilities from plane_cells where cell_id=$1', [cell])
    expect(rows.rows[0].capabilities?.containers).toBe(true)
  })

  it('cell without signing configured keeps the legacy 404', async () => {
    const noSignApp = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: createSecretsCipher('test-secrets-cipher-key-0001'),
    })
    const nosignCell = `boot-nosign-${suffix}`
    await provisionCell(nosignCell)
    const res = await noSignApp.request(desiredPath(nosignCell), { headers: auth })
    expect(res.status).toBe(404)
    expect((await publicationRows(nosignCell)).length).toBe(0)
  })
})
