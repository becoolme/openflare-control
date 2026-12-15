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

  /** Enroll from `token`'s session (`password` is the sign-in password or
   * member credential). Confirming rotates the session: use the returned
   * `token` afterwards. */
  async function enroll(token: string, password: string) {
    const started = await call('POST', '/api/v1/auth/mfa/totp', session(token, true), {
      password,
    })
    expect(started.status, started.text).toBe(201)
    const secret = started.body.data.secret as string
    const code = hotp(base32Decode(secret), totpStep(Date.now()))
    const confirmed = await call('POST', '/api/v1/auth/mfa/totp/confirm', session(token, true), {
      code,
    })
    expect(confirmed.status, confirmed.text).toBe(200)
    return {
      secret,
      recoveryCodes: confirmed.body.data.recoveryCodes as string[],
      token: confirmed.body.data.token as string,
    }
  }

  /** Sign in as if relayed by the console for client address `ip`. */
  async function signInFrom(login: string, password: string, ip: string) {
    const res = await call(
      'POST',
      '/api/v1/auth/sign-in',
      { ...admin, 'x-openflare-client-ip': ip },
      { login, password }
    )
    expect(res.status, res.text).toBe(201)
    return res.body.data as { token: string; secondFactorRequired: boolean }
  }

  /** Holds the principal's second-factor advisory lock in a transaction on
   * a dedicated connection — the same lock every factor mutation takes — so
   * a racing mutation can be observed while it is pinned. `release` ends
   * the transaction and lets the waiters run. */
  async function holdFactorLock(login: string) {
    const client = await pool.connect()
    await client.query('begin')
    await client.query('select pg_advisory_xact_lock(hashtext($1))', [`plane_mfa:member:${login}`])
    return async () => {
      await client.query('rollback').catch(() => {})
      client.release()
    }
  }

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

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
       select $1, unnest(array['auth.mfa.enrolled','auth.mfa.removed','auth.recovery_code.used',
                               'auth.mfa.break_glass','auth.second_factor.locked'])`,
      [channel]
    )
    await clearSecondFactors(pool, 'admin', 'admin')
    // Attempt counters persist; start the admin (a fixed login) clean.
    await pool.query("delete from plane_mfa_attempts where principal_kind='admin'")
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
      passkeys: {
        available: false,
        unavailableReason: 'not_configured',
        unavailableMessage: expect.stringContaining('CONSOLE_PUBLIC_ORIGIN'),
        max: 20,
        items: [],
      },
      recoveryCodes: { remaining: 0 },
    })
    // A mutation from a session needs the console request header.
    expect(
      (await call('POST', '/api/v1/auth/mfa/totp', session(token), { password: credential })).status
    ).toBe(403)

    // Starting needs the sign-in credential again: a session token alone
    // cannot bind an authenticator app.
    expect((await call('POST', '/api/v1/auth/mfa/totp', session(token, true))).status).toBe(400)
    const other = await newMember('enroll-other')
    for (const password of ['wrong-password', other.credential]) {
      const refused = await call('POST', '/api/v1/auth/mfa/totp', session(token, true), {
        password,
      })
      expect(refused.status).toBe(401)
      expect(refused.body.error.code).toBe('OF_REAUTH_FAILED')
    }
    const reauthFailed = (await audit('auth.reauth.failed', since, 'failed')).filter(
      (e) => e.actor_id === login
    )
    expect(reauthFailed.map((e) => e.details)).toEqual([
      { method: 'password', purpose: 'enroll' },
      { method: 'password', purpose: 'enroll' },
    ])
    expect(JSON.stringify(reauthFailed)).not.toContain(other.credential)

    const started = await call('POST', '/api/v1/auth/mfa/totp', session(token, true), {
      password: credential,
    })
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
    // Confirming rotates the session like the verify step does.
    const enrolled: string = confirmed.body.data.token
    expect(enrolled).toMatch(/^ofs_[0-9a-f]{64}$/)
    expect(enrolled).not.toBe(token)
    expect(confirmed.body.data.session).toMatchObject({ current: true, aal: 2 })
    expect(confirmed.body.data.session.id).toBe(sha256(enrolled).slice(0, 16))
    expect((await call('GET', '/api/v1/auth/session', session(token))).status).toBe(401)
    const { rows: rotatedRows } = await pool.query(
      `select id_hash, aal, expires_at, revoked_at from plane_console_sessions
        where id_hash = any($1)`,
      [[sha256(token), sha256(enrolled)]]
    )
    const oldRow = rotatedRows.find((r) => r.id_hash === sha256(token))
    const newRow = rotatedRows.find((r) => r.id_hash === sha256(enrolled))
    expect(oldRow.revoked_at).not.toBeNull()
    expect(newRow).toMatchObject({ aal: 2, revoked_at: null })
    expect(newRow.expires_at).toEqual(oldRow.expires_at)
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

    // The rotated session proved the factor and has full access.
    const who = await call('GET', '/api/v1/auth/session', session(enrolled))
    expect(who.body.data).toMatchObject({ aal: 2, secondFactorRequired: false })
    expect((await call('GET', '/api/v1/identity', session(enrolled))).status).toBe(200)
    const after = await call('GET', '/api/v1/auth/mfa', session(enrolled))
    expect(after.body.data.totp.enrolled).toBe(true)
    expect(after.body.data.recoveryCodes.remaining).toBe(10)

    // Enrolling proved the new factor, not a step-up: the grace window is
    // still closed, so starting another enrollment (always protected) asks.
    const unconfirmed = await call('POST', '/api/v1/auth/mfa/totp', session(enrolled, true), {
      password: credential,
    })
    expect(unconfirmed.status).toBe(403)
    expect(unconfirmed.body.error).toMatchObject({
      code: 'OF_STEP_UP_REQUIRED',
      action: 'auth.mfa.enroll',
    })
    const stepped = await call('POST', '/api/v1/auth/verify', session(enrolled, true), {
      purpose: 'step_up',
      method: 'totp',
      code: await freshCode('member', login, secret),
    })
    expect(stepped.status, stepped.text).toBe(200)

    // One factor per principal; confirming again finds nothing pending.
    const again = await call('POST', '/api/v1/auth/mfa/totp', session(enrolled, true), {
      password: credential,
    })
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('OF_MFA_ALREADY_ENROLLED')
    const reconfirm = await call('POST', '/api/v1/auth/mfa/totp/confirm', session(enrolled, true), {
      code,
    })
    expect(reconfirm.status).toBe(409)

    const trail = [
      ...(await audit('auth.mfa.enrollment_started', since)),
      ...(await audit('auth.mfa.enrolled', since)),
    ].filter((e) => e.actor_id === login)
    expect(trail.map((e) => e.action)).toEqual(['auth.mfa.enrollment_started', 'auth.mfa.enrolled'])
    expect(trail[1].details).toMatchObject({
      method: 'totp',
      recoveryCodes: 10,
      session: sha256(enrolled).slice(0, 16),
      replaced: sha256(token).slice(0, 16),
    })
    const text = JSON.stringify(trail)
    expect(text).not.toContain(secret)
    expect(text).not.toContain(code)
    expect(text).not.toContain(credential)
    const sent = (await deliveries('auth.mfa.enrolled', since)).filter(
      (p) => p.data.login === login
    )
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ severity: 'warning', teamId: null, data: { method: 'totp' } })
    expect(JSON.stringify(sent)).not.toContain(secret)
    const failed = (await audit('auth.second_factor.failed', since, 'failed')).filter(
      (e) => e.actor_id === login
    )
    expect(failed.map((e) => e.details)).toEqual([{ method: 'totp', purpose: 'enroll' }])
  })

  it('an expired pending enrollment cannot be confirmed', async () => {
    const { login, credential } = await newMember('expired')
    const { token } = await signIn(login, credential)
    const started = await call('POST', '/api/v1/auth/mfa/totp', session(token, true), {
      password: credential,
    })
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
    const { secret } = await enroll((await signIn(login, credential)).token, credential)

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
    const { secret } = await enroll((await signIn(login, credential)).token, credential)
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
    const { recoveryCodes } = await enroll((await signIn(login, credential)).token, credential)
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

  it('gives the reserved attempt back when evaluation throws', async () => {
    const { login, credential } = await newMember('release')
    const { secret } = await enroll((await signIn(login, credential)).token, credential)
    const pending = await signIn(login, credential)
    const code = await freshCode('member', login, secret)

    // Fault injection: the replay-guard write throws after the attempt was
    // already reserved, as a transient database error would. Nothing was
    // proved about the code, so the reserved attempt must not be consumed.
    const blocker = `ofc_eval_block_${suffix}`.replaceAll('-', '_')
    await pool.query(`
      create or replace function ${blocker}() returns trigger as $func$
      begin
        if new.last_step is not null and new.principal_kind='member' and new.login='${login}' then
          raise exception 'ofc injected evaluation failure';
        end if;
        return new;
      end;
      $func$ language plpgsql`)
    try {
      await pool.query(
        `create trigger ${blocker} before update on plane_mfa_totp
          for each row execute function ${blocker}()`
      )
      const failed = await call('POST', '/api/v1/auth/verify', session(pending.token, true), {
        method: 'totp',
        code,
      })
      expect(failed.status, failed.text).toBeGreaterThanOrEqual(500)
    } finally {
      await pool.query(`drop trigger if exists ${blocker} on plane_mfa_totp`)
      await pool.query(`drop function if exists ${blocker}()`)
    }

    const attempts = await pool.query(
      `select bucket, failures from plane_mfa_attempts
        where principal_kind='member' and login=$1 order by bucket`,
      [login]
    )
    expect(attempts.rows.length).toBeGreaterThan(0)
    for (const row of attempts.rows) expect(Number(row.failures)).toBe(0)

    // The budget is intact: a correct code still verifies afterwards.
    const retry = await call('POST', '/api/v1/auth/verify', session(pending.token, true), {
      method: 'totp',
      code: await freshCode('member', login, secret),
    })
    expect(retry.status, retry.text).toBe(200)
  })

  it('still signs in with a consumed recovery code when its audit and notification fail', async () => {
    const { login, credential } = await newMember('best-effort')
    const { recoveryCodes } = await enroll((await signIn(login, credential)).token, credential)
    const pending = await signIn(login, credential)

    // Fault injection: the code is consumed first; a transient failure in the
    // counter reset, the audit row or the notification delivery must not turn
    // the valid sign-in into a 500, because the retry would present a dead
    // code and count as a failure toward the address lock.
    const auditBlocker = `ofc_audit_block_${suffix}`.replaceAll('-', '_')
    const notifyBlocker = `ofc_notify_block_${suffix}`.replaceAll('-', '_')
    const attemptBlocker = `ofc_attempt_block_${suffix}`.replaceAll('-', '_')
    await pool.query(`
      create or replace function ${auditBlocker}() returns trigger as $func$
      begin
        if new.action = 'auth.recovery_code.used' and new.resource_id = '${login}' then
          raise exception 'ofc injected audit failure';
        end if;
        return new;
      end;
      $func$ language plpgsql`)
    await pool.query(`
      create or replace function ${notifyBlocker}() returns trigger as $func$
      begin
        if new.event_type = 'auth.recovery_code.used' then
          raise exception 'ofc injected notification failure';
        end if;
        return new;
      end;
      $func$ language plpgsql`)
    await pool.query(`
      create or replace function ${attemptBlocker}() returns trigger as $func$
      begin
        -- Only the success reset decrements the counter; reservations and
        -- failures raise or zero it through their own paths.
        if new.principal_kind='member' and new.login='${login}'
           and new.failures < old.failures then
          raise exception 'ofc injected attempt reset failure';
        end if;
        return new;
      end;
      $func$ language plpgsql`)
    try {
      await pool.query(
        `create trigger ${auditBlocker} before insert on plane_audit_events
          for each row execute function ${auditBlocker}()`
      )
      await pool.query(
        `create trigger ${notifyBlocker} before insert on plane_notification_deliveries
          for each row execute function ${notifyBlocker}()`
      )
      await pool.query(
        `create trigger ${attemptBlocker} before update on plane_mfa_attempts
          for each row execute function ${attemptBlocker}()`
      )
      const res = await call('POST', '/api/v1/auth/verify', session(pending.token, true), {
        method: 'recovery',
        code: recoveryCodes[0],
      })
      expect(res.status, res.text).toBe(200)
      expect(res.body.data).toMatchObject({ aal: 2 })
      // The counter reset is bookkeeping too; remove its fault before the
      // replay below, which must reach the normal failure accounting.
      await pool.query(`drop trigger if exists ${attemptBlocker} on plane_mfa_attempts`)

      // The code really was consumed: replaying it is refused, not accepted.
      const reuse = await signIn(login, credential)
      const again = await call('POST', '/api/v1/auth/verify', session(reuse.token, true), {
        method: 'recovery',
        code: recoveryCodes[0],
      })
      expect(again.status).toBe(401)
    } finally {
      await pool.query(`drop trigger if exists ${auditBlocker} on plane_audit_events`)
      await pool.query(`drop function if exists ${auditBlocker}()`)
      await pool.query(`drop trigger if exists ${notifyBlocker} on plane_notification_deliveries`)
      await pool.query(`drop function if exists ${notifyBlocker}()`)
      await pool.query(`drop trigger if exists ${attemptBlocker} on plane_mfa_attempts`)
      await pool.query(`drop function if exists ${attemptBlocker}()`)
    }
  })

  it('locks second-factor attempts after five failures', async () => {
    const { login, credential } = await newMember('limit')
    const { secret } = await enroll((await signIn(login, credential)).token, credential)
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
    // Locked even for the right code, and for other sessions from that address.
    const right = await call('POST', '/api/v1/auth/verify', session(pending.token, true), {
      method: 'totp',
      code: await freshCode('member', login, secret),
    })
    expect(right.status).toBe(429)
    // Another session from the same address shares the lock.
    const nearby = await signInFrom(login, credential, '198.51.100.99')
    for (let i = 0; i < 5; i++)
      await call('POST', '/api/v1/auth/verify', session(nearby.token, true), {
        method: 'totp',
        code: '000000',
      })
    const sameAddress = await signInFrom(login, credential, '198.51.100.99')
    const fromSameAddress = await call(
      'POST',
      '/api/v1/auth/verify',
      session(sameAddress.token, true),
      { method: 'totp', code: await freshCode('member', login, secret) }
    )
    expect(fromSameAddress.status).toBe(429)
  })

  it('sessions with no recorded address do not share a bucket', async () => {
    const { login, credential } = await newMember('no-address')
    const { secret } = await enroll((await signIn(login, credential)).token, credential)
    // Neither session carries a client address (no relayed header).
    const first = await signIn(login, credential)
    for (let i = 0; i < 5; i++)
      await call('POST', '/api/v1/auth/verify', session(first.token, true), {
        method: 'totp',
        code: '000000',
      })
    const locked = await call('POST', '/api/v1/auth/verify', session(first.token, true), {
      method: 'totp',
      code: await freshCode('member', login, secret),
    })
    expect(locked.status).toBe(429)
    const { rows } = await pool.query(
      `select bucket from plane_mfa_attempts where principal_kind='member' and login=$1
        order by bucket`,
      [login]
    )
    expect(rows.map((r) => r.bucket)).toEqual(['*', `session:${sha256(first.token).slice(0, 16)}`])
    const second = await signIn(login, credential)
    const verified = await call('POST', '/api/v1/auth/verify', session(second.token, true), {
      method: 'totp',
      code: await freshCode('member', login, secret),
    })
    expect(verified.status, verified.text).toBe(200)
  })

  it('notifies once per account-wide lock, and escalates it up to a day', async () => {
    const since = new Date(Date.now() - 1000)
    const { login, credential } = await newMember('ceiling')
    const { secret } = await enroll((await signIn(login, credential)).token, credential)
    const ceiling = (sql: string) =>
      pool.query(
        `update plane_mfa_attempts set ${sql}
          where principal_kind='member' and login=$1 and bucket='*'`,
        [login]
      )
    const principalRow = async () =>
      (
        await pool.query(
          `select failures, strikes, locked_until from plane_mfa_attempts
            where principal_kind='member' and login=$1 and bucket='*'`,
          [login]
        )
      ).rows[0]
    let n = 0
    const wrong = async () => {
      const s = await signInFrom(login, credential, `192.0.2.${++n}`)
      return call('POST', '/api/v1/auth/verify', session(s.token, true), {
        method: 'totp',
        code: '000000',
      })
    }

    // One step short of the ceiling: the next wrong code locks every address.
    expect((await wrong()).status).toBe(401)
    await ceiling('failures=49')
    const tripped = await wrong()
    expect(tripped.status).toBe(429)
    expect(Number(tripped.headers.get('retry-after'))).toBe(900)
    // Refused attempts while locked do not notify again.
    for (let i = 0; i < 3; i++) expect((await wrong()).status).toBe(429)
    const owner = await signInFrom(login, credential, '203.0.113.50')
    expect(
      (
        await call('POST', '/api/v1/auth/verify', session(owner.token, true), {
          method: 'totp',
          code: await freshCode('member', login, secret),
        })
      ).status
    ).toBe(429)
    const lockedRows = () =>
      audit('auth.second_factor.locked', since, 'failed').then((rows) =>
        rows.filter((e) => e.actor_id === login)
      )
    const notices = async () =>
      (await deliveries('auth.second_factor.locked', since)).filter((d) =>
        JSON.stringify(d).includes(login)
      )
    expect(await lockedRows()).toHaveLength(1)
    expect((await lockedRows())[0].details).toMatchObject({
      purpose: 'sign_in',
      lockedForSeconds: 900,
      strikes: 1,
    })
    expect(await notices()).toHaveLength(1)
    expect(JSON.stringify(await notices())).not.toMatch(/000000/)

    // The lock ends and the window resets long after the last failure:
    // strikes are kept, so the next lock is longer.
    await ceiling(
      `locked_until=now() - interval '1 second', window_started_at=now() - interval '2 hours',
       last_failure_at=now() - interval '2 hours'`
    )
    expect((await wrong()).status).toBe(401)
    expect(await principalRow()).toMatchObject({ failures: 1, strikes: 1 })
    await ceiling('failures=49')
    const second = await wrong()
    expect(Number(second.headers.get('retry-after'))).toBe(1800)
    // Capped at a day.
    await ceiling(`locked_until=null, failures=49, strikes=10`)
    const capped = await wrong()
    expect(Number(capped.headers.get('retry-after'))).toBe(86400)
    expect(await lockedRows()).toHaveLength(3)
    expect(await notices()).toHaveLength(3)

    // Only a successful check clears the strikes.
    await ceiling(`locked_until=null, failures=0`)
    const fresh = await signInFrom(login, credential, '203.0.113.51')
    const verified = await call('POST', '/api/v1/auth/verify', session(fresh.token, true), {
      method: 'totp',
      code: await freshCode('member', login, secret),
    })
    expect(verified.status, verified.text).toBe(200)
    expect(await principalRow()).toMatchObject({ strikes: 0 })

    // A reset of the member's factor forgets every counter.
    await ceiling('strikes=4')
    expect((await call('DELETE', `/api/v1/members/${login}/mfa`, admin)).status).toBe(200)
    expect(await principalRow()).toBeUndefined()
  })

  it('member MFA reset rolls back factor clearing when a revocation step fails', async () => {
    const { login, credential } = await newMember('atomic')
    const first = await signIn(login, credential)
    const enrolled = await enroll(first.token, credential)
    const sessionHash = sha256(enrolled.token)
    await pool.query(
      `insert into plane_member_api_keys (id, login, label, token_hash, token_prefix, scopes, expires_at)
       values ($1,$2,'atomic-key',$3,'ofp_atomic','["*"]', now() + interval '1 day')`,
      [`mk${sha256(login).slice(0, 20)}`, login, sha256(`key-${login}`)]
    )

    // Fault injection: abort the transaction exactly at the member's
    // session revocation. Atomic clearing+revocation must then roll every
    // write back — factor rows, the live session and the member API key all
    // survive untouched — where a split commit would leave the factors
    // deleted and the session briefly upgraded before the failure.
    const blocker = `ofc_block_${suffix}`.replaceAll('-', '_')
    await pool.query(`
      create or replace function ${blocker}() returns trigger as $func$
      begin
        if old.revoked_at is null and new.revoked_at is not null
           and new.principal_kind='member' and new.login='${login}' then
          raise exception 'ofc injected revocation failure';
        end if;
        return new;
      end;
      $func$ language plpgsql`)
    try {
      await pool.query(
        `create trigger ${blocker} before update on plane_console_sessions
          for each row execute function ${blocker}()`
      )
      const failed = await call('DELETE', `/api/v1/members/${login}/mfa`, admin)
      expect(failed.status, failed.text).toBeGreaterThanOrEqual(500)

      const factorRows = await pool.query(
        `select count(*)::int as n from plane_mfa_totp where principal_kind='member' and login=$1`,
        [login]
      )
      expect(factorRows.rows[0].n).toBe(1)
      const sessionRow = await pool.query(
        'select revoked_at from plane_console_sessions where id_hash=$1',
        [sessionHash]
      )
      expect(sessionRow.rows[0]?.revoked_at ?? null).toBeNull()
      const keyRow = await pool.query(
        'select revoked_at from plane_member_api_keys where login=$1',
        [login]
      )
      expect(keyRow.rows[0]?.revoked_at ?? null).toBeNull()
    } finally {
      await pool.query(`drop trigger if exists ${blocker} on plane_console_sessions`)
      await pool.query(`drop function if exists ${blocker}()`)
    }

    // Without the injection the reset is the normal all-or-nothing commit.
    const reset = await call('DELETE', `/api/v1/members/${login}/mfa`, admin)
    expect(reset.status, reset.text).toBe(200)
    expect(reset.body.data.sessionsRevoked).toBeGreaterThanOrEqual(1)
    const factorRows = await pool.query(
      `select count(*)::int as n from plane_mfa_totp where principal_kind='member' and login=$1`,
      [login]
    )
    expect(factorRows.rows[0].n).toBe(0)
    const keyRow = await pool.query('select revoked_at from plane_member_api_keys where login=$1', [
      login,
    ])
    expect(keyRow.rows[0]?.revoked_at).not.toBeNull()
  })

  it('counts concurrent attempts before evaluating them', async () => {
    const since = new Date(Date.now() - 1000)
    const { login, credential } = await newMember('burst')
    await enroll((await signIn(login, credential)).token, credential)
    const pending = await signIn(login, credential)
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        call('POST', '/api/v1/auth/verify', session(pending.token, true), {
          method: 'recovery',
          code: `aaaaa-aaa${String(i).padStart(2, 'a')}`,
        })
      )
    )
    const statuses = results.map((r) => r.status)
    expect(statuses.every((st) => st === 401 || st === 429)).toBe(true)
    expect(statuses.filter((st) => st === 429).length).toBeGreaterThanOrEqual(7)
    // Each evaluated wrong code writes one failure row: at most the limit.
    const failed = (await audit('auth.second_factor.failed', since, 'failed')).filter(
      (e) => e.actor_id === login
    )
    expect(failed.length).toBeGreaterThanOrEqual(1)
    expect(failed.length).toBeLessThanOrEqual(5)
    expect(statuses.filter((st) => st === 401).length).toBeLessThanOrEqual(failed.length)
  })

  it('locks attempts per client address, under a per-principal ceiling', async () => {
    const { login, credential } = await newMember('address')
    const { secret } = await enroll((await signIn(login, credential)).token, credential)
    // Someone holding only the password, signing in from elsewhere, burns
    // through the attempts for their own address.
    const other = await signInFrom(login, credential, '198.51.100.7')
    expect(other.secondFactorRequired).toBe(true)
    const statuses: number[] = []
    for (let i = 0; i < 6; i++) {
      const res = await call('POST', '/api/v1/auth/verify', session(other.token, true), {
        method: 'totp',
        code: '000000',
      })
      statuses.push(res.status)
    }
    expect(statuses).toEqual([401, 401, 401, 401, 429, 429])
    // The owner, from another address, is not locked out.
    const owner = await signInFrom(login, credential, '203.0.113.9')
    const verified = await call('POST', '/api/v1/auth/verify', session(owner.token, true), {
      method: 'totp',
      code: await freshCode('member', login, secret),
    })
    expect(verified.status, verified.text).toBe(200)
    // An IPv6 neighbour in the same /64 shares the locked bucket.
    const v6a = await signInFrom(login, credential, '2001:db8:1:2::a')
    for (let i = 0; i < 5; i++)
      await call('POST', '/api/v1/auth/verify', session(v6a.token, true), {
        method: 'totp',
        code: '000000',
      })
    const v6b = await signInFrom(login, credential, '2001:db8:1:2::b')
    expect(
      (
        await call('POST', '/api/v1/auth/verify', session(v6b.token, true), {
          method: 'totp',
          code: await freshCode('member', login, secret),
        })
      ).status
    ).toBe(429)

    // Past the per-principal ceiling every address waits.
    await pool.query(
      `insert into plane_mfa_attempts (principal_kind, login, bucket, failures)
       values ('member', $1, '*', 50)
       on conflict (principal_kind, login, bucket) do update set failures=50, locked_until=null,
         window_started_at=now()`,
      [login]
    )
    const fresh = await signInFrom(login, credential, '192.0.2.44')
    const ceiling = await call('POST', '/api/v1/auth/verify', session(fresh.token, true), {
      method: 'totp',
      code: await freshCode('member', login, secret),
    })
    expect(ceiling.status).toBe(429)
    expect(Number(ceiling.headers.get('retry-after'))).toBeGreaterThan(0)
    // A refused attempt is not counted against the address.
    const { rows } = await pool.query(
      `select bucket, failures from plane_mfa_attempts
        where principal_kind='member' and login=$1 and bucket='addr:192.0.2.44'`,
      [login]
    )
    expect(rows.map((r) => r.failures)).toEqual([0])
  })

  it('removing the factor ends the principal’s other sessions', async () => {
    const since = new Date(Date.now() - 1000)
    const { login, credential } = await newMember('remove-others')
    const { token: a, secret } = await enroll((await signIn(login, credential)).token, credential)
    // B: a password-only session still owing the second factor.
    const b = await signIn(login, credential)
    expect(b.secondFactorRequired).toBe(true)
    // C: another fully verified session.
    const c0 = await signIn(login, credential)
    const c = (
      await call('POST', '/api/v1/auth/verify', session(c0.token, true), {
        method: 'totp',
        code: await freshCode('member', login, secret),
      })
    ).body.data.token as string

    const removed = await call('DELETE', '/api/v1/auth/mfa/totp', session(a, true), {
      method: 'totp',
      code: await freshCode('member', login, secret),
    })
    expect(removed.status, removed.text).toBe(200)
    expect(removed.body.data).toMatchObject({ removed: true, sessionsRevoked: 2 })
    // B is not raised to full access by the factor going away: it is gone.
    expect((await call('GET', '/api/v1/auth/session', session(b.token))).status).toBe(401)
    expect((await call('GET', '/api/v1/identity', session(b.token))).status).toBe(401)
    expect((await call('GET', '/api/v1/identity', session(c))).status).toBe(401)
    expect((await call('GET', '/api/v1/identity', session(a))).status).toBe(200)
    const rows = (await audit('auth.mfa.removed', since)).filter((e) => e.actor_id === login)
    expect(rows[0].details).toMatchObject({ sessionsRevoked: 2 })
  })

  it('regenerating and removing need a code; removal notifies', async () => {
    const since = new Date(Date.now() - 1000)
    const { login, credential } = await newMember('manage')
    const { secret, recoveryCodes, token } = await enroll(
      (await signIn(login, credential)).token,
      credential
    )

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
    expect(removed.body.data).toEqual({
      removed: true,
      lastFactor: true,
      recoveryCodesDeleted: 9,
      sessionsRevoked: 0,
    })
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
    expect(rows[0].details).toMatchObject({
      method: 'totp',
      verifiedWith: 'recovery',
      sessionsRevoked: 0,
    })
    const sent = (await deliveries('auth.mfa.removed', since)).filter((p) => p.data.login === login)
    expect(sent).toHaveLength(1)
    expect(sent[0].data.reason).toBe('removed_by_owner')
  })

  it('regenerating recovery codes cannot resurrect them across factor removal', async () => {
    const { login, credential } = await newMember('regen-removal-race')
    const { secret, token: attacker } = await enroll(
      (await signIn(login, credential)).token,
      credential
    )
    // The owner's own fully verified session, used for the remediation.
    const owner0 = await signIn(login, credential)
    const owner = (
      await call('POST', '/api/v1/auth/verify', session(owner0.token, true), {
        method: 'totp',
        code: await freshCode('member', login, secret),
      })
    ).body.data.token as string

    // Pin the mutation-ordering lock: the regeneration passes its
    // pre-transaction checks while the factor still exists and must then
    // wait inside its transaction, because removal takes the same lock.
    const release = await holdFactorLock(login)
    let regenSettled = false
    const regen = call('POST', '/api/v1/auth/mfa/recovery-codes', session(attacker, true), {
      method: 'totp',
      code: await freshCode('member', login, secret),
    }).finally(() => {
      regenSettled = true
    })
    await sleep(300)
    expect(regenSettled).toBe(false)
    const removal = call('DELETE', '/api/v1/auth/mfa/totp', session(owner, true), {
      method: 'totp',
      code: await freshCode('member', login, secret),
    })
    await sleep(300)
    await release()
    const [regenRes, removalRes] = await Promise.all([regen, removal])
    expect(removalRes.status, removalRes.text).toBe(200)
    // Whichever transaction the lock admits first, the outcome is safe:
    // either removal ran first and the regeneration is refused, or the
    // regeneration slipped in and removal deletes its codes along with the
    // factor. Never may codes survive the removal.
    expect([200, 404]).toContain(regenRes.status)
    const { rows: factors } = await pool.query(
      `select 1 from plane_mfa_totp where principal_kind='member' and login=$1
        and confirmed_at is not null`,
      [login]
    )
    expect(factors).toHaveLength(0)
    const { rows: codes } = await pool.query(
      `select 1 from plane_mfa_recovery_codes where principal_kind='member' and login=$1`,
      [login]
    )
    expect(codes).toHaveLength(0)
    // The revocation side of the remediation landed as well.
    expect((await call('GET', '/api/v1/auth/session', session(attacker))).status).toBe(401)
  })

  it('regenerating recovery codes re-checks the session inside the transaction', async () => {
    const since = new Date(Date.now() - 1000)
    const { login, credential } = await newMember('regen-session-race')
    const { secret, token: attacker } = await enroll(
      (await signIn(login, credential)).token,
      credential
    )

    const release = await holdFactorLock(login)
    let regenSettled = false
    const regen = call('POST', '/api/v1/auth/mfa/recovery-codes', session(attacker, true), {
      method: 'totp',
      code: await freshCode('member', login, secret),
    }).finally(() => {
      regenSettled = true
    })
    await sleep(300)
    expect(regenSettled).toBe(false)
    // The revocation lands while the regeneration is pinned; a session that
    // died mid-flight must not still mint recovery codes when it unblocks.
    await pool.query('update plane_console_sessions set revoked_at=now() where id_hash=$1', [
      sha256(attacker),
    ])
    await release()
    const res = await regen
    expect(res.status, res.text).toBe(401)
    expect(res.body.error.code).toBe('OF_SESSION_INVALID')
    // Nothing was reissued: no audit row, and the enrollment set is
    // untouched (still ten unused codes — a regeneration replaces them).
    const regenRows = (await audit('auth.recovery_codes.regenerated', since)).filter(
      (e) => e.actor_id === login
    )
    expect(regenRows).toHaveLength(0)
    const { rows: codes } = await pool.query(
      `select 1 from plane_mfa_recovery_codes where principal_kind='member' and login=$1
        and used_at is null`,
      [login]
    )
    expect(codes).toHaveLength(10)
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
    await enroll((await signIn(login, credential)).token, credential)
    const refused = await call('GET', '/api/v1/identity', basic)
    expect(refused.status).toBe(401)
    expect(refused.body.error.code).toBe('OF_BASIC_AUTH_DISABLED')
    // As a Bearer token it is refused too: only console sign-in takes it now
    // (memberCredential.e2e.test.ts covers the rest).
    const bearer = await call('GET', '/api/v1/identity', { authorization: `Bearer ${credential}` })
    expect(bearer.status).toBe(403)
    expect(bearer.body.error.code).toBe('OF_MEMBER_CREDENTIAL_REQUIRES_SESSION')
  })

  it('the master can reset a member’s factor; it ends that member’s sessions', async () => {
    const since = new Date(Date.now() - 1000)
    const { login, credential } = await newMember('reset')
    const { token } = await enroll((await signIn(login, credential)).token, credential)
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
    // A console older than the legacy marker still sends this header on its
    // proxied mutations; the plane must treat it as the same Basic relay.
    const oldConsoleMutation = { ...admin, 'x-openflare-console-request': '1' }
    const beforeEnroll = await call('POST', '/api/v1/teams', oldConsoleMutation, {
      teamId: `mfa-skew-before-${suffix}`,
      name: 'MFA skew before',
    })
    expect(beforeEnroll.status, beforeEnroll.text).toBeLessThan(300)
    const first = await signIn('admin', PASSWORD)
    const { secret } = await enroll(first.token, PASSWORD)

    // The console proxy marks requests it authorized with Basic credentials.
    const refused = await call('GET', '/api/v1/teams', legacy)
    expect(refused.status).toBe(401)
    expect(refused.body.error.code).toBe('OF_BASIC_AUTH_DISABLED')
    const skewRefused = await call('POST', '/api/v1/teams', oldConsoleMutation, {
      teamId: `mfa-skew-after-${suffix}`,
      name: 'MFA skew after',
    })
    expect(skewRefused.status).toBe(401)
    expect(skewRefused.body.error.code).toBe('OF_BASIC_AUTH_DISABLED')
    // The master token itself (automation, the console's own calls) is unaffected.
    expect((await call('GET', '/api/v1/teams', admin)).status).toBe(200)
    const directMutation = await call('POST', '/api/v1/teams', admin, {
      teamId: `mfa-skew-direct-${suffix}`,
      name: 'MFA skew direct',
    })
    expect(directMutation.status, directMutation.text).toBeLessThan(300)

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
