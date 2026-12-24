/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Extension API v1 contract suite.
 *
 * Drives the reference extension in `contrib/extension-hello` against a real
 * plane (Hono app backed by Postgres) and checks every extension endpoint,
 * including negative authorization, manifest and version cases.
 */
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { FeatureFlags } from './featureFlags.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'

const databaseUrl = process.env.DATABASE_URL
const maybe = databaseUrl ? describe : describe.skip
const ADMIN = 'extension-contract-admin-token-0123456789'
const SECRETS_KEY = 'extension-contract-secrets-key-000000001'

interface HelloExtension {
  register(): Promise<{ extension: { id: string; status: string } }>
  heartbeat(
    status?: 'healthy' | 'degraded' | 'unhealthy',
    statusReason?: string
  ): Promise<{ extension: { status: string; statusReason: string | null } }>
  readConfig(): Promise<Record<string, unknown>>
  watch(
    cursor?: string,
    limit?: number
  ): Promise<{ events: Array<Record<string, unknown>>; cursor: string }>
  handleHttp(request: Request): Promise<Response>
}

interface HelloExtensionModule {
  HELLO_EXTENSION_ID: string
  createHelloExtension(options: {
    planeUrl: string
    token: string
    fetch?: typeof fetch
  }): HelloExtension
}

// The reference extension is built by its own workspace package. Import the
// built entry directly so every plane test exercises the same artifact an
// extension author publishes, without making apps/plane depend on the example.
const exampleEntry = new URL('../../../contrib/extension-hello/dist/index.js', import.meta.url).href
const helloModule = (await import(/* @vite-ignore */ exampleEntry)) as HelloExtensionModule
const HELLO_EXTENSION_ID = helloModule.HELLO_EXTENSION_ID
const createHelloExtension = helloModule.createHelloExtension

type Headers = Record<string, string>
const adminHeaders: Headers = {
  authorization: `Bearer ${ADMIN}`,
  'content-type': 'application/json',
}

