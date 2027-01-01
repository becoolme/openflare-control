/* eslint-disable @typescript-eslint/no-explicit-any -- JSON route assertions */
/**
 * Job-bound installation-token minting.
 *
 * A runner credential alone is not authority to mint a GitHub App token for an
 * arbitrary installation or repository. These tests pin the job scope checks:
 * the requested repository must match a job that is still claimed by the
 * calling runner, under a live lease, for the requested installation.
 */
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'installation-token-admin-token'
const RUNNER_TOKEN = 'installation-token-runner-token-0123456789abcdef'
const secrets = createSecretsCipher('installation-token-secrets-key-0001')
const suffix = randomBytes(4).toString('hex')
const APP_ID = String(4_100_000_000 + (randomBytes(2).readUInt16BE(0) % 100_000))
const INSTALLATION_ID = String(4_200_000_000 + (randomBytes(2).readUInt16BE(0) % 100_000))
const OTHER_INSTALLATION_ID = String(Number(INSTALLATION_ID) + 1)
const CELL = `itk${suffix}`
const TEAM = `itt${suffix}`
const WORKER = `itw${suffix}`
const WORKER_ID = `${TEAM}:${WORKER}`
const REPO = `repo-${suffix}`
const OTHER_REPO = `other-${suffix}`
const RUNNER_ID = 'installation-token-runner'

function rsaKeyPair(): string {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  }).privateKey
}

class MemoryBundles implements BundleStore {
  async put(_key: string, body: Uint8Array) {
    return { key: 'b/' + createHash('sha256').update(body).digest('hex'), sha256: '' }
  }
  async get() {
    return null
  }
}

