// @vitest-environment node
import { createServer, request } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CONSOLE_EXTENSION_IDENTITY_PATH,
  createExtensionRoute,
  extensionRouteTarget,
  // @ts-expect-error — plain .mjs modules, no types
} from '../server/extensionRoute.mjs'

describe('extensionRouteTarget', () => {
  it('parses the extension id, console path and proxied suffix', () => {
    expect(extensionRouteTarget('/ext/hello/assets/app.js?x=1')).toEqual({
      id: 'hello',
      invalid: false,
      bare: false,
      consolePath: '/ext/hello/assets/app.js',
      suffix: '/assets/app.js?x=1',
      query: '?x=1',
    })
    expect(extensionRouteTarget('/ext/hello?x=1')).toMatchObject({
      id: 'hello',
      bare: true,
      consolePath: '/ext/hello',
      suffix: '?x=1',
    })
    expect(extensionRouteTarget('/extensions')).toBeNull()
    expect(extensionRouteTarget('/workers')).toBeNull()
  })

  it('treats anything else under /ext as an invalid id', () => {
    for (const url of ['/ext', '/ext/', '/ext/Hello/', '/ext/-x/', '/ext/%68ello/', '/ext/a_b']) {
      expect(extensionRouteTarget(url), url).toEqual({ invalid: true })
    }
  })
})

type Minted = { status: number; body: unknown }

const servers: Array<{ close(): void }> = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

async function harness(minted: Minted) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fakeFetch = async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return new Response(JSON.stringify(minted.body), {
      status: minted.status,
      headers: { 'content-type': 'application/json' },
    })
  }
  const sendJson = (
    res: ServerResponse,
    status: number,
    body: unknown,
    headers: Record<string, string> = {}
  ) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers })
    res.end(JSON.stringify(body))
  }
  const serve = createExtensionRoute({
    planeUrl: 'http://plane.test',
    adminToken: 'service-token',
    fetch: fakeFetch,
    sendJson,
    sessionRequired: (res: ServerResponse, cookies?: string[]) =>
      sendJson(
        res,
        401,
        { error: { code: 'OF_SESSION_REQUIRED' } },
        cookies ? { 'set-cookie': cookies as unknown as string } : {}
      ),
    sendCsrfRequired: (res: ServerResponse) =>
      sendJson(res, 403, { error: { code: 'CSRF_REQUIRED' } }),
    signInLocation: (url: string) => `/sign-in?next=${encodeURIComponent(url)}`,
    clearSessionCookies: () => ['of_session=; Max-Age=0'],
    hasConsoleRequestHeader: (req: IncomingMessage) =>
      req.headers['x-openflare-console-request'] === '1',
    mutationMethod: (req: IncomingMessage) => !['GET', 'HEAD'].includes(req.method ?? 'GET'),
  })
  const server = createServer((req, res) => {
    const url = req.url ?? '/'
    const route = extensionRouteTarget(url)
    const token = req.headers.cookie?.includes('of_session=good') ? 'good' : null
    void serve(req, res, url, route, token, 'local')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const { port } = server.address() as { port: number }
  // node:http rather than fetch: undici overwrites `sec-fetch-mode`.
  const call = (
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: string } = {}
  ) =>
    new Promise<Response>((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port, path, method: init.method ?? 'GET', headers: init.headers },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () => {
            const headers = new Headers()
            for (const [name, value] of Object.entries(res.headers)) {
              if (typeof value === 'string') headers.set(name, value)
              else if (Array.isArray(value)) for (const item of value) headers.append(name, item)
            }
            const status = res.statusCode ?? 0
            const body = Buffer.concat(chunks)
            resolve(new Response(body.length ? body : null, { status, headers }))
          })
        }
      )
      req.on('error', reject)
      if (init.body) req.write(init.body)
      req.end()
    })
  return { call, calls }
}

// Node's fetch marks every request `sec-fetch-mode: cors`; a browser marks a
// top-level navigation `navigate`.
const navigate = { 'sec-fetch-mode': 'navigate' }
const signedIn = { cookie: 'of_session=good', ...navigate }
const fetchMode = { cookie: 'of_session=good', 'sec-fetch-mode': 'cors' }

