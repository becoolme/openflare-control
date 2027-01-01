/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/** Sealed per-app build environment e2e (image build pipeline §6): set/list/
 * delete with revision checks, secret values never appearing in API
 * responses, the job row, stage logs or audit events, the build-arg/secret
 * collision refusal before enqueue, and claim-time decryption into the
 * memory-only `buildEnvironment` block. */
import { randomBytes } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { readFile } from 'node:fs/promises'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher, type SecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { MemoryContainerUploadStore } from './containerUploadStore.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN_TOKEN = 'container-build-env-admin-token-0123456789'
const BUILD_RUNNER_TOKEN = 'container-build-env-runner-token-0123456789'
const SECRET_VALUE = 'npm-token-value-9f27c1ab-secret-do-not-leak'
const PUSH_PASSWORD = 'container-build-push-password-41d8-secret'
const IMAGE_DIGEST = 'sha256:' + 'd'.repeat(64)

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

const contextBytes = (label: string): Buffer =>
  gzipSync(Buffer.from(`tar-ish:${label}:${randomBytes(8).toString('hex')}`))

maybe('container sealed build environment e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let cipher: SecretsCipher
  const objectStore = new MemoryContainerUploadStore()
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `cbe-${suffix}`
  const team = `cbe-a-${suffix}`
  const base = `/api/v1/cells/${cell}/teams/${team}/containers`
  const createdContainers: string[] = []

  async function call(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {}
  ): Promise<any> {
    const res = await app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${ADMIN_TOKEN}`,
        'content-type': 'application/json',
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return {
      status: res.status,
      body: text ? JSON.parse(text) : null,
      headers: res.headers,
    }
  }

  async function runnerCall(
    method: string,
    path: string,
    body?: unknown,
    target: ReturnType<typeof createApp> = app
  ): Promise<any> {
    const res = await target.request(path, {
      method,
      headers: {
        authorization: `Bearer ${BUILD_RUNNER_TOKEN}`,
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function createContainer(name: string) {
    const res = await call('POST', base, {
      name,
      image: 'ghcr.io/acme/api:1.2.3',
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
    })
    expect(res.status).toBe(201)
    createdContainers.push(res.body.data.container.containerId)
    return res.body.data.container
  }

  /** A fresh app instance sharing the pool, cipher and upload store, like a
   * restarted plane or a second replica. */
  function makeApp() {
    return createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: ADMIN_TOKEN,
      buildRunnerToken: BUILD_RUNNER_TOKEN,
      signing: resolvePlaneSigningKey('container-build-env-signing-secret-0001'),
      secrets: cipher,
      containerUploadStore: objectStore,
      imageBuilds: {
        enabled: true,
        uploadMaxBytes: 1024 * 1024,
        uploadTtlMs: 10 * 60_000,
        leaseMs: 30_000,
        pushCredentialProvider: () => ({
          registry: 'registry.example.test',
          username: 'build-push-user',
          password: PUSH_PASSWORD,
        }),
      },
      resolveImageDigest: async (image: string) =>
        image.includes('@') ? image : `${image.replace(/:[^:/]+$/, '')}@${IMAGE_DIGEST}`,
    })
  }

  const envPath = (name: string) => `${base}/${name}/build-environment`

  async function setEnvironment(name: string, revision: string, variables: unknown[]) {
    return call('PUT', envPath(name), { variables }, { 'if-match': `"${revision}"` })
  }

  async function storedEnvironment(containerId: string) {
    const [row] = (
      await pool.query(
        'select build_environment, build_env_revision from plane_containers where container_id=$1',
        [containerId]
      )
    ).rows
    return row as { build_environment: string | null; build_env_revision: string | null }
  }

  async function uploadContext(name: string) {
    const bytes = contextBytes(name)
    const res = await app.request(`${base}/${name}/uploads`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/gzip' },
      body: bytes as unknown as BodyInit,
    })
    expect(res.status).toBe(201)
    return (await res.json()).data
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    // Shared database: clear queued builds from other suites so the claim in
    // this file is the head of the queue (serial file execution).
    await pool.query('delete from plane_image_builds')
    cipher = createSecretsCipher('container-build-env-secrets-key-00000001')
    app = makeApp()
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true}'::jsonb where cell_id=$1`,
      [cell]
    )
    expect(
      (await call('POST', '/api/v1/teams', { teamId: team, name: 'build-env-a' })).status
    ).toBe(201)
  })

  afterEach(async () => {
    for (const containerId of createdContainers.splice(0)) {
      await pool.query('delete from plane_containers where container_id=$1', [containerId])
    }
  })

  afterAll(async () => {
    await pool.end()
  })

  it('lists empty, seals on set, preserves omitted secret values and deletes by omission', async () => {
    const container = await createContainer('env-basic')
    const empty = await call('GET', envPath('env-basic'))
    expect(empty.status).toBe(200)
    expect(empty.body.data).toEqual({ revision: container.containerId, variables: [] })
    expect(empty.headers.get('etag')).toBe(`"${container.containerId}"`)

    expect((await call('PUT', envPath('env-basic'), { variables: [] })).status).toBe(412)
    expect(
      (
        await call(
          'PUT',
          envPath('env-basic'),
          { variables: [] },
          {
            'if-match': '"stale-revision"',
          }
        )
      ).status
    ).toBe(412)

    const set = await setEnvironment('env-basic', container.containerId, [
      { name: 'NPM_TOKEN', secret: true, value: SECRET_VALUE },
      { name: 'RELEASE_CHANNEL', secret: false, value: 'stable' },
    ])
    expect(set.status).toBe(200)
    expect(set.body.data.revision).not.toBe(container.containerId)
    expect(set.headers.get('etag')).toBe(`"${set.body.data.revision}"`)
    expect(set.body.data.variables).toEqual([
      { name: 'NPM_TOKEN', secret: true },
      { name: 'RELEASE_CHANNEL', secret: false, value: 'stable' },
    ])
    expect(JSON.stringify(set.body)).not.toContain(SECRET_VALUE)

    const stored = await storedEnvironment(container.containerId)
    expect(stored.build_environment).not.toBeNull()
    expect(stored.build_environment).not.toContain(SECRET_VALUE)
    expect(
      JSON.parse(
        cipher.decrypt(
          stored.build_environment!,
          secretContexts.containerBuildEnvironment(container.containerId)
        )
      )
    ).toEqual([
      { name: 'NPM_TOKEN', secret: true, value: SECRET_VALUE },
      { name: 'RELEASE_CHANNEL', secret: false, value: 'stable' },
    ])

    const listed = await call('GET', envPath('env-basic'))
    expect(listed.body.data.variables).toEqual(set.body.data.variables)
    expect(JSON.stringify(listed.body)).not.toContain(SECRET_VALUE)

    // Omitting a secret value keeps the stored one; changing the public one works.
    const preserved = await setEnvironment('env-basic', set.body.data.revision, [
      { name: 'NPM_TOKEN', secret: true },
      { name: 'RELEASE_CHANNEL', secret: false, value: 'beta' },
    ])
    expect(preserved.status).toBe(200)
    expect(
      JSON.parse(
        cipher.decrypt(
          (await storedEnvironment(container.containerId)).build_environment!,
          secretContexts.containerBuildEnvironment(container.containerId)
        )
      )
    ).toEqual([
      { name: 'NPM_TOKEN', secret: true, value: SECRET_VALUE },
      { name: 'RELEASE_CHANNEL', secret: false, value: 'beta' },
    ])

    // Omitting an entry deletes it.
    const pruned = await setEnvironment('env-basic', preserved.body.data.revision, [
      { name: 'NPM_TOKEN', secret: true },
    ])
    expect(pruned.status).toBe(200)
    expect(pruned.body.data.variables).toEqual([{ name: 'NPM_TOKEN', secret: true }])
    expect(
      JSON.parse(
        cipher.decrypt(
          (await storedEnvironment(container.containerId)).build_environment!,
          secretContexts.containerBuildEnvironment(container.containerId)
        )
      )
    ).toEqual([{ name: 'NPM_TOKEN', secret: true, value: SECRET_VALUE }])

    const audits = await pool.query(
      `select details from plane_audit_events
        where action='container.build_environment.set' and resource_id=$1`,
      [container.containerId]
    )
    expect(audits.rows.length).toBeGreaterThanOrEqual(3)
    expect(JSON.stringify(audits.rows)).not.toContain(SECRET_VALUE)
  })

  it('deletes one variable with a fresh revision and 404s for a missing one', async () => {
    const container = await createContainer('env-delete')
    const set = await setEnvironment('env-delete', container.containerId, [
      { name: 'NPM_TOKEN', secret: true, value: SECRET_VALUE },
      { name: 'RELEASE_CHANNEL', secret: false, value: 'stable' },
    ])
    expect(set.status).toBe(200)

    const deleted = await call('DELETE', `${envPath('env-delete')}/RELEASE_CHANNEL`, undefined, {
      'if-match': `"${set.body.data.revision}"`,
    })
    expect(deleted.status).toBe(200)
    expect(deleted.body.data).toMatchObject({
      name: 'RELEASE_CHANNEL',
      deleted: true,
      variables: [{ name: 'NPM_TOKEN', secret: true }],
    })
    expect(JSON.stringify(deleted.body)).not.toContain(SECRET_VALUE)

    const missing = await call('DELETE', `${envPath('env-delete')}/RELEASE_CHANNEL`, undefined, {
      'if-match': `"${deleted.body.data.revision}"`,
    })
    expect(missing.status).toBe(404)
    expect(missing.body.error.code).toBe('OF_BUILD_VARIABLE_NOT_FOUND')

    const stale = await call('DELETE', `${envPath('env-delete')}/NPM_TOKEN`, undefined, {
      'if-match': `"${set.body.data.revision}"`,
    })
    expect(stale.status).toBe(412)

    const listed = await call('GET', envPath('env-delete'))
    expect(listed.body.data.variables).toEqual([{ name: 'NPM_TOKEN', secret: true }])

    const audits = await pool.query(
      `select details from plane_audit_events
        where action='container.build_environment.delete' and resource_id=$1`,
      [container.containerId]
    )
    expect(audits.rows).toHaveLength(1)
    expect(JSON.stringify(audits.rows)).not.toContain(SECRET_VALUE)
  })

  it('rejects build-arg collisions before enqueue, decrypts claims and redacts logs/audit', async () => {
    const container = await createContainer('env-claim')
    const set = await setEnvironment('env-claim', container.containerId, [
      { name: 'NPM_TOKEN', secret: true, value: SECRET_VALUE },
      { name: 'RELEASE_CHANNEL', secret: false, value: 'stable' },
    ])
    expect(set.status).toBe(200)
    const upload = await uploadContext('env-claim')

    const countBuilds = async () =>
      Number(
        (
          await pool.query(
            'select count(*)::int as n from plane_image_builds where container_id=$1',
            [container.containerId]
          )
        ).rows[0].n
      )
    const countDeployments = async () =>
      Number(
        (
          await pool.query(
            'select count(*)::int as n from plane_container_deployments where container_id=$1',
            [container.containerId]
          )
        ).rows[0].n
      )
    const buildsBefore = await countBuilds()
    const deploymentsBefore = await countDeployments()

    const colliding = await call('POST', `${base}/env-claim/deployments`, {
      source: {
        upload: upload.uploadId,
        buildArgs: { NPM_TOKEN: 'public-value', NODE_ENV: 'production' },
      },
    })
    expect(colliding.status).toBe(400)
    expect(colliding.body.error.code).toBe('OF_BUILD_ARG_SECRET_COLLISION')
    expect(JSON.stringify(colliding.body)).not.toContain(SECRET_VALUE)
    expect(await countBuilds()).toBe(buildsBefore)
    expect(await countDeployments()).toBe(deploymentsBefore)

    const enqueued = await call('POST', `${base}/env-claim/deployments`, {
      source: { upload: upload.uploadId, buildArgs: { NODE_ENV: 'production' } },
    })
    expect(enqueued.status).toBe(202)
    const buildId = enqueued.body.data.build.buildId
    expect(await countBuilds()).toBe(buildsBefore + 1)

    const enqueueAudit = await pool.query(
      `select details from plane_audit_events
        where action='container.build.enqueue' and resource_id=$1`,
      [buildId]
    )
    expect(JSON.stringify(enqueueAudit.rows)).not.toContain(SECRET_VALUE)

    const claimed = await runnerCall('POST', '/api/internal/image-builds/jobs/claim', {
      runnerId: 'runner-one',
    })
    expect(claimed.status).toBe(200)
    const job = claimed.body.data.job
    expect(job.buildId).toBe(buildId)
    expect(job.buildEnvironment).toEqual([
      { name: 'NPM_TOKEN', secret: true, value: SECRET_VALUE },
      { name: 'RELEASE_CHANNEL', secret: false, value: 'stable' },
    ])
    expect(job.buildArgs).toEqual({ NODE_ENV: 'production' })

    const jobRow = await pool.query('select * from plane_image_builds where build_id=$1', [buildId])
    expect(JSON.stringify(jobRow.rows[0])).not.toContain(SECRET_VALUE)
    expect(jobRow.rows[0]).not.toHaveProperty('build_environment')
    const containerRow = await storedEnvironment(container.containerId)
    expect(containerRow.build_environment).not.toContain(SECRET_VALUE)

    const building = await runnerCall('POST', `/api/internal/image-builds/jobs/${buildId}/state`, {
      runnerId: 'runner-one',
      attempt: job.attempt,
      state: 'BUILDING',
    })
    expect(building.status).toBe(200)
    const logged = await runnerCall(
      'PUT',
      `/api/internal/image-builds/jobs/${buildId}/logs/build`,
      {
        runnerId: 'runner-one',
        attempt: job.attempt,
        stdout: `installing with token ${SECRET_VALUE}`,
        stderr: 'see stdout',
        truncated: false,
      }
    )
    expect(logged.status).toBe(200)
    const storedLog = await pool.query(
      'select stdout, stderr from plane_build_stage_logs where build_id=$1 and stage=$2',
      [buildId, 'build']
    )
    expect(storedLog.rows[0].stdout).not.toContain(SECRET_VALUE)
    expect(storedLog.rows[0].stdout).toContain('[redacted]')

    const failed = await runnerCall('POST', `/api/internal/image-builds/jobs/${buildId}/fail`, {
      runnerId: 'runner-one',
      attempt: job.attempt,
      errorCode: 'BUILD_FAILED',
      errorMessage: `build failed for ${SECRET_VALUE}`,
    })
    expect(failed.status).toBe(200)
    const failedRow = await pool.query(
      'select error_message from plane_image_builds where build_id=$1',
      [buildId]
    )
    expect(failedRow.rows[0].error_message).not.toContain(SECRET_VALUE)
    const failAudit = await pool.query(
      `select details from plane_audit_events
        where action='container.build.fail' and resource_id=$1 order by id desc limit 1`,
      [buildId]
    )
    expect(JSON.stringify(failAudit.rows)).not.toContain(SECRET_VALUE)
    const events = await pool.query(
      'select message, metadata from plane_image_build_events where build_id=$1',
      [buildId]
    )
    expect(JSON.stringify(events.rows)).not.toContain(SECRET_VALUE)

    const listed = await call('GET', envPath('env-claim'))
    expect(JSON.stringify(listed.body)).not.toContain(SECRET_VALUE)
  })

  it('fails a build whose sealed environment is unreadable and claims the next one', async () => {
    const broken = await createContainer('env-broken')
    expect(
      (
        await setEnvironment('env-broken', broken.containerId, [
          { name: 'NPM_TOKEN', secret: true, value: SECRET_VALUE },
        ])
      ).status
    ).toBe(200)
    await createContainer('env-healthy')
    const brokenUpload = await uploadContext('env-broken')
    const healthyUpload = await uploadContext('env-healthy')

    const brokenBuild = await call('POST', `${base}/env-broken/deployments`, {
      source: { upload: brokenUpload.uploadId },
    })
    expect(brokenBuild.status).toBe(202)
    const healthyBuild = await call('POST', `${base}/env-healthy/deployments`, {
      source: { upload: healthyUpload.uploadId },
    })
    expect(healthyBuild.status).toBe(202)
    // Simulate ciphertext sealed under a previous key: no longer decryptable.
    const foreign = createSecretsCipher('container-build-env-secrets-key-rotated-0002')
    await pool.query('update plane_containers set build_environment=$2 where container_id=$1', [
      broken.containerId,
      foreign.encrypt(
        JSON.stringify([{ name: 'NPM_TOKEN', secret: true, value: 'x' }]),
        secretContexts.containerBuildEnvironment(broken.containerId)
      ),
    ])

    const claimed = await runnerCall('POST', '/api/internal/image-builds/jobs/claim', {
      runnerId: 'runner-two',
    })
    expect(claimed.status).toBe(200)
    expect(claimed.body.data.job.buildId).toBe(healthyBuild.body.data.build.buildId)
    expect(claimed.body.data.job.buildEnvironment).toEqual([])

    const brokenRow = await pool.query(
      'select status, error_code, error_message from plane_image_builds where build_id=$1',
      [brokenBuild.body.data.build.buildId]
    )
    expect(brokenRow.rows[0]).toMatchObject({
      status: 'FAILED',
      error_code: 'OF_BUILD_ENV_UNREADABLE',
    })
    expect(brokenRow.rows[0].error_message).not.toContain(SECRET_VALUE)
    const brokenDeployment = await pool.query(
      'select status from plane_container_deployments where deployment_id=$1',
      [brokenBuild.body.data.deployment?.deploymentId ?? brokenBuild.body.data.build.deploymentId]
    )
    expect(brokenDeployment.rows[0]?.status).toBe('FAILED')
  })

  it('fails a queued build whose build argument became a sealed secret name before claim', async () => {
    const late = await createContainer('env-late')
    await createContainer('env-late-ok')
    const lateUpload = await uploadContext('env-late')
    const okUpload = await uploadContext('env-late-ok')

    // No sealed environment yet, so enqueue accepts the public argument.
    const lateBuild = await call('POST', `${base}/env-late/deployments`, {
      source: { upload: lateUpload.uploadId, buildArgs: { NPM_TOKEN: 'public-value' } },
    })
    expect(lateBuild.status).toBe(202)
    const okBuild = await call('POST', `${base}/env-late-ok/deployments`, {
      source: { upload: okUpload.uploadId },
    })
    expect(okBuild.status).toBe(202)

    // The same name becomes a sealed secret while the build is still queued.
    expect(
      (
        await setEnvironment('env-late', late.containerId, [
          { name: 'NPM_TOKEN', secret: true, value: SECRET_VALUE },
        ])
      ).status
    ).toBe(200)

    const claimed = await runnerCall('POST', '/api/internal/image-builds/jobs/claim', {
      runnerId: 'runner-three',
    })
    expect(claimed.status).toBe(200)
    expect(claimed.body.data.job.buildId).toBe(okBuild.body.data.build.buildId)
    expect(JSON.stringify(claimed.body)).not.toContain(SECRET_VALUE)

    const lateRow = await pool.query(
      'select status, error_code, error_message from plane_image_builds where build_id=$1',
      [lateBuild.body.data.build.buildId]
    )
    expect(lateRow.rows[0]).toMatchObject({
      status: 'FAILED',
      error_code: 'OF_BUILD_ARG_SECRET_COLLISION',
    })
    expect(lateRow.rows[0].error_message).not.toContain(SECRET_VALUE)
    expect(lateRow.rows[0].error_message).not.toContain('NPM_TOKEN')
  })

  it('redacts sealed build secrets on a plane instance that did not serve the claim', async () => {
    const container = await createContainer('env-replica')
    expect(
      (
        await setEnvironment('env-replica', container.containerId, [
          { name: 'NPM_TOKEN', secret: true, value: SECRET_VALUE },
        ])
      ).status
    ).toBe(200)
    const upload = await uploadContext('env-replica')
    const enqueued = await call('POST', `${base}/env-replica/deployments`, {
      source: { upload: upload.uploadId },
    })
    expect(enqueued.status).toBe(202)
    const claimed = await runnerCall('POST', '/api/internal/image-builds/jobs/claim', {
      runnerId: 'runner-replica',
    })
    expect(claimed.status).toBe(200)
    const job = claimed.body.data.job
    expect(job.buildId).toBe(enqueued.body.data.build.buildId)

    // The replica never saw the claim response; it re-reads the container's
    // sealed environment before accepting the runner's later reports.
    const replica = makeApp()
    const building = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${job.buildId}/state`,
      { runnerId: 'runner-replica', attempt: job.attempt, state: 'BUILDING' },
      replica
    )
    expect(building.status).toBe(200)
    const logged = await runnerCall(
      'PUT',
      `/api/internal/image-builds/jobs/${job.buildId}/logs/build`,
      {
        runnerId: 'runner-replica',
        attempt: job.attempt,
        stdout: `installing with token ${SECRET_VALUE}`,
        stderr: 'see stdout',
        truncated: false,
      },
      replica
    )
    expect(logged.status).toBe(200)
    const stored = await pool.query(
      'select stdout from plane_build_stage_logs where build_id=$1 and attempt=$2 and stage=$3',
      [job.buildId, job.attempt, 'build']
    )
    expect(stored.rows[0].stdout).not.toContain(SECRET_VALUE)
    expect(stored.rows[0].stdout).toContain('[redacted]')
  })

  it('clears the sealed build environment when a container is deleted or purged', async () => {
    const softDeleted = await createContainer('env-soft-delete')
    expect(
      (
        await setEnvironment('env-soft-delete', softDeleted.containerId, [
          { name: 'NPM_TOKEN', secret: true, value: SECRET_VALUE },
        ])
      ).status
    ).toBe(200)
    expect((await storedEnvironment(softDeleted.containerId)).build_environment).not.toBeNull()

    expect((await call('DELETE', `${base}/env-soft-delete`)).status).toBe(200)
    expect(await storedEnvironment(softDeleted.containerId)).toMatchObject({
      build_environment: null,
      build_env_revision: null,
    })

    const purged = await createContainer('env-hard-purge')
    expect(
      (
        await setEnvironment('env-hard-purge', purged.containerId, [
          { name: 'NPM_TOKEN', secret: true, value: SECRET_VALUE },
        ])
      ).status
    ).toBe(200)
    expect((await call('DELETE', `${base}/env-hard-purge?purgeVolumes=1`)).status).toBe(200)
    expect(await storedEnvironment(purged.containerId)).toMatchObject({
      build_environment: null,
      build_env_revision: null,
    })
    expect(JSON.stringify(await storedEnvironment(purged.containerId))).not.toContain(SECRET_VALUE)
  })

  it('requires step-up for the sealed build-environment write routes', async () => {
    const container = await createContainer('env-step-up')
    const tag = suffix.replace(/\D/g, '').slice(-10)
    const created = await call('POST', '/api/v1/members', {
      login: `bes${tag}`,
      teamId: team,
      role: 'deployer',
    })
    expect(created.status).toBe(201)
    const member = { authorization: `Bearer ${created.body.data.credential}` }
    expect(
      (await call('PATCH', `/api/v1/teams/${team}`, { allowMemberContainerDeploy: true })).status
    ).toBe(200)

    // A member credential cannot confirm a second factor. When the policy
    // protects these actions, both writes are refused before any handler runs.
    const policy = await call('PUT', '/api/v1/auth/step-up/policy', {
      memberBearerAllowed: false,
      actions: {
        'containers.build_environment.set': 'always',
        'containers.build_environment.delete': 'always',
      },
    })
    expect(policy.status).toBe(200)
    try {
      const put = await call(
        'PUT',
        envPath('env-step-up'),
        { variables: [{ name: 'NPM_TOKEN', secret: true, value: SECRET_VALUE }] },
        { ...member, 'if-match': `"${container.containerId}"` }
      )
      expect(put.status).toBe(403)
      expect(put.body.error).toMatchObject({
        code: 'OF_STEP_UP_REQUIRED',
        action: 'containers.build_environment.set',
      })

      const remove = await call('DELETE', `${envPath('env-step-up')}/NPM_TOKEN`, undefined, {
        ...member,
        'if-match': `"${container.containerId}"`,
      })
      expect(remove.status).toBe(403)
      expect(remove.body.error).toMatchObject({
        code: 'OF_STEP_UP_REQUIRED',
        action: 'containers.build_environment.delete',
      })

      // Neither refused call wrote a sealed value.
      expect((await storedEnvironment(container.containerId)).build_environment).toBeNull()
    } finally {
      await pool.query('delete from plane_step_up_policy where id = 1')
      await call('PATCH', `/api/v1/teams/${team}`, { allowMemberContainerDeploy: false })
    }
  })
})
