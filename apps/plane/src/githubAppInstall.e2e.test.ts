/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Console-driven GitHub App installation against a real Postgres and a stubbed
 * trusted runner catalog: the one-time session-bound state, the setup callback
 * for install/update/request, App ownership verification, replay rejection and
 * registration with the deployment's configured credential references.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { bundleKeyFor, type BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { githubAppInstallConfigFromEnv } from './githubAppInstall.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'github-app-install-admin-token-0123456'
const PASSWORD = 'github-app-install-console-password'
const APP_ID = '5001'
const PRIVATE_KEY_REF = 'file:/run/secrets/github_app_private_key'
const WEBHOOK_REF = 'file:/run/secrets/github_webhook_secret'

class NoBundles implements BundleStore {
  async put() {
    return { key: bundleKeyFor('f'.repeat(64)), sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

interface InstallationReply {
  installationId: string
  appId: string
  accountLogin: string
  accountType: 'User' | 'Organization'
  status: 'ACTIVE' | 'SUSPENDED'
}

maybe('console GitHub App install flow e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let server: Server
  let catalogUrl: string
  const calls: { scope: string; installationId: string | null }[] = []
  let installationReply: InstallationReply | null = null

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    server = createServer((req, res) => {
      const query = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams
      const scope = query.get('scope') ?? ''
      const installationId = query.get('installationId')
      calls.push({ scope, installationId })
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      if (!(req.headers.authorization ?? '').startsWith('Bearer ')) {
        send(401, {})
        return
      }
      if (scope === 'app') {
        send(200, { id: APP_ID, slug: 'openflare-e2e-app' })
        return
      }
      if (scope === 'installation') {
        if (!installationReply) {
          send(404, {})
          return
        }
        send(200, installationReply)
        return
      }
      send(404, {})
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    catalogUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/catalog`
    app = createApp({
      pool,
      store: createPlaneStore(pool),
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
      adminToken: ADMIN,
      consolePassword: PASSWORD,
      secrets: createSecretsCipher('github-app-install-secrets-key-0001'),
      gitCatalogUrl: catalogUrl,
      gitRunnerToken: 'github-app-install-runner-token-0123456789',
      gitHubApp: githubAppInstallConfigFromEnv({
        GITHUB_APP_ID: APP_ID,
        GITHUB_APP_PRIVATE_KEY_FILE: '/run/secrets/github_app_private_key',
        GITHUB_WEBHOOK_SECRET_FILE: '/run/secrets/github_webhook_secret',
      }),
    })
  })

  afterAll(async () => {
    await pool.query('delete from plane_github_install_states')
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await pool.end()
  })

  beforeEach(async () => {
    calls.length = 0
    installationReply = null
    await pool.query('delete from plane_github_install_states')
    await pool.query('delete from plane_git_webhook_deliveries')
    await pool.query('delete from plane_git_commit_statuses')
    await pool.query('delete from plane_git_deployment_events')
    await pool.query('delete from plane_git_deployments')
    await pool.query('delete from plane_git_repositories')
    await pool.query('delete from plane_github_installations')
  })

  async function signIn(): Promise<string> {
    const res = await app.request('/api/v1/auth/sign-in', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: PASSWORD }),
    })
    expect(res.status).toBe(201)
    return ((await res.json()) as any).data.token
  }

  const sessionHeaders = (token: string, mutation = false) => ({
    authorization: `Session ${token}`,
    'content-type': 'application/json',
    ...(mutation ? { 'x-openflare-console-request': '1' } : {}),
  })

  async function startInstall(token: string): Promise<{ installUrl: string; state: string }> {
    const res = await app.request('/api/v1/git-deploy/github-app/install', {
      method: 'POST',
      headers: sessionHeaders(token, true),
      body: '{}',
    })
    expect(res.status, await res.clone().text()).toBe(201)
    const body = (await res.json()) as any
    const installUrl = body.data.installUrl as string
    const state = new URL(installUrl).searchParams.get('state')
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/)
    return { installUrl, state: state! }
  }

  async function callback(token: string, query: Record<string, string>) {
    const search = new URLSearchParams(query)
    return app.request(`/api/v1/git-deploy/github-app/callback?${search}`, {
      headers: sessionHeaders(token),
    })
  }

  it('starts from the console, registers on the setup callback, and refuses replay', async () => {
    const token = await signIn()
    const { installUrl, state } = await startInstall(token)
    expect(new URL(installUrl).origin).toBe('https://github.com')
    expect(new URL(installUrl).pathname).toBe('/apps/openflare-e2e-app/installations/new')
    expect(installUrl).not.toContain(PRIVATE_KEY_REF)
    expect(calls).toEqual([{ scope: 'app', installationId: null }])

    installationReply = {
      installationId: '98765',
      appId: APP_ID,
      accountLogin: 'openflare-org',
      accountType: 'Organization',
      status: 'ACTIVE',
    }
    const res = await callback(token, {
      state,
      installation_id: '98765',
      setup_action: 'install',
    })
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/settings?github=installed&installation_id=98765')
    const [row] = (
      await pool.query(
        `select installation_id, app_id, account_login, account_type, status,
                private_key_secret_ref, webhook_secret_ref
           from plane_github_installations where installation_id='98765'`
      )
    ).rows
    expect(row).toEqual({
      installation_id: '98765',
      app_id: APP_ID,
      account_login: 'openflare-org',
      account_type: 'Organization',
      status: 'ACTIVE',
      private_key_secret_ref: PRIVATE_KEY_REF,
      webhook_secret_ref: WEBHOOK_REF,
    })

    const replay = await callback(token, {
      state,
      installation_id: '98765',
      setup_action: 'install',
    })
    expect(replay.status).toBe(400)
    expect(((await replay.json()) as any).error.code).toBe('OF_GITHUB_APP_SETUP_STATE_INVALID')
  })

  it('binds the state to the console session and rejects forged callbacks', async () => {
    const first = await signIn()
    const second = await signIn()
    const { state } = await startInstall(first)
    installationReply = {
      installationId: '98765',
      appId: APP_ID,
      accountLogin: 'openflare-org',
      accountType: 'Organization',
      status: 'ACTIVE',
    }

    const otherSession = await callback(second, {
      state,
      installation_id: '98765',
      setup_action: 'install',
    })
    expect(otherSession.status).toBe(400)

    const forged = await callback(first, {
      state: 'A'.repeat(43),
      installation_id: '98765',
      setup_action: 'install',
    })
    expect(forged.status).toBe(400)

    const anonymous = await app.request(
      `/api/v1/git-deploy/github-app/callback?state=${state}&installation_id=98765`
    )
    expect(anonymous.status).toBe(401)

    const accepted = await callback(first, {
      state,
      installation_id: '98765',
      setup_action: 'install',
    })
    expect(accepted.status).toBe(303)
  })

  it('requires a console session to start the flow', async () => {
    const res = await app.request('/api/v1/git-deploy/github-app/install', {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(res.status).toBe(403)
    expect(((await res.json()) as any).error.code).toBe('OF_GITHUB_APP_INSTALL_SESSION_REQUIRED')
  })

  it('rejects an installation that belongs to another App', async () => {
    const token = await signIn()
    const { state } = await startInstall(token)
    installationReply = {
      installationId: '98765',
      appId: '6001',
      accountLogin: 'other-org',
      accountType: 'Organization',
      status: 'ACTIVE',
    }
    const res = await callback(token, {
      state,
      installation_id: '98765',
      setup_action: 'install',
    })
    expect(res.status).toBe(409)
    expect(((await res.json()) as any).error.code).toBe('OF_GITHUB_APP_MISMATCH')
    const count = await pool.query('select 1 from plane_github_installations')
    expect(count.rowCount).toBe(0)
  })

  it('handles update and request setup actions', async () => {
    const token = await signIn()
    installationReply = {
      installationId: '98765',
      appId: APP_ID,
      accountLogin: 'renamed-org',
      accountType: 'Organization',
      status: 'ACTIVE',
    }
    const update = await callback(token, {
      state: (await startInstall(token)).state,
      installation_id: '98765',
      setup_action: 'update',
    })
    expect(update.status).toBe(303)
    expect(update.headers.get('location')).toBe('/settings?github=updated&installation_id=98765')
    const [row] = (
      await pool.query(
        "select account_login, status from plane_github_installations where installation_id='98765'"
      )
    ).rows
    expect(row).toEqual({ account_login: 'renamed-org', status: 'ACTIVE' })

    const request = await callback(token, {
      state: (await startInstall(token)).state,
      setup_action: 'request',
    })
    expect(request.status).toBe(303)
    expect(request.headers.get('location')).toBe('/settings?github=requested')
  })

  it('maps a missing installation to 404 and a suspended one to SUSPENDED', async () => {
    const token = await signIn()
    const missing = await callback(token, {
      state: (await startInstall(token)).state,
      installation_id: '98765',
      setup_action: 'install',
    })
    expect(missing.status).toBe(404)
    expect(((await missing.json()) as any).error.code).toBe('OF_GITHUB_INSTALLATION_NOT_FOUND')

    installationReply = {
      installationId: '98765',
      appId: APP_ID,
      accountLogin: 'openflare-org',
      accountType: 'User',
      status: 'SUSPENDED',
    }
    const suspended = await callback(token, {
      state: (await startInstall(token)).state,
      installation_id: '98765',
      setup_action: 'install',
    })
    expect(suspended.status).toBe(303)
    const [row] = (
      await pool.query(
        "select account_type, status from plane_github_installations where installation_id='98765'"
      )
    ).rows
    expect(row).toEqual({ account_type: 'User', status: 'SUSPENDED' })
  })
})
