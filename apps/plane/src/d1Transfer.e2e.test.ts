/**
 * D1 transfer (EXPORT/IMPORT) chain: admin enqueue + capability gate +
 * per-database serialization, streaming artifact upload/download with
 * digest verification, ack-time reference verification, signed download
 * URLs, and retention pruning. Requires DATABASE_URL; skipped otherwise.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import type { BundleStore } from 'openflare-control'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import {
  D1_TRANSFER_ARTIFACT_ID_SHAPE,
  D1_TRANSFER_BYTES_HEADER,
  D1_TRANSFER_SHA256_HEADER,
  MemoryD1TransferArtifactStore,
  pruneD1TransferArtifacts,
} from './d1TransferArtifacts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'd1-transfer-token-0123456789'
const CELL_TOKEN = 'd1-transfer-cell-token-0123456789'
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(key: string, body: Uint8Array) {
    this.objects.set(key.slice(key.lastIndexOf('/') + 1), body)
    return { key, sha256: sha256(body) }
  }
  async has(key: string) {
    return this.objects.has(key.slice(key.lastIndexOf('/') + 1))
  }
  async get(key: string) {
    const body = this.objects.get(key.slice(key.lastIndexOf('/') + 1))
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

maybe('d1 transfer management+internal API', () => {
  let pool: Pool
  let store: ReturnType<typeof createPlaneStore>
  let app: ReturnType<typeof createApp>
  let artifactStore: MemoryD1TransferArtifactStore
  const suffix = Math.random().toString(16).slice(2, 10)
  const cell = `dt${suffix}`
  const team = `team-${suffix}`
  const databaseId = `db${suffix}aaaaaaaaaaaaaaaa`.slice(0, 26).padEnd(26, 'a')
  const base = `/api/v1/cells/${cell}`
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  const cellAuth = { authorization: `Bearer ${CELL_TOKEN}` }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    store = createPlaneStore(pool)
    artifactStore = new MemoryD1TransferArtifactStore()
    app = createApp({
      metrics: testMetricsStore(),
      store,
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('d1-transfer-signing-0123456789abcdef'),
      secrets: createSecretsCipher('d1-transfer-secrets-key-00000000001'),
      d1TransferArtifactStore: artifactStore,
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
    )
    await pool.query(
      'insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2) on conflict (cell_id) do nothing',
      [cell, sha256(CELL_TOKEN)]
    )
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'DT' })).status).toBe(201)
    // Database row: direct insert keeps the test focused on transfer.
    await pool.query(
      `insert into plane_d1_databases (database_id, team_id, cluster_id, name)
       values ($1,$2,$3,$4) on conflict do nothing`,
      [databaseId, team, cell, 'xferdb']
    )
  })
  afterAll(async () => {
    await pool.end()
  })

  async function call(method: string, path: string, body?: unknown, headers = json) {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function callBytes(
    method: string,
    path: string,
    bytes: Uint8Array,
    headers: Record<string, string>
  ) {
    const res = await app.request(path, {
      method,
      headers,
      body: bytes.slice().buffer as ArrayBuffer,
    })
    return res
  }

  async function setCaps(caps: Record<string, unknown>) {
    await pool.query('update plane_cells set capabilities=$2 where cluster_id=$1', [
      cell,
      JSON.stringify(caps),
    ])
  }

  it('capability gate fails closed, then admits once d1Transfer is claimed', async () => {
    await setCaps({ d1: true, d1CellOps: true })
    const denied = await call('POST', `${base}/d1/databases/${databaseId}/export`, {})
    expect(denied.status).toBe(409)
    await setCaps({ d1: true, d1CellOps: true, d1Transfer: true })
    const ok = await call('POST', `${base}/d1/databases/${databaseId}/export`, { mode: 'full' })
    expect(ok.status).toBe(202)
    expect(ok.body.data.channel).toBe('cell')
    // Serialization: a second export on the same database is refused while pending.
    const conflict = await call('POST', `${base}/d1/databases/${databaseId}/export`, {})
    expect(conflict.status).toBe(409)
    // Strict body validation.
    const badMode = await call('POST', `${base}/d1/databases/${databaseId}/export`, {
      mode: 'everything',
    })
    expect(badMode.status).toBe(400)
    const dupTables = await call('POST', `${base}/d1/databases/${databaseId}/export`, {
      tables: ['a', 'a'],
    })
    expect(dupTables.status).toBe(400)
    const unknownKey = await call('POST', `${base}/d1/databases/${databaseId}/export`, {
      surprise: 1,
    })
    expect(unknownKey.status).toBe(400)
  })

  it('export upload streams, verifies digests, and the ack validates the reference', async () => {
    // There is a PENDING export op from the previous test; find it.
    const { rows } = await pool.query(
      `select id from plane_cell_ops where cell_id=$1 and kind='EXPORT' and status='PENDING'`,
      [cell]
    )
    const opId = rows[0]!.id as string
    const script = new TextEncoder().encode('CREATE TABLE t(id);\nINSERT INTO t VALUES (1);\n')
    const digest = sha256(script)
    // Wrong digest fails closed, no metadata row appears.
    const wrong = await callBytes(
      'PUT',
      `/api/internal/clusters/${cell}/of/d1-transfer-artifacts/${opId}`,
      script,
      {
        ...cellAuth,
        'content-type': 'application/octet-stream',
        [D1_TRANSFER_SHA256_HEADER]: 'f'.repeat(64),
        [D1_TRANSFER_BYTES_HEADER]: String(script.byteLength),
      }
    )
    expect(wrong.status).toBe(400)
    const { rows: noRows } = await pool.query(
      'select artifact_id from plane_d1_transfer_artifacts where op_id=$1',
      [opId]
    )
    expect(noRows.length).toBe(0)
    // Honest upload succeeds.
    const good = await callBytes(
      'PUT',
      `/api/internal/clusters/${cell}/of/d1-transfer-artifacts/${opId}`,
      script,
      {
        ...cellAuth,
        'content-type': 'application/octet-stream',
        [D1_TRANSFER_SHA256_HEADER]: digest,
        [D1_TRANSFER_BYTES_HEADER]: String(script.byteLength),
      }
    )
    expect(good.status).toBe(200)
    const uploaded = await good.json()
    const artifactId = uploaded.data.artifactId
    expect(D1_TRANSFER_ARTIFACT_ID_SHAPE.test(artifactId)).toBe(true)

    // A DONE ack whose digest does not match the stored metadata is malformed.
    const { rows: seqRows } = await pool.query('select seq from plane_cell_ops where id=$1', [opId])
    const seq = Number(seqRows[0]!.seq)
    const badAck = await call(
      'POST',
      `/api/internal/clusters/${cell}/of/cell-ops/ack`,
      {
        acks: [
          {
            seq,
            status: 'DONE',
            result: {
              bytes: script.byteLength,
              sha256: 'f'.repeat(64),
              tables: 1,
              mode: 'full',
              artifactRef: { kind: 'plane-d1-transfer-artifact', opId },
            },
          },
        ],
      },
      cellJson()
    )
    expect(badAck.body.data.malformed).toBe(1)
    expect(badAck.body.data.acked).toBe(0)
    // Honest ack lands.
    const goodAck = await call(
      'POST',
      `/api/internal/clusters/${cell}/of/cell-ops/ack`,
      {
        acks: [
          {
            seq,
            status: 'DONE',
            result: {
              bytes: script.byteLength,
              sha256: digest,
              tables: 1,
              mode: 'full',
              artifactRef: { kind: 'plane-d1-transfer-artifact', opId },
            },
          },
        ],
      },
      cellJson()
    )
    expect(goodAck.body.data.acked).toBe(1)
    const { rows: terminal } = await pool.query('select status from plane_cell_ops where id=$1', [
      opId,
    ])
    expect(terminal[0]!.status).toBe('DONE')

    // Signed download URL: minted for the DONE export, streams the bytes,
    // rejects tampering.
    const mint = await call(
      'POST',
      `${base}/d1/databases/${databaseId}/exports/${opId}/download-url`,
      {}
    )
    expect(mint.status).toBe(200)
    const path = mint.body.data.path as string
    expect(path.startsWith(`/api/d1-transfer-download/${artifactId}?`)).toBe(true)
    const dl = await app.request(path)
    expect(dl.status).toBe(200)
    expect(dl.headers.get(D1_TRANSFER_SHA256_HEADER)).toBe(digest)
    const bytes = new Uint8Array(await dl.arrayBuffer())
    expect(sha256(bytes)).toBe(digest)
    // Tampered signature and expiry both fail closed — uniformly 401,
    // since the signature is the only credential this endpoint consults.
    const tampered = path.replace(/sig=[0-9a-f]{2}/, 'sig=00')
    expect((await app.request(tampered)).status).toBe(401)
    const expired = path.replace(/exp=\d+/, 'exp=1')
    expect((await app.request(expired)).status).toBe(401)
  })

  function cellJson() {
    return { authorization: `Bearer ${CELL_TOKEN}`, 'content-type': 'application/json' }
  }

  it('import asset upload, dispatch binding, and cell download verify end-to-end', async () => {
    const script = new TextEncoder().encode('INSERT INTO t VALUES (42);\n')
    const upload = await callBytes(
      'POST',
      `${base}/d1/databases/${databaseId}/import-assets`,
      script,
      { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/octet-stream' }
    )
    expect(upload.status).toBe(201)
    const asset = await upload.json()
    expect(D1_TRANSFER_ARTIFACT_ID_SHAPE.test(asset.data.assetId)).toBe(true)
    expect(asset.data.sha256).toBe(sha256(script))

    // Dispatch binds the asset exactly once.
    const dispatch = await call('POST', `${base}/d1/databases/${databaseId}/import`, {
      assetId: asset.data.assetId,
    })
    expect(dispatch.status).toBe(202)
    const opId = dispatch.body.data.opId as string
    // The payload is the server-side attestation, not client input.
    const { rows } = await pool.query('select payload from plane_cell_ops where id=$1', [opId])
    expect(rows[0]!.payload.sha256).toBe(sha256(script))
    expect(Number(rows[0]!.payload.bytes)).toBe(script.byteLength)
    // Re-binding is refused.
    const rebound = await call('POST', `${base}/d1/databases/${databaseId}/import`, {
      assetId: asset.data.assetId,
    })
    expect(rebound.status).toBe(409)

    // The cell downloads the artifact bytes with digest headers.
    const dl = await app.request(
      `/api/internal/clusters/${cell}/of/d1-transfer-artifacts/${asset.data.assetId}`,
      { headers: cellAuth }
    )
    expect(dl.status).toBe(200)
    const bytes = new Uint8Array(await dl.arrayBuffer())
    expect(sha256(bytes)).toBe(sha256(script))
    expect(dl.headers.get(D1_TRANSFER_SHA256_HEADER)).toBe(sha256(script))

    // Another cell never reads it.
    const otherCell = `zz${suffix}`
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict do nothing',
      [otherCell]
    )
    await pool.query(
      'insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2) on conflict do nothing',
      [otherCell, sha256(CELL_TOKEN)]
    )
    const wrongCell = await app.request(
      `/api/internal/clusters/${otherCell}/of/d1-transfer-artifacts/${asset.data.assetId}`,
      { headers: cellAuth }
    )
    expect(wrongCell.status).toBe(404)
  })

  it('unauthenticated surfaces stay closed', async () => {
    expect(
      (
        await app.request(
          `/api/internal/clusters/${cell}/of/d1-transfer-artifacts/${'0'.repeat(26)}`
        )
      ).status
    ).toBe(401)
    expect((await app.request(`/api/d1-transfer-download/${'0'.repeat(26)}`)).status).toBe(401)
  })

  it('prune sweeps orphaned bytes and expires unbound import assets', async () => {
    // Orphaned object: bytes with no metadata row.
    const orphanId = `aa${suffix}aaaaaaaaaaaaaaaa`.slice(0, 26).padEnd(26, 'a')
    await artifactStore.putStream(cell, orphanId, Readable.from([new Uint8Array([1, 2, 3])]), 1024)
    // Unbound import asset uploaded long ago.
    const staleId = `bb${suffix}bbbbbbbbbbbbbbbb`.slice(0, 26).padEnd(26, 'b')
    await artifactStore.putStream(cell, staleId, Readable.from([new Uint8Array([4])]), 1024)
    await pool.query(
      `insert into plane_d1_transfer_artifacts
         (artifact_id, cell_id, team_id, database_id, direction, op_id, sha256, bytes, created_at)
       values ($1,$2,$3,$4,'import',null,$5,1, now() - interval '30 days')`,
      [staleId, cell, team, databaseId, sha256(new Uint8Array([4]))]
    )
    const deleted = await pruneD1TransferArtifacts(pool as never, artifactStore)
    expect(deleted).toBeGreaterThanOrEqual(2)
    expect(await artifactStore.stat(cell, orphanId)).toBeNull()
    expect(await artifactStore.stat(cell, staleId)).toBeNull()
    const { rows } = await pool.query(
      'select artifact_id from plane_d1_transfer_artifacts where artifact_id=$1',
      [staleId]
    )
    expect(rows.length).toBe(0)
  })
})
