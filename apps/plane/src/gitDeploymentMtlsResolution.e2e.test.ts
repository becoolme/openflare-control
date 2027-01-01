/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
/**
 * Postgres-backed integration coverage for the scoped trusted-runner logical
 * resource resolution of mTLS certificate bindings. Certificates are
 * team-scoped credential material: resolution must reference an existing
 * certificate of the deploying team, must never create one (private keys can
 * never cross this API) and must answer the reference only — never chain or
 * key material. Kept out of gitDeploymentResources.e2e.test.ts because that
 * file sits at the file-size budget; the scaffolding mirrors it.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { resolvePlaneSigningKey } from './signing.js'
import { MemoryAssetStore } from './assetStore.js'
import { testMetricsStore } from './metrics/testing.js'

const acmeFixture = JSON.parse(
  await readFile(new URL('./fixtures/acme/acme-v3.json', import.meta.url), 'utf8')
) as { le: { Certificates: { certificate?: string; key?: string }[] } }
const mtlsMaterial = (index: number) => ({
  certificatePem: Buffer.from(acmeFixture.le.Certificates[index]!.certificate!, 'base64').toString(
    'utf8'
  ),
  privateKeyPem: Buffer.from(acmeFixture.le.Certificates[index]!.key!, 'base64').toString('utf8'),
})

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'mtls-resolve-plane-admin-token'
const RUNNER_TOKEN = 'mtls-resolve-scoped-runner-token-0123456789abcdef'
const RUNNER_ID = 'mtls-resolve-runner-test-1'
const cipher = createSecretsCipher('mtls-resolve-secrets-cipher-key-0001')
const id26 = () => randomBytes(16).toString('hex').slice(0, 26)
const commitSha = () => randomBytes(20).toString('hex')

let installationCounter = 5_000_000_000 + (randomBytes(2).readUInt16BE(0) % 1000)

maybe('trusted-runner mTLS certificate resolution', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const adminJson = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  const runnerJson = {
    authorization: `Bearer ${RUNNER_TOKEN}`,
    'content-type': 'application/json',
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    const deps = {
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: {
        async put() {
          throw new Error('unused')
        },
        async get() {
          return null
        },
        async has() {
          return false
        },
      },
      assetStore: new MemoryAssetStore(),
      adminToken: TOKEN,
      secrets: cipher,
      signing: resolvePlaneSigningKey('mtls-resolve-signing-secret-0123456789abcdef'),
      gitRunnerLeaseMs: 30_000,
    }
    app = createApp({ ...deps, gitRunnerToken: RUNNER_TOKEN })
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('delete from plane_git_commit_statuses')
    await pool.query('delete from plane_git_deployment_events')
    await pool.query('delete from plane_git_deployments')
    await pool.query('delete from plane_git_repositories')
    await pool.query('delete from plane_github_installations')
    await pool.query('delete from plane_mtls_certificates')
  })

  async function api(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>
  ): Promise<{ status: number; body: any; text: string }> {
    const res = await app.request(path, {
      method,
      headers: headers ?? (path.startsWith('/api/internal/git-deploy') ? runnerJson : adminJson),
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null, text }
  }

  async function createFixture() {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const cell = `ma${suffix}`
    const team = `mt${suffix}`
    const worker = `mw${suffix}`
    const workerId = `${team}:${worker}`
    const installationId = String(installationCounter++)
    const bindingId = id26()
    const jobId = id26()
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id, capabilities) values ($1,$1,$2)',
      [cell, { kv: true, mtlsCertificates: true }]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cell, createHash('sha256').update(TOKEN).digest('hex')]
    )
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [
      team,
      'mTLS Resolve',
    ])
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [workerId, team, cell, worker]
    )
    await pool.query(
      `insert into plane_github_installations
         (installation_id, app_id, account_login, account_type, private_key_secret_ref, webhook_secret_ref)
       values ($1,'123456','resolve-test','Organization','env-file:GITHUB_APP_PRIVATE_KEY_FILE','env-file:GITHUB_WEBHOOK_SECRET_FILE')`,
      [installationId]
    )
    await pool.query(
      `insert into plane_git_repositories
         (binding_id, installation_id, team_id, cell_id, worker_id, worker_name,
          repo_owner, repo_name, branch, root_directory)
       values ($1,$2,$3,$4,$5,$6,'OpenFlare-Test',$7,'main','.')`,
      [bindingId, installationId, team, cell, workerId, worker, `repo-${suffix}`]
    )
    await pool.query(
      `insert into plane_git_deployments
         (deployment_id, binding_id, delivery_id, installation_id, team_id, cell_id,
          worker_id, worker_name, repo_owner, repo_name, branch, ref, commit_sha, root_directory)
       values ($1,$2,$3,$4,$5,$6,$7,$8,'OpenFlare-Test',$9,'main','refs/heads/main',$10,'.')`,
      [
        jobId,
        bindingId,
        randomUUID(),
        installationId,
        team,
        cell,
        workerId,
        worker,
        `repo-${suffix}`,
        commitSha(),
      ]
    )
    return { suffix, cell, team, worker, workerId, jobId }
  }

  async function transition(jobId: string, state: 'BUILDING' | 'UPLOADING') {
    const res = await api('POST', `/api/internal/git-deploy/jobs/${jobId}/state`, {
      runnerId: RUNNER_ID,
      state,
      step: state.toLowerCase(),
    })
    expect(res.status).toBe(200)
  }

  async function claimToUploading(jobId: string): Promise<void> {
    const claim = await api('POST', '/api/internal/git-deploy/jobs/claim', { runnerId: RUNNER_ID })
    expect(claim.status).toBe(200)
    expect(claim.body.data.job.deploymentId).toBe(jobId)
    await transition(jobId, 'BUILDING')
    await transition(jobId, 'UPLOADING')
  }

  async function resolve(jobId: string, bindings: unknown) {
    return api('POST', `/api/internal/git-deploy/jobs/${jobId}/resources/resolve`, {
      runnerId: RUNNER_ID,
      bindings,
      queueConsumers: [],
      tailConsumers: [],
      streamingTailConsumers: [],
    })
  }

  it('resolves an existing mTLS certificate reference and refuses missing or malformed ones', async () => {
    const fixture = await createFixture()
    await claimToUploading(fixture.jobId)

    // A certificate id that was never uploaded fails closed — private key
    // material can never cross this API, so there is no creation path.
    const missing = await resolve(fixture.jobId, {
      kv: { CACHE: 'mtls-must-not-persist' },
      mtlsCertificates: { MTLS: 'f'.repeat(26) },
    })
    expect(missing.status).toBe(409)
    expect(missing.body.error.code).toBe('OF_GIT_RESOURCE_NOT_FOUND')
    expect(
      (
        await pool.query('select count(*)::int as n from plane_kv_namespaces where title=$1', [
          'mtls-must-not-persist',
        ])
      ).rows[0].n
    ).toBe(0)

    // Malformed ids are resolution-invalid before any lookup.
    const malformed = await resolve(fixture.jobId, {
      mtlsCertificates: { MTLS: 'not-a-certificate-id' },
    })
    expect(malformed.status).toBe(400)
    expect(malformed.body.error.code).toBe('OF_GIT_RESOURCE_RESOLUTION_INVALID')

    // A certificate owned by a different team is missing in this scope.
    const foreignTeam = `mtf${fixture.suffix}`
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [
      foreignTeam,
      'foreign',
    ])
    const foreignUpload = await api('POST', `/api/v1/teams/${foreignTeam}/mtls-certificates`, {
      name: 'foreign-cert',
      ...mtlsMaterial(0),
    })
    expect(foreignUpload.status).toBe(201)
    const foreign = await resolve(fixture.jobId, {
      mtlsCertificates: { MTLS: foreignUpload.body.data.certificateId },
    })
    expect(foreign.status).toBe(409)
    expect(foreign.body.error.code).toBe('OF_GIT_RESOURCE_NOT_FOUND')

    // The team's own certificate resolves to the version binding record.
    const upload = await api('POST', `/api/v1/teams/${fixture.team}/mtls-certificates`, {
      name: 'resolve-cert',
      ...mtlsMaterial(1),
    })
    expect(upload.status).toBe(201)
    const certificateId = upload.body.data.certificateId as string
    const resolved = await resolve(fixture.jobId, {
      mtlsCertificates: { MTLS: certificateId },
    })
    expect(resolved.status).toBe(200)
    expect(resolved.body.data.bindings[0]).toMatchObject({
      name: 'MTLS',
      type: 'MTLS_CERTIFICATE',
      resourceId: certificateId,
    })
    // The resolution response carries the reference only, never material.
    expect(resolved.text).not.toContain('BEGIN CERTIFICATE')
    expect(resolved.text).not.toContain('BEGIN PRIVATE KEY')
  })
})
