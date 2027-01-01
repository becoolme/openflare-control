// @vitest-environment node
/** Console extension pages end to end: the real plane on real Postgres, the
 *  real console server and the reference extension in
 *  `contrib/extension-hello`, which verifies the plane-signed identity on
 *  every page it serves. Requires DATABASE_URL like the other real-backend
 *  e2e suites. */
import { createServer, request as httpRequest, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
// @ts-expect-error -- plane has no exported types entrypoint for its src
import { resolvePlaneSigningKey } from '../../plane/src/signing.js'
// @ts-expect-error -- same workspace source import as the plane factory
import { signExtensionIdentity } from '../../plane/src/extensionIdentity.js'
import { api, bootHarness, signIn, TOKEN, type Harness } from './harness'

const maybe = process.env.DATABASE_URL ? describe : describe.skip

/** The harness plane signs with this secret. */
const SIGNING = resolvePlaneSigningKey('console-e2e-signing-secret-0123456789')
const ID = 'hello'
const FEATURE = `ext.${ID}.greeting`

interface HelloExtension {
  register(): Promise<unknown>
  heartbeat(status?: string): Promise<unknown>
  handleHttp(request: Request): Promise<Response>
}

interface HelloModule {
  createHelloExtension(options: {
    planeUrl: string
    token: string
    id?: string
    uiBaseUrl?: string
  }): HelloExtension
  IDENTITY_HEADER: string
}

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: string
}

/** A raw HTTP request: unlike `fetch`, it can send `sec-fetch-mode: navigate`
 *  (undici forces `cors`), which is what a browser page load carries. */
function send(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: options.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          })
        )
      }
    )
    req.on('error', reject)
    req.end(options.body)
  })
}

/** Serve the extension's `handleHttp` on a loopback port, recording the
 *  headers each request arrived with. */
function serveExtension(
  extension: () => HelloExtension,
  seen: Array<Record<string, string | string[] | undefined>>
): Server {
  return createServer(async (req, res) => {
    seen.push({ ...req.headers })
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const headers = new Headers()
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers.set(key, value)
    }
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
    const response = await extension().handleHttp(
      new Request(`http://${req.headers.host}${req.url}`, {
        method: req.method,
        headers,
        ...(hasBody ? { body: Buffer.concat(chunks) } : {}),
      })
    )
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()))
    res.end(Buffer.from(await response.arrayBuffer()))
  })
}

