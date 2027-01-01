import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import {
  bundleKeyFor,
  canonicalControlPlaneSnapshotV2,
  verifyFenceAttestation,
  type BundleStore,
  type SnapshotSigningContext,
  type OfControlStore,
} from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { publishCell } from './publish.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { testLogStore } from './logstore/index.js'
import { secretContexts } from './secretContexts.js'
import { workerEnvRef } from './workerEnvRefs.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'routes-test-token'
const TEST_SECRETS_CIPHER = createSecretsCipher('test-secrets-cipher-key-0001')
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(key: string, body: Uint8Array) {
    const digest = sha256(body)
    this.objects.set(digest, body)
    return { key, sha256: digest }
  }
  async get(key: string) {
    const digest = key.slice(key.lastIndexOf('/') + 1)
    const body = this.objects.get(digest)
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

maybe('reference plane routes', () => {
  let pool: Pool
  let store: OfControlStore
  let signing: SnapshotSigningContext
  let bundles: MemoryBundles
  let app: ReturnType<typeof createApp>
  const cluster = `route-${Date.now()}`
  const provisionCellToken = async (cellId: string, token = TOKEN) => {
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cellId]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cellId, createHash('sha256').update(token).digest('hex')]
    )
  }
  const team = `team-${Date.now()}`

  const auth = { authorization: `Bearer ${TOKEN}` }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    store = createPlaneStore(pool)
    signing = resolvePlaneSigningKey('routes-test-secret-0123456789abcdef')
    bundles = new MemoryBundles()
    app = createApp({
      metrics: testMetricsStore(),
      store,
      pool,
      bundleStore: bundles,
      secrets: TEST_SECRETS_CIPHER,
      signing,
      activationAckTimeoutMs: 0,
    })
    await provisionCellToken(cluster)
  })
  afterAll(async () => {
    await pool.end()
  })

  async function seedWorker(
    name: string,
    digest: string,
    vars: Record<string, string> = {},
    options: { cell?: string; teamId?: string } = {}
  ) {
    const cell = options.cell ?? cluster
    const workerTeam = options.teamId ?? team
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name)
       values ($1,$2,$3,$4) on conflict (team_id, cluster_id, name) do nothing`,
      [`${workerTeam}:${name}`, workerTeam, cell, name]
    )
    const res = await pool.query(
      'select id from plane_workers where team_id=$1 and cluster_id=$2 and name=$3',
      [workerTeam, cell, name]
    )
    const workerId = (res.rows[0] as { id: string }).id
    const { version } = await store.createVersionWithBindings({
      workerId,
      versionId: `ver-${name}-${Date.now()}`,
      bundleSha256: digest,
      bundleKey: bundleKeyFor(digest),
      bundleBytes: 8,
      mainModule: 'index.js',
      modules: [],
      compatibilityDate: '2024-01-01',
      compatibilityFlags: [],
      crons: [],
      quotas: { cpuMs: 50, memoryMb: 128, subrequests: 50, outboundConnections: 16 },
      varValues: vars,
      bindingsFingerprint: digest.slice(0, 32),
      runtimeConfigDigest: digest,
      bindings: [],
      createdById: 'routes-test',
    })
    await store.runCellTransaction(cell, (tx) => tx.activateVersion(workerId, version.versionId))
    for (const [key, value] of Object.entries(vars)) {
      await pool.query(
        `insert into plane_vars (worker_id, key, value) values ($1,$2,$3)
         on conflict (worker_id, key) do update set value=excluded.value`,
        [workerId, key, value]
      )
    }
    return { workerId, versionId: version.versionId }
  }

  async function withQueryLog<T>(
    fn: () => T | Promise<T>
  ): Promise<{ result: T; queries: string[] }> {
    const queries: string[] = []
    const original = pool.query
    pool.query = ((...args: unknown[]) => {
      if (typeof args[0] === 'string') queries.push(args[0])
      return Reflect.apply(original, pool, args)
    }) as Pool['query']
    try {
      return { result: await fn(), queries }
    } finally {
      pool.query = original
    }
  }

  it('healthz is open; every cell endpoint requires the bearer token', async () => {
    const health = await app.request('/healthz')
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({
      ok: true,
      ingestWriters: {
        metrics: { maxPending: 16, pending: expect.any(Number), active: expect.any(Number) },
        logs: null,
      },
      ingestReaders: {
        logs: null,
      },
    })
    for (const path of ['of/desired', 'of/render-inputs', 'of/d1-ops', 'of/cell-ops']) {
      const res = await app.request(`/api/internal/clusters/${cluster}/${path}`)
      expect(res.status).toBe(401)
    }
    expect(
      (
        await app.request(`/api/internal/clusters/${cluster}/of/desired`, {
          headers: { authorization: 'Bearer wrong' },
        })
      ).status
    ).toBe(401)
  })

  it('readyz is 200 on a writable primary and 503 otherwise', async () => {
    const ready = await app.request('/readyz')
    expect(ready.status).toBe(200)
    expect(await ready.json()).toEqual({ ok: true })
    expect(ready.headers.get('cache-control')).toBe('no-store')

    const standbyPool = {
      query: async () => ({ rows: [{ in_recovery: true }] }),
    } as unknown as Pool
    const standbyApp = createApp({
      metrics: testMetricsStore(),
      store,
      pool: standbyPool,
      bundleStore: bundles,
      secrets: TEST_SECRETS_CIPHER,
      signing,
      activationAckTimeoutMs: 0,
    })
    const standby = await standbyApp.request('/readyz')
    expect(standby.status).toBe(503)
    expect(await standby.json()).toEqual({ ok: false, reason: 'database_in_recovery' })
    // Liveness stays independent of the database role.
    expect((await standbyApp.request('/healthz')).status).toBe(200)
  })

  it('healthz exposes live root and data-volume disk usage against alert thresholds', async () => {
    const diskApp = createApp({
      metrics: testMetricsStore(),
      store,
      pool,
      bundleStore: bundles,
      secrets: TEST_SECRETS_CIPHER,
      signing,
      activationAckTimeoutMs: 0,
      alertConfig: { cellSilentPeriods: 4, diskRatio: 0.8, diskCriticalRatio: 0.9 },
      diskReader: {
        platform: 'linux',
        statfs: (path: string) =>
          path === '/'
            ? { totalBytes: 1000, freeBytes: 150 }
            : path === '/var/lib/openflare/plane-metrics'
              ? { totalBytes: 2000, freeBytes: 100 }
              : null,
      },
    })
    const res = await diskApp.request('/healthz')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      disk: {
        status: string
        thresholds: { warningRatio: number; criticalRatio: number }
        mounts: Array<{ role: string; mount: string; usedRatio: number; level: string }>
      }
    }
    expect(body.disk.status).toBe('critical')
    expect(body.disk.thresholds).toEqual({ warningRatio: 0.8, criticalRatio: 0.9 })
    expect(body.disk.mounts).toMatchObject([
      { role: 'root', mount: '/', usedRatio: 0.85, level: 'warning' },
      {
        role: 'data',
        mount: '/var/lib/openflare/plane-metrics',
        usedRatio: 0.95,
        level: 'critical',
      },
    ])
  })

  it('healthz and metrics report the log reader state separately from writers', async () => {
    const logstore = testLogStore()
    try {
      const withLogs = createApp({
        metrics: testMetricsStore(),
        logstore,
        store,
        pool,
        bundleStore: bundles,
        secrets: TEST_SECRETS_CIPHER,
        signing,
        activationAckTimeoutMs: 0,
        prometheus: { token: 'p'.repeat(32) },
      })
      const before = await withLogs.request('/healthz')
      expect(await before.json()).toMatchObject({
        ingestReaders: {
          logs: {
            state: 'idle',
            pending: 0,
            active: 0,
            crashes: 0,
            rejectedOverflow: 0,
          },
        },
      })

      await logstore.query({ limit: 10 })
      const after = await withLogs.request('/healthz')
      expect(await after.json()).toMatchObject({
        ingestReaders: {
          logs: {
            state: 'running',
            pending: 0,
            active: 0,
            crashes: 0,
            rejectedOverflow: 0,
          },
        },
      })

      const scrape = await withLogs.request('/metrics', {
        headers: { authorization: `Bearer ${'p'.repeat(32)}` },
      })
      expect(scrape.status).toBe(200)
      const body = await scrape.text()
      expect(body).toContain('openflare_ingest_reader_state{state="running",reader="logs"} 1')
      expect(body).toContain('openflare_ingest_reader_pending{reader="logs"} 0')
      expect(body).toContain('openflare_ingest_writer_state{state="idle",writer="logs"} 1')
    } finally {
      await logstore.closeAsync()
    }
  })

  it('serves desired, render-inputs and bundles after a publish', async () => {
    const body = Buffer.from('worker-bundle')
    const digest = sha256(body)
    await bundles.put(bundleKeyFor(digest), body)
    const { workerId, versionId } = await seedWorker('hello', digest, { GREETING: 'hi' })
    await publishCell(store, { cellId: cluster, signing, workerId, versionId })

    const desired = await app.request(`/api/internal/clusters/${cluster}/of/desired`, {
      headers: auth,
    })
    expect(desired.status).toBe(200)
    expect(desired.headers.get('cache-control')).toBe('no-store')
    const envelope = (await desired.json()) as {
      revision: number
      payload: {
        tenants: {
          tenantId: string
          workers: { workerId: string; bindings: { name: string; varRef?: string }[] }[]
        }[]
      }
      payloadDigest: string
    }
    expect(envelope.payload.tenants[0]!.tenantId).toBe(team)
    expect(envelope.payload.tenants[0]!.workers.map((w) => w.workerId)).toContain(workerId)

    // Issue #63: the compact fence attestation rides an out-of-band header (so
    // the signed envelope and its digest are unchanged) and verifies against
    // the plane key for this revision/digests.
    const fenceAttestation = desired.headers.get('x-of-fence-attestation')
    expect(desired.headers.get('x-of-fence-revision')).toBe(String(envelope.revision))
    expect(fenceAttestation).toBeTruthy()
    expect(
      verifyFenceAttestation({
        scope: `cell:${cluster}`,
        revision: envelope.revision,
        payloadDigest: envelope.payloadDigest,
        envelopeDigest: sha256(canonicalControlPlaneSnapshotV2(envelope)),
        attestation: fenceAttestation as string,
        publicKey: signing.publicKey,
      })
    ).toBe(true)

    const etag = desired.headers.get('etag')
    expect(etag).toBe(`"of-desired-${cluster}-${envelope.revision}"`)
    const unchanged = await withQueryLog(() =>
      Promise.resolve(
        app.request(`/api/internal/clusters/${cluster}/of/desired`, {
          headers: { ...auth, 'if-none-match': etag as string },
        })
      )
    )
    expect(unchanged.result.status).toBe(304)
    expect(unchanged.result.headers.get('etag')).toBe(etag)
    expect(
      unchanged.queries.some((sql) =>
        sql.startsWith('select revision from plane_publications where cell_id=$1')
      )
    ).toBe(true)
    expect(
      unchanged.queries.some((sql) =>
        sql.startsWith('select * from plane_publications where cell_id=$1')
      )
    ).toBe(false)

    const stale = await app.request(`/api/internal/clusters/${cluster}/of/desired`, {
      headers: { ...auth, 'if-none-match': `"of-desired-${cluster}-0"` },
    })
    expect(stale.status).toBe(200)

    const inputs = await app.request(`/api/internal/clusters/${cluster}/of/render-inputs`, {
      headers: auth,
    })
    expect(inputs.status).toBe(200)
    const render = (await inputs.json()) as {
      tenants: Record<string, { vars: Record<string, string> }>
    }
    const binding = envelope.payload.tenants[0]!.workers.find(
      (w) => w.workerId === workerId
    )!.bindings.find((b) => b.name === 'GREETING')
    expect(render.tenants[team]!.vars[binding!.varRef!]).toBe('hi')

    const bundle = await app.request(`/api/internal/clusters/${cluster}/of/bundles/${digest}`, {
      headers: auth,
    })
    expect(bundle.status).toBe(200)
    expect(Buffer.from(await bundle.arrayBuffer()).toString()).toBe('worker-bundle')

    // An unreferenced digest is indistinguishable from absent.
    const missing = await app.request(
      `/api/internal/clusters/${cluster}/of/bundles/${'b'.repeat(64)}`,
      { headers: auth }
    )
    expect(missing.status).toBe(404)
  })

  it('caches render-inputs per cell and revalidates with ETag/304', async () => {
    const body = Buffer.from('render-cache-bundle')
    const digest = sha256(body)
    await bundles.put(bundleKeyFor(digest), body)
    const { workerId, versionId } = await seedWorker(`cache-${Date.now()}`, digest, {
      CACHED: 'one',
    })
    await publishCell(store, { cellId: cluster, signing, workerId, versionId })

    const path = `/api/internal/clusters/${cluster}/of/render-inputs`
    const first = await app.request(path, { headers: auth })
    expect(first.status).toBe(200)
    const firstEtag = first.headers.get('etag')
    expect(firstEtag).toMatch(/^"of-render-[0-9a-f]{64}"$/)
    const firstBody = (await first.json()) as {
      tenants: Record<string, { vars: Record<string, string> }>
    }
    const cachedRef = workerEnvRef(workerId, 'CACHED')
    expect(firstBody.tenants[team]!.vars[cachedRef]).toBe('one')

    // A matching conditional pull is answered from the cache: no vars,
    // secrets or worker queries run.
    const revalidated = await withQueryLog(() =>
      app.request(path, {
        headers: { ...auth, 'if-none-match': firstEtag as string },
      })
    )
    expect(revalidated.result.status).toBe(304)
    expect(revalidated.result.headers.get('etag')).toBe(firstEtag)
    expect(await revalidated.result.text()).toBe('')
    expect(revalidated.queries.some((sql) => sql.includes('plane_render_inputs_dirty'))).toBe(true)
    expect(revalidated.queries.some((sql) => sql.includes('plane_vars'))).toBe(false)
    expect(revalidated.queries.some((sql) => sql.includes('plane_secrets'))).toBe(false)
    expect(revalidated.queries.some((sql) => sql.includes('from plane_workers'))).toBe(false)

    // An unconditional unchanged pull is also served from the cache, without
    // decrypting or serializing the payload again.
    const cachedPull = await withQueryLog(() => app.request(path, { headers: auth }))
    expect(cachedPull.result.status).toBe(200)
    expect(cachedPull.result.headers.get('etag')).toBe(firstEtag)
    expect(await cachedPull.result.json()).toEqual(firstBody)
    expect(cachedPull.queries.some((sql) => sql.includes('plane_vars'))).toBe(false)
    expect(cachedPull.queries.some((sql) => sql.includes('plane_secrets'))).toBe(false)
    expect(cachedPull.queries.some((sql) => sql.includes('from plane_workers'))).toBe(false)

    // A var write invalidates: the next pull recomputes and returns a new ETag.
    await pool.query("update plane_vars set value='two' where worker_id=$1 and key='CACHED'", [
      workerId,
    ])
    const afterVar = await withQueryLog(() =>
      app.request(path, {
        headers: { ...auth, 'if-none-match': firstEtag as string },
      })
    )
    expect(afterVar.result.status).toBe(200)
    expect(afterVar.result.headers.get('etag')).not.toBe(firstEtag)
    expect(afterVar.queries.some((sql) => sql.includes('plane_vars'))).toBe(true)
    const afterVarBody = (await afterVar.result.json()) as {
      tenants: Record<string, { vars: Record<string, string> }>
    }
    expect(afterVarBody.tenants[team]!.vars[cachedRef]).toBe('two')
    const varEtag = afterVar.result.headers.get('etag') as string

    // A secret write invalidates as well.
    const sealedSecret = TEST_SECRETS_CIPHER.encrypt(
      'secret-two',
      secretContexts.workerSecret(workerId, 'CACHE_TOKEN')
    )
    await pool.query(
      `insert into plane_secrets (worker_id, key, value) values ($1,'CACHE_TOKEN',$2)
       on conflict (worker_id, key) do update set value=excluded.value`,
      [workerId, sealedSecret]
    )
    const afterSecret = await app.request(path, {
      headers: { ...auth, 'if-none-match': varEtag },
    })
    expect(afterSecret.status).toBe(200)
    expect(afterSecret.headers.get('etag')).not.toBe(varEtag)
    expect(await afterSecret.text()).toContain('secret-two')
    const secretEtag = afterSecret.headers.get('etag') as string

    // Deactivating the worker changes render-inputs and invalidates the cache.
    await pool.query("update plane_workers set status='SUSPENDED' where id=$1", [workerId])
    const afterDeactivate = await app.request(path, {
      headers: { ...auth, 'if-none-match': secretEtag },
    })
    expect(afterDeactivate.status).toBe(200)
    expect(afterDeactivate.headers.get('etag')).not.toBe(secretEtag)
    const deactivated = (await afterDeactivate.json()) as {
      tenants: Record<string, { vars: Record<string, string> }>
    }
    expect(deactivated.tenants[team]?.vars[cachedRef]).toBeUndefined()
    const deactivatedEtag = afterDeactivate.headers.get('etag') as string

    await pool.query("update plane_workers set status='ACTIVE' where id=$1", [workerId])
    const reactivated = await app.request(path, {
      headers: { ...auth, 'if-none-match': deactivatedEtag },
    })
    expect(reactivated.status).toBe(200)
    expect(reactivated.headers.get('etag')).not.toBe(deactivatedEtag)
    const reactivatedBody = (await reactivated.json()) as {
      tenants: Record<string, { vars: Record<string, string> }>
    }
    expect(reactivatedBody.tenants[team]!.vars[cachedRef]).toBe('two')
    const activeEtag = reactivated.headers.get('etag') as string

    // Changing the active version (worker activation) invalidates too.
    await pool.query('update plane_workers set active_version_id=null where id=$1', [workerId])
    const unactivated = await app.request(path, {
      headers: { ...auth, 'if-none-match': activeEtag },
    })
    expect(unactivated.status).toBe(200)
    expect(unactivated.headers.get('etag')).not.toBe(activeEtag)
    const unactivatedBody = (await unactivated.json()) as {
      tenants: Record<string, { vars: Record<string, string> }>
    }
    expect(unactivatedBody.tenants[team]?.vars[cachedRef]).toBeUndefined()
    const unactivatedEtag = unactivated.headers.get('etag') as string

    await pool.query('update plane_workers set active_version_id=$2 where id=$1', [
      workerId,
      versionId,
    ])
    const reattached = await app.request(path, {
      headers: { ...auth, 'if-none-match': unactivatedEtag },
    })
    expect(reattached.status).toBe(200)
    expect(reattached.headers.get('etag')).not.toBe(unactivatedEtag)
    const reattachedBody = (await reattached.json()) as {
      tenants: Record<string, { vars: Record<string, string> }>
    }
    expect(reattachedBody.tenants[team]!.vars[cachedRef]).toBe('two')
    const reactivatedEtag = reattached.headers.get('etag') as string

    // A mutation on another cell must not invalidate this cell's cache.
    const otherCell = `${cluster}-cache-iso`
    const otherToken = 'other-cache-cell-token-0001'
    const otherTeam = `${team}-iso`
    await provisionCellToken(otherCell, otherToken)
    const other = await seedWorker(
      `other-${Date.now()}`,
      digest,
      { OTHER: 'one' },
      {
        cell: otherCell,
        teamId: otherTeam,
      }
    )
    const otherAuth = { authorization: `Bearer ${otherToken}` }
    const otherPath = `/api/internal/clusters/${otherCell}/of/render-inputs`
    const otherFirst = await app.request(otherPath, { headers: otherAuth })
    expect(otherFirst.status).toBe(200)
    const otherEtag = otherFirst.headers.get('etag') as string
    expect(otherEtag).not.toBe(reactivatedEtag)

    await pool.query("update plane_vars set value='other-two' where worker_id=$1 and key='OTHER'", [
      other.workerId,
    ])
    const originalUnchanged = await withQueryLog(() =>
      app.request(path, {
        headers: { ...auth, 'if-none-match': reactivatedEtag },
      })
    )
    expect(originalUnchanged.result.status).toBe(304)
    expect(originalUnchanged.result.headers.get('etag')).toBe(reactivatedEtag)
    expect(originalUnchanged.queries.some((sql) => sql.includes('plane_vars'))).toBe(false)

    const otherUpdated = await app.request(otherPath, {
      headers: { ...otherAuth, 'if-none-match': otherEtag },
    })
    expect(otherUpdated.status).toBe(200)
    expect(otherUpdated.headers.get('etag')).not.toBe(otherEtag)
    expect(await otherUpdated.text()).toContain('other-two')
  })

  it('never leaks secret values into desired; render-inputs is the only path', async () => {
    const body = Buffer.from('secret-bundle')
    const digest = sha256(body)
    await bundles.put(bundleKeyFor(digest), body)
    const { workerId, versionId } = await seedWorker(`vault-${Date.now()}`, digest)
    await pool.query(
      `insert into plane_secrets (worker_id, key, value) values ($1,'API_KEY','s3cr3t-value')
       on conflict (worker_id, key) do update set value=excluded.value`,
      [workerId]
    )
    await publishCell(store, { cellId: cluster, signing, workerId, versionId })

    const desired = await app.request(`/api/internal/clusters/${cluster}/of/desired`, {
      headers: auth,
    })
    const text = await desired.text()
    expect(text).not.toContain('s3cr3t-value')

    const inputs = await app.request(`/api/internal/clusters/${cluster}/of/render-inputs`, {
      headers: auth,
    })
    // A pre-migration plaintext row is fail-closed: it is neither rendered
    // nor lazily resealed by the read path.
    expect(inputs.status).toBe(500)
    expect(await inputs.text()).not.toContain('s3cr3t-value')
    const [sealed] = (
      await pool.query('select value from plane_secrets where worker_id=$1 and key=$2', [
        workerId,
        'API_KEY',
      ])
    ).rows as { value: string }[]
    expect(sealed!.value).toBe('s3cr3t-value')

    const stored = TEST_SECRETS_CIPHER.encrypt(
      's3cr3t-value',
      secretContexts.workerSecret(workerId, 'API_KEY')
    )
    await pool.query('update plane_secrets set value=$3 where worker_id=$1 and key=$2', [
      workerId,
      'API_KEY',
      stored,
    ])
    const sealedInputs = await app.request(`/api/internal/clusters/${cluster}/of/render-inputs`, {
      headers: auth,
    })
    expect(sealedInputs.status).toBe(200)
    expect(await sealedInputs.text()).toContain('s3cr3t-value')
  })

  it('does not serve a bundle to a cell that did not publish it', async () => {
    const body = Buffer.from('cell-private')
    const digest = sha256(body)
    await bundles.put(bundleKeyFor(digest), body)
    const { workerId, versionId } = await seedWorker(`iso-${Date.now()}`, digest)
    await publishCell(store, { cellId: cluster, signing, workerId, versionId })

    const otherCell = `other-${Date.now()}`
    const otherToken = 'other-cell-token-0123456789abcdef'
    // Unauthenticated/unknown cells and a different cell's token both fail 401.
    const foreign = await app.request(`/api/internal/clusters/${otherCell}/of/bundles/${digest}`, {
      headers: auth,
    })
    expect(foreign.status).toBe(401)
    await provisionCellToken(otherCell, otherToken)
    const crossCell = await app.request(
      `/api/internal/clusters/${otherCell}/of/bundles/${digest}`,
      { headers: auth }
    )
    expect(crossCell.status).toBe(401)
    // The other cell's own token authenticates but its publication set does
    // not reference this digest.
    const other = await app.request(`/api/internal/clusters/${otherCell}/of/bundles/${digest}`, {
      headers: { authorization: `Bearer ${otherToken}` },
    })
    expect(other.status).toBe(404)
  })

  it('treats malformed publication envelopes as unreferenced', async () => {
    // Use high revisions on the provisioned cell so the row exercises the
    // real auth path, then remove them before later tests read "latest".
    const revisions = [9_000_001, 9_000_002, 9_000_003, 9_000_004, 9_000_005]
    const envelopes = [
      { payload: { tenants: null } },
      { payload: { tenants: [{ workers: null }] } },
      { payload: { tenants: [{ workers: [{ activeVersion: null }] }] } },
      { payload: { tenants: [{ workers: [{ trafficSplit: null }] }] } },
      { payload: { tenants: [{ workers: [{ trafficSplit: 'not-an-array' }] }] } },
    ]
    const now = new Date()
    const expires = new Date(now.getTime() + 3_600_000)
    try {
      for (const [index, envelope] of envelopes.entries()) {
        const revision = revisions[index]!
        await pool.query(
          `insert into plane_publications
             (cell_id, revision, envelope, payload_digest, envelope_digest, cause, issued_at, expires_at)
           values ($1,$2,$3,$4,$4,'TEST',$5,$6)`,
          [cluster, revision, JSON.stringify(envelope), sha256(`bad-${revision}`), now, expires]
        )
      }
      const res = await app.request(
        `/api/internal/clusters/${cluster}/of/bundles/${'a'.repeat(64)}`,
        { headers: auth }
      )
      expect(res.status).toBe(404)
    } finally {
      await pool.query(
        'delete from plane_publications where cell_id=$1 and revision = any($2::bigint[])',
        [cluster, revisions]
      )
    }
  })

  it('rejects an ack that echoes a different cell id', async () => {
    const desired = await app.request(`/api/internal/clusters/${cluster}/of/desired`, {
      headers: auth,
    })
    const envelope = (await desired.json()) as Record<string, unknown> & {
      revision: number
      payloadDigest: string
    }
    const res = await app.request(`/api/internal/clusters/${cluster}/of/desired/ack`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        revision: envelope.revision,
        payloadDigest: envelope.payloadDigest,
        envelopeDigest: sha256(canonicalControlPlaneSnapshotV2(envelope)),
        fenceRevision: envelope.revision,
        status: 'APPLIED',
        cellId: 'other-cell',
      }),
    })
    expect(res.status).toBe(403)
  })

  it('acks a matching revision and rejects digest mismatches', async () => {
    const desired = await app.request(`/api/internal/clusters/${cluster}/of/desired`, {
      headers: auth,
    })
    const envelope = (await desired.json()) as Record<string, unknown> & {
      revision: number
      payloadDigest: string
    }
    const envelopeDigest = sha256(canonicalControlPlaneSnapshotV2(envelope))
    const base = {
      revision: envelope.revision,
      payloadDigest: envelope.payloadDigest,
      envelopeDigest,
      fenceRevision: envelope.revision,
      status: 'APPLIED',
    }

    const mismatch = await app.request(`/api/internal/clusters/${cluster}/of/desired/ack`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ ...base, envelopeDigest: 'c'.repeat(64) }),
    })
    expect(mismatch.status).toBe(409)

    const ok = await app.request(`/api/internal/clusters/${cluster}/of/desired/ack`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify(base),
    })
    expect(ok.status).toBe(200)
    const body = (await ok.json()) as { data: { ackStatus: string } }
    expect(body.data.ackStatus).toBe('APPLIED')

    const replay = await app.request(`/api/internal/clusters/${cluster}/of/desired/ack`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify(base),
    })
    expect(replay.status).toBe(200)
  })

  it('accepts ack diagnostics with Postgres-unsafe characters stripped', async () => {
    const poisonedCell = `${cluster}-ack-text`
    await provisionCellToken(poisonedCell)
    const desired = await app.request(`/api/internal/clusters/${poisonedCell}/of/desired`, {
      headers: auth,
    })
    expect(desired.status).toBe(200)
    const envelope = (await desired.json()) as Record<string, unknown> & {
      revision: number
      payloadDigest: string
    }
    const res = await app.request(`/api/internal/clusters/${poisonedCell}/of/desired/ack`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        revision: envelope.revision,
        payloadDigest: envelope.payloadDigest,
        envelopeDigest: sha256(canonicalControlPlaneSnapshotV2(envelope)),
        fenceRevision: envelope.revision,
        status: 'APPLIED',
        reason: 'bad\u0000\ud800 😀',
        tenantFailures: [
          {
            tenant: 'team\u0000\udc00',
            workerIds: ['w\u0000\ud800'],
            code: 'config-load',
            detail: 'top\u0000\udc00 😀',
          },
        ],
      }),
    })
    expect(res.status).toBe(200)
    const row = await store.findPublication(poisonedCell, envelope.revision)
    expect(row?.ackStatus).toBe('APPLIED')
    expect(row?.ackReason).toBe('bad 😀')
    expect(row?.ackTenantFailures).toEqual([
      { tenant: 'team', workerIds: ['w'], code: 'config-load', detail: 'top 😀' },
    ])
  })

  it('accepts unknown capability bits and drops them before persistence', async () => {
    const capsCell = `${cluster}-caps`
    await provisionCellToken(capsCell)
    const desired = await app.request(`/api/internal/clusters/${capsCell}/of/desired`, {
      headers: auth,
    })
    expect(desired.status).toBe(200)
    const envelope = (await desired.json()) as Record<string, unknown> & {
      revision: number
      payloadDigest: string
    }
    const res = await app.request(`/api/internal/clusters/${capsCell}/of/desired/ack`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        revision: envelope.revision,
        payloadDigest: envelope.payloadDigest,
        envelopeDigest: sha256(canonicalControlPlaneSnapshotV2(envelope)),
        fenceRevision: envelope.revision,
        status: 'APPLIED',
        capabilities: {
          cron: true,
          assets: true,
          someFutureBit: true,
          standaloneContainersPublicTcp: {
            address: '203.0.113.10',
            portRange: [20000, 20999],
            someFutureField: true,
          },
          doPlacementStore: {
            fingerprint: 'b'.repeat(64),
            snapshotsEnabled: true,
            walEnabled: false,
            someFutureField: true,
          },
        },
      }),
    })
    expect(res.status, await res.text()).toBe(200)
    const capabilities = await store.cellCapabilities(capsCell)
    expect(capabilities).toMatchObject({
      cron: true,
      assets: true,
      standaloneContainersPublicTcp: { address: '203.0.113.10', portRange: [20000, 20999] },
      doPlacementStore: {
        fingerprint: 'b'.repeat(64),
        snapshotsEnabled: true,
        walEnabled: false,
      },
    })
    expect(capabilities).not.toHaveProperty('someFutureBit')
    expect(capabilities?.standaloneContainersPublicTcp).not.toHaveProperty('someFutureField')
    expect(capabilities?.doPlacementStore).not.toHaveProperty('someFutureField')

    const wrongType = await app.request(`/api/internal/clusters/${capsCell}/of/desired/ack`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        revision: envelope.revision,
        payloadDigest: envelope.payloadDigest,
        envelopeDigest: sha256(canonicalControlPlaneSnapshotV2(envelope)),
        fenceRevision: envelope.revision,
        status: 'APPLIED',
        capabilities: { cron: 'yes', assets: true },
      }),
    })
    expect(wrongType.status).toBe(400)

    const wrongPlacementStore = await app.request(
      `/api/internal/clusters/${capsCell}/of/desired/ack`,
      {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({
          revision: envelope.revision,
          payloadDigest: envelope.payloadDigest,
          envelopeDigest: sha256(canonicalControlPlaneSnapshotV2(envelope)),
          fenceRevision: envelope.revision,
          status: 'APPLIED',
          capabilities: {
            cron: true,
            assets: true,
            doPlacementStore: {
              fingerprint: 'not-hex',
              snapshotsEnabled: true,
              walEnabled: false,
            },
          },
        }),
      }
    )
    expect(wrongPlacementStore.status).toBe(400)
  })

  it('answers malformed bodies with 400, never 500', async () => {
    const invalid = await app.request(`/api/internal/clusters/${cluster}/of/desired/ack`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: '{not json',
    })
    expect(invalid.status).toBe(400)
    const schema = await app.request(`/api/internal/clusters/${cluster}/of/desired/ack`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ revision: 0 }),
    })
    expect(schema.status).toBe(400)
  })

  it('refuses payloads and bundles over the configured limits', async () => {
    const tiny = createApp({
      metrics: testMetricsStore(),
      store,
      pool,
      bundleStore: bundles,
      maxBundleBytes: 4,
      secrets: TEST_SECRETS_CIPHER,
    })
    const bytes = Buffer.from('too-large')
    const digest = sha256(bytes)
    await bundles.put(bundleKeyFor(digest), bytes)
    const { workerId, versionId } = await seedWorker(`big-${Date.now()}`, digest)
    await publishCell(store, { cellId: cluster, signing, workerId, versionId })
    const bundle = await tiny.request(`/api/internal/clusters/${cluster}/of/bundles/${digest}`, {
      headers: auth,
    })
    expect(bundle.status).toBe(413)

    // A backend that reports no length must still enforce the cap while the
    // object streams and cancel the source on overflow, instead of buffering
    // the whole object into plane memory first.
    let cancelled = false
    const streaming: BundleStore = {
      put: async () => {
        throw new Error('unused')
      },
      get: async () => ({
        bytes: null,
        stream: new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array(8).fill(120))
          },
          cancel() {
            cancelled = true
          },
        }),
      }),
    }
    const streamingApp = createApp({
      metrics: testMetricsStore(),
      store,
      pool,
      bundleStore: streaming,
      maxBundleBytes: 16,
      secrets: TEST_SECRETS_CIPHER,
    })
    const streamedBundle = await streamingApp.request(
      `/api/internal/clusters/${cluster}/of/bundles/${digest}`,
      { headers: auth }
    )
    expect(streamedBundle.status).toBe(413)
    expect(cancelled).toBe(true)

    const tooBig = await app.request(`/api/internal/clusters/${cluster}/of/desired/ack`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json', 'content-length': '999999' },
      body: '{}',
    })
    expect(tooBig.status).toBe(413)

    // No content-length at all: the cap must stop the stream mid-read, not
    // after the whole body has been buffered.
    const streamed = await app.request(`/api/internal/clusters/${cluster}/of/desired/ack`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(64 * 1024).fill(120))
          controller.close()
        },
      }),
      // @ts-expect-error — RequestInit.duplex is required for stream bodies
      duplex: 'half',
    })
    expect(streamed.status).toBe(413)
  })

  it('answers unimplemented channels with empty shapes, not false success', async () => {
    for (const path of ['of/d1-ops', 'of/cell-ops']) {
      const res = await app.request(`/api/internal/clusters/${cluster}/${path}`, { headers: auth })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ data: { ops: [] } })
    }
    const logs = await app.request(`/api/internal/clusters/${cluster}/of/logs`, {
      method: 'POST',
      headers: auth,
      body: '{}',
    })
    expect(await logs.json()).toEqual({ data: { accepted: 0, dropped: 0 } })
  })
})
