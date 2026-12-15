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
import { createHash, randomBytes } from 'node:crypto'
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
  const adminE = `adme-${suffix}`
  const memberF = `memf-${suffix}`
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
    // Promoting a member needs an owner.
    const crossKind = await call('PATCH', `/api/v1/users/${memberD}`, session(adminToken), {
      role: 'admin',
    })
    expect(crossKind.status).toBe(403)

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

  it('a non-owner admin cannot disable an owner', async () => {
    const adminToken = await token(adminC, 'pass phrase for admin ok')
    const res = await call('PATCH', `/api/v1/users/${ownerB}`, session(adminToken), {
      disabled: true,
    })
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('OF_USERS_OWNER_REQUIRED')
    expect((await call('GET', `/api/v1/users/${ownerB}`, master)).body.data.disabled).toBe(false)
  })

  it('disabling an admin revokes the API keys its sessions minted', async () => {
    const created = await call('POST', '/api/v1/users', master, {
      login: adminE,
      role: 'admin',
      password: 'pass phrase for admin e',
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const adminToken = await token(adminE, 'pass phrase for admin e')
    const bearer = (key: string): Headers => ({ authorization: `Bearer ${key}` })

    const minted = await call('POST', '/api/v1/api-keys', session(adminToken), {
      label: `by ${adminE}`,
      scopes: ['*'],
    })
    expect(minted.status, JSON.stringify(minted.body)).toBe(201)
    const sessionKey = minted.body.data.key.token as string

    // `of login` approved from the admin's console session.
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const approved = await call('POST', '/api/v1/cli-auth/approve', session(adminToken), {
      challenge,
      label: `cli ${adminE}`,
    })
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    const exchanged = await call(
      'POST',
      '/api/v1/cli-auth/exchange',
      { 'content-type': 'application/json' },
      { code: approved.body.data.code, verifier }
    )
    expect(exchanged.status, JSON.stringify(exchanged.body)).toBe(200)
    const cliKey = exchanged.body.data.token as string

    // The master token's own key belongs to nobody and survives.
    const masterKey = await call('POST', '/api/v1/api-keys', master, {
      label: `master ${suffix}`,
      scopes: ['*'],
    })
    expect(masterKey.status).toBe(201)

    for (const key of [sessionKey, cliKey, masterKey.body.data.key.token])
      expect((await call('GET', '/api/v1/teams', bearer(key))).status).toBe(200)

    expect(
      (await call('PATCH', `/api/v1/users/${adminE}`, master, { disabled: true })).status
    ).toBe(200)
    expect((await call('GET', '/api/v1/teams', bearer(sessionKey))).status).toBe(401)
    expect((await call('GET', '/api/v1/teams', bearer(cliKey))).status).toBe(401)
    expect((await call('GET', '/api/v1/teams', bearer(masterKey.body.data.key.token))).status).toBe(
      200
    )
    const { rows } = await pool.query(
      `select details from plane_audit_events
        where action='user.update' and resource_id=$1 order by occurred_at desc limit 1`,
      [adminE]
    )
    expect(rows[0]?.details).toMatchObject({ disabled: true, revokedApiKeyCount: 2 })
  })

  it('changing an admin password revokes the API keys its sessions minted', async () => {
    const login = `admg-${suffix}`
    const created = await call('POST', '/api/v1/users', master, {
      login,
      role: 'admin',
      password: 'pass phrase for admin g',
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const adminToken = await token(login, 'pass phrase for admin g')
    const minted = await call('POST', '/api/v1/api-keys', session(adminToken), {
      label: `by ${login}`,
      scopes: ['*'],
    })
    expect(minted.status, JSON.stringify(minted.body)).toBe(201)
    const keyHeaders = { authorization: `Bearer ${minted.body.data.key.token as string}` }
    expect((await call('GET', '/api/v1/teams', keyHeaders)).status).toBe(200)

    const changed = await call('POST', '/api/v1/auth/password', session(adminToken), {
      currentPassword: 'pass phrase for admin g',
      newPassword: 'a fresh pass phrase for admin g',
    })
    expect(changed.status, JSON.stringify(changed.body)).toBe(200)
    expect((await call('GET', '/api/v1/teams', keyHeaders)).status).toBe(401)
    // The session that changed the password carries on.
    expect((await call('GET', '/api/v1/teams', session(adminToken))).status).toBe(200)
  })

  it('limits wrong current passwords on a password change', async () => {
    const created = await call('POST', '/api/v1/users', master, {
      login: memberF,
      role: 'member',
      password: 'pass phrase for member f',
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const memberToken = await token(memberF, 'pass phrase for member f')
    const statuses: number[] = []
    for (let i = 0; i < 6; i++) {
      const res = await call('POST', '/api/v1/auth/password', session(memberToken), {
        currentPassword: `wrong guess number ${i}`,
        newPassword: 'a brand new member passphrase',
      })
      statuses.push(res.status)
      if (res.status === 429) {
        expect(res.body.error.code).toBe('OF_SECOND_FACTOR_RATE_LIMITED')
        break
      }
    }
    expect(statuses.at(-1)).toBe(429)
    expect(statuses.slice(0, -1).every((status) => status === 401)).toBe(true)
    // Locked: even the right password waits.
    const right = await call('POST', '/api/v1/auth/password', session(memberToken), {
      currentPassword: 'pass phrase for member f',
      newPassword: 'a brand new member passphrase',
    })
    expect(right.status).toBe(429)
    const { rows } = await pool.query(
      `select count(*)::int as n from plane_audit_events
        where action='auth.reauth.failed' and resource_id=$1`,
      [memberF]
    )
    expect(rows[0].n).toBeGreaterThanOrEqual(5)
  })

  it('moves users between member and owner/admin', async () => {
    const legacy = await call('POST', '/api/v1/members', master, {
      login: `lgx-${suffix}`,
      teamId: team,
      role: 'viewer',
    })
    expect(legacy.status).toBeLessThan(300)
    const noPassword = await call('PATCH', `/api/v1/users/lgx-${suffix}`, master, { role: 'admin' })
    expect(noPassword.status).toBe(409)
    expect(noPassword.body.error.code).toBe('OF_PASSWORD_REQUIRED')
    expect(
      (await call('PATCH', '/api/v1/users/admin', master, { role: 'member' })).body.error.code
    ).toBe('OF_USER_LOGIN_RESERVED')

    const memberToken = await token(memberD, 'pass phrase for member ok')
    const key = await call('POST', '/api/v1/auth/member-api-keys', session(memberToken), {
      label: 'before promotion',
      password: 'pass phrase for member ok',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    })
    expect(key.status, JSON.stringify(key.body)).toBeLessThan(300)
    const promoted = await call('PATCH', `/api/v1/users/${memberD}`, master, { role: 'admin' })
    expect(promoted.status, JSON.stringify(promoted.body)).toBe(200)
    expect(promoted.body.data.role).toBe('admin')
    // The member session, member API key and team grant are gone.
    expect((await call('GET', '/api/v1/identity', session(memberToken))).status).toBe(401)
    const { rows: keys } = await pool.query(
      'select revoked_at from plane_member_api_keys where login=$1',
      [memberD]
    )
    expect(keys.every((k) => k.revoked_at != null)).toBe(true)
    expect(
      (await pool.query('select 1 from plane_team_members where login=$1', [memberD])).rowCount
    ).toBe(0)
    // It now signs in as an admin principal with master permissions.
    const adminToken = await token(memberD, 'pass phrase for member ok')
    const described = await call('GET', '/api/v1/auth/session', session(adminToken))
    expect(described.body.data.principal).toEqual({ kind: 'admin', login: memberD })
    expect((await call('GET', '/api/v1/users', session(adminToken))).status).toBe(200)

    const demoted = await call('PATCH', `/api/v1/users/${memberD}`, master, { role: 'member' })
    expect(demoted.status, JSON.stringify(demoted.body)).toBe(200)
    expect((await call('GET', '/api/v1/users', session(adminToken))).status).toBe(401)
    const again = await token(memberD, 'pass phrase for member ok')
    const asMember = await call('GET', '/api/v1/auth/session', session(again))
    expect(asMember.body.data.principal).toEqual({ kind: 'member', login: memberD })
    expect((await call('GET', '/api/v1/users', session(again))).status).toBe(403)
  })

  it('renames users: self keeps the session, the old login is retired', async () => {
    const before = await token(memberD, 'pass phrase for member ok')
    const current = await token(memberD, 'pass phrase for member ok')
    const renamed = `${memberD}-r`
    // A member cannot rename someone else.
    const other = await call('POST', `/api/v1/users/${legacyM}/rename`, session(current), {
      login: `${legacyM}-x`,
    })
    expect(other.status).toBe(403)
    for (const taken of ['admin', 'master', ownerB]) {
      const res = await call('POST', `/api/v1/users/${memberD}/rename`, session(current), {
        login: taken,
      })
      expect(res.status, taken).toBe(409)
      expect(res.body.error.code).toBe('OF_USER_EXISTS')
    }
    const res = await call('POST', `/api/v1/users/${memberD}/rename`, session(current), {
      login: renamed,
    })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.data).toMatchObject({
      user: { login: renamed, role: 'member' },
      sessionContinues: true,
    })
    expect(res.body.data.sessionsRevoked).toBeGreaterThanOrEqual(1)
    const described = await call('GET', '/api/v1/auth/session', session(current))
    expect(described.status).toBe(200)
    expect(described.body.data.principal).toEqual({ kind: 'member', login: renamed })
    expect((await call('GET', '/api/v1/identity', session(before))).status).toBe(401)
    expect((await signIn(memberD, 'pass phrase for member ok')).status).toBe(401)
    expect((await signIn(renamed, 'pass phrase for member ok')).status).toBe(201)
    // The old login can never be taken again.
    const reuse = await call('POST', '/api/v1/users', master, {
      login: memberD,
      role: 'member',
      password: 'a reused login passphrase',
    })
    expect(reuse.status).toBe(409)

    // An admin user renamed by an owner: its sessions end.
    const adminSession = await token(adminC, 'pass phrase for admin ok')
    const ownerToken = await token(ownerB, 'a newer owner passphrase')
    const adminKey = await call('POST', '/api/v1/api-keys', session(adminSession), {
      label: `by ${adminC}`,
      scopes: ['*'],
    })
    expect(adminKey.status, JSON.stringify(adminKey.body)).toBe(201)
    const adminKeyHeaders = { authorization: `Bearer ${adminKey.body.data.key.token as string}` }
    const adminRenamed = `${adminC}-r`
    const byOwner = await call('POST', `/api/v1/users/${adminC}/rename`, session(ownerToken), {
      login: adminRenamed,
    })
    expect(byOwner.status, JSON.stringify(byOwner.body)).toBe(200)
    expect(byOwner.body.data.sessionContinues).toBe(false)
    expect((await call('GET', '/api/v1/teams', session(adminSession))).status).toBe(401)
    expect((await signIn(adminRenamed, 'pass phrase for admin ok')).status).toBe(201)
    // The key it minted is still its own: disabling the renamed user ends it.
    expect((await call('GET', '/api/v1/teams', adminKeyHeaders)).status).toBe(200)
    const disabled = await call('PATCH', `/api/v1/users/${adminRenamed}`, session(ownerToken), {
      disabled: true,
    })
    expect(disabled.status, JSON.stringify(disabled.body)).toBe(200)
    expect((await call('GET', '/api/v1/teams', adminKeyHeaders)).status).toBe(401)
    expect(
      (await call('POST', '/api/v1/users/admin/rename', master, { login: `adm-${suffix}` })).body
        .error.code
    ).toBe('OF_USER_LOGIN_RESERVED')
  })

  it('fails in-flight manager requests when the manager is demoted mid-request', async () => {
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    async function createManager(login: string): Promise<string> {
      const created = await call('POST', '/api/v1/users', master, {
        login,
        role: 'admin',
        password: 'a manager passphrase ok',
        email: `${login}@example.test`,
      })
      expect(created.status, JSON.stringify(created.body)).toBe(201)
      return token(login, 'a manager passphrase ok')
    }
    async function createVictim(login: string) {
      const created = await call('POST', '/api/v1/users', master, {
        login,
        role: 'member',
        password: 'a victim passphrase ok',
        email: `${login}@example.test`,
      })
      expect(created.status, JSON.stringify(created.body)).toBe(201)
    }
    // Hold the manager's user row, start the manager's request (it passes
    // admission on the still-admin snapshot, then blocks re-proving the
    // grant inside its transaction), then demote the manager and commit.
    // The in-flight request must fail authorization instead of acting on
    // the snapshot.
    async function demoteMidRequest(managerLogin: string, start: () => Promise<any>): Promise<any> {
      const client = await pool.connect()
      await client.query('begin')
      await client.query('select login from plane_users where login=$1 for update', [managerLogin])
      let settled = false
      const pending = start().then((result) => {
        settled = true
        return result
      })
      for (let i = 0; i < 100 && !settled; i++) {
        const { rows: waiting } = await pool.query(
          "select 1 from pg_stat_activity where wait_event_type='Lock' limit 1"
        )
        if (waiting.length > 0) break
        await sleep(50)
      }
      await client.query("update plane_users set platform_role='member' where login=$1", [
        managerLogin,
      ])
      await client.query('commit')
      client.release()
      return pending
    }

    // PATCH /users/:login
    const mgrA = `mgpa-${suffix}`
    const vicA = `vina-${suffix}`
    await createVictim(vicA)
    const tokenA = await createManager(mgrA)
    expect(
      (await call('PATCH', `/api/v1/users/${vicA}`, session(tokenA), { displayName: 'Before' }))
        .status
    ).toBe(200)
    const blockedPatch = await demoteMidRequest(mgrA, () =>
      call('PATCH', `/api/v1/users/${vicA}`, session(tokenA), { displayName: 'After demotion' })
    )
    expect(blockedPatch.status).toBe(403)
    expect(blockedPatch.body.error.code).toBe('OF_USERS_ADMIN_ONLY')
    const victimNow = await call('GET', `/api/v1/users/${vicA}`, master)
    expect(victimNow.body.data.displayName).toBe('Before')

    // Invite creation
    const mgrB = `mgpb-${suffix}`
    const tokenB = await createManager(mgrB)
    const controlEmail = `invited-ok-${suffix}@example.test`
    expect(
      (await call('POST', '/api/v1/invites', session(tokenB), { email: controlEmail })).status
    ).toBe(201)
    const blockedEmail = `invited-blocked-${suffix}@example.test`
    const blockedInvite = await demoteMidRequest(mgrB, () =>
      call('POST', '/api/v1/invites', session(tokenB), { email: blockedEmail })
    )
    expect(blockedInvite.status).toBe(403)
    expect(blockedInvite.body.error.code).toBe('OF_USERS_ADMIN_ONLY')
    const inviteRows = await pool.query('select 1 from plane_invites where email=$1', [
      blockedEmail,
    ])
    expect(inviteRows.rowCount).toBe(0)

    // Password-reset-link creation
    const mgrC = `mgpc-${suffix}`
    const vicC = `vinc-${suffix}`
    await createVictim(vicC)
    const tokenC = await createManager(mgrC)
    expect(
      (await call('POST', `/api/v1/users/${vicC}/password-reset-link`, session(tokenC))).status
    ).toBe(201)
    const blockedReset = await demoteMidRequest(mgrC, () =>
      call('POST', `/api/v1/users/${vicC}/password-reset-link`, session(tokenC))
    )
    expect(blockedReset.status).toBe(403)
    expect(blockedReset.body.error.code).toBe('OF_USERS_ADMIN_ONLY')
    const resetRows = await pool.query(
      'select count(*)::int as n from plane_password_resets where login=$1 and created_by=$2',
      [vicC, mgrC]
    )
    expect(resetRows.rows[0].n).toBe(1)

    // User creation (password hashing runs before its transaction)
    const mgrD = `mgpd-${suffix}`
    const tokenD = await createManager(mgrD)
    expect(
      (
        await call('POST', '/api/v1/users', session(tokenD), {
          login: `okd-${suffix}`,
          role: 'member',
          password: 'a new user passphrase ok',
        })
      ).status
    ).toBe(201)
    const blockedLogin = `blocked-${suffix}`
    const blockedCreate = await demoteMidRequest(mgrD, () =>
      call('POST', '/api/v1/users', session(tokenD), {
        login: blockedLogin,
        role: 'member',
        password: 'a new user passphrase ok',
      })
    )
    expect(blockedCreate.status).toBe(403)
    expect(blockedCreate.body.error.code).toBe('OF_USERS_ADMIN_ONLY')
    expect((await call('GET', `/api/v1/users/${blockedLogin}`, master)).status).toBe(404)
  })
})