describe('serveExtension', () => {
  it('sends the session, extension id, console path and a request id to the plane', async () => {
    const { call, calls } = await harness({ status: 503, body: null })
    await call('/ext/hello/page?x=1', { headers: fetchMode })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(`http://plane.test${CONSOLE_EXTENSION_IDENTITY_PATH}`)
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(
      'Bearer service-token'
    )
    const body = JSON.parse(String(calls[0]!.init.body))
    expect(body).toMatchObject({ extensionId: 'hello', session: 'good', path: '/ext/hello/page' })
    expect(body.requestId).toMatch(/^[0-9a-f]{24}$/)
  })

  it('sends a signed-out navigation to sign-in and a signed-out fetch a JSON 401', async () => {
    const { call, calls } = await harness({ status: 200, body: {} })
    const page = await call('/ext/hello/', { headers: navigate })
    expect(page.status).toBe(302)
    expect(page.headers.get('location')).toBe('/sign-in?next=%2Fext%2Fhello%2F')
    const api = await call('/ext/hello/api', { headers: { 'sec-fetch-mode': 'cors' } })
    expect(api.status).toBe(401)
    expect(calls).toHaveLength(0)
  })

  it('requires the console request header on mutations before minting', async () => {
    const { call, calls } = await harness({ status: 200, body: {} })
    const res = await call('/ext/hello/api/echo', { method: 'POST', headers: signedIn, body: '{}' })
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('CSRF_REQUIRED')
    expect(calls).toHaveLength(0)
  })

  it('redirects the bare slot to its directory and refuses invalid ids', async () => {
    const { call, calls } = await harness({ status: 200, body: {} })
    const bare = await call('/ext/hello?x=1', { headers: signedIn })
    expect(bare.status).toBe(302)
    expect(bare.headers.get('location')).toBe('/ext/hello/?x=1')
    const invalid = await call('/ext/Hello/', { headers: signedIn })
    expect(invalid.status).toBe(404)
    expect(calls).toHaveLength(0)
  })

  it('maps a disabled feature to the feature-off page, or JSON for fetches', async () => {
    const body = {
      data: null,
      error: { code: 'OF_FEATURE_DISABLED', message: 'off', feature: 'ext.hello.greeting' },
    }
    const { call } = await harness({ status: 404, body })
    const page = await call('/ext/hello/', { headers: signedIn })
    expect(page.status).toBe(302)
    expect(page.headers.get('location')).toBe('/feature-off?feature=ext.hello.greeting')
    const api = await call('/ext/hello/api', { headers: fetchMode })
    expect(api.status).toBe(404)
    expect((await api.json()).error.feature).toBe('ext.hello.greeting')
  })

  it('clears the session cookie when the plane rejects the session', async () => {
    const { call } = await harness({
      status: 401,
      body: { data: null, error: { code: 'OF_SESSION_INVALID', message: 'expired' } },
    })
    const page = await call('/ext/hello/', { headers: signedIn })
    expect(page.status).toBe(302)
    expect(page.headers.get('location')).toMatch(/^\/sign-in/)
    expect(page.headers.get('set-cookie')).toContain('Max-Age=0')
  })

  it('routes second-factor and enrollment requirements to their pages', async () => {
    const second = await harness({
      status: 403,
      body: { data: null, error: { code: 'OF_SECOND_FACTOR_REQUIRED', message: '' } },
    })
    expect(
      (await second.call('/ext/hello/', { headers: signedIn })).headers.get('location')
    ).toMatch(/^\/sign-in/)
    const enroll = await harness({
      status: 403,
      body: { data: null, error: { code: 'OF_ENROLLMENT_REQUIRED', message: '' } },
    })
    expect((await enroll.call('/ext/hello/', { headers: signedIn })).headers.get('location')).toBe(
      '/settings'
    )
  })

  it('passes not-found and unavailable through without proxying', async () => {
    for (const [status, code] of [
      [404, 'OF_EXTENSION_NOT_FOUND'],
      [503, 'OF_EXTENSION_UNAVAILABLE'],
    ] as const) {
      const { call } = await harness({
        status,
        body: { data: null, error: { code, message: 'x' } },
      })
      const res = await call('/ext/hello/', { headers: signedIn })
      expect(res.status).toBe(status)
      expect((await res.json()).error.code).toBe(code)
    }
    const broken = await harness({ status: 200, body: { data: { identity: 'x' } } })
    expect((await broken.call('/ext/hello/', { headers: signedIn })).status).toBe(502)
  })
})
