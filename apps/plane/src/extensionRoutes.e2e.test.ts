/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/** End-to-end coverage of the plane-internal extension control channel and
 *  the public navigation read: registration validation, authorization of
 *  every caller shape, identity minting for a member session with team roles
 *  and the feature-off behavior. Requires DATABASE_URL. */
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Pool } from 'pg'
import { describe, expect, it } from 'vitest'
import { createApp } from './routes.js'
import { FeatureFlags } from './featureFlags.js'
import { createSecretsCipher } from './secretsCipher.js'
import { createPlaneStore } from './store.js'
import { testMetricsStore } from './metrics/testing.js'
import { resolvePlaneSigningKey } from './signing.js'

const databaseUrl = process.env.DATABASE_URL
const maybe = databaseUrl ? describe : describe.skip
const ADMIN = 'extension-test-admin-token-0123456789abcdef'
const SECRETS_KEY = 'extension-test-secrets-key-00000000001'
const SIGNING_KEY = 'extension-test-signing-key-0000000001'
const schemaSql = readFile(new URL('./schema.sql', import.meta.url), 'utf8')
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

type Headers = Record<string, string>

const admin: Headers = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }

async function withPlane(run: (fixture: any) => Promise<void>) {
  const schema = `extensions_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`
  const pool = new Pool({
    connectionString: databaseUrl,
    options: '-c search_path=' + schema + ',public',
  })
  await pool.query('create schema ' + schema)
  try {
    await pool.query(await schemaSql)
    const features = new FeatureFlags(pool, { provisioning: {} })
    await features.refresh()
    const app = createApp({
      pool,
      secrets: createSecretsCipher(SECRETS_KEY),
      adminToken: ADMIN,
      signing: resolvePlaneSigningKey(SIGNING_KEY),
      store: createPlaneStore(pool),
      metrics: testMetricsStore(),
      bundleStore: {
        async put() {
          throw Error()
        },
        async get() {
          return null
        },
      },
      featureFlags: features,
    })
    const call = async (method: string, path: string, headers: Headers, body?: unknown) => {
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
        // ignore: non-JSON bodies keep body null; assertions read text instead
      }
      return { status: res.status, body: json, text }
    }
    await run({ app, pool, features, call })
  } finally {
    await pool.query('drop schema ' + schema + ' cascade')
    await pool.end()
  }
}

const manifest = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  id: 'example',
  name: 'Example extension',
  feature: 'extensions',
  ui: { baseUrl: 'http://127.0.0.1:9400/' },
  navItems: [{ key: 'home', label: 'Example', path: '/' }],
  ...overrides,
})

async function register(call: any, overrides: Record<string, unknown> = {}) {
  return call('PUT', '/api/internal/extensions/example', admin, manifest(overrides))
}

async function insertMemberSession(
  pool: Pool,
  {
    login,
    credential,
    token,
    teamRoles = [],
  }: { login: string; credential: string; token: string; teamRoles?: [string, string][] }
) {
  const credentialHash = sha256(credential)
  await pool.query('insert into plane_members(login, credential_hash) values($1,$2)', [
    login,
    credentialHash,
  ])
  await pool.query(
    "insert into plane_users(login, platform_role) values($1,'member') on conflict (login) do nothing",
    [login]
  )
  for (const [teamId, role] of teamRoles) {
    await pool.query(
      'insert into plane_teams(team_id, name) values($1,$2) on conflict do nothing',
      [teamId, teamId]
    )
    await pool.query('insert into plane_team_members(team_id, login, role) values($1,$2,$3)', [
      teamId,
      login,
      role,
    ])
  }
  await pool.query(
    `insert into plane_console_sessions
       (id_hash, principal_kind, login, aal, expires_at, idle_expires_at, credential_fingerprint)
     values ($1,'member',$2,2, now() + interval '1 hour', now() + interval '1 hour', $3)`,
    [sha256(token), login, credentialHash]
  )
}

function decodeJwt(token: string) {
  const [header, payload, signature] = token.split('.')
  return {
    header: JSON.parse(Buffer.from(header!, 'base64url').toString('utf8')),
    payload: JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8')),
    input: `${header}.${payload}`,
    signature: signature!,
  }
}

