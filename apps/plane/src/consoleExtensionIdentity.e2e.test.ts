/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Console pages of out-of-process extensions against a real Postgres: the
 * `ui.baseUrl` registration rule and where that URL may be read, the public
 * identity key document, identity minting for a console session (service
 * credential, session checks, extension state and feature gates) and the
 * member-readable navigation list.
 */
import { createPublicKey, randomBytes, verify } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { FeatureFlags } from './featureFlags.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import {
  CONSOLE_EXTENSION_IDENTITY_PATH,
  EXTENSION_IDENTITY_KEYS_PATH,
} from './internal/consoleExtensionRoutes.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'console-ext-admin-token-0123456789abcdef'
const PASSWORD = 'console-ext-console-password-0123456789'
const signing = resolvePlaneSigningKey('console-ext-signing-secret-test-000001')

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

type Headers = Record<string, string>

function claimsOf(token: string): any {
  return JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8'))
}

function verifies(token: string): boolean {
  const [header, body, signature] = token.split('.')
  const key = createPublicKey({
    key: Buffer.from(signing.publicKey, 'base64'),
    format: 'der',
    type: 'spki',
  })
  return verify(null, Buffer.from(`${header}.${body}`), key, Buffer.from(signature!, 'base64url'))
}

maybe('console extension pages e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let features: FeatureFlags
  const suffix = randomBytes(3).toString('hex')
  const team = `cext-${suffix}`
  const member = `cext-member-${suffix}`
  const extensionId = `cext-${suffix}`
  const featureId = `ext.${extensionId}.reports`
  let memberCredential = ''
  let extensionToken = ''
  const master: Headers = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }
  const session = (token: string): Headers => ({
    authorization: `Session ${token}`,
    'content-type': 'application/json',
  })

  async function call(method: string, path: string, headers: Headers = master, body?: unknown) {
    const res = await app.request(path, {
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

  async function signIn(login: string, password: string): Promise<string> {
    const res = await call(
      'POST',
      '/api/v1/auth/sign-in',
      { 'content-type': 'application/json' },
      {
        login,
        password,
      }
    )
    expect(res.status, res.text).toBe(201)
    return res.body.data.token
  }

  function manifest(id: string, ui: Record<string, unknown> = {}) {
    return {
      features: [
        {
          id: 'reports',
          stage: 'beta',
          name: { en: 'Reports' },
          description: { en: 'Extension reports.' },
          navItems: ['reports'],
          consoleRoutes: [`/ext/${id}/reports`],
        },
      ],
      navItems: [
        { id: 'home', label: 'Home', path: `/ext/${id}` },
        { id: 'reports', label: 'Reports', path: `/ext/${id}/reports`, icon: 'chart' },
      ],
      ui: { basePath: `/ext/${id}`, ...ui },
    }
  }

  async function provision(id: string): Promise<Headers> {
    const created = await call('POST', `/api/v1/system/extensions/${id}/credentials`, master, {
      label: 'console pages',
      scopes: ['workers:read'],
    })
    expect(created.status, created.text).toBe(201)
    return {
      authorization: `Bearer ${created.body.data.credential.token}`,
      'content-type': 'application/json',
    }
  }

  async function register(id: string, auth: Headers, ui: Record<string, unknown>) {
    return call('POST', '/api/internal/extensions/register', auth, {
      id,
      displayName: 'Console pages extension',
      version: '1.0.0',
      extensionApi: 1,
      manifest: manifest(id, ui),
    })
  }

  async function heartbeat(auth: Headers) {
    const res = await call('POST', '/api/internal/extensions/heartbeat', auth, {
      status: 'healthy',
      statusReason: null,
    })
    expect(res.status, res.text).toBe(200)
    return res
  }

  async function setFeature(id: string, enabled: boolean) {
    const listed = await call('GET', '/api/v1/features')
    const feature = listed.body.data.features.find((entry: any) => entry.id === id)
    const res = await call('PUT', `/api/v1/system/features/${id}`, master, {
      enabled,
      revision: feature.revision,
    })
    expect(res.status, res.text).toBe(200)
  }

  async function mint(
    sessionToken: string,
    path = `/ext/${extensionId}`,
    id = extensionId,
    headers: Headers = master
  ) {
    return call('POST', CONSOLE_EXTENSION_IDENTITY_PATH, headers, {
      extensionId: id,
      session: sessionToken,
      path,
      requestId: randomBytes(12).toString('hex'),
    })
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    features = new FeatureFlags(pool)
    await features.refresh()
    app = createApp({
      featureFlags: features,
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      consolePassword: PASSWORD,
      signing,
      secrets: createSecretsCipher('console-ext-secrets-key-test-000000001'),
      bundleStore: new NoBundles(),
    })
    expect((await call('POST', '/api/v1/teams', master, { teamId: team, name: team })).status).toBe(
      201
    )
    const created = await call('POST', '/api/v1/members', master, {
      login: member,
      teamId: team,
      role: 'deployer',
    })
    expect(created.status, created.text).toBeLessThan(300)
    memberCredential = created.body.data.credential
    const auth = await provision(extensionId)
    extensionToken = (auth.authorization ?? '').slice('Bearer '.length)
    const registered = await register(extensionId, auth, {
      baseUrl: 'http://127.0.0.1:9/ext/console-pages',
    })
    expect(registered.status, registered.text).toBe(200)
    await heartbeat(auth)
  }, 60_000)

  const extensionAuth = (): Headers => ({
    authorization: `Bearer ${extensionToken}`,
    'content-type': 'application/json',
  })

  it('stores a normalized base URL that only the owner inventory returns', async () => {
    const again = await register(extensionId, extensionAuth(), {
      baseUrl: 'http://127.0.0.1:9/ext/console-pages',
    })
    expect(again.status, again.text).toBe(200)
    expect(again.text).not.toContain('127.0.0.1:9')
    expect(again.body.data.extension.manifest.ui).toEqual({ basePath: `/ext/${extensionId}` })
    const beat = await heartbeat(extensionAuth())
    expect(beat.text).not.toContain('127.0.0.1:9')

    const listed = await call('GET', '/api/v1/system/extensions')
    const row = listed.body.data.extensions.find((entry: any) => entry.id === extensionId)
    expect(row.manifest.ui).toEqual({
      basePath: `/ext/${extensionId}`,
      baseUrl: 'http://127.0.0.1:9/ext/console-pages/',
    })
  })

  it('refuses base URLs that leave the internal network or carry extras', async () => {
    const id = `cext-bad-${suffix}`
    const auth = await provision(id)
    for (const baseUrl of ['http://8.8.8.8/', 'http://169.254.169.254/', 'http://[::1]@8.8.8.8/']) {
      const res = await register(id, auth, { baseUrl })
      expect(res.status, baseUrl).toBe(400)
      expect(res.body.error.code, baseUrl).toBe('OF_EXTENSION_MANIFEST_INVALID')
    }
    for (const baseUrl of [
      'http://user:pw@hello.internal/',
      'http://hello.internal/?x=1',
      'file:///etc/passwd',
    ]) {
      const res = await register(id, auth, { baseUrl })
      // The shared schema rejects shapes (query, scheme) at validation; the
      // plane's network rule rejects hosts with the manifest error code.
      expect(res.status, baseUrl).toBe(400)
      expect(['OF_EXTENSION_MANIFEST_INVALID', 'REQUEST_REJECTED'], baseUrl).toContain(
        res.body.error.code
      )
    }
  })

  it('publishes public verification keys without authentication', async () => {
    const res = await call('GET', EXTENSION_IDENTITY_KEYS_PATH, {})
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('public, max-age=300')
    expect(res.body.data.keys).toEqual([
      expect.objectContaining({
        keyId: signing.keyId,
        alg: 'EdDSA',
        crv: 'Ed25519',
        publicKey: signing.publicKey,
      }),
    ])
    expect(res.text).not.toMatch(/"d"|private/i)
  })

  it('mints only for the console service credential and a live session', async () => {
    const adminSession = await signIn('admin', PASSWORD)
    expect((await mint(adminSession, undefined, undefined, {})).status).toBe(401)
    const asSession = await mint(adminSession, undefined, undefined, session(adminSession))
    expect(asSession.status).toBe(401)
    expect(asSession.body.error.code).toBe('OF_EXTENSION_IDENTITY_UNAUTHORIZED')
    const asExtension = await mint(adminSession, undefined, undefined, extensionAuth())
    expect(asExtension.body.error.code).toBe('OF_EXTENSION_IDENTITY_UNAUTHORIZED')

    const bogus = await mint(`ofs_${'0'.repeat(64)}`)
    expect(bogus.status).toBe(401)
    expect(bogus.body.error.code).toBe('OF_SESSION_INVALID')

    const minted = await mint(adminSession)
    expect(minted.status, minted.text).toBe(200)
    expect(minted.headers.get('cache-control')).toBe('no-store')
    const { identity, extension, expiresAt } = minted.body.data
    expect(extension).toEqual({ id: extensionId, baseUrl: 'http://127.0.0.1:9/ext/console-pages/' })
    expect(verifies(identity)).toBe(true)
    const claims = claimsOf(identity)
    expect(claims).toMatchObject({
      iss: 'openflare-plane',
      aud: extensionId,
      sub: 'admin',
      user_id: 'admin',
      platform_role: 'owner',
    })
    expect(claims.exp - claims.iat).toBe(60)
    expect(Date.parse(expiresAt) / 1000).toBe(claims.exp)

    const memberSession = await signIn(member, memberCredential)
    const memberMinted = await mint(memberSession)
    expect(memberMinted.status, memberMinted.text).toBe(200)
    expect(claimsOf(memberMinted.body.data.identity)).toMatchObject({
      user_id: member,
      platform_role: 'member',
      team_roles: { [team]: 'deployer' },
    })

    await pool.query(
      'update plane_console_sessions set revoked_at=now() where principal_kind=$1 and login=$2',
      ['member', member]
    )
    expect((await mint(memberSession)).body.error.code).toBe('OF_SESSION_INVALID')
  })

  it('applies the session step-up policy before minting', async () => {
    const adminSession = await signIn('admin', PASSWORD)
    await pool.query(
      `insert into plane_step_up_policy (id, require_enrollment) values (1, 'everyone')
       on conflict (id) do update set require_enrollment='everyone'`
    )
    try {
      const res = await mint(adminSession)
      expect(res.status).toBe(403)
      expect(res.body.error.code).toBe('OF_ENROLLMENT_REQUIRED')
    } finally {
      await pool.query(`update plane_step_up_policy set require_enrollment='off' where id=1`)
    }
  })

  it('rejects paths outside the slot or that are not normalized', async () => {
    const adminSession = await signIn('admin', PASSWORD)
    for (const path of [
      '/ext/other',
      `/ext/${extensionId}x`,
      `/ext/${extensionId}/../other`,
      `/ext/${extensionId}/%2e%2e/x`,
      `/ext/${extensionId}/a%2fb`,
      `/ext/${extensionId}/a\\b`,
    ]) {
      expect((await mint(adminSession, path)).status, path).toBe(400)
    }
  })

  it('enforces the extensions feature and per-route extension features', async () => {
    const adminSession = await signIn('admin', PASSWORD)
    const gated = await mint(adminSession, `/ext/${extensionId}/reports/2024`)
    expect(gated.status).toBe(404)
    expect(gated.body.error).toMatchObject({ code: 'OF_FEATURE_DISABLED', feature: featureId })
    expect((await mint(adminSession, `/ext/${extensionId}/home`)).status).toBe(200)

    await setFeature(featureId, true)
    try {
      expect((await mint(adminSession, `/ext/${extensionId}/reports/2024`)).status).toBe(200)
      await setFeature('extensions', false)
      try {
        const off = await mint(adminSession)
        expect(off.status).toBe(404)
        expect(off.body.error).toMatchObject({ code: 'OF_FEATURE_DISABLED', feature: 'extensions' })
        const nav = await call('GET', '/api/v1/extensions/nav')
        expect(nav.status).toBe(404)
        expect(nav.body.error.code).toBe('OF_FEATURE_DISABLED')
      } finally {
        await setFeature('extensions', true)
      }
    } finally {
      await setFeature(featureId, false)
    }
  })

  it('lists navigation for members without internal routing facts', async () => {
    const memberSession = await signIn(member, memberCredential)
    const before = await call('GET', '/api/v1/extensions/nav', session(memberSession))
    expect(before.status, before.text).toBe(200)
    expect(before.text).not.toContain('127.0.0.1')
    expect(before.text).not.toContain('baseUrl')
    const entry = before.body.data.extensions.find((item: any) => item.id === extensionId)
    expect(entry).toEqual({
      id: extensionId,
      displayName: 'Console pages extension',
      navItems: [{ id: 'home', label: 'Home', path: `/ext/${extensionId}` }],
    })

    await setFeature(featureId, true)
    try {
      const after = await call('GET', '/api/v1/extensions/nav', session(memberSession))
      expect(
        after.body.data.extensions.find((item: any) => item.id === extensionId).navItems
      ).toEqual([
        { id: 'home', label: 'Home', path: `/ext/${extensionId}` },
        { id: 'reports', label: 'Reports', path: `/ext/${extensionId}/reports`, icon: 'chart' },
      ])
    } finally {
      await setFeature(featureId, false)
    }

    // The extension's own key never reads console navigation.
    expect((await call('GET', '/api/v1/extensions/nav', extensionAuth())).status).toBe(403)
  })

  it.each([
    [199, 'explicit-offline'],
    [200, 'explicit-offline'],
    [199, 'stale'],
    [200, 'stale'],
  ] as const)(
    'keeps a live extension visible behind %i %s rows',
    async (offlineCount, offlineKind) => {
      const fillerPrefix = `0off-${suffix}-${offlineKind}-${offlineCount}-`
      const fillerIds = Array.from(
        { length: offlineCount },
        (_, index) => `${fillerPrefix}${String(index + 1).padStart(3, '0')}`
      )
      const liveId = `1live-${suffix}-${offlineKind}-${offlineCount}`
      const liveAuth = await provision(liveId)
      try {
        expect(
          (
            await register(liveId, liveAuth, {
              baseUrl: 'http://127.0.0.1:9/ext/navigation-cap',
            })
          ).status
        ).toBe(200)
        await heartbeat(liveAuth)
        await pool.query(
          `insert into plane_extensions
             (id, display_name, version, extension_api_version, manifest, status, last_seen_at)
           select id, 'Offline filler', '1.0.0', 1, '{"features":[],"navItems":[]}'::jsonb,
             case when $2 = 'explicit-offline' then 'offline' else 'healthy' end,
             case when $2 = 'explicit-offline' then now() else now() - interval '10 minutes' end
           from unnest($1::text[]) as fillers(id)`,
          [fillerIds, offlineKind]
        )
        const memberSession = await signIn(member, memberCredential)
        const nav = await call('GET', '/api/v1/extensions/nav', session(memberSession))
        expect(nav.status, nav.text).toBe(200)
        expect(nav.body.data.truncated).toBe(false)
        expect(nav.body.data.extensions.find((item: any) => item.id === liveId)).toEqual({
          id: liveId,
          displayName: 'Console pages extension',
          navItems: [{ id: 'home', label: 'Home', path: `/ext/${liveId}` }],
        })
      } finally {
        await pool.query('delete from plane_extensions where id like $1', [`${fillerPrefix}%`])
        await call('DELETE', `/api/v1/system/extensions/${liveId}`)
      }
    }
  )

  it('reports truncation when live navigation entries exceed the read cap', async () => {
    const fillerPrefix = `0cap-${suffix}-`
    const fillerIds = Array.from(
      { length: 201 },
      (_, index) => `${fillerPrefix}${String(index + 1).padStart(3, '0')}`
    )
    await pool.query(
      `insert into plane_extensions
         (id, display_name, version, extension_api_version, manifest, status, last_seen_at)
       select id, 'Navigation filler', '1.0.0', 1,
         jsonb_build_object(
           'features', '[]'::jsonb,
           'navItems', jsonb_build_array(jsonb_build_object(
             'id', 'home',
             'label', 'Home',
             'path', '/ext/' || id
           )),
           'ui', jsonb_build_object(
             'basePath', '/ext/' || id,
             'baseUrl', 'http://127.0.0.1:9/ext/' || id || '/'
           )
         ),
         'healthy', now()
       from unnest($1::text[]) as fillers(id)`,
      [fillerIds]
    )
    try {
      const memberSession = await signIn(member, memberCredential)
      const nav = await call('GET', '/api/v1/extensions/nav', session(memberSession))
      expect(nav.status, nav.text).toBe(200)
      expect(nav.body.data.truncated).toBe(true)
      const fillerEntries = nav.body.data.extensions.filter((item: any) =>
        String(item.id).startsWith(fillerPrefix)
      )
      expect(fillerEntries).toHaveLength(200)
      expect(fillerEntries.at(-1)?.id).toBe(`${fillerPrefix}200`)
      expect(nav.body.data.extensions.map((item: any) => item.id)).not.toContain(
        `${fillerPrefix}201`
      )
    } finally {
      await pool.query('delete from plane_extensions where id like $1', [`${fillerPrefix}%`])
    }
  })

  it('refuses offline, UI-less and deregistered extensions', async () => {
    const adminSession = await signIn('admin', PASSWORD)
    await pool.query(
      `update plane_extensions set last_seen_at = now() - interval '10 minutes' where id=$1`,
      [extensionId]
    )
    const offline = await mint(adminSession)
    expect(offline.status).toBe(503)
    expect(offline.body.error.code).toBe('OF_EXTENSION_UNAVAILABLE')
    const nav = await call('GET', '/api/v1/extensions/nav')
    expect(nav.body.data.extensions.map((item: any) => item.id)).not.toContain(extensionId)
    await heartbeat(extensionAuth())
    expect((await mint(adminSession)).status).toBe(200)

    const plainId = `cext-plain-${suffix}`
    const plainAuth = await provision(plainId)
    expect((await register(plainId, plainAuth, {})).status).toBe(200)
    await heartbeat(plainAuth)
    const plain = await mint(adminSession, `/ext/${plainId}`, plainId)
    expect(plain.status).toBe(404)
    expect(plain.body.error.code).toBe('OF_EXTENSION_NOT_FOUND')

    expect((await call('DELETE', `/api/v1/system/extensions/${extensionId}`)).status).toBe(200)
    const gone = await mint(adminSession)
    expect(gone.status).toBe(404)
    expect(gone.body.error.code).toBe('OF_EXTENSION_NOT_FOUND')
  })
})
