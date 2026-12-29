/* eslint-disable @typescript-eslint/no-explicit-any -- JSON route assertions */
import { createHash, createHmac, generateKeyPairSync, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { importLegacyGitHubApp } from './githubAppImport.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'github-app-admin-token'
const CONSOLE_ORIGIN = 'https://console.example.com'
const WEBHOOK_URL = 'https://hooks.example.com/api/integrations/github/webhook'
const secrets = createSecretsCipher('github-app-secrets-key-0001')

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

maybe('GitHub App console setup', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const firstKey = rsaKeyPair()
  const rotatedKey = rsaKeyPair()
  const webhookSecret = 'github-app-webhook-secret-1234'
  const auth = { authorization: `Bearer ${TOKEN}` }
  const json = { ...auth, 'content-type': 'application/json' }
  const calls: Array<{ method: string; path: string; auth: string | null; body: any }> = []

  async function githubStub(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const requestUrl = new URL(String(input))
    const headers = new Headers(init?.headers)
    const method = init?.method ?? 'GET'
    const bodyText = typeof init?.body === 'string' ? init.body : null
    calls.push({
      method,
      path: requestUrl.pathname,
      auth: headers.get('authorization'),
      body: bodyText ? JSON.parse(bodyText) : null,
    })
    if (requestUrl.pathname === '/app-manifests/manifest-code/conversions' && method === 'POST') {
      return Response.json({
        id: 987654,
        slug: 'openflare-console',
        owner: { login: 'openflare', type: 'Organization' },
        pem: firstKey,
        webhook_secret: webhookSecret,
        client_id: 'Iv1.client',
        client_secret: 'client-secret-value',
      })
    }
    if (requestUrl.pathname === '/app' && method === 'GET') {
      return Response.json({
        id: 987654,
        slug: 'openflare-console',
        owner: { login: 'openflare', type: 'Organization' },
      })
    }
    if (requestUrl.pathname === '/app/installations' && method === 'GET') {
      return Response.json([
        {
          id: 444444,
          app_id: 987654,
          account: { login: 'octo-org', type: 'Organization' },
          suspended_at: null,
        },
      ])
    }
    if (requestUrl.pathname === '/app/installations/444444' && method === 'GET') {
      return Response.json({
        id: 444444,
        app_id: 987654,
        account: { login: 'octo-org', type: 'Organization' },
        suspended_at: null,
      })
    }
    if (requestUrl.pathname === '/app/installations/444444/access_tokens' && method === 'POST') {
      return Response.json({
        token: 'ghs_installation_token_value',
        expires_at: '2030-01-01T00:00:00Z',
      })
    }
    if (requestUrl.pathname === '/installation/repositories' && method === 'GET') {
      return Response.json({
        repositories: [
          {
            id: 97,
            name: 'site',
            default_branch: 'main',
            pushed_at: '2026-12-01T10:00:00Z',
            owner: { login: 'octo-org' },
          },
        ],
      })
    }
    if (requestUrl.pathname === '/repos/octo-org/site/branches' && method === 'GET') {
      return Response.json([{ name: 'main', commit: { sha: 'a'.repeat(40) } }])
    }
    return new Response(null, { status: 404 })
  }

  beforeAll(async () => {
    const schema = `github_apps_${randomUUID().replaceAll('-', '')}`
    const admin = new Pool({ connectionString: url, max: 1 })
    await admin.query(`create schema ${schema}`)
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      secrets,
      consolePublicOrigin: CONSOLE_ORIGIN,
      githubWebhookUrl: WEBHOOK_URL,
      githubAppApi: { fetchImpl: githubStub },
    })
    return async () => {
      try {
        await admin.query(`drop schema if exists ${schema} cascade`)
      } finally {
        await admin.end()
      }
    }
  })

  afterAll(async () => {
    await clearTestApps()
    await pool.end()
  })

  beforeEach(async () => {
    calls.length = 0
    await pool.query('delete from plane_github_app_states')
    await clearTestApps()
  })

  async function clearTestApps() {
    await pool.query(
      `delete from plane_github_installations where installation_id in ('444444','555555')`
    )
    await pool.query(`delete from plane_github_apps where app_id='987654'`)
  }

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
      location: res.headers.get('location'),
      body: text ? JSON.parse(text) : null,
    }
  }

  async function createManifestApp(): Promise<string> {
    const started = await api('POST', '/api/v1/git-deploy/github-app/manifest', {
      ownerType: 'Organization',
      organization: 'openflare',
    })
    expect(started.status).toBe(200)
    expect(started.body.data.actionUrl).toBe(
      'https://github.com/organizations/openflare/settings/apps/new'
    )
    const manifest = JSON.parse(started.body.data.fields.manifest)
    expect(manifest.hook_attributes.url).toBe(WEBHOOK_URL)
    expect(manifest.redirect_url).toBe(
      CONSOLE_ORIGIN + '/api/v1/git-deploy/github-app/manifest/callback'
    )
    expect(manifest.default_permissions).toEqual({
      metadata: 'read',
      contents: 'read',
      statuses: 'write',
      pull_requests: 'read',
    })
    const callback = await api(
      'GET',
      `/api/v1/git-deploy/github-app/manifest/callback?code=manifest-code&state=${encodeURIComponent(started.body.data.fields.state)}`,
      undefined,
      auth
    )
    expect(callback.status).toBe(302)
    expect(callback.location).toBe(CONSOLE_ORIGIN + '/settings?githubApp=created')
    return started.body.data.fields.state
  }

  it('creates an App from a manifest, seals its credentials and never returns them', async () => {
    const state = await createManifestApp()
    const apps = await api('GET', '/api/v1/git-deploy/github-app')
    expect(apps.status).toBe(200)
    expect(apps.body.data.apps).toHaveLength(1)
    expect(apps.body.data.apps[0]).toMatchObject({
      appId: '987654',
      slug: 'openflare-console',
      ownerLogin: 'openflare',
      credentialSource: 'MANIFEST',
      hasPrivateKey: true,
      hasWebhookSecret: true,
      hasClientSecret: true,
    })
    const serialized = JSON.stringify(apps.body)
    expect(serialized).not.toContain(firstKey)
    expect(serialized).not.toContain(webhookSecret)
    expect(serialized).not.toContain('client-secret-value')
    const stored = await pool.query(
      'select private_key_enc, webhook_secret_enc from plane_github_apps'
    )
    expect(stored.rows[0].private_key_enc).toMatch(/^enc:v2:/)
    expect(stored.rows[0].webhook_secret_enc).toMatch(/^enc:v2:/)
    expect(
      calls.filter((call) => call.path === '/app-manifests/manifest-code/conversions')
    ).toHaveLength(1)
    // The one-hour manifest code is single-use.
    const replay = await api(
      'GET',
      `/api/v1/git-deploy/github-app/manifest/callback?code=manifest-code&state=${encodeURIComponent(state)}`,
      undefined,
      auth
    )
    expect(replay.status).toBe(400)
    expect(replay.body.error.code).toBe('OF_GITHUB_APP_STATE_INVALID')
  })

  it('rejects forged and expired state before calling GitHub', async () => {
    const missingOrganization = await api('POST', '/api/v1/git-deploy/github-app/manifest', {
      ownerType: 'Organization',
    })
    expect(missingOrganization.status).toBe(400)
    const forged = await api(
      'GET',
      '/api/v1/git-deploy/github-app/manifest/callback?code=c&state=' + 'a'.repeat(43),
      undefined,
      auth
    )
    expect(forged.status).toBe(400)
    const started = await api('POST', '/api/v1/git-deploy/github-app/manifest', {
      ownerType: 'User',
    })
    await pool.query(`update plane_github_app_states set expires_at=now() - interval '1 minute'`)
    const expired = await api(
      'GET',
      `/api/v1/git-deploy/github-app/manifest/callback?code=c&state=${encodeURIComponent(started.body.data.fields.state)}`,
      undefined,
      auth
    )
    expect(expired.status).toBe(400)
    expect(calls.filter((call) => call.path.includes('conversions'))).toHaveLength(0)
  })

  it('installs the App on an account after verifying it against the App JWT', async () => {
    await createManifestApp()
    const started = await api('POST', '/api/v1/git-deploy/github-app/installations/start', {
      appId: '987654',
    })
    expect(started.status).toBe(200)
    const installUrl = new URL(started.body.data.url)
    expect(installUrl.origin + installUrl.pathname).toBe(
      'https://github.com/apps/openflare-console/installations/new'
    )
    const state = installUrl.searchParams.get('state')
    expect(state).toBeTruthy()

    const callback = await api(
      'GET',
      `/api/v1/git-deploy/github-app/install/callback?installation_id=444444&setup_action=install&state=${encodeURIComponent(state!)}`,
      undefined,
      auth
    )
    expect(callback.status).toBe(302)
    expect(callback.location).toBe(CONSOLE_ORIGIN + '/settings?githubApp=installed')
    const installations = await api('GET', '/api/v1/git-deploy/installations')
    expect(
      installations.body.data.installations.find(
        (installation: any) => installation.installationId === '444444'
      )
    ).toMatchObject({
      installationId: '444444',
      appId: '987654',
      accountLogin: 'octo-org',
      appSlug: 'openflare-console',
      privateKeySecretRef: null,
      webhookSecretRef: null,
    })
    const replay = await api(
      'GET',
      `/api/v1/git-deploy/github-app/install/callback?installation_id=444444&setup_action=install&state=${encodeURIComponent(state!)}`,
      undefined,
      auth
    )
    expect(replay.status).toBe(400)
  })

  it('lists and catalogs a managed installation through sealed credentials', async () => {
    await createManifestApp()
    const started = await api('POST', '/api/v1/git-deploy/github-app/installations/start', {
      appId: '987654',
    })
    const state = new URL(started.body.data.url).searchParams.get('state')
    await api(
      'GET',
      `/api/v1/git-deploy/github-app/install/callback?installation_id=444444&setup_action=install&state=${encodeURIComponent(state!)}`,
      undefined,
      auth
    )

    const available = await api('GET', '/api/v1/git-deploy/available-installations')
    expect(available.status).toBe(200)
    expect(available.body.data.installations[0]).toMatchObject({
      installationId: '444444',
      appId: '987654',
      accountLogin: 'octo-org',
    })
    const repos = await api('GET', '/api/v1/git-deploy/installations/444444/catalog')
    expect(repos.body.data.repositories).toEqual([
      { id: 97, name: 'octo-org/site', defaultBranch: 'main', pushedAt: '2026-12-01T10:00:00Z' },
    ])
    const branches = await api(
      'GET',
      '/api/v1/git-deploy/installations/444444/catalog?repositoryId=97'
    )
    expect(branches.body.data.branches).toEqual([{ name: 'main', sha: 'a'.repeat(40) }])
    const tokenRequests = calls.filter((call) =>
      call.path.endsWith('/app/installations/444444/access_tokens')
    )
    expect(tokenRequests.map((call) => call.body)).toEqual([
      { permissions: { metadata: 'read' } },
      { permissions: { contents: 'read' }, repository_ids: [97] },
    ])
  })

  it('connects an existing App, rotates its key and verifies stored webhook signatures', async () => {
    const connected = await api('POST', '/api/v1/git-deploy/github-app/connect', {
      appId: '987654',
      privateKeyPem: firstKey,
      webhookSecret,
    })
    expect(connected.status).toBe(201)
    expect(connected.body.data.app).toMatchObject({
      slug: 'openflare-console',
      credentialSource: 'CONNECTED',
    })
    const rotated = await api('PUT', '/api/v1/git-deploy/github-app/987654/key', {
      privateKeyPem: rotatedKey,
    })
    expect(rotated.status).toBe(200)
    expect(rotated.body.data.app.hasPrivateKey).toBe(true)
    await pool.query(
      `insert into plane_github_installations
         (installation_id, app_id, account_login, account_type)
       values ('444444','987654','octo-org','Organization')`
    )

    const payload = JSON.stringify({
      ref: 'refs/heads/main',
      after: 'b'.repeat(40),
      repository: { name: 'site', full_name: 'octo-org/site', owner: { login: 'octo-org' } },
      installation: { id: 444444 },
      sender: { login: 'octocat' },
    })
    const signature = `sha256=${createHmac('sha256', webhookSecret).update(payload).digest('hex')}`
    const webhook = await app.request('/api/integrations/github/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-delivery': randomUUID(),
        'x-github-event': 'push',
        'x-github-hook-installation-target-id': '987654',
        'x-hub-signature-256': signature,
      },
      body: payload,
    })
    expect([200, 202]).toContain(webhook.status)
    const wrong = await app.request('/api/integrations/github/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-delivery': randomUUID(),
        'x-github-event': 'push',
        'x-github-hook-installation-target-id': '987654',
        'x-hub-signature-256': 'sha256=' + '0'.repeat(64),
      },
      body: payload,
    })
    expect(wrong.status).toBe(401)
  })

  it('imports installer credentials once without clearing their legacy references', async () => {
    await pool.query(
      `insert into plane_github_installations
         (installation_id, app_id, account_login, account_type,
          private_key_secret_ref, webhook_secret_ref)
       values ('555555','987654','legacy-org','Organization',
               'file:/run/secrets/github_app_private_key',
               'file:/run/secrets/github_webhook_secret')`
    )
    const previousId = process.env.GITHUB_APP_ID
    const previousKey = process.env.GITHUB_APP_PRIVATE_KEY
    const previousSecret = process.env.GITHUB_WEBHOOK_SECRET
    process.env.GITHUB_APP_ID = '987654'
    process.env.GITHUB_APP_PRIVATE_KEY = rotatedKey
    process.env.GITHUB_WEBHOOK_SECRET = webhookSecret
    try {
      await importLegacyGitHubApp(pool, { secrets, api: { fetchImpl: githubStub } })
    } finally {
      if (previousId === undefined) delete process.env.GITHUB_APP_ID
      else process.env.GITHUB_APP_ID = previousId
      if (previousKey === undefined) delete process.env.GITHUB_APP_PRIVATE_KEY
      else process.env.GITHUB_APP_PRIVATE_KEY = previousKey
      if (previousSecret === undefined) delete process.env.GITHUB_WEBHOOK_SECRET
      else process.env.GITHUB_WEBHOOK_SECRET = previousSecret
    }
    const imported = await pool.query(
      `select credential_source, private_key_enc from plane_github_apps where app_id='987654'`
    )
    expect(imported.rows[0]).toMatchObject({ credential_source: 'LEGACY' })
    expect(imported.rows[0].private_key_enc).toMatch(/^enc:v2:/)
    const installation = await pool.query(
      `select private_key_secret_ref from plane_github_installations where installation_id='555555'`
    )
    expect(installation.rows[0].private_key_secret_ref).toBe(
      'file:/run/secrets/github_app_private_key'
    )
    // A second boot does not overwrite a managed row.
    await importLegacyGitHubApp(pool, { secrets, api: { fetchImpl: githubStub } })
    const count = await pool.query(
      `select count(*)::int as n from plane_github_apps where app_id='987654'`
    )
    expect(count.rows[0].n).toBe(1)
  })
})
