/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/** Container build-log read API e2e: stage summaries, one stored redacted
 * capture with its truncation flag, container/team scoping, missing-build and
 * missing-stage errors, and the container read authorization boundary. */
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
const TOKEN = 'container-build-logs-token'
const IMAGE_DIGEST = 'sha256:' + 'd'.repeat(64)

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('container build logs e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const objectStore = new MemoryContainerUploadStore()
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `bldlog-${suffix}`
  const team = `bldlog-a-${suffix}`
  const otherTeam = `bldlog-b-${suffix}`
  const base = `/api/v1/cells/${cell}/teams/${team}/containers`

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

  async function createContainer(name: string): Promise<any> {
    const res = await call('POST', base, {
      name,
      image: 'ghcr.io/acme/api:1.2.3',
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
    })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    return res.body.data
  }

  async function enqueueBuild(name: string): Promise<{ deploymentId: string; buildId: string }> {
    await createContainer(name)
    const upload = await app.request(`${base}/${name}/uploads`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/gzip' },
      body: gzipSync(Buffer.from(`context:${name}:${randomBytes(8).toString('hex')}`)) as never,
    })
    expect(upload.status).toBe(201)
    const { uploadId } = (await upload.json()).data
    const deployed = await call('POST', `${base}/${name}/deployments`, {
      source: { upload: uploadId },
    })
    expect(deployed.status).toBe(202)
    return {
      deploymentId: deployed.body.data.deployment.deploymentId,
      buildId: deployed.body.data.deployment.buildId,
    }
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
      signing: resolvePlaneSigningKey('container-build-logs-signing-000001'),
      secrets: createSecretsCipher('container-build-logs-secrets-key-001'),
      containerUploadStore: objectStore,
      imageBuilds: {
        enabled: true,
        uploadMaxBytes: 4096,
        uploadTtlMs: 60_000,
        uploadStorageBytes: 1_000_000,
      },
      resolveImageDigest: async (image: string) =>
        image.includes('@') ? image : `${image.replace(/:[^:/]+$/, '')}@${IMAGE_DIGEST}`,
    })
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true}'::jsonb where cell_id=$1`,
      [cell]
    )
    for (const [id, name] of [
      [team, 'build-logs-a'],
      [otherTeam, 'build-logs-b'],
    ])
      expect((await call('POST', '/api/v1/teams', { teamId: id, name })).status).toBe(201)
    expect(
      (
        await call('PATCH', `/api/v1/teams/${team}`, {
          quotas: { buildConcurrency: 10, buildsMonth: 100, buildMinutesMonth: 1000 },
        })
      ).status
    ).toBe(200)
  })

  afterAll(async () => {
    await pool.end()
  })

  it('serves retained stage summaries and the stored redacted capture', async () => {
    const { deploymentId, buildId } = await enqueueBuild('build-logs-app')
    const stdout = 'installing dependencies\nAuthorization: [redacted]\nbuilding image\n'
    const stderr = 'warning: cache miss\n'
    await pool.query(
      `insert into plane_build_stage_logs
         (build_id,attempt,stage,stdout,stderr,truncated,created_at)
       values ($1,1,'prepare','prepared context','',false,now()-interval '2 seconds'),
              ($1,1,'build',$2,$3,true,now())`,
      [buildId, stdout, stderr]
    )

    const listed = await call('GET', `${base}/build-logs-app/deployments/${deploymentId}/logs`)
    expect(listed.status).toBe(200)
    expect(listed.body.data.logs).toHaveLength(2)
    expect(listed.body.data.logs[0]).toMatchObject({
      attempt: 1,
      stage: 'prepare',
      truncated: false,
      bytes: Buffer.byteLength('prepared context'),
    })
    expect(listed.body.data.logs[1]).toMatchObject({
      attempt: 1,
      stage: 'build',
      truncated: true,
      bytes: Buffer.byteLength(stdout) + Buffer.byteLength(stderr),
    })
    expect(typeof listed.body.data.logs[1].createdAt).toBe('string')

    const detail = await call(
      'GET',
      `${base}/build-logs-app/deployments/${deploymentId}/logs/1/build`
    )
    expect(detail.status).toBe(200)
    expect(detail.body.data.log).toMatchObject({
      attempt: 1,
      stage: 'build',
      truncated: true,
      stdout,
      stderr,
      bytes: Buffer.byteLength(stdout) + Buffer.byteLength(stderr),
    })
    expect(detail.body.data.log.stdout).toContain('[redacted]')
    expect(detail.body.data.log.stdout).not.toContain('ghp_')
  })

  it('scopes the deployment to the named container and rejects missing logs', async () => {
    const { deploymentId } = await enqueueBuild('build-logs-scope')
    await createContainer('build-logs-other')
    const image = await createContainer('build-logs-image')
    const imageDeployment = image.container.activeDeploymentId

    const foreignTeam = await call(
      'GET',
      `/api/v1/cells/${cell}/teams/${otherTeam}/containers/build-logs-scope/deployments/${deploymentId}/logs`
    )
    expect(foreignTeam.status).toBe(404)
    expect(foreignTeam.body.error.code).toBe('OF_DEPLOYMENT_NOT_FOUND')

    const foreignContainer = await call(
      'GET',
      `${base}/build-logs-other/deployments/${deploymentId}/logs`
    )
    expect(foreignContainer.status).toBe(404)
    expect(foreignContainer.body.error.code).toBe('OF_DEPLOYMENT_NOT_FOUND')

    const imageLogs = await call(
      'GET',
      `${base}/build-logs-image/deployments/${imageDeployment}/logs`
    )
    expect(imageLogs.status).toBe(404)
    expect(imageLogs.body.error.code).toBe('OF_BUILD_NOT_FOUND')

    const missingStage = await call(
      'GET',
      `${base}/build-logs-scope/deployments/${deploymentId}/logs/1/push`
    )
    expect(missingStage.status).toBe(404)
    expect(missingStage.body.error.code).toBe('OF_BUILD_STAGE_LOG_NOT_FOUND')

    const invalidStage = await call(
      'GET',
      `${base}/build-logs-scope/deployments/${deploymentId}/logs/1/deploy`
    )
    expect(invalidStage.status).toBe(400)
  })

  it('requires the same container read authorization as the deployment list', async () => {
    const { deploymentId } = await enqueueBuild('build-logs-auth')
    const path = `${base}/build-logs-auth/deployments/${deploymentId}/logs`

    const anonymous = await app.request(path)
    expect(anonymous.status).toBe(401)

    for (const scopes of [['containers:read'], ['containers:write']]) {
      const admitted = await call('GET', path, undefined, await apiKey(scopes))
      expect(admitted.status, scopes.join(',')).toBe(200)
      expect(admitted.body.data.logs).toEqual([])
    }

    const nonContainer = await call('GET', path, undefined, await apiKey(['workers:write']))
    expect(nonContainer.status).toBe(403)
  })
})
