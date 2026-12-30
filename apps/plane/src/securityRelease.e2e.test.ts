/**
 * Release security smoke matrix.
 *
 * Unlike feature tests, these assertions start from the registered route
 * inventory instead of a hand-picked handful of paths. A newly added
 * management route is automatically required to reject an anonymous caller;
 * the intentional bearer-less management operations are the CLI PKCE exchange
 * and the pending-request registration that precedes it, and both must still
 * fail closed without valid input.
 */
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { CLI_AUTH_EXCHANGE_PATH, CLI_AUTH_REGISTER_PATH } from './admin/cliAuth.js'
import { createApp, type AppDeps } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'release-security-admin-token-0123456789'
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

interface RouteRecord {
  method: string
  path: string
}

function registeredRoutes(app: unknown): RouteRecord[] {
  const records = (app as { routes?: RouteRecord[] }).routes ?? []
  const seen = new Set<string>()
  const routes: RouteRecord[] = []
  for (const route of records) {
    if (!METHODS.has(route.method)) continue
    const key = `${route.method} ${route.path}`
    if (seen.has(key)) continue
    seen.add(key)
    routes.push({ method: route.method, path: route.path })
  }
  return routes.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method))
}

const PUBLIC_ROUTES = new Set([
  'GET /healthz',
  // Load-balancer readiness: only reports whether the database is writable.
  'GET /readyz',
  'GET /.well-known/oauth-protected-resource/mcp',
  'GET /.well-known/oauth-protected-resource',
  'GET /.well-known/oauth-authorization-server',
  'GET /.well-known/openid-configuration',
  'POST /oauth/register',
  'GET /oauth/authorize',
  'POST /oauth/authorize',
  'POST /oauth/token',
  'POST /oauth/revoke',
  `POST ${CLI_AUTH_EXCHANGE_PATH}`,
  // The CLI has no credential before login; registering the pending request
  // grants nothing and is rate limited per client address and process-wide.
  `POST ${CLI_AUTH_REGISTER_PATH}`,
  // Console sign-in: the login and password in the body are the credential;
  // it is rate limited per login and per client address.
  'POST /api/v1/auth/sign-in',
  // Passwordless passkey sign-in: the discoverable-credential assertion is the
  // credential, bound to a single-use challenge; options are capped per client
  // address and by live challenges, and failures share the sign-in limiters.
  'POST /api/v1/auth/passkey/options',
  'POST /api/v1/auth/passkey/sign-in',
  // Invitation and password reset links: the single-use token in the body is
  // the credential; failures are rate limited per client address.
  'POST /api/v1/invites/inspect',
  'POST /api/v1/invites/accept',
  'POST /api/v1/auth/password-reset',
  'POST /api/v1/auth/password-reset/complete',
  // First-run setup: the one-time setup token in the body is the credential;
  // wrong tokens lock setup installation-wide. Closed once the owner has a
  // password.
  'GET /api/v1/setup',
  'POST /api/v1/setup/verify',
  'POST /api/v1/setup/complete',
  // Extension identity verification keys are public key material by design:
  // an extension verifies the plane's signatures without any plane credential.
  'GET /api/internal/extension-identity/keys',
])

function concretePath(template: string): string {
  // Hono path parameters match any single segment. Authentication middleware
  // runs before shape validation, so a simple concrete segment is enough to
  // select the intended route without depending on resource fixtures.
  return template.replaceAll(/:[^/]+/g, 'x').replaceAll('*', 'x')
}

maybe('release security route inventory e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let deps: AppDeps

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    deps = {
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: ADMIN,
      secrets: createSecretsCipher('release-security-secrets-key-00000001'),
      signing: resolvePlaneSigningKey('release-security-signing-key-00000001'),
      metrics: testMetricsStore(),
      githubWebhookSecret: 'release-security-webhook-secret',
      githubAppId: '123456',
    }
    app = createApp(deps)
  })

  afterAll(async () => {
    await pool.end()
  })

  it('every non-public registered route rejects an anonymous caller', async () => {
    const routes = registeredRoutes(app)
    // Guard the guard: a broken reflection assumption must not turn this into
    // a vacuous test. The current plane exposes roughly three hundred routes.
    expect(routes.length).toBeGreaterThan(250)

    const failures: string[] = []
    for (const route of routes) {
      const key = `${route.method} ${route.path}`
      if (PUBLIC_ROUTES.has(key)) continue
      const response = await app.request(concretePath(route.path), { method: route.method })
      if (response.status !== 401) failures.push(`${key} -> ${response.status}`)
    }
    expect(failures).toEqual([])
  })

  it('the bearer-less CLI login routes fail closed without valid input', async () => {
    const response = await app.request(CLI_AUTH_EXCHANGE_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'a'.repeat(43), verifier: 'b'.repeat(43) }),
    })
    expect(response.status).toBe(400)
    const body = (await response.json()) as { data?: unknown }
    expect(body.data ?? null).toBeNull()
    // Registration grants nothing either: a malformed request is refused
    // before a row exists.
    const registration = await app.request(CLI_AUTH_REGISTER_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challenge: 'short', port: 80, label: '' }),
    })
    expect(registration.status).toBe(400)
  })

  it('only protocol-required OAuth discovery and handshake endpoints are public', async () => {
    const metadata = await app.request('/.well-known/oauth-authorization-server')
    expect(metadata.status).toBe(200)
    // Dynamic registration is part of the MCP OAuth protocol, but malformed
    // input must be rejected by schema/redirect validation rather than create
    // state or leak a client credential.
    const registered = await app.request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://example.com/callback'] }),
    })
    expect(registered.status).toBe(201)
    const body = (await registered.json()) as { client_id?: unknown; client_secret?: unknown }
    expect(typeof body.client_id).toBe('string')
    expect(body.client_secret).toBeUndefined()
    const invalid = await app.request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['javascript:alert(1)'] }),
    })
    expect(invalid.status).toBe(400)
  })
})
