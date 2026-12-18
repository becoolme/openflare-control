/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Changing your own email through `PATCH /api/v1/auth/profile` against a
 * real Postgres. Email is where self-service password reset links go, so the
 * change proves the current password (or, while the user has none, its
 * legacy credential or a fresh second-factor confirmation); wrong answers
 * share the re-auth buckets of `POST /api/v1/auth/password`; the user's open
 * self-service reset links are spent; the old address gets a notice through
 * a fake SMTP sender. Display-name changes and owner/admin edits through
 * `PATCH /api/v1/users/:login` need no proof.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import type { BundleStore } from 'openflare-control'
import { testMetricsStore } from './metrics/testing.js'
import { base32Decode, hotp, totpStep } from './mfa/totp.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'profile-email-admin-token-0123456789ab'
const ORIGIN = 'https://console.profile-email.test'
const PASSWORD = 'profile-email-password-0123456789'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

type Headers = Record<string, string>
interface Mail {
  to: string[]
  subject: string
  text: string
}

const NOTICE = 'Your OpenFlare console email address was changed'

maybe('profile email change e2e', () => {
  let app: ReturnType<typeof createApp>
  let pool: Pool
  const mail: Mail[] = []
  const suffix = Date.now().toString(36)
  const team = `pe-t-${suffix}`.slice(0, 40)
  const user = `pem-${suffix}`
  const other = `peo-${suffix}`
  const legacy = `pel-${suffix}`
  const email = (name: string) => `${name}@profile-email.test`
  const master: Headers = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }
  const anon: Headers = { 'content-type': 'application/json' }
  const session = (token: string): Headers => ({
    authorization: `Session ${token}`,
    'content-type': 'application/json',
    'x-openflare-console-request': '1',
  })

  async function call(method: string, path: string, headers: Headers, body?: unknown) {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: (await res.json().catch(() => null)) as any }
  }

  async function token(login: string, password: string): Promise<string> {
    const res = await call('POST', '/api/v1/auth/sign-in', anon, { login, password })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    return res.body.data.token
  }

  const profile = (headers: Headers, body: unknown) =>
    call('PATCH', '/api/v1/auth/profile', headers, body)

  const storedEmail = async (login: string) =>
    (await pool.query('select email from plane_users where login=$1', [login])).rows[0]?.email

  const lastAudit = async (login: string, action: string) =>
    (
      await pool.query(
        `select details, outcome from plane_audit_events
          where resource_id=$1 and action=$2 order by id desc limit 1`,
        [login, action]
      )
    ).rows[0]

  /** Mail is sent after the response: wait for it. */
  async function waitForMail(predicate: (m: Mail) => boolean): Promise<Mail> {
    for (let i = 0; i < 100; i++) {
      const found = mail.find(predicate)
      if (found) return found
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error('expected mail was not sent')
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    await pool.query('delete from plane_step_up_policy where id = 1')
    app = createApp({
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      consolePassword: 'profile-email-console-password-01234',
      consolePublicOrigin: ORIGIN,
      signing: resolvePlaneSigningKey('profile-email-signing-secret-000001'),
      secrets: createSecretsCipher('profile-email-secrets-key-0000000001'),
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
      notifications: {
        smtp: {
          host: 'smtp.profile-email.test',
          port: 587,
          secure: false,
          requireTls: true,
          from: 'x@y',
        },
        emailSender: async (_config, message) => {
          mail.push(message)
        },
      },
    })
    expect((await call('POST', '/api/v1/teams', master, { teamId: team, name: team })).status).toBe(
      201
    )
    for (const login of [user, other]) {
      const res = await call('POST', '/api/v1/users', master, {
        login,
        role: 'member',
        password: PASSWORD,
        email: email(login),
      })
      expect(res.status, JSON.stringify(res.body)).toBe(201)
    }
  })

  it('a display name change needs no proof and sends no notice', async () => {
    const res = await profile(session(await token(user, PASSWORD)), { displayName: 'Profile M' })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.data).toMatchObject({ displayName: 'Profile M', email: email(user) })
    // Sending the current email again changes nothing and needs no proof.
    const same = await profile(session(await token(user, PASSWORD)), { email: email(user) })
    expect(same.status, JSON.stringify(same.body)).toBe(200)
    expect(mail.some((m) => m.subject === NOTICE)).toBe(false)
  })

  it('an email change without the current password is refused', async () => {
    const headers = session(await token(user, PASSWORD))
    const missing = await profile(headers, { email: email(`${user}-x`) })
    expect(missing.status, JSON.stringify(missing.body)).toBe(403)
    expect(missing.body.error.code).toBe('OF_REAUTH_REQUIRED')
    const cleared = await profile(headers, { email: null })
    expect(cleared.status).toBe(403)
    expect(cleared.body.error.code).toBe('OF_REAUTH_REQUIRED')
    const wrong = await profile(headers, {
      email: email(`${user}-x`),
      currentPassword: 'not the password at all',
    })
    expect(wrong.status, JSON.stringify(wrong.body)).toBe(401)
    expect(wrong.body.error.code).toBe('OF_REAUTH_FAILED')
    expect(await lastAudit(user, 'auth.reauth.failed')).toMatchObject({
      outcome: 'failed',
      details: { method: 'password', purpose: 'email_change' },
    })
    expect(await storedEmail(user)).toBe(email(user))
    // Taken addresses are still refused once the password is proven.
    const taken = await profile(headers, { email: email(other), currentPassword: PASSWORD })
    expect(taken.status).toBe(409)
    expect(taken.body.error.code).toBe('OF_USER_EMAIL_TAKEN')
    await pool.query("delete from plane_mfa_attempts where principal_kind='member' and login=$1", [
      user,
    ])
  })

  it('wrong answers share the password-change buckets', async () => {
    const headers = session(await token(user, PASSWORD))
    for (let i = 0; i < 3; i++) {
      const res = await call('POST', '/api/v1/auth/password', headers, {
        currentPassword: 'not the password at all',
        newPassword: 'a brand new password 0123456789',
      })
      expect(res.status).toBe(401)
    }
    let last = { status: 0, body: null as any }
    for (let i = 0; i < 3 && last.status !== 429; i++) {
      last = await profile(headers, {
        email: email(`${user}-x`),
        currentPassword: 'not the password at all',
      })
    }
    expect(last.status, JSON.stringify(last.body)).toBe(429)
    expect(last.body.error.code).toBe('OF_SECOND_FACTOR_RATE_LIMITED')
    // Locked: even the right password waits.
    const locked = await profile(headers, { email: email(`${user}-x`), currentPassword: PASSWORD })
    expect(locked.status).toBe(429)
    expect(await storedEmail(user)).toBe(email(user))
    await pool.query("delete from plane_mfa_attempts where principal_kind='member' and login=$1", [
      user,
    ])
  })

  it('the current password changes the email, spends self-service links and notifies', async () => {
    // A self-service link (emailed to the current address) and one an admin generated.
    expect(
      (await call('POST', '/api/v1/auth/password-reset', anon, { email: email(user) })).status
    ).toBe(202)
    const resetMail = await waitForMail(
      (m) => m.to.includes(email(user)) && m.subject.startsWith('Reset')
    )
    const emailed = resetMail.text.match(/ofr_[0-9a-f]{64}/)![0]
    const handed = await call('POST', `/api/v1/users/${user}/password-reset-link`, master)
    expect(handed.status, JSON.stringify(handed.body)).toBe(201)

    const headers = session(await token(user, PASSWORD))
    const changed = await profile(headers, {
      email: email(`${user}-new`).toUpperCase(),
      currentPassword: PASSWORD,
    })
    expect(changed.status, JSON.stringify(changed.body)).toBe(200)
    expect(changed.body.data.email).toBe(email(`${user}-new`))
    expect(await lastAudit(user, 'user.profile.update')).toMatchObject({
      details: {
        email: email(`${user}-new`),
        previousEmail: email(user),
        emailProof: 'password',
        resetLinksSpent: 1,
      },
    })
    const notice = await waitForMail((m) => m.subject === NOTICE)
    expect(notice.to).toEqual([email(user)])
    expect(notice.text).toContain(`"${user}"`)
    expect(notice.text).toContain(ORIGIN)
    expect(notice.text).not.toContain(email(`${user}-new`))

    // The emailed link no longer works; the handed-over one still does.
    const spent = await call('POST', '/api/v1/auth/password-reset/complete', anon, {
      token: emailed,
      password: 'a reset password 0123456789 ok',
    })
    expect(spent.status).toBe(404)
    expect(spent.body.error.code).toBe('OF_PASSWORD_RESET_INVALID')
    const open = await pool.query(
      'select count(*)::int as n from plane_password_resets where token_hash=$1 and used_at is null',
      [createHash('sha256').update(handed.body.data.token).digest('hex')]
    )
    expect(open.rows[0].n).toBe(1)
    // The session that made the change goes on.
    expect((await call('GET', '/api/v1/auth/profile', headers)).status).toBe(200)
  })

  it('a user without a password proves its legacy credential or a fresh second factor', async () => {
    const created = await call('POST', '/api/v1/members', master, {
      login: legacy,
      teamId: team,
      role: 'viewer',
    })
    expect(created.status, JSON.stringify(created.body)).toBeLessThan(300)
    const credential = created.body.data.credential as string
    const first = session(await token(legacy, credential))

    const missing = await profile(first, { email: email(legacy) })
    expect(missing.status).toBe(403)
    expect(missing.body.error.code).toBe('OF_REAUTH_REQUIRED')
    const withCredential = await profile(first, {
      email: email(legacy),
      currentPassword: credential,
    })
    expect(withCredential.status, JSON.stringify(withCredential.body)).toBe(200)
    expect(await lastAudit(legacy, 'user.profile.update')).toMatchObject({
      details: { emailProof: 'legacy_credential', previousEmail: null },
    })
    // There was no old address to notify.
    expect(mail.some((m) => m.subject === NOTICE && m.to.includes(email(legacy)))).toBe(false)

    // Enroll an authenticator app.
    const started = await call('POST', '/api/v1/auth/mfa/totp', first, { password: credential })
    expect(started.status, JSON.stringify(started.body)).toBe(201)
    const secret = started.body.data.secret as string
    const confirmed = await call('POST', '/api/v1/auth/mfa/totp/confirm', first, {
      code: hotp(base32Decode(secret), totpStep(Date.now())),
    })
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200)
    const verifiedToken = confirmed.body.data.token as string
    const verified = session(verifiedToken)
    // Confirm it's you: renews the session's second-factor proof.
    await pool.query('update plane_mfa_totp set last_step=null where login=$1', [legacy])
    const stepUp = await call('POST', '/api/v1/auth/verify', verified, {
      purpose: 'step_up',
      method: 'totp',
      code: hotp(base32Decode(secret), totpStep(Date.now())),
    })
    expect(stepUp.status, JSON.stringify(stepUp.body)).toBe(200)
    const viaStepUp = await profile(verified, { email: email(`${legacy}-2`) })
    expect(viaStepUp.status, JSON.stringify(viaStepUp.body)).toBe(200)
    expect(await lastAudit(legacy, 'user.profile.update')).toMatchObject({
      details: { emailProof: 'step_up', previousEmail: email(legacy) },
    })
    const notice = await waitForMail((m) => m.subject === NOTICE && m.to.includes(email(legacy)))
    expect(notice.text).toContain(`"${legacy}"`)

    // Once the confirmation is stale, and the step-up policy does not ask
    // for a new one, the handler still wants a proof.
    await pool.query(
      `update plane_console_sessions set step_up_at = now() - interval '1 hour' where id_hash=$1`,
      [createHash('sha256').update(verifiedToken).digest('hex')]
    )
    const policy = await call('PUT', '/api/v1/auth/step-up/policy', master, {
      actions: { 'auth.profile.update': 'off' },
    })
    expect(policy.status, JSON.stringify(policy.body)).toBe(200)
    try {
      const stale = await profile(verified, { email: email(`${legacy}-3`) })
      expect(stale.status, JSON.stringify(stale.body)).toBe(403)
      expect(stale.body.error.code).toBe('OF_REAUTH_REQUIRED')
      expect(await storedEmail(legacy)).toBe(email(`${legacy}-2`))
    } finally {
      await pool.query('delete from plane_step_up_policy where id = 1')
    }
  })

  it('owner and admin edits of another user need no proof', async () => {
    const before = mail.length
    const res = await call('PATCH', `/api/v1/users/${other}`, master, {
      email: email(`${other}-moved`),
    })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.data.email).toBe(email(`${other}-moved`))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(mail.slice(before).some((m) => m.subject === NOTICE)).toBe(false)
  })
})
