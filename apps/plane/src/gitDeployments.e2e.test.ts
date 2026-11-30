/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
/**
 * Postgres-backed integration coverage for GitHub webhook ingestion, durable
 * queue ordering, runner state transitions, and console-facing read APIs.
 */
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { bundleKeyFor, type BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'git-deploy-admin-token'
const WEBHOOK_SECRET = 'git-deploy-webhook-secret'
const TEST_SECRETS_CIPHER = createSecretsCipher('test-secrets-cipher-key-0001')
const sha256 = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex')
const commitSha = () => randomBytes(20).toString('hex')
const artifactDigest = () => randomBytes(32).toString('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(_key: string, body: Uint8Array) {
    const digest = sha256(body)
    this.objects.set(digest, body)
    return { key: bundleKeyFor(digest), sha256: digest }
  }
  async get(key: string) {
    const body = this.objects.get(key.slice(key.lastIndexOf('/') + 1))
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
}

let installationCounter = 2_000_000_000 + (randomBytes(2).readUInt16BE(0) % 1000)

interface Fixture {
  suffix: string
  cell: string
  team: string
  worker: string
  workerId: string
  installationId: string
  owner: string
  repo: string
  branch: string
  rootDirectory: string
  installCommand: string
  buildCommand: string
  bindingId: string
}

maybe('GitHub git-deploy plane foundation', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let noWebhookSecretApp: ReturnType<typeof createApp>
  const auth = { authorization: `Bearer ${TOKEN}` }
  const json = { ...auth, 'content-type': 'application/json' }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    const deps = {
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      secrets: TEST_SECRETS_CIPHER,
    }
    app = createApp({ ...deps, githubWebhookSecret: WEBHOOK_SECRET })
    noWebhookSecretApp = createApp(deps)
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    // The runner claim API is intentionally global FIFO. Keep every scenario
    // deterministic while leaving all non-git plane fixtures untouched.
    await pool.query('delete from plane_git_webhook_deliveries')
    await pool.query('delete from plane_git_deployment_events')
    await pool.query('delete from plane_git_deployments')
    await pool.query('delete from plane_git_repositories')
    await pool.query('delete from plane_github_installations')
  })

  async function api(
    method: string,
    path: string,
    body?: unknown,
    target: ReturnType<typeof createApp> = app,
    headers: Record<string, string> = json
  ): Promise<{ status: number; body: any }> {
    const res = await target.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function insertWorker(cell: string, team: string, worker: string): Promise<string> {
    const workerId = `${team}:${worker}`
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [workerId, team, cell, worker]
    )
    return workerId
  }

  async function createFixture(
    overrides: {
      branch?: string
      rootDirectory?: string
      repo?: string
    } = {}
  ): Promise<Fixture> {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const cell = `gd${suffix}`
    const team = `gt${suffix}`
    const worker = `w${suffix}`
    const installationId = String(installationCounter++)
    const owner = 'OpenFlare-Test'
    const repo = overrides.repo ?? `repo-${suffix}`
    const branch = overrides.branch ?? 'main'
    const rootDirectory = overrides.rootDirectory ?? '.'
    const installCommand = 'pnpm install --frozen-lockfile'
    const buildCommand = 'pnpm build'
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [cell])
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [team, 'Git Deploy'])
    const workerId = await insertWorker(cell, team, worker)

    const installation = await api('PUT', `/api/v1/git-deploy/installations/${installationId}`, {
      appId: '123456',
      accountLogin: 'openflare-test',
      accountType: 'Organization',
      privateKeySecretRef: 'env-file:GITHUB_APP_PRIVATE_KEY_FILE',
      webhookSecretRef: 'env-file:GITHUB_WEBHOOK_SECRET_FILE',
    })
    expect([200, 201]).toContain(installation.status)
    const scoped = `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/git-deploy`
    const binding = await api('PUT', `${scoped}/binding`, {
      installationId,
      repositoryOwner: owner,
      repositoryName: repo,
      branch,
      rootDirectory,
      installCommand,
      buildCommand,
    })
    expect(binding.status).toBe(201)
    return {
      suffix,
      cell,
      team,
      worker,
      workerId,
      installationId,
      owner,
      repo,
      branch,
      rootDirectory,
      installCommand,
      buildCommand,
      bindingId: binding.body.data.binding.bindingId,
    }
  }

  function payloadFor(
    fixture: Fixture,
    sha: string,
    options: {
      branch?: string
      ref?: string
      before?: string | null
      repo?: string
      owner?: string
    } = {}
  ): Record<string, unknown> {
    const branch = options.branch ?? fixture.branch
    const repo = options.repo ?? fixture.repo
    const owner = options.owner ?? fixture.owner
    return {
      ref: options.ref ?? `refs/heads/${branch}`,
      before: options.before === undefined ? commitSha() : options.before,
      after: sha,
      repository: {
        name: repo,
        full_name: `${owner}/${repo}`,
        owner: { login: owner },
      },
      installation: { id: Number(fixture.installationId) },
      sender: { login: 'octocat' },
      head_commit: { id: sha },
    }
  }

  async function webhook(
    payload: unknown,
    options: {
      delivery?: string
      event?: string
      secret?: string
      target?: ReturnType<typeof createApp>
      signatureHeader?: string
    } = {}
  ): Promise<{ status: number; body: any }> {
    const raw = typeof payload === 'string' ? payload : JSON.stringify(payload)
    const secret = options.secret ?? WEBHOOK_SECRET
    const signature =
      options.signatureHeader ?? `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`
    const res = await (options.target ?? app).request('/api/integrations/github/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-delivery': options.delivery ?? `delivery-${randomUUID()}`,
        'x-github-event': options.event ?? 'push',
        'x-hub-signature-256': signature,
      },
      body: raw,
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  const scopedPath = (fixture: Fixture): string =>
    `/api/v1/cells/${fixture.cell}/teams/${fixture.team}/workers/${fixture.worker}/git-deploy`

  async function jobsFor(workerId: string): Promise<any[]> {
    const result = await pool.query(
      'select * from plane_git_deployments where worker_id=$1 order by created_at asc',
      [workerId]
    )
    return result.rows
  }

  async function receiptOutcome(deliveryId: string): Promise<string | null> {
    const result = await pool.query(
      'select outcome from plane_git_webhook_deliveries where delivery_id=$1',
      [deliveryId]
    )
    return result.rows[0]?.outcome ?? null
  }

  it('registers installations and bindings using secret references, never secret material', async () => {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const cell = `gd${suffix}`
    const team = `gt${suffix}`
    const worker = `w${suffix}`
    const workerId = `${team}:${worker}`
    const installationId = String(installationCounter++)
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [cell])
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [team, 'Git Deploy'])
    await insertWorker(cell, team, worker)

    const invalidSecret = await api('PUT', `/api/v1/git-deploy/installations/${installationId}`, {
      appId: '123456',
      accountLogin: 'openflare-test',
      accountType: 'Organization',
      privateKeySecretRef: '-----BEGIN PRIVATE KEY-----\nnot-a-reference',
      webhookSecretRef: 'env-file:GITHUB_WEBHOOK_SECRET_FILE',
    })
    expect(invalidSecret.status).toBe(400)
    const envPlaintext = await api('PUT', `/api/v1/git-deploy/installations/${installationId}`, {
      appId: '123456',
      accountLogin: 'openflare-test',
      accountType: 'Organization',
      privateKeySecretRef: 'env:GITHUB_APP_PRIVATE_KEY',
      webhookSecretRef: 'env-file:GITHUB_WEBHOOK_SECRET_FILE',
    })
    expect(envPlaintext.status).toBe(400)

    const installation = await api('PUT', `/api/v1/git-deploy/installations/${installationId}`, {
      appId: '123456',
      accountLogin: 'openflare-test',
      accountType: 'Organization',
      privateKeySecretRef: 'file:/run/secrets/github_app_private_key',
      webhookSecretRef: 'env-file:GITHUB_WEBHOOK_SECRET_FILE',
    })
    expect(installation.status).toBe(201)
    expect(installation.body.data.installation.privateKeySecretRef).toBe(
      'file:/run/secrets/github_app_private_key'
    )
    expect(installation.body.data.installation.webhookSecretRef).toBe(
      'env-file:GITHUB_WEBHOOK_SECRET_FILE'
    )

    const scoped = `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/git-deploy`
    const invalidRoot = await api('PUT', `${scoped}/binding`, {
      installationId,
      repositoryOwner: 'OpenFlare-Test',
      repositoryName: 'repo-one',
      branch: 'main',
      rootDirectory: '../worker',
    })
    expect(invalidRoot.status).toBe(400)
    const invalidBranch = await api('PUT', `${scoped}/binding`, {
      installationId,
      repositoryOwner: 'OpenFlare-Test',
      repositoryName: 'repo-one',
      branch: 'bad branch',
    })
    expect(invalidBranch.status).toBe(400)
    const missingInstallation = await api('PUT', `${scoped}/binding`, {
      installationId: String(installationCounter + 100_000),
      repositoryOwner: 'OpenFlare-Test',
      repositoryName: 'repo-one',
      branch: 'main',
    })
    expect(missingInstallation.status).toBe(404)

    const ambiguousRepository = await api('PUT', `${scoped}/binding`, {
      installationId,
      repository: 'OpenFlare-Test/repo-one',
      repositoryOwner: 'OpenFlare-Test',
      repositoryName: 'repo-one',
      branch: 'main',
    })
    expect(ambiguousRepository.status).toBe(400)
    const partialRepository = await api('PUT', `${scoped}/binding`, {
      installationId,
      repositoryOwner: 'OpenFlare-Test',
      branch: 'main',
    })
    expect(partialRepository.status).toBe(400)
    const malformedRepository = await api('PUT', `${scoped}/binding`, {
      installationId,
      repository: 'OpenFlare-Test',
      branch: 'main',
    })
    expect(malformedRepository.status).toBe(400)

    // Console-facing form documented for the settings page: owner/repo.
    const binding = await api('PUT', `${scoped}/binding`, {
      installationId,
      repository: 'OpenFlare-Test/repo-one',
      branch: 'main',
      rootDirectory: 'apps/worker',
      installCommand: 'pnpm install --frozen-lockfile',
      buildCommand: 'pnpm build',
    })
    expect(binding.status).toBe(201)
    expect(binding.body.data.binding.workerId).toBe(workerId)
    expect(binding.body.data.binding.repository).toBe('OpenFlare-Test/repo-one')
    expect(binding.body.data.binding.rootDirectory).toBe('apps/worker')

    const got = await api('GET', `${scoped}/binding`)
    expect(got.status).toBe(200)
    expect(got.body.data.binding.bindingId).toBe(binding.body.data.binding.bindingId)
    const listed = await api('GET', `/api/v1/cells/${cell}/git-deploy/bindings`)
    expect(listed.status).toBe(200)
    expect(listed.body.data.bindings.map((row: any) => row.bindingId)).toContain(
      binding.body.data.binding.bindingId
    )

    const update = await api('PUT', `${scoped}/binding`, {
      installationId,
      repositoryOwner: 'OpenFlare-Test',
      repositoryName: 'repo-one',
      branch: 'main',
      rootDirectory: '.',
    })
    expect(update.status).toBe(200)
    expect(update.body.data.binding.bindingId).toBe(binding.body.data.binding.bindingId)
    expect(update.body.data.binding.rootDirectory).toBe('.')

    const secondWorker = `x${suffix}`
    await insertWorker(cell, team, secondWorker)
    const conflict = await api(
      'PUT',
      `/api/v1/cells/${cell}/teams/${team}/workers/${secondWorker}/git-deploy/binding`,
      {
        installationId,
        repositoryOwner: 'openflare-test',
        repositoryName: 'REPO-ONE',
        branch: 'main',
        rootDirectory: 'different-root',
      }
    )
    expect(conflict.status).toBe(409)

    const installationRows = await pool.query(
      'select private_key_secret_ref, webhook_secret_ref from plane_github_installations where installation_id=$1',
      [installationId]
    )
    expect(installationRows.rows[0]?.private_key_secret_ref).toBe(
      'file:/run/secrets/github_app_private_key'
    )
    expect(installationRows.rows[0]?.webhook_secret_ref).not.toContain('secret-value')
  })

  it('rejects invalid HMAC signatures before creating jobs or delivery receipts', async () => {
    const fixture = await createFixture()
    const payload = payloadFor(fixture, commitSha())
    const missing = await webhook(payload, { signatureHeader: '' })
    expect(missing.status).toBe(401)
    const wrong = await webhook(payload, { secret: 'wrong-secret' })
    expect(wrong.status).toBe(401)
    const malformed = await webhook(payload, { signatureHeader: 'sha256=not-hex' })
    expect(malformed.status).toBe(401)
    expect(await jobsFor(fixture.workerId)).toHaveLength(0)
    expect(
      (await pool.query('select count(*)::int as n from plane_git_webhook_deliveries')).rows[0]?.n
    ).toBe(0)

    const disabled = await webhook(payload, { target: noWebhookSecretApp })
    expect(disabled.status).toBe(503)
    expect(disabled.body.error.code).toBe('VRT_GITHUB_WEBHOOK_NOT_CONFIGURED')
  })

  it('enqueues a bound push and returns replayed delivery ids idempotently', async () => {
    const fixture = await createFixture({ rootDirectory: 'apps/worker' })
    const sha = commitSha()
    const delivery = `delivery-${randomUUID()}`
    const first = await webhook(payloadFor(fixture, sha), { delivery })
    expect(first.status).toBe(202)
    expect(first.body.data).toMatchObject({
      accepted: true,
      duplicate: false,
      outcome: 'ENQUEUED',
      bindingId: fixture.bindingId,
    })
    const deploymentId = first.body.data.deploymentId
    expect(deploymentId).toMatch(/^gd[a-z0-9]{24}$/)

    const jobs = await jobsFor(fixture.workerId)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toMatchObject({
      deployment_id: deploymentId,
      binding_id: fixture.bindingId,
      delivery_id: delivery,
      installation_id: fixture.installationId,
      team_id: fixture.team,
      cell_id: fixture.cell,
      worker_id: fixture.workerId,
      worker_name: fixture.worker,
      branch: fixture.branch,
      commit_sha: sha,
      root_directory: 'apps/worker',
      install_command: fixture.installCommand,
      build_command: fixture.buildCommand,
      status: 'QUEUED',
    })

    const replay = await webhook(payloadFor(fixture, sha), { delivery })
    expect(replay.status).toBe(200)
    expect(replay.body.data).toMatchObject({
      accepted: true,
      duplicate: true,
      outcome: 'ENQUEUED',
      deploymentId,
    })
    expect(await jobsFor(fixture.workerId)).toHaveLength(1)
    expect(await receiptOutcome(delivery)).toBe('ENQUEUED')

    const list = await api('GET', `${scopedPath(fixture)}/jobs`)
    expect(list.status).toBe(200)
    expect(list.body.data.jobs.map((job: any) => job.deploymentId)).toEqual([deploymentId])
    const detail = await api('GET', `${scopedPath(fixture)}/jobs/${deploymentId}`)
    expect(detail.status).toBe(200)
    expect(detail.body.data.job).toMatchObject({
      deploymentId,
      status: 'QUEUED',
      commitSha: sha,
      repository: `${fixture.owner}/${fixture.repo}`,
    })
    expect(detail.body.data.events.map((event: any) => event.state)).toEqual(['QUEUED'])
  })

  it('ignores non-push events, unknown repositories/branches, non-branch refs, and deletions', async () => {
    const fixture = await createFixture()
    const pingDelivery = `delivery-${randomUUID()}`
    const ping = await webhook(
      {
        zen: 'Responsive is better than fast',
        repository: { full_name: `${fixture.owner}/${fixture.repo}` },
      },
      { delivery: pingDelivery, event: 'ping' }
    )
    expect(ping.status).toBe(202)
    expect(ping.body.data).toMatchObject({ accepted: false, outcome: 'IGNORED_EVENT' })
    expect(await receiptOutcome(pingDelivery)).toBe('IGNORED_EVENT')

    const unknownDelivery = `delivery-${randomUUID()}`
    const unknown = await webhook(payloadFor(fixture, commitSha(), { repo: 'unbound-repo' }), {
      delivery: unknownDelivery,
    })
    expect(unknown.status).toBe(202)
    expect(unknown.body.data.outcome).toBe('IGNORED_REPOSITORY')
    expect(await receiptOutcome(unknownDelivery)).toBe('IGNORED_REPOSITORY')

    const branchDelivery = `delivery-${randomUUID()}`
    const wrongBranch = await webhook(payloadFor(fixture, commitSha(), { branch: 'release' }), {
      delivery: branchDelivery,
    })
    expect(wrongBranch.status).toBe(202)
    expect(wrongBranch.body.data.outcome).toBe('IGNORED_BRANCH')
    expect(await receiptOutcome(branchDelivery)).toBe('IGNORED_BRANCH')

    const tagDelivery = `delivery-${randomUUID()}`
    const tag = await webhook(payloadFor(fixture, commitSha(), { ref: 'refs/tags/v1' }), {
      delivery: tagDelivery,
    })
    expect(tag.status).toBe(202)
    expect(tag.body.data.outcome).toBe('IGNORED_REF')

    const deleteDelivery = `delivery-${randomUUID()}`
    const deletion = await webhook(payloadFor(fixture, '0'.repeat(40)), {
      delivery: deleteDelivery,
    })
    expect(deletion.status).toBe(202)
    expect(deletion.body.data.outcome).toBe('IGNORED_DELETION')

    expect(await jobsFor(fixture.workerId)).toHaveLength(0)
  })

  it('deduplicates a second delivery for the same queued worker commit', async () => {
    const fixture = await createFixture()
    const sha = commitSha()
    const first = await webhook(payloadFor(fixture, sha))
    expect(first.status).toBe(202)
    expect(first.body.data.outcome).toBe('ENQUEUED')
    const second = await webhook(payloadFor(fixture, sha))
    expect(second.status).toBe(202)
    expect(second.body.data).toMatchObject({
      accepted: true,
      duplicate: false,
      outcome: 'DEDUPLICATED',
      deploymentId: first.body.data.deploymentId,
    })
    expect(await jobsFor(fixture.workerId)).toHaveLength(1)
  })

  it('supersedes queued jobs but lets an in-progress execution finish before the replacement', async () => {
    const fixture = await createFixture()
    const sha1 = commitSha()
    const sha2 = commitSha()
    const sha3 = commitSha()
    const first = await webhook(payloadFor(fixture, sha1))
    const second = await webhook(payloadFor(fixture, sha2))
    expect(second.status).toBe(202)
    expect(second.body.data.outcome).toBe('ENQUEUED')
    expect(second.body.data.supersededDeploymentIds).toEqual([first.body.data.deploymentId])

    let jobs = await jobsFor(fixture.workerId)
    const job1 = jobs.find((job) => job.deployment_id === first.body.data.deploymentId)
    const job2 = jobs.find((job) => job.deployment_id === second.body.data.deploymentId)
    expect(job1).toMatchObject({
      status: 'SUPERSEDED',
      superseded_by_deployment_id: second.body.data.deploymentId,
      error_code: 'SUPERSEDED',
    })
    expect(job1.finished_at).not.toBeNull()
    expect(job2.status).toBe('QUEUED')

    const claim = await api('POST', '/api/internal/git-deploy/jobs/claim', { runnerId: 'runner-a' })
    expect(claim.status).toBe(200)
    expect(claim.body.data.job).toMatchObject({
      deploymentId: second.body.data.deploymentId,
      status: 'CLONING',
      runnerId: 'runner-a',
      attemptCount: 1,
    })

    const third = await webhook(payloadFor(fixture, sha3))
    expect(third.status).toBe(202)
    expect(third.body.data.outcome).toBe('ENQUEUED')
    jobs = await jobsFor(fixture.workerId)
    expect(jobs.find((job) => job.deployment_id === second.body.data.deploymentId)?.status).toBe(
      'CLONING'
    )
    expect(jobs.find((job) => job.deployment_id === third.body.data.deploymentId)?.status).toBe(
      'QUEUED'
    )

    const blockedClaim = await api('POST', '/api/internal/git-deploy/jobs/claim', {
      runnerId: 'runner-b',
    })
    expect(blockedClaim.status).toBe(200)
    expect(blockedClaim.body.data.job).toBeNull()

    const transition = await api(
      'POST',
      `/api/internal/git-deploy/jobs/${second.body.data.deploymentId}/state`,
      { runnerId: 'runner-a', state: 'BUILDING' }
    )
    expect(transition.status).toBe(200)
    const failed = await api(
      'POST',
      `/api/internal/git-deploy/jobs/${second.body.data.deploymentId}/fail`,
      {
        runnerId: 'runner-a',
        errorCode: 'BUILD_FAILED',
        errorMessage: 'build exited non-zero',
        logRef: 'logs/job-2.tail',
      }
    )
    expect(failed.status).toBe(200)
    expect(failed.body.data.job).toMatchObject({
      status: 'FAILED',
      errorCode: 'BUILD_FAILED',
      errorMessage: 'build exited non-zero',
      logRef: 'logs/job-2.tail',
    })

    const replacementClaim = await api('POST', '/api/internal/git-deploy/jobs/claim', {
      runnerId: 'runner-b',
    })
    expect(replacementClaim.status).toBe(200)
    expect(replacementClaim.body.data.job).toMatchObject({
      deploymentId: third.body.data.deploymentId,
      status: 'CLONING',
      runnerId: 'runner-b',
    })
  })

  it('enforces state ordering, runner ownership, completion references, events, and terminal immutability', async () => {
    const fixture = await createFixture()
    const sha = commitSha()
    const enqueued = await webhook(payloadFor(fixture, sha))
    const deploymentId = enqueued.body.data.deploymentId

    expect((await api('POST', '/api/internal/git-deploy/jobs/claim', {})).status).toBe(400)
    expect(
      (
        await api('POST', '/api/internal/git-deploy/jobs/not-an-id/state', {
          runnerId: 'runner-a',
          state: 'BUILDING',
        })
      ).status
    ).toBe(400)

    const claimed = await api('POST', '/api/internal/git-deploy/jobs/claim', {
      runnerId: 'runner-a',
    })
    expect(claimed.body.data.job.deploymentId).toBe(deploymentId)
    const skipped = await api('POST', `/api/internal/git-deploy/jobs/${deploymentId}/state`, {
      runnerId: 'runner-a',
      state: 'UPLOADING',
    })
    expect(skipped.status).toBe(409)
    const wrongRunner = await api('POST', `/api/internal/git-deploy/jobs/${deploymentId}/state`, {
      runnerId: 'runner-b',
      state: 'BUILDING',
    })
    expect(wrongRunner.status).toBe(409)
    const prematureComplete = await api(
      'POST',
      `/api/internal/git-deploy/jobs/${deploymentId}/complete`,
      {
        runnerId: 'runner-a',
        versionId: 'v1',
        artifactDigest: artifactDigest(),
        planeRevision: 1,
      }
    )
    expect(prematureComplete.status).toBe(409)
    expect(
      (
        await api('POST', `/api/internal/git-deploy/jobs/${deploymentId}/complete`, {
          runnerId: 'runner-a',
        })
      ).status
    ).toBe(400)

    for (const state of ['BUILDING', 'UPLOADING', 'DEPLOYING', 'VERIFYING'] as const) {
      const updated = await api('POST', `/api/internal/git-deploy/jobs/${deploymentId}/state`, {
        runnerId: 'runner-a',
        state,
        step: state.toLowerCase(),
        message: `${state.toLowerCase()} step`,
      })
      expect(updated.status).toBe(200)
      expect(updated.body.data.job.status).toBe(state)
    }

    const digest = artifactDigest()
    const complete = await api('POST', `/api/internal/git-deploy/jobs/${deploymentId}/complete`, {
      runnerId: 'runner-a',
      versionId: 'version-1',
      artifactDigest: digest,
      planeRevision: 42,
      logRef: 'logs/deployment.tail',
      metadata: { probe: 'https://worker.example.test' },
    })
    expect(complete.status).toBe(200)
    expect(complete.body.data.job).toMatchObject({
      status: 'SUCCEEDED',
      versionId: 'version-1',
      artifactDigest: digest,
      planeRevision: 42,
      logRef: 'logs/deployment.tail',
      errorCode: null,
    })
    expect(complete.body.data.job.finishedAt).not.toBeNull()

    const detail = await api('GET', `${scopedPath(fixture)}/jobs/${deploymentId}`)
    expect(detail.status).toBe(200)
    expect(detail.body.data.events.map((event: any) => event.state)).toEqual([
      'QUEUED',
      'CLONING',
      'BUILDING',
      'UPLOADING',
      'DEPLOYING',
      'VERIFYING',
      'SUCCEEDED',
    ])
    expect(detail.body.data.events.at(-1).metadata.probe).toBe('https://worker.example.test')

    const afterTerminal = await api('POST', `/api/internal/git-deploy/jobs/${deploymentId}/fail`, {
      runnerId: 'runner-a',
      errorCode: 'TOO_LATE',
    })
    expect(afterTerminal.status).toBe(409)
  })

  it('keeps one queued winner under concurrent pushes and one job per concurrent runner claim', async () => {
    const fixture = await createFixture()
    const pushes = await Promise.all(
      Array.from({ length: 5 }, () => webhook(payloadFor(fixture, commitSha())))
    )
    expect(pushes.every((push) => push.status === 202)).toBe(true)
    expect(pushes.every((push) => push.body.data.outcome === 'ENQUEUED')).toBe(true)
    const jobs = await jobsFor(fixture.workerId)
    expect(jobs).toHaveLength(5)
    expect(jobs.filter((job) => job.status === 'QUEUED')).toHaveLength(1)
    expect(jobs.filter((job) => job.status === 'SUPERSEDED')).toHaveLength(4)

    const other = await createFixture()
    await webhook(payloadFor(other, commitSha()))
    const claims = await Promise.all([
      api('POST', '/api/internal/git-deploy/jobs/claim', { runnerId: 'runner-a' }),
      api('POST', '/api/internal/git-deploy/jobs/claim', { runnerId: 'runner-b' }),
    ])
    const claimedIds = claims.map((claim) => claim.body.data.job?.deploymentId).filter(Boolean)
    expect(claims.every((claim) => claim.status === 200)).toBe(true)
    expect(claimedIds).toHaveLength(2)
    expect(new Set(claimedIds).size).toBe(2)
  })

  it('requires bearer authorization on internal runner endpoints and management APIs', async () => {
    expect(
      (
        await app.request('/api/internal/git-deploy/jobs/claim', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ runnerId: 'runner-a' }),
        })
      ).status
    ).toBe(401)
    expect(
      (
        await app.request('/api/internal/git-deploy/jobs/claim', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
          body: JSON.stringify({ runnerId: 'runner-a' }),
        })
      ).status
    ).toBe(401)
    expect((await app.request('/api/v1/git-deploy/installations')).status).toBe(401)
  })

  it('rejects malformed signed push payloads without consuming a delivery id', async () => {
    const fixture = await createFixture()
    const delivery = `delivery-${randomUUID()}`
    const missingFields = await webhook(
      { ref: 'refs/heads/main', repository: { full_name: `${fixture.owner}/${fixture.repo}` } },
      { delivery }
    )
    expect(missingFields.status).toBe(400)
    expect(await receiptOutcome(delivery)).toBeNull()

    const badSha = payloadFor(fixture, 'not-a-sha')
    const invalidSha = await webhook(badSha)
    expect(invalidSha.status).toBe(400)

    const notJson = await webhook('{not-json')
    expect(notJson.status).toBe(400)
  })
})
