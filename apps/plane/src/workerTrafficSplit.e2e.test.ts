/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Gradual/percentage deployment e2e: weighted activation validation, the
 * signed trafficSplit projection, weight updates, capability gating and
 * one-operation rollback to 100% stable.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { bundleKeyFor } from 'openflare-control'
import { createApp } from './routes.js'
import { createSecretsCipher } from './secretsCipher.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'traffic-split-token'
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(key: string, body: Uint8Array) {
    const digest = sha256(body)
    this.objects.set(key.slice(key.lastIndexOf('/') + 1), body)
    return { key: key ?? bundleKeyFor(digest), sha256: digest }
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
  async has(key: string) {
    return this.objects.has(key.slice(key.lastIndexOf('/') + 1))
  }
}

maybe('traffic split e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `split-${suffix}`
  const team = `team-${suffix}`
  const worker = 'canary'
  const id = `${team}:${worker}`
  const base = `/api/v1/cells/${cell}`
  const auth = { authorization: `Bearer ${TOKEN}` }
  const json = { ...auth, 'content-type': 'application/json' }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('traffic-split-signing-secret-0123456789ab'),
      secrets: createSecretsCipher('traffic-split-secrets-key'),
      // No cell acknowledges here: every published activation answers 202.
      activationAckTimeoutMs: 0,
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

  async function desiredWorker(): Promise<any> {
    const res = await app.request(`/api/internal/clusters/${cell}/of/desired`, { headers: auth })
    expect(res.status).toBe(200)
    const envelope = await res.json()
    for (const tenant of envelope.payload?.tenants ?? []) {
      for (const w of tenant.workers ?? []) if (w.workerId === id) return w
    }
    return null
  }

  async function setCapabilities(caps: unknown): Promise<void> {
    await pool.query('update plane_cells set capabilities=$2 where cluster_id=$1', [
      cell,
      caps === null ? null : JSON.stringify(caps),
    ])
  }

  async function uploadBundle(marker: string): Promise<{ digest: string; bytes: number }> {
    const bundle = new TextEncoder().encode(
      `export default { fetch: () => new Response(${JSON.stringify(marker)}) }`
    )
    const digest = sha256(bundle)
    const res = await app.request(`${base}/bundles/${digest}`, {
      method: 'PUT',
      headers: auth,
      body: bundle,
    })
    expect(res.status).toBe(201)
    return { digest, bytes: bundle.byteLength }
  }

  /** Deploy one version; same runtime configuration every time so the
   * versions are split-compatible — only the artifact differs. */
  async function deployVersion(
    versionId: string,
    digest: string,
    bytes: number,
    opts: {
      activate?: boolean
      vars?: Record<string, string>
      expectedVarsRevision?: number
    } = {}
  ): Promise<any> {
    return call('POST', `${base}/teams/${team}/workers/${worker}/deploy`, {
      versionId,
      bundleSha256: digest,
      bundleBytes: bytes,
      compatibilityDate: '2025-01-01',
      vars: opts.vars ?? { GREETING: 'hi' },
      bindings: [],
      activate: opts.activate ?? false,
      ...(opts.expectedVarsRevision === undefined
        ? {}
        : { expectedVarsRevision: opts.expectedVarsRevision }),
      publish: true,
    })
  }

  const v1 = `v1-${suffix}`
  const v2 = `v2-${suffix}`
  const v3 = `v3-${suffix}`
  const activatePath = (version: string) =>
    `${base}/teams/${team}/workers/${worker}/versions/${version}/activate`

  it('validates, publishes and rolls back weighted version sets', async () => {
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'S' })).status).toBe(201)
    expect((await call('POST', `${base}/workers`, { teamId: team, name: worker })).status).toBe(201)
    await pool.query(
      `insert into plane_hostnames (id, hostname, worker_id, status, kind)
       values ($1,$2,$3,'VERIFIED','MANAGED')`,
      [`host-${suffix}`, `canary-${suffix}.workers.example.com`, id]
    )
    // Splits require the cell capability; grant it up front for most of the
    // test and drop it later for the fail-closed check.
    await setCapabilities({ cron: true, assets: true, versionTrafficSplits: true })

    const stable = await uploadBundle('stable')
    const canary = await uploadBundle('canary')
    const third = await uploadBundle('third')

    expect((await deployVersion(v1, stable.digest, stable.bytes, { activate: true })).status).toBe(
      201
    )
    expect((await deployVersion(v2, canary.digest, canary.bytes)).status).toBe(201)

    // ---- validation failures -------------------------------------------
    const invalid = [
      [
        { versionId: v1, percentage: 60 },
        { versionId: v2, percentage: 30 },
      ], // sum != 100
      [
        { versionId: v1, percentage: 100 },
        { versionId: v2, percentage: 0 },
      ], // 0 is out of range
      [
        { versionId: v1, percentage: 50 },
        { versionId: v1, percentage: 50 },
      ], // duplicates
      [
        { versionId: v2, percentage: 50 },
        { versionId: `missing-${suffix}`, percentage: 50 },
      ],
    ]
    for (const versions of invalid) {
      const res = await call('POST', activatePath(v1), { versions })
      expect([400, 404]).toContain(res.status)
    }
    // The path version must be a member of the weighted set.
    const outsider = await call('POST', activatePath(v1), {
      versions: [{ versionId: v2, percentage: 100 }],
    })
    expect(outsider.status).toBe(400)
    expect(outsider.body.error.code ?? outsider.body.errorCode ?? '').toContain(
      'OF_VERSION_TRAFFIC_INVALID'
    )
    // The split itself never happened: the worker still serves v1 whole.
    const detailBefore = await call('GET', `${base}/teams/${team}/workers/${worker}`)
    expect(detailBefore.body.data.worker.trafficSplit).toBeNull()

    // ---- configuration mismatch is refused ------------------------------
    const divergent = await deployVersion(v3, third.digest, third.bytes, {
      vars: { GREETING: 'different' },
    })
    expect(divergent.status).toBe(201)
    const mismatch = await call('POST', activatePath(v1), {
      versions: [
        { versionId: v1, percentage: 95 },
        { versionId: v3, percentage: 5 },
      ],
    })
    expect(mismatch.status).toBe(409)
    expect(JSON.stringify(mismatch.body)).toContain('OF_VERSION_TRAFFIC_CONFIG_MISMATCH')

    // ---- weighted activation --------------------------------------------
    const split = await call('POST', activatePath(v2), {
      strategy: 'percentage',
      versions: [
        { versionId: v1, percentage: 95 },
        { versionId: v2, percentage: 5 },
      ],
    })
    expect(split.status, JSON.stringify(split.body)).toBe(202)
    expect(split.body.data.activated).toBe(false)
    expect(split.body.data.publication.ackStatus).toBe('PENDING')
    expect(split.body.data.trafficSplit).toEqual([
      { versionId: v1, percentage: 95 },
      { versionId: v2, percentage: 5 },
    ])
    expect(split.body.data.revision).toBeGreaterThan(0)

    // The split is on the wire: both versions with control-side digests.
    const projected = await desiredWorker()
    expect(projected).not.toBeNull()
    expect(projected.trafficSplit).toEqual([
      { versionId: v1, artifactDigest: stable.digest, percentage: 95 },
      { versionId: v2, artifactDigest: canary.digest, percentage: 5 },
    ])
    // The primary pointer stays meaningful and member of the set.
    expect([v1, v2]).toContain(projected.activeVersion.versionId)

    // The cell can fetch every artifact named by the signed split, including
    // the non-primary member whose digest differs from activeVersion.
    for (const artifact of [
      { digest: stable.digest, marker: 'stable' },
      { digest: canary.digest, marker: 'canary' },
    ]) {
      const bundle = await app.request(
        `/api/internal/clusters/${cell}/of/bundles/${artifact.digest}`,
        { headers: auth }
      )
      expect(bundle.status).toBe(200)
      expect(Buffer.from(await bundle.arrayBuffer()).toString()).toContain(artifact.marker)
    }
    // A stored but unpublished version artifact remains outside the cell's
    // publication allowlist and is indistinguishable from a missing object.
    const unpublished = await app.request(
      `/api/internal/clusters/${cell}/of/bundles/${third.digest}`,
      { headers: auth }
    )
    expect(unpublished.status).toBe(404)

    // Readback: worker detail carries the split; both versions are active.
    const detail = await call('GET', `${base}/teams/${team}/workers/${worker}`)
    expect(detail.body.data.worker.trafficSplit).toEqual([
      { versionId: v1, percentage: 95 },
      { versionId: v2, percentage: 5 },
    ])
    const activeByVersion = new Map(
      detail.body.data.versions.map((v: any) => [v.versionId, v.isActive])
    )
    expect(activeByVersion.get(v1)).toBe(true)
    expect(activeByVersion.get(v2)).toBe(true)
    expect(activeByVersion.get(v3)).toBe(false)

    // The versions list endpoint agrees: every split member is serving.
    const versionList = await call('GET', `${base}/teams/${team}/workers/${worker}/versions`)
    const listActiveByVersion = new Map(
      versionList.body.data.versions.map((v: any) => [v.versionId, v.isActive])
    )
    expect(listActiveByVersion.get(v1)).toBe(true)
    expect(listActiveByVersion.get(v2)).toBe(true)
    expect(listActiveByVersion.get(v3)).toBe(false)

    // The worker list carries the same split through the shared mapWorker
    // projection, so console list views can badge split workers.
    const list = await call('GET', `${base}/workers`)
    const listed = list.body.data.workers.find((w: any) => w.name === worker)
    expect(listed.trafficSplit).toEqual([
      { versionId: v1, percentage: 95 },
      { versionId: v2, percentage: 5 },
    ])

    // Audit: the split activation is recorded with the weighted set in the
    // event details, so split changes are reconstructable after the fact.
    const auditRows = (
      await pool.query(
        `select details from plane_audit_events
          where action='worker.activate' and resource_id=$1 order by id desc limit 1`,
        [`${cell}/${worker}`]
      )
    ).rows
    expect(auditRows).toHaveLength(1)
    expect(auditRows[0]!.details.trafficSplit).toEqual([
      { versionId: v1, percentage: 95 },
      { versionId: v2, percentage: 5 },
    ])

    // ---- advancing the rollout ------------------------------------------
    const advanced = await call('POST', activatePath(v2), {
      versions: [
        { versionId: v1, percentage: 50 },
        { versionId: v2, percentage: 50 },
      ],
    })
    expect(advanced.status).toBe(202)
    expect((await desiredWorker()).trafficSplit).toEqual([
      { versionId: v1, artifactDigest: stable.digest, percentage: 50 },
      { versionId: v2, artifactDigest: canary.digest, percentage: 50 },
    ])

    // ---- a single 100% entry normalizes to a plain activation -----------
    const promoted = await call('POST', activatePath(v2), {
      versions: [{ versionId: v2, percentage: 100 }],
    })
    expect(promoted.status).toBe(202)
    expect(promoted.body.data.trafficSplit).toBeNull()
    expect((await desiredWorker()).trafficSplit).toBeUndefined()
    expect((await desiredWorker()).activeVersion.versionId).toBe(v2)

    // ---- rollback from a mid-rollout split in one operation -------------
    await call('POST', activatePath(v2), {
      versions: [
        { versionId: v2, percentage: 90 },
        { versionId: v1, percentage: 10 },
      ],
    })
    expect((await desiredWorker()).trafficSplit).toBeDefined()
    const rollback = await app.request(activatePath(v1), {
      method: 'POST',
      headers: json,
      body: '',
    })
    expect(rollback.status).toBe(202)
    const rollbackBody = await rollback.json()
    expect(rollbackBody.data.trafficSplit).toBeNull()
    const afterRollback = await desiredWorker()
    expect(afterRollback.trafficSplit).toBeUndefined()
    expect(afterRollback.activeVersion.versionId).toBe(v1)
    expect(afterRollback.activeVersion.artifactDigest).toBe(stable.digest)
    // The rollback audit event records the split being cleared.
    const rollbackAudit = (
      await pool.query(
        `select details from plane_audit_events
          where action='worker.activate' and resource_id=$1 order by id desc limit 1`,
        [`${cell}/${worker}`]
      )
    ).rows
    expect(rollbackAudit[0]!.details.trafficSplit).toBeNull()
    expect(rollbackAudit[0]!.details.versionId).toBe(v1)

    // ---- variables changed after the canary was created -----------------
    const workerPath = `${base}/teams/${team}/workers/${worker}`
    const fourth = await uploadBundle('fourth')
    const v4 = `v4-${suffix}`
    const varsRevision = (await call('GET', workerPath)).body.data.varsRevision
    const guarded = await deployVersion(v4, fourth.digest, fourth.bytes, {
      expectedVarsRevision: varsRevision,
    })
    expect(guarded.status, JSON.stringify(guarded.body)).toBe(201)
    const changed = await call('PUT', `${workerPath}/vars/GREETING`, { value: 'edited' })
    expect(changed.status, JSON.stringify(changed.body)).toBe(200)
    const staleVars = await call('POST', activatePath(v1), {
      versions: [
        { versionId: v1, percentage: 95 },
        { versionId: v4, percentage: 5 },
      ],
    })
    expect(staleVars.status).toBe(409)
    expect(staleVars.body.error.code).toBe('OF_WORKER_VARS_REVISION_CONFLICT')
    const untouched = await call('GET', workerPath)
    expect(untouched.body.data.worker.trafficSplit).toBeNull()
    expect(untouched.body.data.vars).toEqual([
      expect.objectContaining({ key: 'GREETING', value: 'edited' }),
    ])

    // ---- capability gating fails closed ---------------------------------
    await deployVersion(v2, canary.digest, canary.bytes)
    await setCapabilities({ cron: true, assets: true })
    const gated = await call('POST', activatePath(v2), {
      versions: [
        { versionId: v1, percentage: 95 },
        { versionId: v2, percentage: 5 },
      ],
    })
    expect(gated.status).toBe(409)
    expect(JSON.stringify(gated.body)).toContain('OF_CELL_CAPABILITY_MISSING')
    // The failed activation rolled back atomically: no split on the wire.
    expect((await desiredWorker()).trafficSplit).toBeUndefined()
    const afterGate = await call('GET', `${base}/teams/${team}/workers/${worker}`)
    expect(afterGate.body.data.worker.trafficSplit).toBeNull()
  })
})
