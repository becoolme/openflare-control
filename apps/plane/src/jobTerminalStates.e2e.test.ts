/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
/**
 * B5 fault injection: every plane-tracked job reaches a visible terminal
 * state. Faults are injected at the process boundary only:
 *
 *  - a runner "crashes" by simply never calling the plane again;
 *  - the plane "restarts" by dropping one createApp() instance and building
 *    a fresh one (plus the job sweeper) against the same database;
 *  - a cell is "offline" by never acknowledging its publication;
 *  - an edge render failure is the cell reporting REJECTED for its revision.
 *
 * Time travel is direct SQL on lease/expiry columns (the database clock is
 * the only clock these state machines read), the same technique the git
 * deployment suites use.
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { resolvePlaneSigningKey } from './signing.js'
import { testMetricsStore } from './metrics/testing.js'
import { BACKUP_HEARTBEAT_LEASE_MS, BACKUP_LEGACY_LEASE_MS } from './backupLeases.js'
import { startJobSweeper, sweepStuckJobs } from './jobSweeper.js'
import { createGitHubBindingTestDeps } from './gitProviders/githubBindingTesting.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'b5-fault-admin-token-0123456789abcdef'
const GIT_RUNNER = 'b5-fault-git-runner-token-0123456789abcdef0'
const BACKUP_RUNNER = 'b5-fault-backup-runner-token-0123456789ab'
const WEBHOOK_SECRET = 'b5-fault-webhook-secret-0123456789abcdef'
const SIGNING_SECRET = 'b5-fault-signing-secret-0123456789abcdef0123'
let installationCounter = 3_000_000_000 + (randomBytes(2).readUInt16BE(0) % 1000)

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('B5 job terminal-state guarantees (fault injection)', () => {
  let pool: Pool
  const githubBinding = createGitHubBindingTestDeps()

  function makePlane() {
    return createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: ADMIN,
      secrets: createSecretsCipher('b5-fault-secrets-cipher-key-0001'),
      signing: resolvePlaneSigningKey(SIGNING_SECRET),
      gitRunnerToken: GIT_RUNNER,
      gitRunnerLeaseMs: 60_000,
      githubWebhookSecret: WEBHOOK_SECRET,
      githubAppId: '123456',
      backupToken: BACKUP_RUNNER,
      gitBinding: githubBinding.deps,
    })
  }

  let plane: ReturnType<typeof makePlane>

  async function call(
    method: string,
    path: string,
    body?: unknown,
    target: ReturnType<typeof makePlane> = plane
  ): Promise<{ status: number; body: any }> {
    const token = path.startsWith('/api/internal/git-deploy')
      ? GIT_RUNNER
      : path.startsWith('/api/internal/backup')
        ? BACKUP_RUNNER
        : ADMIN
    const res = await target.request(path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    plane = makePlane()
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('delete from plane_git_webhook_deliveries')
    await pool.query('delete from plane_git_commit_statuses')
    await pool.query('delete from plane_git_deployment_events')
    await pool.query('delete from plane_git_deployments')
    await pool.query('delete from plane_git_repositories')
    await pool.query('delete from plane_github_installations')
    await pool.query('delete from plane_backup_jobs')
  })

  // -------------------------------------------------------------------------
  // Git build deployments
  // -------------------------------------------------------------------------

  async function gitFixture() {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const cell = `b5${suffix}`
    const team = `b5t${suffix}`
    const worker = `b5w${suffix}`
    const installationId = String(installationCounter++)
    const owner = 'OpenFlare-Test'
    const repo = `repo-${suffix}`
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [cell])
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [team, 'B5'])
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [`${team}:${worker}`, team, cell, worker]
    )
    const installation = await call('PUT', `/api/v1/git-deploy/installations/${installationId}`, {
      appId: '123456',
      accountLogin: 'openflare-test',
      accountType: 'Organization',
      privateKeySecretRef: 'env-file:GITHUB_APP_PRIVATE_KEY_FILE',
      webhookSecretRef: 'env-file:GITHUB_WEBHOOK_SECRET_FILE',
    })
    expect([200, 201]).toContain(installation.status)
    const binding = await call(
      'PUT',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/git-deploy/binding`,
      { installationId, repositoryOwner: owner, repositoryName: repo, branch: 'main' }
    )
    expect(binding.status).toBe(201)
    return { cell, team, worker, workerId: `${team}:${worker}`, installationId, owner, repo }
  }

  async function pushCommit(fixture: Awaited<ReturnType<typeof gitFixture>>): Promise<string> {
    const sha = randomBytes(20).toString('hex')
    const raw = JSON.stringify({
      ref: 'refs/heads/main',
      before: randomBytes(20).toString('hex'),
      after: sha,
      repository: {
        name: fixture.repo,
        full_name: `${fixture.owner}/${fixture.repo}`,
        owner: { login: fixture.owner },
      },
      installation: { id: Number(fixture.installationId) },
      sender: { login: 'octocat' },
      head_commit: { id: sha },
    })
    const res = await plane.request('/api/integrations/github/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-delivery': `delivery-${randomUUID()}`,
        'x-github-event': 'push',
        'x-hub-signature-256': `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex')}`,
      },
      body: raw,
    })
    const body = await res.json()
    expect(res.status).toBe(202)
    return body.data.deploymentId as string
  }

  async function gitRow(deploymentId: string) {
    return (
      await pool.query('select * from plane_git_deployments where deployment_id=$1', [deploymentId])
    ).rows[0]
  }

  async function gitEvents(deploymentId: string) {
    return (
      await pool.query(
        'select * from plane_git_deployment_events where deployment_id=$1 order by event_id',
        [deploymentId]
      )
    ).rows
  }

  /** Fault: the runner holding the lease dies — its lease lapses on the DB clock. */
  async function killGitRunner(deploymentId: string) {
    await pool.query(
      `update plane_git_deployments set lease_expires_at=now() - interval '1 second'
        where deployment_id=$1`,
      [deploymentId]
    )
  }

  it('git: crashed runner in a local phase is reclaimed by the sweeper alone, and its late reports are fenced', async () => {
    const fixture = await gitFixture()
    const deploymentId = await pushCommit(fixture)
    const claim = await call('POST', '/api/internal/git-deploy/jobs/claim', { runnerId: 'dead' })
    expect(claim.body.data.job.deploymentId).toBe(deploymentId)
    expect(
      (
        await call('POST', `/api/internal/git-deploy/jobs/${deploymentId}/state`, {
          runnerId: 'dead',
          state: 'BUILDING',
        })
      ).status
    ).toBe(200)

    await killGitRunner(deploymentId)
    // No other runner ever polls: before the sweeper existed this row stayed
    // BUILDING forever. The plane-side sweep alone must resolve it.
    const swept = await sweepStuckJobs(pool)
    expect(swept.git.requeuedDeploymentIds).toEqual([deploymentId])
    const requeued = await gitRow(deploymentId)
    expect(requeued.status).toBe('QUEUED')
    expect(requeued.runner_id).toBeNull()
    expect((await gitEvents(deploymentId)).at(-1)).toMatchObject({
      state: 'QUEUED',
      step: 'lease-expired',
    })

    // Fencing: every late write from the dead lease is rejected and leaves
    // the recovered state untouched.
    for (const [path, body] of [
      ['heartbeat', { runnerId: 'dead' }],
      ['state', { runnerId: 'dead', state: 'UPLOADING' }],
      ['fail', { runnerId: 'dead', errorCode: 'BUILD_FAILED', errorMessage: 'late' }],
      [
        'complete',
        {
          runnerId: 'dead',
          versionId: 'late-version',
          artifactDigest: 'a'.repeat(64),
          planeRevision: 1,
        },
      ],
    ] as const) {
      const late = await call('POST', `/api/internal/git-deploy/jobs/${deploymentId}/${path}`, body)
      expect(late.status, `late ${path}`).toBe(409)
    }
    expect((await gitRow(deploymentId)).status).toBe('QUEUED')
  })

  it('git: a runner that crashes on every attempt ends FAILED after the claim budget, never running forever', async () => {
    const fixture = await gitFixture()
    const deploymentId = await pushCommit(fixture)
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const claim = await call('POST', '/api/internal/git-deploy/jobs/claim', {
        runnerId: `crashy-${attempt}`,
      })
      expect(claim.body.data.job?.deploymentId).toBe(deploymentId)
      await killGitRunner(deploymentId)
      await sweepStuckJobs(pool)
    }
    const row = await gitRow(deploymentId)
    expect(row.status).toBe('FAILED')
    expect(row.error_code).toBe('RUNNER_LEASE_EXPIRED')
    expect(row.error_message).toContain('maximum claim attempts')
    expect(row.finished_at).not.toBeNull()
    const late = await call('POST', `/api/internal/git-deploy/jobs/${deploymentId}/fail`, {
      runnerId: 'crashy-3',
      errorCode: 'BUILD_FAILED',
      errorMessage: 'late',
    })
    expect(late.status).toBe(409)
    expect((await gitRow(deploymentId)).error_code).toBe('RUNNER_LEASE_EXPIRED')
  })

  it('git: crashed runner after an externally visible phase is FAILED with a reason by the sweeper', async () => {
    const fixture = await gitFixture()
    const deploymentId = await pushCommit(fixture)
    await call('POST', '/api/internal/git-deploy/jobs/claim', { runnerId: 'dead' })
    for (const state of ['BUILDING', 'UPLOADING'] as const) {
      await call('POST', `/api/internal/git-deploy/jobs/${deploymentId}/state`, {
        runnerId: 'dead',
        state,
      })
    }
    await killGitRunner(deploymentId)
    const swept = await sweepStuckJobs(pool)
    expect(swept.git.failedDeploymentIds).toEqual([deploymentId])
    const row = await gitRow(deploymentId)
    expect(row).toMatchObject({ status: 'FAILED', error_code: 'RUNNER_LEASE_EXPIRED' })
    expect(row.error_message).toContain('externally visible')
    // The terminal state is what the operator read API shows.
    const listed = await call(
      'GET',
      `/api/v1/cells/${fixture.cell}/teams/${fixture.team}/workers/${fixture.worker}/git-deploy/jobs/${deploymentId}`
    )
    expect(listed.status).toBe(200)
    expect(listed.body.data.job).toMatchObject({
      status: 'FAILED',
      errorCode: 'RUNNER_LEASE_EXPIRED',
    })
  })

  it('git: a plane restart mid-job recovers the in-flight deployment on startup', async () => {
    const fixture = await gitFixture()
    const deploymentId = await pushCommit(fixture)
    await call('POST', '/api/internal/git-deploy/jobs/claim', { runnerId: 'pre-restart' })
    await call('POST', `/api/internal/git-deploy/jobs/${deploymentId}/state`, {
      runnerId: 'pre-restart',
      state: 'BUILDING',
    })
    // The plane process dies (old app instance dropped); while it is down the
    // runner's lease lapses because nobody can accept its heartbeats.
    await killGitRunner(deploymentId)
    const restarted = makePlane()
    const sweeper = startJobSweeper({ pool, intervalMs: 0, log: () => {} })
    try {
      await sweeper.firstSweep
    } finally {
      sweeper.stop()
    }
    expect((await gitRow(deploymentId)).status).toBe('QUEUED')
    // The restarted plane serves the recovered job to a fresh runner.
    const claim = await call(
      'POST',
      '/api/internal/git-deploy/jobs/claim',
      { runnerId: 'post-restart' },
      restarted
    )
    expect(claim.body.data.job).toMatchObject({ deploymentId, attemptCount: 2 })
  })

  // -------------------------------------------------------------------------
  // Backups
  // -------------------------------------------------------------------------

  async function backupRow(id: string) {
    return (await pool.query('select * from plane_backup_jobs where id=$1', [id])).rows[0]
  }

  async function startBackup(): Promise<string> {
    const created = await call('POST', '/api/v1/backups', { kind: 'manual' })
    expect(created.status).toBe(201)
    const claimed = await call('POST', '/api/internal/backup/jobs/claim', { heartbeat: true })
    expect(claimed.body.data.job.id).toBe(created.body.data.id)
    return created.body.data.id
  }

  /** Fault: the backup runner dies mid-pg_dump — no more heartbeats arrive. */
  async function killBackupRunner(id: string) {
    await pool.query(
      `update plane_backup_jobs set lease_expires_at=now() - interval '1 second' where id=$1`,
      [id]
    )
  }

  it('backup: heartbeat-capable claims get a short lease that heartbeats extend', async () => {
    const id = await startBackup()
    const claimed = await backupRow(id)
    const leaseMs = Date.parse(claimed.lease_expires_at) - Date.parse(claimed.started_at)
    expect(leaseMs).toBeGreaterThan(BACKUP_HEARTBEAT_LEASE_MS - 5_000)
    expect(leaseMs).toBeLessThanOrEqual(BACKUP_HEARTBEAT_LEASE_MS + 5_000)
    await pool.query(
      `update plane_backup_jobs set lease_expires_at=now() + interval '1 second' where id=$1`,
      [id]
    )
    const beat = await call('POST', `/api/internal/backup/jobs/${id}/heartbeat`)
    expect(beat.status).toBe(200)
    const extended = await backupRow(id)
    expect(Date.parse(extended.lease_expires_at) - Date.now()).toBeGreaterThan(
      BACKUP_HEARTBEAT_LEASE_MS - 60_000
    )
    expect(extended.heartbeat_at).not.toBeNull()
  })

  it('backup: a legacy claim without heartbeats keeps a long compatibility lease', async () => {
    await call('POST', '/api/v1/backups', { kind: 'manual' })
    const claimed = await call('POST', '/api/internal/backup/jobs/claim')
    const row = await backupRow(claimed.body.data.job.id)
    const leaseMs = Date.parse(row.lease_expires_at) - Date.parse(row.started_at)
    expect(leaseMs).toBeGreaterThan(BACKUP_LEGACY_LEASE_MS - 5_000)
  })

  it('backup: crashed runner mid-job is failed with a reason and its late complete is fenced', async () => {
    const id = await startBackup()
    await killBackupRunner(id)
    // Before the fix this row stayed 'running' forever and every later
    // enqueue answered 409 OF_BACKUP_BUSY.
    const swept = await sweepStuckJobs(pool)
    expect(swept.backups.failedJobIds).toEqual([id])
    const failed = await backupRow(id)
    expect(failed.status).toBe('failed')
    expect(failed.finished_at).not.toBeNull()
    expect(failed.error).toMatch(/heartbeat/i)

    const late = await call('POST', `/api/internal/backup/jobs/${id}/complete`, {
      outcome: 'done',
      artifact: {
        file: `openflare-backup-${id}.tar.gz`,
        bytes: 10,
        sha256: 'a'.repeat(64),
      },
    })
    expect(late.status).toBe(404)
    expect(late.body.error.code).toBe('OF_BACKUP_JOB_NOT_RUNNING')
    const after = await backupRow(id)
    expect(after.status).toBe('failed')
    expect(after.artifact_file).toBeNull()
    const beat = await call('POST', `/api/internal/backup/jobs/${id}/heartbeat`)
    expect(beat.status).toBe(404)

    // The operator surface shows the reason and the queue is usable again.
    const shown = await call('GET', `/api/v1/backups/${id}`)
    expect(shown.body.data.backup ?? shown.body.data).toMatchObject({ status: 'failed' })
    expect((await call('POST', '/api/v1/backups', { kind: 'manual' })).status).toBe(201)
  })

  it('backup: an expired lease is fenced at complete even before any sweep ran', async () => {
    const id = await startBackup()
    await killBackupRunner(id)
    const late = await call('POST', `/api/internal/backup/jobs/${id}/complete`, {
      outcome: 'failed',
      error: 'late failure',
    })
    expect(late.status).toBe(404)
    expect((await backupRow(id)).error).toMatch(/heartbeat/i)
  })

  it('backup: enqueue reaps a dead job instead of answering busy forever', async () => {
    const id = await startBackup()
    expect((await call('POST', '/api/v1/backups', { kind: 'manual' })).status).toBe(409)
    expect((await call('POST', '/api/internal/backup/jobs', { kind: 'scheduled' })).status).toBe(
      409
    )
    await killBackupRunner(id)
    expect((await call('POST', '/api/internal/backup/jobs', { kind: 'scheduled' })).status).toBe(
      201
    )
    expect((await backupRow(id)).status).toBe('failed')
  })

  it('backup: a job no runner ever claims does not stay pending forever', async () => {
    const created = await call('POST', '/api/v1/backups', { kind: 'manual' })
    const id = created.body.data.id
    expect((await sweepStuckJobs(pool)).backups.failedJobIds).toEqual([])
    await pool.query(
      `update plane_backup_jobs set requested_at=now() - interval '25 hours' where id=$1`,
      [id]
    )
    expect((await sweepStuckJobs(pool)).backups.failedJobIds).toEqual([id])
    const row = await backupRow(id)
    expect(row.status).toBe('failed')
    expect(row.error).toMatch(/no backup runner claimed/i)
  })

  it('backup: a plane restart mid-job resolves the orphaned job on startup', async () => {
    const id = await startBackup()
    await killBackupRunner(id)
    makePlane()
    const sweeper = startJobSweeper({ pool, intervalMs: 0, log: () => {} })
    try {
      await sweeper.firstSweep
    } finally {
      sweeper.stop()
    }
    expect((await backupRow(id)).status).toBe('failed')
  })

  // -------------------------------------------------------------------------
  // Publications (worker deploys reaching a cell)
  // -------------------------------------------------------------------------

  async function publishToCell(): Promise<{ cell: string; revision: number }> {
    const cell = `b5p${randomUUID().replaceAll('-', '').slice(0, 12)}`
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    const published = await call('POST', `/api/v1/cells/${cell}/publish`, { cause: 'DEPLOY' })
    expect(published.status).toBe(201)
    return { cell, revision: published.body.data.revision }
  }

  async function publicationVia(cell: string, revision: number) {
    const res = await call('GET', `/api/v1/cells/${cell}/publications/${revision}`)
    expect(res.status).toBe(200)
    return res.body.data.publication
  }

  it('cell offline: a deploy waits visibly as PENDING, then ends EXPIRED with a reason', async () => {
    const { cell, revision } = await publishToCell()
    // The cell never polls. Within the signature lifetime the deploy is
    // explicitly waiting for the cell, with its deadline surfaced.
    await sweepStuckJobs(pool)
    const waiting = await publicationVia(cell, revision)
    expect(waiting.ackStatus).toBe('PENDING')
    expect(Date.parse(waiting.expiresAt)).toBeGreaterThan(Date.now())

    // Past the deadline the envelope can never be applied (cells reject
    // expired desired state), so the deploy must not look in-flight forever.
    await pool.query(
      `update plane_publications set expires_at=now() - interval '1 second'
        where cell_id=$1 and revision=$2`,
      [cell, revision]
    )
    const swept = await sweepStuckJobs(pool)
    expect(swept.publications.expired).toBeGreaterThanOrEqual(1)
    const expired = await publicationVia(cell, revision)
    expect(expired.ackStatus).toBe('EXPIRED')
    expect(expired.ackReason).toMatch(/did not acknowledge/i)
    const history = await call('GET', `/api/v1/cells/${cell}/publications`)
    expect(history.body.data.publications[0]).toMatchObject({
      revision,
      ackStatus: 'EXPIRED',
    })
  })

  it('cell offline: a late genuine ack still overrides the plane-side timeout', async () => {
    const { cell, revision } = await publishToCell()
    await pool.query(
      `update plane_publications set expires_at=now() - interval '1 second'
        where cell_id=$1 and revision=$2`,
      [cell, revision]
    )
    await sweepStuckJobs(pool)
    const store = createPlaneStore(pool)
    const pub = await store.findPublication(cell, revision)
    expect(pub?.ackStatus).toBe('EXPIRED')
    const written = await store.recordPublicationAck(cell, revision, {
      status: 'APPLIED',
      ackedAt: new Date(),
      envelopeDigest: pub!.envelopeDigest,
    })
    expect(written).toBe('written')
    expect((await publicationVia(cell, revision)).ackStatus).toBe('APPLIED')
  })

  it('cell online but busy: a skipped older revision ends SUPERSEDED, not falsely EXPIRED', async () => {
    const { cell, revision: older } = await publishToCell()
    const newer = await call('POST', `/api/v1/cells/${cell}/publish`, { cause: 'DEPLOY' })
    expect(newer.status).toBe(201)
    const store = createPlaneStore(pool)
    const latest = await store.findPublication(cell, newer.body.data.revision)
    await store.recordPublicationAck(cell, newer.body.data.revision, {
      status: 'APPLIED',
      ackedAt: new Date(),
      envelopeDigest: latest!.envelopeDigest,
    })
    await pool.query(
      `update plane_publications set expires_at=now() - interval '1 second'
        where cell_id=$1 and revision=$2`,
      [cell, older]
    )
    const swept = await sweepStuckJobs(pool)
    expect(swept.publications.superseded).toBeGreaterThanOrEqual(1)
    const shown = await publicationVia(cell, older)
    expect(shown.ackStatus).toBe('SUPERSEDED')
    expect(shown.ackReason).toContain(`revision ${newer.body.data.revision}`)
  })

  it('edge render failure: a cell rejecting its revision is a visible terminal failure the sweeper never rewrites', async () => {
    const { cell, revision } = await publishToCell()
    const store = createPlaneStore(pool)
    const pub = await store.findPublication(cell, revision)
    expect(
      await store.recordPublicationAck(cell, revision, {
        status: 'REJECTED',
        ackedAt: new Date(),
        envelopeDigest: pub!.envelopeDigest,
        reason: 'workerd config render failed: unknown binding type',
      })
    ).toBe('written')
    await pool.query(
      `update plane_publications set expires_at=now() - interval '1 second'
        where cell_id=$1 and revision=$2`,
      [cell, revision]
    )
    await sweepStuckJobs(pool)
    const shown = await publicationVia(cell, revision)
    expect(shown.ackStatus).toBe('REJECTED')
    expect(shown.ackReason).toContain('render failed')
  })
})
