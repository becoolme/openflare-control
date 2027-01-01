/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Passwordless, usernameless sign-in with a discoverable passkey against a
 * real Postgres (`POST /auth/passkey/options` + `POST /auth/passkey/sign-in`),
 * driven by a software authenticator: the full (aal=2) session it opens,
 * unknown credentials, missing or wrong user handles, user verification and
 * origin checks, disabled users, replayed / swapped / expired challenges,
 * signature-counter regressions, and the sign-in lock it shares with the
 * password path.
 */
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import {
  ORIGIN,
  RP_ID,
  SoftAuthenticator,
  b64url,
  sha256,
  type Ceremony,
} from './testing/softAuthenticator.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'pl-admin-token-0123456789abcdef01234'
const PASSWORD = 'pl-console-password-0123456789abcdef'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

type Headers = Record<string, string>

maybe('passwordless passkey sign-in e2e', () => {
  let app: ReturnType<typeof createApp>
  let unconfigured: ReturnType<typeof createApp>
  let pool: Pool
  const suffix = Date.now().toString(36)
  const team = `pl-${suffix}`.slice(0, 40)
  const admin: Headers = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }
  const session = (token: string): Headers => ({
    authorization: `Session ${token}`,
    'content-type': 'application/json',
    'x-openflare-console-request': '1',
  })
  const bearer = (credential: string): Headers => ({ authorization: `Bearer ${credential}` })

  async function call(
    method: string,
    path: string,
    headers: Headers,
    body?: unknown,
    target = app
  ) {
    const res = await target.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    let json: any
    try {
      json = JSON.parse(text)
    } catch {
      // ignore: error responses may be non-JSON; the test asserts on text instead
      json = null
    }
    return { status: res.status, headers: res.headers, body: json, text }
  }

  async function ok(method: string, path: string, body?: unknown): Promise<any> {
    const res = await call(method, path, admin, body)
    expect(res.status, `${method} ${path}: ${res.text}`).toBeLessThan(300)
    return res.body
  }

  async function newMember(name: string) {
    const login = `pl-${name}-${suffix}`.slice(0, 60)
    const created = await ok('POST', '/api/v1/members', { login, teamId: team, role: 'viewer' })
    return { login, credential: created.data.credential as string }
  }

  async function signIn(login: string, password: string) {
    const res = await call(
      'POST',
      '/api/v1/auth/sign-in',
      { 'content-type': 'application/json' },
      { login, password }
    )
    expect(res.status, res.text).toBe(201)
    return res.body.data as { token: string }
  }

  /** Register `authenticator` from `token`'s session. */
  async function register(
    token: string,
    password: string,
    authenticator: SoftAuthenticator,
    nickname: string
  ) {
    const options = await call('POST', '/api/v1/auth/mfa/passkeys/options', session(token), {
      password,
    })
    expect(options.status, options.text).toBe(201)
    const res = await call('POST', '/api/v1/auth/mfa/passkeys', session(token), {
      nickname,
      response: authenticator.register(options.body.data.options),
    })
    expect(res.status, res.text).toBe(200)
    return res.body.data as { token: string; passkey: { id: string } }
  }

  async function verifyOptions(token: string, purpose: 'sign_in' | 'step_up') {
    const res = await call('POST', '/api/v1/auth/verify/options', session(token), { purpose })
    expect(res.status, res.text).toBe(200)
    return res.body.data.options
  }

  /** A two-step sign-in (password, then the passkey as second factor). */
  async function signInWithPasskey(
    login: string,
    password: string,
    authenticator: SoftAuthenticator
  ) {
    const pending = await signIn(login, password)
    const options = await verifyOptions(pending.token, 'sign_in')
    const res = await call('POST', '/api/v1/auth/verify', session(pending.token), {
      method: 'passkey',
      response: authenticator.assert(options),
    })
    expect(res.status, res.text).toBe(200)
    return res.body.data.token as string
  }

  /** Confirm the factor again on `token`'s session (an unbound step-up). */
  async function confirmFactor(token: string, authenticator: SoftAuthenticator) {
    const res = await call('POST', '/api/v1/auth/verify', session(token), {
      purpose: 'step_up',
      method: 'passkey',
      response: authenticator.assert(await verifyOptions(token, 'step_up')),
    })
    expect(res.status, res.text).toBe(200)
  }

  async function audit(action: string, since: Date, outcome = 'success'): Promise<any[]> {
    const { rows } = await pool.query(
      `select action, outcome, actor_kind, actor_id, resource_id, details
         from plane_audit_events
        where action=$1 and outcome=$3 and occurred_at >= $2 order by id`,
      [action, since, outcome]
    )
    return rows
  }

  const sessionWorks = async (token: string) =>
    (await call('GET', '/api/v1/auth/session', session(token))).status === 200

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    const base = {
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      consolePassword: PASSWORD,
      signing: resolvePlaneSigningKey('pl-signing-secret-test-0000000000001'),
      secrets: createSecretsCipher('pl-secrets-key-test-000000000000001'),
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
    }
    app = createApp({ ...base, consolePublicOrigin: ORIGIN })
    unconfigured = createApp(base)
    await ok('POST', '/api/v1/teams', { teamId: team, name: team })
  })

  afterAll(async () => {
    await pool?.end()
  })

  const json: Headers = { 'content-type': 'application/json' }

  async function passwordlessOptions(target = app, headers: Headers = json) {
    return call('POST', '/api/v1/auth/passkey/options', headers, {}, target)
  }

  /** Ask for options, answer them with `authenticator`, send it. */
  async function passwordless(
    authenticator: SoftAuthenticator,
    ceremony: Ceremony = {},
    mutate?: (body: { pendingId: string; response: any }) => void
  ) {
    const options = await passwordlessOptions()
    expect(options.status, options.text).toBe(200)
    const body = {
      pendingId: options.body.data.pendingId as string,
      response: authenticator.assert(options.body.data.options, ceremony),
    }
    mutate?.(body)
    const res = await call('POST', '/api/v1/auth/passkey/sign-in', json, body)
    return { ...res, request: body }
  }

  async function memberWithPasskey(name: string, zeroCounter = false) {
    const member = await newMember(name)
    const key = new SoftAuthenticator(zeroCounter)
    const registered = await register(
      (await signIn(member.login, member.credential)).token,
      member.credential,
      key,
      'Laptop'
    )
    return { ...member, key, passkeyId: registered.passkey.id }
  }

  it('issues usernameless options bound to a fresh pending sign-in', async () => {
    const res = await passwordlessOptions()
    expect(res.status, res.text).toBe(200)
    const { options, pendingId, expiresAt } = res.body.data
    expect(pendingId).toMatch(/^ofpp_[0-9a-f]{64}$/)
    expect(options.rpId).toBe(RP_ID)
    expect(options.userVerification).toBe('required')
    expect(options.allowCredentials ?? []).toEqual([])
    expect(options.timeout).toBe(300_000)
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now() + 290_000)
    // Only the pending id's hash is stored.
    const { rows } = await pool.query(
      'select pending_hash from plane_passkey_sign_in_challenges where challenge=$1',
      [options.challenge]
    )
    expect(rows).toEqual([{ pending_hash: sha256(pendingId).toString('hex') }])

    // Same credential-header rule as password sign-in.
    const { login, credential } = await newMember('pl-header')
    const { token } = await signIn(login, credential)
    const refused = await passwordlessOptions(app, session(token))
    expect(refused.status).toBe(403)
    expect(refused.body.error.code).toBe('OF_SIGN_IN_AUTHORIZATION_REFUSED')
    expect((await passwordlessOptions(app, { ...json, ...bearer(ADMIN) })).status).toBe(200)

    // No relying party: unavailable, with the reason.
    const unavailable = await passwordlessOptions(unconfigured)
    expect(unavailable.status).toBe(409)
    expect(unavailable.body.error.code).toBe('OF_PASSKEYS_UNAVAILABLE')
  })

  it('a discoverable passkey alone opens a verified (aal=2) session', async () => {
    const since = new Date(Date.now() - 1000)
    const { login, key, passkeyId } = await memberWithPasskey('pl-ok')
    const res = await passwordless(key)
    expect(res.status, res.text).toBe(201)
    const data = res.body.data
    expect(data).toMatchObject({
      principal: { kind: 'member', login },
      secondFactorRequired: false,
      secondFactorMethods: [],
      enrollmentRequired: false,
      // A member without a password of its own is still asked to set one.
      passwordSetupRequired: true,
      session: { aal: 2, current: true },
    })
    expect(data.token).toMatch(/^ofs_[0-9a-f]{64}$/)
    // Not pending: a route outside the pending list works, and the fresh
    // step-up time opens the grace window like the two-step path does.
    expect((await call('GET', '/api/v1/auth/sessions', session(data.token))).status).toBe(200)
    const { rows } = await pool.query(
      `select aal, step_up_at is not null as stepped, credential_fingerprint
         from plane_console_sessions where login=$1 and aal=2 and revoked_at is null
        order by created_at desc limit 1`,
      [login]
    )
    expect(rows[0]).toMatchObject({ aal: 2, stepped: true })
    const [member] = (
      await pool.query('select credential_hash from plane_members where login=$1', [login])
    ).rows
    expect(rows[0].credential_fingerprint).toBe(member.credential_hash)
    const audited = (await audit('auth.sign_in', since)).filter((r) => r.actor_id === login)
    expect(audited.at(-1)).toMatchObject({
      actor_kind: 'member',
      details: expect.objectContaining({ method: 'passkey', aal: 2, passkeyId }),
    })
    const { rows: used } = await pool.query(
      'select sign_count, last_used_at is not null as used from plane_mfa_passkeys where id=$1',
      [passkeyId]
    )
    expect(Number(used[0].sign_count)).toBe(key.counter)
    expect(used[0].used).toBe(true)
  })

  it('an admin-kind user with a password signs in under its own session epoch', async () => {
    const { login, credential, key } = await memberWithPasskey('pl-admin')
    const password = 'passwordless admin passphrase ok'
    const token = await signInWithPasskey(login, credential, key)
    await confirmFactor(token, key)
    const changed = await call('POST', '/api/v1/auth/password', session(token), {
      currentPassword: credential,
      newPassword: password,
    })
    expect(changed.status, changed.text).toBe(200)
    expect((await call('PATCH', `/api/v1/users/${login}`, admin, { role: 'admin' })).status).toBe(
      200
    )
    const res = await passwordless(key)
    expect(res.status, res.text).toBe(201)
    expect(res.body.data).toMatchObject({
      principal: { kind: 'admin', login },
      passwordSetupRequired: false,
    })
    expect(await sessionWorks(res.body.data.token)).toBe(true)
    // Changing the password (a new session epoch) elsewhere ends it, as
    // for any other session of this user.
    const other = (await passwordless(key)).body.data.token as string
    await confirmFactor(other, key)
    const again = await call('POST', '/api/v1/auth/password', session(other), {
      currentPassword: password,
      newPassword: `${password} rotated`,
    })
    expect(again.status, again.text).toBe(200)
    expect(await sessionWorks(res.body.data.token)).toBe(false)
  })

  it('refuses an unknown credential, a missing or wrong user handle, and no UV', async () => {
    const since = new Date(Date.now() - 1000)
    const unknown = new SoftAuthenticator()
    const res = await passwordless(unknown, { userHandle: 'AAAA' })
    expect(res.status, res.text).toBe(401)
    expect(res.body.error.code).toBe('OF_PASSKEY_SIGN_IN_FAILED')
    const failures = await audit('auth.sign_in_failed', since, 'failed')
    expect(failures.at(-1)).toMatchObject({
      actor_id: '',
      details: expect.objectContaining({ method: 'passkey', reason: 'unknown_credential' }),
    })

    const { login, key } = await memberWithPasskey('pl-refuse')
    for (const [ceremony, reason] of [
      [{ userHandle: null }, 'user_handle_missing'],
      [{ userHandle: b64url(randomBytes(32)) }, 'user_handle_mismatch'],
      [{ uv: false }, 'verification_failed'],
      [{ origin: 'https://evil.example.test' }, 'verification_failed'],
    ] as const) {
      const refused = await passwordless(key, ceremony)
      expect(refused.status, reason).toBe(401)
      expect(refused.body.error.code).toBe('OF_PASSKEY_SIGN_IN_FAILED')
      const rows = (await audit('auth.sign_in_failed', since, 'failed')).filter(
        (r) => r.actor_id === login
      )
      expect(rows.at(-1).details).toMatchObject({ method: 'passkey', reason })
    }
    // The refusals counted against the login: a fifth failure locks it,
    // for the password path as well.
    const locked = await passwordless(key, { uv: false })
    expect(locked.status).toBe(429)
    expect(locked.body.error.code).toBe('OF_SIGN_IN_RATE_LIMITED')
    const good = await passwordless(key)
    expect(good.status).toBe(429)
    const password = await call('POST', '/api/v1/auth/sign-in', json, {
      login,
      password: 'whatever',
    })
    expect(password.status).toBe(429)
  })

  it('refuses a disabled user, even with a valid assertion', async () => {
    const since = new Date(Date.now() - 1000)
    const { login, key } = await memberWithPasskey('pl-disabled')
    const disabled = await call('PATCH', `/api/v1/users/${login}`, admin, { disabled: true })
    expect(disabled.status, disabled.text).toBe(200)
    const res = await passwordless(key)
    expect(res.status, res.text).toBe(401)
    expect(res.body.error.code).toBe('OF_PASSKEY_SIGN_IN_FAILED')
    const rows = (await audit('auth.sign_in_failed', since, 'failed')).filter(
      (r) => r.actor_id === login
    )
    expect(rows.at(-1).details).toMatchObject({ reason: 'user_disabled' })
  })

  it('a challenge is single-use and bound to its pending sign-in', async () => {
    const since = new Date(Date.now() - 1000)
    const { key } = await memberWithPasskey('pl-replay')
    const first = await passwordless(key)
    expect(first.status, first.text).toBe(201)
    const replayed = await call('POST', '/api/v1/auth/passkey/sign-in', json, first.request)
    expect(replayed.status).toBe(401)
    expect(replayed.body.error.code).toBe('OF_PASSKEY_SIGN_IN_EXPIRED')

    // Another pending id cannot answer this challenge, and the attempt
    // spends it.
    const other = (await passwordlessOptions()).body.data.pendingId as string
    const swapped = await passwordless(key, {}, (body) => {
      body.pendingId = other
    })
    expect(swapped.status).toBe(401)
    expect(swapped.body.error.code).toBe('OF_PASSKEY_SIGN_IN_EXPIRED')
    const retried = await call('POST', '/api/v1/auth/passkey/sign-in', json, swapped.request)
    expect(retried.status).toBe(401)

    // An expired challenge is refused too.
    const options = (await passwordlessOptions()).body.data
    await pool.query(
      `update plane_passkey_sign_in_challenges set expires_at = now() - interval '1 second'
        where challenge=$1`,
      [options.options.challenge]
    )
    const expired = await call('POST', '/api/v1/auth/passkey/sign-in', json, {
      pendingId: options.pendingId,
      response: key.assert(options.options),
    })
    expect(expired.status).toBe(401)
    expect(expired.body.error.code).toBe('OF_PASSKEY_SIGN_IN_EXPIRED')
    const rows = (await audit('auth.sign_in_failed', since, 'failed')).filter(
      (r) => r.details?.reason === 'unknown_challenge'
    )
    expect(rows.length).toBeGreaterThanOrEqual(3)
  })

  it('refuses a signature-counter regression; zero-counter passkeys still work', async () => {
    const since = new Date(Date.now() - 1000)
    const { login, key } = await memberWithPasskey('pl-counter')
    expect((await passwordless(key)).status).toBe(201)
    const before = key.counter
    const regressed = await passwordless(key, { counter: before - 1 })
    expect(regressed.status, regressed.text).toBe(401)
    expect(regressed.body.error.code).toBe('OF_PASSKEY_SIGN_IN_FAILED')
    const rows = (await audit('auth.sign_in_failed', since, 'failed')).filter(
      (r) => r.actor_id === login
    )
    expect(rows.at(-1).details).toMatchObject({ reason: 'sign_count_regression' })
    const { rows: stored } = await pool.query(
      `select sign_count from plane_mfa_passkeys where principal_kind='member' and login=$1`,
      [login]
    )
    expect(Number(stored[0].sign_count)).toBe(before)

    const synced = await memberWithPasskey('pl-zero', true)
    expect((await passwordless(synced.key)).status).toBe(201)
    expect((await passwordless(synced.key)).status).toBe(201)
  })
})
