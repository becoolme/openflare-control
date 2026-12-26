/**
 * Extension API v1 contract suite.
 *
 * Runs the reference extension in `contrib/extension-hello` against a real
 * plane over HTTP and Postgres, through every endpoint an extension uses:
 * register, heartbeat, features, config, the event watch and the console
 * identity a UI-serving extension verifies. Every v1
 * response field, the error codes and the hello manifest are pinned, so a
 * change that breaks an `extensionApi: 1` client fails here. Owner-side validation details live in
 * extensions.e2e.test.ts and extensionConfigs.e2e.test.ts; this file covers
 * what an extension observes.
 */
import { readFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { serve, type ServerType } from '@hono/node-server'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  OF_EXTENSION_API_V1,
  ofExtensionManifestInput,
  type BundleStore,
  type OfExtensionConfigV1Result,
  type OfExtensionFeaturesV1Result,
  type OfExtensionHeartbeatV1Result,
  type OfExtensionManifestV1,
  type OfExtensionRegisterV1Request,
  type OfExtensionRegisterV1Result,
} from 'openflare-control'
import { createApp } from './routes.js'
import { FeatureFlags } from './featureFlags.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { appendPlaneEvent } from './planeEvents.js'
import { signExtensionIdentity } from './extensionIdentity.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'extension-contract-admin-token-0123456789'
const SIGNING = resolvePlaneSigningKey('extension-contract-signing-secret-0001')

/** The hello module's surface this suite drives. It is loaded from source
 * at run time (outside this package's rootDir); the extension's own
 * typecheck binds it to the shared openflare-control types. */
interface HelloClient {
  readonly id: string
  readonly basePath: string
  readonly state: {
    registered: boolean
    installationId: string | null
    featureOn: boolean
    greeting: string | null
    configRevision: number | null
    cursor: number | null
    eventsSeen: number
    lastEventKind: string | null
  }
  register(): Promise<OfExtensionRegisterV1Result>
  heartbeat(status?: string, statusReason?: string | null): Promise<OfExtensionHeartbeatV1Result>
  features(): Promise<OfExtensionFeaturesV1Result>
  readConfig(forExtensionId?: string): Promise<OfExtensionConfigV1Result>
  watch(options?: {
    waitSeconds?: number
    kinds?: readonly string[]
  }): Promise<{ events: Record<string, unknown>[]; cursor: number }>
  handleHttp(request: Request): Promise<Response>
}
interface HelloApiErrorShape extends Error {
  status: number
  code: string | null
  body: unknown
}
interface HelloModule {
  HELLO_EXTENSION_ID: string
  HELLO_FEATURE: string
  HELLO_GREETING_KEY: string
  IDENTITY_HEADER: string
  helloManifest(id?: string, options?: { uiBaseUrl?: string }): OfExtensionManifestV1
  helloRegistration(options?: { id?: string; uiBaseUrl?: string }): OfExtensionRegisterV1Request
  createHelloExtension(options: {
    planeUrl: string
    token: string
    id?: string
    extensionApi?: number
    uiBaseUrl?: string
    fetch?: typeof fetch
  }): HelloClient
  createIdentityVerifier(options: {
    planeUrl: string
    audience: string
    fetch?: typeof fetch
    now?: () => number
    minRefreshIntervalMs?: number
  }): { verify(token: string | null | undefined): Promise<{ userId: string }> }
  HelloApiError: new (...args: never[]) => HelloApiErrorShape
}

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

const EXTENSION_KEYS = [
  'displayName',
  'extensionApi',
  'id',
  'lastHeartbeatAt',
  'lastSeenAt',
  'manifest',
  'registeredAt',
  'status',
  'statusReason',
  'version',
]

/** Every v1 field is present. Planes may add fields within v1 (clients ignore
 * unknown fields), so extra keys are not a break; a missing or renamed one is. */
const expectV1Keys = (value: object, keys: readonly string[]) =>
  expect(Object.keys(value)).toEqual(expect.arrayContaining([...keys]))

