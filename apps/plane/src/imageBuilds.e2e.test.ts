/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/** Internal image-build runner queue e2e: scoped auth, fail-closed claims,
 * lease and attempt fencing, verified context streaming, bounded redacted logs,
 * terminal failure and the exact lease-expiry retry budget. */
import { createHash, randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { gzipSync } from 'node:zlib'
import { readFile } from 'node:fs/promises'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { sampleImageBuildQueue } from './metrics/imageBuilds.js'
import { MemoryContainerUploadStore } from './containerUploadStore.js'
import { createGitHubBindingTestDeps } from './gitProviders/githubBindingTesting.js'
import { processGitWebhook } from './gitDeployments.js'
import { expireImageBuildLeases } from './imageBuilds.js'
import { evaluateTeamImageStorageQuota, forgetTeamImageBlobs } from './imageBuildQuotas.js'
import { sweepStuckJobs } from './jobSweeper.js'
import { jsonbTextByteLength } from './jsonbText.js'
import { BUILD_REGISTRY_PULL_CREDENTIAL_KIND } from './buildRegistryCredentialIssuer.js'
import {
  buildRegistryRevisionAccessToken,
  readBuildRegistryCurrentRevision,
} from './buildRegistryRevisionLookup.js'
import { buildRegistryCredential, verifyBuildRegistryPassword } from './buildRegistryCredentials.js'
import { assertCredentialScope } from './imageResolver.js'
import { collectRenderInputs } from './renderInputs.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN_TOKEN = 'image-build-admin-token-0123456789abcdef'
const GIT_RUNNER_TOKEN = 'image-build-git-token-0123456789abcdef0'
const BUILD_RUNNER_TOKEN = 'image-build-runner-token-0123456789abcdef'
const PUSH_USER = 'build-push-user'
const PUSH_PASSWORD = 'build-push-password-6f3d9c25-secret'
const READ_USER = 'build-read-user'
const READ_PASSWORD = 'build-read-password-812f4a1e-secret'
const REGISTRY = 'registry.example.test'
const IMAGE_DIGEST = 'sha256:' + 'd'.repeat(64)
const GIT_RUNNER_ID = 'git-runner-one'
const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567'
const HEAD_SHA_2 = '89abcdef0123456789abcdef0123456789abcdef'
const SUPPLIED_SHA = 'fedcba9876543210fedcba9876543210fedcba98'
const GITHUB_INSTALLATION_ID = String(8_500_000_000 + randomBytes(2).readUInt16BE(0))

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, '0') + '\0'
}

function tarBlock(name: string, content: string): Buffer {
  const bytes = Buffer.from(content)
  const block = Buffer.alloc(512)
  block.write(name, 0, 100, 'utf8')
  block.write(octal(0o644, 8), 100, 'ascii')
  block.write(octal(0, 8), 108, 'ascii')
  block.write(octal(0, 8), 116, 'ascii')
  block.write(octal(bytes.byteLength, 12), 124, 'ascii')
  block.write(octal(0, 12), 136, 'ascii')
  block.write('        ', 148, 'ascii')
  block.write('0', 156, 'ascii')
  block.write('ustar\0', 257, 'ascii')
  block.write('00', 263, 'ascii')
  let sum = 0
  for (const byte of block) sum += byte
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  return block
}

function tarGz(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = []
  for (const [name, content] of Object.entries(files)) {
    const bytes = Buffer.from(content)
    blocks.push(tarBlock(name, content))
    if (bytes.byteLength > 0) {
      const padded = Buffer.alloc(Math.ceil(bytes.byteLength / 512) * 512)
      bytes.copy(padded)
      blocks.push(padded)
    }
  }
  blocks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(blocks))
}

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