maybe('job-bound GitHub installation tokens', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const privateKey = rsaKeyPair()
  const auth = { authorization: `Bearer ${TOKEN}` }
  const json = { ...auth, 'content-type': 'application/json' }
  const runnerJson = {
    authorization: `Bearer ${RUNNER_TOKEN}`,
    'content-type': 'application/json',
  }
  const calls: Array<{ method: string; path: string; body: any }> = []

  async function githubStub(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const requestUrl = new URL(String(input))
    const method = init?.method ?? 'GET'
    const bodyText = typeof init?.body === 'string' ? init.body : null
    calls.push({
      method,
      path: requestUrl.pathname,
      body: bodyText ? JSON.parse(bodyText) : null,
    })
    if (
      requestUrl.pathname === `/app/installations/${INSTALLATION_ID}/access_tokens` &&
      method === 'POST'
    ) {
      return Response.json({
        token: 'ghs_installation_token_value',
        expires_at: '2030-01-01T00:00:00Z',
      })
    }
    return new Response(null, { status: 404 })
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [CELL])
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [
      TEAM,
      'Installation Token',
    ])
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [WORKER_ID, TEAM, CELL, WORKER]
    )
    await pool.query(
      `insert into plane_github_apps
         (app_id, slug, owner_login, owner_type, credential_source, status,
          private_key_enc, webhook_secret_enc)
       values ($1,'installation-token-app','octo-org','Organization','CONNECTED','ACTIVE',$2,$3)`,
      [
        APP_ID,
        secrets.encrypt(privateKey, secretContexts.githubAppPrivateKey(APP_ID)),
        secrets.encrypt(
          'installation-token-webhook',
          secretContexts.githubAppWebhookSecret(APP_ID)
        ),
      ]
    )
    await pool.query(
      `insert into plane_github_installations
         (installation_id, app_id, account_login, account_type, status,
          private_key_secret_ref, webhook_secret_ref)
       values ($1,$2,'octo-org','Organization','ACTIVE',null,null)`,
      [INSTALLATION_ID, APP_ID]
    )
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      gitRunnerToken: RUNNER_TOKEN,
      secrets,
      githubAppApi: { fetchImpl: githubStub },
    })
  })

  afterAll(async () => {
    const installations = [INSTALLATION_ID, OTHER_INSTALLATION_ID]
    await pool.query('delete from plane_git_commit_statuses where installation_id = any($1)', [
      installations,
    ])
    await pool.query('delete from plane_git_deployments where installation_id = any($1)', [
      installations,
    ])
    await pool.query('delete from plane_github_installations where installation_id = any($1)', [
      installations,
    ])
    await pool.query('delete from plane_github_apps where app_id=$1', [APP_ID])
    await pool.query('delete from plane_workers where id=$1', [WORKER_ID])
    await pool.query('delete from plane_teams where team_id=$1', [TEAM])
    await pool.query('delete from plane_cells where cell_id=$1', [CELL])
    await pool.end()
  })

  beforeEach(async () => {
    calls.length = 0
    await pool.query('delete from plane_git_commit_statuses where installation_id = any($1)', [
      [INSTALLATION_ID, OTHER_INSTALLATION_ID],
    ])
    await pool.query('delete from plane_git_deployments where installation_id = any($1)', [
      [INSTALLATION_ID, OTHER_INSTALLATION_ID],
    ])
  })

  async function api(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = json
  ) {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return {
      status: res.status,
      body: text ? JSON.parse(text) : null,
    }
  }

  async function insertJob(
    overrides: {
      installationId?: string
      repoName?: string
      runnerId?: string | null
      status?: string
      leaseExpired?: boolean
      provider?: string
    } = {}
  ): Promise<string> {
    const deploymentId = 'gd' + randomBytes(12).toString('hex')
    await pool.query(
      `insert into plane_git_deployments
         (deployment_id, delivery_id, provider, installation_id, team_id, cell_id,
          worker_id, worker_name, repo_owner, repo_name, branch, ref, commit_sha,
          status, runner_id, lease_expires_at, attempt_count)
       values ($1,$2,$3,$4,$5,$6,$7,$8,'octo-org',$9,'main','refs/heads/main',$10,
               $11,$12,$13,1)`,
      [
        deploymentId,
        `delivery-${deploymentId}`,
        overrides.provider ?? 'github',
        overrides.installationId ?? INSTALLATION_ID,
        TEAM,
        CELL,
        WORKER_ID,
        WORKER,
        overrides.repoName ?? REPO,
        randomBytes(20).toString('hex'),
        overrides.status ?? 'CLONING',
        overrides.runnerId === undefined ? RUNNER_ID : overrides.runnerId,
        overrides.leaseExpired ? new Date(Date.now() - 60_000) : new Date(Date.now() + 600_000),
      ]
    )
    return deploymentId
  }

  function mint(body: Record<string, unknown>) {
    return api(
      'POST',
      `/api/internal/git-deploy/installations/${INSTALLATION_ID}/token`,
      body,
      runnerJson
    )
  }

  async function auditEvents(id: string, key: 'jobId' | 'statusId' = 'jobId') {
    const result = await pool.query(
      `select outcome, action, details from plane_audit_events
        where action='git_deploy.installation_token' and details->>$2=$1
        order by id desc`,
      [id, key]
    )
    return result.rows
  }

  async function insertStatusDelivery(
    overrides: {
      deploymentId?: string | null
      repoName?: string
      runnerId?: string | null
      status?: string
      leaseExpired?: boolean
    } = {}
  ): Promise<string> {
    const statusId = 'cs' + randomBytes(12).toString('hex')
    await pool.query(
      `insert into plane_git_commit_statuses
         (status_id, external_id, provider, deployment_id, team_id, repo_owner, repo_name,
          commit_sha, context, state, description, installation_id, payload_digest,
          status, runner_id, lease_expires_at, attempts)
       values ($1,$2,'github',$3,$4,'octo-org',$5,$6,'openflare/git-deploy','success',
               'deployment succeeded',$7,$8,$9,$10,$11,1)`,
      [
        statusId,
        randomBytes(32).toString('hex'),
        overrides.deploymentId ?? null,
        TEAM,
        overrides.repoName ?? REPO,
        randomBytes(20).toString('hex'),
        INSTALLATION_ID,
        randomBytes(32).toString('hex'),
        overrides.status ?? 'sending',
        overrides.runnerId === undefined ? RUNNER_ID : overrides.runnerId,
        overrides.leaseExpired ? new Date(Date.now() - 60_000) : new Date(Date.now() + 600_000),
      ]
    )
    return statusId
  }

  it('mints a repository-scoped token for a live job claimed by the calling runner', async () => {
    const jobId = await insertJob()
    const response = await mint({ jobId, runnerId: RUNNER_ID, repositoryName: REPO })
    expect(response.status, JSON.stringify(response.body)).toBe(200)
    expect(response.body.data).toEqual({
      token: 'ghs_installation_token_value',
      expiresAt: '2030-01-01T00:00:00Z',
    })
    expect(calls).toEqual([
      {
        method: 'POST',
        path: `/app/installations/${INSTALLATION_ID}/access_tokens`,
        body: {
          repositories: [REPO],
          permissions: { contents: 'read', statuses: 'write' },
        },
      },
    ])
    expect(await auditEvents(jobId)).toMatchObject([{ outcome: 'success' }])
  })

  it('refuses and logs a repository outside the claimed job', async () => {
    const jobId = await insertJob()
    const response = await mint({ jobId, runnerId: RUNNER_ID, repositoryName: OTHER_REPO })
    expect(response.status).toBe(403)
    expect(response.body.error.code).toBe('OF_GIT_INSTALLATION_TOKEN_SCOPE_MISMATCH')
    expect(calls).toEqual([])
    expect(await auditEvents(jobId)).toMatchObject([
      {
        outcome: 'denied',
        details: {
          reason: 'SCOPE_MISMATCH',
          repositoryName: OTHER_REPO,
          jobRepositoryName: REPO,
        },
      },
    ])
  })

  it('refuses and logs a job for another installation', async () => {
    await pool.query(
      `insert into plane_github_installations
         (installation_id, app_id, account_login, account_type, status,
          private_key_secret_ref, webhook_secret_ref)
       values ($1,$2,'octo-org','Organization','ACTIVE',null,null)`,
      [OTHER_INSTALLATION_ID, APP_ID]
    )
    try {
      const jobId = await insertJob({ installationId: OTHER_INSTALLATION_ID })
      const response = await mint({ jobId, runnerId: RUNNER_ID, repositoryName: REPO })
      expect(response.status).toBe(403)
      expect(response.body.error.code).toBe('OF_GIT_INSTALLATION_TOKEN_SCOPE_MISMATCH')
      expect(calls).toEqual([])
      expect(await auditEvents(jobId)).toMatchObject([
        {
          outcome: 'denied',
          details: {
            reason: 'SCOPE_MISMATCH',
            jobInstallationId: OTHER_INSTALLATION_ID,
          },
        },
      ])
    } finally {
      await pool.query('delete from plane_git_deployments where installation_id=$1', [
        OTHER_INSTALLATION_ID,
      ])
      await pool.query('delete from plane_github_installations where installation_id=$1', [
        OTHER_INSTALLATION_ID,
      ])
    }
  })

  it('refuses an installation the job does not target even when it is unknown', async () => {
    const jobId = await insertJob()
    const missingInstallation = String(Number(INSTALLATION_ID) + 10)
    const response = await api(
      'POST',
      `/api/internal/git-deploy/installations/${missingInstallation}/token`,
      { jobId, runnerId: RUNNER_ID, repositoryName: REPO },
      runnerJson
    )
    expect(response.status).toBe(403)
    expect(response.body.error.code).toBe('OF_GIT_INSTALLATION_TOKEN_SCOPE_MISMATCH')
    expect(calls).toEqual([])
    expect(await auditEvents(jobId)).toMatchObject([
      {
        outcome: 'denied',
        details: {
          reason: 'SCOPE_MISMATCH',
          jobInstallationId: INSTALLATION_ID,
        },
      },
    ])
  })

  it('refuses a job claimed by a different runner', async () => {
    const jobId = await insertJob({ runnerId: 'another-runner' })
    const response = await mint({ jobId, runnerId: RUNNER_ID, repositoryName: REPO })
    expect(response.status).toBe(403)
    expect(response.body.error.code).toBe('OF_GIT_DEPLOYMENT_RUNNER_MISMATCH')
    expect(calls).toEqual([])
    expect(await auditEvents(jobId)).toMatchObject([
      { outcome: 'denied', details: { reason: 'RUNNER_MISMATCH' } },
    ])
  })

  it('refuses a terminal job and a job outside a live lease', async () => {
    const terminalJob = await insertJob({ status: 'SUCCEEDED' })
    const terminal = await mint({
      jobId: terminalJob,
      runnerId: RUNNER_ID,
      repositoryName: REPO,
    })
    expect(terminal.status).toBe(403)
    expect(terminal.body.error.code).toBe('OF_GIT_DEPLOYMENT_NOT_RUNNING')

    const expiredJob = await insertJob({ leaseExpired: true })
    const expired = await mint({ jobId: expiredJob, runnerId: RUNNER_ID, repositoryName: REPO })
    expect(expired.status).toBe(403)
    expect(expired.body.error.code).toBe('OF_GIT_DEPLOYMENT_NOT_RUNNING')
    expect(calls).toEqual([])
  })

  it('requires the job id and a runner identity', async () => {
    const noJob = await mint({ runnerId: RUNNER_ID, repositoryName: REPO })
    expect(noJob.status).toBe(400)
    const noRunner = await mint({
      jobId: await insertJob(),
      repositoryName: REPO,
    })
    expect(noRunner.status).toBe(400)
    expect(calls).toEqual([])
  })

  it('mints a token for a commit-status delivery after its job is terminal', async () => {
    // Final statuses are sent after the job finished, possibly by a runner
    // that never held the job, so the claimed delivery is the scope.
    const jobId = await insertJob({ status: 'SUCCEEDED', runnerId: 'another-runner' })
    const statusId = await insertStatusDelivery({ deploymentId: jobId })
    const response = await mint({ statusId, runnerId: RUNNER_ID, repositoryName: REPO })
    expect(response.status, JSON.stringify(response.body)).toBe(200)
    expect(response.body.data.token).toBe('ghs_installation_token_value')
    expect(calls).toHaveLength(1)
    expect(await auditEvents(statusId, 'statusId')).toMatchObject([{ outcome: 'success' }])
  })

  it('refuses a commit-status delivery outside its claim, scope or lease', async () => {
    const otherRunner = await insertStatusDelivery({ runnerId: 'another-runner' })
    const byOther = await mint({
      statusId: otherRunner,
      runnerId: RUNNER_ID,
      repositoryName: REPO,
    })
    expect(byOther.status).toBe(403)
    expect(byOther.body.error.code).toBe('OF_GIT_STATUS_RUNNER_MISMATCH')

    const scoped = await insertStatusDelivery()
    const otherRepo = await mint({
      statusId: scoped,
      runnerId: RUNNER_ID,
      repositoryName: OTHER_REPO,
    })
    expect(otherRepo.status).toBe(403)
    expect(otherRepo.body.error.code).toBe('OF_GIT_INSTALLATION_TOKEN_SCOPE_MISMATCH')
    expect(await auditEvents(scoped, 'statusId')).toMatchObject([
      { outcome: 'denied', details: { reason: 'SCOPE_MISMATCH', jobRepositoryName: REPO } },
    ])

    for (const overrides of [
      { status: 'delivered' },
      { status: 'pending' },
      { leaseExpired: true },
    ]) {
      const statusId = await insertStatusDelivery(overrides)
      const refused = await mint({ statusId, runnerId: RUNNER_ID, repositoryName: REPO })
      expect(refused.status, JSON.stringify(overrides)).toBe(403)
      expect(refused.body.error.code).toBe('OF_GIT_STATUS_NOT_SENDING')
    }

    const unknown = await mint({
      statusId: 'cs' + '0'.repeat(24),
      runnerId: RUNNER_ID,
      repositoryName: REPO,
    })
    expect(unknown.status).toBe(403)
    expect(unknown.body.error.code).toBe('OF_GIT_STATUS_NOT_FOUND')
    expect(calls).toEqual([])
  })

  it('requires exactly one of a job id or a delivery id', async () => {
    const both = await mint({
      jobId: await insertJob(),
      statusId: await insertStatusDelivery(),
      runnerId: RUNNER_ID,
      repositoryName: REPO,
    })
    expect(both.status).toBe(400)
    expect(calls).toEqual([])
  })

  it('refuses an unknown job id without revealing whether it existed', async () => {
    const response = await mint({
      jobId: 'gd' + '0'.repeat(24),
      runnerId: RUNNER_ID,
      repositoryName: REPO,
    })
    expect(response.status).toBe(403)
    expect(response.body.error.code).toBe('OF_GIT_DEPLOYMENT_NOT_FOUND')
    expect(calls).toEqual([])
  })
})
