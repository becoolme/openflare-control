/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
/**
 * Postgres-backed coverage for self-hosted forge connections (GitLab, Gitea):
 * the operator connections API, per-connection webhook ingress, connection
 * scoped bindings, and the runner claim contract that hands out the token.
 */
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { createGitHubBindingTestDeps } from './gitProviders/githubBindingTesting.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'git-connections-admin-token'
const RUNNER_TOKEN = 'git-connections-runner-token-0123456789abcdef'
const ACCESS_TOKEN = 'glpat-test-access-token-0001'
const cipher = createSecretsCipher('git-connections-secrets-key-0001')
const commitSha = () => randomBytes(20).toString('hex')

class NoBundles implements BundleStore {
  async put(): Promise<never> {
    throw new Error('not used')
  }
  async get() {
    return null
  }
}

maybe('self-hosted forge connections', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  const runnerJson = { authorization: `Bearer ${RUNNER_TOKEN}`, 'content-type': 'application/json' }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    const githubBinding = createGitHubBindingTestDeps()
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: cipher,
      gitRunnerToken: RUNNER_TOKEN,
      gitBinding: githubBinding.deps,
    })
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    // The claim API is global FIFO; keep git tables isolated per scenario.
    await pool.query('delete from plane_git_webhook_deliveries')
    await pool.query('delete from plane_git_deployment_events')
    await pool.query('delete from plane_git_deployments')
    await pool.query('delete from plane_git_repositories')
    await pool.query('delete from plane_git_connections')
  })

  async function api(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = path.startsWith('/api/internal/') ? runnerJson : json
  ): Promise<{ status: number; body: any }> {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function createConnection(provider: 'gitlab' | 'gitea', extra: object = {}) {
    const created = await api('POST', '/api/v1/git-deploy/connections', {
      provider,
      displayName: `${provider} test`,
      baseUrl: 'https://git.example.test/forge/',
      accessToken: ACCESS_TOKEN,
      ...extra,
    })
    expect(created.status).toBe(201)
    return created.body.data as { connection: any; webhookSecret?: string }
  }

  async function createWorker(scope?: {
    cell: string
    team: string
  }): Promise<{ cell: string; team: string; worker: string }> {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const cell = scope?.cell ?? `gc${suffix}`
    const team = scope?.team ?? `gt${suffix}`
    const worker = `w${suffix}`
    if (!scope) {
      await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [cell])
      await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [team, 'Forge'])
    }
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [`${team}:${worker}`, team, cell, worker]
    )
    return { cell, team, worker }
  }

  const bindingPath = (w: { cell: string; team: string; worker: string }) =>
    `/api/v1/cells/${w.cell}/teams/${w.team}/workers/${w.worker}/git-deploy/binding`

  async function post(path: string, raw: string, headers: Record<string, string>) {
    const res = await app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: raw,
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  const gitlabPush = (owner: string, name: string, branch: string, sha: string) =>
    JSON.stringify({
      object_kind: 'push',
      ref: `refs/heads/${branch}`,
      before: commitSha(),
      after: sha,
      user_username: 'gitlab-user',
      project: { path_with_namespace: `${owner}/${name}` },
    })

  const giteaPush = (owner: string, name: string, branch: string, sha: string) =>
    JSON.stringify({
      ref: `refs/heads/${branch}`,
      before: commitSha(),
      after: sha,
      repository: { name, full_name: `${owner}/${name}`, owner: { login: owner } },
      pusher: { login: 'gitea-user' },
    })

  it('creates connections with sealed secrets and never echoes the access token', async () => {
    const { connection, webhookSecret } = await createConnection('gitlab')
    expect(connection).toMatchObject({
      provider: 'gitlab',
      baseUrl: 'https://git.example.test/forge',
      hasAccessToken: true,
      status: 'ACTIVE',
      tokenUsername: null,
      bindings: 0,
      webhookPath: `/api/integrations/gitlab/webhook/${connection.connectionId}`,
    })
    expect(connection.connectionId).toMatch(/^gc[a-z0-9]{24}$/)
    expect(typeof webhookSecret).toBe('string')
    expect(webhookSecret!.length).toBeGreaterThanOrEqual(32)

    const stored = (
      await pool.query('select access_token, webhook_secret from plane_git_connections')
    ).rows[0]
    expect(stored.access_token).toMatch(/^enc:v2:/)
    expect(stored.webhook_secret).toMatch(/^enc:v2:/)
    expect(
      cipher.decrypt(
        stored.access_token,
        secretContexts.gitConnectionAccessToken(connection.connectionId)
      )
    ).toBe(ACCESS_TOKEN)
    expect(
      cipher.decrypt(
        stored.webhook_secret,
        secretContexts.gitConnectionWebhookSecret(connection.connectionId)
      )
    ).toBe(webhookSecret)

    const list = await api('GET', '/api/v1/git-deploy/connections')
    const get = await api('GET', `/api/v1/git-deploy/connections/${connection.connectionId}`)
    for (const response of [list, get]) {
      expect(response.status).toBe(200)
      expect(JSON.stringify(response.body)).not.toContain(ACCESS_TOKEN)
      expect(JSON.stringify(response.body)).not.toContain(webhookSecret)
    }
    expect(list.body.data.connections).toHaveLength(1)

    // An operator-supplied secret is accepted and not echoed back.
    const custom = await createConnection('gitea', { webhookSecret: 'operator-chosen-secret-01' })
    expect(custom.webhookSecret).toBeUndefined()
  })

  it('rejects unsafe base URLs and malformed connection requests', async () => {
    for (const baseUrl of [
      'http://git.example.test',
      'https://user:pass@git.example.test',
      'https://git.example.test/?x=1',
      'https://git.example.test/#frag',
      'https://169.254.169.254',
      'https://metadata.google.internal',
      'https://localhost',
      'https://[::1]',
      'https://git.example.test/a/../b',
      'javascript:alert(1)',
    ]) {
      const response = await api('POST', '/api/v1/git-deploy/connections', {
        provider: 'gitlab',
        displayName: 'bad',
        baseUrl,
        accessToken: ACCESS_TOKEN,
      })
      expect(response.status, baseUrl).toBe(400)
      expect(response.body.error.code, baseUrl).toBe('OF_GIT_CONNECTION_BASE_URL_INVALID')
    }
    expect(
      (
        await api('POST', '/api/v1/git-deploy/connections', {
          provider: 'github',
          displayName: 'no',
          baseUrl: 'https://github.example.test',
          accessToken: ACCESS_TOKEN,
        })
      ).status
    ).toBe(400)
    expect(
      (
        await api('POST', '/api/v1/git-deploy/connections', {
          provider: 'gitea',
          displayName: 'no',
          baseUrl: 'https://git.example.test',
          accessToken: 'short',
        })
      ).status
    ).toBe(400)
    expect((await pool.query('select 1 from plane_git_connections')).rows).toEqual([])
  })

  it('patches metadata, rotates the webhook secret once and keeps the base URL immutable', async () => {
    const { connection, webhookSecret } = await createConnection('gitea')
    const path = `/api/v1/git-deploy/connections/${connection.connectionId}`
    const renamed = await api('PATCH', path, {
      displayName: 'Renamed',
      tokenUsername: 'deploy-bot',
      accessToken: 'new-access-token-0002',
    })
    expect(renamed.status).toBe(200)
    expect(renamed.body.data.connection).toMatchObject({
      displayName: 'Renamed',
      tokenUsername: 'deploy-bot',
    })
    expect(renamed.body.data.webhookSecret).toBeUndefined()
    expect(JSON.stringify(renamed.body)).not.toContain('new-access-token-0002')

    const rotated = await api('PATCH', path, { rotateWebhookSecret: true })
    expect(rotated.status).toBe(200)
    expect(rotated.body.data.webhookSecret).toEqual(expect.any(String))
    expect(rotated.body.data.webhookSecret).not.toBe(webhookSecret)

    expect((await api('PATCH', path, { baseUrl: 'https://evil.example.test' })).status).toBe(400)
    expect((await api('PATCH', path, {})).status).toBe(400)
    expect(
      (
        await api('PATCH', '/api/v1/git-deploy/connections/gc000000000000000000000000', {
          displayName: 'x',
        })
      ).status
    ).toBe(404)
    const row = (await pool.query('select * from plane_git_connections')).rows[0]
    expect(row.base_url).toBe('https://git.example.test/forge')
    expect(
      cipher.decrypt(
        row.access_token,
        secretContexts.gitConnectionAccessToken(connection.connectionId)
      )
    ).toBe('new-access-token-0002')
    expect(
      cipher.decrypt(
        row.webhook_secret,
        secretContexts.gitConnectionWebhookSecret(connection.connectionId)
      )
    ).toBe(rotated.body.data.webhookSecret)
  })

  it('refuses connection create/patch from a git-deploy API key, but keeps reads and bindings', async () => {
    const { connection, webhookSecret } = await createConnection('gitlab')
    const apiKeyToken = `ofk_${randomBytes(24).toString('hex')}`
    const apiKeyId = `key-${randomUUID().slice(0, 12)}`
    await pool.query(
      'insert into plane_api_keys (id, label, token_hash, scopes) values ($1,$2,$3,$4)',
      [
        apiKeyId,
        'forge-connections e2e',
        createHash('sha256').update(apiKeyToken).digest('hex'),
        JSON.stringify(['git-deploy:read', 'git-deploy:write']),
      ]
    )
    const keyJson = {
      authorization: `Bearer ${apiKeyToken}`,
      'content-type': 'application/json',
    }
    try {
      const created = await api(
        'POST',
        '/api/v1/git-deploy/connections',
        {
          provider: 'gitlab',
          displayName: 'by key',
          baseUrl: 'https://git.example.test/other',
          accessToken: 'glpat-by-key-00000001',
        },
        keyJson
      )
      expect(created.status).toBe(403)
      expect(created.body.error.code).toBe('OF_GIT_CONNECTION_MASTER_ONLY')

      const path = `/api/v1/git-deploy/connections/${connection.connectionId}`
      const patched = await api(
        'PATCH',
        path,
        {
          status: 'SUSPENDED',
          accessToken: 'glpat-replaced-by-key-01',
          rotateWebhookSecret: true,
        },
        keyJson
      )
      expect(patched.status).toBe(403)
      expect(patched.body.error.code).toBe('OF_GIT_CONNECTION_MASTER_ONLY')
      expect(JSON.stringify(patched.body)).not.toContain('webhookSecret')
      const stored = (
        await pool.query('select access_token, webhook_secret, status from plane_git_connections')
      ).rows[0]
      expect(stored.status).toBe('ACTIVE')
      expect(
        cipher.decrypt(
          stored.access_token,
          secretContexts.gitConnectionAccessToken(connection.connectionId)
        )
      ).toBe(ACCESS_TOKEN)
      expect(
        cipher.decrypt(
          stored.webhook_secret,
          secretContexts.gitConnectionWebhookSecret(connection.connectionId)
        )
      ).toBe(webhookSecret)

      // Scoped reads and binding writes keep working for the same key.
      expect((await api('GET', '/api/v1/git-deploy/connections', undefined, keyJson)).status).toBe(
        200
      )
      const target = await createWorker()
      const bound = await api(
        'PUT',
        bindingPath(target),
        {
          provider: 'gitlab',
          connectionId: connection.connectionId,
          repositoryOwner: 'platform',
          repositoryName: `by-key-${randomUUID().slice(0, 8)}`,
          branch: 'main',
          rootDirectory: '.',
        },
        keyJson
      )
      expect(bound.status).toBe(201)
    } finally {
      await pool.query('delete from plane_api_keys where id=$1', [apiKeyId])
    }
  })

  it('returns a rotated webhook secret from the UPDATE without a follow-up read', async () => {
    const { connection, webhookSecret } = await createConnection('gitea')
    // A transient failure on the old post-commit read must not lose the
    // one-time rotated secret: the PATCH answers from its own UPDATE row.
    const failingPool = new Proxy(pool, {
      get(target, prop) {
        if (prop === 'query') {
          return (text: unknown, values?: unknown[]) => {
            if (String(text).includes('from plane_git_connections gc')) {
              return Promise.reject(new Error('simulated dropped connection'))
            }
            return target.query(text as string, values as unknown[])
          }
        }
        const value = Reflect.get(target, prop)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }) as unknown as Pool
    const isolated = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool: failingPool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: cipher,
      gitRunnerToken: RUNNER_TOKEN,
      gitBinding: createGitHubBindingTestDeps().deps,
    })
    const res = await isolated.request(
      `/api/v1/git-deploy/connections/${connection.connectionId}`,
      {
        method: 'PATCH',
        headers: json,
        body: JSON.stringify({ rotateWebhookSecret: true }),
      }
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: { connection: any; webhookSecret?: string } }
    expect(body.data.webhookSecret).toEqual(expect.any(String))
    expect(body.data.webhookSecret).not.toBe(webhookSecret)
    expect(body.data.connection).toMatchObject({
      connectionId: connection.connectionId,
      bindings: expect.any(Number),
    })
  })

  it('claims a forge connection for the first team and refuses foreign active or disabled bindings', async () => {
    const { connection } = await createConnection('gitlab')
    const first = await createWorker()
    const sameTeam = await createWorker(first)
    const foreign = await createWorker()
    const name = `claimed-${randomUUID().slice(0, 8)}`
    const bind = (
      target: { cell: string; team: string; worker: string },
      rootDirectory: string,
      status?: 'ACTIVE' | 'DISABLED'
    ) =>
      api('PUT', bindingPath(target), {
        provider: 'gitlab',
        connectionId: connection.connectionId,
        repositoryOwner: 'platform',
        repositoryName: name,
        branch: 'main',
        rootDirectory,
        ...(status === undefined ? {} : { status }),
      })

    expect((await bind(first, 'apps/first')).status).toBe(201)
    // A team that already uses the connection may bind another Worker root.
    expect((await bind(sameTeam, 'apps/same-team')).status).toBe(201)

    const active = await bind(foreign, 'apps/foreign')
    expect(active.status).toBe(403)
    expect(active.body.error.code).toBe('OF_GIT_CONNECTION_NOT_OWNED')
    const disabled = await bind(foreign, 'apps/foreign-disabled', 'DISABLED')
    expect(disabled.status).toBe(403)
    expect(disabled.body.error.code).toBe('OF_GIT_CONNECTION_NOT_OWNED')
    expect(
      (
        await pool.query('select binding_id from plane_git_repositories where worker_id=$1', [
          `${foreign.team}:${foreign.worker}`,
        ])
      ).rows
    ).toEqual([])
  })

  it('keeps a disabled forge binding as the connection claim', async () => {
    const { connection } = await createConnection('gitlab')
    const owner = await createWorker()
    const foreign = await createWorker()
    const name = `disabled-${randomUUID().slice(0, 8)}`
    const bind = (
      target: { cell: string; team: string; worker: string },
      status?: 'ACTIVE' | 'DISABLED',
      repositoryName = name
    ) =>
      api('PUT', bindingPath(target), {
        provider: 'gitlab',
        connectionId: connection.connectionId,
        repositoryOwner: 'platform',
        repositoryName,
        branch: 'main',
        rootDirectory: '.',
        ...(status === undefined ? {} : { status }),
      })

    expect((await bind(owner)).status).toBe(201)
    expect((await bind(owner, 'DISABLED')).status).toBe(200)
    const foreignBind = await bind(foreign, undefined, `${name}-foreign`)
    expect(foreignBind.status).toBe(403)
    expect(foreignBind.body.error.code).toBe('OF_GIT_CONNECTION_NOT_OWNED')
  })

  it('serializes a concurrent first claim of a forge connection to one team', async () => {
    const { connection } = await createConnection('gitea')
    const first = await createWorker()
    const second = await createWorker()
    const name = `race-${randomUUID().slice(0, 8)}`
    const bind = (target: { cell: string; team: string; worker: string }, rootDirectory: string) =>
      api('PUT', bindingPath(target), {
        provider: 'gitea',
        connectionId: connection.connectionId,
        repositoryOwner: 'platform',
        repositoryName: name,
        branch: 'main',
        rootDirectory,
      })

    const [a, b] = await Promise.all([bind(first, 'apps/first'), bind(second, 'apps/second')])
    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([201, 403])
    const loser = a.status === 403 ? a : b
    expect(loser.body.error.code).toBe('OF_GIT_CONNECTION_NOT_OWNED')
    const winner = a.status === 201 ? first : second
    const rows = (
      await pool.query('select team_id from plane_git_repositories where connection_id=$1', [
        connection.connectionId,
      ])
    ).rows
    expect(rows).toEqual([{ team_id: winner.team }])
  })

  it('verifies GitLab webhooks per connection and enqueues a connection-scoped job', async () => {
    const { connection, webhookSecret } = await createConnection('gitlab')
    const w = await createWorker()
    const owner = 'platform/web'
    const name = `site-${randomUUID().slice(0, 8)}`

    // Binding scope must match the provider.
    expect(
      (
        await api('PUT', bindingPath(w), {
          provider: 'gitlab',
          installationId: '123',
          repositoryOwner: owner,
          repositoryName: name,
          branch: 'main',
        })
      ).status
    ).toBe(400)
    expect(
      (
        await api('PUT', bindingPath(w), {
          provider: 'gitlab',
          connectionId: 'gc000000000000000000000000',
          repositoryOwner: owner,
          repositoryName: name,
          branch: 'main',
        })
      ).status
    ).toBe(404)
    const binding = await api('PUT', bindingPath(w), {
      provider: 'gitlab',
      connectionId: connection.connectionId,
      repositoryOwner: owner,
      repositoryName: name,
      branch: 'main',
    })
    expect(binding.status).toBe(201)
    expect(binding.body.data.binding).toMatchObject({
      provider: 'gitlab',
      connectionId: connection.connectionId,
      installationId: null,
      repositoryOwner: owner,
      repositoryName: name,
    })

    const hook = `/api/integrations/gitlab/webhook/${connection.connectionId}`
    const sha = commitSha()
    const raw = gitlabPush(owner, name, 'main', sha)
    const headers = (token?: string): Record<string, string> => ({
      'x-gitlab-event': 'Push Hook',
      'x-gitlab-event-uuid': randomUUID(),
      ...(token === undefined ? {} : { 'x-gitlab-token': token }),
    })
    expect((await post(hook, raw, headers())).status).toBe(401)
    expect((await post(hook, raw, headers('wrong-secret'))).status).toBe(401)
    // Unknown connection ids are indistinguishable from a bad signature.
    const unknown = await post(
      '/api/integrations/gitlab/webhook/gc000000000000000000000000',
      raw,
      headers(webhookSecret)
    )
    expect(unknown.status).toBe(401)
    // A GitLab connection is not reachable through the Gitea route.
    expect(
      (await post(`/api/integrations/gitea/webhook/${connection.connectionId}`, raw, headers()))
        .status
    ).toBe(401)
    expect((await pool.query('select 1 from plane_git_webhook_deliveries')).rows).toEqual([])

    const deliveryHeaders = headers(webhookSecret)
    const accepted = await post(hook, raw, deliveryHeaders)
    expect(accepted.status).toBe(202)
    const replay = await post(hook, raw, deliveryHeaders)
    expect([200, 202]).toContain(replay.status)

    const deliveries = (
      await pool.query(
        'select delivery_id, provider, connection_id from plane_git_webhook_deliveries'
      )
    ).rows
    expect(deliveries).toEqual([
      {
        delivery_id: `gitlab:${connection.connectionId}:${deliveryHeaders['x-gitlab-event-uuid']}`,
        provider: 'gitlab',
        connection_id: connection.connectionId,
      },
    ])
    const jobs = (
      await pool.query(
        'select provider, connection_id, installation_id, commit_sha from plane_git_deployments'
      )
    ).rows
    expect(jobs).toEqual([
      {
        provider: 'gitlab',
        connection_id: connection.connectionId,
        installation_id: null,
        commit_sha: sha,
      },
    ])
  })

  it('verifies Gitea HMAC webhooks and hands the decrypted token only to advertising runners', async () => {
    const { connection, webhookSecret } = await createConnection('gitea', {
      tokenUsername: 'deploy-bot',
    })
    const w = await createWorker()
    const name = `app-${randomUUID().slice(0, 8)}`
    expect(
      (
        await api('PUT', bindingPath(w), {
          provider: 'gitea',
          connectionId: connection.connectionId,
          repositoryOwner: 'team',
          repositoryName: name,
          branch: 'main',
        })
      ).status
    ).toBe(201)

    const hook = `/api/integrations/gitea/webhook/${connection.connectionId}`
    const sha = commitSha()
    const raw = giteaPush('team', name, 'main', sha)
    const sign = (secret: string, body: string) =>
      createHmac('sha256', secret).update(body).digest('hex')
    const headers = (signature?: string): Record<string, string> => ({
      'x-gitea-event': 'push',
      'x-gitea-delivery': randomUUID(),
      ...(signature === undefined ? {} : { 'x-gitea-signature': signature }),
    })
    expect((await post(hook, raw, headers())).status).toBe(401)
    expect((await post(hook, raw, headers(sign('wrong-secret', raw)))).status).toBe(401)
    expect((await post(hook, raw, headers(sign(webhookSecret!, `${raw} `)))).status).toBe(401)
    expect((await post(hook, raw, headers(sign(webhookSecret!, raw)))).status).toBe(202)

    // A legacy runner (no provider header) never sees forge jobs.
    const legacy = await api('POST', '/api/internal/git-deploy/jobs/claim', { runnerId: 'legacy' })
    expect(legacy.status).toBe(200)
    expect(legacy.body.data.job).toBeNull()

    // A suspended connection keeps its job queued.
    const connectionPath = `/api/v1/git-deploy/connections/${connection.connectionId}`
    expect((await api('PATCH', connectionPath, { status: 'SUSPENDED' })).status).toBe(200)
    const forgeHeaders = { ...runnerJson, 'x-openflare-git-providers': 'github,gitea' }
    const paused = await api(
      'POST',
      '/api/internal/git-deploy/jobs/claim',
      { runnerId: 'forge' },
      forgeHeaders
    )
    expect(paused.body.data.job).toBeNull()
    expect((await api('PATCH', connectionPath, { status: 'ACTIVE' })).status).toBe(200)

    const otherForge = await api(
      'POST',
      '/api/internal/git-deploy/jobs/claim',
      { runnerId: 'gitlab-only' },
      { ...runnerJson, 'x-openflare-git-providers': 'gitlab' }
    )
    expect(otherForge.body.data.job).toBeNull()

    const claimed = await api(
      'POST',
      '/api/internal/git-deploy/jobs/claim',
      { runnerId: 'forge' },
      forgeHeaders
    )
    expect(claimed.status).toBe(200)
    expect(claimed.body.data.job).toMatchObject({
      provider: 'gitea',
      connectionId: connection.connectionId,
      installationId: null,
      commitSha: sha,
      repositoryOwner: 'team',
      repositoryName: name,
      connection: {
        connectionId: connection.connectionId,
        baseUrl: 'https://git.example.test/forge',
        token: ACCESS_TOKEN,
        tokenUsername: 'deploy-bot',
      },
    })
  })

  it('keeps GitHub-style and forge bindings to the same path distinct', async () => {
    const gitlab = await createConnection('gitlab')
    const gitea = await createConnection('gitea')
    const name = `shared-${randomUUID().slice(0, 8)}`
    const scope = await createWorker()
    const bind = async (provider: string, connectionId: string) =>
      api('PUT', bindingPath(await createWorker(scope)), {
        provider,
        connectionId,
        repositoryOwner: 'acme',
        repositoryName: name,
        branch: 'main',
      })
    expect((await bind('gitlab', gitlab.connection.connectionId)).status).toBe(201)
    expect((await bind('gitea', gitea.connection.connectionId)).status).toBe(201)
    // Same source on the same connection is still a duplicate root.
    expect((await bind('gitlab', gitlab.connection.connectionId)).status).toBe(409)
    // Provider/connection mismatch is refused.
    expect((await bind('gitea', gitlab.connection.connectionId)).status).toBeGreaterThanOrEqual(400)
  })
})
