/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
/**
 * Branch coverage for the management API: validation failures, 404/409 paths,
 * malformed ops/log ACKs, missing signing, and cleanup. The happy-path
 * lifecycle lives in api.e2e.test.ts; this file pins the fail-closed edges.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { bundleKeyFor, type BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { MemoryAssetStore } from './assetStore.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { testLogStore, TailHub } from './logstore/index.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'admin-edge-token'
const TEST_SECRETS_CIPHER = createSecretsCipher('test-secrets-cipher-key-0001')
const hyperdriveDnsLookup = async () => [{ address: '93.184.215.14', family: 4 }]
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(_key: string, body: Uint8Array) {
    const digest = sha256(body)
    this.objects.set(digest, body)
    return { key: bundleKeyFor(digest), sha256: digest }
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

maybe('management API edges', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let noSigningApp: ReturnType<typeof createApp>
  let assets: MemoryAssetStore
  let assetsApp: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `edge-${suffix}`
  const provisionCellToken = async (cellId: string) => {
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
  const team = `team-${suffix}`
  const worker = 'w'
  const hostname = `h-${suffix}.example.test`
  const auth = { authorization: `Bearer ${TOKEN}` }
  const json = { ...auth, 'content-type': 'application/json' }
  const base = `/api/v1/cells/${cell}`
  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    const deps = {
      metrics: testMetricsStore(),
      logstore: testLogStore(),
      tailHub: new TailHub(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      secrets: TEST_SECRETS_CIPHER,
      hyperdriveDnsLookup,
      activationAckTimeoutMs: 0,
    }
    app = createApp({
      ...deps,
      signing: resolvePlaneSigningKey('edge-signing-secret-0123456789abcdef'),
    })
    noSigningApp = createApp(deps)
    assets = new MemoryAssetStore()
    assetsApp = createApp({ ...deps, assetStore: assets })
    await provisionCellToken(cell)
  })
  afterAll(async () => {
    await pool.end()
  })

  async function call(
    target: ReturnType<typeof createApp>,
    method: string,
    path: string,
    body?: unknown,
    headers = json
  ): Promise<{ status: number; body: any }> {
    const res = await target.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  it('rejects bad auth and malformed resource identifiers', async () => {
    expect((await app.request('/api/v1/cells')).status).toBe(401)
    expect(
      (
        await app.request('/api/v1/cells', {
          headers: { authorization: 'Bearer wrong' },
        })
      ).status
    ).toBe(401)
    expect((await call(app, 'POST', '/api/v1/cells', { cellId: 'INVALID' })).status).toBe(400)
    expect((await call(app, 'DELETE', '/api/v1/cells/nope')).status).toBe(404)
    expect((await call(app, 'GET', `/api/v1/cells/absent-${suffix}`)).status).toBe(404)
  })

  it('rejects a duplicate team create without mutating the existing team', async () => {
    const duplicate = `team-dup-${suffix}`
    const first = await call(app, 'POST', '/api/v1/teams', {
      teamId: duplicate,
      name: 'Original team',
      plan: 'Pro',
    })
    expect(first.status).toBe(201)

    const conflict = await call(app, 'POST', '/api/v1/teams', {
      teamId: duplicate,
      name: 'Overwritten team',
      plan: 'Enterprise',
    })
    expect(conflict.status).toBe(409)
    expect(conflict.body.error.code).toBe('OF_TEAM_EXISTS')

    const readback = await call(app, 'GET', `/api/v1/teams/${duplicate}`)
    expect(readback.status).toBe(200)
    expect(readback.body.data.team.name).toBe('Original team')
    expect(readback.body.data.team.plan).toBe('Pro')
  })

  it('rejects resource creates for missing teams and malformed resource ids', async () => {
    expect((await call(app, 'POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    const ghost = `ghost-${suffix}`
    // Writes must not mint rows under a team that was never created.
    expect((await call(app, 'POST', `${base}/workers`, { teamId: ghost, name: 'w' })).status).toBe(
      404
    )
    expect(
      (await call(app, 'POST', `${base}/d1/databases`, { teamId: ghost, name: 'db' })).status
    ).toBe(404)
    expect(
      (await call(app, 'POST', `${base}/kv/namespaces`, { teamId: ghost, title: 'ns' })).status
    ).toBe(404)
    expect((await call(app, 'POST', `${base}/queues`, { teamId: ghost, name: 'q' })).status).toBe(
      404
    )
    // Path params carrying server-minted ids are shape-checked, not just bound.
    expect((await call(app, 'GET', `${base}/d1/databases/not-an-id`)).status).toBe(400)
    expect((await call(app, 'DELETE', `${base}/queues/not-an-id`)).status).toBe(400)
    expect((await call(app, 'GET', `${base}/hyperdrive/not-an-id`)).status).toBe(400)
    expect((await call(app, 'DELETE', `${base}/kv/namespaces/not-an-id`)).status).toBe(400)
    expect((await call(app, 'DELETE', `${base}/r2/buckets/Bad_Name`)).status).toBe(400)
  })

  it('creates the fixture cell and covers worker/version edges', async () => {
    expect((await call(app, 'POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect((await call(app, 'POST', '/api/v1/teams', { teamId: team, name: 'E2E' })).status).toBe(
      201
    )
    expect(
      (await call(app, 'POST', `/api/v1/cells/${cell}/workers`, { teamId: 'BAD', name: worker }))
        .status
    ).toBe(400)
    const createdWorker = await call(app, 'POST', `${base}/workers`, { teamId: team, name: worker })
    expect(createdWorker.status).toBe(201)
    expect(createdWorker.body.data.worker.compatibilityDate).toBe('2025-01-01')
    expect((await call(app, 'GET', `${base}/teams/${team}/workers/missing`)).status).toBe(404)
    expect(
      (await call(app, 'PATCH', `${base}/teams/${team}/workers/missing`, { status: 'ACTIVE' }))
        .status
    ).toBe(404)
    expect(
      (await call(app, 'GET', `${base}/teams/${team}/workers/${worker}/versions`)).status
    ).toBe(200)
    const bundle = new TextEncoder().encode('edge-v1')
    const digest = sha256(bundle)
    expect(
      (
        await app.request(`${base}/bundles/${digest}`, {
          method: 'PUT',
          headers: auth,
          body: bundle,
        })
      ).status
    ).toBe(201)
    expect(
      (
        await call(app, 'POST', `${base}/teams/${team}/workers/${worker}/versions`, {
          versionId: 'missing-bundle',
          bundleSha256: 'a'.repeat(64),
          vars: {},
        })
      ).status
    ).toBe(409)
    const createdVersion = await call(
      app,
      'POST',
      `${base}/teams/${team}/workers/${worker}/versions`,
      {
        versionId: `v1-${suffix}`,
        bundleSha256: digest,
        bundleBytes: bundle.byteLength,
        vars: {},
      }
    )
    expect(createdVersion.status).toBe(201)
    expect(createdVersion.body.data.version.compatibilityDate).toBe('2025-01-01')

    // Real runtime artifacts: the key is sha256(canonical manifest), not
    // sha256(stored-document bytes). The route must accept that format.
    const runtimeDigest = 'a71da14134a9249da38199c2fc282347a451237a1702c9758214f026a809753f'
    const runtimeBytes = new Uint8Array(
      await readFile(
        new URL('../../../packages/control/test/fixtures/runtime-bundle-v1.json', import.meta.url)
      )
    )
    expect(
      (
        await app.request(`${base}/bundles/${runtimeDigest}`, {
          method: 'PUT',
          headers: auth,
          body: runtimeBytes,
        })
      ).status
    ).toBe(201)
    expect(
      (
        await call(app, 'POST', `${base}/teams/${team}/workers/${worker}/versions`, {
          versionId: 'runtime-v1',
          bundleSha256: runtimeDigest,
          bundleBytes: runtimeBytes.byteLength,
          vars: {},
        })
      ).status
    ).toBe(201)
    const tampered = new Uint8Array(runtimeBytes)
    const flip = tampered.length - 10
    tampered[flip] = (tampered[flip] ?? 0) ^ 1
    expect(
      (
        await app.request(`${base}/bundles/${runtimeDigest}`, {
          method: 'PUT',
          headers: auth,
          body: tampered,
        })
      ).status
    ).toBe(400)
    expect(
      (
        await call(
          app,
          'POST',
          `${base}/teams/${team}/workers/${worker}/versions/missing/activate`,
          {}
        )
      ).status
    ).toBe(404)
    expect(
      (
        await call(app, 'PATCH', `${base}/teams/${team}/workers/${worker}`, {
          entrypoint: 'src/index.ts',
          compatibilityDate: '2025-03-03',
          status: 'ACTIVE',
        })
      ).status
    ).toBe(200)
  })

  it('keeps credentials out of hyperdrive origins, writes and reads', async () => {
    // An origin with embedded userinfo is rejected at write time — a
    // password may itself contain `@`, and whitespace isn't a valid URL.
    for (const origin of [
      'postgres://user:pass@db.example.com:5432/app',
      'postgres://user:p@ss@db.example.com:5432/app',
      ' postgres://db.example.com:5432/app',
      'host=db password=x dbname=app',
    ]) {
      expect(
        (
          await call(app, 'POST', `${base}/hyperdrive`, {
            teamId: team,
            name: 'creds',
            origin,
          })
        ).status
      ).toBe(400)
    }
    // A clean origin round-trips untouched.
    const ok = await call(app, 'POST', `${base}/hyperdrive`, {
      teamId: team,
      name: 'plain',
      origin: 'postgres://db.example.com:5432/app',
    })
    expect(ok.status).toBe(201)
    expect(ok.body.data.hyperdrive.origin).toBe('postgres://db.example.com:5432/app')
    // A legacy row written before the gate still can't echo its password —
    // even when the password itself contains `@`.
    await pool.query(
      `insert into plane_hyperdrives (hyperdrive_id, team_id, cluster_id, name, origin)
       values ($1, $2, $3, 'legacy', 'postgres://u:p@ss@h/db')`,
      [sha256(`legacy-${suffix}`).slice(0, 26), team, cell]
    )
    const list = await call(app, 'GET', `${base}/hyperdrive`)
    const legacy = list.body.data.hyperdrives.find((h: { name: string }) => h.name === 'legacy')
    expect(legacy.origin).toBe('postgres://***@h/db')
    expect(legacy.origin).not.toContain('p@ss')
    // The services catalog must mask it too — it is another read path.
    const catalog = await call(app, 'GET', `${base}/services`)
    const entry = catalog.body.data.hyperdrive.find((h: { name: string }) => h.name === 'legacy')
    expect(entry.origin).toBe('postgres://***@h/db')
    expect(entry.origin).not.toContain('p@ss')
    expect((await call(app, 'GET', `${base}/hyperdrive/${'f'.repeat(26)}`)).status).toBe(404)
    // The whole connection (origin + credentials) is replaced in one write.
    const connection = `${base}/hyperdrive/${ok.body.data.hyperdrive.hyperdrive_id}/connection`
    for (const origin of [
      'postgres://u:p@db2.example.com/app2',
      'postgres://db2.example.com/app2?connect_timeout=10',
      'postgres://db2.example.com/app2?sslmode=required',
    ]) {
      expect(
        (await call(app, 'PUT', connection, { origin, user: 'u', password: 'p' })).status
      ).toBe(400)
    }
    // A libpq sslmode the runtime understands is accepted and stored verbatim.
    const withSslmode = await call(app, 'PUT', connection, {
      origin: 'postgres://db2.example.com/app2?sslmode=require',
      user: 'u',
      password: 'p',
    })
    expect(withSslmode.status).toBe(200)
    expect(withSslmode.body.data.hyperdrive.origin).toBe(
      'postgres://db2.example.com/app2?sslmode=require'
    )
    const moved = await call(app, 'PUT', connection, {
      origin: 'postgres://db2.example.com:6543/app2',
      user: 'u2',
      password: 'hunter2-secret',
    })
    expect(moved.status).toBe(200)
    expect(moved.body.data.hyperdrive.origin).toBe('postgres://db2.example.com:6543/app2')
    expect(moved.body.data.hyperdrive.credentialConfigured).toBe(true)
    expect(JSON.stringify(moved.body)).not.toContain('hunter2-secret')
    expect(
      (
        await call(app, 'PUT', `${base}/hyperdrive/${'f'.repeat(26)}/connection`, {
          origin: 'postgres://db2.example.com/app2',
          user: 'u',
          password: 'p',
        })
      ).status
    ).toBe(404)
    // Bound-worker listing: empty for an unbound config, 404 for unknown ids.
    const bound = await call(
      app,
      'GET',
      `${base}/hyperdrive/${ok.body.data.hyperdrive.hyperdrive_id}/workers`
    )
    expect(bound.status).toBe(200)
    expect(bound.body.data.workers).toEqual([])
    expect((await call(app, 'GET', `${base}/hyperdrive/${'f'.repeat(26)}/workers`)).status).toBe(
      404
    )
  })

  it('covers vars/secrets/hostname validation and conflicts', async () => {
    expect(
      (
        await call(app, 'PUT', `${base}/teams/${team}/workers/${worker}/vars/bad key`, {
          value: 'x',
        })
      ).status
    ).toBe(400)
    expect(
      (await call(app, 'PUT', `${base}/teams/${team}/workers/${worker}/vars/K`, {})).status
    ).toBe(400)
    expect(
      (
        await call(app, 'PUT', `${base}/teams/${team}/workers/${worker}/secrets/bad key`, {
          value: 'x',
        })
      ).status
    ).toBe(400)
    expect(
      (await call(app, 'PUT', `${base}/teams/${team}/workers/${worker}/secrets/K`, {})).status
    ).toBe(400)
    expect(
      (
        await call(app, 'POST', `${base}/teams/${team}/workers/${worker}/hostnames`, {
          hostname: 'BAD',
        })
      ).status
    ).toBe(400)
    expect(
      (
        await call(app, 'POST', `${base}/teams/${team}/workers/${worker}/hostnames`, {
          hostname: `${'a'.repeat(64)}.example.test`,
        })
      ).status
    ).toBe(400)
    expect(
      (
        await call(app, 'POST', `${base}/teams/${team}/workers/${worker}/hostnames`, {
          hostname: `${'a'.repeat(63)}.example.test`,
        })
      ).status
    ).toBe(201)
    expect(
      (await call(app, 'POST', `${base}/teams/${team}/workers/missing/hostnames`, { hostname }))
        .status
    ).toBe(404)
    expect(
      (await call(app, 'POST', `${base}/teams/${team}/workers/${worker}/hostnames`, { hostname }))
        .status
    ).toBe(201)
    expect(
      (await call(app, 'POST', `${base}/teams/${team}/workers/${worker}/hostnames`, { hostname }))
        .status
    ).toBe(201)
    expect(
      (
        await call(
          app,
          'DELETE',
          `${base}/teams/${team}/workers/${worker}/hostnames/none.example.test`
        )
      ).status
    ).toBe(404)
  })

  it('covers bundle/publish/publication edges', async () => {
    expect((await call(app, 'GET', `${base}/bundles/${'a'.repeat(64)}`)).status).toBe(404)
    expect((await call(app, 'PUT', `${base}/bundles/nothex`, undefined)).status).toBe(400)
    const bytes = new TextEncoder().encode('edge-bundle')
    const digest = sha256(bytes)
    expect(
      (
        await app.request(`${base}/bundles/${digest}`, {
          method: 'PUT',
          headers: auth,
          body: bytes,
        })
      ).status
    ).toBe(201)
    const mismatch = await app.request(`${base}/bundles/${'a'.repeat(64)}`, {
      method: 'PUT',
      headers: auth,
      body: bytes,
    })
    expect(mismatch.status).toBe(400)
    expect((await call(app, 'GET', `${base}/publications/9999`)).status).toBe(404)
    // Malformed numeric params degrade to 400/default, never to a 500.
    expect((await call(app, 'GET', `${base}/publications/abc`)).status).toBe(400)
    expect((await call(app, 'GET', `${base}/publications?limit=abc`)).status).toBe(200)
    expect((await call(app, 'GET', `${base}/publications?limit=0`)).status).toBe(200)
    // A fractional limit would reach `limit $2` as a non-integer and 500 —
    // degrade to the default instead.
    expect((await call(app, 'GET', `${base}/publications?limit=1.5`)).status).toBe(200)
    expect((await call(noSigningApp, 'POST', `${base}/publish`, {})).status).toBe(501)
    expect((await call(app, 'POST', `${base}/publish`, undefined)).status).toBe(201)
    const published = await call(app, 'POST', `${base}/publish`, { cause: 'EDGE' })
    expect(published.status).toBe(201)
    expect((await call(app, 'GET', `${base}/publications?limit=1`)).status).toBe(200)
    expect((await call(app, 'GET', `${base}/render-inputs`)).status).toBe(200)
  })

  it('covers ops/logs validation and malformed ACKs', async () => {
    expect(
      (
        await call(app, 'POST', `${base}/d1-ops`, {
          databaseId: 'short',
          kind: 'EXECUTE',
          payload: {},
        })
      ).status
    ).toBe(400)
    expect(
      (
        await call(app, 'POST', `${base}/d1-ops`, {
          databaseId: 'a'.repeat(26),
          kind: 'NOPE',
          payload: {},
        })
      ).status
    ).toBe(400)
    // Ops can only target a database that exists on this cell — the
    // dedicated endpoints enforce the same scope check.
    const db = await call(app, 'POST', `${base}/d1/databases`, {
      teamId: team,
      name: `edge-db-${suffix}`.slice(0, 63),
    })
    expect(db.status).toBe(201)
    const databaseId = db.body.data.database.database_id as string
    // Bound-worker listing: empty for an unbound database, 404 for unknown ids.
    const dbWorkers = await call(app, 'GET', `${base}/d1/databases/${databaseId}/workers`)
    expect(dbWorkers.status).toBe(200)
    expect(dbWorkers.body.data.workers).toEqual([])
    expect((await call(app, 'GET', `${base}/d1/databases/${'a'.repeat(26)}/workers`)).status).toBe(
      404
    )
    // expiresAt feeds to_timestamp() — absurd values must be a 400 at the
    // boundary, not a Postgres range-error 500.
    expect(
      (
        await call(app, 'POST', `${base}/d1-ops`, {
          databaseId: 'a'.repeat(26),
          kind: 'EXECUTE',
          payload: {},
          expiresAt: 1e15,
        })
      ).status
    ).toBe(400)
    expect(
      (
        await call(app, 'POST', `${base}/d1-ops`, {
          databaseId: 'a'.repeat(26),
          kind: 'EXECUTE',
          payload: {},
        })
      ).status
    ).toBe(404)
    // Manual DROP would bypass the resource DELETE lifecycle (reference
    // scanning, purge-pending state, catalog retirement and advisory locks).
    expect(
      (
        await call(app, 'POST', `${base}/d1-ops`, {
          databaseId,
          kind: 'DROP',
          payload: {},
        })
      ).status
    ).toBe(400)
    const op = await call(app, 'POST', `${base}/d1-ops`, {
      databaseId,
      kind: 'EXECUTE',
      payload: { sql: 'select 1' },
    })
    expect(op.status).toBe(201)
    const pulled = (await (
      await app.request(`/api/internal/clusters/${cell}/of/d1-ops`, { headers: auth })
    ).json()) as { data: { ops: { seq: number }[] } }
    const ack = await call(
      app,
      'POST',
      `/api/internal/clusters/${cell}/of/d1-ops/ack`,
      {
        acks: [
          { seq: 'bad', status: 'X' },
          { seq: pulled.data.ops[0]!.seq, status: 'FAILED' },
        ],
      },
      json
    )
    expect(ack.body.data).toMatchObject({ acked: 1, malformed: 1 })
    expect((await call(app, 'GET', `${base}/d1-ops?status=FAILED`)).status).toBe(200)

    expect(
      (
        await call(app, 'POST', `${base}/cell-ops`, {
          kind: 'WF_GET',
          workerId: `${team}:${worker}`,
          payload: {},
        })
      ).status
    ).toBe(201)
    const cellOps = (await (
      await app.request(`/api/internal/clusters/${cell}/of/cell-ops`, { headers: auth })
    ).json()) as { data: { ops: { seq: number }[] } }
    const cellAck = await call(
      app,
      'POST',
      `/api/internal/clusters/${cell}/of/cell-ops/ack`,
      {
        acks: [
          { seq: 'bad', status: 'NOPE' },
          { seq: cellOps.data.ops[0]!.seq, status: 'EXPIRED' },
        ],
      },
      json
    )
    expect(cellAck.body.data).toMatchObject({ acked: 1, malformed: 1 })

    const log = await call(
      app,
      'POST',
      `/api/internal/clusters/${cell}/of/logs`,
      {
        podId: 'p',
        bootId: 'b',
        records: [
          { seq: 'bad', workerId: 'w' },
          {
            seq: 1,
            workerId: `${team}:${worker}`,
            tsMs: Date.now(),
            level: 'warn',
            kind: 'k',
            message: 'm',
            truncated: true,
            invocationId: 'inv-edge-1',
            meta: {
              trigger: 'http',
              method: 'GET',
              url: 'https://example.test/path?token=secret',
              status: 200,
              cpuMs: 1,
              wallMs: 4,
              scriptVersion: 'v-edge',
              clientIp: '203.0.113.8',
              geo: { country: 'DE', asn: 64500 },
              headers: { authorization: 'secret', 'user-agent': 'edge-test' },
            },
            fields: { cacheStatus: 'HIT' },
          },
        ],
      },
      json
    )
    expect(log.body.data.accepted).toBe(1)
    expect(log.body.data.fastDrain).toEqual([])
    const latest = await call(app, 'GET', `${base}/logs?limit=1`)
    expect(latest.status).toBe(200)
    // Tailing pages page back with `<tsMs>:<row id>` built from the oldest row.
    const [stored] = latest.body.data.logs
    const older = await call(
      app,
      'GET',
      `${base}/logs?before=${encodeURIComponent(`${stored.tsMs}:${stored.id}`)}`
    )
    expect(older.status).toBe(200)
    expect(older.body.data.logs).toEqual([])
    // A window wider than the store allows is a bad request, not a 500.
    expect(
      (await call(app, 'GET', `${base}/logs?since=${Date.now() - 8 * 24 * 60 * 60 * 1000}`)).status
    ).toBe(400)
    const observability = await call(
      app,
      'GET',
      `/api/v1/observability/logs?team=${team}&workers=${team}:${worker}&where=${encodeURIComponent('fields.cacheStatus = HIT')}`
    )
    expect(observability.status).toBe(200)
    expect(observability.body.data.logs).toHaveLength(1)
    expect(observability.body.data.logs[0]).toMatchObject({
      invocationId: 'inv-edge-1',
      trigger: 'http',
      clientIp: '203.0.113.8',
      country: 'DE',
      asn: 64500,
    })
    expect(observability.body.data.logs[0].meta.url).not.toContain('secret')
    expect(observability.body.data.logs[0].meta.headers).toEqual({ 'user-agent': 'edge-test' })
    expect(
      (await call(app, 'GET', `/api/v1/observability/invocations?team=${team}`)).body.data
        .invocations[0]
    ).toMatchObject({ invocationId: 'inv-edge-1', workerId: `${team}:${worker}` })
    expect(
      (await call(app, 'GET', `/api/v1/observability/invocations/inv-edge-1?team=${team}`)).status
    ).toBe(200)
    expect(
      (await call(app, 'GET', `/api/v1/observability/logs/stats?team=${team}&groupBy=level`)).body
        .data.buckets.length
    ).toBeGreaterThan(0)
    expect(
      (await call(app, 'GET', `/api/v1/observability/fields?team=${team}`)).body.data.fields
    ).toContain('cacheStatus')
    const obsSettings = await call(app, 'GET', '/api/v1/observability/settings')
    expect(obsSettings.status).toBe(200)
    expect(obsSettings.body.data).toEqual({ requestBody: 'allow', logRetentionDays: 7 })
    // A captured request body that arrives with a planted secret unmasked is
    // re-masked server-side before storage.
    const bodyLog = await call(
      app,
      'POST',
      `/api/internal/clusters/${cell}/of/logs`,
      {
        podId: 'p',
        bootId: 'b2',
        records: [
          {
            seq: 1,
            workerId: `${team}:${worker}`,
            tsMs: Date.now(),
            level: 'info',
            kind: 'outcome',
            message: 'done',
            outcome: 'ok',
            status: 200,
            invocationId: 'inv-body-1',
            meta: {
              trigger: 'http',
              method: 'POST',
              url: 'https://example.test/pay',
              requestBody: {
                contentType: 'application/json',
                size: 48,
                truncated: false,
                captured: true,
                masked: {},
                body: JSON.stringify({ user: 'amy', password: 'planted-secret' }),
              },
            },
          },
        ],
      },
      json
    )
    expect(bodyLog.body.data.accepted).toBe(1)
    const bodyDetail = await call(
      app,
      'GET',
      `/api/v1/observability/invocations/inv-body-1?team=${team}`
    )
    expect(bodyDetail.status).toBe(200)
    const storedBody = bodyDetail.body.data.logs[0].meta.requestBody
    expect(storedBody.captured).toBe(true)
    expect(storedBody.body).toContain('[REDACTED]')
    expect(storedBody.body).not.toContain('planted-secret')
    expect(storedBody.masked.key).toBe(1)
    // The invocation listing defaults to the last 24 hours, so a record from
    // two days ago needs an explicit `since` to appear.
    const old = await call(
      app,
      'POST',
      `/api/internal/clusters/${cell}/of/logs`,
      {
        podId: 'p',
        bootId: 'b',
        records: [
          {
            seq: 2,
            workerId: `${team}:${worker}`,
            tsMs: Date.now() - 48 * 3_600_000,
            level: 'info',
            kind: 'k',
            message: 'old',
            invocationId: 'inv-old',
          },
        ],
      },
      json
    )
    expect(old.body.data.accepted).toBe(1)
    const bounded = (await call(app, 'GET', `/api/v1/observability/invocations?team=${team}`)).body
      .data.invocations as { invocationId: string }[]
    expect(bounded.map((row) => row.invocationId)).not.toContain('inv-old')
    // Aggregation windows older than the fixed maximum are refused; widen
    // the window to three days instead to reach the two-day-old record.
    expect(
      (await call(app, 'GET', `/api/v1/observability/invocations?team=${team}&since=0`)).status
    ).toBe(400)
    const widened = (
      await call(
        app,
        'GET',
        `/api/v1/observability/invocations?team=${team}&since=${Date.now() - 72 * 3_600_000}`
      )
    ).body.data.invocations as { invocationId: string }[]
    expect(widened.map((row) => row.invocationId)).toContain('inv-old')
    expect(
      (
        await call(
          app,
          'GET',
          `/api/v1/observability/logs/stats?team=${team}&since=1&until=${Date.now()}&interval=1000`
        )
      ).status
    ).toBe(400)
    const [legacyCount] = (
      await pool.query('select count(*)::int as count from plane_logs where cell_id=$1', [cell])
    ).rows
    expect(legacyCount.count).toBe(0)
    expect((await call(app, 'POST', '/api/v1/maintenance/prune', { keepPerCell: -1 })).status).toBe(
      400
    )
    expect((await call(app, 'POST', '/api/v1/maintenance/prune', { keepPerCell: 0 })).status).toBe(
      200
    )
  })

  it('issues cell-scoped tokens and keeps admin auth separate', async () => {
    const tokenCell = `token-${suffix}`
    const otherCell = `token-other-${suffix}`
    expect((await call(app, 'POST', '/api/v1/cells', { cellId: tokenCell })).status).toBe(201)
    expect((await call(app, 'POST', '/api/v1/cells', { cellId: otherCell })).status).toBe(201)

    const issued = await call(app, 'POST', `/api/v1/cells/${tokenCell}/token`)
    expect(issued.status).toBe(201)
    const token = issued.body.data.token as string
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    const [stored] = (
      await pool.query('select token_hash from plane_cell_tokens where cell_id=$1', [tokenCell])
    ).rows as { token_hash: string }[]
    expect(stored!.token_hash).toBe(sha256(token))
    expect(stored!.token_hash).not.toBe(token)

    const cellAuth = { authorization: `Bearer ${token}` }
    // Each credential is valid only on its own surface.
    expect((await app.request('/api/v1/cells', { headers: cellAuth })).status).toBe(401)
    expect(
      (
        await app.request(`/api/internal/clusters/${tokenCell}/of/desired`, {
          headers: auth,
        })
      ).status
    ).toBe(401)
    expect(
      (
        await app.request(`/api/internal/clusters/${tokenCell}/of/desired`, {
          headers: cellAuth,
        })
      ).status
    ).toBe(200)
    // A cell token is scoped to its own cell id.
    expect(
      (
        await app.request(`/api/internal/clusters/${otherCell}/of/desired`, {
          headers: cellAuth,
        })
      ).status
    ).toBe(401)

    // Rotation invalidates the previous credential immediately.
    const rotated = await call(app, 'POST', `/api/v1/cells/${tokenCell}/token`)
    expect(rotated.status).toBe(201)
    const nextToken = rotated.body.data.token as string
    expect(nextToken).not.toBe(token)
    expect(
      (
        await app.request(`/api/internal/clusters/${tokenCell}/of/desired`, {
          headers: cellAuth,
        })
      ).status
    ).toBe(401)
    expect(
      (
        await app.request(`/api/internal/clusters/${tokenCell}/of/desired`, {
          headers: { authorization: `Bearer ${nextToken}` },
        })
      ).status
    ).toBe(200)
  })

  it('deletes the cell and its cluster-scoped resources', async () => {
    // Seed one of every resource family the cell delete must take with it —
    // re-created cell ids must not resurrect the old catalog.
    expect(
      (
        await call(app, 'POST', `${base}/d1/databases`, {
          teamId: team,
          name: `cascade-db-${suffix}`.slice(0, 63),
        })
      ).status
    ).toBe(201)
    expect(
      (
        await call(app, 'POST', `${base}/kv/namespaces`, {
          teamId: team,
          title: `cascade-kv-${suffix}`.slice(0, 63),
        })
      ).status
    ).toBe(201)
    expect(
      (
        await call(app, 'POST', `${base}/queues`, {
          teamId: team,
          name: `cascade-q-${suffix}`.slice(0, 63),
        })
      ).status
    ).toBe(201)
    expect(
      (
        await call(app, 'POST', `${base}/r2/buckets`, {
          teamId: team,
          bucketName: `cb-${suffix}`.slice(0, 63),
        })
      ).status
    ).toBe(201)
    expect(
      (
        await call(app, 'POST', `${base}/hyperdrive`, {
          teamId: team,
          name: `ch-${suffix}`.slice(0, 63),
          origin: 'postgres://db.example.com:5432/x',
        })
      ).status
    ).toBe(201)
    expect(
      (
        await call(app, 'POST', `${base}/k2/streams`, {
          teamId: team,
          name: `ck_${suffix}`.slice(0, 63),
        })
      ).status
    ).toBe(201)
    const metrics = testMetricsStore()
    const seriesOf = (c: string) =>
      metrics.bucketNames().map((b) => metrics.latestTs(b, { cell: c }))
    const point = { kind: 'gauge' as const, ts: Date.now(), value: 1 }
    metrics.write('cell', [{ ...point, metric: 'hibernated_tenants', labels: { cell } }])
    metrics.write('worker', [
      { ...point, metric: 'inflight', labels: { cell, worker_id: `${team}:w` } },
    ])
    metrics.write('cell', [{ ...point, metric: 'hibernated_tenants', labels: { cell: 'other' } }])
    expect(seriesOf(cell).filter((ts) => ts !== null)).toHaveLength(2)
    await pool.query(
      `insert into plane_cell_resources (cell_id, sampled_at, payload)
       values ($1, now(), '{}'::jsonb)
       on conflict (cell_id) do update set sampled_at=excluded.sampled_at`,
      [cell]
    )

    expect((await call(app, 'DELETE', `${base}/teams/${team}/workers/missing`)).status).toBe(404)
    expect((await call(app, 'DELETE', `/api/v1/cells/${cell}`)).status).toBe(200)
    expect((await call(app, 'DELETE', `/api/v1/cells/${cell}`)).status).toBe(404)

    const orphans = await pool.query(
      `select
         (select count(*)::int from plane_d1_databases where cluster_id=$1) +
         (select count(*)::int from plane_kv_namespaces where cluster_id=$1) +
         (select count(*)::int from plane_queues where cluster_id=$1) +
         (select count(*)::int from plane_k2_streams where cluster_id=$1) +
         (select count(*)::int from plane_r2_buckets where cluster_id=$1) +
         (select count(*)::int from plane_hyperdrives where cluster_id=$1) +
         (select count(*)::int from plane_cell_resources where cell_id=$1) as n`,
      [cell]
    )
    expect(orphans.rows[0]!.n).toBe(0)
    expect(seriesOf(cell).every((ts) => ts === null)).toBe(true)
    expect(metrics.latestTs('cell', { cell: 'other' })).not.toBeNull()

    // Re-creating the same cell id starts with an empty catalog.
    expect((await call(app, 'POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    const list = await call(app, 'GET', `${base}/d1/databases`)
    expect(list.body.data.databases).toHaveLength(0)
    // The cell detail endpoint aggregates counts plus the latest publication.
    const detail = await call(app, 'GET', `/api/v1/cells/${cell}`)
    expect(detail.status).toBe(200)
    expect(detail.body.data.latestPublication).toBeNull()
    const cells = await call(app, 'GET', '/api/v1/cells')
    expect(cells.body.data.cells.some((row: { cellId: string }) => row.cellId === cell)).toBe(true)
  })

  it('pages the external hostname inventory with a stable cursor', async () => {
    const pageWorker = 'hostpage'
    expect(
      (await call(app, 'POST', `${base}/workers`, { teamId: team, name: pageWorker })).status
    ).toBe(201)
    for (const host of ['a.example.com', 'b.example.com', 'c.example.com']) {
      await pool.query(
        `insert into plane_hostnames (id,hostname,worker_id,status,kind,route_enabled)
         values ($1,$2,$3,'VERIFIED','CUSTOM',true)`,
        [`hp-${host}-${suffix}`, host, `${team}:${pageWorker}`]
      )
    }
    const first = await call(app, 'GET', `${base}/hostnames/external?limit=2`)
    expect(first.status).toBe(200)
    expect(first.body.data.hostnames).toEqual(['a.example.com', 'b.example.com'])
    expect(first.body.data.nextCursor).toBe('b.example.com')
    const second = await call(
      app,
      'GET',
      `${base}/hostnames/external?limit=2&cursor=${encodeURIComponent(first.body.data.nextCursor)}`
    )
    expect(second.body.data.hostnames).toEqual(['c.example.com'])
    expect(second.body.data.nextCursor).toBeNull()
    const unpaged = await call(app, 'GET', `${base}/hostnames/external`)
    expect(unpaged.body.data.hostnames).toEqual(['a.example.com', 'b.example.com', 'c.example.com'])
    expect(unpaged.body.data).not.toHaveProperty('nextCursor')
  })

  it('enforces byte and cardinality budgets for worker vars and secrets', async () => {
    const envWorker = 'envcap'
    expect(
      (await call(app, 'POST', `${base}/workers`, { teamId: team, name: envWorker })).status
    ).toBe(201)
    const envBase = `${base}/teams/${team}/workers/${envWorker}`
    expect(
      (await call(app, 'PUT', `${envBase}/vars/TOO_BIG`, { value: 'x'.repeat(5121) })).status
    ).toBe(400)
    expect(
      (await call(app, 'PUT', `${envBase}/secrets/TOO_BIG`, { value: 'x'.repeat(5121) })).status
    ).toBe(400)

    // Seed 126 small vars directly; the API write below must count the whole
    // namespace rather than relying on the size of any one request body.
    await pool.query(
      `insert into plane_vars (worker_id,key,value)
       select $1,'V'||g,'x' from generate_series(1,126) g`,
      [`${team}:${envWorker}`]
    )
    expect((await call(app, 'PUT', `${envBase}/vars/V127`, { value: 'x' })).status).toBe(200)
    expect((await call(app, 'PUT', `${envBase}/secrets/S1`, { value: 'x' })).status).toBe(200)
    const extra = await call(app, 'PUT', `${envBase}/vars/EXTRA`, { value: 'x' })
    expect(extra.status).toBe(409)
    expect(extra.body.error.code).toBe('OF_WORKER_ENV_LIMIT')

    const source = { modules: [{ name: 'main.js', type: 'esModule', text: 'export default {}' }] }
    const vars = Object.fromEntries(Array.from({ length: 128 }, (_, i) => [`D${i}`, 'x']))
    const tooMany = await call(app, 'POST', `${envBase}/deploy-source`, {
      ...source,
      vars,
      activate: false,
      publish: false,
    })
    expect(tooMany.status).toBe(409)
    expect(tooMany.body.error.code).toBe('OF_WORKER_ENV_LIMIT')
    const oversizedDeployVar = await call(app, 'POST', `${envBase}/deploy-source`, {
      ...source,
      vars: { BIG: 'x'.repeat(5121) },
      activate: false,
      publish: false,
    })
    expect(oversizedDeployVar.status).toBe(400)

    const atBudget = await call(app, 'POST', `${envBase}/deploy-source`, {
      ...source,
      vars: Object.fromEntries(Array.from({ length: 127 }, (_, i) => [`E${i}`, 'x'])),
      activate: false,
      publish: false,
    })
    expect(atBudget.status).toBe(201)

    // Activation revalidates the budget because secrets may have been added
    // after the candidate was created (and legacy versions predate the rule).
    const candidate = atBudget.body.data.version.versionId
    await pool.query('insert into plane_secrets (worker_id,key,value) values ($1,$2,$3)', [
      `${team}:${envWorker}`,
      'S2',
      TEST_SECRETS_CIPHER.encrypt('x', secretContexts.workerSecret(`${team}:${envWorker}`, 'S2')),
    ])
    const activation = await call(app, 'POST', `${envBase}/versions/${candidate}/activate`, {})
    expect(activation.status).toBe(409)
    expect(activation.body.error.code).toBe('OF_WORKER_ENV_LIMIT')
  })

  it('pins worker-scoped routes to the :cellId in the path', async () => {
    // The cascade test deleted this cell's workers along with the cell —
    // recreate the team + worker so the scope assertions have a target.
    await call(app, 'POST', '/api/v1/teams', { teamId: team, name: 'scope' })
    expect(
      (await call(app, 'POST', `${base}/workers`, { teamId: team, name: worker })).status
    ).toBe(201)
    // The worker id (`team:name`) is globally unique, so every route must
    // also pin `cluster_id` — otherwise any other cell's path resolves the
    // same worker and mutations land through the wrong cell.
    const other = `other-${suffix}`
    await provisionCellToken(other)
    const otherBase = `/api/v1/cells/${other}/teams/${team}/workers/${worker}`

    expect((await call(app, 'GET', `${otherBase}/vars`)).status).toBe(404)
    expect((await call(app, 'PUT', `${otherBase}/vars/K`, { value: 'x' })).status).toBe(404)
    expect((await call(app, 'DELETE', `${otherBase}/vars/K`)).status).toBe(404)
    expect((await call(app, 'GET', `${otherBase}/secrets`)).status).toBe(404)
    expect((await call(app, 'PUT', `${otherBase}/secrets/K`, { value: 'x' })).status).toBe(404)
    expect((await call(app, 'DELETE', `${otherBase}/secrets/K`)).status).toBe(404)
    expect((await call(app, 'DELETE', `${otherBase}/hostnames/${hostname}`)).status).toBe(404)

    // The same worker stays reachable through its own cell.
    expect((await call(app, 'GET', `${base}/teams/${team}/workers/${worker}/vars`)).status).toBe(
      200
    )

    // Workflows get the same treatment (inserted directly — capability
    // gating is covered in cellReport.e2e).
    await pool.query(
      `insert into plane_workflows (workflow_id, worker_id, team_id, cluster_id, name, class_name)
       values ($1,$2,$3,$4,$5,$6)`,
      [`wf-${suffix}`, `${team}:${worker}`, team, cell, 'wf-scope', 'WfScope']
    )
    const wf = `teams/${team}/workers/${worker}/workflows`
    const otherWf = `/api/v1/cells/${other}/${wf}`
    expect((await call(app, 'GET', otherWf)).body.data.workflows).toHaveLength(0)
    expect((await call(app, 'DELETE', `${otherWf}/wf-scope`)).status).toBe(404)
    expect(
      (
        await call(app, 'POST', `${otherWf}/wf-scope/ops`, {
          kind: 'WF_GET',
          instanceId: 'i-scope',
        })
      ).status
    ).toBe(404)
    expect((await call(app, 'GET', `${otherWf}/wf-scope/stats`)).status).toBe(404)
    expect((await call(app, 'DELETE', `${base}/${wf}/wf-scope`)).status).toBe(200)
  })

  it('validates workflow op payloads before enqueueing them', async () => {
    const name = 'wf-validate'
    await pool.query(
      `insert into plane_workflows (workflow_id, worker_id, team_id, cluster_id, name, class_name)
       values ($1,$2,$3,$4,$5,$6)`,
      [`wfv-${suffix}`, `${team}:${worker}`, team, cell, name, 'WfValidate']
    )
    const path = `${base}/teams/${team}/workers/${worker}/workflows/${name}/ops`
    const countOps = async () =>
      Number(
        (
          await pool.query(
            `select count(*)::int as n from plane_cell_ops
              where cell_id=$1 and worker_id=$2 and resource_key=$3 and kind like 'WF\\_%'`,
            [cell, `${team}:${worker}`, name]
          )
        ).rows[0]!.n
      )
    const before = await countOps()
    const maxInstanceId = 'i'.repeat(100)
    const maxEventType = 'e'.repeat(128)
    const maxPayload = 'x'.repeat(64 * 1024 - 2)
    expect(Buffer.byteLength(JSON.stringify(maxPayload), 'utf8')).toBe(64 * 1024)
    const malformed: unknown[] = [
      { instanceId: 'i-1' },
      { kind: 'WF_NOPE', instanceId: 'i-1' },
      { kind: 'WF_CREATE', params: [] },
      { kind: 'WF_CREATE', params: null },
      { kind: 'WF_CREATE', params: 'scalar' },
      { kind: 'WF_CREATE', instanceId: 'not a valid id' },
      { kind: 'WF_GET' },
      { kind: 'WF_GET', instanceId: 'i'.repeat(101) },
      { kind: 'WF_GET', instanceId: 'i-1', params: {} },
      { kind: 'WF_ACTION', instanceId: 'i-1' },
      { kind: 'WF_ACTION', instanceId: 'i-1', action: 'invalid' },
      { kind: 'WF_ACTION', action: 'pause' },
      { kind: 'WF_EVENT', instanceId: 'i-1' },
      { kind: 'WF_EVENT', instanceId: 'i-1', eventType: 'not a valid type' },
      { kind: 'WF_EVENT', instanceId: 'i-1', eventType: 'e'.repeat(129) },
      {
        kind: 'WF_EVENT',
        instanceId: 'i-1',
        eventType: 'approval',
        payload: `${maxPayload}x`,
      },
      { kind: 'WF_DELETE' },
    ]
    for (const body of malformed) {
      const res = await call(app, 'POST', path, body)
      expect(res.status, JSON.stringify(body)).toBe(400)
    }
    expect(await countOps()).toBe(before)

    const expiresAt = Math.floor(Date.now() / 1000) + 600
    const valid: unknown[] = [
      { kind: 'WF_CREATE' },
      { kind: 'WF_CREATE', instanceId: 'i-create', params: { order: 42 }, expiresAt },
      { kind: 'WF_GET', instanceId: 'i-1' },
      { kind: 'WF_ACTION', instanceId: 'i-1', action: 'pause' },
      { kind: 'WF_EVENT', instanceId: 'i-1', eventType: 'approval' },
      {
        kind: 'WF_EVENT',
        instanceId: 'i-1',
        eventType: 'approval',
        payload: { approved: true },
      },
      {
        kind: 'WF_EVENT',
        instanceId: maxInstanceId,
        eventType: maxEventType,
        payload: maxPayload,
      },
      { kind: 'WF_DELETE', instanceId: 'i-1' },
    ]
    for (const body of valid) {
      const res = await call(app, 'POST', path, body)
      expect(res.status, JSON.stringify(body)).toBe(202)
    }
    expect(await countOps()).toBe(before + valid.length)
    const stored = await pool.query(
      `select kind, payload, expires_at from plane_cell_ops
        where cell_id=$1 and worker_id=$2 and resource_key=$3 and kind like 'WF\\_%'
        order by seq`,
      [cell, `${team}:${worker}`, name]
    )
    expect(stored.rows[1]?.expires_at).toEqual(new Date(expiresAt * 1000))
    expect(stored.rows.slice(0, valid.length).map((row) => [row.kind, row.payload])).toEqual([
      ['WF_CREATE', { workflow: name }],
      ['WF_CREATE', { workflow: name, instanceId: 'i-create', params: { order: 42 } }],
      ['WF_GET', { workflow: name, instanceId: 'i-1' }],
      ['WF_ACTION', { workflow: name, instanceId: 'i-1', action: 'pause' }],
      ['WF_EVENT', { workflow: name, instanceId: 'i-1', eventType: 'approval' }],
      [
        'WF_EVENT',
        { workflow: name, instanceId: 'i-1', eventType: 'approval', payload: { approved: true } },
      ],
      [
        'WF_EVENT',
        {
          workflow: name,
          instanceId: maxInstanceId,
          eventType: maxEventType,
          payload: maxPayload,
        },
      ],
      ['WF_DELETE', { workflow: name, instanceId: 'i-1' }],
    ])
  })

  it('constrains generic cell-ops payloads at the boundary', async () => {
    // Unknown kinds would sit PENDING forever — reject at the boundary.
    expect(
      (await call(app, 'POST', `${base}/cell-ops`, { kind: 'NOPE_KIND', payload: {} })).status
    ).toBe(400)
    // Resource-scoped kinds are minted only by the dedicated per-resource
    // endpoints, which inject tenantId/bucketId/… and resource_key from
    // verified rows — the generic endpoint must not accept them at all.
    for (const kind of ['R2_GET', 'KV_GET', 'STORAGE_PURGE']) {
      expect(
        (
          await call(app, 'POST', `${base}/cell-ops`, {
            kind,
            resourceKey: 'foreign-resource',
            payload: {},
          })
        ).status
      ).toBe(400)
    }
    // Scope fields are server-managed: the dedicated per-resource endpoints
    // inject tenantId/namespaceId/bucketId from verified rows, so a caller
    // must not write them itself.
    for (const key of ['tenantId', 'storageId', 'namespaceId', 'bucketName', 'bucketId']) {
      expect(
        (
          await call(app, 'POST', `${base}/cell-ops`, {
            kind: 'WF_CREATE',
            payload: { [key]: 'x' },
          })
        ).status
      ).toBe(400)
    }
    // workerId, when present, must exist on this cell.
    expect(
      (
        await call(app, 'POST', `${base}/cell-ops`, {
          kind: 'WF_GET',
          workerId: 'other-team:ghost',
          payload: {},
        })
      ).status
    ).toBe(404)
    const other = `other-${suffix}`
    expect(
      (
        await call(app, 'POST', `/api/v1/cells/${other}/cell-ops`, {
          kind: 'WF_GET',
          workerId: `${team}:${worker}`,
          payload: {},
        })
      ).status
    ).toBe(404)
    // A scope-free workflow op still enqueues.
    expect(
      (
        await call(app, 'POST', `${base}/cell-ops`, {
          kind: 'WF_GET',
          workerId: `${team}:${worker}`,
          resourceKey: 'wf-scope',
          payload: { workflow: 'wf-scope', instanceId: 'i-2' },
        })
      ).status
    ).toBe(201)
  })

  it('covers d1 promote ops, writer CAS, and failover reports', async () => {
    // The preceding cascade test deletes and recreates this cell — make the
    // channel credential valid again regardless of suite ordering.
    await provisionCellToken(cell)
    const db = await call(app, 'POST', `${base}/d1/databases`, {
      teamId: team,
      name: `ddb-${suffix}`,
    })
    expect(db.status).toBe(201)
    const databaseId = db.body.data.database.database_id as string

    // Promote input validation happens before the op is queued.
    expect(
      (await call(app, 'POST', `${base}/d1/databases/${databaseId}/promote`, { expectedEpoch: 2 }))
        .status
    ).toBe(400)
    expect(
      (
        await call(app, 'POST', `${base}/d1/databases/${databaseId}/promote`, {
          writerAddr: 'ftp://x',
        })
      ).status
    ).toBe(400)
    const promote = await call(app, 'POST', `${base}/d1/databases/${databaseId}/promote`, {
      expectedEpoch: 2,
      expectedLsn: 9,
      writerAddr: 'https://w1.example.com',
      reason: 'test',
    })
    expect(promote.status).toBe(202)
    // A second promote is refused while one is still pending.
    expect((await call(app, 'POST', `${base}/d1/databases/${databaseId}/promote`, {})).status).toBe(
      409
    )

    const pendingSeq = async () => {
      const pulled = (await (
        await app.request(`/api/internal/clusters/${cell}/of/d1-ops`, { headers: auth })
      ).json()) as { data: { ops: { seq: number; kind: string }[] } }
      return pulled.data.ops.find((o) => o.kind === 'PROMOTE')!.seq
    }
    const ackSeq = (seq: number, result: unknown, target = app) =>
      call(target, 'POST', `/api/internal/clusters/${cell}/of/d1-ops/ack`, {
        acks: [{ seq, status: 'DONE', result }],
      })

    // A DONE ack without a usable writer result is refused and the op stays
    // PENDING: consuming it would lose the promotion, and the cell retries.
    const badSeq = await pendingSeq()
    const bad = await ackSeq(badSeq, { success: false })
    expect(bad.body.data).toMatchObject({ acked: 0, malformed: 1, published: 0 })
    expect(await pendingSeq()).toBe(badSeq)
    // The console cannot queue a second promote while this one is pending.
    expect((await call(app, 'POST', `${base}/d1/databases/${databaseId}/promote`, {})).status).toBe(
      409
    )

    // On a signing-less plane the plane cannot record the publication that
    // makes the new writer visible, so it must not consume the promotion or
    // move the writer either: that would split writes across both writers.
    const unsigned = await ackSeq(
      badSeq,
      { epoch: 5, lsn: 11, writerAddr: 'https://w2.example.com' },
      noSigningApp
    )
    expect(unsigned.body.data).toMatchObject({ acked: 0, malformed: 1, published: 0 })
    let writer = (
      await pool.query(
        'select writer_epoch, writer_addr, writer_lsn from plane_d1_databases where database_id=$1',
        [databaseId]
      )
    ).rows[0] as { writer_epoch: number; writer_addr: string; writer_lsn: number }
    expect(writer).toMatchObject({ writer_epoch: 1, writer_addr: null })

    // Clear the refused op as FAILED so the next promote can queue.
    const cleared = await call(app, 'POST', `/api/internal/clusters/${cell}/of/d1-ops/ack`, {
      acks: [{ seq: badSeq, status: 'FAILED', error: 'cell cannot promote' }],
    })
    expect(cleared.body.data).toMatchObject({ acked: 1, published: 0 })

    // A stale epoch report acks the op but loses the monotonic CAS.
    await call(app, 'POST', `${base}/d1/databases/${databaseId}/promote`, {})
    const stale = await ackSeq(await pendingSeq(), { epoch: 1 })
    expect(stale.body.data).toMatchObject({ acked: 1, published: 0 })

    // A well-formed DONE publishes a new desired revision.
    await call(app, 'POST', `${base}/d1/databases/${databaseId}/promote`, {})
    const good = await ackSeq(await pendingSeq(), {
      epoch: 8,
      writerAddr: 'https://w8.example.com',
    })
    expect(good.body.data).toMatchObject({ acked: 1, published: 1 })
    writer = (
      await pool.query(
        'select writer_epoch, writer_addr, writer_lsn from plane_d1_databases where database_id=$1',
        [databaseId]
      )
    ).rows[0] as { writer_epoch: number; writer_addr: string; writer_lsn: number }
    expect(writer).toMatchObject({ writer_epoch: 8, writer_addr: 'https://w8.example.com' })

    // The cell's automatic-failover report validates its inputs.
    const writerUrl = `/api/internal/clusters/${cell}/of/d1-writer`
    for (const body of [
      {},
      { databaseId: 'short', epoch: 9 },
      { databaseId, epoch: 0 },
      { databaseId, epoch: 9, lsn: -1 },
      { databaseId, epoch: 9, writerAddr: 'no-scheme' },
      { databaseId, epoch: 9, writerAddr: 'https://trailing.example.com/' },
    ]) {
      expect((await call(app, 'POST', writerUrl, body, json)).status).toBe(400)
    }
    const auto = await call(
      app,
      'POST',
      writerUrl,
      { databaseId, epoch: 9, lsn: 3, writerAddr: 'https://w9.example.com' },
      json
    )
    expect(auto.status).toBe(200)
    expect(auto.body.data).toMatchObject({ applied: true, published: true })
    // Replaying the same epoch loses the CAS and republishes nothing.
    const replay = await call(app, 'POST', writerUrl, { databaseId, epoch: 8 }, json)
    expect(replay.body.data).toMatchObject({ applied: false, published: false })
  })

  it('deletes the team and its team-scoped resources', async () => {
    const orphanTeam = `del-${suffix}`
    expect(
      (await call(app, 'POST', '/api/v1/teams', { teamId: orphanTeam, name: 'doomed' })).status
    ).toBe(201)
    // Asset rows + live fs payloads: deleting the team must remove both.
    const manifestBytes = new TextEncoder().encode('{"m":1}')
    const objectBytes = new TextEncoder().encode('payload')
    const manifestDigest = sha256(manifestBytes)
    const objectDigest = sha256(objectBytes)
    await assets.putManifest(orphanTeam, manifestDigest, manifestBytes)
    await assets.putObject(orphanTeam, objectDigest, objectBytes)
    await pool.query(
      `insert into plane_asset_manifests (team_id, digest, total_bytes) values ($1,$2,$3)`,
      [orphanTeam, manifestDigest, manifestBytes.byteLength]
    )
    await pool.query(`insert into plane_asset_objects (team_id, digest, bytes) values ($1,$2,$3)`, [
      orphanTeam,
      objectDigest,
      objectBytes.byteLength,
    ])
    const doomedDb = await call(app, 'POST', `${base}/d1/databases`, {
      teamId: orphanTeam,
      name: `doomed-db-${suffix}`.slice(0, 63),
    })
    expect(doomedDb.status).toBe(201)
    const doomedNs = await call(app, 'POST', `${base}/kv/namespaces`, {
      teamId: orphanTeam,
      title: `doomed-kv-${suffix}`.slice(0, 63),
    })
    expect(doomedNs.status).toBe(201)
    const doomedK2 = await call(app, 'POST', `${base}/k2/streams`, {
      teamId: orphanTeam,
      name: `dk_${suffix}`.slice(0, 63),
    })
    expect(doomedK2.status).toBe(201)
    // Ops keyed by deterministic resource ids must die with the resource —
    // a recreated same-named database/namespace would otherwise inherit
    // the dead team's queued and resulted ops.
    const doomedDbId = doomedDb.body.data.database.database_id as string
    // KV ops key on physical_id (`ofkv_…`), not namespace_id.
    const doomedPhysical = doomedNs.body.data.namespace.physicalId as string
    await pool.query(
      `insert into plane_d1_ops (id, cell_id, database_id, kind, payload)
       values ($1,$2,$3,'EXECUTE','{}'::jsonb)`,
      [randomUUID(), cell, doomedDbId]
    )
    await pool.query(
      `insert into plane_cell_ops (id, cell_id, resource_key, kind, payload)
       values ($1,$2,$3,'KV_GET','{}'::jsonb)`,
      [randomUUID(), cell, doomedPhysical]
    )
    // Worker-scoped ops key on worker_id=`team:name` — the deterministic
    // composite resurrects under a same-named worker after team re-create.
    await pool.query(
      `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload)
       values ($1,$2,$3,'wf-name','WF_GET','{}'::jsonb)`,
      [randomUUID(), cell, `${orphanTeam}:ghost`]
    )
    // Log rows key on the same deterministic worker id: left behind, the
    // recreated team's same-named worker would read the dead tenant's logs.
    const controlWorker = `other-team-${suffix}:ghost`
    await pool.query(
      `insert into plane_logs (cell_id, worker_id, boot_id, seq, ts_ms, message)
       values ($1,$2,'b1',1,1,'dead-tenant-log'), ($1,$3,'b1',1,1,'surviving-log')`,
      [cell, `${orphanTeam}:ghost`, controlWorker]
    )
    // Per-minute meter rollups key on team_id/worker_id with no FK to the
    // team: left behind, a recreated team id would read the dead tenant's
    // usage counters back through a same-named worker.
    await pool.query(
      `insert into plane_meter_usage_rollups
         (bucket_start, cell_id, worker_id, team_id, requests, first_window_start, last_window_start)
       values (now(), $1, $2, $3, 7, now(), now())`,
      [cell, `${orphanTeam}:ghost`, orphanTeam]
    )
    // Alert state rows key on (rule, subject) with team_id carried for every
    // team-scoped rule; the rules cascade but the state rows do not.
    const controlTeam = `other-team-${suffix}`
    await pool.query(
      `insert into plane_metric_alerts (rule, subject, team_id, state, started_at)
       values
         ($3, 'container:c1:i1', $1, 'firing', now()),
         ($4, 'container:c2:i2', $2, 'firing', now())`,
      [orphanTeam, controlTeam, `user:ar_doomed_${suffix}`, `user:ar_control_${suffix}`]
    )
    await pool.query(
      `insert into plane_meter_usage_rollups
         (bucket_start, cell_id, worker_id, team_id, requests, first_window_start, last_window_start)
       values (now(), $1, $2, $3, 9, now(), now())`,
      [cell, controlWorker, controlTeam]
    )
    // An R2 mount row carries the encrypted remote credentials and the
    // namespace reservation; it outlives its bucket by design, so it must
    // still die with the team or the orphaned reservation reattaches to a
    // recreated same-id team.
    await pool.query(
      `insert into plane_r2_mounts (bucket_id, cell_id, team_id, namespace, target, credentials, version, state)
       values ($1,$2,$3,$4,'{}'::jsonb,'enc-cred',$5,'ready')`,
      [randomUUID(), cell, orphanTeam, `ns-${orphanTeam}`.slice(0, 60), randomUUID()]
    )

    expect((await call(assetsApp, 'DELETE', `/api/v1/teams/${orphanTeam}`)).status).toBe(200)
    expect(assets.manifests.size).toBe(0)
    expect(assets.objects.size).toBe(0)
    const orphans = await pool.query(
      `select
         (select count(*)::int from plane_d1_databases where team_id=$1) +
         (select count(*)::int from plane_kv_namespaces where team_id=$1) +
         (select count(*)::int from plane_queues where team_id=$1) +
         (select count(*)::int from plane_k2_streams where team_id=$1) +
         (select count(*)::int from plane_r2_buckets where team_id=$1) +
         (select count(*)::int from plane_r2_mounts where team_id=$1) +
         (select count(*)::int from plane_hyperdrives where team_id=$1) +
         (select count(*)::int from plane_asset_manifests where team_id=$1) +
         (select count(*)::int from plane_asset_objects where team_id=$1) +
         (select count(*)::int from plane_d1_ops where database_id=$2) +
         (select count(*)::int from plane_cell_ops where resource_key=$3) +
         (select count(*)::int from plane_cell_ops where worker_id like $1 || ':%') +
         (select count(*)::int from plane_logs where worker_id like $1 || ':%') +
         (select count(*)::int from plane_meter_usage_rollups where team_id=$1) +
         (select count(*)::int from plane_metric_alerts where team_id=$1) as n`,
      [orphanTeam, doomedDbId, doomedPhysical]
    )
    expect(orphans.rows[0]!.n).toBe(0)
    // The other team's same-shaped rows are untouched.
    const surviving = await pool.query(
      `select count(*)::int as n from plane_logs where worker_id=$1`,
      [controlWorker]
    )
    expect(surviving.rows[0]!.n).toBe(1)
    const survivingAlerts = await pool.query(
      `select count(*)::int as n from plane_metric_alerts where team_id=$1`,
      [controlTeam]
    )
    expect(survivingAlerts.rows[0]!.n).toBe(1)
    const survivingRollups = await pool.query(
      `select count(*)::int as n from plane_meter_usage_rollups where team_id=$1`,
      [controlTeam]
    )
    expect(survivingRollups.rows[0]!.n).toBe(1)
    await pool.query(`delete from plane_logs where worker_id=$1`, [controlWorker])
    await pool.query(`delete from plane_meter_usage_rollups where team_id=$1`, [controlTeam])
    await pool.query(`delete from plane_metric_alerts where team_id=$1`, [controlTeam])
  })

  it('rejects team deletes that are unsafe or unknown', async () => {
    expect((await call(app, 'DELETE', `/api/v1/teams/ghost-${suffix}`)).status).toBe(404)
    // A team that still owns workers refuses to delete.
    const busy = `busy-${suffix}`
    expect((await call(app, 'POST', '/api/v1/teams', { teamId: busy, name: 'b' })).status).toBe(201)
    expect((await call(app, 'POST', `${base}/workers`, { teamId: busy, name: 'w2' })).status).toBe(
      201
    )
    expect((await call(app, 'DELETE', `/api/v1/teams/${busy}`)).status).toBe(409)
  })

  it('still deletes the team when asset fs cleanup fails', async () => {
    // Store deletes are best-effort — rows must go even if the fs throws.
    class FailingAssets extends MemoryAssetStore {
      override async deleteManifest(): Promise<void> {
        throw new Error('fs gone')
      }
      override async deleteObject(): Promise<void> {
        throw new Error('fs gone')
      }
    }
    const failApp = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      secrets: TEST_SECRETS_CIPHER,
      assetStore: new FailingAssets(),
    })
    const doomed = `fs-${suffix}`
    expect((await call(app, 'POST', '/api/v1/teams', { teamId: doomed, name: 'f' })).status).toBe(
      201
    )
    const digest = sha256('x')
    await pool.query(`insert into plane_asset_objects (team_id, digest, bytes) values ($1,$2,1)`, [
      doomed,
      digest,
    ])
    await pool.query(
      `insert into plane_asset_manifests (team_id, digest, total_bytes) values ($1,$2,1)`,
      [doomed, digest]
    )
    expect((await call(failApp, 'DELETE', `/api/v1/teams/${doomed}`)).status).toBe(200)
  })

  it('retires a dropped D1 catalog row only after a successful purge ack', async () => {
    const db = await call(app, 'POST', `${base}/d1/databases`, {
      teamId: team,
      name: `opd-db-${suffix}`,
    })
    expect(db.status).toBe(201)
    const databaseId = db.body.data.database.database_id as string
    await call(app, 'POST', `${base}/d1-ops`, {
      databaseId,
      kind: 'EXECUTE',
      payload: { sql: 'select 1' },
    })
    await pool.query(`update plane_d1_ops set status='DONE' where database_id=$1`, [databaseId])
    await pool.query('update plane_cells set capabilities=$2 where cluster_id=$1', [
      cell,
      JSON.stringify({ d1: true, d1CellOps: true }),
    ])
    const drop = await call(app, 'DELETE', `${base}/d1/databases/${databaseId}`)
    expect(drop.status).toBe(202)
    expect(drop.body.data.status).toBe('PURGE_PENDING')
    const dupe = await call(app, 'DELETE', `${base}/d1/databases/${databaseId}`)
    expect(dupe.status).toBe(202)
    expect(dupe.body.data.opId).toBe(drop.body.data.opId)
    const [dropOp] = (
      await pool.query(
        `select seq from plane_cell_ops
          where cell_id=$1 and kind='DROP' and resource_key=$2 and payload->>'kind'='d1'`,
        [cell, databaseId]
      )
    ).rows
    expect(dropOp).toBeTruthy()
    const ack = await call(app, 'POST', `/api/internal/clusters/${cell}/of/cell-ops/ack`, {
      acks: [{ seq: Number(dropOp.seq), status: 'DONE', result: { success: true, dropped: true } }],
    })
    expect(ack.status).toBe(200)
    expect((await call(app, 'GET', `${base}/d1/databases/${databaseId}`)).status).toBe(404)
    // Random per-incarnation ids make the old deterministic-id op-resurrection
    // attack impossible; historical op rows remain audit data, not ownership.
    expect(
      (
        await pool.query('select count(*)::int as n from plane_d1_ops where database_id=$1', [
          databaseId,
        ])
      ).rows[0]!.n
    ).toBe(1)
    expect((await call(app, 'DELETE', `${base}/d1/databases/${databaseId}`)).status).toBe(404)

    const ns = await call(app, 'POST', `${base}/kv/namespaces`, {
      teamId: team,
      title: `opd-kv-${suffix}`.slice(0, 63),
    })
    expect(ns.status).toBe(201)
    const namespaceId = ns.body.data.namespace.namespaceId as string
    const op = await call(app, 'POST', `${base}/kv/namespaces/${namespaceId}/ops`, {
      kind: 'KV_GET',
      payload: { key: 'k' },
    })
    expect(op.status).toBe(202)
    await pool.query('update plane_cells set capabilities=$2 where cluster_id=$1', [
      cell,
      JSON.stringify({ storagePurge: true, kv: true, r2: true }),
    ])
    const kvDrop = await call(app, 'DELETE', `${base}/kv/namespaces/${namespaceId}`)
    expect(kvDrop.status).toBe(202)
    expect(
      (await pool.query('select 1 from plane_cell_ops where id=$1', [op.body.data.opId])).rowCount
    ).toBe(0)
    const kvDropAck = await call(app, 'POST', `/api/internal/clusters/${cell}/of/cell-ops/ack`, {
      acks: [
        {
          seq: Number(kvDrop.body.data.seq),
          status: 'DONE',
          result: { complete: true, deletedKeys: 0 },
        },
      ],
    })
    expect(kvDropAck.status).toBe(200)
    expect((await call(app, 'GET', `${base}/kv/namespaces/${namespaceId}/ops`)).status).toBe(404)

    const bucket = `opd-b-${suffix}`.slice(0, 63)
    expect(
      (await call(app, 'POST', `${base}/r2/buckets`, { teamId: team, bucketName: bucket })).status
    ).toBe(201)
    const r2op = await call(app, 'POST', `${base}/r2/buckets/${bucket}/ops`, {
      kind: 'R2_GET',
      payload: { key: 'o' },
    })
    expect(r2op.status).toBe(202)
    const r2Drop = await call(app, 'DELETE', `${base}/r2/buckets/${bucket}`)
    expect(r2Drop.status).toBe(202)
    expect(
      (await pool.query('select 1 from plane_cell_ops where id=$1', [r2op.body.data.opId])).rowCount
    ).toBe(0)
    const r2DropAck = await call(app, 'POST', `/api/internal/clusters/${cell}/of/cell-ops/ack`, {
      acks: [
        {
          seq: Number(r2Drop.body.data.seq),
          status: 'DONE',
          result: { complete: true, deletedKeys: 0 },
        },
      ],
    })
    expect(r2DropAck.status).toBe(200)

    await pool.query(
      `insert into plane_workflows (workflow_id, worker_id, team_id, cluster_id, name, class_name)
       values ($1,$2,$3,$4,$5,$6)`,
      [`wfd-${suffix}`, `${team}:${worker}`, team, cell, 'wf-opd', 'WfOpd']
    )
    const wfBase = `${base}/teams/${team}/workers/${worker}/workflows`
    const wfOp = await call(app, 'POST', `${wfBase}/wf-opd/ops`, {
      kind: 'WF_GET',
      instanceId: 'i-opd',
    })
    expect(wfOp.status).toBe(202)
    expect((await call(app, 'DELETE', `${wfBase}/wf-opd`)).status).toBe(200)
    expect(
      (
        await pool.query(
          `select count(*)::int as n from plane_cell_ops
            where cell_id=$1 and resource_key='wf-opd' and kind like 'WF\\_%'`,
          [cell]
        )
      ).rows[0]!.n
    ).toBe(0)
    // Deleting an absent bucket/workflow still reports 404.
    expect((await call(app, 'DELETE', `${base}/r2/buckets/${bucket}`)).status).toBe(404)
    expect((await call(app, 'DELETE', `${wfBase}/wf-opd`)).status).toBe(404)
  })
  it('serves the D1 writer/promotions and the latest DO alarm snapshot', async () => {
    const pageCell = `ops-page-${suffix}`
    await provisionCellToken(pageCell)
    const pageBase = `/api/v1/cells/${pageCell}`

    const created = await call(app, 'POST', `${pageBase}/d1/databases`, {
      teamId: team,
      name: `writer-${suffix}`,
    })
    expect(created.status).toBe(201)
    const databaseId = created.body.data.database.database_id as string

    const promoted = await call(app, 'POST', `${pageBase}/d1/databases/${databaseId}/promote`, {
      reason: 'console contract',
    })
    expect(promoted.status).toBe(202)

    const detail = await call(app, 'GET', `${pageBase}/d1/databases/${databaseId}/promotions`)
    expect(detail.status).toBe(200)
    expect(detail.body.data.writer).toMatchObject({ epoch: 1, addr: null, lsn: null })
    expect(detail.body.data.promotions).toHaveLength(1)
    expect(detail.body.data.promotions[0]).toMatchObject({
      kind: 'PROMOTE',
      status: 'PENDING',
    })

    // A known cell without a snapshot answers an empty one; an unknown cell is a 404.
    const empty = await call(app, 'GET', `${pageBase}/do-alarms`)
    expect(empty.status).toBe(200)
    expect(empty.body.data).toEqual({
      updatedAt: null,
      snapshot: { entries: [], unknown: [], truncated: [], observed: [] },
    })
    expect((await call(app, 'GET', '/api/v1/cells/no-such-cell/do-alarms')).status).toBe(404)

    const snapshot = {
      entries: [
        {
          tenantId: 't1',
          workerId: 'w1',
          classKey: 'a'.repeat(64),
          objectId: 'object-1',
          atMs: 1_800_000_000_000,
          observedAtMs: 1_799_999_000_000,
        },
      ],
      unknown: [{ tenantId: 't1', workerId: 'w2', classKey: 'b'.repeat(64) }],
      truncated: [],
      observed: [{ tenantId: 't1', workerId: 'w1', classKey: 'a'.repeat(64) }],
    }
    const pushed = await call(app, 'POST', `/api/internal/clusters/${pageCell}/of/alarms`, snapshot)
    expect(pushed.status).toBe(200)

    const alarms = await call(app, 'GET', `${pageBase}/do-alarms`)
    expect(alarms.status).toBe(200)
    expect(alarms.body.data.snapshot).toEqual(snapshot)
    expect(typeof alarms.body.data.updatedAt).toBe('string')
  })

  it('serves host metrics to the admin token only', async () => {
    const node = `host-${suffix}`
    const ts = Date.now() - 60_000
    const g = (metric: string, value: number, labels: Record<string, string> = {}) => ({
      metric,
      kind: 'gauge' as const,
      labels: { node, ...labels },
      ts,
      value,
    })
    testMetricsStore().write('host', [
      g('cpu_usage_ratio', 0.25),
      g('load1', 1.5),
      g('mem_total_bytes', 1000),
      g('mem_available_bytes', 400),
      g('disk_total_bytes', 2000, { mount: '/' }),
      g('disk_free_bytes', 500, { mount: '/' }),
      g('plane_error_export_overflow_total', 2),
      g('plane_table_rows', 42, { cell: 'plane', table: 'plane_logs' }),
      g('plane_table_bytes', 4096, { cell: 'plane', table: 'plane_logs' }),
      g('plane_job_duration_seconds_sum', 5, { cell: 'plane', job: 'retention' }),
      g('plane_job_duration_seconds_count', 1, { cell: 'plane', job: 'retention' }),
      g('plane_job_skipped_total', 1, {
        cell: 'plane',
        job: 'retention',
        outcome: 'skipped_overlap',
      }),
    ])
    const path = `/api/v1/metrics/host?node=${node}&from=${ts - 60_000}&to=${ts + 60_000}`
    const ok = await call(app, 'GET', path, undefined, json)
    expect(ok.status).toBe(200)
    expect(ok.body.data.nodes).toContain(node)
    const latest = (metric: string) =>
      ok.body.data.series
        .find((s: any) => s.metric === metric)
        ?.points.map((p: any) => p.v)
        .find((v: unknown) => v !== null)
    expect(latest('cpu_usage_ratio')).toBeCloseTo(0.25)
    expect(latest('load1')).toBeCloseTo(1.5)
    expect(latest('mem_used_ratio')).toBeCloseTo(0.6)
    expect(latest('disk_used_ratio')).toBeCloseTo(0.75)
    expect(latest('plane_error_export_overflow_total')).toBeCloseTo(2)
    expect(latest('plane_table_rows')).toBe(42)
    expect(latest('plane_table_bytes')).toBe(4096)
    expect(latest('plane_job_duration_seconds_sum')).toBe(5)
    expect(latest('plane_job_skipped_total')).toBe(1)
    expect(ok.body.data.series.find((s: any) => s.metric === 'disk_used_ratio').labels).toEqual({
      node,
      mount: '/',
    })
    expect(ok.body.data.series.find((s: any) => s.metric === 'plane_table_rows').labels).toEqual({
      cell: 'plane',
      node,
      table: 'plane_logs',
    })
    expect(
      ok.body.data.series.find((s: any) => s.metric === 'plane_job_duration_seconds_sum').labels
    ).toEqual({ cell: 'plane', node, job: 'retention' })

    // A team-scoped key is authenticated, then refused.
    const minted = await call(app, 'POST', '/api/v1/api-keys', {
      label: `host-${suffix}`,
      scopes: ['workers:read'],
    })
    expect(minted.status).toBe(201)
    const keyAuth = { ...json, authorization: `Bearer ${minted.body.data.key.token}` }
    expect((await call(app, 'GET', path, undefined, keyAuth)).status).toBe(403)
    expect(
      (await call(app, 'GET', path, undefined, { ...json, authorization: 'Bearer wrong' })).status
    ).toBe(401)

    for (const bad of ['from=2000&to=1000', 'from=0&to=999999999999999', 'step=abc']) {
      expect((await call(app, 'GET', `/api/v1/metrics/host?${bad}`, undefined, json)).status).toBe(
        400
      )
    }
  })

  it('lists every machine node whatever node narrows, and not growth-only ones', async () => {
    const cellNode = `cell-node-${suffix}`
    const planeNode = `plane-node-${suffix}`
    const growthOnly = `growth-only-${suffix}`
    const ts = Date.now() - 60_000
    const g = (
      node: string,
      metric: string,
      value: number,
      labels: Record<string, string> = {}
    ) => ({
      metric,
      kind: 'gauge' as const,
      labels: { node, ...labels },
      ts,
      value,
    })
    testMetricsStore().write('host', [
      g(cellNode, 'cpu_usage_ratio', 0.5, { cell: `c-${suffix}` }),
      g(cellNode, 'mem_total_bytes', 1000, { cell: `c-${suffix}` }),
      g(cellNode, 'mem_available_bytes', 400, { cell: `c-${suffix}` }),
      g(planeNode, 'disk_total_bytes', 2000, { cell: 'plane', mount: '/' }),
      g(planeNode, 'disk_free_bytes', 500, { cell: 'plane', mount: '/' }),
      // Plane growth/job gauges alone (PLANE_HOST_METRICS=off) are no machine.
      g(growthOnly, 'plane_table_rows', 42, { cell: 'plane', table: 'plane_logs' }),
      g(growthOnly, 'plane_job_skipped_total', 1, {
        cell: 'plane',
        job: 'retention',
        outcome: 'skipped_overlap',
      }),
    ])
    const window = `from=${ts - 60_000}&to=${ts + 60_000}`
    for (const query of [window, `node=${cellNode}&${window}`, `node=${growthOnly}&${window}`]) {
      const res = await call(app, 'GET', `/api/v1/metrics/host?${query}`, undefined, json)
      expect(res.status).toBe(200)
      expect(res.body.data.nodes).toEqual(expect.arrayContaining([cellNode, planeNode]))
      expect(res.body.data.nodes).not.toContain(growthOnly)
    }

    // The series stay narrowed to the picked node.
    const narrowed = await call(
      app,
      'GET',
      `/api/v1/metrics/host?node=${cellNode}&${window}`,
      undefined,
      json
    )
    const seriesNodes = new Set(narrowed.body.data.series.map((s: any) => s.labels.node))
    expect([...seriesNodes]).toEqual([cellNode])
    // Growth series are still served for the node that carries them.
    const growth = await call(
      app,
      'GET',
      `/api/v1/metrics/host?node=${growthOnly}&${window}`,
      undefined,
      json
    )
    expect(growth.body.data.series.map((s: any) => s.metric)).toContain('plane_table_rows')
  })

  it('keeps the same node name reported by two cells apart', async () => {
    const node = `shared-${suffix}`
    const ts = Date.now() - 60_000
    const g = (cell: string, metric: string, value: number) => ({
      metric,
      kind: 'gauge' as const,
      labels: { cell, node },
      ts,
      value,
    })
    testMetricsStore().write('host', [
      g(`c1-${suffix}`, 'mem_total_bytes', 1000),
      g(`c1-${suffix}`, 'mem_available_bytes', 400),
      g(`c2-${suffix}`, 'mem_total_bytes', 1000),
      g(`c2-${suffix}`, 'mem_available_bytes', 900),
    ])
    const path = `/api/v1/metrics/host?node=${node}&from=${ts - 60_000}&to=${ts + 60_000}`
    const ok = await call(app, 'GET', path, undefined, json)
    expect(ok.status).toBe(200)
    expect(ok.body.data.nodes).toContain(node)
    const used = ok.body.data.series
      .filter((s: any) => s.metric === 'mem_used_ratio')
      .map((s: any) => [
        s.labels.cell,
        s.points.map((p: any) => p.v).find((v: unknown) => v !== null),
      ])
      .sort()
    expect(used).toHaveLength(2)
    expect(used[0][0]).toBe(`c1-${suffix}`)
    expect(used[0][1]).toBeCloseTo(0.6)
    expect(used[1][0]).toBe(`c2-${suffix}`)
    expect(used[1][1]).toBeCloseTo(0.1)
  })
})
