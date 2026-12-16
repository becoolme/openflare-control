/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
/**
 * Postgres-backed coverage for pull request previews: webhook lifecycle,
 * idempotency, fork gating, quota, secret isolation, management API, the
 * orphan sweep and the guards that keep preview Workers plane-owned.
 */
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { bundleKeyFor, type BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { sweepPreviews } from './gitPreviews.js'
import {
  createGitHubBindingTestDeps,
  type GitHubBindingTestDeps,
} from './gitProviders/githubBindingTesting.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'git-preview-admin-token'
const RUNNER_TOKEN = 'git-preview-scoped-runner-token-0123456789abcdef'
const WEBHOOK_SECRET = 'git-preview-webhook-secret'
const PREVIEW_DOMAIN = 'preview.test'
const CIPHER = createSecretsCipher('test-secrets-cipher-key-0001')
const sha256 = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex')
const commitSha = () => randomBytes(20).toString('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(_key: string, body: Uint8Array) {
    const digest = sha256(body)
    this.objects.set(digest, body)
    return { key: bundleKeyFor(digest), sha256: digest }
  }
  async get() {
    return null
  }
}

let installationCounter = 2_100_000_000 + (randomBytes(2).readUInt16BE(0) % 1000)

interface Fixture {
  cell: string
  team: string
  worker: string
  workerId: string
  installationId: string
  owner: string
  repo: string
  bindingId: string
  scope: string
}

