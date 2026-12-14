/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Console users against a real Postgres: owner/admin/member users, password
 * sign-in replacing the legacy credentials, password changes ending other
 * sessions, the owner-only and last-owner rules, disable/enable, and the
 * member credential staying dead after a password is set.
 *
 * The installation owner `admin` is shared with other e2e files, so this
 * file never sets its password.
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
const ADMIN = 'users-admin-token-0123456789abcdef000'
const PASSWORD = 'users-console-password-0123456789'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

type Headers = Record<string, string>

maybe('console users e2e', () => {
  let app: ReturnType<typeof createApp>
  let pool: Pool
  const suffix = Date.now().toString(36)
  const team = `users-t-${suffix}`.slice(0, 40)
  const ownerB = `ownb-${suffix}`
  const adminC = `admc-${suffix}`
  const memberD = `memd-${suffix}`
  const legacyM = `legm-${suffix}`
  const master: Headers = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }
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
    return call(
      'POST',
      '/api/v1/auth/sign-in',
      { 'content-type': 'application/json' },
      { login, password }
    )
  }

  async function token(login: string, password: string): Promise<string> {
    const res = await signIn(login, password)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    return res.body.data.token
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      consolePassword: PASSWORD,
      signing: resolvePlaneSigningKey('users-signing-secret-test-000000001'),
      secrets: createSecretsCipher('users-secrets-key-test-00000000001'),
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
    })
    const res = await call('POST', '/api/v1/teams', master, { teamId: team, name: team })
    expect(res.status).toBeLessThan(300)
  })

  it('seeds the installation owner and legacy sign-in asks for a password', async () => {
    const list = await call('GET', '/api/v1/users', master)
    expect(list.status).toBe(200)
    expect(list.body.data.users.find((u: any) => u.login === 'admin')).toMatchObject({
      role: 'owner',
      disabled: false,
    })
    const signedIn = await signIn('admin', PASSWORD)
    expect(signedIn.status).toBe(201)
    expect(signedIn.body.data.passwordSetupRequired).toBe(true)
    const described = await call('GET', '/api/v1/auth/session', session(signedIn.body.data.token))
    expect(described.body.data.passwordSetupRequired).toBe(true)
  })

  it('creates owner, admin and member users that sign in with their password', async () => {
    const weak = await call('POST', '/api/v1/users', master, {
      login: ownerB,
      role: 'owner',
      password: 'short',
    })
    expect(weak.status).toBe(400)
    expect(weak.body.error.code).toBe('OF_PASSWORD_WEAK')

    for (const [login, role] of [
      [ownerB, 'owner'],
      [adminC, 'admin'],
      [memberD, 'member'],
    ] as const) {
      const created = await call('POST', '/api/v1/users', master, {
        login,
        role,
        password: `pass phrase for ${role} ok`,
        email: `${login}@example.test`,
      })
      expect(created.status, JSON.stringify(created.body)).toBe(201)
      expect(created.body.data).toMatchObject({ login, role, hasPassword: true, disabled: false })
    }
    const dup = await call('POST', '/api/v1/users', master, {
      login: adminC,
      role: 'admin',
      password: 'another fine passphrase',
    })
    expect(dup.status).toBe(409)
    const email = await call('POST', '/api/v1/users', master, {
      login: `dupe-${suffix}`,
      role: 'admin',
      password: 'another fine passphrase',
      email: `${adminC}@EXAMPLE.test`,
    })
    expect(email.status).toBe(409)
    expect(email.body.error.code).toBe('OF_USER_EMAIL_TAKEN')

    const adminSignIn = await signIn(adminC, 'pass phrase for admin ok')
    expect(adminSignIn.status).toBe(201)
    expect(adminSignIn.body.data).toMatchObject({
      principal: { kind: 'admin', login: adminC },
      passwordSetupRequired: false,
    })
    expect((await signIn(adminC, 'wrong password here')).status).toBe(401)
    // An admin user has master permissions.
    const teams = await call('GET', '/api/v1/teams', session(adminSignIn.body.data.token))
    expect(teams.status).toBe(200)

    const memberSignIn = await signIn(memberD, 'pass phrase for member ok')
    expect(memberSignIn.status).toBe(201)
    expect(memberSignIn.body.data.principal).toMatchObject({ kind: 'member', login: memberD })
    const memberToken = memberSignIn.body.data.token
    expect((await call('GET', '/api/v1/users', session(memberToken))).status).toBe(403)
    const profile = await call('PATCH', '/api/v1/auth/profile', session(memberToken), {
      displayName: 'Member D',
    })
    expect(profile.status, JSON.stringify(profile.body)).toBe(200)
    expect(profile.body.data.displayName).toBe('Member D')
  })

  it('lets only owners manage owners and admins and keeps an owner', async () => {
    const adminToken = await token(adminC, 'pass phrase for admin ok')
    const promote = await call('PATCH', `/api/v1/users/${adminC}`, session(adminToken), {
      role: 'owner',
    })
    expect(promote.status).toBe(403)
    expect(promote.body.error.code).toBe('OF_USERS_OWNER_REQUIRED')
    const makeAdmin = await call('POST', '/api/v1/users', session(adminToken), {
      login: `x-${suffix}`,
      role: 'admin',
      password: 'another fine passphrase',
    })
    expect(makeAdmin.status).toBe(403)
    // An admin may still manage members.
    const renameMember = await call('PATCH', `/api/v1/users/${memberD}`, session(adminToken), {
      displayName: 'Renamed by admin',
    })
    expect(renameMember.status).toBe(200)
    const crossKind = await call('PATCH', `/api/v1/users/${memberD}`, master, { role: 'admin' })
    expect(crossKind.status).toBe(409)
    expect(crossKind.body.error.code).toBe('OF_ROLE_KIND_CHANGE')

    const ownerToken = await token(ownerB, 'pass phrase for owner ok')
    const self = await call('PATCH', `/api/v1/users/${ownerB}`, session(ownerToken), {
      disabled: true,
    })
    expect(self.status).toBe(409)
    expect(self.body.error.code).toBe('OF_USER_SELF_DISABLE')
    const demote = await call('PATCH', `/api/v1/users/${adminC}`, session(ownerToken), {
      role: 'owner',
    })
    expect(demote.status).toBe(200)
    const back = await call('PATCH', `/api/v1/users/${adminC}`, session(ownerToken), {
      role: 'admin',
    })
    expect(back.status).toBe(200)
  })

  it('disabling ends sessions and blocks sign-in; enabling restores it', async () => {
    const adminToken = await token(adminC, 'pass phrase for admin ok')
    const disabled = await call('PATCH', `/api/v1/users/${adminC}`, master, { disabled: true })
    expect(disabled.status).toBe(200)
    expect(disabled.body.data.disabled).toBe(true)
    expect((await call('GET', '/api/v1/teams', session(adminToken))).status).toBe(401)
    expect((await signIn(adminC, 'pass phrase for admin ok')).status).toBe(401)

    const memberToken = await token(memberD, 'pass phrase for member ok')
    expect(
      (await call('PATCH', `/api/v1/users/${memberD}`, master, { disabled: true })).status
    ).toBe(200)
    expect((await call('GET', '/api/v1/identity', session(memberToken))).status).toBe(401)
    expect((await signIn(memberD, 'pass phrase for member ok')).status).toBe(401)
    expect(
      (await call('PATCH', `/api/v1/users/${memberD}`, master, { disabled: false })).status
    ).toBe(200)
    expect((await signIn(memberD, 'pass phrase for member ok')).status).toBe(201)
    expect(
      (await call('PATCH', `/api/v1/users/${adminC}`, master, { disabled: false })).status
    ).toBe(200)
    expect((await signIn(adminC, 'pass phrase for admin ok')).status).toBe(201)
  })

  it('a legacy member sets a password, its credential stops and other sessions end', async () => {
    const created = await call('POST', '/api/v1/members', master, {
      login: legacyM,
      teamId: team,
      role: 'viewer',
    })
    expect(created.status, JSON.stringify(created.body)).toBeLessThan(300)
    const credential = created.body.data.credential as string
    const users = await call('GET', `/api/v1/users/${legacyM}`, master)
    expect(users.body.data).toMatchObject({ role: 'member', hasPassword: false })

    const first = await signIn(legacyM, credential)
    expect(first.status).toBe(201)
    expect(first.body.data.passwordSetupRequired).toBe(true)
    const other = await token(legacyM, credential)

    const wrong = await call('POST', '/api/v1/auth/password', session(first.body.data.token), {
      currentPassword: 'not the credential',
      newPassword: 'legacy member passphrase',
    })
    expect(wrong.status).toBe(401)
    const changed = await call('POST', '/api/v1/auth/password', session(first.body.data.token), {
      currentPassword: credential,
      newPassword: 'legacy member passphrase',
    })
    expect(changed.status, JSON.stringify(changed.body)).toBe(200)
    expect(changed.body.data.sessionsRevoked).toBe(1)

    // The current session continues; the other one and the credential end.
    expect((await call('GET', '/api/v1/identity', session(first.body.data.token))).status).toBe(200)
    expect((await call('GET', '/api/v1/identity', session(other))).status).toBe(401)
    expect((await signIn(legacyM, credential)).status).toBe(401)
    const withPassword = await signIn(legacyM, 'legacy member passphrase')
    expect(withPassword.status).toBe(201)
    expect(withPassword.body.data.passwordSetupRequired).toBe(false)
  })

  it('an admin user changes its password and keeps only the current session', async () => {
    const current = await token(ownerB, 'pass phrase for owner ok')
    const other = await token(ownerB, 'pass phrase for owner ok')
    const changed = await call('POST', '/api/v1/auth/password', session(current), {
      currentPassword: 'pass phrase for owner ok',
      newPassword: 'a newer owner passphrase',
    })
    expect(changed.status, JSON.stringify(changed.body)).toBe(200)
    expect((await call('GET', '/api/v1/teams', session(current))).status).toBe(200)
    expect((await call('GET', '/api/v1/teams', session(other))).status).toBe(401)
    expect((await signIn(ownerB, 'pass phrase for owner ok')).status).toBe(401)
    expect((await signIn(ownerB, 'a newer owner passphrase')).status).toBe(201)

    const { rows } = await pool.query(
      `select action, actor_id from plane_audit_events
        where action in ('user.create','auth.password.changed') and resource_id=$1`,
      [ownerB]
    )
    expect(rows.map((r) => r.action).sort()).toEqual(['auth.password.changed', 'user.create'])
    expect(rows.find((r) => r.action === 'auth.password.changed')?.actor_id).toBe(ownerB)
  })
})
