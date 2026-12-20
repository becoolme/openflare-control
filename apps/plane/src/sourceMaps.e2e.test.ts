/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/** Source map upload storage and log-ingest remapping against real Postgres. */
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { applySchema } from './applySchema.js'
import { createSecretsCipher } from './secretsCipher.js'
import { createPlaneStore } from './store.js'
import { createApp } from './routes.js'
import { resolvePlaneSigningKey } from './signing.js'
import { testMetricsStore } from './metrics/testing.js'
import { testLogStore, type LogStore } from './logstore/index.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'source-map-e2e-token-0123456789'
const CELL_TOKEN = 'source-map-cell-token-0123456789'
const auth = { authorization: `Bearer ${TOKEN}` }
const json = { ...auth, 'content-type': 'application/json' }
const sha256 = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(key: string, body: Uint8Array) {
    this.objects.set(key, body)
    return { key, sha256: sha256(body) }
  }
  async has(key: string) {
    return this.objects.has(key)
  }
  async delete(key: string) {
    this.objects.delete(key)
  }
  async get(key: string) {
    const body = this.objects.get(key)
    if (!body) return null
    return {
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(body)
          controller.close()
        },
      }),
      bytes: body.byteLength,
    }
  }
}

maybe('source map upload and log remapping e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let logstore: LogStore
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`.replace(/[^a-z0-9-]/g, '-')
  const cell = `sm-${suffix}`
  const team = `smt-${suffix}`
  const worker = 'app'
  const workerId = `${team}:${worker}`
  const base = `/api/v1/cells/${cell}`
  let bundleDigest = ''
  const sourceMap = JSON.stringify({
    version: 3,
    file: 'worker.js',
    sources: ['src/foo.ts'],
    names: [],
    mappings: 'AAAA',
  })

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await applySchema(pool)
    logstore = testLogStore()
    app = createApp({
      metrics: testMetricsStore(),
      logstore,
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      secrets: createSecretsCipher('source-map-e2e-secret-key-0001'),
      signing: resolvePlaneSigningKey('source-map-e2e-signing-key-0123456789'),
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict do nothing',
      [cell]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
       on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cell, sha256(CELL_TOKEN)]
    )
  })

  afterAll(async () => {
    await pool.query('delete from plane_logs where cell_id=$1', [cell]).catch(() => {})
    await pool.query('delete from plane_cell_tokens where cell_id=$1', [cell]).catch(() => {})
    await pool.query('delete from plane_workers where cluster_id=$1', [cell]).catch(() => {})
    await pool.query('delete from plane_cells where cell_id=$1', [cell]).catch(() => {})
    await pool.query('delete from plane_teams where team_id=$1', [team]).catch(() => {})
    if (bundleDigest) {
      await pool
        .query('delete from plane_bundle_objects where digest=$1', [bundleDigest])
        .catch(() => {})
    }
    logstore.close()
    await pool.end()
  })

  async function call(
    method: string,
    path: string,
    body?: unknown,
    headers = json
  ): Promise<{ status: number; body: any }> {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  it('stores a validated source map privately and remaps exception traces at ingest', async () => {
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: team })).status).toBe(201)
    expect((await call('POST', `${base}/workers`, { teamId: team, name: worker })).status).toBe(201)
    const bundle = new TextEncoder().encode(
      'export default { fetch() { return new Response("ok") } }'
    )
    const digest = sha256(bundle)
    bundleDigest = digest
    const put = await app.request(`${base}/bundles/${digest}`, {
      method: 'PUT',
      headers: auth,
      body: bundle,
    })
    expect(put.status).toBe(201)

    const versionId = `v-${suffix}`
    const invalid = await call('POST', `${base}/teams/${team}/workers/${worker}/versions`, {
      versionId,
      bundleSha256: digest,
      sourceMap: { text: '{"version":3,"sources":["src/foo.ts"],"mappings":"!!!"}' },
    })
    expect(invalid.status).toBe(400)

    const created = await call('POST', `${base}/teams/${team}/workers/${worker}/versions`, {
      versionId,
      bundleSha256: digest,
      sourceMap: { text: sourceMap },
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const stored = await pool.query(
      `select worker_id, sha256, bytes, source_map from plane_bundle_source_maps
        where worker_id=$1 and bundle_sha256=$2`,
      [workerId, digest]
    )
    expect(stored.rows).toHaveLength(1)
    expect(stored.rows[0]).toMatchObject({
      worker_id: workerId,
      sha256: sha256(sourceMap),
      bytes: Buffer.byteLength(sourceMap, 'utf8'),
      source_map: sourceMap,
    })
    // The source map is private: neither the management bundle route nor the
    // cell bundle route serves it.
    const sourceMapDigest = sha256(sourceMap)
    const publicFetch = await app.request(`${base}/bundles/${sourceMapDigest}`, {
      method: 'GET',
      headers: auth,
    })
    expect(publicFetch.status).toBe(404)
    const cellFetch = await app.request(
      `/api/internal/clusters/${cell}/of/bundles/${sourceMapDigest}`,
      { headers: { authorization: `Bearer ${CELL_TOKEN}` } }
    )
    expect(cellFetch.status).toBe(404)

    const raw = 'TypeError: boom\n    at handler (worker.js:1:5)'
    const push = await app.request(`/api/internal/clusters/${cell}/of/logs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${CELL_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        bootId: 'boot-1',
        records: [
          {
            workerId,
            seq: 1,
            tsMs: Date.now(),
            level: 'error',
            kind: 'exception',
            invocationId: 'inv-1',
            message: raw,
          },
          {
            workerId,
            seq: 2,
            tsMs: Date.now(),
            level: 'info',
            kind: 'outcome',
            invocationId: 'inv-1',
            outcome: 'exception',
            meta: { scriptVersion: versionId },
          },
        ],
      }),
    })
    expect(push.status).toBe(200)
    const page = await logstore.query({ cellId: cell, since: Date.now() - 60_000, limit: 10 })
    expect(page.logs.find((row) => row.kind === 'exception')?.message).toBe(
      'TypeError: boom\n    at handler (src/foo.ts:1:1)'
    )

    // A corrupt stored map falls back to the raw trace without dropping the event.
    await pool.query(
      `update plane_bundle_source_maps set source_map=$3, sha256=$4
        where worker_id=$1 and bundle_sha256=$2`,
      [workerId, digest, '{corrupt', sha256('{corrupt')]
    )
    const fallback = await app.request(`/api/internal/clusters/${cell}/of/logs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${CELL_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        bootId: 'boot-1',
        records: [
          {
            workerId,
            seq: 3,
            tsMs: Date.now(),
            level: 'error',
            kind: 'exception',
            invocationId: 'inv-2',
            message: raw,
          },
          {
            workerId,
            seq: 4,
            tsMs: Date.now(),
            level: 'info',
            kind: 'outcome',
            invocationId: 'inv-2',
            outcome: 'exception',
            meta: { scriptVersion: versionId },
          },
        ],
      }),
    })
    expect(fallback.status).toBe(200)
    const afterFallback = await logstore.query({
      cellId: cell,
      since: Date.now() - 60_000,
      limit: 10,
    })
    const rawRows = afterFallback.logs.filter(
      (row) => row.kind === 'exception' && row.invocationId === 'inv-2'
    )
    expect(rawRows).toHaveLength(1)
    expect(rawRows[0]!.message).toBe(raw)
  })
})
