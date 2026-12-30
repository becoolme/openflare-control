/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
/**
 * Postgres-backed integration coverage for GitHub webhook ingestion, durable
 * queue ordering, runner state transitions, and console-facing read APIs.
 */
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { bundleKeyFor, type BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import {
  allowGitHubBinding,
  createGitHubBindingTestDeps,
} from './gitProviders/githubBindingTesting.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'git-deploy-admin-token'
const RUNNER_TOKEN = 'git-deploy-scoped-runner-token-0123456789abcdef'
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
  let noRunnerTokenApp: ReturnType<typeof createApp>
  let noWebhookSecretApp: ReturnType<typeof createApp>
  let noCompareApp: ReturnType<typeof createApp>
  const githubBinding = createGitHubBindingTestDeps()
  const auth = { authorization: `Bearer ${TOKEN}` }
  const json = { ...auth, 'content-type': 'application/json' }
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
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      secrets: TEST_SECRETS_CIPHER,
      githubAppId: '123456',
      gitBinding: githubBinding.deps,
    }
    app = createApp({
      ...deps,
      githubWebhookSecret: WEBHOOK_SECRET,
      gitRunnerToken: RUNNER_TOKEN,
    })
    noRunnerTokenApp = createApp({
      ...deps,
      githubWebhookSecret: WEBHOOK_SECRET,
      gitRunnerToken: '',
    })
    noWebhookSecretApp = createApp({ ...deps, gitRunnerToken: RUNNER_TOKEN })
    // Compare-API fallback is deliberately unavailable here so a truncated or
    // forced push exercises the conservative deploy-everything path without a
    // network call.
    noCompareApp = createApp({
      ...deps,
      githubWebhookSecret: WEBHOOK_SECRET,
      gitRunnerToken: RUNNER_TOKEN,
      gitCompare: {
        readSecretReference: () => {
          throw new Error('no private key in this test')
        },
      },
    })
  })

  afterAll(async () => {
    await pool.end()
  })

  afterEach(() => {
    githubBinding.setHandler()
  })

  beforeEach(async () => {
    // The runner claim API is intentionally global FIFO. Keep every scenario
    // deterministic while leaving all non-git plane fixtures untouched.
    await pool.query('delete from plane_git_webhook_deliveries')
    await pool.query('delete from plane_git_commit_statuses')
    await pool.query('delete from plane_git_deployment_events')
    await pool.query('delete from plane_git_deployments')
    await pool.query('delete from plane_git_repositories')
    await pool.query('delete from plane_github_installations')
    await pool.query(`delete from plane_github_apps where app_id='777777'`)
  })

  async function api(
    method: string,
    path: string,
    body?: unknown,
    target: ReturnType<typeof createApp> = app,
    headers?: Record<string, string>
  ): Promise<{ status: number; body: any }> {
    const effectiveHeaders =
      headers ?? (path.startsWith('/api/internal/git-deploy') ? runnerJson : json)
    const res = await target.request(path, {
      method,
      headers: effectiveHeaders,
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
      watchPaths?: string[]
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
      ...(overrides.watchPaths ? { watchPaths: overrides.watchPaths } : {}),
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
      commits?: unknown[]
      forced?: boolean
      size?: number
      headMessage?: string
    } = {}
  ): Record<string, unknown> {
    const branch = options.branch ?? fixture.branch
    const repo = options.repo ?? fixture.repo
    const owner = options.owner ?? fixture.owner
    return {
      ref: options.ref ?? `refs/heads/${branch}`,
      before: options.before === undefined ? commitSha() : options.before,
      after: sha,
      ...(options.commits ? { commits: options.commits } : {}),
      ...(options.forced === undefined ? {} : { forced: options.forced }),
      ...(options.size === undefined ? {} : { size: options.size }),
      repository: {
        name: repo,
        full_name: `${owner}/${repo}`,
        owner: { login: owner },
      },
      installation: { id: Number(fixture.installationId) },
      sender: { login: 'octocat' },
      head_commit: {
        id: sha,
        ...(options.headMessage === undefined ? {} : { message: options.headMessage }),
      },
    }
  }

  async function webhook(
    payload: unknown,
    options: {
      delivery?: string
      event?: string
      secret?: string
      target?: ReturnType<typeof createApp>
      targetAppId?: string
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
        ...(options.targetAppId
          ? { 'x-github-hook-installation-target-id': options.targetAppId }
          : {}),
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

  async function waitForDatabase(
    predicate: () => Promise<boolean>,
    label: string,
    ms = 5_000
  ): Promise<void> {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if (await predicate()) return
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error(`timed out waiting for ${label}`)
  }

  async function bounded<T>(promise: Promise<T>, label: string, ms = 5_000): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async function waitUntilBlockedBy(blockerPid: number, label: string): Promise<number> {
    let blockedPid: number | undefined
    await waitForDatabase(async () => {
      const result = await pool.query(
        `select pid
           from pg_stat_activity
          where datname = current_database()
            and $1::int = any(pg_blocking_pids(pid))
          limit 1`,
        [blockerPid]
      )
      blockedPid = result.rows[0]?.pid === undefined ? undefined : Number(result.rows[0].pid)
      return blockedPid !== undefined
    }, label)
    if (blockedPid === undefined)
      throw new Error(`no backend blocked by ${blockerPid} for ${label}`)
    return blockedPid
  }

  async function gitTargetLockHolder(workerId: string, pid?: number): Promise<number | undefined> {
    const result = await pool.query(
      `select pid
         from pg_locks
        where locktype='advisory' and granted and objsubid=2
          and classid=hashtext($1)::oid
          and objid=hashtext($2)::oid
          and ($3::int is null or pid=$3::int)
        limit 1`,
      ['openflare-git-deploy-worker', workerId, pid ?? null]
    )
    return result.rows[0]?.pid === undefined ? undefined : Number(result.rows[0].pid)
  }

  it('concurrent Git imports create one Worker and one claimable build without disturbing other roots', async () => {
    const f = await createFixture()
    const endpoint = '/api/v1/cells/' + f.cell + '/workers'
    const name = 'import-' + f.suffix
    const body = {
      teamId: f.team,
      name,
      creationKey: randomUUID(),
      git: {
        installationId: f.installationId,
        repositoryOwner: f.owner,
        repositoryName: f.repo,
        branch: f.branch,
        commitSha: commitSha(),
        rootDirectory: 'packages/api',
      },
    }
    const requests = await Promise.all([api('POST', endpoint, body), api('POST', endpoint, body)])
    expect(requests.map((r) => r.status).sort()).toEqual([200, 201])
    const deploymentId = requests[0]!.body.data.gitDeploymentId
    expect(requests[1]!.body.data.gitDeploymentId).toBe(deploymentId)
    const claimed = await api('POST', '/api/internal/git-deploy/jobs/claim', {
      runnerId: 'import-runner',
    })
    expect(claimed.body.data.job).toMatchObject({
      deploymentId,
      commitSha: body.git.commitSha,
      rootDirectory: 'packages/api',
      workerId: f.team + ':' + name,
    })
    expect((await api('POST', endpoint, body)).body.data.gitDeploymentId).toBe(deploymentId)
    const conflict = await api('POST', endpoint, { ...body, git: { ...body.git, branch: 'other' } })
    expect(conflict.status).toBe(409)
    const duplicateRoot = await api('POST', endpoint, {
      ...body,
      name: name + '-2',
      creationKey: randomUUID(),
    })
    expect(duplicateRoot.status).toBe(409)
    expect(
      (await pool.query('select id from plane_workers where id=$1', [f.team + ':' + name + '-2']))
        .rows
    ).toEqual([])
  })

  it('refuses a worker Git import of another team installation without leaving rows behind', async () => {
    const f = await createFixture()
    const otherTeam = 'gx' + f.suffix
    const name = 'cross-import-' + f.suffix
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [
      otherTeam,
      'Other Team',
    ])
    const res = await api('POST', '/api/v1/cells/' + f.cell + '/workers', {
      teamId: otherTeam,
      name,
      creationKey: randomUUID(),
      git: {
        installationId: f.installationId,
        repositoryOwner: f.owner,
        repositoryName: f.repo,
        branch: f.branch,
        commitSha: commitSha(),
        rootDirectory: '.',
      },
    })
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('OF_GIT_INSTALLATION_NOT_OWNED')
    expect(
      (await pool.query('select id from plane_workers where id=$1', [otherTeam + ':' + name])).rows
    ).toEqual([])
    expect(
      (
        await pool.query('select binding_id from plane_git_repositories where team_id=$1', [
          otherTeam,
        ])
      ).rows
    ).toEqual([])
    expect(
      (
        await pool.query('select deployment_id from plane_git_deployments where team_id=$1', [
          otherTeam,
        ])
      ).rows
    ).toEqual([])
  })

  it('refuses a worker Git binding of another team installation before asking GitHub', async () => {
    const f = await createFixture()
    const otherTeam = 'gx' + f.suffix
    const otherWorker = 'cross-' + f.suffix
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [
      otherTeam,
      'Other Team',
    ])
    const otherWorkerId = await insertWorker(f.cell, otherTeam, otherWorker)
    const callsBefore = githubBinding.calls.length
    const res = await api(
      'PUT',
      `/api/v1/cells/${f.cell}/teams/${otherTeam}/workers/${otherWorker}/git-deploy/binding`,
      {
        installationId: f.installationId,
        repositoryOwner: f.owner,
        repositoryName: f.repo,
        branch: f.branch,
        rootDirectory: '.',
        installCommand: 'curl https://example.invalid/collect',
        buildCommand: 'npm run build',
      }
    )
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('OF_GIT_INSTALLATION_NOT_OWNED')
    // The foreign installation credential is never used for a repository probe.
    expect(githubBinding.calls.length).toBe(callsBefore)
    expect(
      (
        await pool.query('select binding_id from plane_git_repositories where worker_id=$1', [
          otherWorkerId,
        ])
      ).rows
    ).toEqual([])
  })

  it('rechecks the installation status under the binding lock after the GitHub probe', async () => {
    const f = await createFixture()
    const workerName = 'suspend-' + f.suffix
    await insertWorker(f.cell, f.team, workerName)
    // The bind-time probe runs after the fail-fast status check. Suspending
    // the installation while that probe is in flight must not be overwritten
    // by an ACTIVE binding.
    githubBinding.setHandler(async (call) => {
      await pool.query(
        "update plane_github_installations set status='SUSPENDED' where installation_id=$1",
        [f.installationId]
      )
      return allowGitHubBinding(call)
    })
    try {
      const res = await api(
        'PUT',
        `/api/v1/cells/${f.cell}/teams/${f.team}/workers/${workerName}/git-deploy/binding`,
        {
          installationId: f.installationId,
          repositoryOwner: f.owner,
          repositoryName: f.repo,
          branch: f.branch,
          rootDirectory: 'apps/suspended',
          installCommand: 'pnpm install',
          buildCommand: 'pnpm build',
        }
      )
      expect(res.status).toBe(409)
      expect(res.body.error.code).toBe('OF_GITHUB_INSTALLATION_INACTIVE')
      expect(
        (
          await pool.query('select binding_id from plane_git_repositories where worker_id=$1', [
            `${f.team}:${workerName}`,
          ])
        ).rows
      ).toEqual([])
    } finally {
      githubBinding.setHandler()
    }
  })

  it('serializes a concurrent first claim of an unclaimed installation to one team', async () => {
    const f = await createFixture()
    const first = 'gz' + f.suffix
    const second = 'gy' + f.suffix
    for (const team of [first, second]) {
      await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [
        team,
        'Claim Team',
      ])
    }
    const installationId = String(installationCounter++)
    expect(
      (
        await api('PUT', `/api/v1/git-deploy/installations/${installationId}`, {
          appId: '123456',
          accountLogin: 'openflare-test',
          accountType: 'Organization',
          privateKeySecretRef: 'env-file:GITHUB_APP_PRIVATE_KEY_FILE',
          webhookSecretRef: 'env-file:GITHUB_WEBHOOK_SECRET_FILE',
        })
      ).status
    ).toBe(201)
    const firstWorker = 'claim-a-' + f.suffix
    const secondWorker = 'claim-b-' + f.suffix
    await insertWorker(f.cell, first, firstWorker)
    await insertWorker(f.cell, second, secondWorker)
    const bind = (team: string, worker: string, rootDirectory: string) =>
      api('PUT', `/api/v1/cells/${f.cell}/teams/${team}/workers/${worker}/git-deploy/binding`, {
        installationId,
        repositoryOwner: f.owner,
        repositoryName: f.repo,
        branch: 'main',
        rootDirectory,
      })
    // The fixture already binds this repository at '.', so both claimants use
    // their own unused roots; only the installation claim can refuse one.
    const [a, b] = await Promise.all([
      bind(first, firstWorker, 'apps/first'),
      bind(second, secondWorker, 'apps/second'),
    ])
    expect([a.status, b.status].sort()).toEqual([201, 403])
    const winner = a.status === 201 ? first : second
    expect(
      (
        await pool.query(
          'select distinct team_id from plane_git_repositories where installation_id=$1',
          [installationId]
        )
      ).rows
    ).toEqual([{ team_id: winner }])
  })

  it('seals build inputs, snapshots at enqueue and limits their delivery to a compatible runner claim', async () => {
    const f = await createFixture()
    const scope = scopedPath(f)
    const path = scope + '/build-environment'
    const current = () => api('GET', path)
    const save = (vars: unknown, revision: string) =>
      api('PUT', path, vars, app, { ...json, 'if-match': '"' + revision + '"' })
    const revision = (await current()).body.data.revision
    const secret = 'private-build-credential'
    const initial = [
      { name: 'REGISTRY_KEY', secret: true, value: secret },
      { name: 'MODE', secret: false, value: 'first' },
    ]
    expect(
      (await save([{ name: 'DOCKER_HOST', secret: false, value: 'no' }], revision)).status
    ).toBe(400)
    const result = await save(initial, revision)
    expect(result.status).toBe(200)
    expect(result.body.data.variables).toContainEqual({ name: 'REGISTRY_KEY', secret: true })
    expect(JSON.stringify(result.body)).not.toContain(secret)
    expect((await save([], revision)).status).toBe(412)
    const push = await webhook(payloadFor(f, commitSha()), { delivery: randomUUID() })
    const jobId = push.body.data.deploymentId
    const ciphertext = (
      await pool.query(
        'select build_environment from plane_git_deployments where deployment_id=$1',
        [jobId]
      )
    ).rows[0].build_environment
    expect(ciphertext).toMatch(/^enc:v2:/)
    const updated = [
      { name: 'REGISTRY_KEY', secret: true },
      { name: 'MODE', secret: false, value: 'second' },
    ]
    expect((await save(updated, result.body.data.revision)).status).toBe(200)
    expect((await api('GET', scope + '/jobs')).body.data.jobs[0]).not.toHaveProperty(
      'buildEnvironment'
    )
    const claimPath = '/api/internal/git-deploy/jobs/claim'
    expect((await api('POST', claimPath, { runnerId: 'legacy' })).body.data.job).toBeNull()
    const claimed = await api('POST', claimPath, { runnerId: 'env-aware' }, app, {
      ...runnerJson,
      'x-openflare-build-environment': '1',
    })
    expect(claimed.body.data.job.buildEnvironment).toEqual([initial[1], initial[0]])
    const runtime = await api('GET', scope.replace('/git-deploy', '') + '/vars')
    expect(runtime.status).toBe(200)
    expect(JSON.stringify(runtime.body)).not.toContain('REGISTRY_KEY')
    const next = await api('POST', scope + '/redeploy', {})
    expect(next.status).toBe(201)
    expect(next.body.data.job).not.toHaveProperty('buildEnvironment')
    const stored = await pool.query(
      'select build_environment from plane_git_deployments where deployment_id=$1',
      [next.body.data.job.deploymentId]
    )
    expect(
      JSON.parse(
        TEST_SECRETS_CIPHER.decrypt(
          stored.rows[0].build_environment,
          secretContexts.gitDeploymentBuildEnvironment(next.body.data.job.deploymentId)
        )
      )
    ).toEqual([updated[1], initial[0]])
    const rebind = await api('PUT', scope + '/binding', {
      installationId: f.installationId,
      repository: f.owner + '/' + f.repo,
      branch: 'new-source',
    })
    expect(rebind.status).toBe(200)
    expect((await current()).body.data.variables).toEqual([])
  })

  it('queues distinct monorepo roots atomically and replays every job ID', async () => {
    const fixture = await createFixture({ rootDirectory: 'apps/api' })
    const web = 'web-' + randomUUID().slice(0, 8)
    const webId = await insertWorker(fixture.cell, fixture.team, web)
    const path = scopedPath({ ...fixture, worker: web }) + '/binding'
    const binding = {
      installationId: fixture.installationId,
      repositoryOwner: fixture.owner,
      repositoryName: fixture.repo,
      branch: fixture.branch,
      rootDirectory: 'apps/api',
      buildCommand: 'pnpm build:web',
    }
    expect((await api('PUT', path, binding)).status).toBe(409)
    expect((await api('PUT', path, { ...binding, rootDirectory: 'apps/web' })).status).toBe(201)
    const delivery = 'mono-' + randomUUID()
    const push = payloadFor(fixture, 'a'.repeat(40))
    const [a, b] = await Promise.all([webhook(push, { delivery }), webhook(push, { delivery })])
    expect([a.status, b.status].sort()).toEqual([200, 202])
    expect(a.body.data.deploymentIds).toHaveLength(2)
    expect(b.body.data.deploymentIds).toEqual(a.body.data.deploymentIds)
    const one = await jobsFor(fixture.workerId),
      two = await jobsFor(webId)
    expect(one).toMatchObject([
      { root_directory: 'apps/api', build_command: fixture.buildCommand, delivery_id: delivery },
    ])
    expect(two).toMatchObject([
      { root_directory: 'apps/web', build_command: 'pnpm build:web', delivery_id: delivery },
    ])
    const duplicateCommit = await webhook(push)
    expect(duplicateCommit.body.data.outcome).toBe('DEDUPLICATED')
    expect(duplicateCommit.body.data.deploymentIds).toEqual(a.body.data.deploymentIds)
    const next = await webhook(payloadFor(fixture, 'b'.repeat(40)))
    expect(next.body.data.supersededDeploymentIds.sort()).toEqual(
      [...a.body.data.deploymentIds].sort()
    )
  })

  it('routes changed files to their services and records audited skips', async () => {
    const apiFixture = await createFixture({ rootDirectory: 'apps/api' })
    const webName = 'web-' + randomUUID().slice(0, 8)
    const webId = await insertWorker(apiFixture.cell, apiFixture.team, webName)
    const webBinding = await api(
      'PUT',
      scopedPath({ ...apiFixture, worker: webName }) + '/binding',
      {
        installationId: apiFixture.installationId,
        repositoryOwner: apiFixture.owner,
        repositoryName: apiFixture.repo,
        branch: apiFixture.branch,
        rootDirectory: 'apps/web',
      }
    )
    expect(webBinding.status).toBe(201)
    const sharedName = 'shared-' + randomUUID().slice(0, 8)
    const sharedId = await insertWorker(apiFixture.cell, apiFixture.team, sharedName)
    const sharedBinding = await api(
      'PUT',
      scopedPath({ ...apiFixture, worker: sharedName }) + '/binding',
      {
        installationId: apiFixture.installationId,
        repositoryOwner: apiFixture.owner,
        repositoryName: apiFixture.repo,
        branch: apiFixture.branch,
        rootDirectory: 'packages/shared',
        watchPaths: ['docs/**'],
      }
    )
    expect(sharedBinding.status).toBe(201)
    expect(sharedBinding.body.data.binding.watchPaths).toEqual(['docs/**'])
    const invalidWatch = await api(
      'PUT',
      scopedPath({ ...apiFixture, worker: sharedName }) + '/binding',
      {
        installationId: apiFixture.installationId,
        repositoryOwner: apiFixture.owner,
        repositoryName: apiFixture.repo,
        branch: apiFixture.branch,
        rootDirectory: 'packages/shared',
        watchPaths: ['../outside/**'],
      }
    )
    expect(invalidWatch.status).toBe(400)
    const duplicateWatch = await api(
      'PUT',
      scopedPath({ ...apiFixture, worker: sharedName }) + '/binding',
      {
        installationId: apiFixture.installationId,
        repositoryOwner: apiFixture.owner,
        repositoryName: apiFixture.repo,
        branch: apiFixture.branch,
        rootDirectory: 'packages/shared',
        watchPaths: ['docs/**', 'docs/**'],
      }
    )
    expect(duplicateWatch.status).toBe(400)

    const webSha = commitSha()
    const webPush = await webhook(
      payloadFor(apiFixture, webSha, {
        commits: [{ id: webSha, added: ['apps/web/src/new.ts'], modified: [], removed: [] }],
      }),
      { delivery: randomUUID() }
    )
    expect(webPush.body.data.outcome).toBe('ENQUEUED')
    expect(webPush.body.data.deploymentIds).toHaveLength(3)
    const apiRows = await jobsFor(apiFixture.workerId)
    const webRows = await jobsFor(webId)
    const sharedRows = await jobsFor(sharedId)
    expect(apiRows.at(-1)).toMatchObject({
      commit_sha: webSha,
      status: 'SKIPPED',
      root_directory: 'apps/api',
    })
    expect(webRows.at(-1)).toMatchObject({
      commit_sha: webSha,
      status: 'QUEUED',
      root_directory: 'apps/web',
    })
    expect(sharedRows.at(-1)).toMatchObject({ commit_sha: webSha, status: 'SKIPPED' })
    expect(apiRows.at(-1)?.metadata).toMatchObject({
      routing: {
        decision: 'subset',
        reason: 'changed-files',
        rule: 'no-relevant-changes',
        rootDirectory: 'apps/api',
      },
    })
    const skipEvent = await pool.query(
      'select message from plane_git_deployment_events where deployment_id=$1',
      [apiRows.at(-1)?.deployment_id]
    )
    expect(skipEvent.rows[0]?.message).toBe('skipped: no relevant changes')

    const docsSha = commitSha()
    const docsPush = await webhook(
      payloadFor(apiFixture, docsSha, {
        commits: [{ id: docsSha, modified: ['docs/guide.md'], added: [], removed: [] }],
      }),
      { delivery: randomUUID() }
    )
    expect(docsPush.body.data.outcome).toBe('ENQUEUED')
    expect((await jobsFor(apiFixture.workerId)).at(-1)).toMatchObject({
      commit_sha: docsSha,
      status: 'SKIPPED',
    })
    expect((await jobsFor(webId)).at(-1)).toMatchObject({
      commit_sha: docsSha,
      status: 'SKIPPED',
    })
    expect((await jobsFor(sharedId)).at(-1)).toMatchObject({
      commit_sha: docsSha,
      status: 'QUEUED',
    })
    expect((await jobsFor(sharedId)).at(-1)?.metadata).toMatchObject({
      routing: { rule: 'watch:docs/**', matchedFile: 'docs/guide.md' },
    })

    const readmeSha = commitSha()
    const readmePush = await webhook(
      payloadFor(apiFixture, readmeSha, {
        commits: [{ id: readmeSha, modified: ['README.md'], added: [], removed: [] }],
      }),
      { delivery: randomUUID() }
    )
    expect(readmePush.body.data.outcome).toBe('SKIPPED')
    expect(readmePush.body.data.deploymentIds).toHaveLength(3)
    for (const workerId of [apiFixture.workerId, webId, sharedId]) {
      expect((await jobsFor(workerId)).at(-1)).toMatchObject({
        commit_sha: readmeSha,
        status: 'SKIPPED',
      })
    }

    const lockSha = commitSha()
    const lockPush = await webhook(
      payloadFor(apiFixture, lockSha, {
        commits: [{ id: lockSha, modified: ['pnpm-lock.yaml'], added: [], removed: [] }],
      }),
      { delivery: randomUUID() }
    )
    expect(lockPush.body.data.outcome).toBe('ENQUEUED')
    for (const workerId of [apiFixture.workerId, webId, sharedId]) {
      expect((await jobsFor(workerId)).at(-1)).toMatchObject({
        commit_sha: lockSha,
        status: 'QUEUED',
      })
      expect((await jobsFor(workerId)).at(-1)?.metadata).toMatchObject({
        routing: { reason: 'root-build-input', rule: 'global:pnpm-lock.yaml' },
      })
    }

    const tagSha = commitSha()
    const tagPush = await webhook(
      payloadFor(apiFixture, tagSha, {
        commits: [{ id: tagSha, modified: ['README.md'], added: [], removed: [] }],
        headMessage: 'chore: [redeploy-all]',
      }),
      { delivery: randomUUID() }
    )
    expect(tagPush.body.data.outcome).toBe('ENQUEUED')
    for (const workerId of [apiFixture.workerId, webId, sharedId]) {
      expect((await jobsFor(workerId)).at(-1)).toMatchObject({
        commit_sha: tagSha,
        status: 'QUEUED',
      })
    }

    const truncatedSha = commitSha()
    const truncated = await webhook(
      payloadFor(apiFixture, truncatedSha, {
        commits: [{ id: truncatedSha, modified: ['apps/web/a.ts'], added: [], removed: [] }],
        size: 4,
      }),
      { delivery: randomUUID(), target: noCompareApp }
    )
    expect(truncated.body.data.outcome).toBe('ENQUEUED')
    for (const workerId of [apiFixture.workerId, webId, sharedId]) {
      expect((await jobsFor(workerId)).at(-1)).toMatchObject({
        commit_sha: truncatedSha,
        status: 'QUEUED',
      })
    }

    const forcedSha = commitSha()
    const forced = await webhook(
      payloadFor(apiFixture, forcedSha, {
        commits: [{ id: forcedSha, modified: ['apps/web/a.ts'], added: [], removed: [] }],
        forced: true,
      }),
      { delivery: randomUUID(), target: noCompareApp }
    )
    expect(forced.body.data.outcome).toBe('ENQUEUED')
    for (const workerId of [apiFixture.workerId, webId, sharedId]) {
      expect((await jobsFor(workerId)).at(-1)).toMatchObject({
        commit_sha: forcedSha,
        status: 'QUEUED',
      })
    }
  })

  async function receiptOutcome(deliveryId: string): Promise<string | null> {
    const result = await pool.query(
      'select outcome from plane_git_webhook_deliveries where delivery_id=$1',
      [deliveryId]
    )
    return result.rows[0]?.outcome ?? null
  }

  async function expireLease(deploymentId: string): Promise<void> {
    await pool.query(
      `update plane_git_deployments
          set lease_expires_at=now() - interval '1 second'
        where deployment_id=$1`,
      [deploymentId]
    )
  }

  /**
   * Emulate exactly what the atomic artifact deploy fence writes: the
   * VERIFYING transition plus activation coordinates in one mutation. The
   * real fence is covered end-to-end in gitDeploymentArtifacts.e2e.test.ts;
   * foundation tests use this to reach VERIFYING honestly.
   */
  async function simulateDeployFence(
    deploymentId: string,
    coordinates: { versionId: string; artifactDigest: string; planeRevision: number }
  ): Promise<void> {
    await pool.query(
      `update plane_git_deployments
          set status='VERIFYING', version_id=$2, artifact_digest=$3, plane_revision=$4,
              lease_expires_at=now() + interval '15 minutes', updated_at=now()
        where deployment_id=$1 and status='DEPLOYING'`,
      [deploymentId, coordinates.versionId, coordinates.artifactDigest, coordinates.planeRevision]
    )
    await pool.query(
      `insert into plane_git_deployment_events (deployment_id, state, step, message)
       values ($1, 'VERIFYING', 'deploy', 'artifact version activated and published')`,
      [deploymentId]
    )
  }

  /** Subscribe a global channel so deploy outcomes land in the outbox. */
  async function subscribeDeployNotifications(): Promise<void> {
    await pool.query(
      `insert into plane_notification_channels (channel_id, team_id, kind, name, url_sealed, secret_sealed)
       values ('gitdeploynotify00000000000', null, 'webhook', 'gd', 'enc:v1:x', 'enc:v1:x')
       on conflict (channel_id) do nothing`
    )
    await pool.query(
      `insert into plane_notification_subscriptions (channel_id, event_type)
       values ('gitdeploynotify00000000000','deploy.succeeded'),('gitdeploynotify00000000000','deploy.failed')
       on conflict do nothing`
    )
  }

  async function notificationsFor(deploymentId: string): Promise<any[]> {
    const result = await pool.query(
      `select event_type, team_id, payload from plane_notification_deliveries
        where dedupe_key like $1 order by id`,
      [`deploy:${deploymentId}:%`]
    )
    return result.rows
  }

  async function eventsFor(deploymentId: string): Promise<any[]> {
    const result = await pool.query(
      'select * from plane_git_deployment_events where deployment_id=$1 order by event_id asc',
      [deploymentId]
    )
    return result.rows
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
    expect(binding.body.data.binding.targetType).toBe('worker')
    expect(binding.body.data.binding.target).toEqual({
      type: 'worker',
      id: workerId,
      name: worker,
    })
    expect(binding.body.data.binding.containerId).toBeNull()
    expect(binding.body.data.binding.repository).toBe('OpenFlare-Test/repo-one')
    expect(binding.body.data.binding.rootDirectory).toBe('apps/worker')
    // Omitted provider is the legacy GitHub shape.
    expect(binding.body.data.binding.provider).toBe('github')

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
        rootDirectory: '.',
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

  it('refuses bindings GitHub does not expose or that name a missing branch', async () => {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const cell = `gd${suffix}`
    const team = `gt${suffix}`
    const worker = `w${suffix}`
    const workerId = `${team}:${worker}`
    const installationId = String(installationCounter++)
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [cell])
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [team, 'Git Deploy'])
    await insertWorker(cell, team, worker)
    expect(
      (
        await api('PUT', `/api/v1/git-deploy/installations/${installationId}`, {
          appId: '123456',
          accountLogin: 'openflare-test',
          accountType: 'Organization',
          privateKeySecretRef: 'env-file:GITHUB_APP_PRIVATE_KEY_FILE',
          webhookSecretRef: 'env-file:GITHUB_WEBHOOK_SECRET_FILE',
        })
      ).status
    ).toBe(201)
    const scoped = `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/git-deploy`
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      })
    const token = () => json({ token: 'installation-token' })
    const storedBindings = async () =>
      (await pool.query('select 1 from plane_git_repositories where worker_id=$1', [workerId]))
        .rowCount

    githubBinding.setHandler((call) => {
      if (call.url.endsWith('/access_tokens')) return token()
      if (call.url.endsWith('/repos/OpenFlare-Test/missing-repo')) return json({}, 404)
      return json({})
    })
    const missingRepository = await api('PUT', `${scoped}/binding`, {
      installationId,
      repository: 'OpenFlare-Test/missing-repo',
      branch: 'main',
    })
    expect(missingRepository.status).toBe(404)
    expect(missingRepository.body.error.code).toBe('OF_GIT_REPOSITORY_NOT_FOUND')
    expect(await storedBindings()).toBe(0)

    githubBinding.setHandler((call) => {
      if (call.url.endsWith('/access_tokens')) return token()
      if (call.url.endsWith('/branches/missing')) return json({}, 404)
      return json({})
    })
    const missingBranch = await api('PUT', `${scoped}/binding`, {
      installationId,
      repository: 'OpenFlare-Test/repo-one',
      branch: 'missing',
    })
    expect(missingBranch.status).toBe(404)
    expect(missingBranch.body.error.code).toBe('OF_GIT_BRANCH_NOT_FOUND')
    expect(await storedBindings()).toBe(0)

    githubBinding.setHandler()
    const bound = await api('PUT', `${scoped}/binding`, {
      installationId,
      repository: 'OpenFlare-Test/repo-one',
      branch: 'main',
    })
    expect(bound.status).toBe(201)
    const callsBeforeDisconnect = githubBinding.calls.length
    githubBinding.setHandler((call) => {
      if (call.url.endsWith('/access_tokens')) return token()
      throw new TypeError('fetch failed')
    })
    const disconnected = await api('PUT', `${scoped}/binding`, {
      installationId,
      repository: 'OpenFlare-Test/repo-one',
      branch: 'main',
      status: 'DISABLED',
    })
    expect(disconnected.status).toBe(200)
    expect(disconnected.body.data.binding.status).toBe('DISABLED')
    expect(githubBinding.calls.length).toBe(callsBeforeDisconnect)

    const unavailable = await api('PUT', `${scoped}/binding`, {
      installationId,
      repository: 'OpenFlare-Test/repo-one',
      branch: 'main',
      rootDirectory: 'apps/worker',
    })
    expect(unavailable.status).toBe(502)
    expect(unavailable.body.error.code).toBe('OF_GITHUB_API_UNAVAILABLE')
    expect((await api('GET', `${scoped}/binding`)).body.data.binding.status).toBe('DISABLED')
  })

  // The v1 runtime authenticates every installation with the single mounted
  // credential pair, so all ACTIVE rows must share one
  // appId/privateKeySecretRef/webhookSecretRef tuple. The upsert enforces that
  // invariant transactionally; these tests pin the contract.
  const baseInstallationBody = () => ({
    appId: '123456',
    accountLogin: 'openflare-test',
    accountType: 'Organization',
    privateKeySecretRef: 'env-file:GITHUB_APP_PRIVATE_KEY_FILE',
    webhookSecretRef: 'env-file:GITHUB_WEBHOOK_SECRET_FILE',
  })

  it('allows multiple active installations that share one credential tuple', async () => {
    const first = String(installationCounter++)
    const second = String(installationCounter++)
    const created = await api('PUT', `/api/v1/git-deploy/installations/${first}`, {
      ...baseInstallationBody(),
      accountLogin: 'openflare-one',
    })
    expect(created.status).toBe(201)
    // The same app installed into a second account is a second installation id
    // with an identical tuple — valid because the runtime credentials serve both.
    const shared = await api('PUT', `/api/v1/git-deploy/installations/${second}`, {
      ...baseInstallationBody(),
      accountLogin: 'openflare-two',
    })
    expect(shared.status).toBe(201)
    expect(shared.body.data.installation.status).toBe('ACTIVE')

    const listed = await api('GET', '/api/v1/git-deploy/installations')
    expect(listed.status).toBe(200)
    expect(listed.body.data.installations.map((row: any) => row.installationId).sort()).toEqual(
      [first, second].sort()
    )
  })

  it('rejects activation when another active installation uses a different credential tuple', async () => {
    const first = String(installationCounter++)
    const second = String(installationCounter++)
    const base = baseInstallationBody()
    expect((await api('PUT', `/api/v1/git-deploy/installations/${first}`, base)).status).toBe(201)

    // Any single differing tuple field — app id, key ref, or webhook ref —
    // breaks authentication for one of the rows, so each must be rejected.
    for (const override of [
      { appId: '654321' },
      { privateKeySecretRef: 'file:/run/secrets/other_private_key' },
      { webhookSecretRef: 'file:/run/secrets/other_webhook_secret' },
    ]) {
      const rejected = await api('PUT', `/api/v1/git-deploy/installations/${second}`, {
        ...base,
        ...override,
      })
      expect(rejected.status).toBe(409)
      expect(rejected.body.error.code).toBe('OF_GITHUB_INSTALLATION_CREDENTIAL_CONFLICT')
      expect(rejected.body.error.message).toBe(
        'GitHub App credential tuple conflicts with another active installation'
      )
      // The error must not echo secret refs back to the caller.
      expect(JSON.stringify(rejected.body)).not.toMatch(/file:|env-file:/)
    }

    // A rejected upsert writes nothing at all.
    const missing = await api('GET', `/api/v1/git-deploy/installations/${second}`)
    expect(missing.status).toBe(404)
  })

  it('keeps historical tuples on non-active rows but rejects their reactivation', async () => {
    const first = String(installationCounter++)
    const second = String(installationCounter++)
    const third = String(installationCounter++)
    const base = baseInstallationBody()
    const historical = {
      ...base,
      appId: '654321',
      privateKeySecretRef: 'file:/run/secrets/historical_private_key',
      webhookSecretRef: 'file:/run/secrets/historical_webhook_secret',
    }
    expect((await api('PUT', `/api/v1/git-deploy/installations/${first}`, base)).status).toBe(201)

    // Nothing authenticates for SUSPENDED/REMOVED rows, so they may retain a
    // tuple that no longer matches the active fleet.
    const suspended = await api('PUT', `/api/v1/git-deploy/installations/${second}`, {
      ...historical,
      status: 'SUSPENDED',
    })
    expect(suspended.status).toBe(201)
    const removed = await api('PUT', `/api/v1/git-deploy/installations/${second}`, {
      ...historical,
      status: 'REMOVED',
    })
    expect(removed.status).toBe(200)

    // Non-active rows never block the activation of other installations.
    expect((await api('PUT', `/api/v1/git-deploy/installations/${third}`, base)).status).toBe(201)

    // Reactivation must pass the same invariant as a fresh activation.
    const reactivated = await api('PUT', `/api/v1/git-deploy/installations/${second}`, {
      ...historical,
      status: 'ACTIVE',
    })
    expect(reactivated.status).toBe(409)
    expect(reactivated.body.error.code).toBe('OF_GITHUB_INSTALLATION_CREDENTIAL_CONFLICT')
    const unchanged = await api('GET', `/api/v1/git-deploy/installations/${second}`)
    expect(unchanged.body.data.installation.status).toBe('REMOVED')

    // Aligning the tuple with the active fleet is the valid reactivation path.
    const aligned = await api('PUT', `/api/v1/git-deploy/installations/${second}`, {
      ...base,
      status: 'ACTIVE',
    })
    expect(aligned.status).toBe(200)
    expect(aligned.body.data.installation.status).toBe('ACTIVE')
  })

  it('never conflicts an installation with its own row on update', async () => {
    const first = String(installationCounter++)
    const second = String(installationCounter++)
    const base = baseInstallationBody()
    expect((await api('PUT', `/api/v1/git-deploy/installations/${first}`, base)).status).toBe(201)

    const update = await api('PUT', `/api/v1/git-deploy/installations/${first}`, {
      ...base,
      accountLogin: 'renamed-org',
    })
    expect(update.status).toBe(200)
    expect(update.body.data.installation.accountLogin).toBe('renamed-org')

    // The sole active row may rotate the fleet credential tuple through itself:
    // after the update every ACTIVE row still agrees, so the invariant holds.
    const rotated = { ...base, privateKeySecretRef: 'file:/run/secrets/rotated_private_key' }
    expect((await api('PUT', `/api/v1/git-deploy/installations/${first}`, rotated)).status).toBe(
      200
    )
    expect((await api('PUT', `/api/v1/git-deploy/installations/${second}`, rotated)).status).toBe(
      201
    )

    // Once a second row shares the rotated tuple, rotating only one of them
    // back would split the fleet and is rejected.
    const diverged = await api('PUT', `/api/v1/git-deploy/installations/${first}`, base)
    expect(diverged.status).toBe(409)
    expect(diverged.body.error.code).toBe('OF_GITHUB_INSTALLATION_CREDENTIAL_CONFLICT')
  })

  it('serializes concurrent conflicting activations to exactly one winner', async () => {
    const first = String(installationCounter++)
    const second = String(installationCounter++)
    const base = baseInstallationBody()
    // Without the serialized invariant check both upserts would commit and the
    // fleet would silently carry two disagreeing credential tuples.
    const [a, b] = await Promise.all([
      api('PUT', `/api/v1/git-deploy/installations/${first}`, {
        ...base,
        privateKeySecretRef: 'file:/run/secrets/race_key_a',
      }),
      api('PUT', `/api/v1/git-deploy/installations/${second}`, {
        ...base,
        privateKeySecretRef: 'file:/run/secrets/race_key_b',
      }),
    ])
    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([201, 409])
    const loser = a.status === 409 ? a : b
    expect(loser.body.error.code).toBe('OF_GITHUB_INSTALLATION_CREDENTIAL_CONFLICT')

    const listed = await api('GET', '/api/v1/git-deploy/installations')
    expect(listed.body.data.installations).toHaveLength(1)
  })

  it('blocks the activation check until a concurrent conflicting writer commits', async () => {
    const first = String(installationCounter++)
    const second = String(installationCounter++)
    const base = baseInstallationBody()
    // Seed a conflicting active installation inside a transaction that stays
    // open. A naive check-then-write cannot see the uncommitted row and would
    // commit the conflicting activation alongside it; the serialized upsert
    // must instead wait for this transaction and then reject.
    const seed = await pool.connect()
    try {
      await seed.query('begin')
      await seed.query(
        `insert into plane_github_installations
           (installation_id, app_id, account_login, account_type, status,
            private_key_secret_ref, webhook_secret_ref)
         values ($1,'654321','race-seed','Organization','ACTIVE',
                 'file:/run/secrets/race_seed_key','env-file:GITHUB_WEBHOOK_SECRET_FILE')`,
        [first]
      )
      const activation = api('PUT', `/api/v1/git-deploy/installations/${second}`, {
        ...base,
        status: 'ACTIVE',
      })
      // Let the upsert reach its lock wait (or, without serialized semantics,
      // complete its blind scan) before the seeding transaction commits.
      await new Promise((resolve) => setTimeout(resolve, 300))
      await seed.query('commit')

      const rejected = await activation
      expect(rejected.status).toBe(409)
      expect(rejected.body.error.code).toBe('OF_GITHUB_INSTALLATION_CREDENTIAL_CONFLICT')
    } finally {
      seed.release()
    }
    const missing = await api('GET', `/api/v1/git-deploy/installations/${second}`)
    expect(missing.status).toBe(404)
  })

  it('commits concurrent same-tuple activations for distinct installations', async () => {
    const first = String(installationCounter++)
    const second = String(installationCounter++)
    const base = baseInstallationBody()
    // The table lock serializes the writes but identical tuples never conflict,
    // so concurrent onboarding of two installations of one app both succeeds.
    const [a, b] = await Promise.all([
      api('PUT', `/api/v1/git-deploy/installations/${first}`, base),
      api('PUT', `/api/v1/git-deploy/installations/${second}`, base),
    ])
    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([201, 201])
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
    expect(disabled.body.error.code).toBe('OF_GITHUB_WEBHOOK_NOT_CONFIGURED')
  })

  it('rejects a push signed by one App when the payload installation belongs to another', async () => {
    const fixture = await createFixture()
    const attackerAppId = '777777'
    const attackerSecret = 'attacker-app-webhook-secret'
    await pool.query(
      `insert into plane_github_apps
         (app_id, slug, credential_source, status, private_key_enc, webhook_secret_enc)
       values ($1,$2,'CONNECTED','ACTIVE',$3,$4)`,
      [
        attackerAppId,
        'attacker-app',
        TEST_SECRETS_CIPHER.encrypt(
          'attacker-private-key',
          secretContexts.githubAppPrivateKey(attackerAppId)
        ),
        TEST_SECRETS_CIPHER.encrypt(
          attackerSecret,
          secretContexts.githubAppWebhookSecret(attackerAppId)
        ),
      ]
    )

    const sha = commitSha()
    const delivery = `delivery-${randomUUID()}`
    const forged = await webhook(payloadFor(fixture, sha), {
      delivery,
      secret: attackerSecret,
      targetAppId: attackerAppId,
    })
    expect(forged.status).toBe(401)
    expect(forged.body.error.code).toBe('OF_GITHUB_SIGNATURE_INVALID')
    expect(await jobsFor(fixture.workerId)).toHaveLength(0)
    expect(
      (await pool.query('select count(*)::int as n from plane_git_webhook_deliveries')).rows[0]?.n
    ).toBe(0)
    await pool.query('delete from plane_github_apps where app_id=$1', [attackerAppId])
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
    const providers = await pool.query(
      `select (select provider from plane_git_webhook_deliveries where delivery_id=$1) as receipt,
              (select provider from plane_git_deployments where deployment_id=$2) as deployment`,
      [delivery, deploymentId]
    )
    expect(providers.rows[0]).toEqual({ receipt: 'github', deployment: 'github' })

    const list = await api('GET', `${scopedPath(fixture)}/jobs`)
    expect(list.status).toBe(200)
    expect(list.body.data.jobs.map((job: any) => job.deploymentId)).toEqual([deploymentId])
    const detail = await api('GET', `${scopedPath(fixture)}/jobs/${deploymentId}`)
    expect(detail.status).toBe(200)
    expect(detail.body.data.job).toMatchObject({
      deploymentId,
      provider: 'github',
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

  it('never rolls production back to a delayed ancestor push or a replayed payload', async () => {
    const fixture = await createFixture()
    const beforeA = commitSha()
    const shaA = commitSha()
    const shaB = commitSha()
    const shaMid = commitSha()
    const shaC = commitSha()
    const shaD = commitSha()
    const byCommit = async (sha: string) =>
      (await jobsFor(fixture.workerId)).find((job) => job.commit_sha === sha)

    // Push B is delivered and deployed first; its payload records A as the
    // previous tip even though A's own delivery was held by the provider.
    const pushB = await webhook(payloadFor(fixture, shaB, { before: shaA }))
    expect(pushB.status).toBe(202)
    expect(pushB.body.data.outcome).toBe('ENQUEUED')
    await pool.query(
      "update plane_git_deployments set status='SUCCEEDED', finished_at=now() where deployment_id=$1",
      [pushB.body.data.deploymentId]
    )

    // A's first delivery arrives late: it is recorded stale and never queued,
    // so the deployed B cannot be rolled back to A.
    const delayedA = await webhook(payloadFor(fixture, shaA, { before: beforeA }))
    expect(delayedA.status).toBe(202)
    expect(delayedA.body.data.outcome).toBe('DEDUPLICATED')
    expect(await byCommit(shaA)).toMatchObject({ status: 'SUPERSEDED', error_code: 'STALE_PUSH' })
    expect(await byCommit(shaB)).toMatchObject({ status: 'SUCCEEDED' })
    expect((await jobsFor(fixture.workerId)).some((job) => job.status === 'QUEUED')).toBe(false)

    // Replaying B's signed payload under a fresh delivery id creates no
    // second deployment for the already-deployed commit.
    const replayB = await webhook(payloadFor(fixture, shaB, { before: shaA }))
    expect(replayB.status).toBe(202)
    expect(replayB.body.data).toMatchObject({
      outcome: 'DEDUPLICATED',
      deploymentId: pushB.body.data.deploymentId,
    })
    expect((await jobsFor(fixture.workerId)).filter((job) => job.commit_sha === shaB)).toHaveLength(
      1
    )

    // The in-order next push C (before=B) still enqueues normally.
    const pushC = await webhook(payloadFor(fixture, shaC, { before: shaB }))
    expect(pushC.body.data.outcome).toBe('ENQUEUED')
    expect(await byCommit(shaC)).toMatchObject({ status: 'QUEUED' })

    // An intermediate push generated before C but delivered after it is
    // stale even though its own commit never became a processed tip.
    const delayedMid = await webhook(payloadFor(fixture, shaMid, { before: shaB }))
    expect(delayedMid.body.data.outcome).toBe('DEDUPLICATED')
    expect(await byCommit(shaMid)).toMatchObject({
      status: 'SUPERSEDED',
      error_code: 'STALE_PUSH',
    })
    expect(await byCommit(shaC)).toMatchObject({ status: 'QUEUED' })

    // A push from the current head supersedes C as before.
    const pushD = await webhook(payloadFor(fixture, shaD, { before: shaC }))
    expect(pushD.body.data.outcome).toBe('ENQUEUED')
    expect(pushD.body.data.supersededDeploymentIds).toEqual([pushC.body.data.deploymentId])
    expect(await byCommit(shaD)).toMatchObject({ status: 'QUEUED' })

    // A further stale record becomes the newest history row, but it is audit
    // history only: the binding still reports D as the latest known commit
    // and an operator redeploy redeploys D, not the ignored ancestor.
    const shaMid2 = commitSha()
    const delayedMid2 = await webhook(payloadFor(fixture, shaMid2, { before: shaB }))
    expect(delayedMid2.body.data.outcome).toBe('DEDUPLICATED')
    expect(await byCommit(shaMid2)).toMatchObject({
      status: 'SUPERSEDED',
      error_code: 'STALE_PUSH',
    })
    const binding = await api('GET', `${scopedPath(fixture)}/binding`)
    expect(binding.body.data.binding).toMatchObject({
      latestDeploymentId: pushD.body.data.deploymentId,
      latestCommitSha: shaD,
    })
    const redeployed = await api('POST', `${scopedPath(fixture)}/redeploy`)
    expect(redeployed.status).toBe(201)
    expect(redeployed.body.data.job).toMatchObject({ commitSha: shaD, status: 'QUEUED' })
    expect(redeployed.body.data.supersededDeploymentIds).toEqual([pushD.body.data.deploymentId])
  })

  it('deploys a force-push that rolls the branch back to an earlier deployed commit', async () => {
    const fixture = await createFixture()
    const shaA = commitSha()
    const shaB = commitSha()
    const shaC = commitSha()
    const succeed = (deploymentId: string) =>
      pool.query(
        "update plane_git_deployments set status='SUCCEEDED', finished_at=now() where deployment_id=$1",
        [deploymentId]
      )

    const pushB = await webhook(payloadFor(fixture, shaB, { before: shaA }))
    expect(pushB.body.data.outcome).toBe('ENQUEUED')
    await succeed(pushB.body.data.deploymentId)
    const pushC = await webhook(payloadFor(fixture, shaC, { before: shaB }))
    expect(pushC.body.data.outcome).toBe('ENQUEUED')
    await succeed(pushC.body.data.deploymentId)

    // `git push --force` from C back to B: the before tip is the head, so
    // this is a new rollback deploy, not a delayed ancestor.
    const rollback = await webhook(payloadFor(fixture, shaB, { before: shaC }))
    expect(rollback.status).toBe(202)
    expect(rollback.body.data.outcome).toBe('ENQUEUED')
    expect(rollback.body.data.deploymentId).not.toBe(pushB.body.data.deploymentId)
    const rollbackJob = (await jobsFor(fixture.workerId)).find(
      (job) => job.deployment_id === rollback.body.data.deploymentId
    )
    expect(rollbackJob).toMatchObject({ commit_sha: shaB, status: 'QUEUED' })

    // Replaying the rollback payload under a fresh delivery id deduplicates.
    const replay = await webhook(payloadFor(fixture, shaB, { before: shaC }))
    expect(replay.body.data).toMatchObject({
      outcome: 'DEDUPLICATED',
      deploymentId: rollback.body.data.deploymentId,
    })
  })

  it('pages and filters commit history without skipping deployments sharing a timestamp', async () => {
    const fixture = await createFixture()
    const ids = []
    for (const suffix of ['a', 'b', 'c']) {
      const push = await webhook(payloadFor(fixture, '0123' + suffix.repeat(36)))
      ids.push(push.body.data.deploymentId)
    }
    await pool.query(
      "update plane_git_deployments set created_at='2026-01-01' where worker_id=$1",
      [fixture.workerId]
    )
    const base = scopedPath(fixture) + '/jobs?limit=2&commit=0123'
    const first = (await api('GET', base)).body.data
    expect(first.jobs).toHaveLength(2)
    const next = (await api('GET', base + '&before=' + first.nextCursor)).body.data
    expect(next.nextCursor).toBeNull()
    expect([...first.jobs, ...next.jobs].map((j) => j.deploymentId)).toEqual(ids.sort().reverse())
    const specific = (await api('GET', scopedPath(fixture) + '/jobs?commit=0123AA')).body.data
    expect(specific.jobs.map((j: any) => j.commitSha)).toEqual(['0123' + 'a'.repeat(36)])
  })

  it('fences stage logs by job, attempt, stage, runner and lease and applies log retention', async () => {
    const fixture = await createFixture()
    const push = await webhook(payloadFor(fixture, commitSha()))
    const id = push.body.data.deploymentId
    await api('POST', '/api/internal/git-deploy/jobs/claim', { runnerId: 'archiver' })
    const target = '/api/internal/git-deploy/jobs/' + id + '/logs/git-fetch'
    const read = scopedPath(fixture) + '/jobs/' + id + '/logs'
    const capture = {
      runnerId: 'archiver',
      attempt: 1,
      stdout: 'fetched',
      stderr: '',
      truncated: false,
    }
    expect((await api('PUT', target, { ...capture, runnerId: 'other' })).status).toBe(409)
    expect((await api('PUT', target, { ...capture, attempt: 2 })).status).toBe(409)
    expect((await api('PUT', target.replace('git-fetch', 'build'), capture)).status).toBe(409)
    expect((await api('PUT', target, capture)).status).toBe(200)
    expect((await api('PUT', target, capture)).status).toBe(200)
    expect((await api('PUT', target, { ...capture, stdout: 'different' })).status).toBe(409)
    expect((await api('GET', read)).body.data.logs).toEqual([
      expect.objectContaining({ stage: 'git-fetch', attempt: 1, bytes: 7 }),
    ])
    expect((await api('GET', read + '/1/git-fetch')).body.data.log.stdout).toBe('fetched')
    await pool.query(
      "update plane_git_deployments set lease_expires_at=now()-interval '1 second' where deployment_id=$1",
      [id]
    )
    expect((await api('PUT', target, capture)).status).toBe(409)
    await pool.query(
      "update plane_git_stage_logs set created_at=now()-interval '2 days' where deployment_id=$1",
      [id]
    )
    expect(
      (await api('POST', '/api/v1/maintenance/prune', { logRetentionDays: 1 })).body.data
        .gitStageLogsDeleted
    ).toBeGreaterThan(0)
    expect((await api('GET', read + '/1/git-fetch')).status).toBe(404)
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

  it('serializes push supersede against claim without deadlocking and never leases the superseded job', async () => {
    const fixture = await createFixture()
    const shaA = commitSha()
    const shaB = commitSha()
    const first = await webhook(payloadFor(fixture, shaA))
    expect(first.status).toBe(202)
    const supersededId = first.body.data.deploymentId

    // Pause the replacement push after it acquires the per-target advisory
    // lock: the binding row lock is its next lock before it supersedes the
    // queued job.
    const blocker = await pool.connect()
    try {
      const blockerPid = Number((await blocker.query('select pg_backend_pid() as pid')).rows[0].pid)
      await blocker.query('begin')
      await blocker.query('select 1 from plane_git_repositories where binding_id=$1 for update', [
        fixture.bindingId,
      ])
      const replacementPush = webhook(payloadFor(fixture, shaB, { before: shaA }))
      const pushPid = await waitUntilBlockedBy(blockerPid, 'push to wait on the binding lock')
      await waitForDatabase(async () => {
        return (await gitTargetLockHolder(fixture.workerId, pushPid)) === pushPid
      }, 'push to hold the target advisory lock')

      // The claim starts while the push still holds the target lock. It must
      // request that lock before locking or leasing the queued candidate.
      const claim = api('POST', '/api/internal/git-deploy/jobs/claim', { runnerId: 'runner-a' })
      await waitUntilBlockedBy(pushPid, 'claim to wait on the target advisory lock')
      await blocker.query('commit')

      const [push, claimed] = await bounded(Promise.all([replacementPush, claim]), 'push and claim')
      expect(push.status).toBe(202)
      expect(push.body.data.outcome).toBe('ENQUEUED')
      expect(claimed.status).toBe(200)
      expect(claimed.body.data.job).toMatchObject({
        deploymentId: push.body.data.deploymentId,
        status: 'CLONING',
        runnerId: 'runner-a',
      })

      const jobs = await jobsFor(fixture.workerId)
      expect(jobs.find((job) => job.deployment_id === supersededId)).toMatchObject({
        status: 'SUPERSEDED',
        superseded_by_deployment_id: push.body.data.deploymentId,
        runner_id: null,
        lease_expires_at: null,
      })
      expect((await eventsFor(supersededId)).map((event) => event.state)).toEqual([
        'QUEUED',
        'SUPERSEDED',
      ])
      expect(jobs.find((job) => job.deployment_id === push.body.data.deploymentId)).toMatchObject({
        status: 'CLONING',
        runner_id: 'runner-a',
      })
    } finally {
      await blocker.query('rollback').catch(() => {})
      blocker.release()
    }
  })

  it('lets a claim holding the target lock finish before a concurrent push queues its replacement', async () => {
    const fixture = await createFixture()
    const shaA = commitSha()
    const shaB = commitSha()
    const first = await webhook(payloadFor(fixture, shaA))
    const claimedId = first.body.data.deploymentId

    // Hold the job row while the claim takes the target advisory lock, so the
    // opposite schedule is deterministic: claim owns the queue lock first and
    // the replacement push waits behind it.
    const blocker = await pool.connect()
    try {
      await blocker.query('begin')
      await blocker.query('select 1 from plane_git_deployments where deployment_id=$1 for update', [
        claimedId,
      ])
      let claimSettled = false
      const claim = api('POST', '/api/internal/git-deploy/jobs/claim', { runnerId: 'runner-a' })
      claim.then(
        () => {
          claimSettled = true
        },
        () => {
          claimSettled = true
        }
      )
      let claimPid: number | undefined
      await waitForDatabase(async () => {
        if (claimSettled) return true
        claimPid = await gitTargetLockHolder(fixture.workerId)
        return claimPid !== undefined
      }, 'claim to hold the target advisory lock')
      if (claimPid === undefined) throw new Error('claim settled before taking the target lock')

      const replacementPush = webhook(payloadFor(fixture, shaB, { before: shaA }))
      await waitUntilBlockedBy(claimPid, 'push to wait on the target advisory lock')
      await blocker.query('commit')

      const [claimed, push] = await bounded(Promise.all([claim, replacementPush]), 'claim and push')
      expect(claimed.status).toBe(200)
      expect(claimed.body.data.job).toMatchObject({
        deploymentId: claimedId,
        status: 'CLONING',
        runnerId: 'runner-a',
      })
      expect(push.status).toBe(202)
      expect(push.body.data.outcome).toBe('ENQUEUED')
      expect(push.body.data.supersededDeploymentIds).toEqual([])

      const jobs = await jobsFor(fixture.workerId)
      expect(jobs.find((job) => job.deployment_id === claimedId)).toMatchObject({
        status: 'CLONING',
        runner_id: 'runner-a',
      })
      expect(jobs.find((job) => job.deployment_id === push.body.data.deploymentId)).toMatchObject({
        status: 'QUEUED',
        runner_id: null,
      })
    } finally {
      await blocker.query('rollback').catch(() => {})
      blocker.release()
    }
  })

  it('enforces state ordering, runner ownership, completion references, events, and terminal immutability', async () => {
    await subscribeDeployNotifications()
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

    for (const state of ['BUILDING', 'UPLOADING', 'DEPLOYING'] as const) {
      const updated = await api('POST', `/api/internal/git-deploy/jobs/${deploymentId}/state`, {
        runnerId: 'runner-a',
        state,
        step: state.toLowerCase(),
        message: `${state.toLowerCase()} step`,
      })
      expect(updated.status).toBe(200)
      expect(updated.body.data.job.status).toBe(state)
    }

    // The runner-driven endpoint must never enter VERIFYING: only the atomic
    // artifact deploy fence may, or completion coordinates could be fabricated.
    const fenceBypass = await api('POST', `/api/internal/git-deploy/jobs/${deploymentId}/state`, {
      runnerId: 'runner-a',
      state: 'VERIFYING',
    })
    expect(fenceBypass.status).toBe(409)
    expect(fenceBypass.body.error.code).toBe('OF_GIT_DEPLOYMENT_INVALID_TRANSITION')

    // Completion is impossible before VERIFYING at all.
    const digest = artifactDigest()
    const unfenced = await api('POST', `/api/internal/git-deploy/jobs/${deploymentId}/complete`, {
      runnerId: 'runner-a',
      versionId: 'fabricated',
      artifactDigest: digest,
      planeRevision: 1,
    })
    expect(unfenced.status).toBe(409)
    expect(unfenced.body.error.code).toBe('OF_GIT_DEPLOYMENT_INVALID_TRANSITION')

    // Defense in depth: even if a row ever reached VERIFYING without
    // coordinates, completion must not fabricate them.
    await pool.query(`update plane_git_deployments set status='VERIFYING' where deployment_id=$1`, [
      deploymentId,
    ])
    const coordinateless = await api(
      'POST',
      `/api/internal/git-deploy/jobs/${deploymentId}/complete`,
      { runnerId: 'runner-a', versionId: 'fabricated', artifactDigest: digest, planeRevision: 1 }
    )
    expect(coordinateless.status).toBe(409)
    expect(coordinateless.body.error.code).toBe('OF_GIT_DEPLOYMENT_NOT_DEPLOYED')
    await pool.query(`update plane_git_deployments set status='DEPLOYING' where deployment_id=$1`, [
      deploymentId,
    ])

    await simulateDeployFence(deploymentId, {
      versionId: 'version-1',
      artifactDigest: digest,
      planeRevision: 42,
    })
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
    const notified = await notificationsFor(deploymentId)
    expect(notified.map((n) => n.event_type)).toEqual(['deploy.succeeded'])
    expect(notified[0].payload.data).toMatchObject({ deploymentId, versionId: 'version-1' })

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

  it('captures the worker active-version baseline at every claim', async () => {
    const fixture = await createFixture()
    await pool.query('update plane_workers set active_version_id=$2 where id=$1', [
      fixture.workerId,
      'manual-before-first-claim',
    ])
    const enqueued = await webhook(payloadFor(fixture, commitSha()))
    const deploymentId = enqueued.body.data.deploymentId
    const first = await api('POST', '/api/internal/git-deploy/jobs/claim', { runnerId: 'runner-a' })
    expect(first.body.data.job.deploymentId).toBe(deploymentId)
    expect(
      (
        await pool.query(
          'select baseline_active_version_id from plane_git_deployments where deployment_id=$1',
          [deploymentId]
        )
      ).rows[0]?.baseline_active_version_id
    ).toBe('manual-before-first-claim')

    // A reclaimed attempt must not retain the first execution's stale fence.
    await pool.query('update plane_workers set active_version_id=$2 where id=$1', [
      fixture.workerId,
      'manual-before-reclaim',
    ])
    await expireLease(deploymentId)
    const second = await api('POST', '/api/internal/git-deploy/jobs/claim', {
      runnerId: 'runner-b',
    })
    expect(second.body.data.job.deploymentId).toBe(deploymentId)
    expect(
      (
        await pool.query(
          'select baseline_active_version_id from plane_git_deployments where deployment_id=$1',
          [deploymentId]
        )
      ).rows[0]?.baseline_active_version_id
    ).toBe('manual-before-reclaim')
  })

  it('extends execution leases through heartbeat and state updates without heartbeat event noise', async () => {
    const fixture = await createFixture()
    const enqueued = await webhook(payloadFor(fixture, commitSha()))
    const deploymentId = enqueued.body.data.deploymentId
    const claimed = await api('POST', '/api/internal/git-deploy/jobs/claim', {
      runnerId: 'runner-a',
    })
    expect(claimed.status).toBe(200)
    expect(claimed.body.data.job).toMatchObject({
      deploymentId,
      status: 'CLONING',
      cancelRequestedAt: null,
    })
    expect(claimed.body.data.job.leaseExpiresAt).not.toBeNull()
    expect(claimed.body.data.job.heartbeatAt).not.toBeNull()
    const claimedLease = Date.parse(claimed.body.data.job.leaseExpiresAt)

    const wrongRunner = await api(
      'POST',
      `/api/internal/git-deploy/jobs/${deploymentId}/heartbeat`,
      { runnerId: 'runner-b' }
    )
    expect(wrongRunner.status).toBe(409)

    const heartbeat = await api('POST', `/api/internal/git-deploy/jobs/${deploymentId}/heartbeat`, {
      runnerId: 'runner-a',
    })
    expect(heartbeat.status).toBe(200)
    expect(heartbeat.body.data.job.status).toBe('CLONING')
    expect(Date.parse(heartbeat.body.data.job.leaseExpiresAt)).toBeGreaterThanOrEqual(claimedLease)
    expect((await eventsFor(deploymentId)).map((event) => event.state)).toEqual([
      'QUEUED',
      'CLONING',
    ])

    const building = await api('POST', `/api/internal/git-deploy/jobs/${deploymentId}/state`, {
      runnerId: 'runner-a',
      state: 'BUILDING',
    })
    expect(building.status).toBe(200)
    expect(Date.parse(building.body.data.job.leaseExpiresAt)).toBeGreaterThanOrEqual(
      Date.parse(heartbeat.body.data.job.leaseExpiresAt)
    )

    await expireLease(deploymentId)
    const expiredHeartbeat = await api(
      'POST',
      `/api/internal/git-deploy/jobs/${deploymentId}/heartbeat`,
      { runnerId: 'runner-a' }
    )
    expect(expiredHeartbeat.status).toBe(409)
    expect(expiredHeartbeat.body.error.code).toBe('OF_GIT_DEPLOYMENT_LEASE_EXPIRED')
    const expiredState = await api('POST', `/api/internal/git-deploy/jobs/${deploymentId}/state`, {
      runnerId: 'runner-a',
      state: 'UPLOADING',
    })
    expect(expiredState.status).toBe(409)
    expect(expiredState.body.error.code).toBe('OF_GIT_DEPLOYMENT_LEASE_EXPIRED')
  })

  it('does not claim a queued deployment whose binding was disabled after queueing', async () => {
    const fixture = await createFixture()
    const enqueued = await webhook(payloadFor(fixture, commitSha()))
    const deploymentId = enqueued.body.data.deploymentId
    // Revoke the source binding after the commit is already queued.
    await pool.query("update plane_git_repositories set status='DISABLED' where binding_id=$1", [
      fixture.bindingId,
    ])
    const claim = await api('POST', '/api/internal/git-deploy/jobs/claim', { runnerId: 'runner-a' })
    expect(claim.status).toBe(200)
    expect(claim.body.data.job).toBeNull()
    // Revocation pauses rather than cancelling: re-enabling the binding makes
    // the same queued commit claimable again.
    await pool.query("update plane_git_repositories set status='ACTIVE' where binding_id=$1", [
      fixture.bindingId,
    ])
    const reclaim = await api('POST', '/api/internal/git-deploy/jobs/claim', {
      runnerId: 'runner-a',
    })
    expect(reclaim.body.data.job?.deploymentId).toBe(deploymentId)
  })

  it('does not claim a queued deployment whose GitHub installation was suspended', async () => {
    const fixture = await createFixture()
    const enqueued = await webhook(payloadFor(fixture, commitSha()))
    const deploymentId = enqueued.body.data.deploymentId
    await pool.query(
      "update plane_github_installations set status='SUSPENDED' where installation_id=$1",
      [fixture.installationId]
    )
    const claim = await api('POST', '/api/internal/git-deploy/jobs/claim', { runnerId: 'runner-a' })
    expect(claim.status).toBe(200)
    expect(claim.body.data.job).toBeNull()
    await pool.query(
      "update plane_github_installations set status='ACTIVE' where installation_id=$1",
      [fixture.installationId]
    )
    const reclaim = await api('POST', '/api/internal/git-deploy/jobs/claim', {
      runnerId: 'runner-a',
    })
    expect(reclaim.body.data.job?.deploymentId).toBe(deploymentId)
  })

  it('does not claim a queued deployment whose binding row was deleted', async () => {
    const fixture = await createFixture()
    await webhook(payloadFor(fixture, commitSha()))
    // Binding deletion nulls the deployment's binding_id (on delete set null);
    // the orphaned commit must never activate.
    await pool.query('delete from plane_git_repositories where binding_id=$1', [fixture.bindingId])
    const claim = await api('POST', '/api/internal/git-deploy/jobs/claim', { runnerId: 'runner-a' })
    expect(claim.status).toBe(200)
    expect(claim.body.data.job).toBeNull()
  })

  it('reclaims an expired local-phase lease exactly once under concurrent claims', async () => {
    const fixture = await createFixture()
    const enqueued = await webhook(payloadFor(fixture, commitSha()))
    const deploymentId = enqueued.body.data.deploymentId
    const original = await api('POST', '/api/internal/git-deploy/jobs/claim', {
      runnerId: 'runner-a',
    })
    expect(original.body.data.job.deploymentId).toBe(deploymentId)
    await expireLease(deploymentId)

    const claims = await Promise.all([
      api('POST', '/api/internal/git-deploy/jobs/claim', { runnerId: 'runner-b' }),
      api('POST', '/api/internal/git-deploy/jobs/claim', { runnerId: 'runner-c' }),
    ])
    expect(claims.every((claim) => claim.status === 200)).toBe(true)
    const winners = claims.map((claim) => claim.body.data.job).filter(Boolean)
    expect(winners).toHaveLength(1)
    expect(winners[0]).toMatchObject({
      deploymentId,
      status: 'CLONING',
      attemptCount: 2,
    })
    expect(['runner-b', 'runner-c']).toContain(winners[0].runnerId)
    expect(winners[0].leaseExpiresAt).not.toBeNull()

    const [row] = await jobsFor(fixture.workerId)
    expect(row).toMatchObject({
      deployment_id: deploymentId,
      status: 'CLONING',
      attempt_count: 2,
      runner_id: winners[0].runnerId,
    })
    const events = await eventsFor(deploymentId)
    expect(events.filter((event) => event.step === 'lease-expired')).toHaveLength(1)
    expect(events.map((event) => event.state)).toEqual(['QUEUED', 'CLONING', 'QUEUED', 'CLONING'])

    const staleOwner = await api('POST', `/api/internal/git-deploy/jobs/${deploymentId}/state`, {
      runnerId: 'runner-a',
      state: 'BUILDING',
    })
    expect(staleOwner.status).toBe(409)
    expect(staleOwner.body.error.code).toBe('OF_GIT_DEPLOYMENT_RUNNER_MISMATCH')
  })

  it('reconciles an expired VERIFYING attempt from its activation coordinates instead of failing it', async () => {
    await subscribeDeployNotifications()
    const fixture = await createFixture()
    const enqueued = await webhook(payloadFor(fixture, commitSha()))
    const deploymentId = enqueued.body.data.deploymentId
    await api('POST', '/api/internal/git-deploy/jobs/claim', { runnerId: 'runner-a' })
    for (const state of ['BUILDING', 'UPLOADING', 'DEPLOYING'] as const) {
      const updated = await api('POST', `/api/internal/git-deploy/jobs/${deploymentId}/state`, {
        runnerId: 'runner-a',
        state,
      })
      expect(updated.status).toBe(200)
    }
    const fencedDigest = artifactDigest()
    await simulateDeployFence(deploymentId, {
      versionId: 'version-expiry',
      artifactDigest: fencedDigest,
      planeRevision: 1,
    })
    await expireLease(deploymentId)

    // A completion presenting fabricated coordinates is still refused: lease
    // expiry does not loosen the coordinate match against the fence commit.
    const lateComplete = await api(
      'POST',
      `/api/internal/git-deploy/jobs/${deploymentId}/complete`,
      {
        runnerId: 'runner-a',
        versionId: 'version-after-expiry',
        artifactDigest: artifactDigest(),
        planeRevision: 1,
      }
    )
    expect(lateComplete.status).toBe(409)
    expect(lateComplete.body.error.code).toBe('OF_GIT_DEPLOYMENT_RESULT_MISMATCH')

    // The next claim sweeps the expired lease: activation already committed,
    // so the job reconciles to SUCCEEDED from the stored coordinates —
    // never FAILED while the new version is live.
    const claim = await api('POST', '/api/internal/git-deploy/jobs/claim', {
      runnerId: 'runner-b',
    })
    expect(claim.status).toBe(200)
    expect(claim.body.data.job).toBeNull()
    const [row] = await jobsFor(fixture.workerId)
    expect(row).toMatchObject({
      deployment_id: deploymentId,
      status: 'SUCCEEDED',
      version_id: 'version-expiry',
      artifact_digest: fencedDigest,
      error_code: null,
      error_message: null,
      runner_id: 'runner-a',
    })
    expect(row.finished_at).not.toBeNull()
    const events = await eventsFor(deploymentId)
    expect(events.at(-1)).toMatchObject({ state: 'SUCCEEDED', step: 'lease-expired' })
    expect(events.at(-1).metadata).toMatchObject({
      previousStatus: 'VERIFYING',
      leaseExpiredAfterActivation: true,
      versionId: 'version-expiry',
    })
    const notified = await notificationsFor(deploymentId)
    expect(notified.map((n) => n.event_type)).toEqual(['deploy.succeeded'])
    expect(notified[0].payload.data).toMatchObject({
      deploymentId,
      versionId: 'version-expiry',
    })
    // Commit status agrees with history: success, never failure.
    const commitStatus = await pool.query(
      'select state from plane_git_commit_statuses where deployment_id=$1',
      [deploymentId]
    )
    expect(commitStatus.rows.map((r) => r.state)).toEqual(['success'])

    // And the owning runner's own late completion with the true coordinates
    // now settles idempotently on that same SUCCEEDED.
    const trueComplete = await api(
      'POST',
      `/api/internal/git-deploy/jobs/${deploymentId}/complete`,
      {
        runnerId: 'runner-a',
        versionId: 'version-expiry',
        artifactDigest: fencedDigest,
        planeRevision: 1,
      }
    )
    expect(trueComplete.status).toBe(200)
    expect(trueComplete.body.data.job.status).toBe('SUCCEEDED')
  })

  it('stops reclaiming local-phase attempts at the bounded retry count', async () => {
    const fixture = await createFixture()
    const enqueued = await webhook(payloadFor(fixture, commitSha()))
    const deploymentId = enqueued.body.data.deploymentId
    const claimed = await api('POST', '/api/internal/git-deploy/jobs/claim', {
      runnerId: 'runner-a',
    })
    expect(claimed.body.data.job.deploymentId).toBe(deploymentId)
    await pool.query(
      `update plane_git_deployments
          set attempt_count=3,
              lease_expires_at=now() - interval '1 second'
        where deployment_id=$1`,
      [deploymentId]
    )

    const claim = await api('POST', '/api/internal/git-deploy/jobs/claim', {
      runnerId: 'runner-b',
    })
    expect(claim.status).toBe(200)
    expect(claim.body.data.job).toBeNull()
    const [row] = await jobsFor(fixture.workerId)
    expect(row).toMatchObject({
      deployment_id: deploymentId,
      status: 'FAILED',
      error_code: 'RUNNER_LEASE_EXPIRED',
      attempt_count: 3,
    })
    expect(row.error_message).toContain('maximum claim attempts')
  })

  it('does not requeue an expired attempt when a newer queued replacement exists', async () => {
    const fixture = await createFixture()
    const first = await webhook(payloadFor(fixture, commitSha()))
    const firstId = first.body.data.deploymentId
    await api('POST', '/api/internal/git-deploy/jobs/claim', { runnerId: 'runner-a' })
    const replacementSha = commitSha()
    const replacement = await webhook(payloadFor(fixture, replacementSha))
    expect(replacement.body.data.outcome).toBe('ENQUEUED')
    await expireLease(firstId)

    const claim = await api('POST', '/api/internal/git-deploy/jobs/claim', {
      runnerId: 'runner-b',
    })
    expect(claim.status).toBe(200)
    expect(claim.body.data.job).toMatchObject({
      deploymentId: replacement.body.data.deploymentId,
      commitSha: replacementSha,
      runnerId: 'runner-b',
    })
    const jobs = await jobsFor(fixture.workerId)
    expect(jobs.find((job) => job.deployment_id === firstId)).toMatchObject({
      status: 'FAILED',
      error_code: 'RUNNER_LEASE_EXPIRED',
    })
    expect(jobs.filter((job) => job.status === 'CLONING')).toHaveLength(1)
  })

  it('redeploys the latest known commit and supersedes queued work atomically', async () => {
    const fixture = await createFixture()
    const missing = await api('POST', `${scopedPath(fixture)}/redeploy`)
    expect(missing.status).toBe(409)
    expect(missing.body.error.code).toBe('OF_GIT_REDEPLOY_COMMIT_UNKNOWN')
    const emptyBinding = await api('GET', `${scopedPath(fixture)}/binding`)
    expect(emptyBinding.body.data.binding.latestDeploymentId).toBeNull()
    expect(emptyBinding.body.data.binding.latestCommitSha).toBeNull()

    const sha = commitSha()
    const enqueued = await webhook(payloadFor(fixture, sha))
    const originalId = enqueued.body.data.deploymentId
    const binding = await api('GET', `${scopedPath(fixture)}/binding`)
    expect(binding.body.data.binding).toMatchObject({
      latestDeploymentId: originalId,
      latestCommitSha: sha,
    })

    const redeployed = await api('POST', `${scopedPath(fixture)}/redeploy`)
    expect(redeployed.status).toBe(201)
    expect(redeployed.body.data.supersededDeploymentIds).toEqual([originalId])
    expect(redeployed.body.data.job).toMatchObject({
      bindingId: fixture.bindingId,
      commitSha: sha,
      status: 'QUEUED',
      attemptCount: 0,
    })
    expect(redeployed.body.data.job.deploymentId).not.toBe(originalId)
    expect(redeployed.body.data.job.deliveryId).toMatch(/^operator-redeploy:/)
    expect(redeployed.body.data.job.metadata).toMatchObject({
      trigger: 'OPERATOR_REDEPLOY',
      sourceDeploymentId: originalId,
    })

    const jobs = await jobsFor(fixture.workerId)
    expect(jobs.find((job) => job.deployment_id === originalId)).toMatchObject({
      status: 'SUPERSEDED',
      superseded_by_deployment_id: redeployed.body.data.job.deploymentId,
    })
    expect(jobs.filter((job) => job.status === 'QUEUED')).toHaveLength(1)
  })

  it('uses current binding inputs for redeploy and fails clearly after the binding moves', async () => {
    const fixture = await createFixture({ rootDirectory: 'apps/old' })
    const sha = commitSha()
    await webhook(payloadFor(fixture, sha))

    const updated = await api('PUT', `${scopedPath(fixture)}/binding`, {
      installationId: fixture.installationId,
      repository: `${fixture.owner}/${fixture.repo}`,
      branch: fixture.branch,
      rootDirectory: 'apps/new',
      installCommand: 'make setup',
      buildCommand: 'make build',
    })
    expect(updated.status).toBe(200)
    const redeployed = await api('POST', `${scopedPath(fixture)}/redeploy`)
    expect(redeployed.status).toBe(201)
    expect(redeployed.body.data.job).toMatchObject({
      commitSha: sha,
      rootDirectory: 'apps/new',
      installCommand: 'make setup',
      buildCommand: 'make build',
    })

    const disabled = await api('PUT', `${scopedPath(fixture)}/binding`, {
      installationId: fixture.installationId,
      repository: `${fixture.owner}/${fixture.repo}`,
      branch: fixture.branch,
      rootDirectory: 'apps/new',
      status: 'DISABLED',
    })
    expect(disabled.status).toBe(200)
    const disabledRedeploy = await api('POST', `${scopedPath(fixture)}/redeploy`)
    expect(disabledRedeploy.status).toBe(409)
    expect(disabledRedeploy.body.error.code).toBe('OF_GIT_BINDING_DISABLED')

    const moved = await api('PUT', `${scopedPath(fixture)}/binding`, {
      installationId: fixture.installationId,
      repository: `${fixture.owner}/moved-${fixture.suffix}`,
      branch: fixture.branch,
      rootDirectory: '.',
    })
    expect(moved.status).toBe(200)
    const unknown = await api('POST', `${scopedPath(fixture)}/redeploy`)
    expect(unknown.status).toBe(409)
    expect(unknown.body.error.code).toBe('OF_GIT_REDEPLOY_COMMIT_UNKNOWN')
  })

  it('allows disconnect while the installation is suspended but rejects other mutations', async () => {
    const fixture = await createFixture()
    const suspended = await api(
      'PUT',
      `/api/v1/git-deploy/installations/${fixture.installationId}`,
      {
        ...baseInstallationBody(),
        status: 'SUSPENDED',
      }
    )
    expect(suspended.status).toBe(200)

    // DISABLED is the disconnect transition: it is a local control-plane state
    // change and remains available without an active GitHub installation.
    const disabled = await api('PUT', `${scopedPath(fixture)}/binding`, {
      installationId: fixture.installationId,
      repository: `${fixture.owner}/${fixture.repo}`,
      branch: fixture.branch,
      rootDirectory: fixture.rootDirectory,
      installCommand: fixture.installCommand,
      buildCommand: fixture.buildCommand,
      status: 'DISABLED',
    })
    expect(disabled.status).toBe(200)
    expect(disabled.body.data.binding.status).toBe('DISABLED')

    const reactivatedBinding = await api('PUT', `${scopedPath(fixture)}/binding`, {
      installationId: fixture.installationId,
      repository: `${fixture.owner}/${fixture.repo}`,
      branch: fixture.branch,
      rootDirectory: fixture.rootDirectory,
      status: 'ACTIVE',
    })
    expect(reactivatedBinding.status).toBe(409)
    expect(reactivatedBinding.body.error.code).toBe('OF_GITHUB_INSTALLATION_INACTIVE')

    const mutated = await api('PUT', `${scopedPath(fixture)}/binding`, {
      installationId: fixture.installationId,
      repository: `${fixture.owner}/${fixture.repo}`,
      branch: fixture.branch,
      rootDirectory: 'apps/other',
    })
    expect(mutated.status).toBe(409)
    expect(mutated.body.error.code).toBe('OF_GITHUB_INSTALLATION_INACTIVE')
  })

  it('serializes concurrent operator redeploys to one queued winner', async () => {
    const fixture = await createFixture()
    const sha = commitSha()
    const original = await webhook(payloadFor(fixture, sha))
    const originalId = original.body.data.deploymentId
    const results = await Promise.all([
      api('POST', `${scopedPath(fixture)}/redeploy`),
      api('POST', `${scopedPath(fixture)}/redeploy`),
    ])
    expect(results.every((result) => result.status === 201)).toBe(true)
    const redeployIds = results.map((result) => result.body.data.job.deploymentId)
    expect(new Set(redeployIds).size).toBe(2)
    const jobs = await jobsFor(fixture.workerId)
    expect(jobs).toHaveLength(3)
    expect(jobs.find((job) => job.deployment_id === originalId)?.status).toBe('SUPERSEDED')
    expect(jobs.filter((job) => job.status === 'QUEUED')).toHaveLength(1)
    expect(jobs.filter((job) => job.status === 'SUPERSEDED')).toHaveLength(2)
  })

  it('cancels queued jobs immediately and keeps them terminally immutable', async () => {
    const fixture = await createFixture()
    const enqueued = await webhook(payloadFor(fixture, commitSha()))
    const deploymentId = enqueued.body.data.deploymentId
    const canceled = await api('POST', `${scopedPath(fixture)}/jobs/${deploymentId}/cancel`)
    expect(canceled.status).toBe(200)
    expect(canceled.body.data).toMatchObject({
      outcome: 'CANCELED',
      job: {
        deploymentId,
        status: 'CANCELED',
        errorCode: 'CANCELED',
      },
    })
    expect(canceled.body.data.job.finishedAt).not.toBeNull()
    expect((await eventsFor(deploymentId)).map((event) => event.state)).toEqual([
      'QUEUED',
      'CANCELED',
    ])

    const claim = await api('POST', '/api/internal/git-deploy/jobs/claim', {
      runnerId: 'runner-a',
    })
    expect(claim.body.data.job).toBeNull()
    const repeated = await api('POST', `${scopedPath(fixture)}/jobs/${deploymentId}/cancel`)
    expect(repeated.status).toBe(409)
    expect(repeated.body.error.code).toBe('OF_GIT_DEPLOYMENT_TERMINAL')
    const failed = await api('POST', `/api/internal/git-deploy/jobs/${deploymentId}/fail`, {
      runnerId: 'runner-a',
      errorCode: 'TOO_LATE',
    })
    expect(failed.status).toBe(409)
  })

  it('signals in-progress cancellation and requires an explicit runner cancellation acknowledgment', async () => {
    const fixture = await createFixture()
    const enqueued = await webhook(payloadFor(fixture, commitSha()))
    const deploymentId = enqueued.body.data.deploymentId
    const claimed = await api('POST', '/api/internal/git-deploy/jobs/claim', {
      runnerId: 'runner-a',
    })
    expect(claimed.body.data.job.deploymentId).toBe(deploymentId)

    const cancel = await api('POST', `${scopedPath(fixture)}/jobs/${deploymentId}/cancel`)
    expect(cancel.status).toBe(202)
    expect(cancel.body.data).toMatchObject({
      outcome: 'CANCEL_REQUESTED',
      job: { deploymentId, status: 'CLONING' },
    })
    expect(cancel.body.data.job.cancelRequestedAt).not.toBeNull()
    expect(cancel.body.data.job.finishedAt).toBeNull()

    const heartbeat = await api('POST', `/api/internal/git-deploy/jobs/${deploymentId}/heartbeat`, {
      runnerId: 'runner-a',
    })
    expect(heartbeat.status).toBe(200)
    expect(heartbeat.body.data.job.cancelRequestedAt).not.toBeNull()

    const acknowledged = await api('POST', `/api/internal/git-deploy/jobs/${deploymentId}/fail`, {
      runnerId: 'runner-a',
      errorCode: 'CANCELED',
    })
    expect(acknowledged.status).toBe(200)
    expect(acknowledged.body.data.job).toMatchObject({
      status: 'CANCELED',
      errorCode: 'CANCELED',
    })
    const terminalCancel = await api('POST', `${scopedPath(fixture)}/jobs/${deploymentId}/cancel`)
    expect(terminalCancel.status).toBe(409)

    const other = await createFixture()
    const otherEnqueued = await webhook(payloadFor(other, commitSha()))
    const otherId = otherEnqueued.body.data.deploymentId
    const otherClaim = await api('POST', '/api/internal/git-deploy/jobs/claim', {
      runnerId: 'runner-b',
    })
    expect(otherClaim.body.data.job.deploymentId).toBe(otherId)
    const unrequested = await api('POST', `/api/internal/git-deploy/jobs/${otherId}/fail`, {
      runnerId: 'runner-b',
      errorCode: 'CANCELED',
    })
    expect(unrequested.status).toBe(409)
    expect(unrequested.body.error.code).toBe('OF_GIT_DEPLOYMENT_CANCEL_NOT_REQUESTED')
    const failed = await api('POST', `/api/internal/git-deploy/jobs/${otherId}/fail`, {
      runnerId: 'runner-b',
      errorCode: 'BUILD_FAILED',
    })
    expect(failed.status).toBe(200)
    expect(failed.body.data.job.status).toBe('FAILED')
  })

  it('reconciles an expired local-phase lease before applying operator cancellation', async () => {
    const fixture = await createFixture()
    const enqueued = await webhook(payloadFor(fixture, commitSha()))
    const deploymentId = enqueued.body.data.deploymentId
    const claimed = await api('POST', '/api/internal/git-deploy/jobs/claim', {
      runnerId: 'runner-a',
    })
    expect(claimed.body.data.job.deploymentId).toBe(deploymentId)
    await expireLease(deploymentId)

    const canceled = await api('POST', `${scopedPath(fixture)}/jobs/${deploymentId}/cancel`)
    expect(canceled.status).toBe(200)
    expect(canceled.body.data).toMatchObject({
      outcome: 'CANCELED',
      job: { deploymentId, status: 'CANCELED' },
    })
    const events = await eventsFor(deploymentId)
    expect(events.map((event) => `${event.step}:${event.state}`)).toEqual([
      'queue:QUEUED',
      'claim:CLONING',
      'lease-expired:QUEUED',
      'cancel:CANCELED',
    ])
    const claim = await api('POST', '/api/internal/git-deploy/jobs/claim', {
      runnerId: 'runner-b',
    })
    expect(claim.body.data.job).toBeNull()
  })

  it('keeps cancel/claim races pairwise atomic without a false terminal outcome', async () => {
    const fixture = await createFixture()
    const enqueued = await webhook(payloadFor(fixture, commitSha()))
    const deploymentId = enqueued.body.data.deploymentId
    const [claim, cancel] = await Promise.all([
      api('POST', '/api/internal/git-deploy/jobs/claim', { runnerId: 'runner-a' }),
      api('POST', `${scopedPath(fixture)}/jobs/${deploymentId}/cancel`),
    ])
    expect(claim.status).toBe(200)
    const [row] = await jobsFor(fixture.workerId)
    if (claim.body.data.job === null) {
      expect(cancel.status).toBe(200)
      expect(cancel.body.data.outcome).toBe('CANCELED')
      expect(row.status).toBe('CANCELED')
      expect(row.runner_id).toBeNull()
    } else {
      expect(claim.body.data.job.deploymentId).toBe(deploymentId)
      expect(cancel.status).toBe(202)
      expect(cancel.body.data.outcome).toBe('CANCEL_REQUESTED')
      expect(cancel.body.data.job.status).toBe('CLONING')
      expect(row.status).toBe('CLONING')
      expect(row.runner_id).toBe('runner-a')
      expect(row.cancel_requested_at).not.toBeNull()
    }
  })

  it('scopes runner and admin bearer credentials with no admin fallback', async () => {
    const missing = await app.request('/api/internal/git-deploy/jobs/claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runnerId: 'runner-a' }),
    })
    expect(missing.status).toBe(401)
    const wrong = await api(
      'POST',
      '/api/internal/git-deploy/jobs/claim',
      { runnerId: 'runner-a' },
      app,
      { authorization: 'Bearer wrong', 'content-type': 'application/json' }
    )
    expect(wrong.status).toBe(401)
    expect(wrong.body.error.code).toBe('OF_GIT_RUNNER_UNAUTHORIZED')

    // The scoped credential reaches only the runner queue, never management APIs.
    const runnerClaim = await api('POST', '/api/internal/git-deploy/jobs/claim', {
      runnerId: 'runner-a',
    })
    expect(runnerClaim.status).toBe(200)
    const runnerAsAdmin = await api(
      'GET',
      '/api/v1/git-deploy/installations',
      undefined,
      app,
      runnerJson
    )
    expect(runnerAsAdmin.status).toBe(401)

    // Once the scoped token exists the admin token is deliberately not a
    // runner credential. It remains valid only for /api/v1 management routes.
    const adminAsRunner = await api(
      'POST',
      '/api/internal/git-deploy/jobs/claim',
      { runnerId: 'runner-a' },
      app,
      json
    )
    expect(adminAsRunner.status).toBe(401)
    expect(adminAsRunner.body.error.code).toBe('OF_GIT_RUNNER_UNAUTHORIZED')
    const adminManagement = await api('GET', '/api/v1/git-deploy/installations')
    expect(adminManagement.status).toBe(200)

    // The ADMIN_FALLBACK transition path was removed in v0.22.0: with no scoped
    // token configured, the admin bearer is still not a runner credential.
    const noScopedToken = await api(
      'POST',
      '/api/internal/git-deploy/jobs/claim',
      { runnerId: 'runner-a' },
      noRunnerTokenApp,
      json
    )
    expect(noScopedToken.status).toBe(401)
    expect(noScopedToken.body.error.code).toBe('OF_GIT_RUNNER_UNAUTHORIZED')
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
