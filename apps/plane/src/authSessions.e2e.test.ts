/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Console sign-in sessions against a real Postgres: sign-in for the admin
 * and for members, `Authorization: Session` resolution to master or member
 * permissions, expiry (absolute and idle), sign-out and revocation taking
 * effect on the next request, the plane-side CSRF re-check, the sign-in
 * rate limit and the audit trail.
 */
import { readFile } from 'node:fs/promises'
import { beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createHash, randomBytes } from 'node:crypto'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import type { BundleStore } from 'openflare-control'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'sessions-admin-token-0123456789abcdef0'
const PASSWORD = 'sessions-console-password-0123456789'
const CELL = 'sessions-cell'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

type Headers = Record<string, string>
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

maybe('console sign-in sessions e2e', () => {
  let app: ReturnType<typeof createApp>
  let pool: Pool
  const suffix = Date.now().toString(36)
  const teamA = `sess-a-${suffix}`.slice(0, 40)
  const teamB = `sess-b-${suffix}`.slice(0, 40)
  const viewer = `sess-viewer-${suffix}`
  let viewerCredential = ''
  const admin: Headers = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }
  const session = (token: string, mutation = false): Headers => ({
    authorization: `Session ${token}`,
    'content-type': 'application/json',
    ...(mutation ? { 'x-openflare-console-request': '1' } : {}),
  })

  async function call(method: string, path: string, headers: Headers, body?: unknown) {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return {
      status: res.status,
      headers: res.headers,
      body: (await res.json().catch(() => null)) as any,
    }
  }

  async function ok(method: string, path: string, body?: unknown): Promise<any> {
    const res = await call(method, path, admin, body)
    expect(res.status, `${method} ${path}: ${JSON.stringify(res.body)}`).toBeLessThan(300)
    return res.body
  }

  async function signIn(login: string, password: string, headers: Headers = {}) {
    return call(
      'POST',
      '/api/v1/auth/sign-in',
      { 'content-type': 'application/json', ...headers },
      { login, password }
    )
  }

  async function token(login: string, password: string): Promise<string> {
    const res = await signIn(login, password)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    return res.body.data.token
  }

  async function auditActions(actorId: string, since: Date): Promise<any[]> {
    const { rows } = await pool.query(
      `select action, outcome, actor_kind, actor_id, details from plane_audit_events
        where actor_id=$1 and occurred_at >= $2 order by id`,
      [actorId, since]
    )
    return rows
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      consolePassword: PASSWORD,
      signing: resolvePlaneSigningKey('sessions-signing-secret-test-00000001'),
      secrets: createSecretsCipher('sessions-secrets-key-test-0000000001'),
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [CELL]
    )
    for (const team of [teamA, teamB])
      await ok('POST', '/api/v1/teams', { teamId: team, name: team })
    await ok('POST', `/api/v1/cells/${CELL}/workers`, { teamId: teamB, name: 'app' })
    const created = await ok('POST', '/api/v1/members', {
      login: viewer,
      teamId: teamA,
      role: 'viewer',
    })
    viewerCredential = created.data.credential
  })

  it('admin sign-in returns a one-time ofs_ token and only its hash is stored', async () => {
    const res = await signIn('admin', PASSWORD, { 'user-agent': 'sessions-e2e' })
    expect(res.status).toBe(201)
    const { token: t, principal, session: s } = res.body.data
    expect(t).toMatch(/^ofs_[0-9a-f]{64}$/)
    expect(principal).toEqual({ kind: 'admin', login: 'admin' })
    expect(s).toMatchObject({ current: true, aal: 1, userAgent: 'sessions-e2e' })
    const { rows } = await pool.query(
      'select id_hash, aal, expires_at, idle_expires_at from plane_console_sessions where id_hash=$1',
      [sha256(t)]
    )
    expect(rows).toHaveLength(1)
    expect(s.id).toBe(rows[0].id_hash.slice(0, 16))
    const absolute = new Date(rows[0].expires_at).getTime() - Date.now()
    const idle = new Date(rows[0].idle_expires_at).getTime() - Date.now()
    expect(absolute).toBeGreaterThan(6.9 * 24 * 3600_000)
    expect(idle).toBeGreaterThan(11.9 * 3600_000)
    expect(idle).toBeLessThan(12.1 * 3600_000)
    const { rows: leaked } = await pool.query(
      'select 1 from plane_console_sessions where id_hash=$1',
      [t]
    )
    expect(leaked).toHaveLength(0)
  })

  it('an admin session holds master permissions (master-only routes, CLI approval)', async () => {
    const t = await token('admin', PASSWORD)
    const who = await call('GET', '/api/v1/auth/session', session(t))
    expect(who.status).toBe(200)
    expect(who.body.data.principal).toEqual({ kind: 'admin', login: 'admin' })
    expect(who.body.data.aal).toBe(1)
    expect(who.body.data.session.current).toBe(true)
    expect((await call('GET', '/api/v1/api-keys', session(t))).status).toBe(200)
    expect((await call('GET', '/api/v1/audit-events', session(t))).status).toBe(200)
    const approve = await call('POST', '/api/v1/cli-auth/approve', session(t, true), {
      challenge: randomBytes(32).toString('base64url'),
      label: 'sessions e2e',
    })
    expect(approve.status, JSON.stringify(approve.body)).toBe(200)
  })

  it('an admin session passes the master-only credential gate; a member session does not', async () => {
    const tokens = `/api/v1/cells/${CELL}/teams/${teamB}/workers/app/api-tokens`
    const expiresAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString()
    const body = { label: 'session-issued', scopes: ['logs:read'], expiresAt }
    const t = await token('admin', PASSWORD)
    expect((await call('GET', tokens, session(t))).status).toBe(200)
    const minted = await call('POST', tokens, session(t, true), body)
    expect(minted.status, JSON.stringify(minted.body)).toBe(201)
    const m = await token(viewer, viewerCredential)
    expect((await call('GET', tokens, session(m))).status).toBe(403)
    expect((await call('POST', tokens, session(m, true), body)).status).toBe(403)
  })

  it('a member session holds exactly the member permissions', async () => {
    const t = await token(viewer, viewerCredential)
    const who = await call('GET', '/api/v1/auth/session', session(t))
    expect(who.body.data.principal).toEqual({ kind: 'member', login: viewer })
    const identity = await call('GET', '/api/v1/identity', session(t))
    expect(identity.status).toBe(200)
    expect((await call('GET', '/api/v1/api-keys', session(t))).status).toBe(403)
    expect((await call('GET', '/api/v1/audit-events', session(t))).status).toBe(403)
    expect((await call('POST', '/api/v1/members', session(t, true), {})).status).toBe(403)
    const otherTeam = await call(
      'GET',
      `/api/v1/cells/${CELL}/teams/${teamB}/workers/app/secrets`,
      session(t)
    )
    expect(otherTeam.status).toBe(403)
    const approve = await call('POST', '/api/v1/cli-auth/approve', session(t, true), {
      challenge: randomBytes(32).toString('base64url'),
      label: 'member',
    })
    expect(approve.status).toBe(403)
  })

  it('wrong, unknown and malformed credentials fail without leaking which part was wrong', async () => {
    const since = new Date(Date.now() - 1000)
    const wrongAdmin = await signIn('admin', 'not-the-password')
    expect(wrongAdmin.status).toBe(401)
    expect(wrongAdmin.body.error.code).toBe('OF_SIGN_IN_FAILED')
    const wrongLogin = await signIn(`${viewer}-x`, viewerCredential)
    expect(wrongLogin.status).toBe(401)
    expect(wrongLogin.body.error.code).toBe('OF_SIGN_IN_FAILED')
    const extra = await call(
      'POST',
      '/api/v1/auth/sign-in',
      { 'content-type': 'application/json' },
      { login: 'admin', password: PASSWORD, remember: true }
    )
    expect(extra.status).toBe(400)
    const events = await auditActions('master', since)
    const failed = events.filter((e) => e.action === 'auth.sign_in_failed')
    expect(failed.length).toBeGreaterThanOrEqual(1)
    expect(failed[0]).toMatchObject({ outcome: 'failed', actor_kind: 'admin' })
    expect(JSON.stringify(failed)).not.toContain('not-the-password')
    // No generic auth.failed row is added for the same request.
    const { rows } = await pool.query(
      `select count(*)::int as n from plane_audit_events
        where action='auth.failed' and details->>'route' = '/api/v1/auth/sign-in' and occurred_at >= $1`,
      [since]
    )
    expect(rows[0].n).toBe(0)
  })

  it('records sign-in, sign-out and revocation in the audit log', async () => {
    const since = new Date(Date.now() - 1000)
    const t = await token(viewer, viewerCredential)
    const other = await token(viewer, viewerCredential)
    const list = await call('GET', '/api/v1/auth/sessions', session(t))
    const otherId = list.body.data.find(
      (s: any) => !s.current && s.id === sha256(other).slice(0, 16)
    )
    expect(otherId).toBeTruthy()
    expect(
      (await call('DELETE', `/api/v1/auth/sessions/${otherId.id}`, session(t, true))).status
    ).toBe(200)
    expect((await call('POST', '/api/v1/auth/sign-out', session(t, true))).status).toBe(200)
    const actions = (await auditActions(viewer, since)).map((e) => e.action)
    expect(actions).toEqual(
      expect.arrayContaining(['auth.sign_in', 'auth.session.revoked', 'auth.sign_out'])
    )
  })

  it('sign-out and revocation take effect on the very next request', async () => {
    const t = await token('admin', PASSWORD)
    expect((await call('GET', '/api/v1/auth/session', session(t))).status).toBe(200)
    expect((await call('POST', '/api/v1/auth/sign-out', session(t, true))).status).toBe(200)
    const after = await call('GET', '/api/v1/auth/session', session(t))
    expect(after.status).toBe(401)
    expect(after.body.error.code).toBe('OF_SESSION_INVALID')

    const keep = await token('admin', PASSWORD)
    const drop = await token('admin', PASSWORD)
    const dropId = sha256(drop).slice(0, 16)
    expect(
      (await call('DELETE', `/api/v1/auth/sessions/${dropId}`, session(keep, true))).status
    ).toBe(200)
    expect((await call('GET', '/api/v1/auth/session', session(drop))).status).toBe(401)
    expect(
      (await call('DELETE', `/api/v1/auth/sessions/${dropId}`, session(keep, true))).status
    ).toBe(404)

    const third = await token('admin', PASSWORD)
    const revoked = await call('POST', '/api/v1/auth/sessions/revoke-others', session(keep, true))
    expect(revoked.status).toBe(200)
    expect(revoked.body.data.revoked).toBeGreaterThanOrEqual(1)
    expect((await call('GET', '/api/v1/auth/session', session(third))).status).toBe(401)
    expect((await call('GET', '/api/v1/auth/session', session(keep))).status).toBe(200)
  })

  it('a member cannot see or revoke another principal’s sessions', async () => {
    const adminToken = await token('admin', PASSWORD)
    const memberToken = await token(viewer, viewerCredential)
    const mine = await call('GET', '/api/v1/auth/sessions', session(memberToken))
    expect(mine.body.data.every((s: any) => s.id !== sha256(adminToken).slice(0, 16))).toBe(true)
    const attempt = await call(
      'DELETE',
      `/api/v1/auth/sessions/${sha256(adminToken).slice(0, 16)}`,
      session(memberToken, true)
    )
    expect(attempt.status).toBe(404)
    expect((await call('GET', '/api/v1/auth/session', session(adminToken))).status).toBe(200)
  })

  it('expired, idle-expired, revoked and unknown sessions are a 401', async () => {
    const absolute = await token('admin', PASSWORD)
    await pool.query(
      `update plane_console_sessions set expires_at=now() - interval '1 second' where id_hash=$1`,
      [sha256(absolute)]
    )
    expect((await call('GET', '/api/v1/auth/session', session(absolute))).status).toBe(401)

    const idle = await token('admin', PASSWORD)
    await pool.query(
      `update plane_console_sessions set idle_expires_at=now() - interval '1 second' where id_hash=$1`,
      [sha256(idle)]
    )
    expect((await call('GET', '/api/v1/auth/session', session(idle))).status).toBe(401)

    const revoked = await token('admin', PASSWORD)
    await pool.query('update plane_console_sessions set revoked_at=now() where id_hash=$1', [
      sha256(revoked),
    ])
    expect((await call('GET', '/api/v1/auth/session', session(revoked))).status).toBe(401)

    expect(
      (await call('GET', '/api/v1/auth/session', session('ofs_' + '0'.repeat(64)))).status
    ).toBe(401)
    expect((await call('GET', '/api/v1/auth/session', session('garbage'))).status).toBe(401)
  })

  it('slides the idle deadline forward at most once a minute', async () => {
    const t = await token('admin', PASSWORD)
    const read = async () =>
      (
        await pool.query(
          'select last_seen_at, idle_expires_at from plane_console_sessions where id_hash=$1',
          [sha256(t)]
        )
      ).rows[0]
    const before = await read()
    await call('GET', '/api/v1/auth/session', session(t))
    expect((await read()).last_seen_at).toEqual(before.last_seen_at)
    await pool.query(
      `update plane_console_sessions
          set last_seen_at=now() - interval '2 minutes', idle_expires_at=now() + interval '1 minute'
        where id_hash=$1`,
      [sha256(t)]
    )
    await call('GET', '/api/v1/auth/session', session(t))
    const after = await read()
    expect(new Date(after.idle_expires_at).getTime() - Date.now()).toBeGreaterThan(11 * 3600_000)
  })

  it('session mutations without the console request header are refused (CSRF)', async () => {
    const t = await token('admin', PASSWORD)
    const res = await call('POST', '/api/v1/auth/sessions/revoke-others', session(t))
    expect(res.status).toBe(403)
    const created = await call('POST', '/api/v1/teams', session(t), {
      teamId: `csrf-${suffix}`.slice(0, 40),
      name: 'csrf',
    })
    expect(created.status).toBe(403)
    expect((await call('GET', '/api/v1/teams', session(t))).status).toBe(200)
  })

  it('rotating or revoking a member credential ends that member’s sessions', async () => {
    const login = `sess-rot-${suffix}`
    const created = await ok('POST', '/api/v1/members', { login, teamId: teamA, role: 'viewer' })
    const t = await token(login, created.data.credential)
    expect((await call('GET', '/api/v1/identity', session(t))).status).toBe(200)
    await ok('POST', `/api/v1/members/${login}/rotate`)
    expect((await call('GET', '/api/v1/identity', session(t))).status).toBe(401)
    const rotated = await call('GET', `/api/v1/members`, admin)
    expect(rotated.status).toBe(200)
  })

  it('API keys and worker tokens cannot use the session endpoints', async () => {
    const key = await ok('POST', '/api/v1/api-keys', { label: 'sessions', scopes: ['*'] })
    const bearer = { authorization: `Bearer ${key.data.key.token}` }
    expect((await call('GET', '/api/v1/auth/sessions', bearer)).status).toBe(403)
    expect((await call('GET', '/api/v1/auth/session', bearer)).status).toBe(403)
  })

  it('master token callers can list and revoke admin sessions', async () => {
    const t = await token('admin', PASSWORD)
    const who = await call('GET', '/api/v1/auth/session', admin)
    expect(who.body.data).toMatchObject({ principal: { kind: 'admin' }, session: null })
    const list = await call('GET', '/api/v1/auth/sessions', admin)
    expect(list.body.data.some((s: any) => s.id === sha256(t).slice(0, 16))).toBe(true)
    expect((await call('POST', '/api/v1/auth/sign-out', admin)).status).toBe(400)
  })

  it('honors the relayed client address only next to the master token', async () => {
    const relayed = await signIn('admin', PASSWORD, {
      authorization: `Bearer ${ADMIN}`,
      'x-openflare-client-ip': '203.0.113.7',
    })
    expect(relayed.body.data.session.ip).toBe('203.0.113.7')
    const spoofed = await signIn('admin', PASSWORD, { 'x-openflare-client-ip': '203.0.113.8' })
    expect(spoofed.body.data.session.ip).not.toBe('203.0.113.8')
  })

  it('rate-limits failures per login: 5 failures, then 429 with Retry-After', async () => {
    const login = `sess-limit-${suffix}`
    const created = await ok('POST', '/api/v1/members', { login, teamId: teamA, role: 'viewer' })
    for (let i = 0; i < 4; i++) {
      expect((await signIn(login, 'ofm_' + '0'.repeat(64))).status).toBe(401)
    }
    const fifth = await signIn(login, 'ofm_' + '0'.repeat(64))
    expect(fifth.status).toBe(429)
    expect(fifth.body.error.code).toBe('OF_SIGN_IN_RATE_LIMITED')
    expect(Number(fifth.headers.get('retry-after'))).toBeGreaterThan(0)
    // Locked even for the right credential.
    const correct = await signIn(login, created.data.credential)
    expect(correct.status).toBe(429)
    expect(Number(correct.headers.get('retry-after'))).toBeGreaterThan(0)
    // Other logins are unaffected (no client address is known here).
    expect((await signIn(viewer, viewerCredential)).status).toBe(201)
  })

  it('rate-limits failures per relayed client address across logins', async () => {
    const relay = { authorization: `Bearer ${ADMIN}`, 'x-openflare-client-ip': '198.51.100.9' }
    for (let i = 0; i < 4; i++) {
      expect((await signIn(`nobody-${i}-${suffix}`, 'x', relay)).status).toBe(401)
    }
    expect((await signIn(`nobody-4-${suffix}`, 'x', relay)).status).toBe(429)
    expect((await signIn(viewer, viewerCredential, relay)).status).toBe(429)
    expect((await signIn(viewer, viewerCredential)).status).toBe(201)
  })

  it('a member session dies when its credential changes, even without a revoke', async () => {
    const login = `sess-race-${suffix}`
    const created = await ok('POST', '/api/v1/members', { login, teamId: teamA, role: 'viewer' })
    const t = await token(login, created.data.credential)
    const { rows } = await pool.query(
      'select credential_fingerprint from plane_console_sessions where id_hash=$1',
      [sha256(t)]
    )
    expect(rows[0].credential_fingerprint).toBe(sha256(created.data.credential))
    expect((await call('GET', '/api/v1/identity', session(t))).status).toBe(200)
    // The rotation committed between sign-in's credential check and its
    // insert: the row carries the old fingerprint and revoke missed it.
    await pool.query('update plane_members set credential_hash=$2 where login=$1', [
      login,
      sha256('ofm_' + randomBytes(32).toString('hex')),
    ])
    expect((await call('GET', '/api/v1/identity', session(t))).status).toBe(401)
    // Rows without a fingerprint (opened before it existed) are dead too.
    const fresh = await call('POST', `/api/v1/members/${login}/rotate`, admin)
    const t2 = await token(login, fresh.body.data.credential)
    await pool.query(
      'update plane_console_sessions set credential_fingerprint=null where id_hash=$1',
      [sha256(t2)]
    )
    expect((await call('GET', '/api/v1/identity', session(t2))).status).toBe(401)
  })

  it('changing the console password (or admin token) ends admin sessions', async () => {
    const make = (consolePassword: string, adminToken = ADMIN) =>
      createApp({
        store: createPlaneStore(pool),
        pool,
        adminToken,
        consolePassword,
        signing: resolvePlaneSigningKey('sessions-signing-secret-test-00000001'),
        secrets: createSecretsCipher('sessions-secrets-key-test-0000000001'),
        bundleStore: new NoBundles(),
        metrics: testMetricsStore(),
      })
    const t = await token('admin', PASSWORD)
    const { rows } = await pool.query(
      'select credential_fingerprint from plane_console_sessions where id_hash=$1',
      [sha256(t)]
    )
    expect(rows[0].credential_fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(rows[0].credential_fingerprint).not.toContain(PASSWORD)
    const probe = (target: ReturnType<typeof createApp>, bearer: string) =>
      target.request('/api/v1/auth/session', { headers: session(bearer) })
    expect((await probe(app, t)).status).toBe(200)
    const rotated = make('sessions-console-password-rotated-000001')
    expect((await probe(rotated, t)).status).toBe(401)
    expect((await probe(make(PASSWORD, ADMIN + 'x'), t)).status).toBe(401)
    expect((await probe(make(PASSWORD), t)).status).toBe(200)
    const disabled = createApp({
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      signing: resolvePlaneSigningKey('sessions-signing-secret-test-00000001'),
      secrets: createSecretsCipher('sessions-secrets-key-test-0000000001'),
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
    })
    expect((await probe(disabled, t)).status).toBe(401)
  })

  it('sign-in refuses a session or member credential in Authorization', async () => {
    const adminToken = await token('admin', PASSWORD)
    for (const authorization of [
      `Session ${adminToken}`,
      `Bearer ${viewerCredential}`,
      `Basic ${Buffer.from(`admin:${PASSWORD}`).toString('base64')}`,
      'Bearer not-the-admin-token',
    ]) {
      const scheme = authorization.split(' ')[0]
      const res = await call(
        'POST',
        '/api/v1/auth/sign-in',
        { authorization, 'content-type': 'application/json' },
        { login: 'admin', password: PASSWORD }
      )
      expect(res.status, `sign-in ${scheme}`).toBe(403)
      expect(res.body.error.code).toBe('OF_SIGN_IN_AUTHORIZATION_REFUSED')
      expect(res.body.data).toBeNull()
      // A percent-encoded spelling of the same route is refused at the API
      // entry before any credential is evaluated, so it never issues a session.
      const encoded = await call(
        'POST',
        '/api/v1/auth/sign%2Din',
        { authorization, 'content-type': 'application/json' },
        { login: 'admin', password: PASSWORD }
      )
      expect(encoded.status, `sign%2Din ${scheme}`).toBe(400)
      expect(encoded.body.data).toBeNull()
    }
    expect((await signIn('admin', PASSWORD, { authorization: `Bearer ${ADMIN}` })).status).toBe(201)
  })

  it('failures from one address do not lock the same login elsewhere', async () => {
    const login = `sess-pair-${suffix}`
    const created = await ok('POST', '/api/v1/members', { login, teamId: teamA, role: 'viewer' })
    const from = (ip: string) => ({ authorization: `Bearer ${ADMIN}`, 'x-openflare-client-ip': ip })
    for (let i = 0; i < 4; i++)
      expect((await signIn(login, 'ofm_' + '0'.repeat(64), from('203.0.113.21'))).status).toBe(401)
    expect((await signIn(login, 'ofm_' + '0'.repeat(64), from('203.0.113.21'))).status).toBe(429)
    expect((await signIn(login, created.data.credential, from('203.0.113.21'))).status).toBe(429)
    expect((await signIn(login, created.data.credential, from('203.0.113.22'))).status).toBe(201)
  })

  it('groups IPv6 clients by /64', async () => {
    const from = (ip: string) => ({ authorization: `Bearer ${ADMIN}`, 'x-openflare-client-ip': ip })
    for (let i = 0; i < 5; i++)
      await signIn(`v6-nobody-${i}-${suffix}`, 'x', from(`2001:db8:6:1::${i + 1}`))
    expect((await signIn(viewer, viewerCredential, from('2001:db8:6:1:ffff::9'))).status).toBe(429)
    expect((await signIn(viewer, viewerCredential, from('2001:db8:6:2::1'))).status).toBe(201)
  })

  it('caps failures per login across addresses: 50 in an hour lock it everywhere', async () => {
    const login = `sess-global-${suffix}`
    const created = await ok('POST', '/api/v1/members', { login, teamId: teamA, role: 'viewer' })
    const from = (ip: string) => ({ authorization: `Bearer ${ADMIN}`, 'x-openflare-client-ip': ip })
    const statuses: number[] = []
    for (let i = 0; i < 50; i++) {
      // Four failures per address stays under the per-address limit.
      const ip = `198.18.${Math.floor(i / 4)}.1`
      statuses.push((await signIn(login, 'ofm_' + '0'.repeat(64), from(ip))).status)
    }
    expect(statuses.slice(0, 49).every((status) => status === 401)).toBe(true)
    expect(statuses[49]).toBe(429)
    const locked = await signIn(login, created.data.credential, from('198.18.200.1'))
    expect(locked.status).toBe(429)
    expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(14 * 60)
    // Only that login: others still sign in from the same addresses.
    expect((await signIn(viewer, viewerCredential, from('198.18.0.1'))).status).toBe(201)
  })

  it('a member session reaches only the listed auth routes', async () => {
    const t = await token(viewer, viewerCredential)
    expect((await call('GET', '/api/v1/auth/sessions', session(t))).status).toBe(200)
    for (const [method, path] of [
      ['GET', '/api/v1/auth/not-a-route'],
      ['POST', '/api/v1/auth/session'],
      ['GET', '/api/v1/auth/sessions/0123456789abcdef'],
    ] as const) {
      expect((await call(method, path, session(t, true))).status, `${method} ${path}`).toBe(403)
    }
  })
})
