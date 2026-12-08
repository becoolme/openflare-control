/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * TOTP second factor and recovery codes against a real Postgres: enrollment
 * (pending secret, confirm, recovery codes shown once), the restricted aal=1
 * session a password sign-in gets once a factor exists, `POST /auth/verify`
 * raising it to aal=2 under a rotated token, replay and rate limits, Basic
 * credentials refused for a principal with a factor, the master-only member
 * reset, the break-glass admin reset, and the audit/notification trail
 * (which never carries a code or a secret).
 */
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createHash } from 'node:crypto'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import type { BundleStore } from 'openflare-control'
import { testMetricsStore } from './metrics/testing.js'
import { base32Decode, hotp, totpStep } from './mfa/totp.js'
import { breakGlassResetAdmin } from './mfa/breakGlass.js'
import { clearSecondFactors } from './mfa/store.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'mfa-admin-token-0123456789abcdef0123'
const PASSWORD = 'mfa-console-password-0123456789abcd'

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

maybe('TOTP second factor e2e', () => {
  let app: ReturnType<typeof createApp>
  let pool: Pool
  const suffix = Date.now().toString(36)
  const team = `mfa-${suffix}`.slice(0, 40)
  const channel = `mfa-e2e-${suffix}`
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
    const text = await res.text()
    let json: any = null
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
    return { status: res.status, headers: res.headers, body: json, text }
  }

  async function ok(method: string, path: string, body?: unknown): Promise<any> {
    const res = await call(method, path, admin, body)
    expect(res.status, `${method} ${path}: ${res.text}`).toBeLessThan(300)
    return res.body
  }

  async function signIn(login: string, password: string) {
    const res = await call(
      'POST',
      '/api/v1/auth/sign-in',
      { 'content-type': 'application/json' },
      { login, password }
    )
    expect(res.status, res.text).toBe(201)
    return res.body.data as {
      token: string
      aal: number
      secondFactorRequired: boolean
      session: any
    }
  }

  async function newMember(name: string) {
    const login = `mfa-${name}-${suffix}`.slice(0, 60)
    const created = await ok('POST', '/api/v1/members', { login, teamId: team, role: 'viewer' })
    return { login, credential: created.data.credential as string }
  }

  /** The code for the current step. Clears `last_step` first, so each call
   * stands for a code from a later period without waiting 30 seconds. */
  async function freshCode(kind: 'admin' | 'member', login: string, secret: string) {
    await pool.query(
      'update plane_mfa_totp set last_step=null where principal_kind=$1 and login=$2',
      [kind, login]
    )
    return hotp(base32Decode(secret), totpStep(Date.now()))
  }

  async function enroll(token: string) {
    const started = await call('POST', '/api/v1/auth/mfa/totp', session(token, true))
    expect(started.status, started.text).toBe(201)
    const secret = started.body.data.secret as string
    const code = hotp(base32Decode(secret), totpStep(Date.now()))
    const confirmed = await call('POST', '/api/v1/auth/mfa/totp/confirm', session(token, true), {
      code,
    })
    expect(confirmed.status, confirmed.text).toBe(200)
    return { secret, recoveryCodes: confirmed.body.data.recoveryCodes as string[] }
  }

  async function audit(action: string, since: Date, outcome = 'success'): Promise<any[]> {
    const { rows } = await pool.query(
      `select action, outcome, actor_kind, actor_id, resource_kind, resource_id, details
         from plane_audit_events
        where action=$1 and outcome=$3 and occurred_at >= $2 order by id`,
      [action, since, outcome]
    )
    return rows
  }

  async function deliveries(type: string, since: Date): Promise<any[]> {
    const { rows } = await pool.query(
      `select payload from plane_notification_deliveries
        where channel_id=$1 and event_type=$2 and created_at >= $3 order by id`,
      [channel, type, since]
    )
    return rows.map((row) => row.payload)
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      consolePassword: PASSWORD,
      signing: resolvePlaneSigningKey('mfa-signing-secret-test-000000000001'),
      secrets: createSecretsCipher('mfa-secrets-key-test-00000000000001'),
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
    })
    await ok('POST', '/api/v1/teams', { teamId: team, name: team })
    // A global channel subscribed to the second-factor events, so the
    // outbox rows they produce can be inspected.
    await pool.query(
      `insert into plane_notification_channels (channel_id, kind, name, recipients)
       values ($1, 'email', 'mfa e2e', array['ops@example.test'])`,
      [channel]
    )
    await pool.query(
      `insert into plane_notification_subscriptions (channel_id, event_type)
       select $1, unnest(array['auth.mfa.removed','auth.recovery_code.used','auth.mfa.break_glass'])`,
      [channel]
    )
    await clearSecondFactors(pool, 'admin', 'admin')
  })

  afterAll(async () => {
    if (!pool) return
    // Other suites sign the admin in with the password alone.
    await clearSecondFactors(pool, 'admin', 'admin')
    await pool.query('delete from plane_notification_channels where channel_id=$1', [channel])
    await pool.end()
  })

  it('enrolls an authenticator app: pending secret, confirm, ten recovery codes', async () => {
    const since = new Date(Date.now() - 1000)
    const { login, credential } = await newMember('enroll')
    const { token } = await signIn(login, credential)
    const before = await call('GET', '/api/v1/auth/mfa', session(token))
    expect(before.body.data).toEqual({
      totp: { enrolled: false, confirmedAt: null, pendingExpiresAt: null },
      recoveryCodes: { remaining: 0 },
    })
    // A mutation from a session needs the console request header.
    expect((await call('POST', '/api/v1/auth/mfa/totp', session(token))).status).toBe(403)

    const started = await call('POST', '/api/v1/auth/mfa/totp', session(token, true))
    expect(started.status, started.text).toBe(201)
    const { secret, otpauthUri, expiresAt } = started.body.data
    expect(secret).toMatch(/^[A-Z2-7]{32}$/)
    expect(otpauthUri).toBe(
      `otpauth://totp/OpenFlare:${login}?secret=${secret}&issuer=OpenFlare&algorithm=SHA1&digits=6&period=30`
    )
    const ttl = new Date(expiresAt).getTime() - Date.now()
    expect(ttl).toBeGreaterThan(9 * 60_000)
    expect(ttl).toBeLessThanOrEqual(10 * 60_000 + 1000)
    const { rows: stored } = await pool.query(
      `select secret_sealed, confirmed_at from plane_mfa_totp where principal_kind='member' and login=$1`,
      [login]
    )
    expect(stored[0].confirmed_at).toBeNull()
    expect(stored[0].secret_sealed).not.toContain(secret)
    const pending = await call('GET', '/api/v1/auth/mfa', session(token))
    expect(pending.body.data.totp).toMatchObject({ enrolled: false, pendingExpiresAt: expiresAt })

    const wrong = await call('POST', '/api/v1/auth/mfa/totp/confirm', session(token, true), {
      code: (Number(hotp(base32Decode(secret), totpStep(Date.now()))) ^ 1)
        .toString()
        .padStart(6, '0'),
    })
    expect(wrong.status).toBe(401)
    expect(wrong.body.error.code).toBe('OF_SECOND_FACTOR_INVALID')

    const code = hotp(base32Decode(secret), totpStep(Date.now()))
    const confirmed = await call('POST', '/api/v1/auth/mfa/totp/confirm', session(token, true), {
      code,
    })
    expect(confirmed.status, confirmed.text).toBe(200)
    const codes: string[] = confirmed.body.data.recoveryCodes
    expect(confirmed.body.data).toMatchObject({ enrolled: true, aal: 2 })
    expect(codes).toHaveLength(10)
    expect(new Set(codes).size).toBe(10)
    codes.forEach((c) => expect(c).toMatch(/^[a-z2-7]{5}-[a-z2-7]{5}$/))

    // Only hashes are stored.
    const { rows: hashes } = await pool.query(
      `select code_hash from plane_mfa_recovery_codes where principal_kind='member' and login=$1`,
      [login]
    )
    expect(hashes).toHaveLength(10)
    const dump = JSON.stringify(hashes)
    for (const c of codes) {
      expect(dump).not.toContain(c)
      expect(dump).not.toContain(c.replace('-', ''))
    }

    // The enrolling session proved the factor and stays usable.
    const who = await call('GET', '/api/v1/auth/session', session(token))
    expect(who.body.data).toMatchObject({ aal: 2, secondFactorRequired: false })
    expect((await call('GET', '/api/v1/identity', session(token))).status).toBe(200)
    const after = await call('GET', '/api/v1/auth/mfa', session(token))
    expect(after.body.data.totp.enrolled).toBe(true)
    expect(after.body.data.recoveryCodes.remaining).toBe(10)

    // One factor per principal; confirming again finds nothing pending.
    const again = await call('POST', '/api/v1/auth/mfa/totp', session(token, true))
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('OF_MFA_ALREADY_ENROLLED')
    const reconfirm = await call('POST', '/api/v1/auth/mfa/totp/confirm', session(token, true), {
      code,
    })
    expect(reconfirm.status).toBe(409)

    const trail = [
      ...(await audit('auth.mfa.enrollment_started', since)),
      ...(await audit('auth.mfa.enrolled', since)),
    ].filter((e) => e.actor_id === login)
    expect(trail.map((e) => e.action)).toEqual(['auth.mfa.enrollment_started', 'auth.mfa.enrolled'])
    const text = JSON.stringify(trail)
    expect(text).not.toContain(secret)
    expect(text).not.toContain(code)
    const failed = (await audit('auth.second_factor.failed', since, 'failed')).filter(
      (e) => e.actor_id === login
    )
    expect(failed.map((e) => e.details)).toEqual([{ method: 'totp', purpose: 'enroll' }])
  })

  it('an expired pending enrollment cannot be confirmed', async () => {
    const { login, credential } = await newMember('expired')
    const { token } = await signIn(login, credential)
    const started = await call('POST', '/api/v1/auth/mfa/totp', session(token, true))
    await pool.query(
      `update plane_mfa_totp set created_at=now() - interval '11 minutes'
        where principal_kind='member' and login=$1`,
      [login]
    )
    const res = await call('POST', '/api/v1/auth/mfa/totp/confirm', session(token, true), {
      code: hotp(base32Decode(started.body.data.secret), totpStep(Date.now())),
    })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('OF_MFA_ENROLLMENT_NOT_PENDING')
    expect((await call('GET', '/api/v1/auth/mfa', session(token))).body.data.totp).toEqual({
      enrolled: false,
      confirmedAt: null,
      pendingExpiresAt: null,
    })
  })

  it('a password sign-in is restricted until verified; verify rotates the session', async () => {
    const since = new Date(Date.now() - 1000)
    const { login, credential } = await newMember('verify')
    const { secret } = await enroll((await signIn(login, credential)).token)

    const first = await signIn(login, credential)
    expect(first.secondFactorRequired).toBe(true)
    expect(first.session.aal).toBe(1)
    const pending = first.token
    const who = await call('GET', '/api/v1/auth/session', session(pending))
    expect(who.status).toBe(200)
    expect(who.body.data).toMatchObject({ aal: 1, secondFactorRequired: true })
    for (const [method, path] of [
      ['GET', '/api/v1/identity'],
      ['GET', '/api/v1/auth/sessions'],
      ['GET', '/api/v1/auth/mfa'],
      ['POST', '/api/v1/auth/mfa/totp'],
      ['POST', '/api/v1/auth/sessions/revoke-others'],
    ] as const) {
      const res = await call(method, path, session(pending, true))
      expect(res.status, `${method} ${path}`).toBe(403)
      expect(res.body.error.code).toBe('OF_SECOND_FACTOR_REQUIRED')
    }
    // The verify step itself still needs the console request header.
    const code = await freshCode('member', login, secret)
    expect(
      (await call('POST', '/api/v1/auth/verify', session(pending), { method: 'totp', code })).status
    ).toBe(403)

    const verified = await call('POST', '/api/v1/auth/verify', session(pending, true), {
      method: 'totp',
      code,
    })
    expect(verified.status, verified.text).toBe(200)
    const rotated = verified.body.data
    expect(rotated.token).toMatch(/^ofs_[0-9a-f]{64}$/)
    expect(rotated.token).not.toBe(pending)
    expect(rotated).toMatchObject({ principal: { kind: 'member', login }, aal: 2 })
    expect(rotated.session).toMatchObject({ current: true, aal: 2 })
    expect(rotated.session.id).toBe(sha256(rotated.token).slice(0, 16))
    // The password-only token is dead; the new one has full member access.
    expect((await call('GET', '/api/v1/auth/session', session(pending))).status).toBe(401)
    expect((await call('GET', '/api/v1/identity', session(rotated.token))).status).toBe(200)
    const { rows } = await pool.query(
      `select id_hash, aal, step_up_at, expires_at, revoked_at from plane_console_sessions
        where id_hash = any($1)`,
      [[sha256(pending), sha256(rotated.token)]]
    )
    const oldRow = rows.find((r) => r.id_hash === sha256(pending))
    const newRow = rows.find((r) => r.id_hash === sha256(rotated.token))
    expect(oldRow.revoked_at).not.toBeNull()
    expect(newRow).toMatchObject({ aal: 2, revoked_at: null })
    expect(newRow.step_up_at).not.toBeNull()
    // Rotation does not extend the absolute lifetime.
    expect(newRow.expires_at).toEqual(oldRow.expires_at)

    // A verified session cannot be verified again.
    const twice = await call('POST', '/api/v1/auth/verify', session(rotated.token, true), {
      method: 'totp',
      code: await freshCode('member', login, secret),
    })
    expect(twice.status).toBe(409)
    expect(twice.body.error.code).toBe('OF_SECOND_FACTOR_NOT_PENDING')

    const ok = (await audit('auth.second_factor.succeeded', since)).filter(
      (e) => e.actor_id === login
    )
    expect(ok).toHaveLength(1)
    expect(ok[0].details).toMatchObject({
      method: 'totp',
      aal: 2,
      session: rotated.session.id,
      replaced: sha256(pending).slice(0, 16),
    })
    expect(JSON.stringify(ok)).not.toContain(code)
  })

  it('refuses a replayed TOTP code and a code outside the ±1 step window', async () => {
    const { login, credential } = await newMember('replay')
    const { secret } = await enroll((await signIn(login, credential)).token)
    const code = await freshCode('member', login, secret)
    const a = await signIn(login, credential)
    const b = await signIn(login, credential)
    expect(
      (await call('POST', '/api/v1/auth/verify', session(a.token, true), { method: 'totp', code }))
        .status
    ).toBe(200)
    const replay = await call('POST', '/api/v1/auth/verify', session(b.token, true), {
      method: 'totp',
      code,
    })
    expect(replay.status).toBe(401)
    expect(replay.body.error.code).toBe('OF_SECOND_FACTOR_INVALID')
    await pool.query('update plane_mfa_totp set last_step=null where login=$1', [login])
    const stale = hotp(base32Decode(secret), totpStep(Date.now()) - 3)
    expect(
      (
        await call('POST', '/api/v1/auth/verify', session(b.token, true), {
          method: 'totp',
          code: stale,
        })
      ).status
    ).toBe(401)
  })

  it('a recovery code verifies once, is audited and notifies', async () => {
    const since = new Date(Date.now() - 1000)
    const { login, credential } = await newMember('recovery')
    const { recoveryCodes } = await enroll((await signIn(login, credential)).token)
    const pending = await signIn(login, credential)
    // Spaces, hyphens and case do not matter.
    const typed = ` ${recoveryCodes[3]!.toUpperCase().replace('-', ' ')} `
    const res = await call('POST', '/api/v1/auth/verify', session(pending.token, true), {
      method: 'recovery',
      code: typed,
    })
    expect(res.status, res.text).toBe(200)
    expect(res.body.data).toMatchObject({ aal: 2, recoveryCodesRemaining: 9 })
    const status = await call('GET', '/api/v1/auth/mfa', session(res.body.data.token))
    expect(status.body.data.recoveryCodes.remaining).toBe(9)

    const reuse = await signIn(login, credential)
    const again = await call('POST', '/api/v1/auth/verify', session(reuse.token, true), {
      method: 'recovery',
      code: recoveryCodes[3],
    })
    expect(again.status).toBe(401)

    const used = (await audit('auth.recovery_code.used', since)).filter((e) => e.actor_id === login)
    expect(used).toHaveLength(1)
    expect(used[0].details).toEqual({ purpose: 'sign_in', remaining: 9 })
    const verified = (await audit('auth.second_factor.succeeded', since)).filter(
      (e) => e.actor_id === login
    )
    expect(verified.at(-1).details.method).toBe('recovery')
    const failed = (await audit('auth.second_factor.failed', since, 'failed')).filter(
      (e) => e.actor_id === login
    )
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({ outcome: 'failed', details: { method: 'recovery' } })
    const trail = JSON.stringify([...used, ...verified, ...failed])
    for (const code of recoveryCodes) expect(trail).not.toContain(code.replace('-', ''))

    const sent = (await deliveries('auth.recovery_code.used', since)).filter(
      (p) => p.data.login === login
    )
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ severity: 'warning', teamId: null })
    expect(JSON.stringify(sent)).not.toContain(recoveryCodes[3]!)
  })

  it('locks second-factor attempts after five failures', async () => {
    const { login, credential } = await newMember('limit')
    const { secret } = await enroll((await signIn(login, credential)).token)
    const pending = await signIn(login, credential)
    const statuses: number[] = []
    for (let i = 0; i < 5; i++) {
      const res = await call('POST', '/api/v1/auth/verify', session(pending.token, true), {
        method: 'recovery',
        code: 'aaaaa-aaaaa',
      })
      statuses.push(res.status)
      if (res.status === 429) {
        expect(res.body.error.code).toBe('OF_SECOND_FACTOR_RATE_LIMITED')
        expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0)
      }
    }
    expect(statuses).toEqual([401, 401, 401, 401, 429])
    // Locked even for the right code, and across sessions of that principal.
    const right = await call('POST', '/api/v1/auth/verify', session(pending.token, true), {
      method: 'totp',
      code: await freshCode('member', login, secret),
    })
    expect(right.status).toBe(429)
  })

  it('regenerating and removing need a code; removal notifies', async () => {
    const since = new Date(Date.now() - 1000)
    const { login, credential } = await newMember('manage')
    const { token } = await signIn(login, credential)
    const { secret, recoveryCodes } = await enroll(token)

    const missing = await call('POST', '/api/v1/auth/mfa/recovery-codes', session(token, true), {})
    expect(missing.status).toBe(400)
    const bad = await call('POST', '/api/v1/auth/mfa/recovery-codes', session(token, true), {
      method: 'totp',
      code: '000000',
    })
    expect(bad.status).toBe(401)
    const regenerated = await call(
      'POST',
      '/api/v1/auth/mfa/recovery-codes',
      session(token, true),
      {
        method: 'totp',
        code: await freshCode('member', login, secret),
      }
    )
    expect(regenerated.status, regenerated.text).toBe(200)
    const fresh: string[] = regenerated.body.data.recoveryCodes
    expect(fresh).toHaveLength(10)
    expect(fresh.some((c) => recoveryCodes.includes(c))).toBe(false)
    // The old set is gone.
    const old = await call('DELETE', '/api/v1/auth/mfa/totp', session(token, true), {
      method: 'recovery',
      code: recoveryCodes[0],
    })
    expect(old.status).toBe(401)
    const regen = (await audit('auth.recovery_codes.regenerated', since)).filter(
      (e) => e.actor_id === login
    )
    expect(regen).toHaveLength(1)
    expect(regen[0].details).toMatchObject({ recoveryCodes: 10, verifiedWith: 'totp' })

    const removed = await call('DELETE', '/api/v1/auth/mfa/totp', session(token, true), {
      method: 'recovery',
      code: fresh[0],
    })
    expect(removed.status, removed.text).toBe(200)
    expect(removed.body.data).toEqual({ removed: true, recoveryCodesDeleted: 9 })
    expect((await call('GET', '/api/v1/auth/mfa', session(token))).body.data.totp.enrolled).toBe(
      false
    )
    expect((await signIn(login, credential)).secondFactorRequired).toBe(false)
    const gone = await call('DELETE', '/api/v1/auth/mfa/totp', session(token, true), {
      method: 'totp',
      code: '000000',
    })
    expect(gone.status).toBe(404)
    const rows = (await audit('auth.mfa.removed', since)).filter((e) => e.actor_id === login)
    expect(rows).toHaveLength(1)
    expect(rows[0].details).toMatchObject({ method: 'totp', verifiedWith: 'recovery' })
    const sent = (await deliveries('auth.mfa.removed', since)).filter((p) => p.data.login === login)
    expect(sent).toHaveLength(1)
    expect(sent[0].data.reason).toBe('removed_by_owner')
  })

  it('managing factors needs a console session; API keys cannot', async () => {
    const res = await call('POST', '/api/v1/auth/mfa/totp', admin)
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('OF_CONSOLE_SESSION_REQUIRED')
    expect(
      (await call('POST', '/api/v1/auth/verify', admin, { method: 'totp', code: '1' })).status
    ).toBe(400)
    const key = await ok('POST', '/api/v1/api-keys', { label: 'mfa', scopes: ['*'] })
    const bearer = { authorization: `Bearer ${key.data.key.token}` }
    expect((await call('GET', '/api/v1/auth/mfa', bearer)).status).toBe(403)
  })

  it('refuses Basic credentials for a member that holds a factor', async () => {
    const { login, credential } = await newMember('basic')
    const basic = {
      authorization: `Basic ${Buffer.from(`${login}:${credential}`).toString('base64')}`,
    }
    expect((await call('GET', '/api/v1/identity', basic)).status).toBe(200)
    await enroll((await signIn(login, credential)).token)
    const refused = await call('GET', '/api/v1/identity', basic)
    expect(refused.status).toBe(401)
    expect(refused.body.error.code).toBe('OF_BASIC_AUTH_DISABLED')
    // The member credential as a Bearer token keeps working (CLI/API use).
    expect(
      (await call('GET', '/api/v1/identity', { authorization: `Bearer ${credential}` })).status
    ).toBe(200)
  })

  it('the master can reset a member’s factor; it ends that member’s sessions', async () => {
    const since = new Date(Date.now() - 1000)
    const { login, credential } = await newMember('reset')
    const { token } = await signIn(login, credential)
    await enroll(token)
    const other = await newMember('other')
    const { token: otherToken } = await signIn(other.login, other.credential)

    // Member sessions cannot reach it, not even for themselves.
    expect(
      (await call('DELETE', `/api/v1/members/${login}/mfa`, session(token, true))).status
    ).toBe(403)
    expect(
      (await call('DELETE', `/api/v1/members/${login}/mfa`, session(otherToken, true))).status
    ).toBe(403)

    // Nor can an API key, even with every scope.
    const key = await ok('POST', '/api/v1/api-keys', { label: 'mfa-reset', scopes: ['*'] })
    const denied = await call('DELETE', `/api/v1/members/${login}/mfa`, {
      authorization: `Bearer ${key.data.key.token}`,
    })
    expect(denied.status).toBe(403)

    const res = await call('DELETE', `/api/v1/members/${login}/mfa`, admin)
    expect(res.status, res.text).toBe(200)
    expect(res.body.data).toMatchObject({
      login,
      totpRemoved: true,
      recoveryCodesDeleted: 10,
    })
    expect(res.body.data.sessionsRevoked).toBeGreaterThanOrEqual(1)
    expect((await call('GET', '/api/v1/auth/session', session(token))).status).toBe(401)
    expect((await call('GET', '/api/v1/auth/session', session(otherToken))).status).toBe(200)
    expect((await signIn(login, credential)).secondFactorRequired).toBe(false)
    expect((await call('DELETE', `/api/v1/members/nobody-${suffix}/mfa`, admin)).status).toBe(404)

    const rows = (await audit('auth.mfa.reset', since)).filter((e) => e.resource_id === login)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ actor_kind: 'admin', outcome: 'success' })
    expect(rows[0].details).toMatchObject({ totp: true, recoveryCodes: 10 })
    const sent = (await deliveries('auth.mfa.removed', since)).filter((p) => p.data.login === login)
    expect(sent).toHaveLength(1)
    expect(sent[0].data.reason).toBe('reset_by_admin')
  })

  it('the admin: pending session, legacy Basic refused, break-glass reset', async () => {
    const since = new Date(Date.now() - 1000)
    const legacy = { ...admin, 'x-openflare-legacy-basic': 'admin' }
    expect((await call('GET', '/api/v1/teams', legacy)).status).toBe(200)
    const first = await signIn('admin', PASSWORD)
    const { secret } = await enroll(first.token)

    // The console proxy marks requests it authorized with Basic credentials.
    const refused = await call('GET', '/api/v1/teams', legacy)
    expect(refused.status).toBe(401)
    expect(refused.body.error.code).toBe('OF_BASIC_AUTH_DISABLED')
    // The master token itself (automation, the console's own calls) is unaffected.
    expect((await call('GET', '/api/v1/teams', admin)).status).toBe(200)

    const pending = await signIn('admin', PASSWORD)
    expect(pending.secondFactorRequired).toBe(true)
    const gated = await call('GET', '/api/v1/teams', session(pending.token))
    expect(gated.status).toBe(403)
    expect(gated.body.error.code).toBe('OF_SECOND_FACTOR_REQUIRED')
    const verified = await call('POST', '/api/v1/auth/verify', session(pending.token, true), {
      method: 'totp',
      code: await freshCode('admin', 'admin', secret),
    })
    expect(verified.status, verified.text).toBe(200)
    const full = verified.body.data.token
    expect((await call('GET', '/api/v1/teams', session(full))).status).toBe(200)
    expect((await call('GET', '/api/v1/api-keys', session(full))).status).toBe(200)

    const result = await breakGlassResetAdmin(pool)
    expect(result).toMatchObject({ totpRemoved: true, recoveryCodesDeleted: 10 })
    expect(result.sessionsRevoked).toBeGreaterThanOrEqual(2)
    expect((await call('GET', '/api/v1/auth/session', session(full))).status).toBe(401)
    expect((await call('GET', '/api/v1/teams', legacy)).status).toBe(200)
    expect((await signIn('admin', PASSWORD)).secondFactorRequired).toBe(false)

    const reset = (await audit('auth.mfa.reset', since)).filter((e) => e.actor_id === 'break-glass')
    expect(reset).toHaveLength(1)
    expect(reset[0]).toMatchObject({
      actor_kind: 'system',
      resource_kind: 'auth.mfa',
      resource_id: 'admin',
      details: { severity: 'high', via: 'break_glass', totpRemoved: true },
    })
    const sent = await deliveries('auth.mfa.break_glass', since)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ severity: 'error', data: { login: 'admin' } })
  })
})