maybe('console extension pages (real plane + console + hello extension)', () => {
  let harness: Harness
  let planePort = 0
  let extensionPort = 0
  let extensionServer: Server
  let hello: HelloModule
  let client: HelloExtension
  let session = ''
  const seen: Array<Record<string, string | string[] | undefined>> = []

  async function plane(method: string, path: string, body?: unknown) {
    const response = await fetch(`http://127.0.0.1:${planePort}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: response.status, body: await response.json().catch(() => null) }
  }

  async function setFeature(id: string, enabled: boolean) {
    const listed = await plane('GET', '/api/v1/features')
    expect(listed.status).toBe(200)
    const feature = listed.body.data.features.find((entry: { id: string }) => entry.id === id)
    expect(feature, id).toBeTruthy()
    const changed = await plane('PUT', `/api/v1/system/features/${id}`, {
      enabled,
      revision: feature.revision,
    })
    expect(changed.status, JSON.stringify(changed.body)).toBe(200)
  }

  const page = (path: string, headers: Record<string, string> = {}) =>
    send(harness.consolePort, path, {
      headers: { cookie: session, 'sec-fetch-mode': 'navigate', ...headers },
    })

  beforeAll(async () => {
    harness = await bootHarness()
    planePort = (harness.planeServer.address() as { port: number }).port
    const helloUrl = new URL('../../../contrib/extension-hello/src/index.ts', import.meta.url).href
    hello = (await import(/* @vite-ignore */ helloUrl)) as HelloModule

    extensionServer = serveExtension(() => client, seen)
    await new Promise<void>((resolve) => extensionServer.listen(0, '127.0.0.1', resolve))
    extensionPort = (extensionServer.address() as { port: number }).port

    const credential = await plane('POST', `/api/v1/system/extensions/${ID}/credentials`, {
      label: 'console e2e',
      scopes: ['workers:read'],
    })
    expect(credential.status, JSON.stringify(credential.body)).toBe(201)
    client = hello.createHelloExtension({
      planeUrl: `http://127.0.0.1:${planePort}`,
      token: credential.body.data.credential.token,
      id: ID,
      uiBaseUrl: `http://127.0.0.1:${extensionPort}/ext/${ID}/`,
    })
    await client.register()
    await client.heartbeat('healthy')
    await setFeature(FEATURE, true)
    session = await signIn(harness.consolePort)
  }, 60_000)

  afterAll(async () => {
    extensionServer?.close()
    await harness?.close()
  })

  it('lists the extension nav entry without its internal base URL', async () => {
    const nav = await api(harness.consolePort, 'GET', '/api/v1/extensions/nav')
    expect(nav.status).toBe(200)
    expect(nav.body.data).toEqual({
      truncated: false,
      extensions: [
        {
          id: ID,
          displayName: 'Hello',
          navItems: [{ id: 'hello', label: 'Hello', path: `/ext/${ID}` }],
        },
      ],
    })
    expect(JSON.stringify(nav.body)).not.toContain(String(extensionPort))
  })

  it('renders the extension page through the proxy with a verified identity', async () => {
    const bare = await page(`/ext/${ID}?tab=1`)
    expect(bare.status).toBe(302)
    expect(bare.headers.location).toBe(`/ext/${ID}/?tab=1`)

    const rendered = await page(`/ext/${ID}/`)
    expect(rendered.status, rendered.text).toBe(200)
    expect(rendered.text).toContain('Signed in as <strong>admin</strong> (owner).')
    expect(rendered.headers['set-cookie']).toBeUndefined()
    expect(rendered.headers['content-security-policy']).toContain("default-src 'none'")
    expect(rendered.headers['content-security-policy']).toContain("frame-ancestors 'none'")
    expect(rendered.headers['x-frame-options']).toBe('DENY')

    const me = await send(harness.consolePort, `/ext/${ID}/api/me`, {
      headers: { cookie: session },
    })
    expect(me.status).toBe(200)
    expect(JSON.parse(me.text).user).toMatchObject({
      userId: 'admin',
      platformRole: 'owner',
      teamRoles: {},
    })
    expect(JSON.parse(me.text).user.requestId).toMatch(/\S/)
  })

  it('issues member identities with platform and team role claims', async () => {
    const suffix = Math.random().toString(16).slice(2, 8)
    const team = `ext-team-${suffix}`
    const login = `ext-member-${suffix}`
    expect(
      (await api(harness.consolePort, 'POST', '/api/v1/teams', { teamId: team, name: team })).status
    ).toBe(201)
    const created = await api(harness.consolePort, 'POST', '/api/v1/members', {
      login,
      teamId: team,
      role: 'viewer',
    })
    expect(created.status).toBe(201)
    const memberCredential = (created.body.data as unknown as { credential: string }).credential
    const memberSession = await signIn(harness.consolePort, login, memberCredential)
    const me = await send(harness.consolePort, `/ext/${ID}/api/me`, {
      headers: { cookie: memberSession },
    })
    expect(me.status, me.text).toBe(200)
    expect(JSON.parse(me.text).user).toMatchObject({
      userId: login,
      platformRole: 'member',
      teamRoles: { [team]: 'viewer' },
    })
  })

  it('strips spoofed identity, credential and forwarding headers', async () => {
    const forged = signExtensionIdentity(SIGNING, ID, {
      userId: 'mallory',
      platformRole: 'owner',
      teamRoles: {},
      requestId: 'forged',
    })
    seen.length = 0
    const me = await send(harness.consolePort, `/ext/${ID}/api/me`, {
      headers: {
        cookie: `${session}; extension_session=forged`,
        authorization: 'Bearer forged-by-browser',
        'x-openflare-identity': forged,
        'x-openflare-console-request': '1',
        'x-forwarded-for': '203.0.113.99',
        'x-forwarded-host': 'evil.example',
        forwarded: 'for=203.0.113.99',
        'x-real-ip': '203.0.113.99',
      },
    })
    expect(me.status, me.text).toBe(200)
    expect(JSON.parse(me.text).user.userId).toBe('admin')
    expect(seen).toHaveLength(1)
    const arrived = seen[0]!
    expect(arrived.cookie).toBeUndefined()
    expect(arrived.authorization).toBeUndefined()
    expect(arrived['x-openflare-identity']).not.toBe(forged)
    expect(arrived['x-openflare-console-request']).toBeUndefined()
    expect(arrived['x-forwarded-for']).toBeUndefined()
    expect(arrived['x-forwarded-host']).toBeUndefined()
    expect(arrived.forwarded).toBeUndefined()
    expect(arrived['x-real-ip']).toBeUndefined()
    expect(arrived.host).toBe(`127.0.0.1:${extensionPort}`)
  })

  it('requires the console request header for proxied mutations', async () => {
    const target = `/ext/${ID}/api/echo`
    const ambient = await send(harness.consolePort, target, {
      method: 'POST',
      headers: { cookie: session, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(ambient.status).toBe(403)
    expect(JSON.parse(ambient.text).error?.code).toBe('CSRF_REQUIRED')
    const marked = await send(harness.consolePort, target, {
      method: 'POST',
      headers: {
        cookie: session,
        'content-type': 'application/json',
        'x-openflare-console-request': '1',
      },
      body: '{}',
    })
    expect(marked.status, marked.text).toBe(200)
    expect(JSON.parse(marked.text)).toEqual({ ok: true, method: 'POST', userId: 'admin' })
  })

  it('the extension rejects expired and wrong-audience identities', async () => {
    const claims = {
      userId: 'admin',
      platformRole: 'owner' as const,
      teamRoles: {},
      requestId: '0123456789abcdef01234567',
    }
    const direct = (identity: string) =>
      send(extensionPort, `/ext/${ID}/api/me`, { headers: { [hello.IDENTITY_HEADER]: identity } })
    expect((await direct(signExtensionIdentity(SIGNING, ID, claims))).status).toBe(200)
    for (const identity of [
      signExtensionIdentity(SIGNING, 'other-extension', claims),
      signExtensionIdentity(SIGNING, ID, claims, Date.now() - 120_000),
    ]) {
      const rejected = await direct(identity)
      expect(rejected.status).toBe(401)
      expect(JSON.parse(rejected.text).error).toBe('identity_invalid')
    }
    const missing = await send(extensionPort, `/ext/${ID}/`)
    expect(missing.status).toBe(401)
  })

  it('redirects to the feature-disabled page while a gating feature is off', async () => {
    for (const feature of ['extensions', FEATURE]) {
      await setFeature(feature, false)
      try {
        const blocked = await page(`/ext/${ID}/`)
        expect(blocked.status, feature).toBe(302)
        expect(blocked.headers.location, feature).toBe(
          `/feature-off?feature=${encodeURIComponent(feature)}`
        )
        // A script request (not a page load) gets the JSON error instead.
        const json = await send(harness.consolePort, `/ext/${ID}/api/me`, {
          headers: { cookie: session, 'sec-fetch-mode': 'cors' },
        })
        expect(json.status, feature).toBe(404)
        expect(JSON.parse(json.text).error).toMatchObject({
          code: 'OF_FEATURE_DISABLED',
          feature,
        })
      } finally {
        await setFeature(feature, true)
      }
    }
    const nav = await api(harness.consolePort, 'GET', '/api/v1/extensions/nav')
    expect(nav.status).toBe(200)
  })

  it('refuses an offline extension and hides it from the nav', async () => {
    await harness.pool.query(
      `update plane_extensions set last_seen_at = now() - interval '10 minutes' where id=$1`,
      [ID]
    )
    const offline = await send(harness.consolePort, `/ext/${ID}/api/me`, {
      headers: { cookie: session },
    })
    expect(offline.status).toBe(503)
    expect(JSON.parse(offline.text).error?.code).toBe('OF_EXTENSION_UNAVAILABLE')
    const nav = await api(harness.consolePort, 'GET', '/api/v1/extensions/nav')
    expect(nav.body.data).toEqual({ extensions: [], truncated: false })

    await client.heartbeat('healthy')
    expect((await page(`/ext/${ID}/`)).status).toBe(200)
  })

  it('refuses a deregistered extension', async () => {
    const removed = await plane('DELETE', `/api/v1/system/extensions/${ID}`)
    expect(removed.status, JSON.stringify(removed.body)).toBe(200)
    const gone = await send(harness.consolePort, `/ext/${ID}/api/me`, {
      headers: { cookie: session },
    })
    expect(gone.status).toBe(404)
    expect(JSON.parse(gone.text).error?.code).toBe('OF_EXTENSION_NOT_FOUND')
    const unknown = await send(harness.consolePort, '/ext/Not_An_Id/', {
      headers: { cookie: session },
    })
    expect(unknown.status).toBe(404)
  })
})
