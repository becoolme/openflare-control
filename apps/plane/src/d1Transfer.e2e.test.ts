/**
 * D1 transfer (EXPORT/IMPORT) chain: admin enqueue + capability gate +
 * per-database serialization, streaming artifact upload/download with
 * digest verification, ack-time reference verification, signed download
 * URLs, and retention pruning. Requires DATABASE_URL; skipped otherwise.
 */
import { createHash, randomUUID } from 'node:crypto'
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

function concatTestBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, part) => n + part.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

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
  const csvDatabaseId = `dc${suffix}cccccccccccccccc`.slice(0, 26).padEnd(26, 'c')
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
    await pool.query(
      `insert into plane_d1_databases (database_id, team_id, cluster_id, name)
       values ($1,$2,$3,$4) on conflict do nothing`,
      [csvDatabaseId, team, cell, 'csvdb']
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

  /** The page the cell actually executes: tenant attribution rides the op
   *  row, never the payload (transfer payloads reject unknown keys). */
  async function pullCellOps(): Promise<Record<string, unknown>[]> {
    const res = await app.request(`/api/internal/clusters/${cell}/of/cell-ops`, {
      headers: cellAuth,
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data?: { ops?: Record<string, unknown>[] } }
    return body.data?.ops ?? []
  }

  it('capability gate fails closed, then admits once d1Transfer is claimed', async () => {
    await setCaps({ d1: true, d1CellOps: true })
    const denied = await call('POST', `${base}/d1/databases/${databaseId}/export`, {})
    expect(denied.status).toBe(409)
    const deniedCsv = await callBytes(
      'POST',
      `${base}/d1/databases/${csvDatabaseId}/import-assets/csv?table=people`,
      new TextEncoder().encode('id\n1\n'),
      { authorization: `Bearer ${TOKEN}`, 'content-type': 'text/csv' }
    )
    expect(deniedCsv.status).toBe(409)
    await setCaps({ d1: true, d1CellOps: true, d1Transfer: true })
    const ok = await call('POST', `${base}/d1/databases/${databaseId}/export`, { mode: 'full' })
    expect(ok.status).toBe(202)
    expect(ok.body.data.channel).toBe('cell')
    // The cell reads the tenant from the op row, not the payload: the EXPORT
    // payload schema is strictly mode/tables, so this is the only place the
    // control-plane-attested tenant can reach of-sql's quota attribution.
    const exportOp = (await pullCellOps()).find((op) => op.id === ok.body.data.opId)
    expect(exportOp?.kind).toBe('EXPORT')
    expect(exportOp?.resourceKey).toBe(databaseId)
    expect(exportOp?.tenantId).toBe(team)
    expect(exportOp?.payload).toEqual({ mode: 'full' })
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

    // Replay and conflict must be decided before a byte lands: neither may
    // store a new object. The artifact ids are random per attempt, so an
    // unreferenced copy is never reusable — it is pure volume exhaustion.
    const objectsBefore = (await artifactStore.list()).filter((o) => o.cellId === cell).length
    const replay = await callBytes(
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
    expect(replay.status).toBe(200)
    expect((await replay.json()).data.artifactId).toBe(artifactId)
    const conflict = await callBytes(
      'PUT',
      `/api/internal/clusters/${cell}/of/d1-transfer-artifacts/${opId}`,
      script,
      {
        ...cellAuth,
        'content-type': 'application/octet-stream',
        [D1_TRANSFER_SHA256_HEADER]: 'e'.repeat(64),
        [D1_TRANSFER_BYTES_HEADER]: String(script.byteLength),
      }
    )
    expect(conflict.status).toBe(409)
    expect((await artifactStore.list()).filter((o) => o.cellId === cell).length).toBe(objectsBefore)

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
    // Flip the first signature nibble so the value always changes (a fixed
    // replacement like `sig=00` is a no-op whenever the real signature
    // already starts with those characters).
    const tampered = path.replace(
      /sig=([0-9a-f])/,
      (_m, c: string) => `sig=${c === '0' ? '1' : '0'}`
    )
    expect(tampered).not.toBe(path)
    expect((await app.request(tampered)).status).toBe(401)
    const expired = path.replace(/exp=\d+/, 'exp=1')
    expect((await app.request(expired)).status).toBe(401)
  })

  function cellJson() {
    return { authorization: `Bearer ${CELL_TOKEN}`, 'content-type': 'application/json' }
  }

  class FailingStore extends MemoryD1TransferArtifactStore {
    override async putStream(): Promise<{ sha256: string; bytes: number }> {
      throw new Error('ENOSPC: no space left on device')
    }
  }

  it('keeps a storage outage retryable while the byte cap stays a client error', async () => {
    const queued = await call('POST', `${base}/d1/databases/${databaseId}/export`, { mode: 'full' })
    expect(queued.status).toBe(202)
    const { rows } = await pool.query(
      `select id from plane_cell_ops
        where cell_id=$1 and kind='EXPORT' and status='PENDING' order by seq desc limit 1`,
      [cell]
    )
    const opId = rows[0]!.id as string
    try {
      const script = new TextEncoder().encode('CREATE TABLE t(id);\n')
      const headers = {
        ...cellAuth,
        'content-type': 'application/octet-stream',
        [D1_TRANSFER_SHA256_HEADER]: sha256(script),
        [D1_TRANSFER_BYTES_HEADER]: String(script.byteLength),
      }
      const appDeps = {
        metrics: testMetricsStore(),
        store,
        pool,
        bundleStore: new MemoryBundles(),
        adminToken: TOKEN,
        signing: resolvePlaneSigningKey('d1-transfer-signing-0123456789abcdef'),
        secrets: createSecretsCipher('d1-transfer-secrets-key-00000000001'),
      }
      const failing = createApp({ ...appDeps, d1TransferArtifactStore: new FailingStore() })
      const failure = await failing.request(
        `/api/internal/clusters/${cell}/of/d1-transfer-artifacts/${opId}`,
        { method: 'PUT', headers, body: script.slice().buffer as ArrayBuffer }
      )
      expect(failure.status).toBe(503)
      expect((await failure.json()).error.code).toBe('OF_D1_TRANSFER_STORAGE_UNAVAILABLE')
      expect(
        (
          await pool.query('select artifact_id from plane_d1_transfer_artifacts where op_id=$1', [
            opId,
          ])
        ).rowCount
      ).toBe(0)

      // Genuine overflow past the configured cap is still a 413: the store sees
      // more bytes than maxBytes even though the declared count fits the cap.
      const tiny = createApp({
        ...appDeps,
        d1TransferArtifactStore: artifactStore,
        d1TransferArtifactMaxBytes: 8,
      })
      const big = new TextEncoder().encode('x'.repeat(16))
      const overflow = await tiny.request(
        `/api/internal/clusters/${cell}/of/d1-transfer-artifacts/${opId}`,
        {
          method: 'PUT',
          headers: {
            ...cellAuth,
            'content-type': 'application/octet-stream',
            [D1_TRANSFER_SHA256_HEADER]: sha256(big),
            [D1_TRANSFER_BYTES_HEADER]: '4',
          },
          body: big.slice().buffer as ArrayBuffer,
        }
      )
      expect(overflow.status).toBe(413)
    } finally {
      // The per-database export serialization would otherwise block the next
      // test's import dispatch on this database.
      await pool.query('delete from plane_cell_ops where id=$1', [opId])
    }
  })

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
    // IMPORT takes the same transfer path and needs the same tenant.
    const importOp = (await pullCellOps()).find((op) => op.id === opId)
    expect(importOp?.kind).toBe('IMPORT')
    expect(importOp?.resourceKey).toBe(databaseId)
    expect(importOp?.tenantId).toBe(team)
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

  it('CSV conversion reuses the import artifact chain with honest input attestations', async () => {
    const csv = 'id,name,note\n1,"a,b","héllo\nthere"\n2,\\N,""\n'
    const csvBytes = new TextEncoder().encode(csv)
    const upload = await callBytes(
      'POST',
      `${base}/d1/databases/${csvDatabaseId}/import-assets/csv?table=people&nullValue=%5CN`,
      csvBytes,
      { authorization: `Bearer ${TOKEN}`, 'content-type': 'text/csv; charset=utf-8' }
    )
    expect(upload.status).toBe(201)
    const converted = await upload.json()
    expect(converted.data.rows).toBe(2)
    expect(converted.data.columns).toEqual(['id', 'name', 'note'])
    expect(converted.data.table).toBe('people')
    expect(converted.data.inputBytes).toBe(csvBytes.byteLength)
    expect(converted.data.inputSha256).toBe(sha256(csvBytes))
    expect(converted.data.bytes).toBeGreaterThan(0)
    expect(converted.data.sha256).toMatch(/^[0-9a-f]{64}$/)

    const stream = await artifactStore.createReadStream(cell, converted.data.assetId)
    expect(stream).not.toBeNull()
    const parts: Uint8Array[] = []
    for await (const chunk of stream as AsyncIterable<Uint8Array>) parts.push(chunk)
    const sqlBytes = concatTestBytes(parts)
    expect(sha256(sqlBytes)).toBe(converted.data.sha256)
    const sql = Buffer.from(sqlBytes).toString('utf8')
    expect(sql).toContain('INSERT INTO "people" ("id","name","note") VALUES')
    expect(sql).toContain("'héllo\nthere'")
    expect(sql).toContain("VALUES('2',NULL,'')")

    // The converted asset dispatches through the unchanged SQL IMPORT endpoint;
    // its op payload is still only the plane-attested artifact reference.
    const dispatch = await call('POST', `${base}/d1/databases/${csvDatabaseId}/import`, {
      assetId: converted.data.assetId,
    })
    expect(dispatch.status).toBe(202)
    const { rows } = await pool.query('select payload, kind from plane_cell_ops where id=$1', [
      dispatch.body.data.opId,
    ])
    expect(rows[0]!.kind).toBe('IMPORT')
    expect(rows[0]!.payload).toEqual({
      assetId: converted.data.assetId,
      sha256: converted.data.sha256,
      bytes: converted.data.bytes,
    })
  })

  it('CSV conversion failures are typed and mint no artifact metadata', async () => {
    const csvBase = `${base}/d1/databases/${csvDatabaseId}/import-assets/csv`
    const countArtifacts = async () =>
      Number(
        (
          await pool.query(
            `select count(*)::int as n from plane_d1_transfer_artifacts
              where cell_id=$1 and database_id=$2 and direction='import'`,
            [cell, csvDatabaseId]
          )
        ).rows[0]!.n
      )
    const before = await countArtifacts()

    const invalidUtf8 = await callBytes(
      'POST',
      `${csvBase}?table=people`,
      new Uint8Array([0x61, 0x0a, 0xff]),
      { authorization: `Bearer ${TOKEN}`, 'content-type': 'text/csv' }
    )
    expect(invalidUtf8.status).toBe(400)
    expect((await invalidUtf8.json()).error.code).toBe('OF_D1_CSV_INVALID_UTF8')

    const arity = await callBytes(
      'POST',
      `${csvBase}?table=people`,
      new TextEncoder().encode('a,b\n1\n'),
      { authorization: `Bearer ${TOKEN}`, 'content-type': 'text/csv' }
    )
    expect(arity.status).toBe(400)
    expect((await arity.json()).error.code).toBe('OF_D1_CSV_ROW_ARITY')

    const charset = await callBytes(
      'POST',
      `${csvBase}?table=people`,
      new TextEncoder().encode('a\n1\n'),
      { authorization: `Bearer ${TOKEN}`, 'content-type': 'text/csv; charset=latin1' }
    )
    expect(charset.status).toBe(400)
    expect((await charset.json()).error.code).toBe('OF_D1_CSV_INVALID_UTF8')

    const noRows = await callBytes(
      'POST',
      `${csvBase}?table=people`,
      new TextEncoder().encode('a,b\n'),
      { authorization: `Bearer ${TOKEN}`, 'content-type': 'text/csv' }
    )
    expect(noRows.status).toBe(400)
    expect((await noRows.json()).error.code).toBe('OF_D1_CSV_NO_ROWS')
    expect(await countArtifacts()).toBe(before)
  })

  it('bounds import uploads by the per-team aggregate quota', async () => {
    await setCaps({ d1: true, d1CellOps: true, d1Transfer: true })
    // A small-quota plane: byte ceiling 128, artifact ceiling 2. Neither cap
    // is reachable through one upload (the per-artifact cap is far larger),
    // so every refusal below is the aggregate control the audit asked for.
    const small = createApp({
      metrics: testMetricsStore(),
      store,
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('d1-transfer-signing-0123456789abcdef'),
      secrets: createSecretsCipher('d1-transfer-secrets-key-00000000001'),
      d1TransferArtifactStore: new MemoryD1TransferArtifactStore(),
      d1TransferTeamQuotaBytes: 128,
      d1TransferTeamMaxArtifacts: 2,
    })
    const upload = (bytes: number, db = databaseId) =>
      small.request(`${base}/d1/databases/${db}/import-assets`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          'content-type': 'application/octet-stream',
          'content-length': String(bytes),
        },
        body: new Uint8Array(bytes).slice().buffer as ArrayBuffer,
      })

    // A dedicated team: sibling tests in this file store transfer artifacts
    // for the shared team, and the quota honestly counts every live byte.
    const qteam = `qteam-${suffix}`
    expect((await call('POST', '/api/v1/teams', { teamId: qteam, name: 'DTQ' })).status).toBe(201)
    const qdb = `dq${suffix}qqqqqqqqqqqqqqqq`.slice(0, 26).padEnd(26, 'q')
    await pool.query(
      `insert into plane_d1_databases (database_id, team_id, cluster_id, name)
       values ($1,$2,$3,$4) on conflict do nothing`,
      [qdb, qteam, cell, 'xferdbq']
    )
    const qupload = (bytes: number, db = qdb) => upload(bytes, db)

    // First artifact: 96 bytes against a 128 ceiling — admitted.
    expect((await qupload(96)).status).toBe(201)
    // Byte ceiling: 96 + 96 > 128 — refused, and the refusal is typed.
    const overBytes = await qupload(96)
    expect(overBytes.status).toBe(429)
    expect(((await overBytes.json()) as { error: { code: string } }).error.code).toBe(
      'OF_D1_TRANSFER_QUOTA'
    )
    // What fits exactly inside the remaining budget — 128 - 96 = 32 — is
    // still admitted, and that second artifact also fills the count ceiling.
    expect((await qupload(32)).status).toBe(201)
    // Count ceiling: even a single byte is refused once two artifacts live.
    expect((await qupload(1)).status).toBe(429)

    // The ceiling is per-team: a second team's upload is unaffected.
    const team2 = `team2-${suffix}`
    expect((await call('POST', '/api/v1/teams', { teamId: team2, name: 'DT2' })).status).toBe(201)
    const db2 = `d2${suffix}2222222222222222`.slice(0, 26).padEnd(26, '2')
    await pool.query(
      `insert into plane_d1_databases (database_id, team_id, cluster_id, name)
       values ($1,$2,$3,$4) on conflict do nothing`,
      [db2, team2, cell, 'xferdb2']
    )
    expect((await qupload(96, db2)).status).toBe(201)

    // Freeing an artifact re-opens the budget: delete one row (the asset is
    // consumed or pruned in production) and the same upload is admitted.
    await pool.query(`delete from plane_d1_transfer_artifacts where team_id=$1 and bytes=96`, [
      qteam,
    ])
    expect((await qupload(96)).status).toBe(201)
  })

  it('bounds export artifact ingest by the same per-team aggregate quota', async () => {
    await setCaps({ d1: true, d1CellOps: true, d1Transfer: true })
    let entered!: () => void
    let release!: () => void
    const firstUploadEntered = new Promise<void>((resolve) => {
      entered = resolve
    })
    const firstUploadGate = new Promise<void>((resolve) => {
      release = resolve
    })
    let uploadWrites = 0
    class PausingStore extends MemoryD1TransferArtifactStore {
      override async putStream(
        cellId: string,
        artifactId: string,
        source: Readable,
        maxBytes: number
      ): Promise<{ sha256: string; bytes: number }> {
        const stored = await super.putStream(cellId, artifactId, source, maxBytes)
        uploadWrites += 1
        if (uploadWrites === 1) {
          entered()
          await firstUploadGate
        }
        return stored
      }
    }
    const quotaStore = new PausingStore()
    const small = createApp({
      metrics: testMetricsStore(),
      store,
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('d1-transfer-signing-0123456789abcdef'),
      secrets: createSecretsCipher('d1-transfer-secrets-key-00000000001'),
      d1TransferArtifactStore: quotaStore,
      d1TransferTeamQuotaBytes: 128,
      d1TransferTeamMaxArtifacts: 8,
    })
    const xteam = `xteam-${suffix}`
    expect((await call('POST', '/api/v1/teams', { teamId: xteam, name: 'DTX' })).status).toBe(201)
    const xdb = `dx${suffix}xxxxxxxxxxxxxxxx`.slice(0, 26).padEnd(26, 'x')
    await pool.query(
      `insert into plane_d1_databases (database_id, team_id, cluster_id, name)
       values ($1,$2,$3,$4) on conflict do nothing`,
      [xdb, xteam, cell, 'xferdbx']
    )

    const queued = await small.request(`${base}/d1/databases/${xdb}/export`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({}),
    })
    expect(queued.status).toBe(202)
    const opId = ((await queued.json()) as { data: { opId: string } }).data.opId

    // Hold a 96-byte import after its bytes are stored but before its metadata
    // row commits. Export ingest enters through the internal cell router, but
    // it must still see the management router's in-flight reservation: at this
    // instant there is no durable import row for a rows-only check to count.
    const importBytes = new Uint8Array(96).fill(1)
    const imported = Promise.resolve(
      small.request(`${base}/d1/databases/${xdb}/import-assets`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          'content-type': 'application/octet-stream',
          'content-length': String(importBytes.byteLength),
        },
        body: importBytes.slice().buffer as ArrayBuffer,
      })
    )
    try {
      const enteredOrFailed = await Promise.race([
        firstUploadEntered.then(() => 'entered' as const),
        imported.then((response) => `import finished:${response.status}`),
      ])
      expect(enteredOrFailed).toBe('entered')

      const exportBytes = new Uint8Array(96).fill(2)
      const objectsBefore = (await quotaStore.list()).filter((o) => o.cellId === cell).length
      const upload = await small.request(
        `/api/internal/clusters/${cell}/of/d1-transfer-artifacts/${opId}`,
        {
          method: 'PUT',
          headers: {
            ...cellAuth,
            'content-type': 'application/octet-stream',
            [D1_TRANSFER_SHA256_HEADER]: sha256(exportBytes),
            [D1_TRANSFER_BYTES_HEADER]: String(exportBytes.byteLength),
          },
          body: exportBytes.slice().buffer as ArrayBuffer,
        }
      )
      expect(upload.status).toBe(429)
      expect(((await upload.json()) as { error: { code: string } }).error.code).toBe(
        'OF_D1_TRANSFER_QUOTA'
      )
      const { rows: artifactRows } = await pool.query(
        'select artifact_id from plane_d1_transfer_artifacts where op_id=$1',
        [opId]
      )
      expect(artifactRows.length).toBe(0)
      expect((await quotaStore.list()).filter((o) => o.cellId === cell).length).toBe(objectsBefore)
    } finally {
      release()
    }
    expect((await imported).status).toBe(201)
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

  it('a failed artifact metadata insert deletes the stored bytes instead of orphaning them', async () => {
    await setCaps({ d1: true, d1CellOps: true, d1Transfer: true })
    const failingStore = new MemoryD1TransferArtifactStore()
    const failingPool = new Proxy(pool, {
      get(target, prop) {
        if (prop === 'query') {
          return async (...args: unknown[]) => {
            if (String(args[0]).includes('insert into plane_d1_transfer_artifacts')) {
              throw new Error('injected metadata insert failure')
            }
            return (target.query as (...a: unknown[]) => Promise<unknown>)(...args)
          }
        }
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }) as unknown as Pool
    const failingApp = createApp({
      metrics: testMetricsStore(),
      store,
      pool: failingPool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('d1-transfer-signing-0123456789abcdef'),
      secrets: createSecretsCipher('d1-transfer-secrets-key-00000000001'),
      d1TransferArtifactStore: failingStore,
    })
    const script = new TextEncoder().encode('INSERT INTO t VALUES (7);\n')
    const upload = await failingApp.request(`${base}/d1/databases/${databaseId}/import-assets`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/octet-stream' },
      body: script.slice().buffer as ArrayBuffer,
    })
    expect(upload.status).toBeGreaterThanOrEqual(500)
    // The bytes landed in the store before the insert failed; the
    // quota ledger (rows + reservations) cannot see them, so the
    // handler must delete them itself.
    expect(await failingStore.list()).toEqual([])

    const csv = await failingApp.request(
      `${base}/d1/databases/${csvDatabaseId}/import-assets/csv?table=people`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'text/csv' },
        body: new TextEncoder().encode('id\n1\n').slice().buffer as ArrayBuffer,
      }
    )
    expect(csv.status).toBeGreaterThanOrEqual(500)
    expect(await failingStore.list()).toEqual([])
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
    const deleted = await pruneD1TransferArtifacts(pool as never, artifactStore, {
      orphanGraceMs: 0,
    })
    expect(deleted).toBeGreaterThanOrEqual(2)
    expect(await artifactStore.stat(cell, orphanId)).toBeNull()
    expect(await artifactStore.stat(cell, staleId)).toBeNull()
    const { rows } = await pool.query(
      'select artifact_id from plane_d1_transfer_artifacts where artifact_id=$1',
      [staleId]
    )
    expect(rows.length).toBe(0)
  })

  // Seed a live database with a DONE export, mint a signed URL, and prove
  // it downloads — the baseline every revocation scenario below breaks.
  async function seedSignedExport(databaseIdValue: string, teamIdValue: string, mark: string) {
    await pool.query(
      `insert into plane_d1_databases (database_id, team_id, cluster_id, name)
       values ($1,$2,$3,$4) on conflict do nothing`,
      [databaseIdValue, teamIdValue, cell, `revoked-${mark}`]
    )
    const opId = randomUUID()
    await pool.query(
      `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, status)
       values ($1,$2,'',$3,'EXPORT',$4,'DONE')`,
      [opId, cell, databaseIdValue, JSON.stringify({})]
    )
    const script = new TextEncoder().encode(`CREATE TABLE revoked_${mark}(id);\n`)
    const artifactId = `${mark}${suffix}cccccccccccccccc`.slice(0, 26).padEnd(26, 'c')
    await artifactStore.putStream(cell, artifactId, Readable.from([script]), 1024)
    await pool.query(
      `insert into plane_d1_transfer_artifacts
         (artifact_id, cell_id, team_id, database_id, direction, op_id, sha256, bytes)
       values ($1,$2,$3,$4,'export',$5,$6,$7)`,
      [artifactId, cell, teamIdValue, databaseIdValue, opId, sha256(script), script.byteLength]
    )
    const mint = await call(
      'POST',
      `${base}/d1/databases/${databaseIdValue}/exports/${opId}/download-url`,
      {}
    )
    expect(mint.status).toBe(200)
    const path = mint.body.data.path as string
    expect((await app.request(path)).status).toBe(200)
    return { opId, artifactId, path }
  }

  const revokedDbId = (mark: string) =>
    `d${mark}${suffix}dddddddddddddd`.slice(0, 26).padEnd(26, 'd')

  it('signed download stops when the live database row is gone, even if the artifact survives', async () => {
    const databaseIdValue = revokedDbId('ea')
    const seeded = await seedSignedExport(databaseIdValue, team, 'ea')
    // Simulate a catalog deletion that leaves the EXPORT op and artifact
    // row/bytes behind (the pre-fix DROP/team-delete state): the verify
    // must re-join the live database row and refuse.
    await pool.query('delete from plane_d1_databases where database_id=$1', [databaseIdValue])
    const { rows } = await pool.query(
      'select artifact_id from plane_d1_transfer_artifacts where artifact_id=$1',
      [seeded.artifactId]
    )
    expect(rows.length).toBe(1)
    expect((await app.request(seeded.path)).status).toBe(404)
    // Minting is refused too: no live database, no new URL.
    expect(
      (
        await call(
          'POST',
          `${base}/d1/databases/${databaseIdValue}/exports/${seeded.opId}/download-url`,
          {}
        )
      ).status
    ).toBe(404)
    // Clean up the orphaned fixture rows/bytes.
    await pool.query('delete from plane_cell_ops where id=$1', [seeded.opId])
    await artifactStore.delete(cell, seeded.artifactId)
  })

  it('a byte-count mismatch on download fails 410 without opening a stream', async () => {
    const seeded = await seedSignedExport(revokedDbId('ed'), team, 'ed')
    // Corrupt the stored bytes so stat size disagrees with the attested
    // row, and count stream opens: the 410 path must not open (and leak)
    // a file descriptor per request.
    const files = (artifactStore as unknown as { files: Map<string, Uint8Array> }).files
    files.set(`${cell}/${seeded.artifactId}`, new TextEncoder().encode('x'))
    let streamsOpened = 0
    const original = artifactStore.createReadStream.bind(artifactStore)
    artifactStore.createReadStream = (...args) => {
      streamsOpened += 1
      return original(...args)
    }
    try {
      expect((await app.request(seeded.path)).status).toBe(410)
      expect(streamsOpened).toBe(0)
    } finally {
      artifactStore.createReadStream = original
    }
  })

  it('a successful D1 DROP ack deletes the export artifact row and bytes and revokes the URL', async () => {
    const databaseIdValue = revokedDbId('eb')
    const seeded = await seedSignedExport(databaseIdValue, team, 'eb')
    const dropId = randomUUID()
    const { rows: seqRows } = await pool.query(
      `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload)
       values ($1,$2,'',$3,'DROP',$4) returning seq`,
      [dropId, cell, databaseIdValue, JSON.stringify({ kind: 'd1', tenantId: team })]
    )
    const ack = await call(
      'POST',
      `/api/internal/clusters/${cell}/of/cell-ops/ack`,
      { acks: [{ seq: Number(seqRows[0]!.seq), status: 'DONE', result: { success: true } }] },
      cellJson()
    )
    expect(ack.body.data.acked).toBe(1)
    const { rows: dbRows } = await pool.query(
      'select database_id from plane_d1_databases where database_id=$1',
      [databaseIdValue]
    )
    expect(dbRows.length).toBe(0)
    const { rows: artifactRows } = await pool.query(
      'select artifact_id from plane_d1_transfer_artifacts where artifact_id=$1',
      [seeded.artifactId]
    )
    expect(artifactRows.length).toBe(0)
    expect(await artifactStore.stat(cell, seeded.artifactId)).toBeNull()
    expect((await app.request(seeded.path)).status).toBe(404)
    expect(
      (
        await call(
          'POST',
          `${base}/d1/databases/${databaseIdValue}/exports/${seeded.opId}/download-url`,
          {}
        )
      ).status
    ).toBe(404)
  })

  it('team deletion deletes the export artifact row and bytes, its ops, and revokes the URL', async () => {
    const doomedTeam = `team-${suffix}-del`
    expect(
      (await call('POST', '/api/v1/teams', { teamId: doomedTeam, name: 'DT-del' })).status
    ).toBe(201)
    const databaseIdValue = revokedDbId('ec')
    const seeded = await seedSignedExport(databaseIdValue, doomedTeam, 'ec')
    expect((await call('DELETE', `/api/v1/teams/${doomedTeam}`)).status).toBe(200)
    const { rows: dbRows } = await pool.query(
      'select database_id from plane_d1_databases where database_id=$1',
      [databaseIdValue]
    )
    expect(dbRows.length).toBe(0)
    const { rows: artifactRows } = await pool.query(
      'select artifact_id from plane_d1_transfer_artifacts where artifact_id=$1',
      [seeded.artifactId]
    )
    expect(artifactRows.length).toBe(0)
    const { rows: opRows } = await pool.query('select id from plane_cell_ops where id=$1', [
      seeded.opId,
    ])
    expect(opRows.length).toBe(0)
    expect(await artifactStore.stat(cell, seeded.artifactId)).toBeNull()
    expect((await app.request(seeded.path)).status).toBe(404)
    expect(
      (
        await call(
          'POST',
          `${base}/d1/databases/${databaseIdValue}/exports/${seeded.opId}/download-url`,
          {}
        )
      ).status
    ).toBe(404)
  })
})