maybe('extension API v1 contract (contrib/extension-hello)', () => {
  const schema = `extension_contract_${Date.now()}_${Math.floor(Math.random() * 100000)}`
  let pool: Pool
  let server: ServerType | undefined
  let planeUrl = ''
  let hello: HelloModule

  async function owner(method: string, path: string, init: RequestInit = {}) {
    const res = await fetch(`${planeUrl}${path}`, {
      method,
      ...init,
      headers: {
        authorization: `Bearer ${ADMIN}`,
        ...(init.body !== undefined && typeof init.body === 'string'
          ? { 'content-type': 'application/json' }
          : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON assertions
    return { status: res.status, body: (await res.json().catch(() => null)) as any }
  }

  async function mintCredential(extensionId: string, scopes: string[]): Promise<string> {
    const created = await owner('POST', `/api/v1/system/extensions/${extensionId}/credentials`, {
      body: JSON.stringify({ label: `${extensionId} contract`, scopes }),
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    return created.body.data.credential.token as string
  }

  async function putConfig(extensionId: string, key: string, value: string, revision: number) {
    const written = await owner(
      'PUT',
      `/api/v1/system/extensions/${extensionId}/config/${key}?revision=${revision}`,
      { headers: { 'content-type': 'text/plain; charset=utf-8' }, body: Buffer.from(value) }
    )
    expect(written.status, JSON.stringify(written.body)).toBe(200)
  }

  async function expectApiError(
    promise: Promise<unknown>,
    status: number,
    code: string | null
  ): Promise<HelloApiErrorShape> {
    const error = await promise.then(
      () => null,
      (caught: unknown) => caught
    )
    expect(error).toBeInstanceOf(hello.HelloApiError)
    const apiError = error as HelloApiErrorShape
    expect({ status: apiError.status, code: apiError.code }, apiError.message).toEqual({
      status,
      code,
    })
    return apiError
  }

  beforeAll(async () => {
    const helloUrl = new URL('../../../contrib/extension-hello/src/index.ts', import.meta.url).href
    hello = (await import(/* @vite-ignore */ helloUrl)) as HelloModule
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema},public` })
    await pool.query(`create schema ${schema}`)
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    const featureFlags = new FeatureFlags(pool)
    await featureFlags.refresh()
    const app = createApp({
      featureFlags,
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      signing: SIGNING,
      secrets: createSecretsCipher('extension-contract-secrets-key-000001'),
      bundleStore: new NoBundles(),
    })
    const port = await new Promise<number>((resolve) => {
      server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info: AddressInfo) =>
        resolve(info.port)
      )
    })
    planeUrl = `http://127.0.0.1:${port}`
  }, 60_000)

  afterAll(async () => {
    if (server) {
      const nodeServer = server as unknown as {
        close: (cb: () => void) => void
        closeAllConnections?: () => void
      }
      nodeServer.closeAllConnections?.()
      await new Promise<void>((resolve) => nodeServer.close(() => resolve()))
    }
    await pool?.end()
    const cleanup = new Pool({ connectionString: url })
    try {
      await cleanup.query(`drop schema if exists ${schema} cascade`)
    } finally {
      await cleanup.end()
    }
  })

  it('pins the v1 manifest the reference extension registers', () => {
    expect(hello.helloRegistration()).toEqual({
      id: 'hello',
      displayName: 'Hello',
      version: '0.1.0',
      extensionApi: 1,
      manifest: {
        features: [
          {
            id: 'greeting',
            stage: 'labs',
            name: { en: 'Hello greeting', 'zh-CN': '问候示例' },
            description: {
              en: 'Example labs feature declared by the hello extension.',
              'zh-CN': 'hello 示例扩展声明的实验功能。',
            },
            navItems: ['hello'],
            consoleRoutes: ['/ext/hello/'],
          },
        ],
        navItems: [{ id: 'hello', label: 'Hello', path: '/ext/hello' }],
        ui: { basePath: '/ext/hello' },
      },
    })
    expect(OF_EXTENSION_API_V1).toBe(1)
  })

  it('runs the reference extension end to end through every v1 endpoint', async () => {
    const id = hello.HELLO_EXTENSION_ID
    const featureId = `ext.${id}.${hello.HELLO_FEATURE}`
    const token = await mintCredential(id, ['events:read'])
    await putConfig(id, hello.HELLO_GREETING_KEY, 'Hello <from> the contract suite', 0)
    const client = hello.createHelloExtension({ planeUrl, token })

    // register
    const registered = await client.register()
    expectV1Keys(registered, ['extension', 'extensionApi', 'installationId'])
    expect(registered.installationId).toMatch(/^inst_[0-9a-f-]{36}$/)
    expect(registered.extensionApi).toBe(1)
    expectV1Keys(registered.extension, EXTENSION_KEYS)
    expect(registered.extension).toMatchObject({
      id,
      displayName: 'Hello',
      version: '0.1.0',
      extensionApi: 1,
      status: 'offline',
      statusReason: null,
    })
    expect(registered.extension.manifest).toEqual(
      ofExtensionManifestInput.parse(hello.helloManifest())
    )
    expect(Date.parse(registered.extension.registeredAt)).not.toBeNaN()
    expect(Date.parse(registered.extension.lastSeenAt ?? '')).not.toBeNaN()
    expect(registered.extension.lastHeartbeatAt).toBeNull()
    const again = await client.register()
    expect(again.installationId).toBe(registered.installationId)
    expect(again.extension.registeredAt).toBe(registered.extension.registeredAt)
    expect(again.extension.lastHeartbeatAt).toBeNull()

    // heartbeat
    const beat = await client.heartbeat('healthy')
    expectV1Keys(beat, ['extension'])
    expectV1Keys(beat.extension, EXTENSION_KEYS)
    expect(beat.extension).toMatchObject({ id, status: 'healthy', statusReason: null })
    expect(Date.parse(beat.extension.lastHeartbeatAt ?? '')).not.toBeNaN()

    // features: declared labs feature, default off until the owner enables it
    const before = await client.features()
    expectV1Keys(before, ['features'])
    expect(before.features).toHaveLength(1)
    const declared = before.features[0]!
    expectV1Keys(declared, [
      'default',
      'extension',
      'id',
      'overridden',
      'revision',
      'stage',
      'status',
    ])
    expect(declared).toMatchObject({
      id: featureId,
      status: 'off',
      default: false,
      overridden: false,
      stage: 'labs',
    })
    expectV1Keys(declared.extension!, [
      'description',
      'displayName',
      'id',
      'name',
      'status',
      'statusReason',
    ])
    expect(declared.extension).toMatchObject({
      id,
      displayName: 'Hello',
      status: 'healthy',
      statusReason: null,
      name: { en: 'Hello greeting', 'zh-CN': '问候示例' },
      description: {
        en: 'Example labs feature declared by the hello extension.',
        'zh-CN': 'hello 示例扩展声明的实验功能。',
      },
    })
    expect(client.state.featureOn).toBe(false)
    const enabled = await owner('PUT', `/api/v1/system/features/${featureId}`, {
      body: JSON.stringify({ enabled: true, revision: declared.revision }),
    })
    expect(enabled.status, JSON.stringify(enabled.body)).toBe(200)
    const after = await client.features()
    expect(after.features[0]).toMatchObject({ id: featureId, status: 'on', overridden: true })
    expect(client.state.featureOn).toBe(true)

    // config: the owner's bytes, decrypted for the owning extension only
    const config = await client.readConfig()
    expectV1Keys(config, ['configs', 'extensionId'])
    expect(config.extensionId).toBe(id)
    expect(config.configs).toHaveLength(1)
    expectV1Keys(config.configs[0]!, [
      'contentType',
      'key',
      'revision',
      'sha256',
      'sizeBytes',
      'updatedAt',
      'valueBase64',
    ])
    expect(config.configs[0]).toMatchObject({
      key: hello.HELLO_GREETING_KEY,
      contentType: 'text/plain; charset=utf-8',
      sizeBytes: Buffer.byteLength('Hello <from> the contract suite'),
      revision: 1,
    })
    expect(client.state.greeting).toBe('Hello <from> the contract suite')
    expect((await client.readConfig(id)).extensionId).toBe(id)

    // watch: the first call starts at the head, later calls follow the cursor
    const head = await client.watch()
    expectV1Keys(head, ['cursor', 'events'])
    expect(typeof head.cursor).toBe('number')
    await appendPlaneEvent(pool, {
      kind: 'contract.hello',
      resourceKind: 'contract',
      resourceId: 'hello-1',
      payload: { ok: true },
    })
    const page = await client.watch({ kinds: ['contract.hello'] })
    expect(page.events).toHaveLength(1)
    expectV1Keys(page.events[0]!, [
      'createdAt',
      'kind',
      'payload',
      'resourceId',
      'resourceKind',
      'seq',
      'teamId',
    ])
    expect(page.events[0]).toMatchObject({
      kind: 'contract.hello',
      resourceKind: 'contract',
      resourceId: 'hello-1',
      teamId: null,
      payload: { ok: true },
    })
    expect(page.cursor).toBeGreaterThan(head.cursor)
    expect(client.state).toMatchObject({ eventsSeen: 1, lastEventKind: 'contract.hello' })

    // UI page under manifest.ui.basePath, with config text escaped
    expect(client.basePath).toBe(hello.helloManifest().ui?.basePath)
    const ui = await client.handleHttp(new Request(`http://extension.local${client.basePath}`))
    expect(ui.status).toBe(200)
    expect(ui.headers.get('content-type')).toBe('text/html; charset=utf-8')
    const html = await ui.text()
    expect(html).toContain('Hello &lt;from&gt; the contract suite')
    expect(html).toContain(`<code>${featureId}</code> is on`)
    expect((await client.handleHttp(new Request('http://extension.local/other'))).status).toBe(404)

    // the owner inventory reflects what the extension reported
    const listed = await owner('GET', '/api/v1/system/extensions')
    expect(listed.status).toBe(200)
    expect(
      listed.body.data.extensions.find((entry: { id: string }) => entry.id === id)
    ).toMatchObject({
      id,
      status: 'healthy',
      extensionApi: 1,
      identityKeyId: expect.any(String),
    })

    const offline = await client.heartbeat('offline', 'shutting down')
    expect(offline.extension).toMatchObject({ status: 'offline', statusReason: 'shutting down' })
  })

  it('registers a console UI and verifies the plane-signed identity on its pages', async () => {
    const id = 'hello-ui'
    const uiBaseUrl = 'http://127.0.0.1:9/ext/hello-ui'
    const token = await mintCredential(id, ['workers:read'])
    const client = hello.createHelloExtension({ planeUrl, token, id, uiBaseUrl })
    const registered = await client.register()
    // ui.baseUrl is internal routing: the extension's own reads never echo it,
    // the owner inventory shows the normalized value.
    expect(registered.extension.manifest.ui).toEqual({ basePath: `/ext/${id}` })
    expect((await client.heartbeat('healthy')).extension.manifest.ui).toEqual({
      basePath: `/ext/${id}`,
    })
    const listed = await owner('GET', '/api/v1/system/extensions')
    expect(
      listed.body.data.extensions.find((entry: { id: string }) => entry.id === id).manifest.ui
    ).toEqual({ basePath: `/ext/${id}`, baseUrl: `${uiBaseUrl}/` })

    const keys = await fetch(`${planeUrl}/api/internal/extension-identity/keys`)
    expect(keys.status).toBe(200)

    const now = Date.now()
    const claims = {
      userId: 'contract-user',
      platformRole: 'member' as const,
      teamRoles: { contract: 'viewer' as const },
      requestId: '0123456789abcdef01234567',
    }
    const page = (identity?: string) =>
      client.handleHttp(
        new Request(`http://extension.local/ext/${id}/`, {
          headers: identity === undefined ? {} : { [hello.IDENTITY_HEADER]: identity },
        })
      )
    const accepted = await page(signExtensionIdentity(SIGNING, id, claims, now))
    expect(accepted.status).toBe(200)
    expect(await accepted.text()).toContain('Signed in as <strong>contract-user</strong> (member)')

    const me = await client.handleHttp(
      new Request(`http://extension.local/ext/${id}/api/me`, {
        headers: { [hello.IDENTITY_HEADER]: signExtensionIdentity(SIGNING, id, claims, now) },
      })
    )
    expect(await me.json()).toMatchObject({
      user: { userId: 'contract-user', platformRole: 'member', teamRoles: { contract: 'viewer' } },
    })

    const other = resolvePlaneSigningKey('extension-contract-other-signing-key-01')
    for (const [label, identity] of [
      ['missing', undefined],
      ['expired', signExtensionIdentity(SIGNING, id, claims, now - 120_000)],
      ['wrong audience', signExtensionIdentity(SIGNING, 'hello', claims, now)],
      ['foreign key', signExtensionIdentity(other, id, claims, now)],
      ['garbage', 'not.a.token'],
    ] as const) {
      const rejected = await page(identity)
      expect(rejected.status, label).toBe(401)
      expect(((await rejected.json()) as { error: string }).error, label).toBe('identity_invalid')
    }
  })

  it('refreshes the identity keys once when the signing key is unknown', async () => {
    let keyFetches = 0
    let currentSigning = SIGNING
    const rotated = resolvePlaneSigningKey('extension-contract-rotated-signing-01')
    // A stand-in key document so the test can rotate keys mid-run.
    const fakeFetch: typeof fetch = async () => {
      keyFetches++
      return Response.json({
        data: {
          keys: [
            { keyId: currentSigning.keyId, alg: 'EdDSA', publicKey: currentSigning.publicKey },
          ],
        },
      })
    }
    let clock = Date.now()
    const verifier = hello.createIdentityVerifier({
      planeUrl,
      audience: 'hello',
      fetch: fakeFetch,
      now: () => clock,
      minRefreshIntervalMs: 10_000,
    })
    const claims = {
      userId: 'rotating-user',
      platformRole: 'admin' as const,
      teamRoles: {},
      requestId: 'abcdefabcdefabcdefabcdef',
    }
    await verifier.verify(signExtensionIdentity(SIGNING, 'hello', claims, clock))
    expect(keyFetches).toBe(1)
    currentSigning = rotated
    // Inside the refresh interval the unknown key is refused without a fetch.
    await expect(
      verifier.verify(signExtensionIdentity(rotated, 'hello', claims, clock))
    ).rejects.toThrow(/signature/)
    expect(keyFetches).toBe(1)
    clock += 11_000
    expect(
      (await verifier.verify(signExtensionIdentity(rotated, 'hello', claims, clock))).userId
    ).toBe('rotating-user')
    expect(keyFetches).toBe(2)
  })

  it('refuses an extensionApi major outside the supported range with the range', async () => {
    const id = 'hello-future'
    const token = await mintCredential(id, ['workers:read'])
    for (const extensionApi of [0, 2]) {
      const client = hello.createHelloExtension({ planeUrl, token, id, extensionApi })
      const error = await expectApiError(client.register(), 409, 'OF_EXTENSION_API_UNSUPPORTED')
      expect((error.body as { error: { details: unknown } }).error.details).toEqual({
        supportedRange: { minMajor: 1, maxMajor: 1 },
      })
    }
    // Nothing was registered, so the extension has no runtime presence.
    const client = hello.createHelloExtension({ planeUrl, token, id })
    await expectApiError(client.heartbeat(), 404, 'OF_EXTENSION_NOT_FOUND')
  })

  it('refuses reading another extension configuration', async () => {
    const id = 'hello-reader'
    const other = 'hello-neighbour'
    await putConfig(other, hello.HELLO_GREETING_KEY, 'neighbour secret', 0)
    const client = hello.createHelloExtension({
      planeUrl,
      token: await mintCredential(id, ['workers:read']),
      id,
    })
    const error = await expectApiError(
      client.readConfig(other),
      403,
      'OF_EXTENSION_CONFIG_FORBIDDEN'
    )
    expect(JSON.stringify(error.body)).not.toContain(
      Buffer.from('neighbour secret').toString('base64')
    )
    expect((await client.readConfig()).configs).toEqual([])
  })

  it('enforces credential binding, kind and scopes on every extension endpoint', async () => {
    const id = 'hello-scoped'
    const token = await mintCredential(id, ['workers:read'])
    const client = hello.createHelloExtension({ planeUrl, token, id })
    await client.register()

    // Scope denied: the credential carries workers:read, not events:read.
    await expectApiError(client.watch(), 403, 'OF_API_KEY_SCOPE')

    // A credential bound to one id cannot register another.
    const impostor = hello.createHelloExtension({ planeUrl, token, id: 'hello-impostor' })
    await expectApiError(impostor.register(), 403, 'REQUEST_REJECTED')

    // Wrong credential kind: neither the master token nor an operator API
    // key authenticates the extension channel.
    const operator = await owner('POST', '/api/v1/api-keys', {
      body: JSON.stringify({ label: 'contract operator', scopes: ['*'] }),
    })
    expect(operator.status).toBe(201)
    for (const wrong of [ADMIN, operator.body.data.key.token as string]) {
      const intruder = hello.createHelloExtension({ planeUrl, token: wrong, id })
      await expectApiError(intruder.register(), 401, 'REQUEST_REJECTED')
      await expectApiError(intruder.heartbeat(), 401, 'REQUEST_REJECTED')
      await expectApiError(intruder.features(), 401, 'REQUEST_REJECTED')
      await expectApiError(intruder.readConfig(), 401, 'REQUEST_REJECTED')
    }

    // Deregistration revokes the credential everywhere, including watch.
    expect((await owner('DELETE', `/api/v1/system/extensions/${id}`)).status).toBe(200)
    await expectApiError(client.register(), 401, 'REQUEST_REJECTED')
    await expectApiError(client.heartbeat(), 401, 'REQUEST_REJECTED')
    await expectApiError(client.features(), 401, 'REQUEST_REJECTED')
    await expectApiError(client.readConfig(), 401, 'REQUEST_REJECTED')
    await expectApiError(client.watch(), 401, 'REQUEST_REJECTED')
  })
})
