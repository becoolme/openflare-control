// @vitest-environment node
/** End-to-end console-extension acceptance test: real plane, real console
 *  server and the dependency-free example extension. Requires DATABASE_URL;
 *  skipped in unit-only environments like the other real-backend e2e tests. */
import type { Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
// @ts-expect-error — example extension is a plain .mjs module
import { createExampleExtensionServer } from '../../../examples/console-extension/server.mjs'
// @ts-expect-error — plane has no exported types entrypoint for its src
import { resolvePlaneSigningKey } from '../../plane/src/signing.js'
// @ts-expect-error — same workspace source import as the plane factory
import { signExtensionIdentity } from '../../plane/src/extensionIdentity.js'
import { api, bootHarness, signIn, TOKEN, type Harness } from './harness'

const maybe = process.env.DATABASE_URL ? describe : describe.skip

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as { port: number }).port
}

maybe('console extension e2e (real plane + console + example extension)', () => {
  let harness: Harness
  let extensionServer: Server
  let extensionPort = 0
  let planePort = 0
  let session = ''

  async function planeApi(method: string, path: string, body?: unknown) {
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

  beforeAll(async () => {
    harness = await bootHarness()
    planePort = (harness.planeServer.address() as { port: number }).port
    extensionServer = createExampleExtensionServer({
      planeUrl: `http://127.0.0.1:${planePort}`,
      extensionId: 'example',
    })
    extensionPort = await listen(extensionServer)
    const registered = await planeApi('PUT', '/api/internal/extensions/example', {
      schemaVersion: 1,
      id: 'example',
      name: 'Example extension',
      feature: 'extensions',
      ui: { baseUrl: `http://127.0.0.1:${extensionPort}/` },
      navItems: [{ key: 'example', label: 'Example', path: '/' }],
    })
    expect(registered.status).toBe(200)
    session = await signIn(harness.consolePort)
  }, 30_000)

  afterAll(async () => {
    extensionServer?.close()
    await harness?.close()
  })

  it('publishes only the public navigation manifest through the console API', async () => {
    const response = await fetch(`http://127.0.0.1:${harness.consolePort}/api/v1/extensions`, {
      headers: { cookie: session },
    })
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.data.extensions).toEqual([
      {
        id: 'example',
        name: 'Example extension',
        feature: 'extensions',
        navItems: [{ key: 'example', label: 'Example', path: '/' }],
      },
    ])
    expect(JSON.stringify(body)).not.toContain('uiBaseUrl')
    expect(JSON.stringify(body)).not.toContain('baseUrl')
  })

  it('renders the example through the proxy with a verified per-request identity', async () => {
    const bare = await fetch(`http://127.0.0.1:${harness.consolePort}/ext/example`, {
      headers: { cookie: session },
      redirect: 'manual',
    })
    expect(bare.status).toBe(302)
    expect(bare.headers.get('location')).toBe('/ext/example/')

    const page = await fetch(`http://127.0.0.1:${harness.consolePort}/ext/example/`, {
      headers: { cookie: session },
    })
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('This page was served through the console extension proxy')
    expect(page.headers.get('set-cookie')).toBeNull()
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(page.headers.get('content-security-policy')).toContain("frame-src 'none'")

    const script = await fetch(`http://127.0.0.1:${harness.consolePort}/ext/example/app.js`, {
      headers: { cookie: session },
    })
    expect(script.status).toBe(200)
    expect(await script.text()).toContain("fetch('identity.json'")

    const identity = await fetch(
      `http://127.0.0.1:${harness.consolePort}/ext/example/identity.json`,
      { headers: { cookie: session } }
    )
    expect(identity.status).toBe(200)
    const claims = await identity.json()
    expect(claims).toMatchObject({
      extension: 'example',
      user: 'admin',
      platformRole: 'owner',
      teamRoles: {},
    })
    expect(claims.requestId).toMatch(/^[0-9a-f]{24}$/)
  })

  it('requires the console request header for proxied mutations', async () => {
    const target = `http://127.0.0.1:${harness.consolePort}/ext/example/anything`
    const ambient = await fetch(target, {
      method: 'POST',
      headers: { cookie: session, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(ambient.status).toBe(403)
    expect((await ambient.json()).error?.code).toBe('CSRF_REQUIRED')
    const marked = await fetch(target, {
      method: 'POST',
      headers: {
        cookie: session,
        'content-type': 'application/json',
        'x-openflare-console-request': '1',
      },
      body: '{}',
    })
    // The header proves the mutation is console-issued, so the request is
    // proxied; the example extension answers its own 404 for the unknown path.
    expect(marked.status).toBe(404)
    expect((await marked.json()).error).toBe('not found')
  })

  it('does not forward inbound identity, cookie, authorization or forwarding headers', async () => {
    const response = await fetch(
      `http://127.0.0.1:${harness.consolePort}/ext/example/headers.json`,
      {
        headers: {
          cookie: session,
          authorization: 'Bearer forged-by-browser',
          'x-openflare-identity': 'forged-by-browser',
          'x-forwarded-for': '203.0.113.99',
        },
      }
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ cookie: null, authorization: null, forwardedFor: null })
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
    const credential = (created.body.data as unknown as { credential: string }).credential
    const memberSession = await signIn(harness.consolePort, login, credential)
    const response = await fetch(
      `http://127.0.0.1:${harness.consolePort}/ext/example/identity.json`,
      { headers: { cookie: memberSession } }
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      extension: 'example',
      user: login,
      platformRole: 'member',
      teamRoles: { [team]: 'viewer' },
    })
  })

  it('example verification rejects expired and wrong-audience tokens', async () => {
    const signing = resolvePlaneSigningKey('console-e2e-signing-secret-0123456789')
    const claims = {
      userId: 'admin',
      platformRole: 'owner' as const,
      teamRoles: {},
      requestId: '0123456789abcdef01234567',
    }
    for (const token of [
      signExtensionIdentity(signing, 'other-extension', claims),
      signExtensionIdentity(signing, 'example', claims, Date.now() - 120_000),
    ]) {
      const response = await fetch(`http://127.0.0.1:${extensionPort}/identity.json`, {
        headers: { 'x-openflare-identity': token },
      })
      expect(response.status).toBe(401)
    }
  })

  it('redirects extension routes to the standard feature-disabled page when off', async () => {
    const before = await planeApi('GET', '/api/v1/features')
    expect(before.status).toBe(200)
    const feature = before.body.data.features.find(
      (entry: { id: string }) => entry.id === 'extensions'
    )
    expect(feature).toMatchObject({ id: 'extensions' })
    const disabled = await planeApi('PUT', '/api/v1/system/features/extensions', {
      enabled: false,
      revision: feature.revision,
    })
    expect(disabled.status).toBe(200)
    try {
      const response = await fetch(`http://127.0.0.1:${harness.consolePort}/ext/example/`, {
        headers: { cookie: session },
        redirect: 'manual',
      })
      expect(response.status).toBe(302)
      expect(response.headers.get('location')).toBe('/feature-off?feature=extensions')
      const list = await fetch(`http://127.0.0.1:${harness.consolePort}/api/v1/extensions`, {
        headers: { cookie: session },
      })
      expect(list.status).toBe(404)
      expect((await list.json()).error).toMatchObject({
        code: 'OF_FEATURE_DISABLED',
        feature: 'extensions',
      })
    } finally {
      const current = await planeApi('GET', '/api/v1/features')
      const revision = current.body.data.features.find(
        (entry: { id: string }) => entry.id === 'extensions'
      ).revision
      const enabled = await planeApi('PUT', '/api/v1/system/features/extensions', {
        enabled: true,
        revision,
      })
      expect(enabled.status).toBe(200)
    }
  })
})
