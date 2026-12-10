/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/** Internal image-build runner queue e2e: scoped auth, fail-closed claims,
 * lease and attempt fencing, verified context streaming, bounded redacted logs,
 * terminal failure and the exact lease-expiry retry budget. */
import { createHash, randomBytes } from 'node:crypto'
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
import { expireImageBuildLeases } from './imageBuilds.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN_TOKEN = 'image-build-admin-token-0123456789abcdef'
const GIT_RUNNER_TOKEN = 'image-build-git-token-0123456789abcdef0'
const BUILD_RUNNER_TOKEN = 'image-build-runner-token-0123456789abcdef'
const PUSH_USER = 'build-push-user'
const PUSH_PASSWORD = 'build-push-password-6f3d9c25-secret'
const REGISTRY = 'registry.example.test'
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

maybe('internal image-build runner queue e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let noProviderApp: ReturnType<typeof createApp>
  let disabledApp: ReturnType<typeof createApp>
  const objectStore = new MemoryContainerUploadStore()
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
    options: { pushProvider?: boolean; buildRunnerToken?: string } = {}
  ) {
    return createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: ADMIN_TOKEN,
      gitRunnerToken: GIT_RUNNER_TOKEN,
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
        ...(options.pushProvider === false
          ? {}
          : {
              pushCredentialProvider: () => ({
                registry: REGISTRY,
                username: PUSH_USER,
                password: PUSH_PASSWORD,
              }),
            }),
      },
      resolveImageDigest: async (image: string) =>
        image.includes('@') ? image : `${image.replace(/:[^:/]+$/, '')}@${IMAGE_DIGEST}`,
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

  async function createContainer(name: string, target: ReturnType<typeof createApp> = app) {
    const res = await call(target, 'POST', `/api/v1/cells/${cell}/teams/${team}/containers`, {
      name,
      image: 'ghcr.io/acme/api:1.2.3',
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
    })
    expect(res.status).toBe(201)
    createdContainers.push(res.body.data.container.containerId)
    return res.body.data
  }

  async function uploadAndEnqueue(name: string, source: Record<string, unknown> = {}) {
    const created = await createContainer(name)
    const bytes = contextBytes(name)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const uploadResponse = await app.request(`${base}/${name}/uploads`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/gzip' },
      body: bytes as unknown as BodyInit,
    })
    expect(uploadResponse.status).toBe(201)
    const upload = (await uploadResponse.json()).data
    const deployed = await call(app, 'POST', `${base}/${name}/deployments`, {
      source: {
        upload: upload.uploadId,
        dockerfile: 'docker/Dockerfile.web',
        target: 'production',
        buildArgs: { NODE_ENV: 'production' },
        strategy: 'dockerfile',
        ...source,
      },
    })
    expect(deployed.status).toBe(202)
    return {
      created,
      bytes,
      sha256,
      upload,
      deployment: deployed.body.data.deployment,
      build: deployed.body.data.build,
    }
  }

  function attemptHeaders(job: { attempt: number }, runnerId = 'runner-one') {
    return {
      authorization: `Bearer ${BUILD_RUNNER_TOKEN}`,
      'x-openflare-runner-id': runnerId,
      'x-openflare-build-attempt': String(job.attempt),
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
      cachePolicy: { mode: 'off' },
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
      expect(won[0].buildId).toBe(first.build.buildId)

      // The second build stays queued until the running one finishes or the
      // team gets another slot; it is not failed or leased.
      const waiting = await pool.query(
        'select status, runner_id, attempt_count from plane_image_builds where build_id=$1',
        [second.build.buildId]
      )
      expect(waiting.rows[0]).toMatchObject({ status: 'QUEUED', runner_id: null, attempt_count: 0 })

      await setConcurrency(2)
      const next = await claim(app, 'runner-d')
      expect(next.status).toBe(200)
      expect(next.body.data.job?.buildId).toBe(second.build.buildId)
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
    })

    const stored = await pool.query(
      `select strategy, strategy_version, strategy_preference, framework, template_id,
              detection, effective_dockerfile
         from plane_image_builds where build_id=$1`,
      [job.buildId]
    )
    expect(stored.rows[0]).toMatchObject({
      strategy: 'generated',
      strategy_version: 'generated-v1',
      strategy_preference: 'generated',
      framework: 'next',
      template_id: 'next@1',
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
      cachePolicy: { mode: 'off' },
    })

    // The cache policy is recorded on the job row, not invented at claim time.
    const stored = await pool.query(
      'select cache_policy from plane_image_builds where build_id=$1',
      [job.buildId]
    )
    expect(stored.rows[0].cache_policy).toEqual({ mode: 'off' })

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
