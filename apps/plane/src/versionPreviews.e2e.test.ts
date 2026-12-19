/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
/**
 * Postgres-backed coverage for saved Worker version previews: two-version
 * isolation in the signed desired state, token-gated hostnames and edge route
 * index access, idempotency, quota, revocation/teardown, expiry sweep, orphan
 * cleanup and audit.
 */
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { bundleKeyFor, type BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import {
  createVersionPreview,
  sweepVersionPreviews,
  versionPreviewHostname,
} from './versionPreviews.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'version-preview-admin-token-0123456789'
const CELL_TOKEN = 'version-preview-cell-token-0123456789'
const PREVIEW_DOMAIN = 'preview.test'
const CIPHER = createSecretsCipher('version-preview-secrets-key-000001')
const sha256 = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(key: string, body: Uint8Array) {
    const digest = sha256(body)
    this.objects.set(digest, body)
    return { key: key || bundleKeyFor(digest), sha256: digest }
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
  async has(key: string) {
    return this.objects.has(key.slice(key.lastIndexOf('/') + 1))
  }
}

maybe('saved Worker version previews', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const signing = resolvePlaneSigningKey('version-preview-signing-secret-0123456789')
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  const auth = { authorization: `Bearer ${TOKEN}` }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      signing,
      secrets: CIPHER,
      previewDomain: PREVIEW_DOMAIN,
    })
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query(
      'delete from plane_workers where id in (select preview_worker_id from plane_version_previews)'
    )
    await pool.query('delete from plane_version_previews')
  })

  afterEach(async () => {
    // Tests intentionally leave some previews live (and one source Worker is
    // deleted); remove the owned preview Workers so a shared test database
    // does not accumulate catalog entries or claims.
    await pool.query(
      'delete from plane_workers where id in (select preview_worker_id from plane_version_previews)'
    )
    await pool.query('delete from plane_version_previews')
  })

  async function api(method: string, path: string, body?: unknown) {
    const res = await app.request(path, {
      method,
      headers: json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null } as {
      status: number
      body: any
    }
  }

  async function desiredEnvelope(cell: string) {
    const res = await app.request(`/api/internal/clusters/${cell}/of/desired`, {
      headers: { authorization: `Bearer ${CELL_TOKEN}` },
    })
    expect(res.status).toBe(200)
    return (await res.json()) as any
  }

  async function createFixture(opts: { v2Id?: string } = {}) {
    const suffix = randomBytes(5).toString('hex')
    const v2Id = opts.v2Id ?? `v2-${suffix}`
    const cell = `vpcell-${suffix}`
    const team = `vpteam-${suffix}`
    const worker = 'edge'
    const workerId = `${team}:${worker}`
    await pool.query(
      `insert into plane_cells (cell_id, cluster_id, capabilities)
       values ($1,$1,'{"cron":true}'::jsonb) on conflict (cell_id) do nothing`,
      [cell]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cell, createHash('sha256').update(CELL_TOKEN).digest('hex')]
    )
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [team, 'Previews'])
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)`,
      [workerId, team, cell, worker]
    )
    const productionHostname = `edge-${suffix}.workers.test`
    await pool.query(
      `insert into plane_hostnames (id, hostname, worker_id, status, kind)
       values ($1,$2,$3,'VERIFIED','MANAGED')`,
      [`host-${suffix}`, productionHostname, workerId]
    )
    const bundleOne = new TextEncoder().encode('export default { fetch: () => new Response("v1") }')
    const bundleTwo = new TextEncoder().encode('export default { fetch: () => new Response("v2") }')
    const digestOne = sha256(bundleOne)
    const digestTwo = sha256(bundleTwo)
    for (const [digest, bytes] of [
      [digestOne, bundleOne],
      [digestTwo, bundleTwo],
    ] as const) {
      const put = await app.request(`/api/v1/cells/${cell}/bundles/${digest}`, {
        method: 'PUT',
        headers: auth,
        body: bytes,
      })
      expect(put.status).toBe(201)
    }
    const base = `/api/v1/cells/${cell}/teams/${team}/workers/${worker}`
    const v1 = await api('POST', `${base}/deploy`, {
      versionId: `v1-${suffix}`,
      bundleSha256: digestOne,
      bundleBytes: bundleOne.byteLength,
      compatibilityDate: '2025-01-01',
      vars: { MODE: 'production' },
      bindings: [],
      activate: true,
      publish: true,
    })
    expect(v1.status).toBe(201)
    const v2 = await api('POST', `${base}/versions`, {
      versionId: v2Id,
      bundleSha256: digestTwo,
      bundleBytes: bundleTwo.byteLength,
      compatibilityDate: '2025-01-01',
      vars: { MODE: 'candidate' },
      bindings: [],
      crons: [{ scheduleId: 'hourly', expression: '0 * * * *' }],
    })
    expect(v2.status).toBe(201)
    await pool.query(`insert into plane_secrets (worker_id, key, value) values ($1,'API_KEY',$2)`, [
      workerId,
      CIPHER.encrypt('prod-secret-value', secretContexts.workerSecret(workerId, 'API_KEY')),
    ])
    return {
      cell,
      team,
      worker,
      workerId,
      base,
      digestOne,
      digestTwo,
      productionHostname,
      v1Id: `v1-${suffix}`,
      v2Id,
    }
  }

  it('serves the candidate version at its preview host while production stays active', async () => {
    const fixture = await createFixture()
    const created = await api('POST', `${fixture.base}/versions/${fixture.v2Id}/preview`, {})
    expect(created.status).toBe(201)
    const preview = created.body.data.preview
    expect(preview).toMatchObject({
      teamId: fixture.team,
      cellId: fixture.cell,
      baseWorkerId: fixture.workerId,
      baseWorkerName: fixture.worker,
      versionId: fixture.v2Id,
      previewWorkerId: `${fixture.team}:${preview.previewWorkerName}`,
      accessMode: 'TOKEN',
      status: 'ACTIVE',
    })
    expect(preview.previewWorkerName).toMatch(new RegExp(`^vp-${fixture.v2Id}-[0-9a-f]{8}-edge$`))
    expect(preview.hostname).toBe(`${preview.previewWorkerName}.${PREVIEW_DOMAIN}`)
    expect(preview.url).toBe(`https://${preview.hostname}/`)
    expect(JSON.stringify(preview)).not.toMatch(/access_?token/i)

    // Production still serves v1; the preview Worker serves the cloned v2.
    const envelope = await desiredEnvelope(fixture.cell)
    const tenant = envelope.payload.tenants.find((t: any) => t.tenantId === fixture.team)
    const baseWorker = tenant.workers.find((w: any) => w.workerId === fixture.workerId)
    const previewWorker = tenant.workers.find((w: any) => w.workerId === preview.previewWorkerId)
    expect(baseWorker.activeVersion.versionId).toBe(fixture.v1Id)
    expect(baseWorker.activeVersion.artifactDigest).toBe(fixture.digestOne)
    expect(previewWorker.activeVersion.versionId).toBe(preview.previewVersionId)
    expect(previewWorker.activeVersion.artifactDigest).toBe(fixture.digestTwo)
    // Production keeps its own hostname and never receives the preview host;
    // the preview Worker owns only its preview hostname.
    expect(baseWorker.routes.map((r: any) => r.hostname)).toEqual([fixture.productionHostname])
    expect(baseWorker.routes.map((r: any) => r.hostname)).not.toContain(preview.hostname)
    expect(previewWorker.routes.map((r: any) => r.hostname)).toEqual([preview.hostname])
    // Side-effect schedules are not duplicated into the preview Worker.
    expect(previewWorker.crons).toEqual([])

    // Current base-Worker vars/secrets snapshot follows the candidate.
    const previewVars = await pool.query('select key, value from plane_vars where worker_id=$1', [
      preview.previewWorkerId,
    ])
    expect(previewVars.rows).toEqual([{ key: 'MODE', value: 'candidate' }])
    const previewSecrets = await pool.query(
      'select key, value from plane_secrets where worker_id=$1',
      [preview.previewWorkerId]
    )
    expect(previewSecrets.rows.map((r) => r.key)).toEqual(['API_KEY'])
    expect(
      CIPHER.decrypt(
        previewSecrets.rows[0].value,
        secretContexts.workerSecret(preview.previewWorkerId, 'API_KEY')
      )
    ).toBe('prod-secret-value')

    // Hostname is managed, verified, and the preview Worker is hidden/guarded.
    const host = await pool.query('select status, kind from plane_hostnames where hostname=$1', [
      preview.hostname,
    ])
    expect(host.rows[0]).toMatchObject({ status: 'VERIFIED', kind: 'MANAGED' })
    const list = await api('GET', `/api/v1/cells/${fixture.cell}/workers?teamId=${fixture.team}`)
    expect(JSON.stringify(list.body)).toContain(fixture.worker)
    expect(JSON.stringify(list.body)).not.toContain(preview.previewWorkerName)
    const patch = await api(
      'PATCH',
      `/api/v1/cells/${fixture.cell}/teams/${fixture.team}/workers/${preview.previewWorkerName}`,
      { compatibilityDate: '2025-01-01' }
    )
    expect(patch.status).toBe(403)
    expect(patch.body.error.code).toBe('OF_PREVIEW_MANAGED')
    const del = await api(
      'DELETE',
      `/api/v1/cells/${fixture.cell}/teams/${fixture.team}/workers/${preview.previewWorkerName}`
    )
    expect(del.status).toBe(403)

    // Idempotent repeat returns the same live preview.
    const again = await api('POST', `${fixture.base}/versions/${fixture.v2Id}/preview`, {})
    expect(again.status).toBe(200)
    expect(again.body.data.preview.previewId).toBe(preview.previewId)
    const count = await pool.query('select count(*)::int as n from plane_version_previews')
    expect(count.rows[0].n).toBe(1)

    // List/get show it; query validation is strict.
    const listed = await api('GET', `${fixture.base}/version-previews?state=live`)
    expect(listed.status).toBe(200)
    expect(listed.body.data.previews.map((p: any) => p.previewId)).toEqual([preview.previewId])
    const bad = await api('GET', `${fixture.base}/version-previews?state=nope`)
    expect(bad.status).toBe(400)
    const one = await api('GET', `${fixture.base}/version-previews/${preview.previewId}`)
    expect(one.status).toBe(200)
    expect(one.body.data.preview.previewId).toBe(preview.previewId)

    // Link reveals the token and the edge route index enforces it.
    const link = await api('POST', `${fixture.base}/version-previews/${preview.previewId}/link`, {})
    expect(link.status).toBe(200)
    const token = new URL(link.body.data.accessUrl).searchParams.get('openflare_preview_token')
    expect(token).toBeTruthy()
    const stored = await pool.query(
      'select access_token_sha256 from plane_version_previews where preview_id=$1',
      [preview.previewId]
    )
    expect(stored.rows[0].access_token_sha256).toBe(sha256(token as string))
    const edge = await api('POST', '/api/v1/edge/tokens')
    expect(edge.status).toBe(201)
    const indexRes = await app.request('/api/internal/edge/route-index', {
      headers: { authorization: `Bearer ${edge.body.data.token}` },
    })
    expect(indexRes.status).toBe(200)
    const index = (await indexRes.json()) as any
    await api('DELETE', `/api/v1/edge/tokens/${edge.body.data.tokenHash}`)
    const route = index.data.routes.find((r: any) => r.hostname === preview.hostname)
    expect(route).toMatchObject({
      workerId: preview.previewWorkerId,
      access: { mode: 'token', tokenSha256: sha256(token as string) },
    })
  })

  it('rejects an invalid TTL before touching the database', async () => {
    await expect(
      createVersionPreview(
        {
          pool,
          signing,
          secrets: CIPHER,
          metrics: testMetricsStore(),
          store: createPlaneStore(pool),
          bundleStore: new MemoryBundles(),
        } as any,
        {
          cellId: 'cell',
          teamId: 'team',
          workerName: 'edge',
          versionIdentifier: 'v1',
          ttlSeconds: 10,
          accessMode: 'TOKEN',
          previewDomain: PREVIEW_DOMAIN,
          actorId: 'test',
        }
      )
    ).rejects.toMatchObject({ status: 400, errorCode: 'OF_VERSION_PREVIEW_TTL_INVALID' })
  })

  it('requires acknowledgement for PUBLIC previews, validates TTL bounds and rejects missing versions', async () => {
    const fixture = await createFixture()
    const badTtl = await api('POST', `${fixture.base}/versions/${fixture.v2Id}/preview`, {
      ttlSeconds: 10,
    })
    expect(badTtl.status).toBe(400)
    const tooLong = await api('POST', `${fixture.base}/versions/${fixture.v2Id}/preview`, {
      ttlSeconds: 31 * 24 * 60 * 60,
    })
    expect(tooLong.status).toBe(400)
    const missing = await api('POST', `${fixture.base}/versions/missing/preview`, {})
    expect(missing.status).toBe(404)
    expect(missing.body.error.code).toBe('OF_VERSION_NOT_FOUND')

    for (const body of [
      { accessMode: 'PUBLIC' },
      { accessMode: 'PUBLIC', confirmProductionExposure: false },
    ]) {
      const refused = await api('POST', `${fixture.base}/versions/${fixture.v2Id}/preview`, body)
      expect(refused.status).toBe(400)
      expect(refused.body.error.code).toBe('OF_CONFIRMATION_REQUIRED')
      expect(refused.body.error.message).toContain('copied production secrets and shared bindings')
    }
    expect(
      (
        await pool.query('select 1 from plane_version_previews where base_worker_id=$1', [
          fixture.workerId,
        ])
      ).rows
    ).toHaveLength(0)

    const created = await api('POST', `${fixture.base}/versions/${fixture.v2Id}/preview`, {
      accessMode: 'PUBLIC',
      confirmProductionExposure: true,
      ttlSeconds: 3600,
    })
    expect(created.status).toBe(201)
    const preview = created.body.data.preview
    expect(preview.accessMode).toBe('PUBLIC')
    const link = await api('POST', `${fixture.base}/version-previews/${preview.previewId}/link`, {})
    expect(link.body.data.accessUrl).toBe(preview.url)
    const edge = await api('POST', '/api/v1/edge/tokens')
    const indexRes = await app.request('/api/internal/edge/route-index', {
      headers: { authorization: `Bearer ${edge.body.data.token}` },
    })
    const index = (await indexRes.json()) as any
    await api('DELETE', `/api/v1/edge/tokens/${edge.body.data.tokenHash}`)
    const route = index.data.routes.find((r: any) => r.hostname === preview.hostname)
    expect(route.access).toBeUndefined()
  })

  it('revokes on delete, expires on the sweep, enforces quota and audits lifecycle', async () => {
    const fixture = await createFixture()
    const created = await api('POST', `${fixture.base}/versions/${fixture.v2Id}/preview`, {})
    const preview = created.body.data.preview
    expect(
      (
        await pool.query(
          `select action, outcome from plane_audit_events
            where resource_id=$1 order by occurred_at desc limit 1`,
          [preview.previewId]
        )
      ).rows[0]
    ).toMatchObject({ action: 'worker.version.preview', outcome: 'success' })

    // Shared team preview quota counts saved-version previews.
    await pool.query(
      `insert into plane_team_quotas (team_id, previews_max) values ($1,1)
       on conflict (team_id) do update set previews_max=1`,
      [fixture.team]
    )
    const overQuota = await api('POST', `${fixture.base}/versions/${fixture.v1Id}/preview`, {})
    expect(overQuota.status).toBe(409)
    expect(overQuota.body.error.code).toBe('OF_PREVIEW_QUOTA')

    const removed = await api('DELETE', `${fixture.base}/version-previews/${preview.previewId}`)
    expect(removed.status).toBe(200)
    expect(removed.body.data.preview.status).toBe('DELETED')
    expect(removed.body.data.preview.closedAt).toBeTruthy()
    const goneWorker = await pool.query('select 1 from plane_workers where id=$1', [
      preview.previewWorkerId,
    ])
    expect(goneWorker.rows).toHaveLength(0)
    const goneHost = await pool.query('select 1 from plane_hostnames where hostname=$1', [
      preview.hostname,
    ])
    expect(goneHost.rows).toHaveLength(0)
    const revoked = await api(
      'POST',
      `${fixture.base}/version-previews/${preview.previewId}/link`,
      {}
    )
    expect(revoked.body.data.accessUrl).toBeNull()
    const stored = await pool.query(
      'select access_token from plane_version_previews where preview_id=$1',
      [preview.previewId]
    )
    expect(stored.rows[0].access_token).toBeNull()
    const edge = await api('POST', '/api/v1/edge/tokens')
    const indexRes = await app.request('/api/internal/edge/route-index', {
      headers: { authorization: `Bearer ${edge.body.data.token}` },
    })
    const index = (await indexRes.json()) as any
    await api('DELETE', `/api/v1/edge/tokens/${edge.body.data.tokenHash}`)
    expect(index.data.routes.some((r: any) => r.hostname === preview.hostname)).toBe(false)
    // Production still serves v1 untouched.
    const envelope = await desiredEnvelope(fixture.cell)
    const tenant = envelope.payload.tenants.find((t: any) => t.tenantId === fixture.team)
    expect(tenant.workers.map((w: any) => w.workerId)).toEqual([fixture.workerId])
    expect(tenant.workers[0].activeVersion.versionId).toBe(fixture.v1Id)
    expect(tenant.workers[0].routes.map((r: any) => r.hostname)).toEqual([
      fixture.productionHostname,
    ])
    const deletedAudit = await pool.query(
      `select action from plane_audit_events where resource_id=$1 order by occurred_at desc limit 1`,
      [preview.previewId]
    )
    expect(deletedAudit.rows[0].action).toBe('worker.version_preview.delete')

    // Expiry sweep tears down the preview and records an audit row.
    await pool.query('update plane_team_quotas set previews_max=10 where team_id=$1', [
      fixture.team,
    ])
    const expiring = await api('POST', `${fixture.base}/versions/${fixture.v1Id}/preview`, {
      ttlSeconds: 300,
    })
    expect(expiring.status).toBe(201)
    const expiringPreview = expiring.body.data.preview
    await pool.query(
      `update plane_version_previews set expires_at=now() - interval '1 minute' where preview_id=$1`,
      [expiringPreview.previewId]
    )
    const report = await sweepVersionPreviews({ pool, signing })
    expect(report.marked).toBeGreaterThanOrEqual(1)
    const expired = await api(
      'GET',
      `${fixture.base}/version-previews/${expiringPreview.previewId}`
    )
    expect(expired.body.data.preview.status).toBe('EXPIRED')
    expect(
      (
        await pool.query('select 1 from plane_workers where id=$1', [
          expiringPreview.previewWorkerId,
        ])
      ).rows
    ).toHaveLength(0)
    const expireAudit = await pool.query(
      `select action from plane_audit_events where resource_id=$1 and action='worker.version_preview.expire'`,
      [expiringPreview.previewId]
    )
    expect(expireAudit.rows).toHaveLength(1)
  })

  it('orphans a preview when its source Worker disappears', async () => {
    const fixture = await createFixture()
    const created = await api('POST', `${fixture.base}/versions/${fixture.v2Id}/preview`, {})
    const preview = created.body.data.preview
    await pool.query('delete from plane_workers where id=$1', [fixture.workerId])
    const report = await sweepVersionPreviews({ pool, signing })
    expect(report.tornDown).toBeGreaterThanOrEqual(1)
    const result = await pool.query(
      'select status from plane_version_previews where preview_id=$1',
      [preview.previewId]
    )
    expect(result.rows[0].status).toBe('ORPHANED')
    expect(
      (await pool.query('select 1 from plane_workers where id=$1', [preview.previewWorkerId])).rows
    ).toHaveLength(0)
  })

  it('gives two teams with the same worker name and version id different preview hosts', async () => {
    // Version ids are client-chosen and Worker names are per team, while
    // preview hostnames are global: the derived host must be team-scoped.
    const sharedVersionId = `vshared-${randomBytes(4).toString('hex')}`
    const first = await createFixture({ v2Id: sharedVersionId })
    const firstCreated = await api('POST', `${first.base}/versions/${sharedVersionId}/preview`, {})
    expect(firstCreated.status).toBe(201)
    const firstPreview = firstCreated.body.data.preview
    // Free the globally unique version id so the second team can reuse it;
    // the first team's preview hostname has just been released.
    const removed = await api('DELETE', `${first.base}/version-previews/${firstPreview.previewId}`)
    expect(removed.status).toBe(200)
    await pool.query('delete from plane_workers where id=$1', [first.workerId])

    const second = await createFixture({ v2Id: sharedVersionId })
    expect(second.worker).toBe(first.worker)
    expect(second.team).not.toBe(first.team)
    const secondCreated = await api(
      'POST',
      `${second.base}/versions/${sharedVersionId}/preview`,
      {}
    )
    expect(secondCreated.status).toBe(201)
    const secondPreview = secondCreated.body.data.preview
    expect(secondPreview.previewWorkerName).not.toBe(firstPreview.previewWorkerName)
    expect(secondPreview.hostname).not.toBe(firstPreview.hostname)
    expect(secondPreview.previewWorkerName).toMatch(
      new RegExp(`^vp-${sharedVersionId}-[0-9a-f]{8}-edge$`)
    )
  })

  it('refuses a preview host another team released within the cooldown', async () => {
    const fixture = await createFixture()
    const hostname = versionPreviewHostname(
      PREVIEW_DOMAIN,
      fixture.team,
      fixture.v2Id,
      fixture.worker
    )
    await pool.query(
      `insert into plane_hostname_releases (hostname, team_id, kind, released_at)
       values ($1, $2, 'MANAGED', now())
       on conflict (hostname) do update set team_id=excluded.team_id, released_at=now()`,
      [hostname, `other-${fixture.team}`]
    )
    try {
      const created = await api('POST', `${fixture.base}/versions/${fixture.v2Id}/preview`, {})
      expect(created.status).toBe(409)
      expect(created.body.error.code).toBe('OF_HOSTNAME_COOLDOWN')
      const rows = await pool.query(
        'select 1 from plane_version_previews where base_worker_id=$1',
        [fixture.workerId]
      )
      expect(rows.rows).toHaveLength(0)
    } finally {
      await pool.query('delete from plane_hostname_releases where hostname=$1', [hostname])
    }
  })
})
