// @vitest-environment node
/**
 * Real-backend console e2e: boots the actual plane (real Postgres, real
 * signing, in-memory bundle store) on a loopback port, spawns the real
 * console server as a child process pointing at it, then drives the exact
 * HTTP operations the console UI performs — through the console's own
 * authenticated proxy. Nothing is mocked: every assertion reads plane
 * state through the same proxy.
 *
 * Requires DATABASE_URL (a scratch database — the schema is applied
 * idempotently). Skipped otherwise so unit-test-only environments pass.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
// plane is a workspace sibling; import its app factory directly.
// @ts-expect-error -- plane has no exported types entrypoint for its src
import { createApp } from '../../plane/src/routes.js'
// @ts-expect-error -- same
import { createPlaneStore } from '../../plane/src/store.js'
// @ts-expect-error -- same
import { resolvePlaneSigningKey } from '../../plane/src/signing.js'
// @ts-expect-error -- same
import { createSecretsCipher } from '../../plane/src/secretsCipher.js'
// @ts-expect-error -- same
import { testMetricsStore } from '../../plane/src/metrics/testing.js'
// @ts-expect-error -- same
import { createGitHubBindingTestDeps } from '../../plane/src/gitProviders/githubBindingTesting.js'
// @ts-expect-error -- same
import { base32Decode, hotp, totpStep } from '../../plane/src/mfa/totp.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'console-e2e-admin-token'
const PASSWORD = 'console-e2e-password'
const hyperdriveDnsLookup = async () => [{ address: '93.184.215.14', family: 4 }]
const BASIC = 'Basic ' + Buffer.from(`admin:${PASSWORD}`).toString('base64')

class MemoryBundles {
  readonly objects = new Map<string, Uint8Array>()
  async put(key: string, body: Uint8Array) {
    this.objects.set(key.slice(key.lastIndexOf('/') + 1), body)
    return { key, sha256: '' }
  }
  async get(key: string) {
    const body = this.objects.get(key.slice(key.lastIndexOf('/') + 1))
    if (!body) return null
    return {
      stream: new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(body)
          c.close()
        },
      }),
      bytes: body.byteLength,
    }
  }
}

maybe('console backend e2e (real plane + real console server)', () => {
  let pool: Pool
  let planeServer: ReturnType<typeof createServer>
  let planePort = 0
  let consoleProc: ChildProcess
  let consolePort = 0
  /** Admin session cookie for the default (session-mode) console. */
  let SESSION = ''
  const extraConsoles: ChildProcess[] = []
  const suffix = Math.random().toString(16).slice(2, 8)
  /** In-process TXT records for hostname verification (no real DNS). */
  const txt = new Map<string, string[][]>()
  const cell = `ce2e-${suffix}`
  const team = `ce2e-team-${suffix}`

  // hermetic scratch database per run (matches harness.ts): the shared
  // DATABASE_URL database is never touched, so repeat runs cannot collide
  let scratchDb = ''
  let maint: Pool
  beforeAll(async () => {
    const base = new URL(url!)
    scratchDb = `e2e_be_${Math.random().toString(16).slice(2, 12)}`
    maint = new Pool({ connectionString: url })
    await maint.query(`CREATE DATABASE "${scratchDb}"`)
    base.pathname = `/${scratchDb}`
    pool = new Pool({ connectionString: base.toString() })
    await pool.query(await readFile(join(process.cwd(), '../plane/src/schema.sql'), 'utf8'))
    const app = createApp({
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles() as never,
      adminToken: TOKEN,
      consolePassword: PASSWORD,
      secrets: createSecretsCipher('console-e2e-cipher-key-00001'),
      hyperdriveDnsLookup,
      signing: resolvePlaneSigningKey('console-e2e-signing-secret-0123456789'),
      metrics: testMetricsStore(),
      resolveHostnameTxt: async (name: string) => txt.get(name) ?? [],
      // Bind-time repository checks hit GitHub; answer them in-process.
      gitBinding: createGitHubBindingTestDeps().deps,
      // Mirror the one-click deployment: worker creation auto-attaches
      // `<name>.<domain>` as the MANAGED hostname the console renders.
      defaultWorkerDomain: 'workers.example.com',
    })
    planeServer = createServer((req, res) => {
      // Hono returns a bare Response (not a Promise) for sync handlers like /healthz.
      Promise.resolve(
        app.fetch(
          new Request(`http://x${req.url}`, {
            method: req.method,
            headers: req.headers as never,
            ...(req.method !== 'GET' && req.method !== 'HEAD'
              ? { body: req, duplex: 'half' as const }
              : {}),
          })
        )
      )
        .then(async (r: Response) => {
          res.writeHead(r.status, Object.fromEntries(r.headers.entries()))
          if (r.body) {
            const buf = Buffer.from(await r.arrayBuffer())
            res.end(buf)
          } else res.end()
        })
        .catch(() => res.writeHead(500).end())
    })
    await new Promise<void>((r) => planeServer.listen(0, '127.0.0.1', r))
    planePort = (planeServer.address() as { port: number }).port

    ;({ proc: consoleProc, port: consolePort } = await startConsole())
    SESSION = await signIn(consolePort)
  }, 30_000)

  /** Spawn the real console server against the plane; `env` adds options. */
  async function startConsole(env: Record<string, string> = {}) {
    const proc = spawn(process.execPath, [join(process.cwd(), 'server/main.mjs')], {
      env: {
        ...process.env,
        PORT: '0',
        PLANE_URL: `http://127.0.0.1:${planePort}`,
        PLANE_ADMIN_TOKEN: TOKEN,
        CONSOLE_AUTH_USER: 'admin',
        CONSOLE_AUTH_PASSWORD: PASSWORD,
        CONSOLE_LEGACY_BASIC_AUTH: '',
        CONSOLE_TRUST_PROXY: '',
        ...env,
      },
      stdio: 'pipe',
    })
    proc.stderr?.on('data', (d) => console.error('[console stderr]', String(d).slice(0, 300)))
    const port = await new Promise<number>((resolvePort, reject) => {
      let buf = ''
      proc.stdout?.on('data', (d) => {
        buf += String(d)
        const m = buf.match(/listening on :(\d+)/)
        if (m) resolvePort(Number(m[1]))
      })
      proc.on('exit', (code) => reject(new Error(`console exited early: ${code}`)))
      setTimeout(() => reject(new Error('console did not announce a port')), 8_000)
    })
    // wait for the console to accept connections
    const deadline = Date.now() + 10_000
    for (;;) {
      try {
        await fetch(`http://127.0.0.1:${port}/console-healthz`)
        break
      } catch {
        if (Date.now() > deadline) throw new Error('console server did not start')
        await new Promise((r) => setTimeout(r, 200))
      }
    }
    return { proc, port }
  }

  /** POST the console sign-in endpoint and return the `name=value` cookie. */
  async function signIn(port: number, login = 'admin', password = PASSWORD) {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/auth/sign-in`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-openflare-console-request': '1' },
      body: JSON.stringify({ login, password }),
    })
    if (res.status !== 201) throw new Error(`sign-in failed: ${res.status} ${await res.text()}`)
    return res.headers.getSetCookie()[0]!.split(';')[0]!
  }

  /** Raw HTTP so the test controls Host and forwarding headers. */
  function rawRequest(
    port: number,
    method: string,
    path: string,
    headers: Record<string, string>,
    body?: string
  ) {
    return new Promise<{ status: number; headers: Record<string, unknown>; text: string }>(
      (resolve, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (res) => {
          let text = ''
          res.on('data', (d) => (text += String(d)))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }))
        })
        req.on('error', reject)
        req.end(body)
      }
    )
  }

  afterAll(async () => {
    for (const proc of extraConsoles) proc.kill()
    consoleProc?.kill()
    planeServer?.close()
    await pool?.end()
    if (scratchDb) {
      try {
        await maint.query(`DROP DATABASE IF EXISTS "${scratchDb}"`)
      } finally {
        await maint.end()
      }
    }
  }, 30_000)

  async function api(method: string, path: string, body?: unknown) {
    const mutation = !['GET', 'HEAD'].includes(method.toUpperCase())
    const res = await fetch(`http://127.0.0.1:${consolePort}${path}`, {
      method,
      headers: {
        cookie: SESSION,
        ...(mutation ? { 'x-openflare-console-request': '1' } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    let parsed: unknown = null
    try {
      parsed = JSON.parse(text)
    } catch {
      /* html or empty */
    }
    return { status: res.status, body: parsed as { data?: never; error?: { message: string } } }
  }

  it('rejects unauthenticated requests (fail closed)', async () => {
    const res = await fetch(`http://127.0.0.1:${consolePort}/api/v1/cells`)
    expect(res.status).toBe(401)
  })

  const json = { 'content-type': 'application/json' }
  const csrf = { 'x-openflare-console-request': '1' }

  it('signs in with an HttpOnly session cookie and never exposes the token', async () => {
    const base = `http://127.0.0.1:${consolePort}`
    const post = (headers: Record<string, string>, body: unknown) =>
      fetch(`${base}/api/v1/auth/sign-in`, {
        method: 'POST',
        headers: { ...json, ...headers },
        body: JSON.stringify(body),
      })
    // The sign-in POST carries the console CSRF proof like every mutation.
    const noCsrf = await post({}, { login: 'admin', password: PASSWORD })
    expect(noCsrf.status).toBe(403)
    expect(noCsrf.headers.getSetCookie()).toEqual([])
    const wrong = await post(csrf, { login: 'admin', password: 'not-the-console-password' })
    expect(wrong.status).toBe(401)
    expect(wrong.headers.getSetCookie()).toEqual([])

    const ok = await post(
      { ...csrf, 'user-agent': 'backend-e2e' },
      { login: 'admin', password: PASSWORD }
    )
    expect(ok.status).toBe(201)
    const [cookie] = ok.headers.getSetCookie()
    // Plain-HTTP loopback: the development cookie, never `Secure`.
    expect(cookie).toMatch(
      /^of_session=ofs_[0-9a-f]{64}; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Strict$/
    )
    const token = cookie!.split(';')[0]!.slice('of_session='.length)
    const text = await ok.text()
    expect(text).not.toContain(token)
    expect(JSON.parse(text).data.principal).toEqual({ kind: 'admin', login: 'admin' })

    const sessionCookie = cookie!.split(';')[0]!
    const who = await fetch(`${base}/api/v1/auth/session`, { headers: { cookie: sessionCookie } })
    expect(who.status).toBe(200)
    expect((await who.json()).data.principal.kind).toBe('admin')
    // A session-cookie request reaches admin routes as the master principal.
    expect(
      (await fetch(`${base}/api/v1/members`, { headers: { cookie: sessionCookie } })).status
    ).toBe(200)
    // The session is listed with what the console relayed about the browser.
    const listed = await fetch(`${base}/api/v1/auth/sessions`, {
      headers: { cookie: sessionCookie },
    })
    const mine = (
      (await listed.json()).data as Array<{ current: boolean; ip: string; userAgent: string }>
    ).find((s) => s.current)
    expect(mine).toMatchObject({ ip: '127.0.0.1', userAgent: 'backend-e2e' })

    // Off loopback without TLS the console refuses to mint a cleartext cookie.
    const remote = await rawRequest(
      consolePort,
      'POST',
      '/api/v1/auth/sign-in',
      { ...json, ...csrf, host: 'console.example.net' },
      JSON.stringify({ login: 'admin', password: PASSWORD })
    )
    expect(remote.status).toBe(400)
    expect(JSON.parse(remote.text).error.code).toBe('OF_CONSOLE_INSECURE_ORIGIN')
    expect(remote.headers['set-cookie']).toBeUndefined()
  })

  it('gates pages and APIs on the session: redirects, Basic refused, sign-out takes effect', async () => {
    const base = `http://127.0.0.1:${consolePort}`
    const nav = (path: string, headers: Record<string, string> = {}) =>
      fetch(base + path, { headers, redirect: 'manual' })

    // A signed-out navigation lands on the sign-in page and keeps its target.
    const page = await nav('/workers?team=a')
    expect(page.status).toBe(302)
    expect(page.headers.get('location')).toBe('/sign-in?next=%2Fworkers%3Fteam%3Da')
    expect((await nav('/sign-in')).status).not.toBe(302)
    // Unknown API paths never fall through to the SPA shell.
    expect((await nav('/api/not-a-route')).status).toBe(401)
    expect((await nav('/api/not-a-route', { cookie: SESSION })).status).toBe(404)
    expect((await fetch(`${base}/settings`, { method: 'POST', body: '{}' })).status).toBe(401)

    // Browser Basic auth is gone in session mode, admin password or not.
    expect((await nav('/api/v1/cells', { authorization: BASIC })).status).toBe(401)
    expect((await nav('/', { authorization: BASIC })).status).toBe(302)
    // The admin token is never accepted (nor forwarded) as a console credential.
    expect((await nav('/api/v1/cells', { authorization: `Bearer ${TOKEN}` })).status).toBe(401)

    const cookie = await signIn(consolePort)
    expect((await nav('/api/v1/cells', { cookie })).status).toBe(200)
    expect((await nav('/api/update/status', { cookie })).status).not.toBe(401)

    // Sign-out needs the CSRF proof, clears the cookie and ends the session
    // on the plane: the very next request with the old cookie is refused.
    const noProof = await fetch(`${base}/api/v1/auth/sign-out`, {
      method: 'POST',
      headers: { cookie },
    })
    expect(noProof.status).toBe(403)
    expect((await nav('/api/v1/cells', { cookie })).status).toBe(200)
    const out = await fetch(`${base}/api/v1/auth/sign-out`, {
      method: 'POST',
      headers: { cookie, ...csrf },
    })
    expect(out.status).toBe(200)
    expect(out.headers.getSetCookie().join('\n')).toMatch(/^of_session=; Path=\/; Max-Age=0/m)
    const after = await nav('/api/v1/cells', { cookie })
    expect(after.status).toBe(401)
    expect((await after.json()).error.code).toBe('OF_SESSION_INVALID')
    // A stale cookie on a navigation is cleared and sent to sign in.
    const stale = await nav('/workers', { cookie })
    expect(stale.status).toBe(302)
    expect(stale.headers.get('location')).toBe('/sign-in?next=%2Fworkers')
    expect(stale.headers.getSetCookie().join('\n')).toMatch(/of_session=; Path=\/; Max-Age=0/)

    // Revoking a session from another one takes effect on its next request.
    const victim = await signIn(consolePort)
    const sessions = (await (await nav('/api/v1/auth/sessions', { cookie: victim })).json())
      .data as Array<{ id: string; current: boolean }>
    const victimId = sessions.find((s) => s.current)!.id
    const revoke = await fetch(`${base}/api/v1/auth/sessions/${victimId}`, {
      method: 'DELETE',
      headers: { cookie: SESSION, ...csrf },
    })
    expect(revoke.status).toBe(200)
    expect((await nav('/api/v1/cells', { cookie: victim })).status).toBe(401)
    expect((await nav('/api/v1/cells', { cookie: SESSION })).status).toBe(200)
  })

  it('confines a member session to member permissions and the workspace page', async () => {
    const team = `ce2e-member-${suffix}`
    expect((await api('POST', '/api/v1/teams', { teamId: team, name: team })).status).toBe(201)
    const login = `member-${suffix}`
    const created = await api('POST', '/api/v1/members', { login, teamId: team, role: 'viewer' })
    expect(created.status).toBe(201)
    const credential = (created.body.data as unknown as { credential: string }).credential
    const cookie = await signIn(consolePort, login, credential)
    const base = `http://127.0.0.1:${consolePort}`
    const get = (path: string) => fetch(base + path, { headers: { cookie }, redirect: 'manual' })

    const who = await get('/api/v1/auth/session')
    expect((await who.json()).data.principal).toEqual({ kind: 'member', login })
    expect((await get('/api/v1/identity')).status).toBe(200)
    expect((await get('/api/v1/members')).status).toBe(403)
    expect((await get('/api/update/status')).status).toBe(403)
    const page = await get('/settings')
    expect(page.status).toBe(302)
    expect(page.headers.get('location')).toBe('/workspace')
    expect((await get('/workspace')).status).not.toBe(302)
  })

  it('behind a trusted TLS proxy: __Host- cookie, relayed client address, per-address limits', async () => {
    const proxied = await startConsole({ CONSOLE_TRUST_PROXY: 'true' })
    extraConsoles.push(proxied.proc)
    const signInVia = (xff: string, login: string, password: string) =>
      rawRequest(
        proxied.port,
        'POST',
        '/api/v1/auth/sign-in',
        {
          ...json,
          ...csrf,
          host: 'console.example.net',
          'x-forwarded-proto': 'https',
          'x-forwarded-for': xff,
        },
        JSON.stringify({ login, password })
      )

    const ok = await signInVia('198.51.100.7', 'admin', PASSWORD)
    expect(ok.status).toBe(201)
    const cookies = ok.headers['set-cookie'] as string[]
    expect(cookies[0]).toMatch(
      /^__Host-of_session=ofs_[0-9a-f]{64}; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Strict; Secure$/
    )
    // The plain development cookie is retired by a secure sign-in.
    expect(cookies).toContain('of_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict')
    const cookie = cookies[0]!.split(';')[0]!
    const listed = await rawRequest(proxied.port, 'GET', '/api/v1/auth/sessions', {
      cookie,
      host: 'console.example.net',
      'x-forwarded-proto': 'https',
    })
    expect(listed.status).toBe(200)
    const current = (JSON.parse(listed.text).data as Array<{ current: boolean; ip: string }>).find(
      (s) => s.current
    )
    // The last X-Forwarded-For hop (the one the trusted proxy appended).
    expect(current?.ip).toBe('198.51.100.7')

    // Repeated failures from one address are throttled on the plane; another
    // address (and the real admin login) is unaffected.
    const attacker = '203.0.113.9'
    const statuses: number[] = []
    let retryAfter: unknown
    for (let i = 0; i < 6; i++) {
      const res = await signInVia(`10.0.0.1, ${attacker}`, `ghost-${suffix}-${i}`, 'x'.repeat(20))
      statuses.push(res.status)
      if (res.status === 429) retryAfter = res.headers['retry-after']
    }
    expect(statuses.slice(0, 4)).toEqual([401, 401, 401, 401])
    expect(statuses.at(-1)).toBe(429)
    expect(Number(retryAfter)).toBeGreaterThan(0)
    // Even the right password is refused from the locked address...
    expect((await signInVia(attacker, 'admin', PASSWORD)).status).toBe(429)
    // ...while another address still signs in.
    expect((await signInVia('198.51.100.8', 'admin', PASSWORD)).status).toBe(201)
  })

  it('handles every spelling of the sign-in path itself: the token never reaches a body', async () => {
    const base = `http://127.0.0.1:${consolePort}`
    // A throwaway session: an encoded sign-in path used to be proxied to the
    // plane as `Authorization: Session …`, which answered with the new token
    // in a JS-readable body.
    let cookie = await signIn(consolePort)
    for (const path of [
      '/api/v1/auth/sign%2Din',
      '/api/v1/auth/sign%2din',
      '/api/v1/auth/%73ign-in',
      '/api/v1//auth/sign-in/',
    ]) {
      const res = await fetch(base + path, {
        method: 'POST',
        headers: { ...json, ...csrf, cookie },
        body: JSON.stringify({ login: 'admin', password: PASSWORD }),
      })
      expect(res.status, path).toBe(201)
      const text = await res.text()
      expect(text, path).not.toMatch(/ofs_[0-9a-f]{64}/)
      const [set] = res.headers.getSetCookie()
      expect(set, path).toMatch(/^of_session=ofs_[0-9a-f]{64};/)
      cookie = set!.split(';')[0]!
    }
    const get = await fetch(`${base}/api/v1/auth/sign%2Din`, { headers: { cookie } })
    expect(get.status).toBe(405)
    expect(await get.text()).not.toMatch(/ofs_[0-9a-f]{64}/)
  })

  it('reads only the __Host- cookie over HTTPS and does not trust a loopback Host alone', async () => {
    const local = await signIn(consolePort)
    const localToken = local.slice('of_session='.length)
    const proxied = await startConsole({ CONSOLE_TRUST_PROXY: 'true' })
    extraConsoles.push(proxied.proc)
    const https = { host: 'console.example.net', 'x-forwarded-proto': 'https' }
    // A plain `of_session` (tossable from a sibling subdomain) is ignored in
    // secure mode, even when it holds a live session.
    const tossed = await rawRequest(proxied.port, 'GET', '/api/v1/auth/session', {
      ...https,
      cookie: local,
    })
    expect(tossed.status).toBe(401)
    expect(JSON.parse(tossed.text).error.code).toBe('OF_SESSION_REQUIRED')
    const real = await rawRequest(proxied.port, 'GET', '/api/v1/auth/session', {
      ...https,
      cookie: `__Host-of_session=${localToken}`,
    })
    expect(real.status).toBe(200)

    // A TLS proxy without CONSOLE_TRUST_PROXY that forwards `Host: localhost`:
    // the browser's https Origin still gets the Secure cookie.
    const body = JSON.stringify({ login: 'admin', password: PASSWORD })
    const viaTls = await rawRequest(
      consolePort,
      'POST',
      '/api/v1/auth/sign-in',
      { ...json, ...csrf, host: 'localhost:8788', origin: 'https://console.example.net' },
      body
    )
    expect(viaTls.status).toBe(201)
    const secureCookie = (viaTls.headers['set-cookie'] as string[])[0]!
    expect(secureCookie).toMatch(/^__Host-of_session=ofs_[0-9a-f]{64}; .*; Secure$/)
    const after = await rawRequest(consolePort, 'GET', '/api/v1/auth/session', {
      host: 'localhost:8788',
      cookie: secureCookie.split(';')[0]!,
    })
    expect(after.status).toBe(200)
    // The same proxy in front of a plain-HTTP remote origin is refused.
    const viaHttp = await rawRequest(
      consolePort,
      'POST',
      '/api/v1/auth/sign-in',
      { ...json, ...csrf, host: 'localhost:8788', origin: 'http://console.example.net' },
      body
    )
    expect(viaHttp.status).toBe(400)
    expect(JSON.parse(viaHttp.text).error.code).toBe('OF_CONSOLE_INSECURE_ORIGIN')
    expect(viaHttp.headers['set-cookie']).toBeUndefined()
  })

  it('keeps the deprecated Basic-auth mode available behind CONSOLE_LEGACY_BASIC_AUTH', async () => {
    const legacy = await startConsole({ CONSOLE_LEGACY_BASIC_AUTH: 'true' })
    extraConsoles.push(legacy.proc)
    const base = `http://127.0.0.1:${legacy.port}`
    const state = await fetch(`${base}/console-auth/state`)
    expect((await state.json()).data).toEqual({ legacyBasicAuth: true, updaterConfigured: false })
    expect(
      (await fetch(`http://127.0.0.1:${consolePort}/console-auth/state`).then((r) => r.json())).data
    ).toEqual({
      legacyBasicAuth: false,
      updaterConfigured: false,
    })
    const anonymous = await fetch(`${base}/api/v1/cells`)
    expect(anonymous.status).toBe(401)
    expect(anonymous.headers.get('www-authenticate')).toBe('Basic realm="openflare-console"')
    expect(
      (await fetch(`${base}/api/v1/cells`, { headers: { authorization: BASIC } })).status
    ).toBe(200)

    // Wrong passwords never reach the plane's sign-in limiter, so the console
    // counts them per client address, answers 429 with backoff, and reports
    // each counted failure to the audit log.
    const lastAuditId = async () => {
      const { rows } = await pool.query(
        `select coalesce(max(id), 0)::int as id from plane_audit_events`
      )
      return rows[0].id as number
    }
    const auditFrom = await lastAuditId()
    const auditedFailures = async () => {
      const { rows } = await pool.query(
        `select count(*)::int as n from plane_audit_events
          where action='console.login.failed' and id > $1`,
        [auditFrom]
      )
      return rows[0].n as number
    }
    const wrongBasic = (password: string) => {
      const header = 'Basic ' + Buffer.from(`admin:${password}`).toString('base64')
      return fetch(`${base}/api/v1/cells`, { headers: { authorization: header } })
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      const failed = await wrongBasic(`not-the-password-${attempt}`)
      expect(failed.status).toBe(401)
    }
    const locked = await wrongBasic('not-the-password-lock')
    expect(locked.status).toBe(429)
    expect(locked.headers.get('retry-after')).toMatch(/^\d+$/)
    // The backoff covers the right password too, so a guess cannot be
    // confirmed while the address is locked.
    const correctDuringLock = await fetch(`${base}/api/v1/cells`, {
      headers: { authorization: BASIC },
    })
    expect(correctDuringLock.status).toBe(429)

    const lockedReport = async () => {
      const { rows } = await pool.query(
        `select count(*)::int as n from plane_audit_events
          where action='console.login.failed' and id > $1
            and details->>'lockedForSeconds' = '60'
            and details->>'clientIp' = '127.0.0.1'`,
        [auditFrom]
      )
      return rows[0].n as number
    }
    // Failure reports are written asynchronously and may land in any order,
    // so wait for the lockout report and all four counted failures.
    const deadline = Date.now() + 5_000
    while (((await lockedReport()) < 1 || (await auditedFailures()) < 4) && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 100))
    expect(await lockedReport()).toBeGreaterThanOrEqual(1)
    expect(await auditedFailures()).toBeGreaterThanOrEqual(4)
    const { rows: audited } = await pool.query(
      `select details from plane_audit_events
        where action='console.login.failed' and id > $1
          and details->>'lockedForSeconds' = '60'
        order by id desc limit 1`,
      [auditFrom]
    )
    expect(audited[0].details).toMatchObject({ reason: 'invalid_credentials' })
  })

  it('reports updaterConfigured from the opt-in signal, not just URL and token', async () => {
    const stateOf = async (env: Record<string, string>) => {
      const started = await startConsole(env)
      extraConsoles.push(started.proc)
      const body = await fetch(`http://127.0.0.1:${started.port}/console-auth/state`).then((r) =>
        r.json()
      )
      return body.data?.updaterConfigured
    }
    const urlAndToken = {
      OPENFLARE_UPDATER_URL: 'http://127.0.0.1:9',
      OPENFLARE_UPDATER_TOKEN: 'console-e2e-updater-token',
      OPENFLARE_ENABLE_UPDATER: '',
      COMPOSE_PROFILES: '',
    }
    // Direct deployment (no opt-in signal): URL plus token is the opt-in.
    expect(await stateOf(urlAndToken)).toBe(true)
    // Compose loopback default: URL/token defaults exist, profile is off.
    expect(await stateOf({ ...urlAndToken, OPENFLARE_ENABLE_UPDATER: '0' })).toBe(false)
    // Manual opt-in through the profile list.
    expect(await stateOf({ ...urlAndToken, COMPOSE_PROFILES: 'tls,update' })).toBe(true)
    // Opted in but no updater address/token: still not configured.
    expect(
      await stateOf({
        OPENFLARE_UPDATER_URL: '',
        OPENFLARE_UPDATER_TOKEN: '',
        OPENFLARE_ENABLE_UPDATER: '1',
        COMPOSE_PROFILES: '',
      })
    ).toBe(false)
  })

  it('finishes a second-factor sign-in through the console without exposing either token', async () => {
    const base = `http://127.0.0.1:${consolePort}`
    const nav = (path: string, headers: Record<string, string> = {}) =>
      fetch(base + path, { headers, redirect: 'manual' })
    const post = (path: string, cookie: string, body: unknown, headers = csrf) =>
      fetch(base + path, {
        method: 'POST',
        headers: { ...json, ...headers, cookie },
        body: JSON.stringify(body),
      })
    // Each code is accepted once per 30 s step; forget the last one used.
    const code = async (secret: string) => {
      await pool.query("update plane_mfa_totp set last_step=null where principal_kind='admin'")
      return hotp(base32Decode(secret), totpStep(Date.now())) as string
    }
    // Dummy privileged updater behind a second console. Nothing may reach it
    // before the installation.update.start step-up is satisfied.
    let updater: ReturnType<typeof createServer> | undefined
    let updaterHits: string[] = []
    let updaterConsolePort = 0
    try {
      const owner = await signIn(consolePort)
      // Enrolling asks for the password again.
      const noPassword = await post('/api/v1/auth/mfa/totp', owner, {})
      expect(noPassword.status).toBe(400)
      const started = await post('/api/v1/auth/mfa/totp', owner, { password: PASSWORD })
      expect(started.status).toBe(201)
      const { secret, otpauthUri } = (await started.json()).data
      expect(otpauthUri).toMatch(/^otpauth:\/\/totp\//)
      const confirmed = await post('/api/v1/auth/mfa/totp/confirm', owner, {
        code: await code(secret),
      })
      expect(confirmed.status).toBe(200)
      // Confirming rotates the session: a new cookie, the token never in the body.
      const [enrolledCookie] = confirmed.headers.getSetCookie()
      expect(enrolledCookie).toMatch(
        /^of_session=ofs_[0-9a-f]{64}; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Strict$/
      )
      const enrolledSession = enrolledCookie!.split(';')[0]!
      expect(enrolledSession).not.toBe(owner)
      const confirmedText = await confirmed.text()
      expect(confirmedText).not.toMatch(/ofs_[0-9a-f]{64}/)
      const confirmedBody = JSON.parse(confirmedText).data
      expect(confirmedBody.recoveryCodes).toHaveLength(10)
      expect(confirmedBody).toMatchObject({ enrolled: true, aal: 2, session: { aal: 2 } })
      expect((await nav('/api/v1/cells', { cookie: owner })).status).toBe(401)
      expect((await nav('/api/v1/cells', { cookie: enrolledSession })).status).toBe(200)
      // A token-bearing confirm answer never reaches a page through the proxy.
      for (const spelling of [
        '/api/v1/auth/mfa/totp/confirm/',
        '/api/v1//auth/mfa/totp/confir%6D',
      ]) {
        const res = await post(spelling, enrolledSession, { code: '000000' })
        expect(await res.text()).not.toMatch(/ofs_[0-9a-f]{64}/)
      }
      // Enrolling proves the new factor, not a step-up: adding another factor
      // (always protected) asks first. A step-up keeps the session token.
      const proof = await post('/api/v1/auth/verify', enrolledSession, {
        purpose: 'step_up',
        method: 'totp',
        code: await code(secret),
      })
      expect(proof.status).toBe(200)
      expect(await proof.text()).not.toMatch(/ofs_[0-9a-f]{64}/)
      expect(proof.headers.getSetCookie()).toEqual([])
      // Registering a passkey also rotates the session: the console answers it
      // itself (no passkey relying party here, so the plane refuses it) and
      // only POST is allowed.
      for (const spelling of ['/api/v1/auth/mfa/passkeys', '/api/v1//auth/mfa/passkey%73']) {
        const res = await post(spelling, enrolledSession, { nickname: 'x', response: {} })
        expect(res.status).toBe(409)
        const text = await res.text()
        expect(JSON.parse(text).error.code).toBe('OF_PASSKEYS_UNAVAILABLE')
        expect(text).not.toMatch(/ofs_[0-9a-f]{64}/)
        expect(res.headers.getSetCookie()).toEqual([])
      }
      expect((await nav('/api/v1/auth/mfa/passkeys', { cookie: enrolledSession })).status).toBe(405)

      // The password alone now opens a pending session.
      const signedIn = await post('/api/v1/auth/sign-in', '', {
        login: 'admin',
        password: PASSWORD,
      })
      expect(signedIn.status).toBe(201)
      expect((await signedIn.json()).data.secondFactorRequired).toBe(true)
      const pending = signedIn.headers.getSetCookie()[0]!.split(';')[0]!
      // Pages send it back to the sign-in page; APIs and the updater refuse it.
      const page = await nav('/workers', { cookie: pending })
      expect(page.status).toBe(302)
      expect(page.headers.get('location')).toBe('/sign-in?next=%2Fworkers')
      expect(page.headers.getSetCookie()).toEqual([])
      const cells = await nav('/api/v1/cells', { cookie: pending })
      expect(cells.status).toBe(403)
      expect((await cells.json()).error.code).toBe('OF_SECOND_FACTOR_REQUIRED')
      const update = await nav('/api/update/status', { cookie: pending })
      expect(update.status).toBe(403)
      expect((await update.json()).error.code).toBe('OF_SECOND_FACTOR_REQUIRED')
      const state = await nav('/api/v1/auth/session', { cookie: pending })
      expect((await state.json()).data.secondFactorRequired).toBe(true)

      // Verification needs the CSRF proof and the right code.
      expect(
        (await post('/api/v1/auth/verify', pending, { method: 'totp', code: '000000' }, {})).status
      ).toBe(403)
      const wrong = await post('/api/v1/auth/verify', pending, {
        method: 'totp',
        code: String((Number(await code(secret)) + 1) % 1_000_000).padStart(6, '0'),
      })
      expect(wrong.status).toBe(401)
      expect(wrong.headers.getSetCookie()).toEqual([])

      const ok = await post('/api/v1/auth/verify', pending, {
        method: 'totp',
        code: await code(secret),
      })
      expect(ok.status).toBe(200)
      const [cookie] = ok.headers.getSetCookie()
      expect(cookie).toMatch(
        /^of_session=ofs_[0-9a-f]{64}; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Strict$/
      )
      const rotated = cookie!.split(';')[0]!
      expect(rotated).not.toBe(pending)
      const text = await ok.text()
      expect(text).not.toContain(rotated.slice('of_session='.length))
      expect(text).not.toContain(pending.slice('of_session='.length))
      expect(JSON.parse(text).data).toMatchObject({ aal: 2, principal: { kind: 'admin' } })
      // The password-only session is gone; the verified one works everywhere.
      expect((await nav('/api/v1/cells', { cookie: pending })).status).toBe(401)
      expect((await nav('/api/v1/cells', { cookie: rotated })).status).toBe(200)
      expect((await nav('/workers', { cookie: rotated })).status).not.toBe(302)

      // A token-bearing verify answer never reaches a page through the proxy.
      for (const spelling of ['/api/v1/auth/verify/', '/api/v1//auth/verif%79']) {
        const res = await post(spelling, rotated, { method: 'totp', code: '000000' })
        expect(res.status).not.toBe(200)
        expect(await res.text()).not.toMatch(/ofs_[0-9a-f]{64}/)
      }

      // The in-panel updater: `POST /api/update/start` is the
      // installation.update.start step-up action and must be refused before
      // the pre-upgrade backup or the privileged updater is touched.
      const updaterHitsLocal: string[] = []
      updaterHits = updaterHitsLocal
      updater = createServer((req, res) => {
        updaterHitsLocal.push(`${req.method} ${req.url}`)
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":{}}')
      })
      await new Promise<void>((r) => updater!.listen(0, '127.0.0.1', r))
      const updaterPort = (updater.address() as { port: number }).port
      const withUpdater = await startConsole({
        OPENFLARE_UPDATER_URL: `http://127.0.0.1:${updaterPort}`,
        OPENFLARE_UPDATER_TOKEN: 'console-e2e-updater-token',
      })
      extraConsoles.push(withUpdater.proc)
      updaterConsolePort = withUpdater.port
      const updateStart = (headers: Record<string, string> = {}) =>
        fetch(`http://127.0.0.1:${updaterConsolePort}/api/update/start`, {
          method: 'POST',
          headers: { ...json, ...csrf, cookie: rotated, ...headers },
          body: JSON.stringify({ targetVersion: '9.9.9', confirmTarget: '9.9.9' }),
        })

      // A pending backup makes an accidental bypass fail fast instead of
      // waiting for a runner; the request must not replace or add to it.
      const pendingBackup = `ce2e-pending-${suffix}`
      await pool.query(
        `insert into plane_backup_jobs (id, kind, status) values ($1, 'manual', 'pending')`,
        [pendingBackup]
      )
      // Sign-in verification opened the grace window; start it expired.
      await pool.query('update plane_console_sessions set step_up_at=null where id_hash=$1', [
        createHash('sha256').update(rotated.slice('of_session='.length)).digest('hex'),
      ])
      const updateRefused = await updateStart()
      expect(updateRefused.status).toBe(403)
      expect((await updateRefused.json()).error).toMatchObject({
        code: 'OF_STEP_UP_REQUIRED',
        action: 'installation.update.start',
        mode: 'grace',
        resource: '/api/v1/system/update/start',
      })
      // Channel, edge-mode and scale-zero are installation mutations too:
      // each hook refuses before the privileged updater is touched.
      const updateMutations = [
        {
          path: '/api/update/channel',
          action: 'installation.update_channel.set',
          resource: '/api/v1/system/update/channel',
          body: { channel: 'rc', confirmChannel: 'rc' },
        },
        {
          path: '/api/update/edge-mode',
          action: 'installation.edge_mode.set',
          resource: '/api/v1/system/update/edge-mode',
          body: { mode: 'dns-only', confirmMode: 'dns-only' },
        },
        {
          path: '/api/update/scale-zero',
          action: 'installation.scale_zero.set',
          resource: '/api/v1/system/update/scale-zero',
          body: { enabled: false, confirmEnabled: false },
        },
      ] as const
      const updateMutation = (path: string, body: unknown, headers: Record<string, string> = {}) =>
        fetch(`http://127.0.0.1:${updaterConsolePort}${path}`, {
          method: 'POST',
          headers: { ...json, ...csrf, cookie: rotated, ...headers },
          body: JSON.stringify(body),
        })
      for (const mutation of updateMutations) {
        const refused = await updateMutation(mutation.path, mutation.body)
        expect(refused.status).toBe(403)
        expect((await refused.json()).error).toMatchObject({
          code: 'OF_STEP_UP_REQUIRED',
          action: mutation.action,
          mode: 'grace',
          resource: mutation.resource,
        })
      }
      expect(updaterHitsLocal).toEqual([])
      expect(
        (await pool.query('select id, status from plane_backup_jobs order by requested_at')).rows
      ).toEqual([{ id: pendingBackup, status: 'pending' }])
      await pool.query('delete from plane_backup_jobs where id=$1', [pendingBackup])

      // Step-up through the console: the confirmation keeps the session
      // cookie as it is and hands back the single-use token for an
      // `always` action, which the proxy forwards with the retried request.
      await pool.query(
        `insert into plane_step_up_policy (id, actions)
         values (1, '{"audit.read":"always","installation.update.start":"always","installation.update_channel.set":"always","installation.edge_mode.set":"always","installation.scale_zero.set":"always"}')
         on conflict (id) do update set actions = excluded.actions`
      )
      const refused = await nav('/api/v1/audit-events', { cookie: rotated })
      expect(refused.status).toBe(403)
      expect((await refused.json()).error).toMatchObject({
        code: 'OF_STEP_UP_REQUIRED',
        action: 'audit.read',
        mode: 'always',
        resource: '/api/v1/audit-events',
        methods: ['totp', 'recovery'],
      })
      const stepUp = await post('/api/v1/auth/verify', rotated, {
        method: 'recovery',
        code: confirmedBody.recoveryCodes[0],
        purpose: 'step_up',
        action: 'audit.read',
        resource: '/api/v1/audit-events',
      })
      expect(stepUp.status).toBe(200)
      expect(stepUp.headers.getSetCookie()).toEqual([])
      const stepUpText = await stepUp.text()
      expect(stepUpText).not.toMatch(/ofs_[0-9a-f]{64}/)
      const confirmation = JSON.parse(stepUpText).data
      expect(confirmation).toMatchObject({ purpose: 'step_up', action: 'audit.read' })
      expect(confirmation.stepUpToken).toMatch(/^ofsu_[0-9a-f]{64}$/)
      const withToken = { cookie: rotated, 'x-openflare-step-up': confirmation.stepUpToken }
      expect((await nav('/api/v1/audit-events', withToken)).status).toBe(200)
      // Single use.
      expect((await nav('/api/v1/audit-events', withToken)).status).toBe(403)
      // The session itself is unchanged.
      expect((await nav('/api/v1/cells', { cookie: rotated })).status).toBe(200)

      // `always` still asks after a fresh grace proof. A single-use token
      // bound to the hook passes the plane; forwarded through the console it
      // lets the update start reach the pre-upgrade backup, still before the
      // updater.
      const updateAsked = await updateStart()
      expect(updateAsked.status).toBe(403)
      expect((await updateAsked.json()).error).toMatchObject({
        code: 'OF_STEP_UP_REQUIRED',
        action: 'installation.update.start',
        mode: 'always',
        resource: '/api/v1/system/update/start',
      })
      for (const mutation of updateMutations) {
        const asked = await updateMutation(mutation.path, mutation.body)
        expect(asked.status).toBe(403)
        expect((await asked.json()).error).toMatchObject({
          code: 'OF_STEP_UP_REQUIRED',
          action: mutation.action,
          mode: 'always',
          resource: mutation.resource,
        })
      }
      expect(updaterHits).toEqual([])
      let recoveryIndex = 1
      const mintUpdate = async () => {
        const res = await post('/api/v1/auth/verify', rotated, {
          purpose: 'step_up',
          method: 'recovery',
          code: confirmedBody.recoveryCodes[recoveryIndex++],
          action: 'installation.update.start',
          resource: '/api/v1/system/update/start',
        })
        expect(res.status).toBe(200)
        return (await res.json()).data.stepUpToken as string
      }
      const updateToken = await mintUpdate()
      const hookPass = (token: string) =>
        post('/api/v1/system/update/start', rotated, {}, { ...csrf, 'x-openflare-step-up': token })
      const hookResponse = await hookPass(updateToken)
      expect(hookResponse.status, await hookResponse.text()).toBe(200)
      // Single use.
      expect((await hookPass(updateToken)).status).toBe(403)
      const pendingAgain = `ce2e-pending2-${suffix}`
      await pool.query(
        `insert into plane_backup_jobs (id, kind, status) values ($1, 'manual', 'pending')`,
        [pendingAgain]
      )
      const forwarded = await updateStart({ 'x-openflare-step-up': await mintUpdate() })
      expect(forwarded.status).toBe(409)
      expect((await forwarded.json()).error.code).toBe('PRE_UPGRADE_BACKUP_FAILED')
      expect(updaterHits).toEqual([])
      await pool.query('delete from plane_backup_jobs where id=$1', [pendingAgain])

      // Legacy Basic cannot carry the second factor: refused for pages,
      // the updater and the proxied API alike.
      const legacy = await startConsole({ CONSOLE_LEGACY_BASIC_AUTH: 'true' })
      extraConsoles.push(legacy.proc)
      const lbase = `http://127.0.0.1:${legacy.port}`
      const viaBasic = (path: string) =>
        fetch(lbase + path, { headers: { authorization: BASIC }, redirect: 'manual' })
      const api401 = await viaBasic('/api/v1/cells')
      expect(api401.status).toBe(401)
      expect((await api401.json()).error.code).toBe('OF_BASIC_AUTH_DISABLED')
      expect((await viaBasic('/workers')).status).toBe(401)
      expect((await viaBasic('/api/update/status')).status).toBe(401)
    } finally {
      updater?.close()
      await pool.query("delete from plane_backup_jobs where id like 'ce2e-pending%'")
      await pool.query('delete from plane_step_up_policy')
      await pool.query("delete from plane_mfa_recovery_codes where principal_kind='admin'")
      await pool.query("delete from plane_mfa_totp where principal_kind='admin'")
    }
  })

  it("refuses a member's ofm_ Bearer through the console once the member enrolls a factor", async () => {
    const base = `http://127.0.0.1:${consolePort}`
    const team = `ce2e-ofm-${suffix}`
    expect((await api('POST', '/api/v1/teams', { teamId: team, name: team })).status).toBe(201)
    const login = `ofm-${suffix}`
    const created = await api('POST', '/api/v1/members', { login, teamId: team, role: 'viewer' })
    expect(created.status).toBe(201)
    const credential = (created.body.data as unknown as { credential: string }).credential
    const bearer = (path: string) =>
      fetch(base + path, { headers: { authorization: `Bearer ${credential}` } })
    expect((await bearer('/api/v1/identity')).status).toBe(200)

    const cookie = await signIn(consolePort, login, credential)
    const post = (path: string, body: unknown) =>
      fetch(base + path, {
        method: 'POST',
        headers: { ...json, ...csrf, cookie },
        body: JSON.stringify(body),
      })
    const started = await post('/api/v1/auth/mfa/totp', { password: credential })
    expect(started.status).toBe(201)
    const { secret } = (await started.json()).data
    const confirmed = await post('/api/v1/auth/mfa/totp/confirm', {
      code: hotp(base32Decode(secret), totpStep(Date.now())) as string,
    })
    expect(confirmed.status).toBe(200)

    for (const path of [
      '/api/v1/identity',
      '/api/v1/auth/session',
      `/api/v1/teams/${team}/usage`,
    ]) {
      const refused = await bearer(path)
      expect(refused.status, path).toBe(403)
      const body = await refused.json()
      expect(body.error.code).toBe('OF_MEMBER_CREDENTIAL_REQUIRES_SESSION')
      expect(body.error.message).toMatch(/create a member API key \(ofp_\) in Security settings/)
    }
    // Signing in with the credential still works; it then asks for the factor.
    const pending = await fetch(`${base}/api/v1/auth/sign-in`, {
      method: 'POST',
      headers: { ...json, ...csrf },
      body: JSON.stringify({ login, password: credential }),
    })
    expect(pending.status).toBe(201)
    expect((await pending.json()).data.secondFactorRequired).toBe(true)

    // The master reset removes the factor; the credential works as before.
    expect((await api('DELETE', `/api/v1/members/${login}/mfa`)).status).toBe(200)
    expect((await bearer('/api/v1/identity')).status).toBe(200)
  })

  it('serves `of login --browser --url <console>`: healthz, PKCE exchange, ofk_ bearer', async () => {
    const base = `http://127.0.0.1:${consolePort}`
    // CLI preflight: open, and never handed the admin credential.
    const health = await fetch(`${base}/healthz`)
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ ok: true })
    // Only GET healthz and POST exchange are open; everything else stays gated.
    expect((await fetch(`${base}/healthz`, { method: 'POST' })).status).toBe(401)
    expect((await fetch(`${base}/api/v1/cli-auth/exchange`)).status).toBe(401)
    expect(
      (await fetch(`${base}/api/v1/cli-auth/approve`, { method: 'POST', body: '{}' })).status
    ).toBe(401)

    // Approve as the signed-in console admin would.
    const verifier = 'w'.repeat(64)
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const approve = await fetch(`${base}/api/v1/cli-auth/approve`, {
      method: 'POST',
      headers: {
        cookie: SESSION,
        'x-openflare-console-request': '1',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ challenge, label: 'of on e2e' }),
    })
    expect(approve.status).toBe(200)
    const { code } = (await approve.json()).data

    // Exchange without any console credential; a forged one must not matter.
    const exchange = (body: unknown) =>
      fetch(`${base}/api/v1/cli-auth/exchange`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: SESSION, authorization: BASIC },
        body: JSON.stringify(body),
      })
    const ex = await exchange({ code, verifier })
    expect(ex.status).toBe(200)
    const token: string = (await ex.json()).data.token
    expect(token).toMatch(/^ofk_[0-9a-f]{48}$/)
    expect((await exchange({ code, verifier })).status).toBe(400) // one-time

    // The issued key works through the console origin...
    const cells = await fetch(`${base}/api/v1/cells`, {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(cells.status).toBe(200)
    // ...and an unknown ofk_ key is rejected by the plane, not upgraded to admin.
    const forged = await fetch(`${base}/api/v1/cells`, {
      headers: { authorization: `Bearer ofk_${'0'.repeat(48)}` },
    })
    expect(forged.status).toBe(401)
  })

  it('requires the console CSRF header for proxied management mutations only', async () => {
    const raw = async (method: string, path: string, csrf: boolean, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${consolePort}${path}`, {
        method,
        headers: {
          cookie: SESSION,
          ...(csrf ? { 'x-openflare-console-request': '1' } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      await res.text()
      return res.status
    }

    const cases = [
      ['POST', '/api/v1/cells', {}, 400],
      ['PUT', '/api/v1/git-deploy/installations/123456', {}, 400],
      ['DELETE', `/api/v1/cells/${cell}/teams/${team}/workers/csrf-missing-worker`, undefined, 404],
    ] as const
    for (const [method, path, body, proxiedStatus] of cases) {
      expect(await raw(method, path, false, body)).toBe(403)
      // With the header the request reaches the plane; these deliberately
      // invalid/scoped-out requests prove that by surfacing plane statuses.
      expect(await raw(method, path, true, body)).toBe(proxiedStatus)
    }

    // Reads remain exempt from the mutation-only CSRF proof.
    expect(await raw('GET', '/api/v1/cells', false)).not.toBe(403)
    expect(await raw('HEAD', '/api/v1/cells', false)).not.toBe(403)
  })

  it('drives the full worker lifecycle through the console proxy', async () => {
    expect((await api('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect((await api('POST', '/api/v1/teams', { teamId: team, name: 'E2E' })).status).toBe(201)

    // create worker — same helper path as the Create button
    const create = await api('POST', `/api/v1/cells/${cell}/workers`, {
      teamId: team,
      name: 'e2e-worker',
    })
    expect(create.status).toBe(201)

    // deploy real source — same path as the Deploy dialog
    const deploy = await api(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/e2e-worker/deploy-source`,
      {
        modules: [
          {
            name: 'main.js',
            type: 'esModule',
            text: 'export default { fetch() { return new Response("ok") } }\n',
          },
        ],
      }
    )
    expect(deploy.status).toBe(201)
    expect((deploy.body.data as never as { activated: boolean }).activated).toBe(true)

    // list reflects it — same path as the index page table
    const list = await api('GET', `/api/v1/cells/${cell}/workers`)
    expect(
      (
        list.body.data as never as { workers: { name: string; activeVersionId: string | null }[] }
      ).workers.some((w) => w.name === 'e2e-worker' && w.activeVersionId !== null)
    ).toBe(true)
    await mkdir(join(process.cwd(), '../../contract/fixtures/console'), { recursive: true })
    await writeFile(
      join(process.cwd(), '../../contract/fixtures/console/worker-list.recorded.v1.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          operation: 'GET /api/v1/cells/{cellId}/workers',
          source: 'real Plane through real Console authenticated proxy',
          recordedAt: new Date().toISOString(),
          redaction:
            'test fixture identifiers are synthetic e2e values; secrets are absent by contract',
          response: { status: list.status, body: list.body },
        },
        null,
        2
      )}
`
    )

    // detail aggregate — same path as the detail shell
    const detail = await api('GET', `/api/v1/cells/${cell}/teams/${team}/workers/e2e-worker`)
    expect(detail.status).toBe(200)
    expect((detail.body.data as never as { versions: unknown[] }).versions.length).toBeGreaterThan(
      0
    )

    // delete — same path as the row menu
    const del = await api('DELETE', `/api/v1/cells/${cell}/teams/${team}/workers/e2e-worker`)
    expect(del.status).toBe(200)
    const after = await api('GET', `/api/v1/cells/${cell}/workers`)
    expect(
      (after.body.data as never as { workers: { name: string }[] }).workers.some(
        (w) => w.name === 'e2e-worker'
      )
    ).toBe(false)
  })

  /* Git-deploy slice: these are the exact management calls the worker
   * settings page makes. Disconnect uses the existing PUT endpoint's DISABLED
   * state because the plane foundation does not expose a delete endpoint. */
  it('drives git installation, binding, deployment status and disconnect through the proxy', async () => {
    const worker = `bg-${suffix}`
    const installationId = String(100_000_000 + Math.floor(Math.random() * 800_000_000))
    expect(
      (
        await api('POST', `/api/v1/cells/${cell}/workers`, {
          teamId: team,
          name: worker,
        })
      ).status
    ).toBe(201)
    const scoped = `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/git-deploy`

    const missing = await api('GET', `${scoped}/binding`)
    expect(missing.status).toBe(404)
    expect(missing.body.error?.message).toBe('Git repository binding not found')
    const noJobs = await api('GET', `${scoped}/jobs?limit=1`)
    expect(noJobs.status).toBe(200)
    expect((noJobs.body.data as never as { jobs: unknown[] }).jobs).toEqual([])

    // Private key/webhook material is not an accepted input shape: the same
    // validation failure the form surfaces inline crosses the console proxy.
    const invalidSecret = await api('PUT', `/api/v1/git-deploy/installations/${installationId}`, {
      appId: '123456',
      accountLogin: 'openflare-console-e2e',
      accountType: 'Organization',
      privateKeySecretRef: '-----BEGIN PRIVATE KEY-----not-a-reference',
      webhookSecretRef: 'env-file:GITHUB_WEBHOOK_SECRET_FILE',
    })
    expect(invalidSecret.status).toBe(400)
    expect(invalidSecret.body.error?.message).toBe('Invalid request: privateKeySecretRef')

    const installation = await api('PUT', `/api/v1/git-deploy/installations/${installationId}`, {
      appId: '123456',
      accountLogin: 'openflare-console-e2e',
      accountType: 'Organization',
      privateKeySecretRef: 'file:/run/secrets/github_app_private_key',
      webhookSecretRef: 'file:/run/secrets/github_webhook_secret',
    })
    expect(installation.status).toBe(201)
    expect(
      (installation.body.data as never as { installation: Record<string, unknown> }).installation
    ).toMatchObject({
      installationId,
      appId: '123456',
      accountLogin: 'openflare-console-e2e',
      accountType: 'Organization',
      status: 'ACTIVE',
      privateKeySecretRef: 'file:/run/secrets/github_app_private_key',
      webhookSecretRef: 'file:/run/secrets/github_webhook_secret',
    })
    const installations = await api('GET', '/api/v1/git-deploy/installations')
    expect(installations.status).toBe(200)
    const listed = (
      installations.body.data as never as {
        installations: (Record<string, unknown> & { installationId: string })[]
      }
    ).installations.find((row) => row.installationId === installationId)
    expect(listed).toMatchObject({ status: 'ACTIVE', bindings: 0 })

    // Status is a full-upsert field, not a separate invented endpoint. While
    // suspended the binding mutation receives the plane's typed inactive 409.
    const suspended = await api('PUT', `/api/v1/git-deploy/installations/${installationId}`, {
      appId: '123456',
      accountLogin: 'openflare-console-e2e',
      accountType: 'Organization',
      status: 'SUSPENDED',
      privateKeySecretRef: 'env-file:GITHUB_APP_PRIVATE_KEY_FILE',
      webhookSecretRef: 'env-file:GITHUB_WEBHOOK_SECRET_FILE',
    })
    expect(suspended.status).toBe(200)
    expect(
      (suspended.body.data as never as { installation: Record<string, unknown> }).installation
    ).toMatchObject({
      status: 'SUSPENDED',
      privateKeySecretRef: 'env-file:GITHUB_APP_PRIVATE_KEY_FILE',
      webhookSecretRef: 'env-file:GITHUB_WEBHOOK_SECRET_FILE',
    })
    const inactiveConnect = await api('PUT', `${scoped}/binding`, {
      installationId,
      repository: 'OpenFlare-Test/console-e2e',
      branch: 'main',
      rootDirectory: '.',
    })
    expect(inactiveConnect.status).toBe(409)
    expect(inactiveConnect.body.error?.message).toBe('GitHub installation is not active')
    const reactivated = await api('PUT', `/api/v1/git-deploy/installations/${installationId}`, {
      appId: '123456',
      accountLogin: 'openflare-console-e2e',
      accountType: 'Organization',
      status: 'ACTIVE',
      privateKeySecretRef: 'file:/run/secrets/github_app_private_key',
      webhookSecretRef: 'file:/run/secrets/github_webhook_secret',
    })
    expect(reactivated.status).toBe(200)
    expect(
      (reactivated.body.data as never as { installation: { status: string } }).installation.status
    ).toBe('ACTIVE')

    const connect = await api('PUT', `${scoped}/binding`, {
      installationId,
      repository: 'OpenFlare-Test/console-e2e',
      branch: 'main',
      rootDirectory: 'apps/worker',
      installCommand: 'pnpm install --frozen-lockfile',
      buildCommand: 'pnpm build',
    })
    expect(connect.status).toBe(201)
    const connected = (
      connect.body.data as never as { binding: { bindingId: string; workerId: string } }
    ).binding
    expect(connected.workerId).toBe(`${team}:${worker}`)
    const afterConnect = await api('GET', '/api/v1/git-deploy/installations')
    const listedAfterConnect = (
      afterConnect.body.data as never as {
        installations: (Record<string, unknown> & { installationId: string })[]
      }
    ).installations.find((row) => row.installationId === installationId)
    expect(listedAfterConnect).toMatchObject({ status: 'ACTIVE', bindings: 1 })

    const got = await api('GET', `${scoped}/binding`)
    expect(got.status).toBe(200)
    expect(
      (got.body.data as never as { binding: { repository: string; rootDirectory: string } }).binding
    ).toMatchObject({ repository: 'OpenFlare-Test/console-e2e', rootDirectory: 'apps/worker' })

    const update = await api('PUT', `${scoped}/binding`, {
      installationId,
      repository: 'OpenFlare-Test/console-e2e',
      branch: 'main',
      rootDirectory: '.',
      installCommand: null,
      buildCommand: 'pnpm build:worker',
      status: 'ACTIVE',
    })
    expect(update.status).toBe(200)
    expect(
      (
        update.body.data as never as {
          binding: { rootDirectory: string; installCommand: string | null; buildCommand: string }
        }
      ).binding
    ).toMatchObject({ rootDirectory: '.', installCommand: null, buildCommand: 'pnpm build:worker' })

    const deploymentId = `gd${Math.random().toString(16).slice(2).padEnd(24, '0').slice(0, 24)}`
    const commitSha = 'a'.repeat(40)
    await pool.query(
      `insert into plane_git_deployments
         (deployment_id, binding_id, delivery_id, installation_id, team_id, cell_id,
          worker_id, worker_name, repo_owner, repo_name, branch, ref, commit_sha,
          root_directory, install_command, build_command, status, error_code,
          error_message, created_at, claimed_at, finished_at, updated_at)
       values
         ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'FAILED','BUILD_FAILED',
          'pnpm build exited 1', now() - interval '3 minutes', now() - interval '2 minutes',
          now() - interval '1 minute', now() - interval '1 minute')`,
      [
        deploymentId,
        connected.bindingId,
        `delivery-${deploymentId}`,
        installationId,
        team,
        cell,
        connected.workerId,
        worker,
        'OpenFlare-Test',
        'console-e2e',
        'main',
        'refs/heads/main',
        commitSha,
        '.',
        null,
        'pnpm build:worker',
      ]
    )
    const jobs = await api('GET', `${scoped}/jobs?limit=1`)
    expect(jobs.status).toBe(200)
    const latest = (jobs.body.data as never as { jobs: Record<string, unknown>[] }).jobs[0]
    expect(latest).toMatchObject({
      deploymentId,
      status: 'FAILED',
      commitSha,
      errorCode: 'BUILD_FAILED',
      errorMessage: 'pnpm build exited 1',
      repository: 'OpenFlare-Test/console-e2e',
    })
    expect(latest?.createdAt).toBeTruthy()
    expect(latest?.claimedAt).toBeTruthy()
    expect(latest?.finishedAt).toBeTruthy()

    const disconnect = await api('PUT', `${scoped}/binding`, {
      installationId,
      repository: 'OpenFlare-Test/console-e2e',
      branch: 'main',
      rootDirectory: '.',
      installCommand: null,
      buildCommand: 'pnpm build:worker',
      status: 'DISABLED',
    })
    expect(disconnect.status).toBe(200)
    expect((disconnect.body.data as never as { binding: { status: string } }).binding.status).toBe(
      'DISABLED'
    )
    const reconnect = await api('PUT', `${scoped}/binding`, {
      installationId,
      repository: 'OpenFlare-Test/console-e2e',
      branch: 'main',
      rootDirectory: '.',
      installCommand: null,
      buildCommand: 'pnpm build:worker',
    })
    expect(reconnect.status).toBe(200)
    expect((reconnect.body.data as never as { binding: { status: string } }).binding.status).toBe(
      'ACTIVE'
    )

    expect(
      (await api('DELETE', `/api/v1/cells/${cell}/teams/${team}/workers/${worker}`)).status
    ).toBe(200)
  })

  /* Operator actions: the exact calls the Redeploy and Cancel buttons make.
   * Redeploy is typed-409/404 until a commit exists for the binding; cancel
   * is immediate for queued jobs and a request marker for executing ones. */
  it('drives git redeploy and cancel operator actions through the proxy', async () => {
    const worker = `bo-${suffix}`
    const installationId = String(100_000_000 + Math.floor(Math.random() * 800_000_000))
    expect(
      (
        await api('POST', `/api/v1/cells/${cell}/workers`, {
          teamId: team,
          name: worker,
        })
      ).status
    ).toBe(201)
    const scoped = `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/git-deploy`

    // redeploy without a binding is the typed 404 the settings page shows inline
    const noBinding = await api('POST', `${scoped}/redeploy`, {})
    expect(noBinding.status).toBe(404)
    expect(noBinding.body.error?.message).toBe('Git repository binding not found')

    expect(
      (
        await api('PUT', `/api/v1/git-deploy/installations/${installationId}`, {
          appId: '123456',
          accountLogin: 'openflare-console-e2e',
          accountType: 'Organization',
          privateKeySecretRef: 'file:/run/secrets/github_app_private_key',
          webhookSecretRef: 'file:/run/secrets/github_webhook_secret',
        })
      ).status
    ).toBe(201)
    const connect = await api('PUT', `${scoped}/binding`, {
      installationId,
      repository: 'OpenFlare-Test/operator-e2e',
      branch: 'main',
      rootDirectory: '.',
    })
    expect(connect.status).toBe(201)
    const bindingId = (connect.body.data as never as { binding: { bindingId: string } }).binding
      .bindingId

    // a fresh binding has no known commit: typed 409, and the binding
    // projection exposes no latestCommitSha (the console hides Redeploy)
    const noCommit = await api('POST', `${scoped}/redeploy`, {})
    expect(noCommit.status).toBe(409)
    expect(noCommit.body.error?.message).toBe(
      'No known commit is available for the current git binding'
    )
    const emptyBinding = await api('GET', `${scoped}/binding`)
    expect(
      (emptyBinding.body.data as never as { binding: { latestCommitSha?: string | null } }).binding
        .latestCommitSha ?? null
    ).toBeNull()

    // one terminal deployment gives the binding a known commit
    const sourceId = `gd${Math.random().toString(16).slice(2).padEnd(24, '0').slice(0, 24)}`
    await pool.query(
      `insert into plane_git_deployments
         (deployment_id, binding_id, delivery_id, installation_id, team_id, cell_id,
          worker_id, worker_name, repo_owner, repo_name, branch, ref, commit_sha,
          root_directory, status, finished_at, created_at, updated_at)
       values
         ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'.','FAILED', now(), now(), now())`,
      [
        sourceId,
        bindingId,
        `delivery-${sourceId}`,
        installationId,
        team,
        cell,
        `${team}:${worker}`,
        worker,
        'OpenFlare-Test',
        'operator-e2e',
        'main',
        'refs/heads/main',
        'c'.repeat(40),
      ]
    )
    const projected = await api('GET', `${scoped}/binding`)
    const projectedBinding = (
      projected.body.data as never as {
        binding: { latestCommitSha?: string | null; latestDeploymentId?: string | null }
      }
    ).binding
    expect(projectedBinding.latestCommitSha).toBe('c'.repeat(40))
    expect(projectedBinding.latestDeploymentId).toBe(sourceId)

    // redeploy queues a fresh job for the same commit — 201 with superseded ids
    const redeployed = await api('POST', `${scoped}/redeploy`, {})
    expect(redeployed.status).toBe(201)
    const firstJob = redeployed.body.data as never as {
      job: { deploymentId: string; status: string; commitSha: string; cancelRequestedAt: unknown }
      supersededDeploymentIds: string[]
    }
    expect(firstJob.job.status).toBe('QUEUED')
    expect(firstJob.job.commitSha).toBe('c'.repeat(40))
    expect(firstJob.job.deploymentId).not.toBe(sourceId)
    expect(firstJob.supersededDeploymentIds).toEqual([])
    expect(firstJob.job).toHaveProperty('leaseExpiresAt')
    expect(firstJob.job).toHaveProperty('heartbeatAt')
    expect(firstJob.job).toHaveProperty('cancelRequestedAt')

    // a second redeploy supersedes the still-queued first one atomically
    const second = await api('POST', `${scoped}/redeploy`, {})
    expect(second.status).toBe(201)
    const secondJob = second.body.data as never as {
      job: { deploymentId: string }
      supersededDeploymentIds: string[]
    }
    expect(secondJob.supersededDeploymentIds).toEqual([firstJob.job.deploymentId])
    const supersededList = await api('GET', `${scoped}/jobs?limit=10`)
    const rows = (supersededList.body.data as never as { jobs: Record<string, unknown>[] }).jobs
    expect(rows.find((row) => row.deploymentId === firstJob.job.deploymentId)?.status).toBe(
      'SUPERSEDED'
    )

    // canceling a queued job is immediate: 200 CANCELED, terminally immutable
    const canceled = await api('POST', `${scoped}/jobs/${secondJob.job.deploymentId}/cancel`, {})
    expect(canceled.status).toBe(200)
    const canceledData = canceled.body.data as never as {
      outcome: string
      job: { status: string; finishedAt: string | null }
    }
    expect(canceledData.outcome).toBe('CANCELED')
    expect(canceledData.job.status).toBe('CANCELED')
    expect(canceledData.job.finishedAt).not.toBeNull()
    const repeated = await api('POST', `${scoped}/jobs/${secondJob.job.deploymentId}/cancel`, {})
    expect(repeated.status).toBe(409)
    expect(repeated.body.error?.message).toBe('cannot cancel deployment in terminal state CANCELED')
    const unknownJob = await api('POST', `${scoped}/jobs/gd${'0'.repeat(24)}/cancel`, {})
    expect(unknownJob.status).toBe(404)
    expect(unknownJob.body.error?.message).toBe('Git deployment not found')

    // an executing job is only marked: 202 CANCEL_REQUESTED, status unchanged
    const executingId = `gd${Math.random().toString(16).slice(2).padEnd(24, '0').slice(0, 24)}`
    await pool.query(
      `insert into plane_git_deployments
         (deployment_id, binding_id, delivery_id, installation_id, team_id, cell_id,
          worker_id, worker_name, repo_owner, repo_name, branch, ref, commit_sha,
          root_directory, status, runner_id, claimed_at, heartbeat_at, lease_expires_at,
          attempt_count, created_at, updated_at)
       values
         ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'.','CLONING','runner-e2e',
          now(), now(), now() + interval '10 minutes', 1, now(), now())`,
      [
        executingId,
        bindingId,
        `delivery-${executingId}`,
        installationId,
        team,
        cell,
        `${team}:${worker}`,
        worker,
        'OpenFlare-Test',
        'operator-e2e',
        'main',
        'refs/heads/main',
        'd'.repeat(40),
      ]
    )
    const cancelExecuting = await api('POST', `${scoped}/jobs/${executingId}/cancel`, {})
    expect(cancelExecuting.status).toBe(202)
    const requested = cancelExecuting.body.data as never as {
      outcome: string
      job: { status: string; cancelRequestedAt: string | null; finishedAt: string | null }
    }
    expect(requested.outcome).toBe('CANCEL_REQUESTED')
    expect(requested.job.status).toBe('CLONING')
    expect(requested.job.cancelRequestedAt).not.toBeNull()
    expect(requested.job.finishedAt).toBeNull()
    // the request is idempotent — a second cancel is still a 202, not an error
    const reRequested = await api('POST', `${scoped}/jobs/${executingId}/cancel`, {})
    expect(reRequested.status).toBe(202)

    // a disabled binding rejects redeploy with the typed 409 shown inline
    await api('PUT', `${scoped}/binding`, {
      installationId,
      repository: 'OpenFlare-Test/operator-e2e',
      branch: 'main',
      rootDirectory: '.',
      status: 'DISABLED',
    })
    const disabled = await api('POST', `${scoped}/redeploy`, {})
    expect(disabled.status).toBe(409)
    expect(disabled.body.error?.message).toBe('Git repository binding is disabled')

    expect(
      (await api('DELETE', `/api/v1/cells/${cell}/teams/${team}/workers/${worker}`)).status
    ).toBe(200)
  })

  it('drives d1 + kv + r2 + queue + hyperdrive creation through the proxy', async () => {
    const resources: [string, string, unknown][] = [
      [`/api/v1/cells/${cell}/d1/databases`, 'd1', { teamId: team, name: 'e2e-db' }],
      [`/api/v1/cells/${cell}/kv/namespaces`, 'kv', { teamId: team, title: 'e2e-ns' }],
      [`/api/v1/cells/${cell}/r2/buckets`, 'r2', { teamId: team, bucketName: 'e2e-bucket' }],
      [`/api/v1/cells/${cell}/queues`, 'queue', { teamId: team, name: 'e2e-queue' }],
      [
        `/api/v1/cells/${cell}/hyperdrive`,
        'hyperdrive',
        { teamId: team, name: 'e2e-hd', origin: 'postgres://db.example.com/db' },
      ],
    ]
    for (const [path, label, body] of resources) {
      const r = await api('POST', path, body)
      expect(r.status, `${label} create: ${JSON.stringify(r.body)}`).toBe(201)
    }
    await mkdir(join(process.cwd(), '../../contract/fixtures/console'), { recursive: true })
    for (const [path, label] of resources.map(([path, label]) => [path, label] as const)) {
      const list = await api('GET', `${path}?teamId=${team}`)
      expect(list.status, `${label} recorded list`).toBe(200)
      await writeFile(
        join(process.cwd(), `../../contract/fixtures/console/${label}-list.recorded.v1.json`),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            operation: `GET ${path}?teamId=...`,
            source: 'real Plane through real Console authenticated proxy',
            recordedAt: new Date().toISOString(),
            redaction:
              'test fixture identifiers are synthetic e2e values; secrets are absent by contract',
            response: { status: list.status, body: list.body },
          },
          null,
          2
        )}
`
      )
    }
  })

  it('validates and records the real queue list response consumed by the Console', async () => {
    const response = await api('GET', `/api/v1/cells/${cell}/queues?teamId=${team}`)
    expect(response.status).toBe(200)
    const queues = (response.body.data as never as { queues: Record<string, unknown>[] }).queues
    const queue = queues.find((item) => item.name === 'e2e-queue')
    expect(queue).toBeTruthy()
    const expectedShape: Record<string, readonly string[]> = {
      queue_id: ['string'],
      team_id: ['string'],
      cluster_id: ['string'],
      name: ['string'],
      delivery_delay_seconds: ['number', 'null'],
      http_pull: ['boolean'],
      http_max_retries: ['number'],
      http_dead_letter_queue: ['string', 'null'],
      http_dead_letter_queue_id: ['string', 'null'],
      created_at: ['string'],
    }
    const validateShape = (value: Record<string, unknown>) => {
      const problems: string[] = []
      for (const [key, types] of Object.entries(expectedShape)) {
        const actual = value[key] === null ? 'null' : typeof value[key]
        if (!types.includes(actual))
          problems.push(`${key}: expected ${types.join('|')}, got ${actual}`)
      }
      return problems
    }
    expect(validateShape(queue!)).toEqual([])
    const mutated = { ...queue!, http_pull: undefined }
    expect(validateShape(mutated).some((problem) => problem.startsWith('http_pull:'))).toBe(true)
    const report = {
      schemaVersion: 1,
      mechanism: 'H-console-recorded-response-pilot',
      generatedAt: new Date().toISOString(),
      operation: 'GET /api/v1/cells/{cellId}/queues?teamId=...',
      source: 'real Plane through the real Console authenticated proxy',
      redacted: true,
      shape: expectedShape,
      observedKeys: Object.keys(queue!).sort(),
    }
    await mkdir(join(process.cwd(), '../../contract/reports'), { recursive: true })
    await writeFile(
      join(process.cwd(), '../../contract/reports/console-recorded-responses.json'),
      `${JSON.stringify(report, null, 2)}\n`
    )
    await mkdir(join(process.cwd(), '../../contract/fixtures/console'), { recursive: true })
    await writeFile(
      join(process.cwd(), '../../contract/fixtures/console/queue-list.recorded.v1.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          operation: 'GET /api/v1/cells/{cellId}/queues?teamId=...',
          source: 'real Plane through real Console authenticated proxy',
          recordedAt: new Date().toISOString(),
          redaction:
            'test fixture identifiers are synthetic e2e values; secrets are absent by contract',
          response: { status: response.status, body: response.body },
        },
        null,
        2
      )}
`
    )
  })

  /* Hostname visibility slice: every request below is the exact operation a
   * console button performs — the worker detail aggregate the settings page
   * renders, the attach/detach mutations of the hostnames section, and the
   * create-time conflict the Create dialog surfaces inline. */
  it('exposes managed hostnames and hostname conflict errors through the proxy', async () => {
    const wpath = (name: string) =>
      `/api/v1/cells/${cell}/teams/${team}/workers/${encodeURIComponent(name)}`

    // creation auto-attaches the canonical MANAGED hostname
    expect(
      (await api('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name: 'e2e-hosts' }))
        .status
    ).toBe(201)
    const detail = await api('GET', wpath('e2e-hosts'))
    expect(detail.status).toBe(200)
    const hostnames = (
      detail.body.data as never as {
        hostnames: { hostname: string; status: string; kind: string }[]
      }
    ).hostnames
    expect(hostnames).toContainEqual({
      hostname: 'e2e-hosts.workers.example.com',
      status: 'VERIFIED',
      kind: 'MANAGED',
    })

    // attach — same path as the Attach button
    const attach = await api('POST', `${wpath('e2e-hosts')}/hostnames`, {
      hostname: 'extra.example.com',
    })
    expect(attach.status).toBe(201)
    const ownerChallenge = (
      attach.body.data as never as { verification: { name: string; value: string } }
    ).verification
    expect(
      (await api('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name: 'e2e-other' }))
        .status
    ).toBe(201)
    const claimRow = async () =>
      (
        await pool.query(
          'select worker_id, status, verification_token from plane_hostnames where hostname=$1',
          ['extra.example.com']
        )
      ).rows

    // a pending claim does not block: another worker gets its own TXT
    // challenge, and the pending claim holder's row is untouched
    const squatted = await claimRow()
    expect(squatted).toEqual([
      {
        worker_id: `${team}:e2e-hosts`,
        status: 'PENDING',
        verification_token: ownerChallenge.value,
      },
    ])
    const challenger = await api('POST', `${wpath('e2e-other')}/hostnames`, {
      hostname: 'extra.example.com',
    })
    expect(challenger.status).toBe(201)
    const challenge = challenger.body.data as never as {
      status: string
      preemption?: boolean
      verification: { name: string; value: string }
    }
    expect(challenge.status).toBe('PENDING')
    expect(challenge.preemption).toBe(true)
    expect(challenge.verification.name).toBe(ownerChallenge.name)
    expect(challenge.verification.value).not.toBe(ownerChallenge.value)
    expect(await claimRow()).toEqual(squatted)
    const challengerDetail = await api('GET', wpath('e2e-other'))
    expect(
      (
        challengerDetail.body.data as never as {
          hostnames: {
            hostname: string
            status: string
            verificationToken?: string
            preemption?: boolean
          }[]
        }
      ).hostnames.find((h) => h.hostname === 'extra.example.com')
    ).toMatchObject({
      status: 'PENDING',
      verificationToken: challenge.verification.value,
      preemption: true,
    })

    // once the claim holder proves DNS control (the Verify button), attaching
    // the same name to another worker conflicts with a readable message
    txt.set(ownerChallenge.name, [[ownerChallenge.value]])
    expect(
      (await api('POST', `${wpath('e2e-hosts')}/hostnames/extra.example.com/verify`)).status
    ).toBe(200)
    const conflict = await api('POST', `${wpath('e2e-other')}/hostnames`, {
      hostname: 'extra.example.com',
    })
    expect(conflict.status).toBe(409)
    expect(conflict.body.error?.message).toBe(
      `Hostname already claimed by worker '${team}:e2e-hosts'`
    )

    // invalid hostnames are rejected with a 400 the settings page echoes inline
    const invalid = await api('POST', `${wpath('e2e-other')}/hostnames`, {
      hostname: 'not a hostname',
    })
    expect(invalid.status).toBe(400)
    expect(invalid.body.error?.message).toBeTruthy()

    // a custom claim blocks the managed hostname of a future worker — the
    // create-time conflict the Create dialog surfaces instead of a generic guess
    const preclaim = await api('POST', `${wpath('e2e-other')}/hostnames`, {
      hostname: 'e2e-blocked.workers.example.com',
    })
    expect(preclaim.status).toBe(201)
    const blocked = await api('POST', `/api/v1/cells/${cell}/workers`, {
      teamId: team,
      name: 'e2e-blocked',
    })
    expect(blocked.status).toBe(409)
    expect(blocked.body.error?.message).toBe(
      `Hostname already claimed by worker '${team}:e2e-other'`
    )

    // detach — same path as the Remove button; deleting twice is a readable 404
    const detach = await api('DELETE', `${wpath('e2e-hosts')}/hostnames/extra.example.com`)
    expect(detach.status).toBe(200)
    const missing = await api('DELETE', `${wpath('e2e-hosts')}/hostnames/extra.example.com`)
    expect(missing.status).toBe(404)
    expect(missing.body.error?.message).toBe('Hostname not found')

    for (const name of ['e2e-hosts', 'e2e-other']) {
      expect((await api('DELETE', wpath(name))).status).toBe(200)
    }
  })
})
