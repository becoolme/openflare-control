/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Invitations and password reset links against a real Postgres: inviting a
 * member into a team and an admin, the link emailed through a fake SMTP
 * sender, inspecting and accepting it (single use, revocable, owner-only for
 * admins), an existing member user taking a team grant, and password resets
 * by email and by an admin-generated link ending every session while second
 * factors and the 202 answer for unknown addresses stay.
 */
import { readFile } from 'node:fs/promises'
import { beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import type { BundleStore } from 'openflare-control'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'invites-admin-token-0123456789abcdef00'
const ORIGIN = 'https://console.invites.test'
const PASSWORD = 'invites-user-password-0123456789'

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

maybe('invites and password resets e2e', () => {
  let app: ReturnType<typeof createApp>
  let pool: Pool
  const mail: Mail[] = []
  const suffix = Date.now().toString(36)
  const team = `inv-t-${suffix}`.slice(0, 40)
  const owner = `invo-${suffix}`
  const admin = `inva-${suffix}`
  const newMember = `invm-${suffix}`
  const newAdmin = `invn-${suffix}`
  const existing = `inve-${suffix}`
  const email = (name: string) => `${name}@invites.test`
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

  async function signIn(login: string, password: string) {
    return call('POST', '/api/v1/auth/sign-in', anon, { login, password })
  }

  async function token(login: string, password: string): Promise<string> {
    const res = await signIn(login, password)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    return res.body.data.token
  }

  const lastLink = (to: string): string => {
    const message = [...mail].reverse().find((m) => m.to.includes(to))
    expect(message, `no mail to ${to}`).toBeTruthy()
    const match = message!.text.match(/https:\/\/\S+\/(ofi_|ofr_)[0-9a-f]{64}/)
    expect(match).toBeTruthy()
    return match![0].slice(match![0].lastIndexOf('/') + 1)
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      consolePassword: 'invites-console-password-0123456789',
      consolePublicOrigin: ORIGIN,
      signing: resolvePlaneSigningKey('invites-signing-secret-test-0000001'),
      secrets: createSecretsCipher('invites-secrets-key-test-000000001'),
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
      notifications: {
        smtp: {
          host: 'smtp.invites.test',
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
    for (const [login, role] of [
      [owner, 'owner'],
      [admin, 'admin'],
    ] as const) {
      const res = await call('POST', '/api/v1/users', master, {
        login,
        role,
        password: PASSWORD,
        email: email(login),
      })
      expect(res.status, JSON.stringify(res.body)).toBe(201)
    }
  })

  it('invites a member into a team; the emailed link creates the user once', async () => {
    const adminSession = session(await token(admin, PASSWORD))
    const created = await call('POST', '/api/v1/invites', adminSession, {
      email: email(newMember).toUpperCase(),
      teamId: team,
      teamRole: 'deployer',
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const data = created.body.data
    expect(data.emailSent).toBe(true)
    expect(data.url).toBe(`${ORIGIN}/invite/${data.token}`)
    expect(data.invite).toMatchObject({
      email: email(newMember),
      platformRole: 'member',
      teamId: team,
      teamRole: 'deployer',
      status: 'pending',
      createdBy: admin,
    })
    expect(lastLink(email(newMember))).toBe(data.token)

    const inspected = await call('POST', '/api/v1/invites/inspect', anon, { token: data.token })
    expect(inspected.status).toBe(200)
    expect(inspected.body.data).toMatchObject({
      email: email(newMember),
      teamName: team,
      teamRole: 'deployer',
      invitedBy: admin,
      existingUser: false,
    })

    const weak = await call('POST', '/api/v1/invites/accept', anon, {
      token: data.token,
      login: newMember,
      password: 'short',
    })
    expect(weak.body.error.code).toBe('OF_PASSWORD_WEAK')
    const reserved = await call('POST', '/api/v1/invites/accept', anon, {
      token: data.token,
      login: 'admin',
      password: PASSWORD,
    })
    expect(reserved.body.error.code).toBe('OF_USER_EXISTS')

    const accepted = await call('POST', '/api/v1/invites/accept', anon, {
      token: data.token,
      login: newMember,
      password: PASSWORD,
      displayName: 'New Member',
    })
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201)
    expect(accepted.body.data.user).toMatchObject({
      login: newMember,
      email: email(newMember),
      role: 'member',
      displayName: 'New Member',
      createdBy: admin,
      hasPassword: true,
    })
    const grant = await pool.query(
      'select role from plane_team_members where login=$1 and team_id=$2',
      [newMember, team]
    )
    expect(grant.rows).toEqual([{ role: 'deployer' }])
    const signedIn = await signIn(newMember, PASSWORD)
    expect(signedIn.status).toBe(201)
    expect(signedIn.body.data.principal).toMatchObject({ kind: 'member', login: newMember })

    const again = await call('POST', '/api/v1/invites/accept', anon, {
      token: data.token,
      login: `${newMember}x`,
      password: PASSWORD,
    })
    expect(again.status).toBe(404)
    expect(again.body.error.code).toBe('OF_INVITE_INVALID')

    const audit = await pool.query(
      `select actor_kind, actor_id from plane_audit_events
        where action='invite.accept' and resource_id=$1`,
      [data.invite.id]
    )
    expect(audit.rows).toEqual([{ actor_kind: 'member', actor_id: newMember }])
  })

  it('only owners invite admins; revoked invites stop working', async () => {
    const adminSession = session(await token(admin, PASSWORD))
    const refused = await call('POST', '/api/v1/invites', adminSession, {
      email: email(newAdmin),
      platformRole: 'admin',
    })
    expect(refused.status).toBe(403)
    expect(refused.body.error.code).toBe('OF_USERS_OWNER_REQUIRED')
    const teamAdmin = await call('POST', '/api/v1/invites', master, {
      email: email(newAdmin),
      platformRole: 'admin',
      teamId: team,
    })
    expect(teamAdmin.status).toBe(400)
    const taken = await call('POST', '/api/v1/invites', master, { email: email(admin) })
    expect(taken.body.error.code).toBe('OF_USER_EMAIL_TAKEN')

    const ownerSession = session(await token(owner, PASSWORD))
    const revokedInvite = await call('POST', '/api/v1/invites', ownerSession, {
      email: email(newAdmin),
      platformRole: 'admin',
    })
    expect(revokedInvite.status).toBe(201)
    const id = revokedInvite.body.data.invite.id
    expect((await call('DELETE', `/api/v1/invites/${id}`, adminSession)).body.error.code).toBe(
      'OF_USERS_OWNER_REQUIRED'
    )
    const revoked = await call('DELETE', `/api/v1/invites/${id}`, ownerSession)
    expect(revoked.status).toBe(200)
    expect(revoked.body.data.invite.status).toBe('revoked')
    expect(
      (
        await call('POST', '/api/v1/invites/inspect', anon, {
          token: revokedInvite.body.data.token,
        })
      ).status
    ).toBe(404)
    expect((await call('DELETE', `/api/v1/invites/${id}`, ownerSession)).status).toBe(409)

    const live = await call('POST', '/api/v1/invites', ownerSession, {
      email: email(newAdmin),
      platformRole: 'admin',
    })
    const accepted = await call('POST', '/api/v1/invites/accept', anon, {
      token: live.body.data.token,
      login: newAdmin,
      password: PASSWORD,
    })
    expect(accepted.status).toBe(201)
    expect(accepted.body.data.user.role).toBe('admin')
    const signedIn = await signIn(newAdmin, PASSWORD)
    expect(signedIn.body.data.principal).toMatchObject({ kind: 'admin', login: newAdmin })

    const list = await call('GET', '/api/v1/invites', adminSession)
    const statuses = list.body.data.invites
      .filter((i: any) => i.email === email(newAdmin))
      .map((i: any) => i.status)
      .sort()
    expect(statuses).toEqual(['accepted', 'revoked'])
    const memberSession = session(await token(newMember, PASSWORD))
    expect((await call('GET', '/api/v1/invites', memberSession)).status).toBe(403)
  })

  it('an existing member user takes the team grant of an invite to its email', async () => {
    const created = await call('POST', '/api/v1/users', master, {
      login: existing,
      role: 'member',
      password: PASSWORD,
      email: email(existing),
    })
    expect(created.status).toBe(201)
    const otherTeam = `${team}-b`
    await call('POST', '/api/v1/teams', master, { teamId: otherTeam, name: otherTeam })
    const invite = await call('POST', '/api/v1/invites', master, {
      email: email(existing),
      teamId: otherTeam,
    })
    expect(invite.status).toBe(201)
    const inviteToken = invite.body.data.token
    const inspected = await call('POST', '/api/v1/invites/inspect', anon, { token: inviteToken })
    expect(inspected.body.data.existingUser).toBe(true)
    // A new user cannot take an email that already has one.
    const asNew = await call('POST', '/api/v1/invites/accept', anon, {
      token: inviteToken,
      login: `${existing}x`,
      password: PASSWORD,
    })
    expect(asNew.body.error.code).toBe('OF_USER_EMAIL_TAKEN')

    const other = await call(
      'POST',
      '/api/v1/auth/invites/accept',
      session(await token(newMember, PASSWORD)),
      {
        token: inviteToken,
      }
    )
    expect(other.status).toBe(403)
    expect(other.body.error.code).toBe('OF_INVITE_EMAIL_MISMATCH')

    const accepted = await call(
      'POST',
      '/api/v1/auth/invites/accept',
      session(await token(existing, PASSWORD)),
      { token: inviteToken }
    )
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200)
    expect(accepted.body.data).toEqual({ teamId: otherTeam, teamRole: 'viewer' })
    const grant = await pool.query(
      'select role from plane_team_members where login=$1 and team_id=$2',
      [existing, otherTeam]
    )
    expect(grant.rows).toEqual([{ role: 'viewer' }])
  })

  it('resets a password by email: 202 for anyone, sessions end, the link works once', async () => {
    const unknown = await call('POST', '/api/v1/auth/password-reset', anon, {
      email: 'nobody@invites.test',
    })
    expect(unknown.status).toBe(202)
    expect(unknown.body.data).toEqual({ accepted: true, emailDelivery: true })
    // The sign-in pages learn the same thing before anyone submits.
    const setup = await call('GET', '/api/v1/setup', anon)
    expect(setup.body.data.emailDelivery).toBe(true)

    const before = session(await token(newMember, PASSWORD))
    // An `ofp_` key does not derive from the credential; the reset ends it.
    await pool.query(
      `insert into plane_member_api_keys (id, login, label, token_hash, token_prefix, expires_at)
       values ($1, $2, 'cli', $3, 'ofp_test', now() + interval '1 day')`,
      [`k${suffix}`.slice(0, 16), newMember, `h-${suffix}`]
    )
    const sent = mail.length
    const requested = await call('POST', '/api/v1/auth/password-reset', anon, {
      email: email(newMember),
    })
    expect(requested.status).toBe(202)
    await expect.poll(() => mail.length).toBe(sent + 1)
    const resetToken = lastLink(email(newMember))
    expect(resetToken.startsWith('ofr_')).toBe(true)

    const weak = await call('POST', '/api/v1/auth/password-reset/complete', anon, {
      token: resetToken,
      password: newMember,
    })
    expect(weak.body.error.code).toBe('OF_PASSWORD_WEAK')
    const next = `${PASSWORD}-reset`
    const done = await call('POST', '/api/v1/auth/password-reset/complete', anon, {
      token: resetToken,
      password: next,
    })
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect(done.body.data.login).toBe(newMember)
    expect(done.body.data.sessionsRevoked).toBeGreaterThan(0)
    expect((await call('GET', '/api/v1/auth/session', before)).status).toBe(401)
    const memberKeys = await pool.query(
      'select revoked_at from plane_member_api_keys where login=$1',
      [newMember]
    )
    expect(memberKeys.rows.map((r) => r.revoked_at !== null)).toEqual([true])
    expect((await signIn(newMember, PASSWORD)).status).toBe(401)
    expect((await signIn(newMember, next)).status).toBe(201)
    const reused = await call('POST', '/api/v1/auth/password-reset/complete', anon, {
      token: resetToken,
      password: `${next}-again`,
    })
    expect(reused.body.error.code).toBe('OF_PASSWORD_RESET_INVALID')
  })

  it('an admin-generated link resets an admin and revokes its minted keys', async () => {
    const adminSession = session(await token(admin, PASSWORD))
    // Admins need an owner to reset owners and admins.
    const refused = await call(
      'POST',
      `/api/v1/users/${newAdmin}/password-reset-link`,
      adminSession
    )
    expect(refused.body.error.code).toBe('OF_USERS_OWNER_REQUIRED')

    const victim = session(await token(newAdmin, PASSWORD))
    const minted = await call('POST', '/api/v1/api-keys', victim, { label: 'cli', scopes: ['*'] })
    expect(minted.status, JSON.stringify(minted.body)).toBe(201)

    const link = await call(
      'POST',
      `/api/v1/users/${newAdmin}/password-reset-link`,
      session(await token(owner, PASSWORD))
    )
    expect(link.status, JSON.stringify(link.body)).toBe(201)
    expect(link.body.data.url).toBe(`${ORIGIN}/reset-password/${link.body.data.token}`)
    const expiresIn = Date.parse(link.body.data.expiresAt) - Date.now()
    expect(expiresIn).toBeGreaterThan(23 * 3600_000)

    const done = await call('POST', '/api/v1/auth/password-reset/complete', anon, {
      token: link.body.data.token,
      password: `${PASSWORD}-admin-reset`,
    })
    expect(done.status).toBe(200)
    expect((await call('GET', '/api/v1/auth/session', victim)).status).toBe(401)
    const key = await pool.query('select revoked_at from plane_api_keys where created_by=$1', [
      newAdmin,
    ])
    expect(key.rows.length).toBeGreaterThan(0)
    expect(key.rows.every((r) => r.revoked_at !== null)).toBe(true)
    const audit = await pool.query(
      `select details from plane_audit_events
        where action='auth.password_reset.completed' and resource_id=$1`,
      [newAdmin]
    )
    expect(audit.rows[0].details.linkCreatedBy).toBe(owner)
  })
  it('an invitation stops working once its creator could no longer issue it', async () => {
    const inviter = `invd-${suffix}`
    const created = await call('POST', '/api/v1/users', master, {
      login: inviter,
      role: 'admin',
      password: PASSWORD,
      email: email(inviter),
    })
    expect(created.status).toBe(201)
    const invite = await call('POST', '/api/v1/invites', session(await token(inviter, PASSWORD)), {
      email: `pending-${suffix}@invites.test`,
    })
    expect(invite.status).toBe(201)
    const inviteToken = invite.body.data.token
    expect(
      (await call('POST', '/api/v1/invites/inspect', anon, { token: inviteToken })).status
    ).toBe(200)
    const disabled = await call('PATCH', `/api/v1/users/${inviter}`, master, { disabled: true })
    expect(disabled.status, JSON.stringify(disabled.body)).toBe(200)
    expect(
      (await call('POST', '/api/v1/invites/inspect', anon, { token: inviteToken })).status
    ).toBe(404)
    const accepted = await call('POST', '/api/v1/invites/accept', anon, {
      token: inviteToken,
      login: `invp-${suffix}`,
      password: PASSWORD,
    })
    expect(accepted.body.error.code).toBe('OF_INVITE_INVALID')
  })
})
