/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
/**
 * Removing a forge connection or a GitHub App installation: a soft delete that
 * is refused while a repository binding still uses the provider.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { createGitHubBindingTestDeps } from './gitProviders/githubBindingTesting.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'git-provider-removal-admin-token'

class NoBundles implements BundleStore {
  async put(): Promise<never> {
    throw new Error('not used')
  }
  async get() {
    return null
  }
}

let installationCounter = 3_000_000_000 + (randomBytes(2).readUInt16BE(0) % 1000)

maybe('git provider removal', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }

  const schema = `git_test_${randomUUID().replaceAll('-', '')}`
  beforeAll(async () => {
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` })
    await pool.query(`create schema ${schema}`)
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: createSecretsCipher('git-provider-removal-secrets-key-01'),
      githubAppId: '123456',
      gitBinding: createGitHubBindingTestDeps().deps,
    })
  })

  afterAll(async () => {
    await pool.query(`drop schema if exists ${schema} cascade`)
    await pool.end()
  })

  async function api(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = json
  ): Promise<{ status: number; body: any }> {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function createWorker() {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const cell = `rc${suffix}`
    const team = `rt${suffix}`
    const worker = `w${suffix}`
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [cell])
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [team, 'Removal'])
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [`${team}:${worker}`, team, cell, worker]
    )
    return `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/git-deploy/binding`
  }

  async function createConnection() {
    const created = await api('POST', '/api/v1/git-deploy/connections', {
      provider: 'gitlab',
      displayName: 'removal test',
      baseUrl: 'https://git.example.test/forge/',
      accessToken: 'glpat-removal-access-token-01',
    })
    expect(created.status).toBe(201)
    return created.body.data.connection.connectionId as string
  }

  async function createInstallation() {
    const id = String(installationCounter++)
    const created = await api('PUT', `/api/v1/git-deploy/installations/${id}`, {
      appId: '123456',
      accountLogin: 'openflare-removal',
      accountType: 'Organization',
      privateKeySecretRef: 'env-file:GITHUB_APP_PRIVATE_KEY_FILE',
      webhookSecretRef: 'env-file:GITHUB_WEBHOOK_SECRET_FILE',
    })
    expect(created.status).toBe(201)
    return id
  }

  it('refuses to remove a connection a binding still uses, then removes it once unbound', async () => {
    const connectionId = await createConnection()
    const binding = await createWorker()
    const bound = await api('PUT', binding, {
      provider: 'gitlab',
      connectionId,
      repositoryOwner: 'platform',
      repositoryName: `removal-${randomUUID().slice(0, 8)}`,
      branch: 'main',
      status: 'DISABLED',
    })
    expect(bound.status).toBe(201)
    const path = `/api/v1/git-deploy/connections/${connectionId}`

    const edited = await api('PATCH', path, { status: 'REMOVED', displayName: 'must not persist' })
    expect(edited.status).toBe(409)
    expect(edited.body.error.code).toBe('OF_GIT_CONNECTION_IN_USE')
    const current = (await api('GET', path)).body.data.connection
    expect(current.status).toBe('ACTIVE')
    expect(current.displayName).not.toBe('must not persist')

    // A disabled binding keeps its claim, so it still blocks removal.
    const refused = await api('DELETE', path)
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('OF_GIT_CONNECTION_IN_USE')
    expect(refused.body.error.message).toContain('1 repository binding;')

    const id = bound.body.data.binding.bindingId
    const revision = bound.body.data.binding.revision
    expect(revision).toEqual(expect.any(String))
    const unbind = (key: string) => api('DELETE', binding, undefined, { ...json, 'If-Match': key })
    const staleRevision = await unbind('stale')
    expect(staleRevision.status).toBe(412)
    expect(staleRevision.body.error.code).toBe('REQUEST_REJECTED')
    expect((await unbind(id)).status).toBe(412)
    const job = randomBytes(13).toString('hex')
    await pool.query(
      `insert into plane_git_deployments
      (deployment_id,binding_id,delivery_id,provider,connection_id,team_id,cell_id,worker_id,worker_name,repo_owner,repo_name,branch,ref,commit_sha,status)
      select $2,binding_id,$2,provider,connection_id,team_id,cell_id,worker_id,worker_name,repo_owner,repo_name,branch,'refs/heads/main',repeat('a',40),'BUILDING'
      from plane_git_repositories where binding_id=$1`,
      [id, job]
    )
    const busyDeployment = await unbind(revision)
    expect(busyDeployment.status).toBe(409)
    expect(busyDeployment.body.error.code).toBe('OF_GIT_RESOURCE_CONFLICT')
    await pool.query("update plane_git_deployments set status='SUCCEEDED' where deployment_id=$1", [
      job,
    ])
    const preview = `pv${randomBytes(12).toString('hex')}`
    const [owner] = (
      await pool.query('select team_id, cell_id from plane_git_repositories where binding_id=$1', [
        id,
      ])
    ).rows
    await pool.query(
      `insert into plane_git_previews
        (preview_id,binding_id,team_id,cell_id,provider,pr_number,is_fork,head_sha,target_type,
         base_container_id,base_container_name,hostname,access_mode,status,expires_at)
       values ($1,$2,$3,$4,'gitlab',1,false,$5,'app','ctr_base','base-app',$6,'PUBLIC','ACTIVE',
               now() + interval '1 day')`,
      [preview, id, owner.team_id, owner.cell_id, 'b'.repeat(40), `pr-1--${id}.example.test`]
    )
    const busyPreview = await unbind(revision)
    expect(busyPreview.status).toBe(409)
    expect(busyPreview.body.error.code).toBe('OF_GIT_RESOURCE_CONFLICT')
    await pool.query("update plane_git_previews set status='CLOSED' where preview_id=$1", [preview])
    expect((await unbind(revision)).status).toBe(200)
    expect((await api('GET', binding)).status).toBe(404)
    const removed = await api('DELETE', path)
    expect(removed.status).toBe(200)
    expect(removed.body.data).toEqual({ connectionId, deleted: true })
    const history = await api('GET', binding.replace('/binding', '/jobs'))
    expect(history.status).toBe(200)
    expect(JSON.stringify(history.body.data)).toContain(job)

    const stale = await api('PUT', binding, {
      provider: 'gitlab',
      connectionId,
      repositoryOwner: 'platform',
      repositoryName: 'after-removal',
      branch: 'main',
      status: 'DISABLED',
    })
    expect(stale.status).toBe(409)
    expect(stale.body.error.code).toBe('OF_GIT_CONNECTION_INACTIVE')

    const listed = await api('GET', '/api/v1/git-deploy/connections')
    expect(
      listed.body.data.connections.map((c: { connectionId: string }) => c.connectionId)
    ).not.toContain(connectionId)
    const [row] = (
      await pool.query('select status from plane_git_connections where connection_id=$1', [
        connectionId,
      ])
    ).rows
    expect(row.status).toBe('REMOVED')
    // Removing twice reports the connection as gone.
    const again = await api('DELETE', path)
    expect(again.status).toBe(404)
    expect(again.body.error.code).toBe('OF_GIT_CONNECTION_NOT_FOUND')
  })

  it('rejects stale Git unbind confirmations after repository, build-variable or lifecycle changes', async () => {
    const connectionId = await createConnection()
    const binding = await createWorker()
    const put = (patch: Record<string, unknown> = {}) =>
      api('PUT', binding, {
        provider: 'gitlab',
        connectionId,
        repositoryOwner: 'platform',
        repositoryName: 'stale-confirm',
        branch: 'main',
        status: 'DISABLED',
        ...patch,
      })
    const unbind = (revision: string, quoted = false) =>
      api('DELETE', binding, undefined, {
        ...json,
        'If-Match': quoted ? `"${revision}"` : revision,
      })
    const revision = async () => (await api('GET', binding)).body.data.binding.revision as string
    const created = await put()
    expect(created.status).toBe(201)
    const bindingId = created.body.data.binding.bindingId
    const rev1 = created.body.data.binding.revision
    expect(typeof rev1).toBe('string')

    // Variable-only change: the binding ID survives, the revision does not.
    const envPath = binding.replace(/\/binding$/, '/build-environment')
    const env = await api('GET', envPath)
    expect(env.status).toBe(200)
    const savedEnv = await api('PUT', envPath, [{ name: 'MODE', secret: false, value: 'stale' }], {
      ...json,
      'If-Match': `"${env.body.data.revision}"`,
    })
    expect(savedEnv.status).toBe(200)
    const rev2 = await revision()
    expect(rev2).not.toBe(rev1)
    const staleAfterVariables = await unbind(rev1)
    expect(staleAfterVariables.status).toBe(412)
    expect(staleAfterVariables.body.error.code).toBe('REQUEST_REJECTED')
    expect((await api('GET', binding)).body.data.binding).toMatchObject({
      bindingId,
      status: 'DISABLED',
      revision: rev2,
    })
    expect((await api('GET', envPath)).body.data.variables).toEqual([
      { name: 'MODE', secret: false, value: 'stale' },
    ])

    // Repository and branch change while the binding stays paused.
    const moved = await put({ repositoryName: 'stale-confirm-moved', branch: 'release' })
    expect(moved.status).toBe(200)
    expect(moved.body.data.binding.bindingId).toBe(bindingId)
    const rev3 = moved.body.data.binding.revision
    expect(rev3).not.toBe(rev2)
    const staleAfterMove = await unbind(rev2)
    expect(staleAfterMove.status).toBe(412)
    expect((await api('GET', binding)).body.data.binding).toMatchObject({
      repository: 'platform/stale-confirm-moved',
      branch: 'release',
      status: 'DISABLED',
      revision: rev3,
    })

    // Pause -> reconnect -> pause ends paused with a different revision.
    const active = await put({
      repositoryName: 'stale-confirm-moved',
      branch: 'release',
      status: 'ACTIVE',
    })
    expect(active.status).toBe(200)
    const revActive = active.body.data.binding.revision
    expect(revActive).not.toBe(rev3)
    const paused = await put({
      repositoryName: 'stale-confirm-moved',
      branch: 'release',
      status: 'DISABLED',
    })
    expect(paused.status).toBe(200)
    const revPaused = paused.body.data.binding.revision
    expect(revPaused).not.toBe(rev3)
    expect(revPaused).not.toBe(revActive)
    const staleAfterCycle = await unbind(rev3)
    expect(staleAfterCycle.status).toBe(412)

    // An unchanged confirmation with the current quoted revision succeeds.
    expect((await unbind(revPaused, true)).status).toBe(200)
    expect((await api('GET', binding)).status).toBe(404)
  })

  it('keeps connection removal master-only', async () => {
    const connectionId = await createConnection()
    const token = `ofk_${randomBytes(24).toString('hex')}`
    await pool.query(
      'insert into plane_api_keys (id, label, token_hash, scopes) values ($1,$2,$3,$4)',
      [
        `key-${randomUUID().slice(0, 12)}`,
        'git provider removal e2e',
        createHash('sha256').update(token).digest('hex'),
        JSON.stringify(['git-deploy:read', 'git-deploy:write']),
      ]
    )
    const refused = await api(
      'DELETE',
      `/api/v1/git-deploy/connections/${connectionId}`,
      undefined,
      {
        authorization: `Bearer ${token}`,
      }
    )
    expect(refused.status).toBe(403)
    expect(refused.body.error.code).toBe('OF_GIT_CONNECTION_MASTER_ONLY')
    const [row] = (
      await pool.query('select status from plane_git_connections where connection_id=$1', [
        connectionId,
      ])
    ).rows
    expect(row.status).toBe('ACTIVE')
  })

  it('removes an unused installation, keeps a bound one, and lets a removed id register again', async () => {
    const bound = await createInstallation()
    const binding = await createWorker()
    expect(
      (
        await api('PUT', binding, {
          installationId: bound,
          repositoryOwner: 'OpenFlare-Test',
          repositoryName: `removal-${randomUUID().slice(0, 8)}`,
          branch: 'main',
        })
      ).status
    ).toBe(201)
    const boundPath = `/api/v1/git-deploy/installations/${bound}`
    const edited = await api('PUT', boundPath, {
      status: 'REMOVED',
      appId: '123456',
      accountLogin: 'changed',
      accountType: 'Organization',
    })
    expect(edited.status).toBe(409)
    expect(edited.body.error.code).toBe('OF_GITHUB_INSTALLATION_IN_USE')
    expect((await api('GET', boundPath)).body.data.installation).toMatchObject({
      accountLogin: 'openflare-removal',
      status: 'ACTIVE',
    })
    const refused = await api('DELETE', `/api/v1/git-deploy/installations/${bound}`)
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('OF_GITHUB_INSTALLATION_IN_USE')

    const unused = await createInstallation()
    const path = `/api/v1/git-deploy/installations/${unused}`
    const removed = await api('DELETE', path)
    expect(removed.status).toBe(200)
    expect(removed.body.data).toEqual({ installationId: unused, deleted: true })
    expect((await api('GET', path)).body.data.installation.status).toBe('REMOVED')
    expect((await api('DELETE', path)).status).toBe(404)
    expect((await api('DELETE', '/api/v1/git-deploy/installations/999999999999')).status).toBe(404)

    const restored = await api('PUT', path, {
      appId: '123456',
      accountLogin: 'openflare-removal',
      accountType: 'Organization',
      status: 'ACTIVE',
      privateKeySecretRef: 'env-file:GITHUB_APP_PRIVATE_KEY_FILE',
      webhookSecretRef: 'env-file:GITHUB_WEBHOOK_SECRET_FILE',
    })
    expect(restored.status).toBe(200)
    expect(restored.body.data.installation.status).toBe('ACTIVE')
  })

  it('filters and paginates cell bindings by provider beyond the first 500 Workers', async () => {
    const installationId = await createInstallation()
    const connectionId = await createConnection()
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const cell = `pc${suffix}`
    const team = `pt${suffix}`
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [cell])
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [team, 'Removal'])
    const workers = ['target-inst', 'target-conn']
    for (let index = 1; index <= 500; index++) workers.push(`w${index}`)
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name)
       select $1 || ':' || n.name, $1, $2, n.name
         from unnest($3::text[]) as n(name)`,
      [team, cell, workers]
    )
    await pool.query(
      `insert into plane_git_repositories
         (binding_id, installation_id, connection_id, team_id, cell_id, provider,
          target_type, worker_id, worker_name, repo_owner, repo_name, branch,
          root_directory, status, created_at, updated_at)
       select 'a' || lpad(g::text, 25, '0'), null, $1, $2, $3, 'gitlab',
              'worker', $2 || ':w' || g, 'w' || g, 'platform', 'repo-' || g,
              'main', '.', 'ACTIVE', now() + interval '1 hour', now() + interval '1 hour'
         from generate_series(1, 500) g`,
      [connectionId, team, cell]
    )
    await pool.query(
      `insert into plane_git_repositories
         (binding_id, installation_id, connection_id, team_id, cell_id, provider,
          target_type, worker_id, worker_name, repo_owner, repo_name, branch,
          root_directory, status, created_at, updated_at)
       values
         ('b' || lpad('1', 25, '0'), $1, null, $2, $3, 'github', 'worker',
          $2 || ':target-inst', 'target-inst', 'OpenFlare-Test', 'target-inst-repo',
          'main', '.', 'ACTIVE', now() - interval '1 hour', now() - interval '1 hour'),
         ('c' || lpad('1', 25, '0'), null, $4, $2, $3, 'gitlab', 'worker',
          $2 || ':target-conn', 'target-conn', 'platform', 'target-conn-repo',
          'main', '.', 'ACTIVE', now() - interval '2 hours', now() - interval '2 hours')`,
      [installationId, team, cell, connectionId]
    )
    const path = `/api/v1/cells/${cell}/git-deploy/bindings`

    const first = await api('GET', path)
    expect(first.status).toBe(200)
    expect(first.body.data.bindings).toHaveLength(500)
    expect(first.body.data.bindings.map((row: any) => row.workerName)).not.toContain('target-inst')
    expect(first.body.data.bindings.map((row: any) => row.workerName)).not.toContain('target-conn')
    expect(typeof first.body.data.nextCursor).toBe('string')
    const second = await api('GET', `${path}?before=${first.body.data.nextCursor}`)
    expect(second.status).toBe(200)
    expect(second.body.data.bindings.map((row: any) => row.workerName)).toEqual([
      'target-inst',
      'target-conn',
    ])
    expect(second.body.data.nextCursor).toBeNull()

    const byInstallation = await api('GET', `${path}?installationId=${installationId}`)
    expect(byInstallation.status).toBe(200)
    expect(byInstallation.body.data.bindings.map((row: any) => row.workerName)).toEqual([
      'target-inst',
    ])
    expect(byInstallation.body.data.nextCursor).toBeNull()

    const connectionWorkers: string[] = []
    let cursor: string | null = null
    let pages = 0
    do {
      const query = new URLSearchParams({ connectionId, limit: '100' })
      if (cursor) query.set('before', cursor)
      const page = await api('GET', `${path}?${query.toString()}`)
      expect(page.status).toBe(200)
      expect(page.body.data.bindings.every((row: any) => row.connectionId === connectionId)).toBe(
        true
      )
      connectionWorkers.push(...page.body.data.bindings.map((row: any) => row.workerName))
      cursor = page.body.data.nextCursor
      pages++
    } while (cursor && pages < 10)
    expect(pages).toBe(6)
    expect(connectionWorkers).toHaveLength(501)
    expect(connectionWorkers).toContain('target-conn')
    expect(connectionWorkers).not.toContain('target-inst')

    const ambiguous = await api(
      'GET',
      `${path}?installationId=${installationId}&connectionId=${connectionId}`
    )
    expect(ambiguous.status).toBe(400)
    expect((await api('GET', `${path}?limit=501`)).status).toBe(400)

    const readerToken = `ofk_${randomBytes(24).toString('hex')}`
    const restrictedToken = `ofk_${randomBytes(24).toString('hex')}`
    await pool.query(
      `insert into plane_api_keys (id, label, token_hash, scopes)
       values ($1, $2, $3, $4), ($5, $6, $7, $8)`,
      [
        `key-${randomUUID().slice(0, 12)}`,
        'bindings reader',
        createHash('sha256').update(readerToken).digest('hex'),
        JSON.stringify(['git-deploy:read']),
        `key-${randomUUID().slice(0, 12)}`,
        'bindings restricted',
        createHash('sha256').update(restrictedToken).digest('hex'),
        JSON.stringify(['workers:read']),
      ]
    )
    const scopedReader = await api('GET', `${path}?installationId=${installationId}`, undefined, {
      authorization: `Bearer ${readerToken}`,
    })
    expect(scopedReader.status).toBe(200)
    expect(scopedReader.body.data.bindings.map((row: any) => row.workerName)).toEqual([
      'target-inst',
    ])
    const deniedReader = await api('GET', `${path}?installationId=${installationId}`, undefined, {
      authorization: `Bearer ${restrictedToken}`,
    })
    expect(deniedReader.status).toBe(403)
  })
})