maybe('pull request previews', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let githubBinding: GitHubBindingTestDeps
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    githubBinding = createGitHubBindingTestDeps()
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      secrets: CIPHER,
      githubWebhookSecret: WEBHOOK_SECRET,
      githubAppId: '123456',
      gitRunnerToken: RUNNER_TOKEN,
      previewDomain: PREVIEW_DOMAIN,
      gitBinding: githubBinding.deps,
    })
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    githubBinding.setHandler()
    await pool.query('delete from plane_git_previews')
    await pool.query('delete from plane_git_webhook_deliveries')
    await pool.query('delete from plane_git_commit_statuses')
    await pool.query('delete from plane_git_deployment_events')
    await pool.query('delete from plane_git_deployments')
    await pool.query('delete from plane_git_repositories')
    await pool.query('delete from plane_github_installations')
  })

  async function api(method: string, path: string, body?: unknown) {
    const res = await app.request(path, {
      method,
      headers: json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null } as {
      status: number
      body: any
    }
  }

  async function createFixture(): Promise<Fixture> {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const cell = `pc${suffix}`
    const team = `pt${suffix}`
    const worker = `w${suffix}`
    const installationId = String(installationCounter++)
    const owner = 'OpenFlare-Test'
    const repo = `repo-${suffix}`
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [cell])
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [team, 'Previews'])
    const workerId = `${team}:${worker}`
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [workerId, team, cell, worker]
    )
    // Production-only configuration that must never reach a preview.
    await pool.query(
      `insert into plane_secrets (worker_id, key, value) values ($1,'PROD_SECRET',$2)`,
      [
        workerId,
        CIPHER.encrypt('prod-only-value', secretContexts.workerSecret(workerId, 'PROD_SECRET')),
      ]
    )
    const installation = await api('PUT', `/api/v1/git-deploy/installations/${installationId}`, {
      appId: '123456',
      accountLogin: 'openflare-test',
      accountType: 'Organization',
      privateKeySecretRef: 'env-file:GITHUB_APP_PRIVATE_KEY_FILE',
      webhookSecretRef: 'env-file:GITHUB_WEBHOOK_SECRET_FILE',
    })
    expect([200, 201]).toContain(installation.status)
    const scope = `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/git-deploy`
    const binding = await api('PUT', `${scope}/binding`, {
      installationId,
      repositoryOwner: owner,
      repositoryName: repo,
      branch: 'main',
      rootDirectory: '.',
      installCommand: 'pnpm install --frozen-lockfile',
      buildCommand: 'pnpm build',
    })
    expect(binding.status).toBe(201)
    await api('PUT', `${scope}/build-environment`, [
      { name: 'PROD_BUILD_TOKEN', secret: true, value: 'prod-build-secret' },
    ])
    return {
      cell,
      team,
      worker,
      workerId,
      installationId,
      owner,
      repo,
      bindingId: binding.body.data.binding.bindingId,
      scope,
    }
  }

  async function enablePreviews(fixture: Fixture, extra: Record<string, unknown> = {}) {
    const res = await api('PUT', `${fixture.scope}/preview-settings`, {
      enabled: true,
      approvalLabel: 'safe-to-preview',
      environment: [
        { name: 'PREVIEW_FLAG', secret: false, value: 'on' },
        { name: 'PREVIEW_KEY', secret: true, value: 'preview-only-secret' },
      ],
      ...extra,
    })
    expect(res.status).toBe(200)
    return res
  }

  function prPayload(
    fixture: Fixture,
    options: {
      action: string
      number: number
      sha: string
      fork?: boolean
      base?: string
      label?: string
      merged?: boolean
      sender?: string
    }
  ) {
    const full = `${fixture.owner}/${fixture.repo}`
    return {
      action: options.action,
      number: options.number,
      pull_request: {
        number: options.number,
        merged: options.merged ?? false,
        head: {
          ref: `feature-${options.number}`,
          sha: options.sha,
          repo: { full_name: options.fork ? `mallory/${fixture.repo}` : full },
        },
        base: { ref: options.base ?? 'main', repo: { full_name: full } },
        labels: options.label ? [{ name: options.label }] : [],
      },
      ...(options.label ? { label: { name: options.label } } : {}),
      repository: { name: fixture.repo, full_name: full, owner: { login: fixture.owner } },
      installation: { id: Number(fixture.installationId) },
      sender: { login: options.sender ?? 'octocat' },
    }
  }

  async function webhook(payload: unknown, event = 'pull_request') {
    const raw = JSON.stringify(payload)
    const res = await app.request('/api/integrations/github/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-delivery': `delivery-${randomUUID()}`,
        'x-github-event': event,
        'x-hub-signature-256': `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex')}`,
      },
      body: raw,
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null } as {
      status: number
      body: any
    }
  }

  const previewsOf = async (fixture: Fixture, state = 'all') =>
    (await api('GET', `${fixture.scope}/previews?state=${state}`)).body.data.previews as any[]

  it('is off by default: a pull request on an unconfigured project builds nothing', async () => {
    const fixture = await createFixture()
    const res = await webhook(prPayload(fixture, { action: 'opened', number: 1, sha: commitSha() }))
    expect(res.status).toBe(202)
    expect(await previewsOf(fixture)).toEqual([])
    const jobs = await pool.query('select 1 from plane_git_deployments where binding_id=$1', [
      fixture.bindingId,
    ])
    expect(jobs.rows).toHaveLength(0)
    const settings = await api('GET', `${fixture.scope}/preview-settings`)
    expect(settings.body.data.settings).toMatchObject({
      enabled: false,
      ttlSeconds: 604800,
      accessMode: 'TOKEN',
      allowResourceBindings: false,
      previewDomain: PREVIEW_DOMAIN,
    })
  })

  it('builds, deduplicates, rebuilds and tears down a same-repository pull request', async () => {
    const fixture = await createFixture()
    const settings = await enablePreviews(fixture)
    // Secret preview values are write-only.
    expect(JSON.stringify(settings.body)).not.toContain('preview-only-secret')

    const sha1 = commitSha()
    const opened = await webhook(prPayload(fixture, { action: 'opened', number: 7, sha: sha1 }))
    expect(opened.status).toBe(202)
    expect(opened.body.data.outcome).toBe('PREVIEW_ENQUEUED')

    const [preview] = await previewsOf(fixture, 'live')
    expect(preview).toMatchObject({
      status: 'ACTIVE',
      prNumber: 7,
      isFork: false,
      headSha: sha1,
      accessMode: 'TOKEN',
      workerName: `pr-7--${fixture.worker}`,
      hostname: `pr-7--${fixture.worker}.${PREVIEW_DOMAIN}`,
    })
    expect(JSON.stringify(preview)).not.toMatch(/access_?token/i)
    const previewWorkerId = `${fixture.team}:pr-7--${fixture.worker}`

    // The job builds the PR head ref without the production build environment.
    const job = (
      await pool.query('select * from plane_git_deployments where deployment_id=$1', [
        preview.lastDeploymentId,
      ])
    ).rows[0]
    expect(job).toMatchObject({
      worker_id: previewWorkerId,
      ref: 'refs/pull/7/head',
      commit_sha: sha1,
      build_environment: null,
    })
    expect(job.metadata.preview).toMatchObject({ prNumber: 7, previewId: preview.previewId })

    // Hostname claimed through the normal machinery, VERIFIED, and token gated.
    const host = await pool.query('select status, kind from plane_hostnames where hostname=$1', [
      preview.hostname,
    ])
    expect(host.rows[0]).toMatchObject({ status: 'VERIFIED', kind: 'MANAGED' })

    // Only preview-marked variables reach the preview Worker.
    const secrets = await pool.query(
      'select key, value from plane_secrets where worker_id=$1 order by key',
      [previewWorkerId]
    )
    expect(secrets.rows.map((r) => r.key)).toEqual(['PREVIEW_FLAG', 'PREVIEW_KEY'])
    expect(
      CIPHER.decrypt(
        secrets.rows[1].value,
        secretContexts.workerSecret(previewWorkerId, secrets.rows[1].key)
      )
    ).toBe('preview-only-secret')

    // Same head SHA again (new delivery): idempotent.
    const again = await webhook(prPayload(fixture, { action: 'synchronize', number: 7, sha: sha1 }))
    expect(again.body.data.outcome).toBe('PREVIEW_DEDUPLICATED')
    const count = await pool.query(
      'select count(*)::int as n from plane_git_deployments where worker_id=$1',
      [previewWorkerId]
    )
    expect(count.rows[0].n).toBe(1)

    // New head: a new job, the previous one superseded.
    const sha2 = commitSha()
    const pushed = await webhook(
      prPayload(fixture, { action: 'synchronize', number: 7, sha: sha2 })
    )
    expect(pushed.body.data.outcome).toBe('PREVIEW_ENQUEUED')
    const [rebuilt] = await previewsOf(fixture, 'live')
    expect(rebuilt.previewId).toBe(preview.previewId)
    expect(rebuilt.headSha).toBe(sha2)
    expect(rebuilt.lastDeploymentId).not.toBe(preview.lastDeploymentId)

    // Shareable link carries the token; the plain read does not.
    const link = await api('POST', `${fixture.scope}/previews/${preview.previewId}/link`, {})
    expect(link.status).toBe(200)
    const token = new URL(link.body.data.accessUrl).searchParams.get('openflare_preview_token')
    expect(token).toBeTruthy()
    const stored = await pool.query(
      'select access_token_sha256 from plane_git_previews where preview_id=$1',
      [preview.previewId]
    )
    expect(stored.rows[0].access_token_sha256).toBe(sha256(token as string))

    // The route index tells the edge to gate this host.
    const edge = await api('POST', '/api/v1/edge/tokens')
    expect(edge.status).toBe(201)
    const indexRes = await app.request('/api/internal/edge/route-index', {
      headers: { authorization: `Bearer ${edge.body.data.token}` },
    })
    expect(indexRes.status).toBe(200)
    const index = { body: (await indexRes.json()) as any }
    await api('DELETE', `/api/v1/edge/tokens/${edge.body.data.tokenHash}`)
    const route = index.body.data.routes.find((r: any) => r.hostname === preview.hostname)
    expect(route).toMatchObject({
      workerId: previewWorkerId,
      access: { mode: 'token', tokenSha256: sha256(token as string) },
    })

    // Close (merge) tears down; the terminal row stays visible.
    const closed = await webhook(
      prPayload(fixture, { action: 'closed', number: 7, sha: sha2, merged: true })
    )
    expect(closed.body.data.outcome).toBe('PREVIEW_CLOSED')
    expect(await previewsOf(fixture, 'live')).toEqual([])
    const [history] = await previewsOf(fixture, 'all')
    expect(history).toMatchObject({ previewId: preview.previewId, status: 'CLOSED' })
    expect(history.closedAt).toBeTruthy()
    const gone = await pool.query('select 1 from plane_workers where id=$1', [previewWorkerId])
    expect(gone.rows).toHaveLength(0)
    const goneHost = await pool.query('select 1 from plane_hostnames where hostname=$1', [
      preview.hostname,
    ])
    expect(goneHost.rows).toHaveLength(0)
    const prodSecret = await pool.query('select 1 from plane_secrets where worker_id=$1', [
      fixture.workerId,
    ])
    expect(prodSecret.rows).toHaveLength(1)

    // Reopen starts a fresh preview lifetime.
    const reopened = await webhook(prPayload(fixture, { action: 'reopened', number: 7, sha: sha2 }))
    expect(reopened.body.data.outcome).toBe('PREVIEW_ENQUEUED')
    const [fresh] = await previewsOf(fixture, 'live')
    expect(fresh.previewId).not.toBe(preview.previewId)
  })

  it('does not resurrect a closed preview from a delayed synchronize, but a reopen does', async () => {
    const fixture = await createFixture()
    await enablePreviews(fixture, { accessMode: 'PUBLIC' })
    const sha1 = commitSha()
    const sha2 = commitSha()
    const opened = await webhook(prPayload(fixture, { action: 'opened', number: 13, sha: sha1 }))
    expect(opened.body.data.outcome).toBe('PREVIEW_ENQUEUED')
    const pushed = await webhook(
      prPayload(fixture, { action: 'synchronize', number: 13, sha: sha2 })
    )
    expect(pushed.body.data.outcome).toBe('PREVIEW_ENQUEUED')
    const [preview] = await previewsOf(fixture, 'live')
    expect(preview).toMatchObject({ status: 'ACTIVE', headSha: sha2, accessMode: 'PUBLIC' })
    const previewWorkerId = `${fixture.team}:pr-13--${fixture.worker}`

    const closed = await webhook(
      prPayload(fixture, { action: 'closed', number: 13, sha: sha2, merged: true })
    )
    expect(closed.body.data.outcome).toBe('PREVIEW_CLOSED')
    expect(await previewsOf(fixture, 'live')).toEqual([])
    const [history] = await previewsOf(fixture, 'all')
    expect(history).toMatchObject({ previewId: preview.previewId, status: 'CLOSED' })

    // A pre-close synchronize delivered for the first time after teardown
    // (fresh delivery id) must not recreate the preview or its worker.
    for (const staleSha of [sha1, sha2]) {
      const delayed = await webhook(
        prPayload(fixture, { action: 'synchronize', number: 13, sha: staleSha })
      )
      expect(delayed.status).toBe(202)
      expect(delayed.body.data.outcome).toBe('PREVIEW_IGNORED')
      expect(await previewsOf(fixture, 'live')).toEqual([])
      const rows = await pool.query('select status from plane_git_previews where binding_id=$1', [
        fixture.bindingId,
      ])
      expect(rows.rows).toEqual([{ status: 'CLOSED' }])
      const worker = await pool.query('select 1 from plane_workers where id=$1', [previewWorkerId])
      expect(worker.rows).toHaveLength(0)
    }

    // An explicit reopen still starts a fresh preview lifetime.
    const reopened = await webhook(
      prPayload(fixture, { action: 'reopened', number: 13, sha: sha2 })
    )
    expect(reopened.body.data.outcome).toBe('PREVIEW_ENQUEUED')
    const [fresh] = await previewsOf(fixture, 'live')
    expect(fresh.previewId).not.toBe(preview.previewId)
    expect(fresh).toMatchObject({ status: 'ACTIVE', headSha: sha2 })
  })

  it('ignores pull requests against other base branches', async () => {
    const fixture = await createFixture()
    await enablePreviews(fixture)
    await webhook(
      prPayload(fixture, { action: 'opened', number: 3, sha: commitSha(), base: 'dev' })
    )
    expect(await previewsOf(fixture)).toEqual([])
  })

  it('never auto-builds a fork: approval pins the exact head SHA', async () => {
    const fixture = await createFixture()
    await enablePreviews(fixture)
    const sha1 = commitSha()
    const opened = await webhook(
      prPayload(fixture, { action: 'opened', number: 9, sha: sha1, fork: true })
    )
    expect(opened.body.data.outcome).toBe('PREVIEW_AWAITING_APPROVAL')
    const [waiting] = await previewsOf(fixture)
    expect(waiting).toMatchObject({ status: 'AWAITING_APPROVAL', isFork: true })
    const awaitingStatus = await pool.query(
      `select state, context, description from plane_git_commit_statuses
        where preview_id=$1`,
      [waiting.previewId]
    )
    expect(awaitingStatus.rows).toEqual([
      {
        state: 'pending',
        context: 'openflare/preview',
        description: 'preview awaiting approval',
      },
    ])
    const noWorker = await pool.query('select 1 from plane_workers where id=$1', [
      `${fixture.team}:pr-9--${fixture.worker}`,
    ])
    expect(noWorker.rows).toHaveLength(0)
    const noJob = await pool.query('select 1 from plane_git_deployments where binding_id=$1', [
      fixture.bindingId,
    ])
    expect(noJob.rows).toHaveLength(0)

    // Any other label does not approve.
    const other = await webhook(
      prPayload(fixture, { action: 'labeled', number: 9, sha: sha1, fork: true, label: 'bug' })
    )
    expect(other.body.data.outcome).toBe('PREVIEW_IGNORED')

    // A stale SHA is refused.
    const stale = await api('POST', `${fixture.scope}/previews/${waiting.previewId}/approve`, {
      headSha: commitSha(),
    })
    expect(stale.status).toBe(409)
    expect(stale.body.error.code ?? stale.body.code).toBe('OF_PREVIEW_HEAD_CHANGED')

    const approved = await api('POST', `${fixture.scope}/previews/${waiting.previewId}/approve`, {
      headSha: sha1,
    })
    expect(approved.status).toBe(200)
    expect(approved.body.data.outcome).toBe('PREVIEW_ENQUEUED')
    expect(approved.body.data.preview).toMatchObject({ status: 'ACTIVE', approvedSha: sha1 })

    // A new fork commit needs a new approval.
    const sha2 = commitSha()
    const pushed = await webhook(
      prPayload(fixture, { action: 'synchronize', number: 9, sha: sha2, fork: true })
    )
    expect(pushed.body.data.outcome).toBe('PREVIEW_AWAITING_APPROVAL')

    // The configured label approves the current head.
    const labeled = await webhook(
      prPayload(fixture, {
        action: 'labeled',
        number: 9,
        sha: sha2,
        fork: true,
        label: 'safe-to-preview',
      })
    )
    expect(labeled.body.data.outcome).toBe('PREVIEW_ENQUEUED')
    const [active] = await previewsOf(fixture, 'live')
    expect(active).toMatchObject({ status: 'ACTIVE', headSha: sha2, approvedSha: sha2 })

    // Approving an ACTIVE preview is not a state transition.
    const invalid = await api('POST', `${fixture.scope}/previews/${active.previewId}/approve`, {
      headSha: sha2,
    })
    expect(invalid.status).toBe(409)
  })

  it('does not approve a fork from a label added by a read-only collaborator', async () => {
    const fixture = await createFixture()
    await enablePreviews(fixture)
    const sha = commitSha()
    const opened = await webhook(
      prPayload(fixture, { action: 'opened', number: 11, sha, fork: true })
    )
    expect(opened.body.data.outcome).toBe('PREVIEW_AWAITING_APPROVAL')
    const [waiting] = await previewsOf(fixture)
    expect(waiting).toMatchObject({ status: 'AWAITING_APPROVAL', approvedSha: null })

    const reply = (body: unknown) =>
      new Response(JSON.stringify(body), {
        headers: { 'content-type': 'application/json' },
      })
    githubBinding.setHandler((call) => {
      if (call.url.endsWith('/access_tokens')) return reply({ token: 'installation-token' })
      if (call.url.endsWith('/permission')) {
        return reply({ permission: 'read', role_name: 'read' })
      }
      return reply({})
    })

    const denied = await webhook(
      prPayload(fixture, {
        action: 'labeled',
        number: 11,
        sha,
        fork: true,
        label: 'safe-to-preview',
        sender: 'triage-user',
      })
    )
    expect(denied.body.data.outcome).toBe('PREVIEW_IGNORED')

    // The label never became an approval and no preview resource was created.
    const [stillWaiting] = await previewsOf(fixture)
    expect(stillWaiting).toMatchObject({
      status: 'AWAITING_APPROVAL',
      headSha: sha,
      approvedSha: null,
    })
    const noWorker = await pool.query('select 1 from plane_workers where id=$1', [
      `${fixture.team}:pr-11--${fixture.worker}`,
    ])
    expect(noWorker.rows).toHaveLength(0)
    const noJob = await pool.query('select 1 from plane_git_deployments where binding_id=$1', [
      fixture.bindingId,
    ])
    expect(noJob.rows).toHaveLength(0)
    expect(
      githubBinding.calls.some(
        (call) =>
          call.url.endsWith('/collaborators/triage-user/permission') &&
          call.headers.authorization === 'Bearer installation-token'
      )
    ).toBe(true)

    // A writer's label still approves the same head.
    githubBinding.setHandler()
    const allowed = await webhook(
      prPayload(fixture, {
        action: 'labeled',
        number: 11,
        sha,
        fork: true,
        label: 'safe-to-preview',
      })
    )
    expect(allowed.body.data.outcome).toBe('PREVIEW_ENQUEUED')
    const [active] = await previewsOf(fixture, 'live')
    expect(active).toMatchObject({ status: 'ACTIVE', headSha: sha, approvedSha: sha })
  })

  it('enforces the per-team concurrent preview quota', async () => {
    const fixture = await createFixture()
    await enablePreviews(fixture)
    const quota = await api('PATCH', `/api/v1/teams/${fixture.team}`, {
      quotas: { previewsMax: 1 },
    })
    expect(quota.status).toBe(200)
    expect(quota.body.data.team.quotas.previewsMax).toBe(1)

    await webhook(prPayload(fixture, { action: 'opened', number: 1, sha: commitSha() }))
    const sha = commitSha()
    const second = await webhook(prPayload(fixture, { action: 'opened', number: 2, sha }))
    expect(second.body.data.outcome).toBe('PREVIEW_BLOCKED')
    const blocked = (await previewsOf(fixture)).find((p) => p.prNumber === 2)
    expect(blocked).toMatchObject({ status: 'QUOTA_BLOCKED' })
    expect(blocked.statusReason).toContain('1/1')
    const blockedStatus = await pool.query(
      `select state, context, description from plane_git_commit_statuses
        where preview_id=$1`,
      [blocked.previewId]
    )
    expect(blockedStatus.rows).toEqual([
      {
        state: 'failure',
        context: 'openflare/preview',
        description: 'preview blocked: team preview quota reached',
      },
    ])

    // Freeing a slot lets the maintainer retry the blocked preview.
    const first = (await previewsOf(fixture)).find((p) => p.prNumber === 1)
    const deleted = await api('DELETE', `${fixture.scope}/previews/${first.previewId}`)
    expect(deleted.status).toBe(200)
    expect(deleted.body.data.preview.status).toBe('DELETED')
    const retry = await api('POST', `${fixture.scope}/previews/${blocked.previewId}/approve`, {
      headSha: sha,
    })
    expect(retry.status).toBe(200)
    expect(retry.body.data.preview.status).toBe('ACTIVE')
  })

  it('counts resource-owning app previews toward the shared team preview quota', async () => {
    const fixture = await createFixture()
    await enablePreviews(fixture)
    const quota = await api('PATCH', `/api/v1/teams/${fixture.team}`, {
      quotas: { previewsMax: 1 },
    })
    expect(quota.status).toBe(200)

    await pool.query(
      `insert into plane_git_previews
         (preview_id, binding_id, base_container_id, base_container_name, team_id, cell_id,
          provider, pr_number, is_fork, head_sha, target_type, preview_container_id,
          preview_container_name, hostname, access_mode, status, expires_at)
       values ($1,null,$2,$3,$4,$5,'github',88,false,$6,'app',$7,$8,$9,'PUBLIC','ACTIVE',
               now() + interval '1 day')`,
      [
        `pv${randomBytes(12).toString('hex')}`,
        `ctr_base_${randomBytes(5).toString('hex')}`,
        'shared-app',
        fixture.team,
        fixture.cell,
        'a'.repeat(40),
        `ctr_preview_${randomBytes(5).toString('hex')}`,
        'pr-88--shared-app',
        `pr-88--shared-app.${PREVIEW_DOMAIN}`,
      ]
    )

    const sha = commitSha()
    const res = await webhook(prPayload(fixture, { action: 'opened', number: 5, sha }))
    expect(res.body.data.outcome).toBe('PREVIEW_BLOCKED')
    const blocked = (await previewsOf(fixture)).find((p) => p.prNumber === 5)
    expect(blocked).toMatchObject({ status: 'QUOTA_BLOCKED' })
    expect(blocked.statusReason).toContain('Team preview quota reached (1/1)')
    const noWorker = await pool.query('select 1 from plane_workers where id=$1', [
      `${fixture.team}:pr-5--${fixture.worker}`,
    ])
    expect(noWorker.rows).toHaveLength(0)
  })

  it('enforces the team worker quota on preview Worker creation', async () => {
    const fixture = await createFixture()
    await enablePreviews(fixture)
    const quota = await api('PATCH', `/api/v1/teams/${fixture.team}`, {
      quotas: { workersMax: 1 },
    })
    expect(quota.status).toBe(200)

    // The production Worker already fills the one-worker budget, so the
    // preview must be refused instead of silently creating a second row.
    const res = await webhook(prPayload(fixture, { action: 'opened', number: 3, sha: commitSha() }))
    expect(res.body.data.outcome).toBe('PREVIEW_BLOCKED')
    const blocked = (await previewsOf(fixture)).find((p) => p.prNumber === 3)
    expect(blocked).toMatchObject({ status: 'QUOTA_BLOCKED' })
    expect(blocked.statusReason).toContain('1/1')
  })

  it('keeps preview Workers plane-owned and their names reserved', async () => {
    const fixture = await createFixture()
    await enablePreviews(fixture)
    await webhook(prPayload(fixture, { action: 'opened', number: 4, sha: commitSha() }))
    const previewName = `pr-4--${fixture.worker}`
    const workerPath = `/api/v1/cells/${fixture.cell}/teams/${fixture.team}/workers`

    const patch = await api('PATCH', `${workerPath}/${previewName}`, {
      compatibilityDate: '2025-01-01',
    })
    expect(patch.status).toBe(403)
    const del = await api('DELETE', `${workerPath}/${previewName}`)
    expect(del.status).toBe(403)
    const list = await api('GET', `/api/v1/cells/${fixture.cell}/workers?teamId=${fixture.team}`)
    expect(list.status).toBe(200)
    expect(JSON.stringify(list.body)).toContain(fixture.worker)
    expect(JSON.stringify(list.body)).not.toContain(previewName)
    const create = await api('POST', `/api/v1/cells/${fixture.cell}/workers`, {
      teamId: fixture.team,
      name: 'pr-99--squat',
    })
    // `--` is outside the canonical worker-name shape, so the preview label
    // can never be claimed: the name is refused before the reservation check.
    expect(create.status).toBe(400)
    expect(JSON.stringify(create.body)).toMatch(/Invalid request: name|reserved for previews/)
  })

  it('disabling previews and the orphan sweep tear down live previews', async () => {
    const fixture = await createFixture()
    await enablePreviews(fixture, { ttlSeconds: 3600 })
    await webhook(prPayload(fixture, { action: 'opened', number: 1, sha: commitSha() }))
    await webhook(prPayload(fixture, { action: 'opened', number: 2, sha: commitSha() }))

    // TTL expiry.
    await pool.query(
      `update plane_git_previews set expires_at=now() - interval '1 minute' where pr_number=1 and binding_id=$1`,
      [fixture.bindingId]
    )
    const report = await sweepPreviews({ pool })
    expect(report.marked).toBeGreaterThanOrEqual(1)
    const expired = (await previewsOf(fixture)).find((p) => p.prNumber === 1)
    expect(expired.status).toBe('EXPIRED')

    // Disabling tears down everything still live.
    const off = await api('PUT', `${fixture.scope}/preview-settings`, { enabled: false })
    expect(off.status).toBe(200)
    expect(off.body.data.tornDown).toBe(1)
    const all = await previewsOf(fixture)
    expect(all.find((p) => p.prNumber === 2).status).toBe('DELETED')

    // A binding removed out from under a live preview leaves an orphan the
    // sweep cleans up.
    await enablePreviews(fixture)
    await webhook(prPayload(fixture, { action: 'opened', number: 3, sha: commitSha() }))
    await pool.query('delete from plane_git_repositories where binding_id=$1', [fixture.bindingId])
    await sweepPreviews({ pool })
    const orphan = await pool.query(
      'select status, worker_id from plane_git_previews where pr_number=3 and base_worker_id=$1',
      [fixture.workerId]
    )
    expect(orphan.rows[0].status).toBe('ORPHANED')
    const orphanWorker = await pool.query('select 1 from plane_workers where id=$1', [
      orphan.rows[0].worker_id,
    ])
    expect(orphanWorker.rows).toHaveLength(0)
  })
})
