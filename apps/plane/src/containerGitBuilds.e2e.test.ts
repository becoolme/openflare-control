/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/** Git-packed build contexts (issue #515): the trusted git-runner PUTs a
 * packed context into the build-context store and hands it off; the plane
 * enqueues a `github` image build whose `source_ref` is the context SHA-256
 * and whose `source_commit` is the exact packed commit. Worker git deploys
 * are untouched by this surface. */
import { createHash, randomBytes } from 'node:crypto'
import { gzipSync } from 'node:zlib'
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
const TOKEN = 'container-git-builds-token'
const RUNNER_TOKEN = 'container-git-builds-runner-token-0123456789'
const RUNNER_ID = 'git-runner-test'
const IMAGE_DIGEST = 'sha256:' + 'd'.repeat(64)
const COMMIT = '0123456789abcdef0123456789abcdef01234567'
const COMMIT_2 = '89abcdef0123456789abcdef0123456789abcdef'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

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

maybe('container git build contexts e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let disabledApp: ReturnType<typeof createApp>
  const objectStore = new MemoryContainerUploadStore()
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `gitb-${suffix}`
  const team = `gitb-a-${suffix}`
  const otherTeam = `gitb-b-${suffix}`

  function makeApp(enabled: boolean) {
    return createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      gitRunnerToken: RUNNER_TOKEN,
      signing: resolvePlaneSigningKey('container-git-builds-signing-secret-0'),
      secrets: createSecretsCipher('container-git-builds-secrets-key'),
      containerUploadStore: objectStore,
      imageBuilds: {
        enabled,
        uploadMaxBytes: 1_000_000,
        uploadTtlMs: 60_000,
        uploadStorageBytes: 10_000_000,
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
    auth = `Bearer ${TOKEN}`
  ): Promise<any> {
    const res = await target.request(path, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function putContext(
    name: string,
    body: Buffer,
    options: {
      team?: string
      cell?: string
      target?: ReturnType<typeof createApp>
      auth?: string
      contentType?: string
      jobId?: string
    } = {}
  ): Promise<any> {
    const res = await (options.target ?? app).request(
      `/api/internal/git-deploy/build-contexts/${options.team ?? team}/${options.cell ?? cell}/${name}`,
      {
        method: 'PUT',
        headers: {
          authorization: options.auth ?? `Bearer ${RUNNER_TOKEN}`,
          'content-type': options.contentType ?? 'application/gzip',
          'x-git-runner-id': RUNNER_ID,
          ...(options.jobId ? { 'x-git-deployment-id': options.jobId } : {}),
        },
        body: body as BodyInit,
      }
    )
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function handoff(
    name: string,
    body: Record<string, unknown>,
    options: { target?: ReturnType<typeof createApp>; auth?: string } = {}
  ): Promise<any> {
    return call(
      options.target ?? app,
      'POST',
      '/api/internal/git-deploy/build-contexts/handoff',
      body,
      options.auth ?? `Bearer ${RUNNER_TOKEN}`
    )
  }

  async function createContainer(name: string): Promise<any> {
    const res = await call(app, 'POST', `/api/v1/cells/${cell}/teams/${team}/containers`, {
      name,
      image: 'ghcr.io/acme/api:1.2.3',
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
    })
    expect(res.status).toBe(201)
    return res.body.data
  }

  async function seedSourceJob(
    name: string,
    commit: string,
    options: {
      dockerfile?: string
      target?: string | null
      buildArgs?: Record<string, string>
    } = {}
  ): Promise<string> {
    const containerRows = await pool.query(
      'select container_id from plane_containers where team_id=$1 and cluster_id=$2 and name=$3',
      [team, cell, name]
    )
    const containerId = String(containerRows.rows[0]?.container_id ?? '')
    expect(containerId).not.toBe('')
    const jobId = `gd${randomBytes(12).toString('hex')}`
    await pool.query(
      `insert into plane_git_deployments
         (deployment_id, delivery_id, team_id, cell_id, target_type,
          installation_id, container_id, container_name, repo_owner, repo_name, branch, ref, commit_sha,
          commit_message, commit_author_login, root_directory,
          strategy_preference, dockerfile_path, build_target, build_args, build_overrides,
          status, runner_id, claimed_at, heartbeat_at, lease_expires_at, attempt_count,
          provider, metadata)
       values ($1,$2,$3,$4,'app','42424242',$5,$6,'acme','app-repo','main','refs/heads/main',$7,
               'feat: test commit','octocat','.',
               'dockerfile',$8,$9,$10::jsonb,'{}'::jsonb,
               'UPLOADING',$11,now(),now(),now()+interval '15 minutes',1,
               'github','{}'::jsonb)`,
      [
        jobId,
        `delivery-${jobId}`,
        team,
        cell,
        containerId,
        name,
        commit,
        options.dockerfile ?? 'Dockerfile',
        options.target ?? null,
        JSON.stringify(options.buildArgs ?? {}),
        RUNNER_ID,
      ]
    )
    return jobId
  }

  async function resetSourceJob(jobId: string, status: 'PACKING' | 'UPLOADING' = 'UPLOADING') {
    await pool.query(
      `update plane_git_deployments
          set status=$2, runner_id=$3, lease_expires_at=now()+interval '15 minutes',
              finished_at=null, error_code=null, error_message=null
        where deployment_id=$1`,
      [jobId, status, RUNNER_ID]
    )
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = makeApp(true)
    disabledApp = makeApp(false)
    expect((await call(app, 'POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true}'::jsonb where cell_id=$1`,
      [cell]
    )
    for (const [id, name] of [
      [team, 'gitbuilds-a'],
      [otherTeam, 'gitbuilds-b'],
    ]) {
      expect((await call(app, 'POST', '/api/v1/teams', { teamId: id, name })).status).toBe(201)
    }

    await pool.query(
      `insert into plane_github_installations
         (installation_id, app_id, account_login, account_type, private_key_secret_ref, webhook_secret_ref)
       values ('42424242','123456','acme','Organization','env-file:GITHUB_APP_PRIVATE_KEY_FILE','env-file:GITHUB_WEBHOOK_SECRET_FILE')
       on conflict (installation_id) do nothing`
    )
  })

  afterAll(async () => {
    await pool.end()
  })

  it('stores a git-packed context under the runner token only, with digest replay', async () => {
    await createContainer('web')
    const uploadJob = await seedSourceJob('web', COMMIT)
    await resetSourceJob(uploadJob, 'PACKING')
    const body = tarGz({ Dockerfile: 'FROM scratch\n', 'src/index.ts': 'export const v = 1\n' })
    const sha = createHash('sha256').update(body).digest('hex')

    const adminAttempt = await putContext('web', body, { auth: `Bearer ${TOKEN}` })
    expect(adminAttempt.status).toBe(401)
    expect(adminAttempt.body.error.code).toBe('OF_GIT_RUNNER_UNAUTHORIZED')

    const wrongType = await putContext('web', body, { contentType: 'application/x-tar' })
    expect(wrongType.status).toBe(400)
    expect(wrongType.body.error.code).toBe('OF_BUILD_CONTEXT_CONTENT_TYPE')

    const stored = await putContext('web', body, { jobId: uploadJob })
    expect(stored.status).toBe(201)
    expect(stored.body.data).toMatchObject({ sha256: sha, bytes: body.byteLength })
    expect(stored.body.data.uploadId).toMatch(/^upl_[0-9a-f]{24}$/)
    expect(await objectStore.get(stored.body.data.uploadId)).toEqual(new Uint8Array(body))

    const replay = await putContext('web', body, { jobId: uploadJob })
    expect(replay.status).toBe(201)
    expect(replay.body.data.uploadId).toBe(stored.body.data.uploadId)

    const audits = await pool.query(
      `select actor_kind, actor_id, details from plane_audit_events
        where action='container.upload.create' and resource_id=$1 order by occurred_at`,
      [stored.body.data.uploadId]
    )
    expect(audits.rowCount).toBe(2)
    expect(audits.rows[0]).toMatchObject({ actor_kind: 'git_runner', actor_id: RUNNER_ID })
    expect(audits.rows[0].details).toMatchObject({ sha256: sha, sourceKind: 'github' })
    expect(audits.rows[1].details).toMatchObject({ idempotentReplay: true })
  })

  it('hands off a context as a github build without moving the active deployment', async () => {
    const name = 'git-handoff'
    const created = await createContainer(name)
    const activeBefore = created.container.activeDeploymentId
    const body = tarGz({ Dockerfile: 'FROM scratch\n' })
    const sha = createHash('sha256').update(body).digest('hex')
    const jobId = await seedSourceJob(name, COMMIT, {
      dockerfile: 'docker/Dockerfile.web',
      target: 'production',
      buildArgs: { NODE_ENV: 'production' },
    })
    await resetSourceJob(jobId, 'PACKING')
    const stored = await putContext(name, body, { jobId })
    expect(stored.status).toBe(201)
    await resetSourceJob(jobId, 'UPLOADING')

    const result = await handoff(name, {
      jobId,
      teamId: team,
      cellId: cell,
      name,
      uploadId: stored.body.data.uploadId,
      commitSha: COMMIT,
      dockerfile: 'docker/Dockerfile.web',
      target: 'production',
      buildArgs: { NODE_ENV: 'production' },
      runnerId: RUNNER_ID,
    })
    expect(result.status).toBe(202)
    expect(result.body.data).toMatchObject({
      status: 'QUEUED',
      // The immutable source-job snapshot selects the phase-1 Dockerfile strategy.
      strategy: 'dockerfile',
      strategyVersion: 'dockerfile-v1',
      strategyPreference: 'dockerfile',
      framework: null,
      templateId: null,
      detection: null,
      evidence: [],
      overrides: {},
      dockerfilePath: 'docker/Dockerfile.web',
      target: 'production',
      buildArgs: { NODE_ENV: 'production' },
      sourceKind: 'github',
      sourceRef: sha,
      sourceCommit: COMMIT,
      sourceBytes: body.byteLength,
      replayed: false,
    })
    expect(result.body.data.buildId).toMatch(/^bld_[0-9a-f]{24}$/)
    expect(result.body.data.deploymentId).toMatch(/^dep_/)

    const stored2 = await pool.query(
      `select d.status as deployment_status, d.source, d.source_ref, d.source_commit,
              b.source_kind, b.source_ref as build_ref, b.source_commit as build_commit,
              c.active_deployment_id
         from plane_container_deployments d
         join plane_image_builds b on b.build_id=d.build_id
         join plane_containers c on c.container_id=d.container_id
        where d.deployment_id=$1`,
      [result.body.data.deploymentId]
    )
    expect(stored2.rows[0]).toMatchObject({
      deployment_status: 'BUILDING',
      source: 'github',
      source_ref: sha,
      source_commit: COMMIT,
      source_kind: 'github',
      build_ref: sha,
      build_commit: COMMIT,
      active_deployment_id: activeBefore,
    })

    const audit = await pool.query(
      `select actor_kind, actor_id, details from plane_audit_events
        where action='container.build.enqueue' and resource_id=$1`,
      [result.body.data.buildId]
    )
    expect(audit.rowCount).toBe(1)
    expect(audit.rows[0]).toMatchObject({ actor_kind: 'git_runner', actor_id: RUNNER_ID })
    expect(audit.rows[0].details).toMatchObject({
      sourceKind: 'github',
      commitSha: COMMIT,
      sha256: sha,
      dockerfilePath: 'docker/Dockerfile.web',
    })
    expect(audit.rows[0].details).not.toHaveProperty('buildArgs')

    // The deployment view carries the github source and exact commit.
    const deployments = await call(
      app,
      'GET',
      `/api/v1/cells/${cell}/teams/${team}/containers/${name}/deployments`
    )
    expect(deployments.status).toBe(200)
    const listed = deployments.body.data.deployments.find(
      (d: any) => d.deploymentId === result.body.data.deploymentId
    )
    expect(listed).toMatchObject({
      status: 'BUILDING',
      source: 'github',
      sourceRef: sha,
      sourceCommit: COMMIT,
      buildId: result.body.data.buildId,
    })
  })

  it('replays the same handoff and supersedes a queued github build on a newer commit', async () => {
    const name = 'git-supersede'
    await createContainer(name)
    const firstJob = await seedSourceJob(name, COMMIT)
    await resetSourceJob(firstJob, 'PACKING')
    const body = tarGz({ Dockerfile: 'FROM scratch\n' })
    const stored = await putContext(name, body, { jobId: firstJob })
    await resetSourceJob(firstJob, 'UPLOADING')
    const payload = {
      jobId: firstJob,
      teamId: team,
      cellId: cell,
      name,
      uploadId: stored.body.data.uploadId,
      commitSha: COMMIT,
      runnerId: RUNNER_ID,
    }
    const first = await handoff(name, payload)
    expect(first.status).toBe(202)

    const replay = await handoff(name, payload)
    expect(replay.status).toBe(200)
    expect(replay.body.data).toMatchObject({
      buildId: first.body.data.buildId,
      deploymentId: first.body.data.deploymentId,
      replayed: true,
    })

    const secondJob = await seedSourceJob(name, COMMIT_2)
    const second = await handoff(name, { ...payload, jobId: secondJob, commitSha: COMMIT_2 })
    expect(second.status).toBe(202)
    expect(second.body.data.buildId).not.toBe(first.body.data.buildId)
    expect(second.body.data.sourceCommit).toBe(COMMIT_2)

    const states = await pool.query(
      `select b.build_id, b.status as build_status, b.source_commit, d.status as deployment_status
         from plane_image_builds b join plane_container_deployments d on d.build_id=b.build_id
        where b.build_id = any($1::text[])`,
      [[first.body.data.buildId, second.body.data.buildId]]
    )
    expect(Object.fromEntries(states.rows.map((r: any) => [r.build_id, r]))).toMatchObject({
      [first.body.data.buildId]: { build_status: 'SUPERSEDED', deployment_status: 'SUPERSEDED' },
      [second.body.data.buildId]: {
        build_status: 'QUEUED',
        deployment_status: 'BUILDING',
        source_commit: COMMIT_2,
      },
    })
  })

  it('refuses unknown, cross-team, expired, malformed-commit and disabled handoffs', async () => {
    const name = 'git-refusals'
    await createContainer(name)
    const refusalJob = await seedSourceJob(name, COMMIT)
    await resetSourceJob(refusalJob, 'PACKING')
    const body = tarGz({ Dockerfile: 'FROM scratch\n' })
    const stored = await putContext(name, body, { jobId: refusalJob })
    await resetSourceJob(refusalJob, 'UPLOADING')
    const base = {
      jobId: refusalJob,
      teamId: team,
      cellId: cell,
      name,
      uploadId: stored.body.data.uploadId,
      commitSha: COMMIT,
      runnerId: RUNNER_ID,
    }

    const unknown = await handoff(name, { ...base, uploadId: 'upl_' + 'a'.repeat(24) })
    expect(unknown.status).toBe(404)
    expect(unknown.body.error.code).toBe('OF_BUILD_CONTEXT_NOT_FOUND')

    // The container resolves (and 404s) before the upload lookup, matching
    // the upload-deploy path: a foreign team sees no container at all.
    const crossTeam = await handoff(name, { ...base, teamId: otherTeam })
    expect(crossTeam.status).toBe(404)
    expect(crossTeam.body.error.code).toBe('OF_GIT_DEPLOYMENT_NOT_FOUND')

    for (const commitSha of ['0123', COMMIT.toUpperCase(), 'g'.repeat(40)]) {
      const malformed = await handoff(name, { ...base, commitSha })
      expect(malformed.status, commitSha).toBe(400)
    }

    const badDockerfile = await handoff(name, { ...base, dockerfile: '../escape' })
    expect(badDockerfile.status).toBe(409)

    await pool.query(
      "update plane_container_uploads set expires_at=now()-interval '1 second' where upload_id=$1",
      [stored.body.data.uploadId]
    )
    const expired = await handoff(name, base)
    expect(expired.status).toBe(410)
    expect(expired.body.error.code).toBe('OF_BUILD_CONTEXT_EXPIRED')

    const disabledPut = await putContext(name, tarGz({ Dockerfile: 'FROM scratch\n' }), {
      target: disabledApp,
    })
    expect(disabledPut.status).toBe(409)
    expect(disabledPut.body.error.code).toBe('OF_IMAGE_BUILDS_DISABLED')

    const disabledHandoff = await handoff(name, base, { target: disabledApp })
    expect(disabledHandoff.status).toBe(409)
    expect(disabledHandoff.body.error.code).toBe('OF_IMAGE_BUILDS_DISABLED')

    const builds = await pool.query(
      `select count(*)::int as n from plane_image_builds b
        join plane_containers c on c.container_id=b.container_id
       where c.name=$1 and b.source_kind='github'`,
      [name]
    )
    expect(builds.rows[0].n).toBe(0)
  })

  it('applies team build quotas to github handoffs but still replays an admitted build', async () => {
    const name = 'git-quota'
    await createContainer(name)
    const quotaJob = await seedSourceJob(name, COMMIT)
    await resetSourceJob(quotaJob, 'PACKING')
    const stored = await putContext(name, tarGz({ Dockerfile: 'FROM scratch\n' }), {
      jobId: quotaJob,
    })
    await resetSourceJob(quotaJob, 'UPLOADING')
    const base = {
      jobId: quotaJob,
      teamId: team,
      cellId: cell,
      name,
      uploadId: stored.body.data.uploadId,
      commitSha: COMMIT,
      runnerId: RUNNER_ID,
    }
    const setConcurrency = async (value: number | null) => {
      const res = await call(app, 'PATCH', `/api/v1/teams/${team}`, {
        quotas: { buildConcurrency: value },
      })
      expect(res.status).toBe(200)
    }
    // Earlier cases leave queued builds on this team; admit the first one
    // explicitly, then close the team to new work.
    await setConcurrency(100)
    const first = await handoff(name, base)
    expect(first.status).toBe(202)

    await setConcurrency(0)
    try {
      // The same context and commit is the already-admitted build: replay it.
      const replay = await handoff(name, base)
      expect(replay.status).toBe(200)
      expect(replay.body.data.buildId).toBe(first.body.data.buildId)

      // A newer commit is new work and goes through quota admission, so the
      // queued build is not superseded when the team is over quota.
      const quotaJob2 = await seedSourceJob(name, COMMIT_2)
      const refused = await handoff(name, { ...base, jobId: quotaJob2, commitSha: COMMIT_2 })
      expect(refused.status).toBe(429)
      expect(refused.body.error.code).toBe('OF_BUILD_QUOTA_EXCEEDED')
      const queued = await pool.query('select status from plane_image_builds where build_id=$1', [
        first.body.data.buildId,
      ])
      expect(queued.rows[0].status).toBe('QUEUED')
    } finally {
      await setConcurrency(null)
    }
  })

  it('enforces the github source shape in the builds table', async () => {
    const name = 'git-shape'
    const created = await createContainer(name)
    const deploymentId = 'dep_' + randomBytes(10).toString('hex')
    const buildId = 'bld_' + randomBytes(12).toString('hex')
    const insert = (sourceCommit: string | null) =>
      pool.query(
        `insert into plane_image_builds
           (build_id, team_id, cell_id, container_id, deployment_id,
            strategy, strategy_version, dockerfile_path, build_args,
            source_kind, source_ref, source_commit, source_bytes, status)
         values ($1,$2,$3,$4,$5,'dockerfile','dockerfile-v1','Dockerfile','{}','github',$6,$7,1,'QUEUED')`,
        [
          buildId,
          team,
          cell,
          created.container.containerId,
          deploymentId,
          'a'.repeat(64),
          sourceCommit,
        ]
      )
    // deployment_id references the deployments table, so seed one first.
    await pool.query(
      `insert into plane_container_deployments
         (deployment_id, container_id, spec, cause, status, source, source_ref, source_commit)
       values ($1,$2,'{}'::jsonb,'DEPLOY','BUILDING','github',$3,$4)`,
      [deploymentId, created.container.containerId, 'a'.repeat(64), COMMIT]
    )
    await expect(insert(null)).rejects.toThrow()
    await insert(COMMIT)
    const row = await pool.query(
      'select source_kind, source_commit from plane_image_builds where build_id=$1',
      [buildId]
    )
    expect(row.rows[0]).toEqual({ source_kind: 'github', source_commit: COMMIT })
  })
})
