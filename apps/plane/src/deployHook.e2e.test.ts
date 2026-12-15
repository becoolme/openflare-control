/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/** Deploy-hook e2e: per-request `env`/`build`/`cache` parameters on Workers
 * and standalone containers — env guard/selection, unknown-parameter
 * rejection, current vs latest redeploys, and `cache=0` landing on the
 * enqueued image build's cache policy. */
import { gzipSync } from 'node:zlib'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { MemoryContainerUploadStore } from './containerUploadStore.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'deploy-hook-e2e-token'
const IMAGE_DIGEST = 'sha256:' + 'e'.repeat(64)

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('deploy hook e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `hook-${suffix}`
  const team = `hook-a-${suffix}`
  const containers = `/api/v1/cells/${cell}/teams/${team}/containers`
  const workers = `/api/v1/cells/${cell}/teams/${team}/workers`

  async function call(
    method: string,
    path: string,
    body?: unknown,
    auth = `Bearer ${TOKEN}`
  ): Promise<any> {
    const res = await app.request(path, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function apiKey(scopes: string[]): Promise<string> {
    const created = await call('POST', '/api/v1/api-keys', { label: scopes.join(' '), scopes })
    expect(created.status).toBe(201)
    return `Bearer ${created.body.data.key.token}`
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('deploy-hook-signing-000000000001'),
      secrets: createSecretsCipher('deploy-hook-secrets-key-0000001'),
      containerUploadStore: new MemoryContainerUploadStore(),
      imageBuilds: {
        enabled: true,
        uploadMaxBytes: 1_048_576,
        uploadTtlMs: 600_000,
        uploadStorageBytes: 10_000_000,
      },
      resolveImageDigest: async (image: string) =>
        image.includes('@') ? image : `${image.replace(/:[^:/]+$/, '')}@${IMAGE_DIGEST}`,
    })
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true}'::jsonb where cell_id=$1`,
      [cell]
    )
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'hook-a' })).status).toBe(201)
    expect(
      (
        await call('PATCH', `/api/v1/teams/${team}`, {
          quotas: { buildConcurrency: 10, buildsMonth: 100, buildMinutesMonth: 1000 },
        })
      ).status
    ).toBe(200)
    // A Worker row with a legacy environment name and no active version.
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name, environment_name)
       values ($1,$2,$3,'hook-worker','prod')`,
      [`${team}:hook-worker`, team, cell]
    )
  })

  afterAll(async () => {
    await pool.end()
  })

  it('rejects unknown hook parameters naming the key, on both targets', async () => {
    const worker = await call('POST', `${workers}/hook-worker/deploy-hook?bogus=1`)
    expect(worker.status).toBe(400)
    expect(worker.body.error.code).toBe('OF_DEPLOY_HOOK_PARAM_INVALID')
    expect(worker.body.error.message).toContain('"bogus"')

    const container = await call('POST', `${containers}/anything/deploy-hook?cache=maybe`)
    expect(container.status).toBe(400)
    expect(container.body.error.message).toContain('"cache" value "maybe"')
  })

  it('guards the Worker environment selection and reports a missing active version', async () => {
    const mismatch = await call('POST', `${workers}/hook-worker/deploy-hook?env=staging`)
    expect(mismatch.status).toBe(409)
    expect(mismatch.body.error.code).toBe('OF_DEPLOY_HOOK_ENV_MISMATCH')
    expect(mismatch.body.error.message).toContain('prod')

    const noActive = await call('POST', `${workers}/hook-worker/deploy-hook?env=prod&build=current`)
    expect(noActive.status).toBe(409)
    expect(noActive.body.error.code).toBe('OF_DEPLOY_HOOK_NO_ACTIVE_VERSION')

    const missing = await call('POST', `${workers}/no-such-worker/deploy-hook`)
    expect(missing.status).toBe(404)
  })

  it('redeploys a direct-image container for build=current and build=latest, with env guarding', async () => {
    const created = await call('POST', containers, {
      name: 'hook-direct',
      image: 'ghcr.io/acme/api:1.2.3',
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const firstDeployment = created.body.data.deployment.deploymentId

    const mismatch = await call('POST', `${containers}/hook-direct/deploy-hook?env=staging`)
    expect(mismatch.status).toBe(409)
    expect(mismatch.body.error.code).toBe('OF_DEPLOY_HOOK_ENV_MISMATCH')

    const current = await call(
      'POST',
      `${containers}/hook-direct/deploy-hook?env=production&build=current`
    )
    expect(current.status, JSON.stringify(current.body)).toBe(201)
    expect(current.body.data.action).toBe('redeploy-current')
    expect(current.body.data.built).toBe(false)
    expect(current.body.data.hook).toEqual({ env: 'production', build: 'current', cache: true })
    expect(current.body.data.deployment.deploymentId).not.toBe(firstDeployment)

    const latest = await call('POST', `${containers}/hook-direct/deploy-hook?build=latest&cache=0`)
    expect(latest.status, JSON.stringify(latest.body)).toBe(201)
    expect(latest.body.data.action).toBe('image-redeploy')
    expect(latest.body.data.hook.cache).toBe(false)
    expect(latest.body.data.deployment.spec.imageDigest).toContain(IMAGE_DIGEST)
  })

  it('rebuilds a build-backed container and records cache=0 on the enqueued build', async () => {
    // Create from an uploaded context: the container sits in BUILDING with a
    // queued build and no active deployment, which is the build-backed
    // state a hook rebuilds from.
    const upload = await app.request(`${containers}/hook-built/uploads`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/gzip' },
      body: gzipSync(Buffer.from(`context:${randomBytes(8).toString('hex')}`)) as never,
    })
    expect(upload.status).toBe(201)
    const { uploadId } = (await upload.json()).data
    const created = await call('POST', containers, {
      name: 'hook-built',
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
      source: { upload: uploadId },
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)

    const hooked = await call('POST', `${containers}/hook-built/deploy-hook?cache=0`)
    expect(hooked.status, JSON.stringify(hooked.body)).toBe(202)
    expect(hooked.body.data.action).toBe('rebuild')
    expect(hooked.body.data.built).toBe(true)
    const buildId = hooked.body.data.build.buildId
    const [row] = (
      await pool.query('select cache_policy from plane_image_builds where build_id=$1', [buildId])
    ).rows
    expect(row.cache_policy).toEqual({ mode: 'off' })

    const cached = await call('POST', `${containers}/hook-built/deploy-hook`)
    expect(cached.status, JSON.stringify(cached.body)).toBe(202)
    const [row2] = (
      await pool.query('select cache_policy from plane_image_builds where build_id=$1', [
        cached.body.data.build.buildId,
      ])
    ).rows
    expect(row2.cache_policy).toEqual({ mode: 'per-project' })
  })

  it('requires the containers:write scope for a container hook called with an API key', async () => {
    const narrower = await apiKey(['workers:write'])
    const denied = await call(
      'POST',
      `${containers}/hook-direct/deploy-hook?build=current`,
      undefined,
      narrower
    )
    expect(denied.status).toBe(403)

    const allowed = await apiKey(['containers:write'])
    const ok = await call(
      'POST',
      `${containers}/hook-direct/deploy-hook?build=current`,
      undefined,
      allowed
    )
    expect(ok.status, JSON.stringify(ok.body)).toBe(201)
    expect(ok.body.data.action).toBe('redeploy-current')
  })
})