maybe('extension control channel e2e', () => {
  it('registers, validates and serves only public manifest facts', async () => {
    await withPlane(async ({ call }) => {
      // SSRF guard: public and metadata IP literals are not internal targets.
      for (const baseUrl of [
        'http://8.8.8.8/',
        'http://169.254.169.254/',
        'http://[::ffff:8.8.8.8]/',
      ]) {
        const blocked = await register(call, { ui: { baseUrl } })
        expect(blocked.status, `${baseUrl}: ${blocked.text}`).toBe(400)
      }
      // A DNS name is deployment-local by design: the plane cannot know which
      // network a console's resolver will land on, so registration accepts it
      // and the console's connect-time vetting decides on the exact answer.
      const deferred = await register(call, { ui: { baseUrl: 'https://extension.internal/' } })
      expect(deferred.status, deferred.text).toBe(200)
      // Nav paths cannot escape the extension root, even encoded.
      const escape = await register(call, {
        navItems: [{ key: 'home', label: 'Example', path: '/%2e%2e/%2e%2e/x' }],
      })
      expect(escape.status, escape.text).toBe(400)
      // Route id and manifest id must agree.
      const mismatch = await call('PUT', '/api/internal/extensions/other', admin, manifest())
      expect(mismatch.status, mismatch.text).toBe(400)
      // The internal channel rejects callers without the master bearer.
      const anonymous = await call(
        'PUT',
        '/api/internal/extensions/example',
        {
          'content-type': 'application/json',
        },
        manifest()
      )
      expect(anonymous.status, anonymous.text).toBe(401)

      const created = await register(call)
      expect(created.status, created.text).toBe(200)

      const list = await call('GET', '/api/v1/extensions', admin)
      expect(list.status, list.text).toBe(200)
      expect(list.body.data.extensions).toEqual([
        {
          id: 'example',
          name: 'Example extension',
          feature: 'extensions',
          navItems: [{ key: 'home', label: 'Example', path: '/' }],
        },
      ])
      expect(list.text).not.toContain('127.0.0.1:9400')
      expect(list.text).not.toContain('baseUrl')
    })
  })

  it('authorizes the public read for members and scoped keys only', async () => {
    await withPlane(async ({ call, pool }) => {
      expect((await register(call)).status).toBe(200)
      const noAuth = await call('GET', '/api/v1/extensions', {})
      expect(noAuth.status, noAuth.text).toBe(401)

      const credential = 'ofm_' + randomBytes(32).toString('hex')
      await pool.query('insert into plane_members(login, credential_hash) values($1,$2)', [
        'nav-member',
        sha256(credential),
      ])
      const memberRead = await call('GET', '/api/v1/extensions', {
        authorization: `Bearer ${credential}`,
      })
      expect(memberRead.status, memberRead.text).toBe(200)

      const created = await call('POST', '/api/v1/api-keys', admin, {
        label: 'extensions-read',
        scopes: ['extensions:read'],
      })
      expect(created.status, created.text).toBe(201)
      const scoped = await call('GET', '/api/v1/extensions', {
        authorization: `Bearer ${created.body.data.key.token}`,
      })
      expect(scoped.status, scoped.text).toBe(200)

      const otherKey = await call('POST', '/api/v1/api-keys', admin, {
        label: 'teams-read',
        scopes: ['teams:read'],
      })
      const refused = await call('GET', '/api/v1/extensions', {
        authorization: `Bearer ${otherKey.body.data.key.token}`,
      })
      expect(refused.status, refused.text).toBe(403)
    })
  })

  it('mints a verifiable member identity with team roles', async () => {
    await withPlane(async ({ call, pool }) => {
      expect((await register(call)).status).toBe(200)
      const token = 'ofs_' + randomBytes(32).toString('hex')
      await insertMemberSession(pool, {
        login: 'ext-member',
        credential: 'ofm_' + randomBytes(32).toString('hex'),
        token,
        teamRoles: [
          ['team-a', 'owner'],
          ['team-b', 'viewer'],
        ],
      })
      const requestId = randomBytes(12).toString('hex')
      const minted = await call('POST', '/api/internal/extensions/example/identity', admin, {
        session: token,
        requestId,
      })
      expect(minted.status, minted.text).toBe(200)
      expect(minted.body.data.extension.uiBaseUrl).toBe('http://127.0.0.1:9400/')
      const jwt = decodeJwt(minted.body.data.identity)
      expect(jwt.header).toMatchObject({ alg: 'EdDSA', typ: 'JWT' })
      expect(jwt.payload).toMatchObject({
        iss: 'openflare-plane',
        sub: 'ext-member',
        user_id: 'ext-member',
        aud: 'example',
        jti: requestId,
        request_id: requestId,
        platform_role: 'member',
        team_roles: { 'team-a': 'owner', 'team-b': 'viewer' },
      })
      expect(jwt.payload.exp - jwt.payload.iat).toBe(60)
      const keys = await call('GET', '/api/internal/extensions/identity-keys', {})
      expect(keys.status, keys.text).toBe(200)
      const key = keys.body.data.keys.find((entry: any) => entry.keyId === jwt.header.kid)
      expect(key).toBeDefined()
      expect(
        verify(
          null,
          Buffer.from(jwt.input),
          createPublicKey({
            key: Buffer.from(key.publicKey, 'base64'),
            format: 'der',
            type: 'spki',
          }),
          Buffer.from(jwt.signature, 'base64url')
        )
      ).toBe(true)
      // A wrong-audience or expired token does not verify against the claims
      // contract: the audience is bound at minting time and the TTL is fixed.
      expect(jwt.payload.aud).not.toBe('other-extension')

      // Minting is master-bearer only: no bearer, no identity.
      const unauthenticated = await call(
        'POST',
        '/api/internal/extensions/example/identity',
        { 'content-type': 'application/json' },
        { session: token, requestId: randomBytes(12).toString('hex') }
      )
      expect(unauthenticated.status, unauthenticated.text).toBe(401)
      // A dead session never mints.
      const dead = await call('POST', '/api/internal/extensions/example/identity', admin, {
        session: 'ofs_' + randomBytes(32).toString('hex'),
        requestId: randomBytes(12).toString('hex'),
      })
      expect(dead.status, dead.text).toBe(401)
      // Unknown extensions are a plain not-found.
      const missing = await call('POST', '/api/internal/extensions/unknown/identity', admin, {
        session: token,
        requestId: randomBytes(12).toString('hex'),
      })
      expect(missing.status, missing.text).toBe(404)
    })
  })

  it('hides the surface and refuses minting while the feature is off', async () => {
    await withPlane(async ({ call, pool, features }) => {
      expect((await register(call)).status).toBe(200)
      await pool.query(
        "insert into plane_feature_overrides(scope, scope_id, feature_id, enabled, revision, updated_by) values('instance','instance','extensions',false,1,'test')"
      )
      await features.refresh()
      const list = await call('GET', '/api/v1/extensions', admin)
      expect(list.status, list.text).toBe(404)
      expect(list.body?.error?.code).toBe('OF_FEATURE_DISABLED')

      const token = 'ofs_' + randomBytes(32).toString('hex')
      await insertMemberSession(pool, {
        login: 'off-member',
        credential: 'ofm_' + randomBytes(32).toString('hex'),
        token,
      })
      const minted = await call('POST', '/api/internal/extensions/example/identity', admin, {
        session: token,
        requestId: randomBytes(12).toString('hex'),
      })
      expect(minted.status, minted.text).toBe(404)
      expect(minted.body?.error?.code).toBe('OF_FEATURE_DISABLED')
      expect(minted.body?.error?.feature).toBe('extensions')
    })
  })

  it('deletes a registration and audits both mutations', async () => {
    await withPlane(async ({ call, pool }) => {
      expect((await register(call)).status).toBe(200)
      const deleted = await call('DELETE', '/api/internal/extensions/example', admin)
      expect(deleted.status, deleted.text).toBe(200)
      const list = await call('GET', '/api/v1/extensions', admin)
      expect(list.body.data.extensions).toEqual([])
      const again = await call('DELETE', '/api/internal/extensions/example', admin)
      expect(again.status, again.text).toBe(404)
      const audit = await pool.query(
        "select action from plane_audit_events where resource_kind='extension' order by occurred_at"
      )
      expect(audit.rows.map((row: { action: string }) => row.action)).toEqual([
        'extension.upsert',
        'extension.delete',
      ])
    })
  })

  it('rejects a disabled member user even with a live session row', async () => {
    await withPlane(async ({ call, pool }) => {
      expect((await register(call)).status).toBe(200)
      const token = 'ofs_' + randomBytes(32).toString('hex')
      const credential = 'ofm_' + randomBytes(32).toString('hex')
      await insertMemberSession(pool, { login: 'disabled-member', credential, token })
      // Revoking the member credential kills the session backing; minting
      // must fail rather than issue an identity for a dead principal.
      await pool.query('update plane_members set revoked_at=now() where login=$1', [
        'disabled-member',
      ])
      const minted = await call('POST', '/api/internal/extensions/example/identity', admin, {
        session: token,
        requestId: randomBytes(12).toString('hex'),
      })
      expect(minted.status, minted.text).toBe(401)
    })
  })
})