maybe('internal image-build runner queue e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let noProviderApp: ReturnType<typeof createApp>
  let disabledApp: ReturnType<typeof createApp>
  const objectStore = new MemoryContainerUploadStore()
  const githubBinding = createGitHubBindingTestDeps()
  const movedManifestNames = new Set<string>()
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `bld-${suffix}`
  const team = `bld-a-${suffix}`
  const otherTeam = `bld-b-${suffix}`
  const teamNotifyChannel = `bldn-${suffix}-team`
  const otherTeamNotifyChannel = `bldn-${suffix}-other`
  const globalNotifyChannel = `bldn-${suffix}-global`
  const base = `/api/v1/cells/${cell}/teams/${team}/containers`
  const createdContainers: string[] = []

  function makeApp(
    enabled: boolean,
    options: {
      pushProvider?: boolean
      buildRunnerToken?: string
      manifestVerifier?: import('./imageBuildCompletion.js').ImageBuildManifestVerifier
      manifestDeleter?: import('./imageBuildCompletion.js').ImageBuildManifestDeleter
      buildRegistry?: import('./buildRegistryCredentialIssuer.js').BuildRegistrySettings
      contextFetchTimeoutMs?: number
    } = {}
  ) {
    return createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: ADMIN_TOKEN,
      gitRunnerToken: GIT_RUNNER_TOKEN,
      gitBinding: githubBinding.deps,
      buildRunnerToken: options.buildRunnerToken ?? BUILD_RUNNER_TOKEN,
      signing: resolvePlaneSigningKey('image-build-signing-secret-0000000001'),
      secrets: createSecretsCipher('image-build-secrets-key-000000000000001'),
      containerUploadStore: objectStore,
      imageBuilds: {
        enabled,
        uploadMaxBytes: 1024 * 1024,
        uploadTtlMs: 10 * 60_000,
        uploadStorageBytes: 100 * 1024 * 1024,
        leaseMs: 30_000,
        ...(options.contextFetchTimeoutMs === undefined
          ? {}
          : { contextFetchTimeoutMs: options.contextFetchTimeoutMs }),
        ...(options.buildRegistry ? { buildRegistry: options.buildRegistry } : {}),
        ...(options.manifestVerifier ? { manifestVerifier: options.manifestVerifier } : {}),
        ...(options.manifestDeleter ? { manifestDeleter: options.manifestDeleter } : {}),
        ...(options.pushProvider === false
          ? {}
          : {
              pushCredentialProvider: () => ({
                registry: REGISTRY,
                username: PUSH_USER,
                password: PUSH_PASSWORD,
              }),
              readCredentialProvider: () => ({
                registry: REGISTRY,
                username: READ_USER,
                password: READ_PASSWORD,
              }),
            }),
      },
      resolveImageDigest: async (image: string) => {
        if (
          image.includes('/missing-manifest') ||
          [...movedManifestNames].some((name) => image.includes(`/${name}:`))
        ) {
          throw new Error('not found')
        }
        return image.includes('@') ? image : `${image.replace(/:[^:/]+$/, '')}@${IMAGE_DIGEST}`
      },
    })
  }

  async function call(
    target: ReturnType<typeof createApp>,
    method: string,
    path: string,
    body?: unknown,
    auth = `Bearer ${ADMIN_TOKEN}`
  ): Promise<any> {
    const res = await target.request(path, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function runnerCall(
    method: string,
    path: string,
    body?: unknown,
    target: ReturnType<typeof createApp> = app,
    token = BUILD_RUNNER_TOKEN
  ): Promise<any> {
    const res = await target.request(path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function claim(target: ReturnType<typeof createApp> = app, runnerId = 'runner-one') {
    return runnerCall('POST', '/api/internal/image-builds/jobs/claim', { runnerId }, target)
  }

  async function createContainer(
    name: string,
    target: ReturnType<typeof createApp> = app,
    cellBase = base
  ) {
    const res = await call(target, 'POST', cellBase, {
      name,
      image: 'ghcr.io/acme/api:1.2.3',
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
    })
    expect(res.status).toBe(201)
    createdContainers.push(res.body.data.container.containerId)
    return res.body.data
  }

  async function uploadContext(name: string, label = name, cellBase = base) {
    const bytes = contextBytes(label)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const uploadResponse = await app.request(`${cellBase}/${name}/uploads`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/gzip' },
      body: bytes as unknown as BodyInit,
    })
    expect(uploadResponse.status).toBe(201)
    return { bytes, sha256, upload: (await uploadResponse.json()).data as { uploadId: string } }
  }

  async function createFromUpload(
    name: string,
    source: Record<string, unknown> = {},
    body: Record<string, unknown> = {}
  ) {
    const context = await uploadContext(name)
    const created = await call(app, 'POST', `${base}`, {
      name,
      source: {
        upload: context.upload.uploadId,
        dockerfile: 'Dockerfile',
        strategy: 'dockerfile',
        ...source,
      },
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
      ...body,
    })
    expect(created.status).toBe(201)
    if (created.body.data.container) createdContainers.push(created.body.data.container.containerId)
    return { ...context, created }
  }

  async function gitRunnerCall(
    method: string,
    path: string,
    body?: unknown,
    target: ReturnType<typeof createApp> = app
  ): Promise<any> {
    const res = await target.request(path, {
      method,
      headers: {
        authorization: `Bearer ${GIT_RUNNER_TOKEN}`,
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function createFromGitHub(
    name: string,
    github: Record<string, unknown> = {},
    body: Record<string, unknown> = {},
    target: ReturnType<typeof createApp> = app
  ) {
    const res = await call(
      target,
      'POST',
      base,
      {
        name,
        source: {
          github: {
            installationId: GITHUB_INSTALLATION_ID,
            repository: 'acme/app-repo',
            branch: 'main',
            ...github,
          },
        },
        ports: [{ name: 'http', containerPort: 8080 }],
        instance: 'basic',
        ...body,
      },
      undefined
    )
    if (res.body?.data?.container?.containerId)
      createdContainers.push(res.body.data.container.containerId)
    return res
  }

  /**
   * Claim one expected source job through the real git-runner claim endpoint.
   * Earlier suites share this database and may leave queued residue jobs, so
   * a claimed foreign job is failed terminally and the scan continues.
   */
  async function claimGitJob(expectedId: string): Promise<any> {
    for (let attempt = 0; attempt < 25; attempt++) {
      const res = await gitRunnerCall('POST', '/api/internal/git-deploy/jobs/claim', {
        runnerId: GIT_RUNNER_ID,
      })
      expect(res.status).toBe(200)
      const job = res.body.data.job
      if (!job) break
      if (job.deploymentId === expectedId) return job
      const failed = await gitRunnerCall(
        'POST',
        `/api/internal/git-deploy/jobs/${job.deploymentId}/fail`,
        {
          runnerId: GIT_RUNNER_ID,
          errorCode: 'TEST_RESIDUE_SKIPPED',
          errorMessage: 'skipped residue job from another suite',
        }
      )
      expect(failed.status).toBe(200)
    }
    throw new Error(`source job ${expectedId} was not claimed`)
  }

  /** Fake git-runner: claim, pack the tree, hand off to the image build queue. */
  async function runGitCheckout(name: string, jobId: string, commitSha: string) {
    const job = await claimGitJob(jobId)
    expect(job).toMatchObject({
      deploymentId: jobId,
      commitSha,
      targetType: 'app',
      target: { type: 'app', name },
      status: 'CLONING',
    })
    const packing = await gitRunnerCall('POST', `/api/internal/git-deploy/jobs/${jobId}/state`, {
      runnerId: GIT_RUNNER_ID,
      state: 'PACKING',
    })
    expect(packing.status).toBe(200)
    const body = tarGz({ Dockerfile: 'FROM scratch\n', 'src/index.ts': 'export const v = 1\n' })
    const storedRes = await app.request(
      `/api/internal/git-deploy/build-contexts/${team}/${cell}/${name}`,
      {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${GIT_RUNNER_TOKEN}`,
          'content-type': 'application/gzip',
          'x-git-runner-id': GIT_RUNNER_ID,
          'x-git-deployment-id': jobId,
        },
        body: body as unknown as BodyInit,
      }
    )
    const stored = { status: storedRes.status, body: await storedRes.json() }
    expect(stored.status).toBe(201)
    const uploading = await gitRunnerCall('POST', `/api/internal/git-deploy/jobs/${jobId}/state`, {
      runnerId: GIT_RUNNER_ID,
      state: 'UPLOADING',
    })
    expect(uploading.status).toBe(200)
    const handed = await gitRunnerCall('POST', '/api/internal/git-deploy/build-contexts/handoff', {
      jobId,
      teamId: team,
      cellId: cell,
      name,
      uploadId: stored.body.data.uploadId,
      commitSha,
      runnerId: GIT_RUNNER_ID,
    })
    expect(handed.status).toBe(202)
    return { handed, stored }
  }

  async function enqueueBuildForContainer(
    name: string,
    source: Record<string, unknown> = {},
    cellBase = base
  ) {
    const context = await uploadContext(name, `${name}-${randomBytes(4).toString('hex')}`, cellBase)
    const deployed = await call(app, 'POST', `${cellBase}/${name}/deployments`, {
      source: {
        upload: context.upload.uploadId,
        dockerfile: 'docker/Dockerfile.web',
        target: 'production',
        buildArgs: { NODE_ENV: 'production' },
        strategy: 'dockerfile',
        ...source,
      },
    })
    expect(deployed.status).toBe(202)
    return {
      bytes: context.bytes,
      sha256: context.sha256,
      upload: context.upload,
      deployment: deployed.body.data.deployment,
      build: deployed.body.data.build,
    }
  }

  async function uploadAndEnqueue(
    name: string,
    source: Record<string, unknown> = {},
    cellBase = base
  ) {
    const created = await createContainer(name, app, cellBase)
    return { created, ...(await enqueueBuildForContainer(name, source, cellBase)) }
  }

  async function cancelDeployment(
    name: string,
    deploymentId: string,
    target: ReturnType<typeof createApp> = app
  ) {
    return call(target, 'POST', `${base}/${name}/deployments/${deploymentId}/cancel`)
  }

  function attemptHeaders(job: { attempt: number }, runnerId = 'runner-one') {
    return {
      authorization: `Bearer ${BUILD_RUNNER_TOKEN}`,
      'x-openflare-runner-id': runnerId,
      'x-openflare-build-attempt': String(job.attempt),
    }
  }

  function completionBody(
    job: { buildId: string; attempt: number },
    containerName: string,
    overrides: Record<string, unknown> = {}
  ) {
    return {
      runnerId: 'runner-one',
      attempt: job.attempt,
      digest: IMAGE_DIGEST,
      imageRef: `${REGISTRY}/${team}/${containerName}:build-${job.buildId}`,
      ...overrides,
    }
  }

  async function complete(
    job: { buildId: string; attempt: number },
    containerName: string,
    overrides: Record<string, unknown> = {},
    target: ReturnType<typeof createApp> = app
  ) {
    return runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${job.buildId}/complete`,
      completionBody(job, containerName, overrides),
      target
    )
  }

  async function publicationStats() {
    const result = await pool.query(
      'select count(*)::int as count, coalesce(max(revision),0)::int as max_revision from plane_publications where cell_id=$1',
      [cell]
    )
    return result.rows[0] as { count: number; max_revision: number }
  }

  async function latestStandaloneContainer(name: string) {
    const result = await pool.query(
      'select revision, envelope from plane_publications where cell_id=$1 order by revision desc limit 1',
      [cell]
    )
    const envelope = result.rows[0]?.envelope as
      { payload?: { tenants?: Record<string, unknown>[] } } | undefined
    const tenant = envelope?.payload?.tenants?.find((entry) => entry.tenantId === team) as
      { standaloneContainers?: Record<string, unknown>[] } | undefined
    return {
      revision: Number(result.rows[0]?.revision ?? 0),
      container: tenant?.standaloneContainers?.find((entry) => entry.name === name),
    }
  }

  async function buildFailureNotifications(buildId: string): Promise<any[]> {
    const result = await pool.query(
      `select channel_id, team_id, event_type, dedupe_key, payload
         from plane_notification_deliveries
        where event_type='container.build.failed'
          and payload->'data'->>'buildId'=$1
        order by channel_id`,
      [buildId]
    )
    return result.rows
  }

  function expectBuildFailureFanout(rows: any[]) {
    // Global subscriptions are installation-wide, so a shared test database may
    // legitimately contain more than one of them. The exact-once invariant is
    // per subscribed channel; cross-team fanout must still be zero.
    expect(rows.filter((row) => row.channel_id === teamNotifyChannel)).toHaveLength(1)
    expect(rows.filter((row) => row.channel_id === globalNotifyChannel)).toHaveLength(1)
    expect(rows.filter((row) => row.channel_id === otherTeamNotifyChannel)).toHaveLength(0)
    expect(new Set(rows.map((row) => row.channel_id)).size).toBe(rows.length)
    for (const row of rows) {
      expect(row.event_type).toBe('container.build.failed')
      expect(row.team_id).toBe(team)
      expect(row.dedupe_key).toMatch(/^container\.build\.failed:bld_[0-9a-f]{24}$/)
      expect(row.payload).toMatchObject({
        type: 'container.build.failed',
        severity: 'error',
        teamId: team,
      })
    }
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    // The plane suite shares one database across files. Upload-intake tests
    // legitimately leave queued builds behind; those rows are finished test
    // residue here and would otherwise win the global FIFO claim scan.
    await pool.query('delete from plane_image_builds')
    app = makeApp(true)
    noProviderApp = makeApp(true, { pushProvider: false })
    disabledApp = makeApp(false)
    expect((await call(app, 'POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true}'::jsonb where cell_id=$1`,
      [cell]
    )
    expect(
      (await call(app, 'POST', '/api/v1/teams', { teamId: team, name: 'builds-a' })).status
    ).toBe(201)
    expect(
      (await call(app, 'POST', '/api/v1/teams', { teamId: otherTeam, name: 'builds-b' })).status
    ).toBe(201)
    await pool.query(
      `insert into plane_github_installations
         (installation_id, app_id, account_login, account_type, private_key_secret_ref, webhook_secret_ref)
       values ($1,'123456','acme','Organization','env-file:GITHUB_APP_PRIVATE_KEY_FILE','env-file:GITHUB_WEBHOOK_SECRET_FILE')
       on conflict (installation_id) do nothing`,
      [GITHUB_INSTALLATION_ID]
    )
    for (const [channelId, channelTeam] of [
      [teamNotifyChannel, team],
      [otherTeamNotifyChannel, otherTeam],
      [globalNotifyChannel, null],
    ] as const) {
      await pool.query(
        `insert into plane_notification_channels (channel_id, team_id, kind, name, url_sealed, secret_sealed)
         values ($1,$2,'webhook','build failures','enc:v1:x','enc:v1:x')`,
        [channelId, channelTeam]
      )
      await pool.query(
        `insert into plane_notification_subscriptions (channel_id, event_type)
         values ($1,'container.build.failed')`,
        [channelId]
      )
    }
  })

  afterEach(async () => {
    githubBinding.setHandler()
    movedManifestNames.clear()
    for (const containerId of createdContainers.splice(0)) {
      await pool.query('delete from plane_containers where container_id=$1', [containerId])
    }
  })

  afterAll(async () => {
    await pool.end()
  })

  it('requires the dedicated runner token and stays closed while the feature flag is off', async () => {
    const auditBefore = Number(
      (await pool.query('select coalesce(max(id),0) as id from plane_audit_events')).rows[0].id
    )
    for (const token of ['', 'wrong-token', ADMIN_TOKEN, GIT_RUNNER_TOKEN]) {
      const res = await app.request('/api/internal/image-builds/jobs/claim', {
        method: 'POST',
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ runnerId: 'runner-one' }),
      })
      expect(res.status).toBe(401)
      expect((await res.json()).error.code).toBe('OF_BUILD_RUNNER_UNAUTHORIZED')
    }

    const authFailures = await pool.query(
      `select actor_kind, action, outcome from plane_audit_events
        where id>$1 and actor_kind='system' and actor_id='image-build-runner' and action='auth.failed'`,
      [auditBefore]
    )
    expect(authFailures.rows.length).toBeGreaterThanOrEqual(4)

    // Use the provider-less app for the positive authentication check too:
    // other plane suites may leave unrelated queued builds in this shared
    // database, so this test must not depend on the global queue being empty.
    const valid = await claim(noProviderApp)
    expect(valid.status).toBe(200)
    expect(valid.body.data.job).toBeNull()
    const disabled = await claim(disabledApp)
    expect(disabled.status).toBe(409)
    expect(disabled.body.error.code).toBe('OF_IMAGE_BUILDS_DISABLED')
    const disabledComplete = await runnerCall(
      'POST',
      '/api/internal/image-builds/jobs/bld_000000000000000000000000/complete',
      {
        runnerId: 'runner-one',
        attempt: 1,
        digest: IMAGE_DIGEST,
        imageRef: `${REGISTRY}/${team}/disabled:build-bld_000000000000000000000000`,
      },
      disabledApp
    )
    expect(disabledComplete.status).toBe(404)
    expect(disabledComplete.body.error.code).toBe('OF_BUILD_NOT_FOUND')

    // Existing digest image deployments do not depend on the build flag.
    const imageOnly = await createContainer(`image-only-${suffix}`.slice(0, 63), disabledApp)
    expect(imageOnly.deployment.status).toBe('ACTIVE')

    expect(() => makeApp(true, { buildRunnerToken: ADMIN_TOKEN })).toThrow(
      'PLANE_BUILD_RUNNER_TOKEN must be distinct from PLANE_ADMIN_TOKEN'
    )
    expect(() => makeApp(true, { buildRunnerToken: GIT_RUNNER_TOKEN })).toThrow(
      'PLANE_BUILD_RUNNER_TOKEN must be distinct from PLANE_GIT_RUNNER_TOKEN'
    )
  })

  it('fails closed with no claim when no push credential provider is configured', async () => {
    const fixture = await uploadAndEnqueue('no-provider')
    const res = await claim(noProviderApp)
    expect(res.status).toBe(200)
    expect(res.body.data.job).toBeNull()
    const stored = await pool.query(
      'select status, attempt_count, runner_id, lease_expires_at from plane_image_builds where build_id=$1',
      [fixture.build.buildId]
    )
    expect(stored.rows[0]).toMatchObject({
      status: 'QUEUED',
      attempt_count: 0,
      runner_id: null,
      lease_expires_at: null,
    })
  })

  it('allows an already claimed build to finish while the feature flag is off', async () => {
    const fixture = await uploadAndEnqueue('disabled-finish')
    const claimed = await claim()
    const job = claimed.body.data.job
    expect(job.buildId).toBe(fixture.build.buildId)
    for (const state of ['BUILDING', 'PUSHING']) {
      const transition = await runnerCall(
        'POST',
        `/api/internal/image-builds/jobs/${job.buildId}/state`,
        { runnerId: 'runner-one', attempt: job.attempt, state },
        disabledApp
      )
      expect(transition.status).toBe(200)
    }
    const completed = await complete(job, 'disabled-finish', {}, disabledApp)
    expect(completed.status).toBe(200)
    expect(completed.body.data).toMatchObject({
      job: { buildId: job.buildId, status: 'SUCCEEDED' },
      deploymentId: fixture.deployment.deploymentId,
    })
    const activated = await pool.query(
      'select active_deployment_id from plane_containers where container_id=$1',
      [fixture.created.container.containerId]
    )
    expect(activated.rows[0].active_deployment_id).toBe(fixture.deployment.deploymentId)
  })

  it('claims, prepares, builds, pushes, streams verified context, redacts logs and fails without replacing the active deployment', async () => {
    const fixture = await uploadAndEnqueue('runner-flow')
    const activeBefore = fixture.created.container.activeDeploymentId
    const claimed = await claim()
    expect(claimed.status).toBe(200)
    const job = claimed.body.data.job
    expect(job).toMatchObject({
      buildId: fixture.build.buildId,
      runnerId: 'runner-one',
      status: 'PREPARING',
      deploymentId: fixture.deployment.deploymentId,
      teamId: team,
      projectId: expect.any(String),
      environmentId: expect.any(String),
      cellId: cell,
      containerId: fixture.created.container.containerId,
      containerName: 'runner-flow',
      strategy: 'dockerfile',
      strategyVersion: 'dockerfile-v1',
      context: { sha256: fixture.sha256, bytes: fixture.bytes.byteLength },
      dockerfile: 'docker/Dockerfile.web',
      target: 'production',
      buildArgs: { NODE_ENV: 'production' },
      buildEnvironment: [],
      push: {
        registry: REGISTRY,
        repository: `${team}/runner-flow`,
        tag: `build-${fixture.build.buildId}`,
        username: PUSH_USER,
        password: PUSH_PASSWORD,
      },
      cachePolicy: { mode: 'per-project' },
      protectedOwners: expect.any(Array),
      attempt: 1,
    })
    expect(new Date(job.context.expiresAt).getTime()).toBeGreaterThan(Date.now())
    expect(new Date(job.leaseExpiresAt).getTime()).toBeGreaterThan(Date.now())
    expect(job.limits).toMatchObject({
      cpus: '2',
      memory: '2g',
      pidsLimit: 512,
      diskMb: 10240,
      timeoutMs: 1_200_000,
      outputLimitBytes: 2 * 1024 * 1024,
      maxImageBytes: 5 * 1024 * 1024 * 1024,
    })

    const jobRow = await pool.query('select * from plane_image_builds where build_id=$1', [
      job.buildId,
    ])
    expect(JSON.stringify(jobRow.rows[0])).not.toContain(PUSH_PASSWORD)
    expect(jobRow.rows[0]).not.toHaveProperty('push')
    expect(jobRow.rows[0]).not.toHaveProperty('build_environment')

    for (const state of ['PREPARING', 'BUILDING', 'PUSHING']) {
      const transition = await runnerCall(
        'POST',
        `/api/internal/image-builds/jobs/${job.buildId}/state`,
        {
          runnerId: 'runner-one',
          attempt: job.attempt,
          state,
          metadata: {
            note: state,
            password: PUSH_PASSWORD,
            nested: { token: PUSH_PASSWORD },
            [PUSH_PASSWORD]: 'key-material',
          },
        }
      )
      expect(transition.status).toBe(200)
      expect(transition.body.data.job.status).toBe(state)
    }
    const heartbeat = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${job.buildId}/heartbeat`,
      { runnerId: 'runner-one', attempt: job.attempt }
    )
    expect(heartbeat.status).toBe(200)
    expect(heartbeat.body.data.job).toMatchObject({
      status: 'PUSHING',
      attempt: job.attempt,
      cancelRequested: false,
      supersedeRequested: false,
    })

    const context = await app.request(`/api/internal/image-builds/jobs/${job.buildId}/context`, {
      headers: attemptHeaders(job),
    })
    expect(context.status).toBe(200)
    expect(context.headers.get('content-type')).toBe('application/gzip')
    expect(context.headers.get('x-openflare-context-sha256')).toBe(fixture.sha256)
    expect(Buffer.from(await context.arrayBuffer())).toEqual(fixture.bytes)

    const logged = await runnerCall(
      'PUT',
      `/api/internal/image-builds/jobs/${job.buildId}/logs/push`,
      {
        runnerId: 'runner-one',
        attempt: job.attempt,
        stdout: `push failed for ${PUSH_PASSWORD}`,
        stderr: 'registry denied the push',
        truncated: false,
      }
    )
    expect(logged.status).toBe(200)

    const failed = await runnerCall('POST', `/api/internal/image-builds/jobs/${job.buildId}/fail`, {
      runnerId: 'runner-one',
      attempt: job.attempt,
      errorCode: 'REGISTRY_PUSH_FAILED',
      errorMessage: `registry rejected ${PUSH_PASSWORD}`,
    })
    expect(failed.status).toBe(200)
    expect(failed.body.data.job.status).toBe('FAILED')
    const terminalAudit = await pool.query(
      `select actor_kind, action, resource_id, outcome, details from plane_audit_events
        where actor_kind='system' and actor_id='image-build-runner' and action='container.build.fail'
        order by id desc limit 1`
    )
    expect(terminalAudit.rows[0]).toMatchObject({
      actor_kind: 'system',
      action: 'container.build.fail',
      resource_id: job.buildId,
      outcome: 'success',
    })
    expect(JSON.stringify(terminalAudit.rows[0].details)).not.toContain(PUSH_PASSWORD)

    // The runner-reported failure emitted build metrics into the cell bucket;
    // REGISTRY_PUSH_FAILED is not an allowlisted code, so it folds to `other`.
    const buildMetricSum = (metric: string, match: Record<string, string>): number =>
      testMetricsStore()
        .query('cell', {
          metric,
          match,
          from: Date.now() - 5 * 60_000,
          to: Date.now() + 60_000,
          step: 60_000,
          agg: 'sum',
        })
        .flatMap((s) => s.points)
        .reduce((total, p) => total + (p.v ?? 0), 0)
    expect(
      buildMetricSum('image_build_terminal_total', {
        cell,
        strategy: 'dockerfile',
        state: 'FAILED',
      })
    ).toBeGreaterThanOrEqual(1)
    expect(
      buildMetricSum('image_build_failures_total', {
        cell,
        strategy: 'dockerfile',
        state: 'FAILED',
        error_code: 'other',
      })
    ).toBeGreaterThanOrEqual(1)
    expect(
      buildMetricSum('image_build_duration_seconds_count', {
        cell,
        strategy: 'dockerfile',
        state: 'FAILED',
      })
    ).toBeGreaterThanOrEqual(1)

    const rows = await pool.query(
      `select b.status as build_status, b.error_code as build_error, b.error_message as build_message,
              d.status as deployment_status, d.error_code as deployment_error,
              c.active_deployment_id, c.status as container_status,
              l.stdout, l.stderr
         from plane_image_builds b
         join plane_container_deployments d on d.build_id=b.build_id
         join plane_containers c on c.container_id=b.container_id
         left join plane_build_stage_logs l
           on l.build_id=b.build_id and l.attempt=$2 and l.stage='push'
        where b.build_id=$1`,
      [job.buildId, job.attempt]
    )
    expect(rows.rows[0]).toMatchObject({
      build_status: 'FAILED',
      build_error: 'REGISTRY_PUSH_FAILED',
      deployment_status: 'FAILED',
      deployment_error: 'REGISTRY_PUSH_FAILED',
      active_deployment_id: activeBefore,
      container_status: 'ACTIVE',
    })
    expect(rows.rows[0].build_message).not.toContain(PUSH_PASSWORD)
    const events = await pool.query(
      'select metadata, message from plane_image_build_events where build_id=$1',
      [job.buildId]
    )
    expect(JSON.stringify(events.rows)).not.toContain(PUSH_PASSWORD)
    expect(rows.rows[0].stdout).not.toContain(PUSH_PASSWORD)
    expect(rows.rows[0].stdout).toContain('[redacted]')
    expect(JSON.stringify(rows.rows[0])).not.toContain(PUSH_PASSWORD)

    const duplicateFailure = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${job.buildId}/fail`,
      {
        runnerId: 'runner-one',
        attempt: job.attempt,
        errorCode: 'REGISTRY_PUSH_FAILED',
        errorMessage: 'duplicate terminal report',
      }
    )
    expect(duplicateFailure.status).toBe(409)
    const notified = await buildFailureNotifications(job.buildId)
    expectBuildFailureFanout(notified)
    expect(notified[0].payload.data).toMatchObject({
      app: { id: fixture.created.container.containerId, name: 'runner-flow' },
      deploymentId: fixture.deployment.deploymentId,
      buildId: job.buildId,
      cellId: cell,
      attempt: job.attempt,
      errorCode: 'REGISTRY_PUSH_FAILED',
    })
    expect(notified[0].payload.data.errorMessage).toContain('[redacted]')
    expect(notified[0].payload.data).not.toHaveProperty('stdout')
    expect(notified[0].payload.data).not.toHaveProperty('stderr')
    expect(notified[0].payload.data).not.toHaveProperty('stageLog')
    expect(JSON.stringify(notified)).not.toContain(PUSH_PASSWORD)

    const stale = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${job.buildId}/heartbeat`,
      { runnerId: 'runner-one', attempt: job.attempt }
    )
    expect(stale.status).toBe(409)
    expect(stale.body.error.code).toBe('OF_BUILD_ATTEMPT_FENCED')
  })

  it('completes into a frozen active digest deployment, publishes it, audits atomically and replays without republishing', async () => {
    const name = 'complete-flow'
    const fixture = await uploadAndEnqueue(name)
    const before = await publicationStats()
    const claimed = await claim()
    expect(claimed.status).toBe(200)
    const job = claimed.body.data.job
    expect(job.buildId).toBe(fixture.build.buildId)
    for (const state of ['BUILDING', 'PUSHING']) {
      const transition = await runnerCall(
        'POST',
        `/api/internal/image-builds/jobs/${job.buildId}/state`,
        { runnerId: 'runner-one', attempt: job.attempt, state }
      )
      expect(transition.status).toBe(200)
    }

    const completed = await complete(job, name)
    expect(completed.status).toBe(200)
    const tagRef = `${REGISTRY}/${team}/${name}:build-${job.buildId}`
    const digestRef = `${REGISTRY}/${team}/${name}@${IMAGE_DIGEST}`
    expect(completed.body.data).toMatchObject({
      deploymentId: fixture.deployment.deploymentId,
      digest: IMAGE_DIGEST,
      imageRef: tagRef,
      replayed: false,
    })
    expect(completed.body.data.job.status).toBe('SUCCEEDED')
    // The committed activation counts as one SUCCEEDED terminal build.
    const succeededTotal = testMetricsStore()
      .query('cell', {
        metric: 'image_build_terminal_total',
        match: { cell, state: 'SUCCEEDED' },
        from: Date.now() - 5 * 60_000,
        to: Date.now() + 60_000,
        step: 60_000,
        agg: 'sum',
      })
      .flatMap((s) => s.points)
      .reduce((total, p) => total + (p.v ?? 0), 0)
    expect(succeededTotal).toBeGreaterThanOrEqual(1)
    const revision = completed.body.data.revision
    expect(typeof revision).toBe('number')
    expect(revision).toBeGreaterThan(before.max_revision)

    const stored = await pool.query(
      `select b.status as build_status, b.digest, b.image_ref, b.lease_expires_at,
              d.status as deployment_status, d.image_digest, d.freeze_state,
              d.env_snapshot_id, d.env_keys, d.spec, d.activated_at,
              c.active_deployment_id, c.status as container_status
         from plane_image_builds b
         join plane_container_deployments d on d.build_id=b.build_id
         join plane_containers c on c.container_id=b.container_id
        where b.build_id=$1`,
      [job.buildId]
    )
    expect(stored.rows[0]).toMatchObject({
      build_status: 'SUCCEEDED',
      digest: IMAGE_DIGEST,
      image_ref: tagRef,
      lease_expires_at: null,
      deployment_status: 'ACTIVE',
      image_digest: IMAGE_DIGEST,
      freeze_state: 'frozen',
      active_deployment_id: fixture.deployment.deploymentId,
      container_status: 'ACTIVE',
    })
    expect(stored.rows[0].env_snapshot_id).toMatch(/^env_/)
    expect(stored.rows[0].activated_at).not.toBeNull()
    expect(stored.rows[0].spec).toMatchObject({
      image: digestRef,
      imageRef: tagRef,
      ports: [{ name: 'http', containerPort: 8080, protocol: 'http' }],
    })

    const audit = await pool.query(
      `select actor_kind, actor_id, action, resource_kind, resource_id, outcome, details
         from plane_audit_events
        where action='container.build.complete' and resource_id=$1 and outcome='success'`,
      [job.buildId]
    )
    expect(audit.rowCount).toBe(1)
    expect(audit.rows[0]).toMatchObject({
      actor_kind: 'system',
      actor_id: 'image-build-runner',
      resource_kind: 'container.build',
      outcome: 'success',
    })
    expect(audit.rows[0].details).toMatchObject({
      deploymentId: fixture.deployment.deploymentId,
      buildId: job.buildId,
      digest: IMAGE_DIGEST,
      imageRef: tagRef,
      publicationRevision: revision,
    })
    expect(JSON.stringify(audit.rows[0].details)).not.toContain(PUSH_PASSWORD)
    expect(JSON.stringify(audit.rows[0].details)).not.toContain(READ_PASSWORD)

    const published = await latestStandaloneContainer(name)
    expect(published.revision).toBe(revision)
    expect(published.container).toMatchObject({
      name,
      deploymentId: fixture.deployment.deploymentId,
      image: digestRef,
    })

    // Even when the mutable tag disappears after activation, an exact retry
    // is served from the immutable success row and does not verify or publish again.
    movedManifestNames.add(name)
    const retry = await complete(job, name)
    expect(retry.status).toBe(200)
    expect(retry.body.data).toMatchObject({
      deploymentId: fixture.deployment.deploymentId,
      digest: IMAGE_DIGEST,
      imageRef: tagRef,
      revision,
      replayed: true,
    })
    expect(retry.body.data.job.status).toBe('SUCCEEDED')
    const afterRetry = await publicationStats()
    expect(afterRetry).toEqual({ count: before.count + 1, max_revision: revision })
    const auditAfterRetry = await pool.query(
      `select count(*)::int as count
         from plane_audit_events
        where action='container.build.complete' and resource_id=$1 and outcome='success'`,
      [job.buildId]
    )
    expect(auditAfterRetry.rows[0].count).toBe(1)

    const conflicting = await complete(job, name, { digest: 'sha256:' + 'e'.repeat(64) })
    expect(conflicting.status).toBe(409)
    expect(conflicting.body.error.code).toBe('OF_BUILD_COMPLETION_CONFLICT')
    expect(await publicationStats()).toEqual({ count: before.count + 1, max_revision: revision })
  })

  it('mints hidden team pull credentials, derives claim push credentials and rotates by revision', async () => {
    const name = 'registry-credentials-flow'
    const credentialSecret = 'build-registry-secret-0123456789abcdef-0001'
    const secrets = createSecretsCipher('image-build-secrets-key-000000000000001')
    const registryApp = makeApp(true, {
      pushProvider: false,
      buildRegistry: { registry: REGISTRY, credentialSecret },
    })
    const fixture = await uploadAndEnqueue(name)

    const token = await call(registryApp, 'GET', `/api/v1/teams/${team}/registry-credentials`)
    expect(token.status).toBe(200)
    expect(token.body.data.credentials).toEqual([])

    const claimed = await claim(registryApp)
    expect(claimed.status).toBe(200)
    const job = claimed.body.data.job
    expect(job.buildId).toBe(fixture.build.buildId)
    const expectedPush = buildRegistryCredential(credentialSecret, {
      purpose: 'push',
      teamId: team,
      revision: 1,
    })
    expect(job.push).toEqual({
      registry: REGISTRY,
      username: expectedPush.username,
      password: expectedPush.password,
      repository: `${team}/${name}`,
      tag: `build-${job.buildId}`,
    })
    expect(
      verifyBuildRegistryPassword(credentialSecret, job.push.username, job.push.password)?.purpose
    ).toBe('push')
    // The claim reads or derives revision 1 but leaves persistence to the
    // completion that also activates and publishes the deployment.
    expect(
      (
        await pool.query(
          `select count(*)::int as count from plane_registry_credentials
            where team_id=$1 and kind=$2`,
          [team, BUILD_REGISTRY_PULL_CREDENTIAL_KIND]
        )
      ).rows[0].count
    ).toBe(0)

    for (const state of ['BUILDING', 'PUSHING']) {
      const transition = await runnerCall(
        'POST',
        `/api/internal/image-builds/jobs/${job.buildId}/state`,
        { runnerId: 'runner-one', attempt: job.attempt, state },
        registryApp
      )
      expect(transition.status).toBe(200)
    }
    const completed = await complete(job, name, {}, registryApp)
    expect(completed.status).toBe(200)

    const systemRows = await pool.query(
      `select credential_ref, name, registry, username, password, repository_prefix, revision, kind
         from plane_registry_credentials
        where team_id=$1 and kind=$2`,
      [team, BUILD_REGISTRY_PULL_CREDENTIAL_KIND]
    )
    expect(systemRows.rowCount).toBe(1)
    const row = systemRows.rows[0]
    const expectedPull = buildRegistryCredential(credentialSecret, {
      purpose: 'pull',
      teamId: team,
      revision: 1,
    })
    expect(row).toMatchObject({
      registry: REGISTRY,
      username: expectedPull.username,
      repository_prefix: `${team}/`,
      revision: '1',
      kind: BUILD_REGISTRY_PULL_CREDENTIAL_KIND,
    })
    expect(String(row.password)).not.toContain(expectedPull.password)
    expect(
      secrets.decrypt(
        String(row.password),
        secretContexts.registryCredentialPassword(String(row.credential_ref))
      )
    ).toBe(expectedPull.password)
    expect(
      verifyBuildRegistryPassword(credentialSecret, String(row.username), expectedPull.password)
        ?.purpose
    ).toBe('pull')
    // The hidden credential is scoped to this team: the same revision cannot
    // pull another team's repository.
    expect(() =>
      assertCredentialScope(`${REGISTRY}/${otherTeam}/${name}@${IMAGE_DIGEST}`, {
        registry: REGISTRY,
        username: String(row.username),
        password: expectedPull.password,
        repositoryPrefix: String(row.repository_prefix),
      })
    ).toThrow(/scope/)

    const deployment = await pool.query(
      'select spec from plane_container_deployments where deployment_id=$1',
      [fixture.deployment.deploymentId]
    )
    expect(deployment.rows[0].spec).toMatchObject({
      image: `${REGISTRY}/${team}/${name}@${IMAGE_DIGEST}`,
      imageCredentialRef: row.credential_ref,
    })
    const published = await latestStandaloneContainer(name)
    expect(published.container).toMatchObject({
      image: `${REGISTRY}/${team}/${name}@${IMAGE_DIGEST}`,
      imageCredentialRef: row.credential_ref,
    })
    const render = await collectRenderInputs(pool, cell, secrets)
    expect(render.containerRegistry?.[row.credential_ref]).toEqual({
      schema: 'of-container-registry-credential/v1',
      tenantId: team,
      registry: REGISTRY,
      username: expectedPull.username,
      password: expectedPull.password,
      repositoryPrefix: `${team}/`,
      credentialRevision: 1,
    })

    // The hidden row is not listable or mutable through the member-facing
    // credential routes.
    const listed = await call(registryApp, 'GET', `/api/v1/teams/${team}/registry-credentials`)
    expect(listed.body.data.credentials).toEqual([])
    const path = `/api/v1/teams/${team}/registry-credentials/${row.credential_ref}`
    expect((await call(registryApp, 'GET', path)).status).toBe(404)
    expect((await call(registryApp, 'PATCH', path, { password: 'nope' })).status).toBe(404)
    expect((await call(registryApp, 'DELETE', path)).status).toBe(404)

    // A second cell already renders a deployment that names the same hidden
    // credential. A rotation must reach this cell even though the build
    // completes on the first one.
    const secondCell = `bld-second-${suffix}`
    expect((await call(app, 'POST', '/api/v1/cells', { cellId: secondCell })).status).toBe(201)
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true}'::jsonb where cell_id=$1`,
      [secondCell]
    )
    const secondCellContainerId = `ctr_${randomBytes(10).toString('hex')}`
    const secondCellDeploymentId = `dep_${randomBytes(10).toString('hex')}`
    const activeSpec = await pool.query(
      `select d.spec
         from plane_containers c
         join plane_container_deployments d on d.deployment_id=c.active_deployment_id
        where c.container_id=$1`,
      [fixture.created.container.containerId]
    )
    await pool.query(
      `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name, status)
       select $1,$2,$3,environment_id,$4,'ACTIVE'
         from plane_containers where container_id=$5`,
      [
        secondCellContainerId,
        team,
        secondCell,
        `${name}-second-cell`,
        fixture.created.container.containerId,
      ]
    )
    await pool.query(
      `insert into plane_container_deployments
         (deployment_id, container_id, spec, cause, freeze_state, status)
       values ($1,$2,$3::jsonb,'build','frozen','ACTIVE')`,
      [
        secondCellDeploymentId,
        secondCellContainerId,
        JSON.stringify({ ...activeSpec.rows[0].spec, imageCredentialRef: row.credential_ref }),
      ]
    )
    await pool.query('update plane_containers set active_deployment_id=$2 where container_id=$1', [
      secondCellContainerId,
      secondCellDeploymentId,
    ])
    createdContainers.push(secondCellContainerId)
    expect(
      (await call(app, 'POST', `/api/v1/cells/${secondCell}/publish`, { cause: 'TEST_SETUP' }))
        .status
    ).toBe(201)
    const secondCellBefore = (
      await pool.query(
        `select count(*)::int as count, coalesce(max(revision),0)::int as max_revision
           from plane_publications where cell_id=$1`,
        [secondCell]
      )
    ).rows[0] as { count: number; max_revision: number }

    // The operator changes the shared secret between the two builds. Claims
    // and log redaction must not rotate: neither path publishes, so a rotation
    // there would leave every existing deployment with a password the shim no
    // longer accepts.
    const rotatedCredentialSecret = `${credentialSecret}-rotated`
    const rotationApp = makeApp(true, {
      pushProvider: false,
      buildRegistry: { registry: REGISTRY, credentialSecret: rotatedCredentialSecret },
    })
    const second = await enqueueBuildForContainer(name)
    const secondClaim = await claim(rotationApp)
    expect(secondClaim.status).toBe(200)
    const secondJob = secondClaim.body.data.job
    expect(secondJob.buildId).toBe(second.build.buildId)
    // The claim derives from the stored revision (1), not a rotated one.
    const expectedPush2 = buildRegistryCredential(rotatedCredentialSecret, {
      purpose: 'push',
      teamId: team,
      revision: 1,
    })
    expect(secondJob.push).toMatchObject({
      username: expectedPush2.username,
      password: expectedPush2.password,
    })
    const afterClaim = await pool.query(
      'select revision, password from plane_registry_credentials where credential_ref=$1',
      [row.credential_ref]
    )
    expect(afterClaim.rows[0].revision).toBe('1')
    expect(String(afterClaim.rows[0].password)).toBe(String(row.password))

    // The redaction path re-derives the same revision and still masks the
    // credential the claim handed out.
    const redactionLog = await runnerCall(
      'PUT',
      `/api/internal/image-builds/jobs/${secondJob.buildId}/logs/prepare`,
      {
        runnerId: 'runner-one',
        attempt: secondJob.attempt,
        stdout: `registry login ${secondJob.push.username} ${secondJob.push.password}`,
        stderr: '',
        truncated: false,
      },
      rotationApp
    )
    expect(redactionLog.status).toBe(200)
    const storedLog = await pool.query(
      'select stdout from plane_build_stage_logs where build_id=$1 and attempt=$2 and stage=$3',
      [secondJob.buildId, secondJob.attempt, 'prepare']
    )
    expect(storedLog.rows[0].stdout).not.toContain(secondJob.push.password)
    expect(storedLog.rows[0].stdout).toContain('[redacted]')
    const afterRedaction = await pool.query(
      'select revision from plane_registry_credentials where credential_ref=$1',
      [row.credential_ref]
    )
    expect(afterRedaction.rows[0].revision).toBe('1')
    for (const state of ['BUILDING', 'PUSHING']) {
      const transition = await runnerCall(
        'POST',
        `/api/internal/image-builds/jobs/${secondJob.buildId}/state`,
        { runnerId: 'runner-one', attempt: secondJob.attempt, state },
        rotationApp
      )
      expect(transition.status).toBe(200)
    }
    const beforeRotation = await publicationStats()
    const secondCompleted = await complete(secondJob, name, {}, rotationApp)
    expect(secondCompleted.status).toBe(200)
    const afterRotation = await publicationStats()
    expect(afterRotation.max_revision).toBeGreaterThan(beforeRotation.max_revision)
    const rotatedRow = await pool.query(
      'select revision, password from plane_registry_credentials where credential_ref=$1',
      [row.credential_ref]
    )
    expect(rotatedRow.rows[0].revision).toBe('2')
    // The plane-published current revision is the rotated row for this team only.
    await expect(readBuildRegistryCurrentRevision(pool, team)).resolves.toBe(2)
    await expect(readBuildRegistryCurrentRevision(pool, otherTeam)).resolves.toBe(1)
    const revisionUrl = (teamId: string) =>
      `/api/internal/build-registry/credential-revisions/${teamId}`
    // A token derived from the pre-rotation secret no longer authenticates.
    const staleSecretToken = await rotationApp.request(revisionUrl(team), {
      headers: { authorization: `Bearer ${buildRegistryRevisionAccessToken(credentialSecret)}` },
    })
    expect(staleSecretToken.status).toBe(401)
    for (const [teamId, revision] of [
      [team, 2],
      [otherTeam, 1],
    ] as const) {
      const published = await rotationApp.request(revisionUrl(teamId), {
        headers: {
          authorization: `Bearer ${buildRegistryRevisionAccessToken(rotatedCredentialSecret)}`,
        },
      })
      expect(published.status).toBe(200)
      await expect(published.json()).resolves.toEqual({ data: { teamId, revision } })
    }
    expect(
      secrets.decrypt(
        String(rotatedRow.rows[0].password),
        secretContexts.registryCredentialPassword(String(row.credential_ref))
      )
    ).toBe(
      buildRegistryCredential(rotatedCredentialSecret, {
        purpose: 'pull',
        teamId: team,
        revision: 2,
      }).password
    )
    const rotatedDeployment = await pool.query(
      'select spec from plane_container_deployments where deployment_id=$1',
      [second.deployment.deploymentId]
    )
    expect(rotatedDeployment.rows[0].spec.imageCredentialRef).toBe(row.credential_ref)
    const rotated = await latestStandaloneContainer(name)
    expect(rotated.container).toMatchObject({
      deploymentId: second.deployment.deploymentId,
      imageCredentialRef: row.credential_ref,
    })
    expect(rotated.revision).toBe(afterRotation.max_revision)
    const rotatedRender = await collectRenderInputs(pool, cell, secrets)
    expect(rotatedRender.containerRegistry?.[row.credential_ref]).toMatchObject({
      tenantId: team,
      credentialRevision: 2,
      username: buildRegistryCredential(rotatedCredentialSecret, {
        purpose: 'pull',
        teamId: team,
        revision: 2,
      }).username,
    })

    // The other cell that renders the credential received its own new
    // publication, carrying the new revision in its render inputs.
    const secondCellAfter = (
      await pool.query(
        `select count(*)::int as count, coalesce(max(revision),0)::int as max_revision
           from plane_publications where cell_id=$1`,
        [secondCell]
      )
    ).rows[0] as { count: number; max_revision: number }
    expect(secondCellAfter.count).toBe(secondCellBefore.count + 1)
    expect(secondCellAfter.max_revision).toBeGreaterThan(secondCellBefore.max_revision)
    const secondCellCause = await pool.query(
      'select cause from plane_publications where cell_id=$1 order by revision desc limit 1',
      [secondCell]
    )
    expect(secondCellCause.rows[0].cause).toBe('CONTAINER_BUILD_REGISTRY_CREDENTIAL_ROTATED')
    const secondCellRender = await collectRenderInputs(pool, secondCell, secrets)
    expect(secondCellRender.containerRegistry?.[row.credential_ref]).toMatchObject({
      tenantId: team,
      credentialRevision: 2,
      password: buildRegistryCredential(rotatedCredentialSecret, {
        purpose: 'pull',
        teamId: team,
        revision: 2,
      }).password,
    })

    // The revision is bound to the shared secret: the same old username/password
    // pair stops verifying as soon as the shim's secret changes.
    expect(
      verifyBuildRegistryPassword(
        rotatedCredentialSecret,
        String(row.username),
        expectedPull.password
      )
    ).toBeNull()
  })

  it('creates a container from an upload and activates it after the first fake-runner completion', async () => {
    const name = 'create-from-upload'
    const before = await publicationStats()
    const { sha256, created } = await createFromUpload(
      name,
      {},
      {
        env: [{ name: 'MODE', value: 'production' }],
        domains: [{ hostname: `${name}.example.test`, portName: 'http' }],
      }
    )

    const container = created.body.data.container
    expect(container).toMatchObject({
      name,
      status: 'BUILDING',
      activeDeploymentId: null,
      spec: null,
    })
    expect(container.hostnames.map((host: any) => host.hostname)).toEqual([`${name}.example.test`])
    expect(created.body.data.warnings).toEqual([])
    expect(created.body.data.deployment).toMatchObject({
      active: false,
      status: 'BUILDING',
      source: 'upload',
      sourceRef: sha256,
      buildId: created.body.data.build.buildId,
      spec: null,
    })
    expect(created.body.data.build).toMatchObject({
      status: 'QUEUED',
      strategy: 'dockerfile',
      sourceKind: 'upload',
      sourceRef: sha256,
      dockerfilePath: 'Dockerfile',
    })
    expect(created.body.data.revision).toBeNull()
    // The cell never receives a container before its first build succeeds.
    expect(await publicationStats()).toEqual(before)

    const storedBefore = await pool.query(
      `select c.status as container_status, c.active_deployment_id,
              d.status as deployment_status, d.spec, b.status as build_status
         from plane_containers c
         join plane_container_deployments d on d.container_id=c.container_id
         join plane_image_builds b on b.deployment_id=d.deployment_id
        where c.container_id=$1`,
      [container.containerId]
    )
    expect(storedBefore.rows[0]).toMatchObject({
      container_status: 'BUILDING',
      active_deployment_id: null,
      deployment_status: 'BUILDING',
      build_status: 'QUEUED',
    })
    expect(storedBefore.rows[0].spec).toMatchObject({
      env: [{ name: 'MODE', value: 'production' }],
      ports: [{ name: 'http', containerPort: 8080, protocol: 'http' }],
    })

    const createAudit = await pool.query(
      `select details from plane_audit_events
        where action='container.create' and resource_id=$1`,
      [container.containerId]
    )
    expect(createAudit.rowCount).toBe(1)
    expect(createAudit.rows[0].details).toMatchObject({
      name,
      source: 'upload',
      sourceRef: sha256,
      deploymentId: created.body.data.deployment.deploymentId,
      buildId: created.body.data.build.buildId,
    })

    const claimed = await claim()
    expect(claimed.status).toBe(200)
    const job = claimed.body.data.job
    expect(job.buildId).toBe(created.body.data.build.buildId)
    expect(job.containerName).toBe(name)

    const completed = await complete(job, name)
    expect(completed.status).toBe(200)
    const digestRef = `${REGISTRY}/${team}/${name}@${IMAGE_DIGEST}`
    expect(completed.body.data).toMatchObject({
      deploymentId: created.body.data.deployment.deploymentId,
      digest: IMAGE_DIGEST,
      replayed: false,
    })

    const view = await call(app, 'GET', `${base}/${name}`)
    expect(view.status).toBe(200)
    expect(view.body.data.container).toMatchObject({
      name,
      status: 'ACTIVE',
      activeDeploymentId: created.body.data.deployment.deploymentId,
      spec: {
        image: `${REGISTRY}/${team}/${name}:build-${job.buildId}`,
        imageDigest: `${REGISTRY}/${team}/${name}@${IMAGE_DIGEST}`,
        env: [{ name: 'MODE', value: 'production' }],
      },
    })
    const published = await latestStandaloneContainer(name)
    expect(published.container).toMatchObject({ name, image: digestRef })
    expect(published.revision).toBeGreaterThan(before.max_revision)
  })

  it('leaves a failed first create-from-upload build ERROR, unrendered and retryable', async () => {
    const name = 'create-from-upload-retry'
    const before = await publicationStats()
    const { created } = await createFromUpload(name)
    // No hostname was claimed: the create says so even while the build is queued.
    expect(created.body.data.warnings).toEqual([
      { code: 'container_no_hostname', message: expect.stringContaining('no hostname') },
    ])
    const firstDeploymentId = created.body.data.deployment.deploymentId

    const claimed = await claim()
    const job = claimed.body.data.job
    const building = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${job.buildId}/state`,
      { runnerId: 'runner-one', attempt: job.attempt, state: 'BUILDING' }
    )
    expect(building.status).toBe(200)
    const logged = await runnerCall(
      'PUT',
      `/api/internal/image-builds/jobs/${job.buildId}/logs/build`,
      {
        runnerId: 'runner-one',
        attempt: job.attempt,
        stdout: 'first build output',
        stderr: '',
        truncated: false,
      }
    )
    expect(logged.status).toBe(200)
    const failed = await runnerCall('POST', `/api/internal/image-builds/jobs/${job.buildId}/fail`, {
      runnerId: 'runner-one',
      attempt: job.attempt,
      errorCode: 'BUILD_FAILED',
      errorMessage: 'first build failed',
    })
    expect(failed.status).toBe(200)

    const failedView = await call(app, 'GET', `${base}/${name}`)
    expect(failedView.body.data.container).toMatchObject({
      status: 'ERROR',
      activeDeploymentId: null,
      spec: null,
    })
    const deployments = await call(app, 'GET', `${base}/${name}/deployments`)
    expect(deployments.body.data.deployments[0]).toMatchObject({
      deploymentId: firstDeploymentId,
      status: 'FAILED',
      source: 'upload',
      spec: null,
      error: { code: 'BUILD_FAILED', message: 'first build failed' },
    })
    const logs = await call(app, 'GET', `${base}/${name}/deployments/${firstDeploymentId}/logs`)
    expect(logs.status).toBe(200)
    expect(logs.body.data.logs).toMatchObject([{ stage: 'build', attempt: job.attempt }])
    // Failed first builds are not published, so the cell has no container.
    expect(await publicationStats()).toEqual(before)
    expect((await latestStandaloneContainer(name)).container).toBeUndefined()

    // A later deployment retries the build with the reserved create spec.
    const retryContext = await uploadContext(name, `${name}-retry`)
    const retried = await call(app, 'POST', `${base}/${name}/deployments`, {
      source: { upload: retryContext.upload.uploadId, strategy: 'dockerfile' },
    })
    expect(retried.status).toBe(202)
    expect(retried.body.data.container.activeDeploymentId).toBeNull()
    const retryClaim = await claim()
    const retryJob = retryClaim.body.data.job
    expect(retryJob.buildId).toBe(retried.body.data.build.buildId)
    const retryCompleted = await complete(retryJob, name)
    expect(retryCompleted.status).toBe(200)

    const active = await call(app, 'GET', `${base}/${name}`)
    expect(active.body.data.container).toMatchObject({
      status: 'ACTIVE',
      activeDeploymentId: retried.body.data.deployment.deploymentId,
      spec: {
        imageDigest: `${REGISTRY}/${team}/${name}@${IMAGE_DIGEST}`,
        env: [],
      },
    })
    const published = await latestStandaloneContainer(name)
    expect(published.container).toMatchObject({
      name,
      image: `${REGISTRY}/${team}/${name}@${IMAGE_DIGEST}`,
    })
  })

  it('deletes a container whose first create-from-upload build failed', async () => {
    const name = 'create-from-upload-delete'
    const before = await publicationStats()
    const { created } = await createFromUpload(name)
    const claimed = await claim()
    const job = claimed.body.data.job
    const failed = await runnerCall('POST', `/api/internal/image-builds/jobs/${job.buildId}/fail`, {
      runnerId: 'runner-one',
      attempt: job.attempt,
      errorCode: 'BUILD_FAILED',
      errorMessage: 'cannot build',
    })
    expect(failed.status).toBe(200)
    expect(await publicationStats()).toEqual(before)

    const deleted = await call(app, 'DELETE', `${base}/${name}`)
    expect(deleted.status).toBe(200)
    const stored = await pool.query(
      'select status, deleted_at, active_deployment_id from plane_containers where container_id=$1',
      [created.body.data.container.containerId]
    )
    expect(stored.rows[0]).toMatchObject({
      status: 'DELETED',
      active_deployment_id: null,
    })
    expect(stored.rows[0].deleted_at).not.toBeNull()
    const missing = await call(app, 'GET', `${base}/${name}`)
    expect(missing.status).toBe(404)
  })

  it('creates a container from GitHub and activates it after the checkout handoff and fake build', async () => {
    const name = 'create-from-github'
    const before = await publicationStats()
    const created = await createFromGitHub(
      name,
      {},
      {
        env: [{ name: 'MODE', value: 'production' }],
        domains: [{ hostname: `${name}.example.test`, portName: 'http' }],
      }
    )
    expect(created.status).toBe(201)
    const container = created.body.data.container
    expect(container).toMatchObject({
      name,
      status: 'BUILDING',
      activeDeploymentId: null,
      spec: null,
    })
    expect(container.hostnames.map((host: any) => host.hostname)).toEqual([`${name}.example.test`])
    expect(created.body.data.warnings).toEqual([])
    // The first deployment is reserved BUILDING at create time; no image
    // build exists until the checkout hands off.
    expect(created.body.data.deployment).toMatchObject({
      status: 'BUILDING',
      source: 'github',
      sourceRef: null,
      sourceCommit: null,
      buildId: null,
      active: false,
    })
    expect(created.body.data.deployment.deploymentId).toMatch(/^dep_/)
    expect(created.body.data.build).toBeUndefined()
    expect(created.body.data.revision).toBeNull()
    expect(created.body.data.binding).toMatchObject({
      provider: 'github',
      installationId: GITHUB_INSTALLATION_ID,
      targetType: 'app',
      target: { type: 'app', id: container.containerId, name },
      repository: 'acme/app-repo',
      branch: 'main',
      rootDirectory: '.',
      strategy: 'auto',
      dockerfilePath: 'Dockerfile',
      status: 'ACTIVE',
    })
    // The first source job carries the branch head resolved through GitHub.
    expect(created.body.data.job).toMatchObject({
      status: 'QUEUED',
      commitSha: HEAD_SHA,
      branch: 'main',
      ref: 'refs/heads/main',
      repository: 'acme/app-repo',
      targetType: 'app',
      target: { type: 'app', name },
      imageBuildId: null,
      containerDeploymentId: null,
    })
    const jobId = created.body.data.job.deploymentId as string
    expect(jobId).toMatch(/^gd[a-z0-9]+$/)
    expect(await publicationStats()).toEqual(before)

    const storedJob = await pool.query(
      'select status, delivery_id, commit_sha, dockerfile_path from plane_git_deployments where deployment_id=$1',
      [jobId]
    )
    expect(storedJob.rows[0]).toMatchObject({
      status: 'QUEUED',
      delivery_id: `container-create:${container.containerId}`,
      commit_sha: HEAD_SHA,
      dockerfile_path: 'Dockerfile',
    })
    const audits = await pool.query(
      `select action, details from plane_audit_events
        where resource_id=$1 and action in ('container.create','container.git.bind')
        order by id asc`,
      [container.containerId]
    )
    expect(audits.rows.map((row: any) => row.action)).toEqual([
      'container.git.bind',
      'container.create',
    ])
    expect(audits.rows[0].details).toMatchObject({
      repository: 'acme/app-repo',
      branch: 'main',
      initialCommitSha: HEAD_SHA,
      sourceJobId: jobId,
    })
    expect(audits.rows[1].details).toMatchObject({
      name,
      source: 'github',
      deploymentId: created.body.data.deployment.deploymentId,
      repository: 'acme/app-repo',
      branch: 'main',
      commitSha: HEAD_SHA,
      sourceJobId: jobId,
    })

    // Fake git-runner: claim, pack, hand off. The container stays BUILDING
    // with no active deployment until the image build completes.
    const { handed } = await runGitCheckout(name, jobId, HEAD_SHA)
    expect(handed.body.data).toMatchObject({
      status: 'QUEUED',
      sourceKind: 'github',
      sourceCommit: HEAD_SHA,
      dockerfilePath: 'Dockerfile',
      // The handoff reuses the reserved first deployment.
      deploymentId: created.body.data.deployment.deploymentId,
    })
    const stillBuilding = await call(app, 'GET', `${base}/${name}`)
    expect(stillBuilding.body.data.container).toMatchObject({
      status: 'BUILDING',
      activeDeploymentId: null,
    })
    expect(await publicationStats()).toEqual(before)
    const handedOff = await pool.query(
      'select status, image_build_id from plane_git_deployments where deployment_id=$1',
      [jobId]
    )
    expect(handedOff.rows[0]).toMatchObject({ status: 'HANDED_OFF' })
    expect(handedOff.rows[0].image_build_id).toBe(handed.body.data.buildId)

    const claimed = await claim()
    expect(claimed.status).toBe(200)
    const buildJob = claimed.body.data.job
    expect(buildJob.buildId).toBe(handed.body.data.buildId)
    expect(buildJob.containerName).toBe(name)
    const completed = await complete(buildJob, name)
    expect(completed.status).toBe(200)

    const view = await call(app, 'GET', `${base}/${name}`)
    expect(view.body.data.container).toMatchObject({
      name,
      status: 'ACTIVE',
      activeDeploymentId: handed.body.data.deploymentId,
      spec: {
        imageDigest: `${REGISTRY}/${team}/${name}@${IMAGE_DIGEST}`,
        env: [{ name: 'MODE', value: 'production' }],
      },
    })
    const published = await latestStandaloneContainer(name)
    expect(published.container).toMatchObject({
      name,
      image: `${REGISTRY}/${team}/${name}@${IMAGE_DIGEST}`,
    })
    const deployments = await call(app, 'GET', `${base}/${name}/deployments`)
    expect(deployments.body.data.deployments[0]).toMatchObject({
      deploymentId: handed.body.data.deploymentId,
      status: 'ACTIVE',
      source: 'github',
      sourceCommit: HEAD_SHA,
      buildId: handed.body.data.buildId,
    })
  })

  it('enqueues the supplied commitSha instead of the resolved branch head', async () => {
    const json = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
      })
    githubBinding.setHandler((call) => {
      if (call.url.endsWith('/access_tokens')) return json({ token: 'installation-token' })
      if (call.url.includes('/branches/')) return json({ commit: { sha: HEAD_SHA_2 } })
      return json({})
    })
    const created = await createFromGitHub('create-from-github-sha', {
      commitSha: SUPPLIED_SHA,
      rootDirectory: 'apps/web',
    })
    expect(created.status).toBe(201)
    expect(created.body.data.job).toMatchObject({
      commitSha: SUPPLIED_SHA,
      status: 'QUEUED',
    })
    expect(created.body.data.binding).toMatchObject({
      rootDirectory: 'apps/web',
      dockerfilePath: 'apps/web/Dockerfile',
    })
    const storedJob = await pool.query(
      'select commit_sha from plane_git_deployments where deployment_id=$1',
      [created.body.data.job.deploymentId]
    )
    expect(storedJob.rows[0].commit_sha).toBe(SUPPLIED_SHA)
  })

  it('leaves a failed first checkout ERROR with an ACTIVE binding, and a later push retries it', async () => {
    const name = 'create-from-github-retry'
    const before = await publicationStats()
    const created = await createFromGitHub(name)
    expect(created.status).toBe(201)
    // No hostname was claimed: the create says so even while the build is queued.
    expect(created.body.data.warnings).toEqual([
      { code: 'container_no_hostname', message: expect.stringContaining('no hostname') },
    ])
    const firstJobId = created.body.data.job.deploymentId as string

    const claimedJob = await claimGitJob(firstJobId)
    expect(claimedJob.commitSha).toBe(HEAD_SHA)
    const failed = await gitRunnerCall('POST', `/api/internal/git-deploy/jobs/${firstJobId}/fail`, {
      runnerId: GIT_RUNNER_ID,
      errorCode: 'GIT_CLONE_FAILED',
      errorMessage: 'clone failed',
    })
    expect(failed.status).toBe(200)
    expect(failed.body.data.job).toMatchObject({ status: 'FAILED', errorCode: 'GIT_CLONE_FAILED' })

    const failedView = await call(app, 'GET', `${base}/${name}`)
    expect(failedView.body.data.container).toMatchObject({
      status: 'ERROR',
      activeDeploymentId: null,
      spec: null,
    })
    expect(await publicationStats()).toEqual(before)
    expect((await latestStandaloneContainer(name)).container).toBeUndefined()
    // The binding stays ACTIVE, so the next push is the retry path.
    const binding = await call(app, 'GET', `${base}/${name}/git-deploy/binding`)
    expect(binding.status).toBe(200)
    expect(binding.body.data.binding).toMatchObject({ status: 'ACTIVE', branch: 'main' })

    const pushed = await processGitWebhook(pool, {
      provider: 'github',
      deliveryId: `test-push-${name}-${Date.now()}`,
      eventType: 'push',
      installationId: GITHUB_INSTALLATION_ID,
      connectionId: null,
      repositoryOwner: 'acme',
      repositoryName: 'app-repo',
      ref: 'refs/heads/main',
      branch: 'main',
      commitSha: HEAD_SHA_2,
      commitMessage: 'retry commit',
      commitAuthorLogin: 'octocat',
      actorLogin: 'octocat',
    })
    expect(pushed.outcome).toBe('ENQUEUED')
    expect(pushed.deploymentId).not.toBe(firstJobId)
    const retryingView = await call(app, 'GET', `${base}/${name}`)
    expect(retryingView.body.data.container).toMatchObject({
      status: 'BUILDING',
      activeDeploymentId: null,
    })

    const { handed } = await runGitCheckout(name, pushed.deploymentId!, HEAD_SHA_2)
    expect(handed.body.data).toMatchObject({ sourceKind: 'github', sourceCommit: HEAD_SHA_2 })
    const claimed = await claim()
    const buildJob = claimed.body.data.job
    expect(buildJob.buildId).toBe(handed.body.data.buildId)
    const completed = await complete(buildJob, name)
    expect(completed.status).toBe(200)
    const active = await call(app, 'GET', `${base}/${name}`)
    expect(active.body.data.container).toMatchObject({
      status: 'ACTIVE',
      activeDeploymentId: handed.body.data.deploymentId,
    })
    const deployments = await call(app, 'GET', `${base}/${name}/deployments`)
    expect(deployments.body.data.deployments[0]).toMatchObject({
      status: 'ACTIVE',
      source: 'github',
      sourceCommit: HEAD_SHA_2,
    })
  })

  it('refuses create-from-GitHub before writing anything for bad sources', async () => {
    const storedCount = async (name: string) =>
      (
        await pool.query(
          `select count(*)::int as n from plane_containers
            where team_id=$1 and cluster_id=$2 and name=$3`,
          [team, cell, name]
        )
      ).rows[0].n as number
    const bindingCount = async (name: string) =>
      (
        await pool.query(
          'select count(*)::int as n from plane_git_repositories where container_name=$1 and team_id=$2',
          [name, team]
        )
      ).rows[0].n as number

    const unknown = await createFromGitHub('gh-refuse-unknown', {
      installationId: '999999999',
    })
    expect(unknown.status).toBe(404)
    expect(unknown.body.error.code).toBe('OF_GITHUB_INSTALLATION_NOT_FOUND')
    expect(await storedCount('gh-refuse-unknown')).toBe(0)

    const outside = await createFromGitHub('gh-refuse-outside', {
      repository: 'someone-else/app-repo',
    })
    expect(outside.status).toBe(403)
    expect(outside.body.error.code).toBe('OF_GIT_REPOSITORY_NOT_OWNED')
    expect(await storedCount('gh-refuse-outside')).toBe(0)

    // Domain validation runs before GitHub is asked anything.
    const callsBefore = githubBinding.calls.length
    const badDomain = await createFromGitHub(
      'gh-refuse-domain',
      {},
      { domains: [{ hostname: 'gh-refuse-domain.example.test', portName: 'missing' }] }
    )
    expect(badDomain.status).toBe(400)
    expect(githubBinding.calls.length).toBe(callsBefore)
    expect(await storedCount('gh-refuse-domain')).toBe(0)

    // Image and GitHub source are mutually exclusive.
    const both = await call(app, 'POST', base, {
      name: 'gh-refuse-both',
      image: 'ghcr.io/acme/api:1.2.3',
      source: {
        github: {
          installationId: GITHUB_INSTALLATION_ID,
          repository: 'acme/app-repo',
          branch: 'main',
        },
      },
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
    })
    expect(both.status).toBe(400)
    expect(await storedCount('gh-refuse-both')).toBe(0)

    // A missing branch is refused by the GitHub check before any row exists.
    const json = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
      })
    githubBinding.setHandler((call) => {
      if (call.url.endsWith('/access_tokens')) return json({ token: 'installation-token' })
      if (call.url.includes('/branches/')) return json({}, 404)
      return json({})
    })
    const missingBranch = await createFromGitHub('gh-refuse-branch', { branch: 'missing' })
    expect(missingBranch.status).toBe(404)
    expect(missingBranch.body.error.code).toBe('OF_GIT_BRANCH_NOT_FOUND')
    expect(await storedCount('gh-refuse-branch')).toBe(0)
    expect(await bindingCount('gh-refuse-branch')).toBe(0)

    const disabled = await createFromGitHub('gh-refuse-disabled', {}, {}, disabledApp)
    expect(disabled.status).toBe(409)
    expect(disabled.body.error.code).toBe('OF_IMAGE_BUILDS_DISABLED')
    expect(await storedCount('gh-refuse-disabled')).toBe(0)
  })

  it('uses the injected manifest verifier and does not call it for an exact successful retry', async () => {
    const name = 'complete-verifier-injection'
    let calls = 0
    const verifierApp = makeApp(true, {
      manifestVerifier: async (input) => {
        calls += 1
        expect(input).toMatchObject({
          teamId: team,
          containerName: name,
          registry: REGISTRY,
          repository: `${team}/${name}`,
          tag: `build-${input.buildId}`,
          digest: IMAGE_DIGEST,
        })
      },
    })
    const fixture = await uploadAndEnqueue(name)
    const claimed = await claim()
    const job = claimed.body.data.job
    expect(job.buildId).toBe(fixture.build.buildId)

    const completed = await complete(job, name, {}, verifierApp)
    expect(completed.status).toBe(200)
    expect(calls).toBe(1)
    const retried = await complete(job, name, {}, verifierApp)
    expect(retried.status).toBe(200)
    expect(retried.body.data.replayed).toBe(true)
    expect(calls).toBe(1)
  })

  it('refuses an over-quota completion before activation, deletes the pushed manifest and keeps the previous deployment serving', async () => {
    const name = 'complete-storage-quota'
    const deleted: any[] = []
    const quotaApp = makeApp(true, {
      manifestVerifier: async () => ({
        declaredBlobs: [
          { digest: 'sha256:' + 'a'.repeat(64), size: 100 },
          { digest: 'sha256:' + 'b'.repeat(64), size: 50 },
        ],
      }),
      manifestDeleter: async (input) => {
        deleted.push(input)
      },
    })
    await pool.query('delete from plane_team_image_blobs where team_id=$1', [team])
    const fixture = await uploadAndEnqueue(name)
    const activeBefore = fixture.created.container.activeDeploymentId
    try {
      expect(
        (
          await call(quotaApp, 'PATCH', `/api/v1/teams/${team}`, {
            quotas: { imageStorageBytes: 120 },
          })
        ).status
      ).toBe(200)
      const claimed = await claim(quotaApp)
      expect(claimed.status).toBe(200)
      const job = claimed.body.data.job
      expect(job.buildId).toBe(fixture.build.buildId)
      for (const state of ['BUILDING', 'PUSHING']) {
        const transition = await runnerCall(
          'POST',
          `/api/internal/image-builds/jobs/${job.buildId}/state`,
          { runnerId: 'runner-one', attempt: job.attempt, state },
          quotaApp
        )
        expect(transition.status).toBe(200)
      }

      const completed = await complete(job, name, {}, quotaApp)
      expect(completed.status).toBe(429)
      expect(completed.body.error.code).toBe('OF_BUILD_QUOTA_EXCEEDED')
      expect(completed.body.error.message).toContain('imageStorageBytes')
      expect(completed.body.error.message).toContain('150/120')
      expect(deleted).toHaveLength(1)
      expect(deleted[0]).toMatchObject({
        teamId: team,
        repository: `${team}/${name}`,
        tag: `build-${job.buildId}`,
        digest: IMAGE_DIGEST,
      })

      const rows = await pool.query(
        `select b.status as build_status, b.error_code as build_error,
                d.status as deployment_status, c.active_deployment_id
           from plane_image_builds b
           join plane_container_deployments d on d.build_id=b.build_id
           join plane_containers c on c.container_id=b.container_id
          where b.build_id=$1`,
        [job.buildId]
      )
      expect(rows.rows[0]).toMatchObject({
        build_status: 'FAILED',
        build_error: 'BUILD_STORAGE_QUOTA_EXCEEDED',
        deployment_status: 'FAILED',
        active_deployment_id: activeBefore,
      })
      // The refused image recorded no blobs, so the team's usage is unchanged.
      const blobs = await pool.query(
        'select count(*)::int as n from plane_team_image_blobs where team_id=$1',
        [team]
      )
      expect(blobs.rows[0].n).toBe(0)
      expectBuildFailureFanout(await buildFailureNotifications(job.buildId))
    } finally {
      await pool.query('update plane_team_quotas set image_storage_bytes=null where team_id=$1', [
        team,
      ])
      await pool.query('delete from plane_team_image_blobs where team_id=$1', [team])
    }
  })

  it('serializes concurrent over-quota completions for one team across cells', async () => {
    const firstName = 'complete-storage-race-a'
    const secondName = 'complete-storage-race-b'
    const secondCell = `bld2-${suffix}`
    const secondBase = `/api/v1/cells/${secondCell}/teams/${team}/containers`
    const firstDigest = 'sha256:' + '1'.repeat(64)
    const secondDigest = 'sha256:' + '2'.repeat(64)
    const deleted: any[] = []
    let verifying = 0
    let openGate: () => void = () => {}
    const bothVerifying = new Promise<void>((resolve) => {
      openGate = resolve
    })
    const quotaApp = makeApp(true, {
      manifestVerifier: async (input) => {
        verifying += 1
        if (verifying === 2) openGate()
        // Hold both completions until each has verified its manifest so the
        // activation transactions overlap and the team lock has to decide.
        await bothVerifying
        return {
          declaredBlobs: [
            {
              digest: 'sha256:' + (input.containerName === firstName ? 'e' : 'f').repeat(64),
              size: 100,
            },
          ],
        }
      },
      manifestDeleter: async (input) => {
        deleted.push(input)
      },
    })
    expect((await call(quotaApp, 'POST', '/api/v1/cells', { cellId: secondCell })).status).toBe(201)
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true}'::jsonb where cell_id=$1`,
      [secondCell]
    )
    await pool.query('delete from plane_team_image_blobs where team_id=$1', [team])
    try {
      expect(
        (
          await call(quotaApp, 'PATCH', `/api/v1/teams/${team}`, {
            quotas: { imageStorageBytes: 150 },
          })
        ).status
      ).toBe(200)
      const first = await uploadAndEnqueue(firstName)
      const second = await uploadAndEnqueue(secondName, {}, secondBase)
      // Both builds belong to the same team but different cells, so the
      // per-cell transaction locks cannot serialize them by themselves.
      const containerCells = await pool.query(
        'select cluster_id from plane_containers where container_id = any($1::text[])',
        [[first.created.container.containerId, second.created.container.containerId]]
      )
      expect(containerCells.rows.map((row: any) => row.cluster_id).sort()).toEqual(
        [cell, secondCell].sort()
      )
      const jobs = new Map<string, any>()
      for (const fixture of [first, second]) {
        const claimed = await claim(quotaApp)
        expect(claimed.status).toBe(200)
        const job = claimed.body.data.job
        expect(job.buildId).toBe(fixture.build.buildId)
        for (const state of ['BUILDING', 'PUSHING']) {
          const transition = await runnerCall(
            'POST',
            `/api/internal/image-builds/jobs/${job.buildId}/state`,
            { runnerId: 'runner-one', attempt: job.attempt, state },
            quotaApp
          )
          expect(transition.status).toBe(200)
        }
        jobs.set(job.buildId, job)
      }

      // The two builds live in different cells, so only the per-team quota
      // lock can keep them from both spending the last free bytes.
      const [firstResult, secondResult] = await Promise.all([
        complete(jobs.get(first.build.buildId), firstName, { digest: firstDigest }, quotaApp),
        complete(jobs.get(second.build.buildId), secondName, { digest: secondDigest }, quotaApp),
      ])
      expect([firstResult.status, secondResult.status].sort()).toEqual([200, 429])
      const firstWon = firstResult.status === 200
      const winner = firstWon ? first : second
      const loser = firstWon ? second : first
      const winnerName = firstWon ? firstName : secondName
      const loserName = firstWon ? secondName : firstName
      const refused = firstWon ? secondResult : firstResult
      expect(refused.body.error.code).toBe('OF_BUILD_QUOTA_EXCEEDED')
      expect(refused.body.error.message).toContain('imageStorageBytes')
      expect(refused.body.error.message).toContain('200/150')

      // Exactly one completion charged the team; the other left no ledger row.
      const usage = await pool.query(
        `select coalesce(sum(bytes),0)::bigint as total, count(*)::int as n
           from plane_team_image_blobs where team_id=$1`,
        [team]
      )
      expect(Number(usage.rows[0].total)).toBe(100)
      expect(usage.rows[0].n).toBe(1)

      const states = await pool.query(
        `select c.name, c.active_deployment_id, b.status as build_status,
                b.error_code, d.status as deployment_status
           from plane_image_builds b
           join plane_containers c on c.container_id=b.container_id
           join plane_container_deployments d on d.build_id=b.build_id
          where b.build_id = any($1::text[])`,
        [[first.build.buildId, second.build.buildId]]
      )
      const byName = Object.fromEntries(states.rows.map((row: any) => [row.name, row]))
      expect(byName[winnerName]).toMatchObject({
        active_deployment_id: winner.deployment.deploymentId,
        build_status: 'SUCCEEDED',
        error_code: null,
        deployment_status: 'ACTIVE',
      })
      expect(byName[loserName]).toMatchObject({
        // The refused completion leaves the container on its previous active
        // deployment instead of activating the over-quota build.
        active_deployment_id: loser.created.container.activeDeploymentId,
        build_status: 'FAILED',
        error_code: 'BUILD_STORAGE_QUOTA_EXCEEDED',
        deployment_status: 'FAILED',
      })

      // The refused manifest is deleted so its tag no longer resolves.
      expect(deleted).toHaveLength(1)
      expect(deleted[0]).toMatchObject({
        teamId: team,
        repository: `${team}/${loserName}`,
        tag: `build-${loser.build.buildId}`,
        digest: firstWon ? secondDigest : firstDigest,
      })
    } finally {
      await pool.query('update plane_team_quotas set image_storage_bytes=null where team_id=$1', [
        team,
      ])
      await pool.query('delete from plane_team_image_blobs where team_id=$1', [team])
    }
  })

  it('records activated image blobs and charges only new digests on the next completion', async () => {
    const name = 'complete-storage-record'
    const blobA = 'sha256:' + 'a'.repeat(64)
    const blobB = 'sha256:' + 'b'.repeat(64)
    const blobC = 'sha256:' + 'c'.repeat(64)
    let declared = [
      { digest: blobA, size: 100 },
      { digest: blobB, size: 50 },
    ]
    const deleted: any[] = []
    const recordApp = makeApp(true, {
      manifestVerifier: async () => ({ declaredBlobs: declared }),
      manifestDeleter: async (input) => {
        deleted.push(input)
      },
    })
    await pool.query('delete from plane_team_image_blobs where team_id=$1', [team])
    try {
      expect(
        (
          await call(recordApp, 'PATCH', `/api/v1/teams/${team}`, {
            quotas: { imageStorageBytes: 150 },
          })
        ).status
      ).toBe(200)
      const fixture = await uploadAndEnqueue(name)
      const claimed = await claim(recordApp)
      const job = claimed.body.data.job
      expect(job.buildId).toBe(fixture.build.buildId)
      for (const state of ['BUILDING', 'PUSHING']) {
        const transition = await runnerCall(
          'POST',
          `/api/internal/image-builds/jobs/${job.buildId}/state`,
          { runnerId: 'runner-one', attempt: job.attempt, state },
          recordApp
        )
        expect(transition.status).toBe(200)
      }
      const completed = await complete(job, name, {}, recordApp)
      expect(completed.status).toBe(200)
      const blobRows = await pool.query(
        'select digest, bytes from plane_team_image_blobs where team_id=$1 order by digest',
        [team]
      )
      expect(blobRows.rows.map((row: any) => [row.digest, Number(row.bytes)])).toEqual([
        [blobA, 100],
        [blobB, 50],
      ])

      // A second image sharing both layers fits the same quota; one new byte
      // of layer does not. The first activation stays in place.
      declared = [...declared, { digest: blobC, size: 1 }]
      const second = await enqueueBuildForContainer(name)
      const secondClaim = await claim(recordApp)
      const secondJob = secondClaim.body.data.job
      expect(secondJob.buildId).toBe(second.build.buildId)
      for (const state of ['BUILDING', 'PUSHING']) {
        const transition = await runnerCall(
          'POST',
          `/api/internal/image-builds/jobs/${secondJob.buildId}/state`,
          { runnerId: 'runner-one', attempt: secondJob.attempt, state },
          recordApp
        )
        expect(transition.status).toBe(200)
      }
      const refused = await complete(secondJob, name, {}, recordApp)
      expect(refused.status).toBe(429)
      expect(refused.body.error.code).toBe('OF_BUILD_QUOTA_EXCEEDED')
      expect(refused.body.error.message).toContain('151/150')
      // The refused rebuild reproduced the digest the first deployment
      // serves, so the manifest shared by that digest must not be deleted.
      expect(deleted).toHaveLength(0)
      const container = await pool.query(
        'select active_deployment_id from plane_containers where container_id=$1',
        [fixture.created.container.containerId]
      )
      expect(container.rows[0].active_deployment_id).toBe(fixture.deployment.deploymentId)
      const after = await pool.query(
        'select coalesce(sum(bytes),0)::bigint as total from plane_team_image_blobs where team_id=$1',
        [team]
      )
      expect(Number(after.rows[0].total)).toBe(150)

      // Ledger rows name the image that references them; once the build
      // image GC collects that image its blobs stop counting, and forgetting
      // the image drops its rows.
      const ledger = await pool.query(
        'select distinct registry, repository, image_digest from plane_team_image_blobs where team_id=$1',
        [team]
      )
      expect(ledger.rows).toHaveLength(1)
      const image = {
        registry: String(ledger.rows[0].registry),
        repository: String(ledger.rows[0].repository),
        digest: String(ledger.rows[0].image_digest),
      }
      expect(image.repository).toBe(`${team}/${name}`)
      expect(image.digest).toBe(IMAGE_DIGEST)
      const usageOf = async () => {
        const client = await pool.connect()
        try {
          return (await evaluateTeamImageStorageQuota(client, team, [], 150)).usageBytes
        } finally {
          client.release()
        }
      }
      expect(await usageOf()).toBe(150)
      await pool.query(
        `insert into plane_collected_build_images
           (registry, repository, digest, tag, team_id, container_id, build_id)
         values ($1,$2,$3,$4,$5,$6,$7)`,
        [
          image.registry,
          image.repository,
          image.digest,
          `build-${job.buildId}`,
          team,
          fixture.created.container.containerId,
          job.buildId,
        ]
      )
      try {
        expect(await usageOf()).toBe(0)
      } finally {
        await pool.query(
          'delete from plane_collected_build_images where registry=$1 and repository=$2 and digest=$3',
          [image.registry, image.repository, image.digest]
        )
      }
      await forgetTeamImageBlobs(pool, image)
      const forgotten = await pool.query(
        'select count(*)::int as n from plane_team_image_blobs where team_id=$1',
        [team]
      )
      expect(forgotten.rows[0].n).toBe(0)
    } finally {
      await pool.query('update plane_team_quotas set image_storage_bytes=null where team_id=$1', [
        team,
      ])
      await pool.query('delete from plane_team_image_blobs where team_id=$1', [team])
    }
  })

  it('serializes concurrent duplicate completion so exactly one activation publishes', async () => {
    const name = 'complete-concurrent'
    const fixture = await uploadAndEnqueue(name)
    const claimed = await claim()
    const job = claimed.body.data.job
    expect(job.buildId).toBe(fixture.build.buildId)
    const before = await publicationStats()

    const [left, right] = await Promise.all([complete(job, name), complete(job, name)])
    expect(left.status).toBe(200)
    expect(right.status).toBe(200)
    expect(left.body.data.revision).toBe(right.body.data.revision)
    expect([left.body.data.replayed, right.body.data.replayed].sort()).toEqual([false, true])
    expect(left.body.data.job.status).toBe('SUCCEEDED')
    expect(right.body.data.job.status).toBe('SUCCEEDED')
    const after = await publicationStats()
    expect(after).toEqual({ count: before.count + 1, max_revision: left.body.data.revision })
  })

  it('rejects a wrong repository, wrong tag and digest-shaped reference without mutating or publishing', async () => {
    const name = 'complete-invalid'
    const fixture = await uploadAndEnqueue(name)
    const claimed = await claim()
    const job = claimed.body.data.job
    expect(job.buildId).toBe(fixture.build.buildId)
    const before = await publicationStats()

    const wrongRepository = await complete(job, name, {
      imageRef: `${REGISTRY}/${team}/other-app:build-${job.buildId}`,
    })
    expect(wrongRepository.status).toBe(422)
    expect(wrongRepository.body.error.code).toBe('OF_BUILD_IMAGE_REPOSITORY_INVALID')

    const wrongTag = await complete(job, name, {
      imageRef: `${REGISTRY}/${team}/${name}:latest`,
    })
    expect(wrongTag.status).toBe(422)
    expect(wrongTag.body.error.code).toBe('OF_BUILD_IMAGE_TAG_INVALID')

    const digestReference = await complete(job, name, {
      imageRef: `${REGISTRY}/${team}/${name}@${IMAGE_DIGEST}`,
    })
    expect(digestReference.status).toBe(422)
    expect(digestReference.body.error.code).toBe('OF_BUILD_IMAGE_TAG_INVALID')

    const tagAsDigest = await complete(job, name, { digest: `build-${job.buildId}` })
    expect(tagAsDigest.status).toBe(400)

    const stored = await pool.query(
      `select b.status as build_status, b.digest, b.image_ref,
              d.status as deployment_status, c.active_deployment_id
         from plane_image_builds b
         join plane_container_deployments d on d.build_id=b.build_id
         join plane_containers c on c.container_id=b.container_id
        where b.build_id=$1`,
      [job.buildId]
    )
    expect(stored.rows[0]).toMatchObject({
      build_status: 'PREPARING',
      digest: null,
      image_ref: null,
      deployment_status: 'BUILDING',
      active_deployment_id: fixture.created.container.activeDeploymentId,
    })
    expect(await publicationStats()).toEqual(before)
  })

  it('fails missing manifests and moved-tag digest mismatches without replacing the active deployment or publishing', async () => {
    for (const scenario of [
      {
        name: 'missing-manifest',
        digest: IMAGE_DIGEST,
        httpCode: 'OF_BUILD_MANIFEST_UNRESOLVED',
        buildCode: 'BUILD_MANIFEST_UNRESOLVED',
      },
      {
        name: 'digest-mismatch',
        digest: 'sha256:' + 'e'.repeat(64),
        httpCode: 'OF_BUILD_DIGEST_MISMATCH',
        buildCode: 'BUILD_DIGEST_MISMATCH',
      },
    ]) {
      const fixture = await uploadAndEnqueue(scenario.name)
      const claimed = await claim()
      const job = claimed.body.data.job
      expect(job.buildId).toBe(fixture.build.buildId)
      const before = await publicationStats()
      const completed = await complete(job, scenario.name, { digest: scenario.digest })
      expect(completed.status).toBe(422)
      expect(completed.body.error.code).toBe(scenario.httpCode)

      const stored = await pool.query(
        `select b.status as build_status, b.error_code,
                d.status as deployment_status, d.error_code as deployment_error,
                c.active_deployment_id, c.status as container_status
           from plane_image_builds b
           join plane_container_deployments d on d.build_id=b.build_id
           join plane_containers c on c.container_id=b.container_id
          where b.build_id=$1`,
        [job.buildId]
      )
      expect(stored.rows[0]).toMatchObject({
        build_status: 'FAILED',
        error_code: scenario.buildCode,
        deployment_status: 'FAILED',
        deployment_error: scenario.buildCode,
        active_deployment_id: fixture.created.container.activeDeploymentId,
        container_status: 'ACTIVE',
      })
      expect(await publicationStats()).toEqual(before)
    }
  })

  it('keeps a pending build deployment outside rollback pruning until completion', async () => {
    const name = 'complete-retained-pending'
    const fixture = await uploadAndEnqueue(name)
    await pool.query('update plane_containers set rollback_retention=1 where container_id=$1', [
      fixture.created.container.containerId,
    ])
    for (const tag of ['2.0.0', '3.0.0']) {
      const replacement = await call(app, 'PATCH', `${base}/${name}`, {
        image: `ghcr.io/acme/api:${tag}`,
      })
      expect(replacement.status).toBe(200)
    }

    const pending = await pool.query(
      'select status from plane_container_deployments where deployment_id=$1',
      [fixture.deployment.deploymentId]
    )
    expect(pending.rows[0]).toEqual({ status: 'BUILDING' })

    const claimed = await claim()
    const job = claimed.body.data.job
    expect(job.buildId).toBe(fixture.build.buildId)
    const completed = await complete(job, name)
    expect(completed.status).toBe(200)
    const activated = await pool.query(
      'select status, image_digest from plane_container_deployments where deployment_id=$1',
      [fixture.deployment.deploymentId]
    )
    expect(activated.rows[0]).toEqual({ status: 'ACTIVE', image_digest: IMAGE_DIGEST })
  })

  it('rolls back to an upload-built frozen digest deployment without enqueueing another build', async () => {
    const name = 'complete-rollback'
    const fixture = await uploadAndEnqueue(name)
    const containerId = fixture.created.container.containerId
    const claimed = await claim()
    const job = claimed.body.data.job
    const completed = await complete(job, name)
    expect(completed.status).toBe(200)
    const uploadDeploymentId = fixture.deployment.deploymentId
    const digestRef = `${REGISTRY}/${team}/${name}@${IMAGE_DIGEST}`

    const replacement = await call(app, 'PATCH', `${base}/${name}`, {
      image: 'ghcr.io/acme/api:2.0.0',
    })
    expect(replacement.status).toBe(200)
    expect(replacement.body.data.container.activeDeploymentId).not.toBe(uploadDeploymentId)

    const planned = await call(app, 'GET', `${base}/${name}/rollback/${uploadDeploymentId}/plan`)
    expect(planned.status).toBe(200)
    expect(planned.body.data.plan).toMatchObject({
      rollbackable: true,
      mode: 're-pull-digest',
      targetDeploymentId: uploadDeploymentId,
    })
    const buildRowsBefore = await pool.query(
      'select count(*)::int as count from plane_image_builds where container_id=$1',
      [containerId]
    )
    const rolled = await call(app, 'POST', `${base}/${name}/rollback`, {
      deploymentId: uploadDeploymentId,
      confirmation: {
        activeDeploymentId: planned.body.data.plan.activeDeploymentId,
        mode: planned.body.data.plan.mode,
        envDiff: planned.body.data.envDiff,
      },
    })
    expect(rolled.status).toBe(200)
    expect(rolled.body.data.deployment).toMatchObject({
      cause: 'ROLLBACK',
      status: 'ACTIVE',
      active: true,
    })
    expect(rolled.body.data.deployment.deploymentId).not.toBe(uploadDeploymentId)
    expect(rolled.body.data.deployment.spec.imageDigest).toBe(digestRef)
    const buildRowsAfter = await pool.query(
      'select count(*)::int as count from plane_image_builds where container_id=$1',
      [containerId]
    )
    expect(buildRowsAfter.rows[0]).toEqual(buildRowsBefore.rows[0])
    expect(buildRowsAfter.rows[0].count).toBe(1)
  })

  it('cancels a queued build atomically without changing the active deployment', async () => {
    const fixture = await uploadAndEnqueue('cancel-queued')
    const activeBefore = fixture.created.container.activeDeploymentId
    const canceled = await cancelDeployment('cancel-queued', fixture.deployment.deploymentId)
    expect(canceled.status).toBe(202)
    expect(canceled.body.data).toMatchObject({
      outcome: 'CANCELED',
      deployment: {
        deploymentId: fixture.deployment.deploymentId,
        status: 'CANCELED',
        active: false,
      },
      build: {
        buildId: fixture.build.buildId,
        status: 'CANCELED',
        cancelRequested: true,
      },
    })

    const stored = await pool.query(
      `select b.status as build_status, b.cancel_requested_at,
              d.status as deployment_status, c.active_deployment_id
         from plane_image_builds b
         join plane_container_deployments d on d.build_id=b.build_id
         join plane_containers c on c.container_id=b.container_id
        where b.build_id=$1`,
      [fixture.build.buildId]
    )
    expect(stored.rows[0]).toMatchObject({
      build_status: 'CANCELED',
      deployment_status: 'CANCELED',
      active_deployment_id: activeBefore,
    })
    expect(stored.rows[0].cancel_requested_at).not.toBeNull()

    const audit = await pool.query(
      `select actor_kind, actor_id, action, resource_kind, resource_id, outcome, details
         from plane_audit_events
        where action='container.build.cancel' and resource_id=$1
        order by id desc limit 1`,
      [fixture.build.buildId]
    )
    expect(audit.rows[0]).toMatchObject({
      actor_kind: 'admin',
      actor_id: 'master',
      action: 'container.build.cancel',
      resource_kind: 'container.build',
      resource_id: fixture.build.buildId,
      outcome: 'success',
    })
    expect(audit.rows[0].details).toMatchObject({
      deploymentId: fixture.deployment.deploymentId,
      buildId: fixture.build.buildId,
      outcome: 'CANCELED',
      sha256: fixture.sha256,
    })

    const repeated = await cancelDeployment('cancel-queued', fixture.deployment.deploymentId)
    expect(repeated.status).toBe(409)
    expect(repeated.body.error.code).toBe('OF_BUILD_TERMINAL')
  })

  it('signals cancellation to a running build, blocks activation and accepts the runner cancellation terminal report while disabled', async () => {
    const fixture = await uploadAndEnqueue('cancel-running')
    const activeBefore = fixture.created.container.activeDeploymentId
    const claimed = await claim()
    const job = claimed.body.data.job
    expect(job.buildId).toBe(fixture.build.buildId)
    const building = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${job.buildId}/state`,
      { runnerId: 'runner-one', attempt: job.attempt, state: 'BUILDING' }
    )
    expect(building.status).toBe(200)

    const canceled = await cancelDeployment(
      'cancel-running',
      fixture.deployment.deploymentId,
      disabledApp
    )
    expect(canceled.status).toBe(202)
    expect(canceled.body.data).toMatchObject({
      outcome: 'CANCEL_REQUESTED',
      deployment: { status: 'BUILDING' },
      build: { status: 'BUILDING', cancelRequested: true },
    })

    const heartbeat = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${job.buildId}/heartbeat`,
      { runnerId: 'runner-one', attempt: job.attempt },
      disabledApp
    )
    expect(heartbeat.status).toBe(200)
    expect(heartbeat.body.data.job).toMatchObject({
      cancelRequested: true,
      supersedeRequested: false,
    })

    const completed = await complete(job, 'cancel-running', {}, disabledApp)
    expect(completed.status).toBe(409)
    expect(completed.body.error.code).toBe('OF_BUILD_CANCEL_REQUESTED')
    const duringCancel = await pool.query(
      'select active_deployment_id from plane_containers where container_id=$1',
      [fixture.created.container.containerId]
    )
    expect(duringCancel.rows[0].active_deployment_id).toBe(activeBefore)

    const terminal = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${job.buildId}/fail`,
      {
        runnerId: 'runner-one',
        attempt: job.attempt,
        errorCode: 'CANCELED',
        errorMessage: 'canceled by operator',
      },
      disabledApp
    )
    expect(terminal.status).toBe(200)
    expect(terminal.body.data.job.status).toBe('CANCELED')
    const stored = await pool.query(
      `select b.status as build_status, d.status as deployment_status, c.active_deployment_id
         from plane_image_builds b
         join plane_container_deployments d on d.build_id=b.build_id
         join plane_containers c on c.container_id=b.container_id
        where b.build_id=$1`,
      [job.buildId]
    )
    expect(stored.rows[0]).toMatchObject({
      build_status: 'CANCELED',
      deployment_status: 'CANCELED',
      active_deployment_id: activeBefore,
    })
  })

  it('rejects cancellation after activation committed', async () => {
    const fixture = await uploadAndEnqueue('cancel-after-active')
    const claimed = await claim()
    const job = claimed.body.data.job
    for (const state of ['BUILDING', 'PUSHING']) {
      const transition = await runnerCall(
        'POST',
        `/api/internal/image-builds/jobs/${job.buildId}/state`,
        { runnerId: 'runner-one', attempt: job.attempt, state }
      )
      expect(transition.status).toBe(200)
    }
    const completed = await complete(job, 'cancel-after-active')
    expect(completed.status).toBe(200)

    const canceled = await cancelDeployment('cancel-after-active', fixture.deployment.deploymentId)
    expect(canceled.status).toBe(409)
    expect(canceled.body.error.code).toBe('OF_BUILD_TERMINAL')
    expect(canceled.body.error.message).toContain('activation already committed')
  })

  it('orders concurrent replacement enqueues by insertion sequence', async () => {
    const name = 'supersede-concurrent'
    const created = await createContainer(name)
    const [left, right] = await Promise.all([
      enqueueBuildForContainer(name),
      enqueueBuildForContainer(name),
    ])
    expect(left.build.buildId).not.toBe(right.build.buildId)
    const rows = await pool.query(
      `select build_id, status, enqueue_seq
         from plane_image_builds
        where container_id=$1
        order by enqueue_seq`,
      [created.container.containerId]
    )
    expect(rows.rows).toHaveLength(2)
    expect(rows.rows.map((row) => row.build_id).sort()).toEqual(
      [left.build.buildId, right.build.buildId].sort()
    )
    expect(rows.rows[0].status).toBe('SUPERSEDED')
    expect(rows.rows[1].status).toBe('QUEUED')
  })

  it('supersedes a running build, blocks its activation and lets the replacement activate', async () => {
    const first = await uploadAndEnqueue('supersede-running')
    const activeBefore = first.created.container.activeDeploymentId
    const claimed = await claim()
    const job = claimed.body.data.job
    expect(job.buildId).toBe(first.build.buildId)
    const building = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${job.buildId}/state`,
      { runnerId: 'runner-one', attempt: job.attempt, state: 'BUILDING' }
    )
    expect(building.status).toBe(200)

    const replacement = await enqueueBuildForContainer('supersede-running')
    expect(replacement.build.buildId).not.toBe(job.buildId)
    const heartbeat = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${job.buildId}/heartbeat`,
      { runnerId: 'runner-one', attempt: job.attempt }
    )
    expect(heartbeat.status).toBe(200)
    expect(heartbeat.body.data.job).toMatchObject({
      cancelRequested: false,
      supersedeRequested: true,
    })

    const staleComplete = await complete(job, 'supersede-running')
    expect(staleComplete.status).toBe(409)
    expect(staleComplete.body.error.code).toBe('OF_BUILD_SUPERSEDED')
    const beforeTerminal = await pool.query(
      'select active_deployment_id from plane_containers where container_id=$1',
      [first.created.container.containerId]
    )
    expect(beforeTerminal.rows[0].active_deployment_id).toBe(activeBefore)

    const terminal = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${job.buildId}/fail`,
      {
        runnerId: 'runner-one',
        attempt: job.attempt,
        errorCode: 'SUPERSEDED',
        errorMessage: 'build superseded by a newer build',
      }
    )
    expect(terminal.status).toBe(200)
    expect(terminal.body.data.job.status).toBe('SUPERSEDED')
    const oldRows = await pool.query(
      `select d.status as deployment_status, c.active_deployment_id
         from plane_image_builds b
         join plane_container_deployments d on d.build_id=b.build_id
         join plane_containers c on c.container_id=b.container_id
        where b.build_id=$1`,
      [job.buildId]
    )
    expect(oldRows.rows[0]).toMatchObject({
      deployment_status: 'SUPERSEDED',
      active_deployment_id: activeBefore,
    })

    const replacementClaim = await claim()
    expect(replacementClaim.status).toBe(200)
    const replacementJob = replacementClaim.body.data.job
    expect(replacementJob.buildId).toBe(replacement.build.buildId)
    for (const state of ['BUILDING', 'PUSHING']) {
      const transition = await runnerCall(
        'POST',
        `/api/internal/image-builds/jobs/${replacementJob.buildId}/state`,
        { runnerId: 'runner-one', attempt: replacementJob.attempt, state }
      )
      expect(transition.status).toBe(200)
    }
    const replacementComplete = await complete(replacementJob, 'supersede-running')
    expect(replacementComplete.status).toBe(200)
    const activated = await pool.query(
      'select active_deployment_id from plane_containers where container_id=$1',
      [first.created.container.containerId]
    )
    expect(activated.rows[0].active_deployment_id).toBe(replacement.deployment.deploymentId)
  })

  it('never activates a superseded queued build when a stale runner reports complete', async () => {
    const first = await uploadAndEnqueue('supersede-queued')
    const activeBefore = first.created.container.activeDeploymentId
    const claimed = await claim()
    const job = claimed.body.data.job
    expect(job.buildId).toBe(first.build.buildId)
    await pool.query(
      `update plane_image_builds
          set lease_expires_at=now()-interval '1 millisecond'
        where build_id=$1`,
      [job.buildId]
    )
    const expired = await expireImageBuildLeases(pool)
    expect(expired.requeuedBuildIds).toEqual([job.buildId])

    await enqueueBuildForContainer('supersede-queued')
    const superseded = await pool.query('select status from plane_image_builds where build_id=$1', [
      job.buildId,
    ])
    expect(superseded.rows[0].status).toBe('SUPERSEDED')

    const staleComplete = await complete(job, 'supersede-queued')
    expect(staleComplete.status).toBe(409)
    expect(staleComplete.body.error.code).toBe('OF_BUILD_ATTEMPT_FENCED')
    const stored = await pool.query(
      `select c.active_deployment_id, d.status as deployment_status
         from plane_containers c
         join plane_container_deployments d on d.deployment_id=$2
        where c.container_id=$1`,
      [first.created.container.containerId, first.deployment.deploymentId]
    )
    expect(stored.rows[0]).toMatchObject({
      active_deployment_id: activeBefore,
      deployment_status: 'SUPERSEDED',
    })
  })

  it('cancels queued builds when the image-build flag is disabled and keeps claims closed', async () => {
    const fixture = await uploadAndEnqueue('disable-cancels-queued')
    const activeBefore = fixture.created.container.activeDeploymentId
    const swept = await sweepStuckJobs(pool, { imageBuildsEnabled: false })
    expect(swept.imageBuilds.canceledBuildIds).toContain(fixture.build.buildId)

    const stored = await pool.query(
      `select b.status as build_status, d.status as deployment_status, c.active_deployment_id
         from plane_image_builds b
         join plane_container_deployments d on d.build_id=b.build_id
         join plane_containers c on c.container_id=b.container_id
        where b.build_id=$1`,
      [fixture.build.buildId]
    )
    expect(stored.rows[0]).toMatchObject({
      build_status: 'CANCELED',
      deployment_status: 'CANCELED',
      active_deployment_id: activeBefore,
    })
    const audit = await pool.query(
      `select actor_kind, actor_id, action, resource_id, details
         from plane_audit_events
        where action='container.build.cancel' and resource_id=$1
        order by id desc limit 1`,
      [fixture.build.buildId]
    )
    expect(audit.rows[0]).toMatchObject({
      actor_kind: 'system',
      actor_id: 'image-builds-disabled',
      action: 'container.build.cancel',
      resource_id: fixture.build.buildId,
    })
    expect(audit.rows[0].details).toMatchObject({
      outcome: 'CANCELED',
      reason: 'image-builds-disabled',
    })

    const disabled = await claim(disabledApp)
    expect(disabled.status).toBe(409)
    expect(disabled.body.error.code).toBe('OF_IMAGE_BUILDS_DISABLED')
  })

  it('rejects unrequested runner cancellation and supersede terminal reports', async () => {
    const fixture = await uploadAndEnqueue('unrequested-terminal')
    const claimed = await claim()
    const job = claimed.body.data.job
    expect(job.buildId).toBe(fixture.build.buildId)
    for (const [errorCode, planeCode] of [
      ['CANCELED', 'OF_BUILD_CANCEL_NOT_REQUESTED'],
      ['SUPERSEDED', 'OF_BUILD_SUPERSEDE_NOT_REQUESTED'],
    ] as const) {
      const report = await runnerCall(
        'POST',
        `/api/internal/image-builds/jobs/${job.buildId}/fail`,
        {
          runnerId: 'runner-one',
          attempt: job.attempt,
          errorCode,
        }
      )
      expect(report.status).toBe(409)
      expect(report.body.error.code).toBe(planeCode)
    }
  })

  it('uses SKIP LOCKED so concurrent runners cannot claim the same attempt', async () => {
    const first = await uploadAndEnqueue('concurrent-claim-a')
    const second = await uploadAndEnqueue('concurrent-claim-b')
    const claims = await Promise.all(
      ['runner-a', 'runner-b', 'runner-c', 'runner-d'].map((runnerId) => claim(app, runnerId))
    )
    for (const res of claims) expect(res.status).toBe(200)
    const won = claims.map((res) => res.body.data.job).filter(Boolean)
    expect(won).toHaveLength(2)
    expect(new Set(won.map((job) => job.buildId))).toEqual(
      new Set([first.build.buildId, second.build.buildId])
    )
    expect(won.every((job) => job.attempt === 1)).toBe(true)
    expect(
      won.every((job) => ['runner-a', 'runner-b', 'runner-c', 'runner-d'].includes(job.runnerId))
    ).toBe(true)
    const stored = await pool.query(
      `select runner_id, attempt_count, status from plane_image_builds
        where build_id = any($1::text[]) order by build_id`,
      [[first.build.buildId, second.build.buildId]]
    )
    expect(stored.rows).toHaveLength(2)
    expect(stored.rows.every((row) => row.attempt_count === 1 && row.status === 'PREPARING')).toBe(
      true
    )
  })

  it('caps claimed builds at the team buildConcurrency quota, even under concurrent claims', async () => {
    const setConcurrency = async (value: number | null) => {
      const res = await call(app, 'PATCH', `/api/v1/teams/${team}`, {
        quotas: { buildConcurrency: value },
      })
      expect(res.status).toBe(200)
    }
    const first = await uploadAndEnqueue('quota-claim-a')
    const second = await uploadAndEnqueue('quota-claim-b')
    await setConcurrency(1)
    try {
      const claims = await Promise.all(
        ['runner-a', 'runner-b', 'runner-c'].map((runnerId) => claim(app, runnerId))
      )
      for (const res of claims) expect(res.status).toBe(200)
      const won = claims.map((res) => res.body.data.job).filter(Boolean)
      expect(won).toHaveLength(1)
      // Concurrent scans skip a row another runner is reading, so either build
      // can take the single slot; the cap, not the order, is what holds here.
      const ids = [first.build.buildId, second.build.buildId]
      expect(ids).toContain(won[0].buildId)
      const queuedId = ids.find((id) => id !== won[0].buildId)

      // The other build stays queued until the running one finishes or the
      // team gets another slot; it is not failed or leased.
      const waiting = await pool.query(
        'select status, runner_id, attempt_count from plane_image_builds where build_id=$1',
        [queuedId]
      )
      expect(waiting.rows[0]).toMatchObject({ status: 'QUEUED', runner_id: null, attempt_count: 0 })

      await setConcurrency(2)
      const next = await claim(app, 'runner-d')
      expect(next.status).toBe(200)
      expect(next.body.data.job?.buildId).toBe(queuedId)
    } finally {
      await setConcurrency(null)
    }
  })

  it('fences every mutation from a runner that lost its lease to a newer attempt', async () => {
    const fixture = await uploadAndEnqueue('fencing')
    const first = await claim(app, 'runner-one')
    expect(first.status).toBe(200)
    const firstJob = first.body.data.job
    expect(firstJob.buildId).toBe(fixture.build.buildId)
    await pool.query(
      "update plane_image_builds set lease_expires_at=now()-interval '1 second' where build_id=$1",
      [firstJob.buildId]
    )

    const second = await claim(app, 'runner-two')
    expect(second.status).toBe(200)
    const secondJob = second.body.data.job
    expect(secondJob.buildId).toBe(firstJob.buildId)
    expect(secondJob.attempt).toBe(firstJob.attempt + 1)

    const oldAttempt = { runnerId: 'runner-one', attempt: firstJob.attempt }
    const heartbeat = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${firstJob.buildId}/heartbeat`,
      oldAttempt
    )
    const state = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${firstJob.buildId}/state`,
      { ...oldAttempt, state: 'BUILDING' }
    )
    const log = await runnerCall(
      'PUT',
      `/api/internal/image-builds/jobs/${firstJob.buildId}/logs/prepare`,
      { ...oldAttempt, stdout: 'stale', stderr: '', truncated: false }
    )
    const fail = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${firstJob.buildId}/fail`,
      { ...oldAttempt, errorCode: 'BUILD_FAILED', errorMessage: 'stale runner' }
    )
    for (const res of [heartbeat, state, log, fail]) {
      expect(res.status).toBe(409)
      expect(res.body.error.code).toBe('OF_BUILD_ATTEMPT_FENCED')
    }
    const context = await app.request(
      `/api/internal/image-builds/jobs/${firstJob.buildId}/context`,
      { headers: attemptHeaders(firstJob, 'runner-one') }
    )
    expect(context.status).toBe(409)
    expect((await context.json()).error.code).toBe('OF_BUILD_ATTEMPT_FENCED')
    const beforeStaleComplete = await publicationStats()
    const staleComplete = await complete(firstJob, 'fencing')
    expect(staleComplete.status).toBe(409)
    expect(staleComplete.body.error.code).toBe('OF_BUILD_ATTEMPT_FENCED')
    expect(await publicationStats()).toEqual(beforeStaleComplete)

    const current = await pool.query(
      'select status, runner_id, attempt_count from plane_image_builds where build_id=$1',
      [firstJob.buildId]
    )
    expect(current.rows[0]).toMatchObject({
      status: 'PREPARING',
      runner_id: 'runner-two',
      attempt_count: secondJob.attempt,
    })
  })

  it('requeues an expired lease exactly once, then fails with BUILD_LEASE_EXPIRED', async () => {
    const fixture = await uploadAndEnqueue('lease-expiry')
    const first = await claim(app, 'runner-one')
    const job = first.body.data.job
    expect(job.buildId).toBe(fixture.build.buildId)
    const activeBefore = fixture.created.container.activeDeploymentId

    await pool.query(
      "update plane_image_builds set lease_expires_at=now()-interval '1 second' where build_id=$1",
      [job.buildId]
    )
    const firstExpiry = await expireImageBuildLeases(pool)
    expect(firstExpiry.requeuedBuildIds).toEqual([job.buildId])
    expect(firstExpiry.failedBuildIds).toEqual([])
    let stored = await pool.query(
      'select status, runner_id, attempt_count, lease_expires_at from plane_image_builds where build_id=$1',
      [job.buildId]
    )
    expect(stored.rows[0]).toMatchObject({
      status: 'QUEUED',
      runner_id: null,
      attempt_count: 1,
      lease_expires_at: null,
    })
    expect((await expireImageBuildLeases(pool)).requeuedBuildIds).toEqual([])

    const second = await claim(app, 'runner-two')
    expect(second.body.data.job.buildId).toBe(job.buildId)
    expect(second.body.data.job.attempt).toBe(2)
    // Simulate the first-build container state; a later build with an active
    // deployment keeps ACTIVE instead because this update is status-gated.
    await pool.query("update plane_containers set status='BUILDING' where container_id=$1", [
      fixture.created.container.containerId,
    ])
    await pool.query(
      "update plane_image_builds set lease_expires_at=now()-interval '1 second' where build_id=$1",
      [job.buildId]
    )
    const secondExpiry = await expireImageBuildLeases(pool)
    expect(secondExpiry.requeuedBuildIds).toEqual([])
    expect(secondExpiry.failedBuildIds).toEqual([job.buildId])

    stored = await pool.query(
      `select b.status, b.error_code, b.attempt_count, d.status as deployment_status,
              d.error_code as deployment_error, c.status as container_status, c.active_deployment_id
         from plane_image_builds b
         join plane_container_deployments d on d.build_id=b.build_id
         join plane_containers c on c.container_id=b.container_id
        where b.build_id=$1`,
      [job.buildId]
    )
    expect(stored.rows[0]).toMatchObject({
      status: 'FAILED',
      error_code: 'BUILD_LEASE_EXPIRED',
      attempt_count: 2,
      deployment_status: 'FAILED',
      deployment_error: 'BUILD_LEASE_EXPIRED',
      container_status: 'ERROR',
      active_deployment_id: activeBefore,
    })
    const leaseNotified = await buildFailureNotifications(job.buildId)
    expectBuildFailureFanout(leaseNotified)
    expect(leaseNotified[0].payload.data).toMatchObject({
      app: { id: fixture.created.container.containerId, name: 'lease-expiry' },
      deploymentId: fixture.deployment.deploymentId,
      buildId: job.buildId,
      cellId: cell,
      attempt: 2,
      errorCode: 'BUILD_LEASE_EXPIRED',
    })
    const thirdExpiry = await expireImageBuildLeases(pool)
    expect(thirdExpiry.requeuedBuildIds).toEqual([])
    expect(thirdExpiry.failedBuildIds).toEqual([])
    expect(await buildFailureNotifications(job.buildId)).toHaveLength(leaseNotified.length)
  })

  it('emits exactly one notification when a claim-time refusal fails a build', async () => {
    const broken = await uploadAndEnqueue('claim-refused')
    const healthy = await uploadAndEnqueue('claim-refused-healthy')
    // A ciphertext sealed under a different key is well-formed enough to be
    // treated as sealed state, but can never decrypt for this plane.
    await pool.query('update plane_containers set build_environment=$2 where container_id=$1', [
      broken.created.container.containerId,
      'enc:v1:AAAA:BBBB:CCCC',
    ])

    const claimed = await claim()
    expect(claimed.status).toBe(200)
    expect(claimed.body.data.job?.buildId).toBe(healthy.build.buildId)

    const stored = await pool.query(
      'select status, error_code, attempt_count from plane_image_builds where build_id=$1',
      [broken.build.buildId]
    )
    expect(stored.rows[0]).toMatchObject({
      status: 'FAILED',
      error_code: 'OF_BUILD_ENV_UNREADABLE',
      attempt_count: 0,
    })
    const notified = await buildFailureNotifications(broken.build.buildId)
    expectBuildFailureFanout(notified)
    expect(notified[0].payload.data).toMatchObject({
      app: { id: broken.created.container.containerId, name: 'claim-refused' },
      deploymentId: broken.deployment.deploymentId,
      buildId: broken.build.buildId,
      cellId: cell,
      attempt: 0,
      errorCode: 'OF_BUILD_ENV_UNREADABLE',
    })
  })

  it('does not emit failure notifications for superseded or canceled builds', async () => {
    const superseded = await uploadAndEnqueue('notify-superseded')
    const replacementBytes = contextBytes('replacement')
    const replacementUploadResponse = await app.request(`${base}/notify-superseded/uploads`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/gzip' },
      body: replacementBytes as unknown as BodyInit,
    })
    expect(replacementUploadResponse.status).toBe(201)
    const replacementUpload = (await replacementUploadResponse.json()).data
    const replacement = await call(app, 'POST', `${base}/notify-superseded/deployments`, {
      source: { upload: replacementUpload.uploadId },
    })
    expect(replacement.status).toBe(202)
    const supersededRow = await pool.query(
      'select status from plane_image_builds where build_id=$1',
      [superseded.build.buildId]
    )
    expect(supersededRow.rows[0].status).toBe('SUPERSEDED')
    expect(await buildFailureNotifications(superseded.build.buildId)).toEqual([])

    const canceled = await uploadAndEnqueue('notify-canceled')
    await pool.query(
      `update plane_image_builds
          set status='CANCELED', finished_at=now(), updated_at=now()
        where build_id=$1`,
      [canceled.build.buildId]
    )
    await pool.query(
      `update plane_container_deployments
          set status='CANCELED',
              spec=coalesce(spec, (
                select spec from plane_container_deployments where deployment_id=$2
              )),
              finished_at=coalesce(finished_at, now())
        where deployment_id=$1`,
      [canceled.deployment.deploymentId, canceled.created.container.activeDeploymentId]
    )
    expect(await buildFailureNotifications(canceled.build.buildId)).toEqual([])
  })

  it('releases a claimed build on shutdown for requeue, and fails the final attempt', async () => {
    const fixture = await uploadAndEnqueue('shutdown-release')
    const activeBefore = fixture.created.container.activeDeploymentId
    const first = await claim(app, 'runner-one')
    const firstJob = first.body.data.job
    expect(firstJob.buildId).toBe(fixture.build.buildId)
    expect(firstJob.attempt).toBe(1)

    const released = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${firstJob.buildId}/release`,
      { runnerId: 'runner-one', attempt: firstJob.attempt }
    )
    expect(released.status).toBe(200)
    expect(released.body.data.job).toMatchObject({
      buildId: firstJob.buildId,
      status: 'QUEUED',
      runnerId: null,
      leaseExpiresAt: null,
      attempt: 1,
    })

    // The releasing runner is fenced from the requeued build.
    const stale = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${firstJob.buildId}/heartbeat`,
      { runnerId: 'runner-one', attempt: firstJob.attempt }
    )
    expect(stale.status).toBe(409)
    expect(stale.body.error.code).toBe('OF_BUILD_ATTEMPT_FENCED')

    const events = await pool.query(
      "select state, step, message from plane_image_build_events where build_id=$1 and step='runner-release'",
      [firstJob.buildId]
    )
    expect(events.rows).toEqual([
      {
        state: 'QUEUED',
        step: 'runner-release',
        message: 'build runner released the lease on shutdown; attempt requeued',
      },
    ])

    const second = await claim(app, 'runner-two')
    expect(second.body.data.job.buildId).toBe(firstJob.buildId)
    expect(second.body.data.job.attempt).toBe(2)
    const finalRelease = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${firstJob.buildId}/release`,
      { runnerId: 'runner-two', attempt: 2 }
    )
    expect(finalRelease.status).toBe(200)
    expect(finalRelease.body.data.job.status).toBe('FAILED')

    const stored = await pool.query(
      `select b.status, b.error_code, b.attempt_count, d.status as deployment_status,
              c.active_deployment_id
         from plane_image_builds b
         join plane_container_deployments d on d.build_id=b.build_id
         join plane_containers c on c.container_id=b.container_id
        where b.build_id=$1`,
      [firstJob.buildId]
    )
    expect(stored.rows[0]).toMatchObject({
      status: 'FAILED',
      error_code: 'BUILD_LEASE_EXPIRED',
      attempt_count: 2,
      deployment_status: 'FAILED',
      active_deployment_id: activeBefore,
    })
  })

  it('verifies the pinned context digest before streaming', async () => {
    const fixture = await uploadAndEnqueue('integrity')
    const claimed = await claim()
    const job = claimed.body.data.job
    objectStore.objects.set(fixture.upload.uploadId, new Uint8Array([1, 2, 3, 4]))
    const res = await app.request(`/api/internal/image-builds/jobs/${job.buildId}/context`, {
      headers: attemptHeaders(job),
    })
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('OF_BUILD_CONTEXT_INTEGRITY')
  })

  it('stops reading an oversized context object at the pinned byte cap', async () => {
    const fixture = await uploadAndEnqueue('context-cap')
    const claimed = await claim()
    const job = claimed.body.data.job
    const originalOpen = objectStore.open
    let pulled = 0
    objectStore.open = async (uploadId: string) => {
      if (uploadId !== fixture.upload.uploadId) return originalOpen.call(objectStore, uploadId)
      // The store lies: it hands back 64 KiB for an upload pinned far smaller.
      return new Readable({
        highWaterMark: 1,
        read() {
          if (pulled >= 64) {
            this.push(null)
            return
          }
          pulled++
          this.push(Buffer.alloc(1024, pulled))
        },
      })
    }
    try {
      const res = await app.request(`/api/internal/image-builds/jobs/${job.buildId}/context`, {
        headers: attemptHeaders(job),
      })
      expect(res.status).toBe(409)
      expect((await res.json()).error.code).toBe('OF_BUILD_CONTEXT_INTEGRITY')
      // Aborted at the cap: a full read would have pulled all 64 chunks.
      expect(pulled).toBeLessThanOrEqual(3)
    } finally {
      objectStore.open = originalOpen
    }
  })

  it('aborts a stalled context fetch at its deadline', async () => {
    const fixture = await uploadAndEnqueue('context-stall')
    const claimed = await claim()
    const job = claimed.body.data.job
    const originalOpen = objectStore.open
    let destroyed = false
    objectStore.open = async (uploadId: string) => {
      if (uploadId !== fixture.upload.uploadId) return originalOpen.call(objectStore, uploadId)
      return new Readable({
        read() {
          // never produces: the object store is stalled
        },
        destroy(error, callback) {
          destroyed = true
          callback(error)
        },
      })
    }
    const stalled = makeApp(true, { contextFetchTimeoutMs: 25 })
    try {
      const res = await stalled.request(`/api/internal/image-builds/jobs/${job.buildId}/context`, {
        headers: attemptHeaders(job),
      })
      expect(res.status).toBe(504)
      expect((await res.json()).error.code).toBe('OF_BUILD_CONTEXT_TIMEOUT')
      expect(destroyed).toBe(true)
    } finally {
      objectStore.open = originalOpen
    }
  })

  it('bounds stage logs at 2 MiB and redacts exact and encoded credential forms', async () => {
    await uploadAndEnqueue('log-bound')
    const claimed = await claim()
    const job = claimed.body.data.job
    const building = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${job.buildId}/state`,
      { runnerId: 'runner-one', attempt: job.attempt, state: 'BUILDING' }
    )
    expect(building.status).toBe(200)

    const oversized = await runnerCall(
      'PUT',
      `/api/internal/image-builds/jobs/${job.buildId}/logs/build`,
      {
        runnerId: 'runner-one',
        attempt: job.attempt,
        stdout: 'x'.repeat(2 * 1024 * 1024),
        stderr: 'x',
        truncated: true,
      }
    )
    expect(oversized.status).toBe(413)
    expect(oversized.body.error.code).toBe('OF_BUILD_STAGE_LOG_TOO_LARGE')

    const encoded = Buffer.from(PUSH_PASSWORD).toString('base64')
    const written = await runnerCall(
      'PUT',
      `/api/internal/image-builds/jobs/${job.buildId}/logs/build`,
      {
        runnerId: 'runner-one',
        attempt: job.attempt,
        stdout: `exact ${PUSH_PASSWORD}\nencoded ${encoded}`,
        stderr: 'build output',
        truncated: false,
      }
    )
    expect(written.status).toBe(200)
    const stored = await pool.query(
      'select stdout, stderr from plane_build_stage_logs where build_id=$1 and attempt=$2 and stage=$3',
      [job.buildId, job.attempt, 'build']
    )
    expect(stored.rows[0].stdout).not.toContain(PUSH_PASSWORD)
    expect(stored.rows[0].stdout).not.toContain(encoded)
    expect(stored.rows[0].stdout).toContain('[redacted]')
  })

  it('re-derives attempt redaction material on a plane instance that did not serve the claim', async () => {
    await uploadAndEnqueue('replica-redaction')
    const claimed = await claim()
    const job = claimed.body.data.job
    // A separate app instance shares the database and the configured keys but
    // none of the first process's memory, like a restarted pod or a second
    // replica serving the runner's next request.
    const replica = makeApp(true)
    const logged = await runnerCall(
      'PUT',
      `/api/internal/image-builds/jobs/${job.buildId}/logs/prepare`,
      {
        runnerId: 'runner-one',
        attempt: job.attempt,
        stdout: `registry login ${PUSH_USER} ${PUSH_PASSWORD}`,
        stderr: 'prepare output',
        truncated: false,
      },
      replica
    )
    expect(logged.status).toBe(200)
    const stored = await pool.query(
      'select stdout, stderr from plane_build_stage_logs where build_id=$1 and attempt=$2 and stage=$3',
      [job.buildId, job.attempt, 'prepare']
    )
    expect(stored.rows[0].stdout).not.toContain(PUSH_PASSWORD)
    expect(stored.rows[0].stdout).not.toContain(PUSH_USER)
    expect(stored.rows[0].stdout).toContain('[redacted]')
  })

  it('rejects metadata by its jsonb column size before the database constraint', async () => {
    await uploadAndEnqueue('metadata-limit')
    const claimed = await claim()
    const job = claimed.body.data.job
    // Compact JSON stays under the documented limit, but jsonb's text form
    // adds a space after each separator and crosses it. The old check let this
    // reach the column CHECK and answer 500.
    const metadata = {
      blobs: Array.from({ length: 50 }, () =>
        Array.from({ length: 50 }, () => Array.from({ length: 2 }, () => 0))
      ),
    }
    const encoded = JSON.stringify(metadata)
    const columnBytes = Number(
      (await pool.query('select octet_length($1::jsonb::text) as n', [encoded])).rows[0].n
    )
    expect(Buffer.byteLength(encoded, 'utf8')).toBeLessThan(16 * 1024)
    expect(columnBytes).toBeGreaterThan(16 * 1024)
    expect(jsonbTextByteLength(metadata)).toBe(columnBytes)

    const rejectedState = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${job.buildId}/state`,
      { runnerId: 'runner-one', attempt: job.attempt, state: 'PREPARING', metadata }
    )
    expect(rejectedState.status).toBe(400)
    expect(rejectedState.body.error.message).toContain('16 KiB')

    const rejectedFail = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${job.buildId}/fail`,
      { runnerId: 'runner-one', attempt: job.attempt, errorCode: 'BUILD_FAILED', metadata }
    )
    expect(rejectedFail.status).toBe(400)
    const stored = await pool.query('select status from plane_image_builds where build_id=$1', [
      job.buildId,
    ])
    expect(stored.rows[0].status).toBe('PREPARING')

    // A bounded failure report still commits; the rejection was not a 500 that
    // left the attempt waiting for lease expiry.
    const failed = await runnerCall('POST', `/api/internal/image-builds/jobs/${job.buildId}/fail`, {
      runnerId: 'runner-one',
      attempt: job.attempt,
      errorCode: 'BUILD_FAILED',
      metadata: { note: 'small enough' },
    })
    expect(failed.status).toBe(200)
    expect(failed.body.data.job.status).toBe('FAILED')
  })

  it('rejects a transition that skips the build stage', async () => {
    await uploadAndEnqueue('state-order')
    const claimed = await claim()
    const job = claimed.body.data.job
    const skipped = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${job.buildId}/state`,
      { runnerId: 'runner-one', attempt: job.attempt, state: 'PUSHING' }
    )
    expect(skipped.status).toBe(409)
    expect(skipped.body.error.code).toBe('OF_BUILD_STATE_INVALID')
  })

  it('carries strategy and overrides in the claim and stores the reported resolution', async () => {
    const fixture = await uploadAndEnqueue('generated-flow', {
      strategy: 'generated',
      overrides: {
        framework: 'next',
        install: 'pnpm install --frozen-lockfile',
        build: 'pnpm run build',
        start: 'pnpm start',
        outputDir: '.next',
        port: 3000,
        runtimeVersion: '22',
      },
    })
    expect(fixture.build).toMatchObject({
      strategy: 'generated',
      strategyVersion: 'generated-v1',
      strategyPreference: 'generated',
      framework: 'next',
    })

    const claimed = await claim()
    expect(claimed.status).toBe(200)
    const job = claimed.body.data.job
    expect(job.buildId).toBe(fixture.build.buildId)
    expect(job).toMatchObject({
      strategy: 'generated',
      strategyVersion: 'generated-v1',
      strategyPreference: 'generated',
      framework: 'next',
      templateId: null,
      detection: null,
      effectiveDockerfile: null,
      overrides: {
        framework: 'next',
        install: 'pnpm install --frozen-lockfile',
        build: 'pnpm run build',
        start: 'pnpm start',
        outputDir: '.next',
        port: 3000,
        runtimeVersion: '22',
      },
    })

    const deploymentPath = `${base}/generated-flow/deployments/${fixture.deployment.deploymentId}`
    const tooEarly = await call(app, 'GET', `${deploymentPath}/dockerfile`)
    expect(tooEarly.status).toBe(404)
    expect(tooEarly.body.error.code).toBe('OF_BUILD_EFFECTIVE_DOCKERFILE_NOT_FOUND')

    // Oversized rendered Dockerfile is refused before anything is stored.
    // Two-byte characters keep the JSON string under the zod character cap
    // while exceeding the 256 KiB byte cap the core enforces.
    const oversized = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${job.buildId}/state`,
      {
        runnerId: 'runner-one',
        attempt: job.attempt,
        state: 'PREPARING',
        effectiveDockerfile: 'é'.repeat(200 * 1024),
      }
    )
    expect(oversized.status).toBe(413)
    expect(oversized.body.error.code).toBe('OF_BUILD_EFFECTIVE_DOCKERFILE_TOO_LARGE')

    // A detection with an out-of-range port is rejected by the core validator.
    const badDetection = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${job.buildId}/state`,
      {
        runnerId: 'runner-one',
        attempt: job.attempt,
        state: 'PREPARING',
        detection: {
          framework: 'next',
          confidence: 'high',
          evidence: ['package.json depends on next@^15'],
          packageManager: 'pnpm',
          packageManagerVersion: null,
          runtimeVersion: '22',
          install: 'pnpm install --frozen-lockfile',
          build: 'pnpm run build',
          start: 'pnpm start',
          outputDir: '.next',
          port: 99999,
          templateId: 'next@1',
          outputMode: 'standalone',
          lockfile: 'pnpm-lock.yaml',
          manifestFiles: ['package.json'],
          hasPublicDir: false,
        },
      }
    )
    expect(badDetection.status).toBe(400)
    expect(badDetection.body.error.code).toBe('OF_BUILD_DETECTION_INVALID')

    const dockerfile = [
      'FROM node:22-alpine AS build',
      'RUN echo push-password-is-' + PUSH_PASSWORD,
      'CMD ["node", "server.js"]',
      '',
    ].join('\n')
    const detection = {
      framework: 'next',
      confidence: 'high',
      evidence: ['package.json depends on next@^15', 'pnpm-lock.yaml present'],
      packageManager: 'pnpm',
      packageManagerVersion: null,
      runtimeVersion: '22',
      install: 'pnpm install --frozen-lockfile',
      build: 'pnpm run build',
      start: 'pnpm start',
      outputDir: '.next',
      port: 3000,
      templateId: 'next@1',
      outputMode: 'standalone',
      lockfile: 'pnpm-lock.yaml',
      manifestFiles: ['package.json', 'pnpm-lock.yaml'],
      hasPublicDir: false,
    }
    const baseImages = [
      {
        image: 'node:22-bookworm-slim',
        digest: 'sha256:' + 'a'.repeat(64),
      },
    ]
    const reported = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${job.buildId}/state`,
      {
        runnerId: 'runner-one',
        attempt: job.attempt,
        state: 'BUILDING',
        resolvedStrategy: 'generated',
        detection,
        effectiveDockerfile: dockerfile,
        baseImages,
      }
    )
    expect(reported.status).toBe(200)
    expect(reported.body.data.job).toMatchObject({
      status: 'BUILDING',
      strategy: 'generated',
      strategyVersion: 'generated-v1',
      strategyPreference: 'generated',
      framework: 'next',
      templateId: 'next@1',
      detection: { framework: 'next', templateId: 'next@1', port: 3000 },
      baseImages,
    })

    const stored = await pool.query(
      `select strategy, strategy_version, strategy_preference, framework, template_id,
              detection, effective_dockerfile, base_images
         from plane_image_builds where build_id=$1`,
      [job.buildId]
    )
    expect(stored.rows[0]).toMatchObject({
      strategy: 'generated',
      strategy_version: 'generated-v1',
      strategy_preference: 'generated',
      framework: 'next',
      template_id: 'next@1',
      base_images: baseImages,
    })
    expect(stored.rows[0].detection).toMatchObject({
      framework: 'next',
      evidence: ['package.json depends on next@^15', 'pnpm-lock.yaml present'],
      templateId: 'next@1',
    })
    // The push credential is redacted out of the stored Dockerfile.
    expect(stored.rows[0].effective_dockerfile).not.toContain(PUSH_PASSWORD)
    expect(stored.rows[0].effective_dockerfile).toContain('[redacted]')

    // Management APIs expose the resolution and serve the exact stored bytes.
    const list = await call(app, 'GET', `${base}/generated-flow/deployments`)
    expect(list.status).toBe(200)
    const listed = list.body.data.deployments.find(
      (d: any) => d.deploymentId === fixture.deployment.deploymentId
    )
    expect(listed.build).toMatchObject({
      buildId: job.buildId,
      strategy: 'generated',
      framework: 'next',
      templateId: 'next@1',
      evidence: ['package.json depends on next@^15', 'pnpm-lock.yaml present'],
      baseImages,
      detection: { framework: 'next', port: 3000 },
    })

    const download = await app.request(`${deploymentPath}/dockerfile`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    })
    expect(download.status).toBe(200)
    expect(download.headers.get('content-type')).toContain('text/plain')
    expect(download.headers.get('content-disposition')).toContain('attachment')
    expect(download.headers.get('content-disposition')).toContain('Dockerfile')
    const downloaded = await download.text()
    expect(downloaded).toBe(stored.rows[0].effective_dockerfile)
    expect(downloaded).not.toContain(PUSH_PASSWORD)

    const missing = await call(
      app,
      'GET',
      `${base}/generated-flow/deployments/dep_${'0'.repeat(20)}/dockerfile`
    )
    expect(missing.status).toBe(404)
    expect(missing.body.error.code).toBe('OF_DEPLOYMENT_NOT_FOUND')
  })

  it('resolves an auto build from the runner report', async () => {
    const fixture = await uploadAndEnqueue('auto-flow', { strategy: 'auto', overrides: {} })
    expect(fixture.build).toMatchObject({
      strategy: 'auto',
      strategyVersion: 'auto-v1',
      strategyPreference: 'auto',
    })
    const claimed = await claim()
    const job = claimed.body.data.job
    expect(job).toMatchObject({ strategy: 'auto', strategyPreference: 'auto', overrides: {} })

    const reported = await runnerCall(
      'POST',
      `/api/internal/image-builds/jobs/${job.buildId}/state`,
      {
        runnerId: 'runner-one',
        attempt: job.attempt,
        state: 'BUILDING',
        resolvedStrategy: 'dockerfile',
        effectiveDockerfile: 'FROM scratch\n',
      }
    )
    expect(reported.status).toBe(200)
    expect(reported.body.data.job).toMatchObject({
      strategy: 'dockerfile',
      strategyVersion: 'dockerfile-v1',
      strategyPreference: 'auto',
    })
    const stored = await pool.query(
      'select strategy, strategy_version, strategy_preference, effective_dockerfile from plane_image_builds where build_id=$1',
      [job.buildId]
    )
    expect(stored.rows[0]).toMatchObject({
      strategy: 'dockerfile',
      strategy_version: 'dockerfile-v1',
      strategy_preference: 'auto',
      effective_dockerfile: 'FROM scratch\n',
    })
  })

  it('sends cache owner fields, the recorded cache policy and a bounded protected-owner snapshot', async () => {
    const ownerOf = async (containerId: string) => {
      const rows = await pool.query(
        `select c.environment_id, e.project_id
           from plane_containers c
           join plane_project_environments e on e.environment_id=c.environment_id
          where c.container_id=$1`,
        [containerId]
      )
      expect(rows.rows).toHaveLength(1)
      return {
        teamId: team,
        projectId: rows.rows[0].project_id,
        environmentId: rows.rows[0].environment_id,
        containerId,
      }
    }

    const first = await uploadAndEnqueue('cache-owner-a')
    const second = await uploadAndEnqueue('cache-owner-b')
    const firstOwner = await ownerOf(first.created.container.containerId)
    const secondOwner = await ownerOf(second.created.container.containerId)

    const claimed = await claim()
    expect(claimed.status).toBe(200)
    const job = claimed.body.data.job
    expect(job.buildId).toBe(first.build.buildId)
    expect(job).toMatchObject({
      teamId: team,
      projectId: firstOwner.projectId,
      environmentId: firstOwner.environmentId,
      containerId: firstOwner.containerId,
      cachePolicy: { mode: 'per-project' },
    })

    // The cache policy is recorded on the job row, not invented at claim time.
    const stored = await pool.query(
      'select cache_policy from plane_image_builds where build_id=$1',
      [job.buildId]
    )
    expect(stored.rows[0].cache_policy).toEqual({ mode: 'per-project' })

    // Both the claimed owner and the still-queued second owner are protected.
    // Entries are identifier tuples only: no build-arg values, no push
    // credential fields and no secret-derived values.
    const owners = job.protectedOwners
    expect(owners).toContainEqual(firstOwner)
    expect(owners).toContainEqual(secondOwner)
    expect(owners.length).toBeLessThanOrEqual(256)
    const tuples = owners.map((owner: any) =>
      JSON.stringify([owner.teamId, owner.projectId, owner.environmentId, owner.containerId])
    )
    expect(new Set(tuples).size).toBe(tuples.length)
    for (const owner of owners) {
      expect(Object.keys(owner).sort()).toEqual([
        'containerId',
        'environmentId',
        'projectId',
        'teamId',
      ])
    }
    const snapshotJson = JSON.stringify(owners)
    expect(snapshotJson).not.toContain(PUSH_PASSWORD)
    expect(snapshotJson).not.toContain(PUSH_USER)
    expect(snapshotJson).not.toContain('production')
    expect(snapshotJson).not.toContain(REGISTRY)

    // Once the first build is terminal its owner leaves the snapshot; the
    // queued second build stays protected until it is claimed and finished.
    const failed = await runnerCall('POST', `/api/internal/image-builds/jobs/${job.buildId}/fail`, {
      runnerId: 'runner-one',
      attempt: job.attempt,
      errorCode: 'BUILD_FAILED',
      errorMessage: 'cache snapshot fixture',
    })
    expect(failed.status).toBe(200)
    const next = await claim(app, 'runner-two')
    expect(next.status).toBe(200)
    expect(next.body.data.job.buildId).toBe(second.build.buildId)
    expect(next.body.data.job.protectedOwners).toContainEqual(secondOwner)
    expect(next.body.data.job.protectedOwners).not.toContainEqual(firstOwner)
  })

  it('samples per-cell queue gauges from the queued builds', async () => {
    await uploadAndEnqueue('queue-gauges')
    const rows = await sampleImageBuildQueue(pool, testMetricsStore())
    const mine = rows.find((row) => row.cellId === cell)
    expect(mine?.depth).toBeGreaterThanOrEqual(1)
    expect(mine?.oldestCreatedAtMs).not.toBeNull()

    const series = testMetricsStore().query('cell', {
      metric: 'image_build_queue_depth',
      match: { cell },
      from: Date.now() - 5 * 60_000,
      to: Date.now() + 60_000,
      step: 60_000,
      agg: 'last',
      groupBy: ['cell'],
    })
    expect(series).toHaveLength(1)
    const values = series[0]?.points.map((p) => p.v).filter((v) => v !== null) ?? []
    expect(values.at(-1)).toBeGreaterThanOrEqual(1)
  })
})