maybe('extension API contract', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let features: FeatureFlags
  let schema: string

  beforeAll(async () => {
    schema = `extensions_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`
    pool = new Pool({
      connectionString: databaseUrl,
      options: '-c search_path=' + schema + ',public',
    })
    await pool.query('create schema ' + schema)
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    features = new FeatureFlags(pool, {
      provisioning: { imageBuildPipeline: true, gitDeploymentPipeline: true },
    })
    await features.refresh()
    app = createApp({
      pool,
      secrets: createSecretsCipher(SECRETS_KEY),
      adminToken: ADMIN,
      store: createPlaneStore(pool),
      metrics: testMetricsStore(),
      bundleStore: {
        async put() {
          throw new Error('not used')
        },
        async get() {
          return null
        },
      },
      featureFlags: features,
    })
  }, 90000)

  afterAll(async () => {
    if (!pool) return
    await pool.query('drop schema ' + schema + ' cascade')
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('delete from plane_extension_configs')
    await pool.query('delete from plane_extensions')
    await pool.query('delete from plane_api_keys')
    await features.refresh()
  })

  async function call(
    method: string,
    path: string,
    headers: Headers = adminHeaders,
    body?: unknown
  ): Promise<{ status: number; body: any }> {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    let parsed: any
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      // ignore: non-JSON responses are returned with a null body by this helper
      parsed = null
    }
    return { status: res.status, body: parsed }
  }

  async function credential(
    extensionId: string,
    scopes: string[] = ['extensions:read', 'extensions:write']
  ): Promise<{ id: string; token: string; headers: Headers }> {
    const created = await call(
      'POST',
      `/api/v1/system/extensions/${extensionId}/credentials`,
      adminHeaders,
      { scopes }
    )
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const token = created.body.data.key.token as string
    return {
      id: created.body.data.key.id as string,
      token,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    }
  }

  function planeFetch(): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const url = new URL(raw)
      if (url.origin !== 'http://plane.test') throw new Error(`unexpected URL ${raw}`)
      return app.request(url.pathname + url.search, {
        method: init?.method,
        headers: init?.headers,
        body: init?.body as string | undefined,
      })
    }) as typeof fetch
  }

  const manifest = {
    features: [
      {
        id: 'hello-labs',
        displayName: 'Hello Labs',
        description: 'Reference labs feature declared by the hello extension.',
        stage: 'labs',
      },
    ],
    navItems: [{ label: 'Hello', path: '/ext/hello' }],
    uiBasePath: '/',
  }

  const registerBody = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    displayName: `${id} extension`,
    version: '0.1.0',
    extensionApi: 'v1',
    manifest,
    ...extra,
  })

  async function maxAuditCursor(): Promise<string> {
    const {
      rows: [row],
    } = await pool.query('select coalesce(max(id), 0)::text as cursor from plane_audit_events')
    return String(row.cursor)
  }

  it('runs the reference extension through the full lifecycle', async () => {
    const cred = await credential(HELLO_EXTENSION_ID)
    const hello = createHelloExtension({
      planeUrl: 'http://plane.test',
      token: cred.token,
      fetch: planeFetch(),
    })

    const registered = await hello.register()
    expect(registered).toMatchObject({
      extension: {
        id: HELLO_EXTENSION_ID,
        displayName: 'Hello Extension',
        version: '0.1.0',
        extensionApi: 'v1',
        status: 'healthy',
        statusReason: null,
        manifest,
      },
      heartbeatIntervalMs: 30000,
      offlineAfterMs: 90000,
    })
    // Idempotent registration updates the same row.
    expect((await hello.register()).extension.id).toBe(HELLO_EXTENSION_ID)

    const listed = await call('GET', '/api/v1/system/extensions')
    expect(listed.status).toBe(200)
    expect(listed.body.data.extensions).toHaveLength(1)
    expect(listed.body.data.extensions[0]).toMatchObject({ id: 'hello', status: 'healthy' })

    const degraded = await hello.heartbeat('degraded', 'warming up')
    expect(degraded.extension).toMatchObject({
      status: 'degraded',
      statusReason: 'warming up',
    })
    expect((await call('GET', '/api/v1/system/extensions')).body.data.extensions[0]).toMatchObject({
      status: 'degraded',
      statusReason: 'warming up',
    })
    const healthy = await hello.heartbeat()
    expect(healthy.extension).toMatchObject({ status: 'healthy', statusReason: null })

    // Declared labs feature appears in the feature registry, default off.
    expect(await hello.readConfig()).toEqual({})
    await features.refresh()
    const featureList = await call('GET', '/api/v1/features')
    const declared = featureList.body.data.features.find((entry: any) => entry.id === 'hello-labs')
    expect(declared).toMatchObject({ status: 'off', default: false, stage: 'labs' })
    const enabled = await call('PUT', '/api/v1/system/features/hello-labs', adminHeaders, {
      enabled: true,
      revision: 0,
    })
    expect(enabled.status, JSON.stringify(enabled.body)).toBe(200)
    expect(enabled.body.data.feature).toMatchObject({ status: 'on' })

    const cursor = await maxAuditCursor()
    const configured = await call('PUT', '/api/v1/system/extensions/hello/config', adminHeaders, {
      config: { greeting: 'hello from the plane', pollSeconds: 15 },
    })
    expect(configured.status, JSON.stringify(configured.body)).toBe(200)
    expect(typeof configured.body.data.updatedAt).toBe('string')
    expect(await hello.readConfig()).toEqual({
      greeting: 'hello from the plane',
      pollSeconds: 15,
    })

    const watch = await hello.watch(cursor)
    expect(watch.events.map((event) => event.type)).toContain('extension.config.update')
    const event = watch.events.find((entry) => entry.type === 'extension.config.update')!
    expect(event).toMatchObject({
      teamId: null,
      actor: { kind: 'admin', id: 'master' },
      resource: { kind: 'extension', id: 'hello' },
      outcome: 'success',
    })
    expect(JSON.stringify(event)).not.toContain('hello from the plane')

    const page = await hello.handleHttp(new Request('http://extension.test/'))
    expect(page.status).toBe(200)
    const html = await page.text()
    expect(html).toContain('Hello Extension')
    expect(html).toContain('hello-labs')
    expect(html).toContain('hello from the plane')
    const health = await hello.handleHttp(new Request('http://extension.test/healthz'))
    expect(health.status).toBe(200)
    await expect(health.json()).resolves.toMatchObject({ ok: true, extension: 'hello' })
    expect((await hello.handleHttp(new Request('http://extension.test/missing'))).status).toBe(404)

    // No heartbeat within 90 seconds is shown as offline and makes the declared
    // feature unavailable when the operator overrides it on.
    await pool.query(
      "update plane_extensions set last_seen_at=now() - interval '2 minutes' where id='hello'"
    )
    const offline = await call('GET', '/api/v1/system/extensions')
    expect(offline.body.data.extensions[0]).toMatchObject({ status: 'offline' })
    await features.refresh()
    const unavailable = await call('GET', '/api/v1/features')
    expect(
      unavailable.body.data.features.find((entry: any) => entry.id === 'hello-labs')
    ).toMatchObject({
      status: 'unavailable',
      reason: { code: 'extension_missing', extensionId: 'hello' },
    })
    await hello.heartbeat()
    expect((await call('GET', '/api/v1/system/extensions')).body.data.extensions[0]).toMatchObject({
      status: 'healthy',
    })

    // Deregistering removes the registration/config and revokes credentials.
    const deregistered = await call('DELETE', '/api/v1/system/extensions/hello')
    expect(deregistered.status).toBe(200)
    expect(deregistered.body.data).toEqual({ deleted: true })
    expect((await call('GET', '/api/v1/system/extensions')).body.data.extensions).toEqual([])
    await features.refresh()
    expect(
      (await call('GET', '/api/v1/features')).body.data.features.some(
        (entry: any) => entry.id === 'hello-labs'
      )
    ).toBe(false)
    const revoked = await call('POST', '/api/internal/extensions/heartbeat', cred.headers, {
      status: 'healthy',
    })
    expect(revoked.status).toBe(401)
    expect(revoked.body.error.code).toBe('OF_EXTENSION_UNAUTHORIZED')

    const audit = await pool.query(
      `select action, actor_kind, actor_id from plane_audit_events
        where action like 'extension.%' order by id asc`
    )
    expect(audit.rows.map((row) => row.action)).toEqual(
      expect.arrayContaining([
        'extension.credential.create',
        'extension.register',
        'extension.config.update',
        'extension.deregister',
      ])
    )
    const registerEvent = audit.rows.find((row) => row.action === 'extension.register')
    expect(registerEvent).toMatchObject({ actor_kind: 'extension', actor_id: 'hello' })
  }, 90000)

  it('enforces scopes, identity binding, manifest validation and credential revocation', async () => {
    // A read-only extension credential cannot register or heartbeat.
    const readOnly = await credential('hello', ['extensions:read'])
    const deniedRegister = await call(
      'POST',
      '/api/internal/extensions/register',
      readOnly.headers,
      registerBody('hello')
    )
    expect(deniedRegister.status).toBe(403)
    expect(deniedRegister.body.error.code).toBe('OF_API_KEY_SCOPE')

    // A write-only credential cannot read configuration or watch events.
    const writeOnly = await credential('hello', ['extensions:write'])
    const registered = await call(
      'POST',
      '/api/internal/extensions/register',
      writeOnly.headers,
      registerBody('hello')
    )
    expect(registered.status, JSON.stringify(registered.body)).toBe(200)
    expect(
      (await call('GET', '/api/internal/extensions/hello/config', writeOnly.headers)).body.error
        .code
    ).toBe('OF_API_KEY_SCOPE')
    expect(
      (await call('GET', '/api/internal/extensions/events', writeOnly.headers)).body.error.code
    ).toBe('OF_API_KEY_SCOPE')

    // An extension credential is bound to one id and cannot register another.
    const mismatch = await call(
      'POST',
      '/api/internal/extensions/register',
      writeOnly.headers,
      registerBody('someone-else')
    )
    expect(mismatch.status).toBe(403)
    expect(mismatch.body.error.code).toBe('OF_EXTENSION_IDENTITY_MISMATCH')

    // Ordinary management scopes and credential management stay closed.
    expect((await call('GET', '/api/v1/cells', writeOnly.headers)).status).toBe(403)
    const wildcard = await credential('hello', ['*'])
    expect(
      (
        await call('POST', '/api/v1/api-keys', wildcard.headers, {
          label: 'x',
          scopes: ['*'],
        })
      ).status
    ).toBe(403)
    expect((await call('GET', '/api/v1/system/extensions', wildcard.headers)).status).toBe(403)
    expect(
      (
        await call('POST', '/api/v1/system/extensions/hello/credentials', wildcard.headers, {
          scopes: ['extensions:write'],
        })
      ).status
    ).toBe(403)

    // Heartbeat before registration is a typed 404.
    const other = await credential('other', ['extensions:read', 'extensions:write'])
    const heartbeat = await call('POST', '/api/internal/extensions/heartbeat', other.headers, {
      status: 'healthy',
    })
    expect(heartbeat.status).toBe(404)
    expect(heartbeat.body.error.code).toBe('OF_EXTENSION_NOT_REGISTERED')

    // Unsupported extensionApi major reports the supported range in details.
    const future = await credential('future', ['extensions:write'])
    const unsupported = await call(
      'POST',
      '/api/internal/extensions/register',
      future.headers,
      registerBody('future', { extensionApi: 'v2' })
    )
    expect(unsupported.status).toBe(409)
    expect(unsupported.body.error).toMatchObject({
      code: 'OF_EXTENSION_API_UNSUPPORTED',
      details: { supported: ['v1'], extensionApi: 'v2' },
    })

    // Manifest validation rejects unknown fields, duplicate ids and core collisions.
    const bad = await credential('bad', ['extensions:write'])
    const unknownField = await call(
      'POST',
      '/api/internal/extensions/register',
      bad.headers,
      registerBody('bad', { manifest: { ...manifest, extra: true } })
    )
    expect(unknownField.status).toBe(400)
    expect(unknownField.body.error.message).toMatch(/unrecognized key/)
    const duplicate = await call(
      'POST',
      '/api/internal/extensions/register',
      bad.headers,
      registerBody('bad', {
        manifest: {
          ...manifest,
          features: [manifest.features[0], manifest.features[0]],
        },
      })
    )
    expect(duplicate.status).toBe(400)
    const collision = await call(
      'POST',
      '/api/internal/extensions/register',
      bad.headers,
      registerBody('bad', {
        manifest: { ...manifest, features: [{ id: 'mcp', displayName: 'Collides' }] },
      })
    )
    expect(collision.status).toBe(409)
    expect(collision.body.error.code).toBe('OF_EXTENSION_FEATURE_CONFLICT')

    // Cross-extension config reads are refused and never return another
    // extension's configuration.
    const otherRegister = await call(
      'POST',
      '/api/internal/extensions/register',
      other.headers,
      registerBody('other', {
        manifest: { features: [], navItems: [], uiBasePath: '/' },
      })
    )
    expect(otherRegister.status).toBe(200)
    await call('PUT', '/api/v1/system/extensions/hello/config', adminHeaders, {
      config: { secret: 'hello-only' },
    })
    const crossRead = await call('GET', '/api/internal/extensions/hello/config', other.headers)
    expect(crossRead.status).toBe(403)
    expect(crossRead.body.error.code).toBe('OF_EXTENSION_SCOPE')
    expect(JSON.stringify(crossRead.body)).not.toContain('hello-only')
    const ownRead = await call('GET', '/api/internal/extensions/other/config', other.headers)
    expect(ownRead.status).toBe(200)
    expect(ownRead.body.data.config).toEqual({})

    // The watch query rejects an out-of-range cursor, an empty/oversized limit
    // and unknown query parameters instead of failing in Postgres.
    for (const query of ['cursor=9999999999999999999', 'limit=0', 'limit=101', 'unknown=1']) {
      const badQuery = await call('GET', `/api/internal/extensions/events?${query}`, other.headers)
      expect(badQuery.status, query).toBe(400)
    }

    // Credential revocation through the owner endpoint invalidates the token.
    const revoke = await call(
      'DELETE',
      `/api/v1/system/extensions/hello/credentials/${writeOnly.id}`
    )
    expect(revoke.status).toBe(200)
    const afterRevoke = await call(
      'POST',
      '/api/internal/extensions/heartbeat',
      writeOnly.headers,
      { status: 'healthy' }
    )
    expect(afterRevoke.status).toBe(401)
    expect(afterRevoke.body.error.code).toBe('OF_EXTENSION_UNAUTHORIZED')

    // A non-extension operator key cannot use the internal extension API.
    const operator = await call('POST', '/api/v1/api-keys', adminHeaders, {
      label: 'operator',
      scopes: ['extensions:read', 'extensions:write'],
    })
    const operatorHeaders = {
      authorization: `Bearer ${operator.body.data.key.token}`,
      'content-type': 'application/json',
    }
    const operatorDenied = await call(
      'POST',
      '/api/internal/extensions/heartbeat',
      operatorHeaders,
      { status: 'healthy' }
    )
    expect(operatorDenied.status).toBe(401)
    expect(operatorDenied.body.error.code).toBe('OF_EXTENSION_UNAUTHORIZED')
  }, 90000)

  it('gates owner routes behind the master principal and validates inputs', async () => {
    const reader = await call('POST', '/api/v1/api-keys', adminHeaders, {
      label: 'reader',
      scopes: ['extensions:read', 'extensions:write'],
    })
    const readerHeaders = {
      authorization: `Bearer ${reader.body.data.key.token}`,
      'content-type': 'application/json',
    }
    expect((await call('GET', '/api/v1/system/extensions', readerHeaders)).status).toBe(403)
    expect(
      (
        await call('POST', '/api/v1/system/extensions/hello/credentials', readerHeaders, {
          scopes: ['extensions:write'],
        })
      ).status
    ).toBe(403)
    expect((await call('DELETE', '/api/v1/system/extensions/hello', readerHeaders)).status).toBe(
      403
    )

    const past = new Date(Date.now() - 60_000).toISOString()
    const expired = await call(
      'POST',
      '/api/v1/system/extensions/hello/credentials',
      adminHeaders,
      { scopes: ['extensions:write'], expiresAt: past }
    )
    expect(expired.status).toBe(400)

    const missingConfig = await call(
      'PUT',
      '/api/v1/system/extensions/missing/config',
      adminHeaders,
      { config: {} }
    )
    expect(missingConfig.status).toBe(404)
    expect(missingConfig.body.error.code).toBe('OF_EXTENSION_NOT_FOUND')
    expect((await call('DELETE', '/api/v1/system/extensions/missing')).status).toBe(404)
    expect(
      (await call('DELETE', '/api/v1/system/extensions/hello/credentials/does-not-exist')).status
    ).toBe(404)
    expect(
      (
        await call('GET', '/api/internal/extensions/events', {
          authorization: 'Bearer ofk_' + '0'.repeat(48),
        })
      ).status
    ).toBe(401)
  }, 90000)
})
