/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Extension credential and registry lifecycle: provision a scoped key,
 * validate and register a manifest, heartbeat health, derive offline state,
 * enforce the API-key scope matrix and revoke every credential on deregister.
 */
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { FeatureFlags } from './featureFlags.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
// @ts-expect-error the updater ships typed-via-JSDoc .mjs modules without .d.ts
import { planeLastSeen, waitForExtensionRegistration } from '../../updater/lib/extensionPlane.mjs'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'extensions-admin-token-0123456789abcdef'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('extensions e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let features: FeatureFlags
  const master = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }

  async function call(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = master
  ): Promise<any> {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  }

  function extensionAuth(token: string): Record<string, string> {
    return { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  }

  function manifest(extensionId: string, extra: Record<string, unknown> = {}) {
    return {
      features: [
        {
          id: 'lifecycle',
          stage: 'beta',
          name: { en: 'Lifecycle feature', 'zh-CN': '生命周期功能' },
          description: {
            en: 'Lifecycle feature description.',
            'zh-CN': '生命周期功能描述。',
          },
          navItems: [`${extensionId}-nav`],
          consoleRoutes: [`/ext/${extensionId}/lifecycle`],
        },
      ],
      navItems: [
        {
          id: `${extensionId}-nav`,
          label: 'Lifecycle',
          path: `/ext/${extensionId}`,
        },
      ],
      ui: { basePath: `/ext/${extensionId}` },
      ...extra,
    }
  }

  function registration(extensionId: string, overrides: Record<string, unknown> = {}) {
    return {
      id: extensionId,
      displayName: 'Lifecycle extension',
      version: '1.0.0',
      extensionApi: 1,
      manifest: manifest(extensionId),
      ...overrides,
    }
  }

  async function createCredential(
    extensionId: string,
    scopes: string[],
    label = 'lifecycle credential'
  ): Promise<any> {
    const created = await call('POST', `/api/v1/system/extensions/${extensionId}/credentials`, {
      label,
      scopes,
    })
    expect(created.status).toBe(201)
    expect(created.body.data.credential.extensionId).toBe(extensionId)
    expect(created.body.data.credential.token).toMatch(/^ofk_[0-9a-f]{48}$/)
    return created.body.data.credential
  }

  // Applying the whole schema is a single slow statement on smaller or busy
  // machines, so this hook carries the same explicit budget as the heavier
  // serial e2e files.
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
      signing: resolvePlaneSigningKey('extensions-signing-secret-test-0000001'),
      secrets: createSecretsCipher('extensions-secrets-key-test-0000000001'),
      bundleStore: new NoBundles(),
    })
  }, 60_000)

  it('validates registration input before accepting an idempotent registration', async () => {
    const extensionId = `ext-${randomBytes(4).toString('hex')}`
    const credential = await createCredential(extensionId, ['workers:read'])
    const auth = extensionAuth(credential.token)

    const unsupported = await call(
      'POST',
      '/api/internal/extensions/register',
      registration(extensionId, { extensionApi: 2 }),
      auth
    )
    expect(unsupported.status).toBe(409)
    expect(unsupported.body.error.code).toBe('OF_EXTENSION_API_UNSUPPORTED')
    expect(unsupported.body.error.details.supportedRange).toEqual({ minMajor: 1, maxMajor: 1 })

    const unknownField = await call(
      'POST',
      '/api/internal/extensions/register',
      registration(extensionId, { manifest: manifest(extensionId, { execute: 'node server.js' }) }),
      auth
    )
    expect(unknownField.status).toBe(400)

    const collision = await call(
      'POST',
      '/api/internal/extensions/register',
      registration(extensionId, {
        manifest: {
          ...manifest(extensionId),
          features: [
            {
              ...manifest(extensionId).features[0],
              id: 'analytics',
            },
          ],
        },
      }),
      auth
    )
    expect(collision.status).toBe(400)
    expect(collision.body.error.code).toBe('OF_EXTENSION_MANIFEST_INVALID')

    const registered = await call(
      'POST',
      '/api/internal/extensions/register',
      registration(extensionId),
      auth
    )
    expect(registered.status).toBe(200)
    expect(registered.body.data.installationId).toMatch(
      /^inst_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    )
    expect(registered.body.data.extensionApi).toBe(1)
    expect(registered.body.data.extension.status).toBe('offline')
    expect(registered.body.data.extension.identityKeyId).toBe(credential.id)
    expect(registered.body.data.extension.lastHeartbeatAt).toBeNull()

    const repeated = await call(
      'POST',
      '/api/internal/extensions/register',
      registration(extensionId, { version: '1.0.1' }),
      auth
    )
    expect(repeated.status).toBe(200)
    expect(repeated.body.data.installationId).toBe(registered.body.data.installationId)
    expect(repeated.body.data.extension.version).toBe('1.0.1')
    expect(repeated.body.data.extension.registeredAt).toBe(
      registered.body.data.extension.registeredAt
    )
    expect(repeated.body.data.extension.lastHeartbeatAt).toBeNull()

    const mismatch = await call(
      'POST',
      '/api/internal/extensions/register',
      registration(`${extensionId}-other`),
      auth
    )
    expect(mismatch.status).toBe(403)

    await call('DELETE', `/api/v1/system/extensions/${extensionId}`)
  })

  it('runs the credential, heartbeat, offline and deregistration lifecycle with audit', async () => {
    const extensionId = `ext-${randomBytes(4).toString('hex')}`
    const credential = await createCredential(extensionId, ['workers:read'])
    const auth = extensionAuth(credential.token)
    expect(
      (await call('POST', '/api/internal/extensions/register', registration(extensionId), auth))
        .status
    ).toBe(200)

    const heartbeat = await call(
      'POST',
      '/api/internal/extensions/heartbeat',
      { status: 'healthy', statusReason: null },
      auth
    )
    expect(heartbeat.status).toBe(200)
    expect(heartbeat.body.data.extension.status).toBe('healthy')
    expect(Date.parse(heartbeat.body.data.extension.lastHeartbeatAt)).not.toBeNaN()

    const heartbeatAuditCount = async () => {
      const result = await pool.query(
        `select count(*)::int as count from plane_audit_events
          where actor_kind='extension' and actor_id=$1 and action='extension.heartbeat'`,
        [extensionId]
      )
      return result.rows[0].count as number
    }
    const healthyList = await call('GET', '/api/v1/system/extensions')
    expect(healthyList.status).toBe(200)
    expect(
      healthyList.body.data.extensions.find((entry: any) => entry.id === extensionId)?.status
    ).toBe('healthy')

    const beforeInvalidHeartbeat = await heartbeatAuditCount()
    expect(beforeInvalidHeartbeat).toBe(0)
    const invalidHeartbeat = await call(
      'POST',
      '/api/internal/extensions/heartbeat',
      { status: 'unknown' },
      auth
    )
    expect(invalidHeartbeat.status).toBe(400)
    expect(await heartbeatAuditCount()).toBe(beforeInvalidHeartbeat + 1)
    const invalidHeartbeatAudit = await pool.query(
      `select outcome from plane_audit_events
        where actor_kind='extension' and actor_id=$1 and action='extension.heartbeat'
        order by id desc limit 1`,
      [extensionId]
    )
    expect(invalidHeartbeatAudit.rows[0].outcome).toBe('failed')

    const degraded = await call(
      'POST',
      '/api/internal/extensions/heartbeat',
      { status: 'degraded', statusReason: 'one replica is behind' },
      auth
    )
    expect(degraded.status).toBe(200)
    expect(degraded.body.data.extension).toMatchObject({
      status: 'degraded',
      statusReason: 'one replica is behind',
    })

    const listed = await call('GET', '/api/v1/system/extensions')
    expect(listed.status).toBe(200)
    const row = listed.body.data.extensions.find((entry: any) => entry.id === extensionId)
    expect(row).toMatchObject({
      status: 'degraded',
      statusReason: 'one replica is behind',
      displayName: 'Lifecycle extension',
      identityKeyId: credential.id,
    })

    await pool.query(
      "update plane_extensions set last_seen_at=now() - interval '91 seconds' where id=$1",
      [extensionId]
    )
    const stale = await call('GET', '/api/v1/system/extensions')
    expect(stale.body.data.extensions.find((entry: any) => entry.id === extensionId).status).toBe(
      'offline'
    )

    const second = await createCredential(extensionId, ['workers:read'], 'revoked directly')
    const revoked = await call(
      'DELETE',
      `/api/v1/system/extensions/${extensionId}/credentials/${second.id}`
    )
    expect(revoked.status).toBe(200)
    expect(
      (await call('GET', '/api/v1/identity', undefined, extensionAuth(second.token))).status
    ).toBe(401)

    const deregistered = await call('DELETE', `/api/v1/system/extensions/${extensionId}`)
    expect(deregistered.status).toBe(200)
    expect(deregistered.body.data).toMatchObject({ deregistered: true, credentialsRevoked: 1 })
    expect((await call('GET', '/api/v1/identity', undefined, auth)).status).toBe(401)
    expect(
      (await call('POST', '/api/internal/extensions/register', registration(extensionId), auth))
        .status
    ).toBe(401)
    const remaining = await pool.query(
      'select count(*)::int as count from plane_api_keys where extension_id=$1 and revoked_at is null',
      [extensionId]
    )
    expect(remaining.rows[0].count).toBe(0)

    const audits = await pool.query(
      `select action,actor_kind,actor_id,resource_id,outcome from plane_audit_events
        where action in ('extension.register','extension.credential.create','extension.credential.revoke','extension.deregister')
          and (resource_id=$1 or resource_id=$2 or details->>'extensionId'=$1)
        order by id`,
      [extensionId, credential.id]
    )
    const rows = audits.rows
    expect(rows).toContainEqual(
      expect.objectContaining({
        action: 'extension.register',
        actor_kind: 'extension',
        actor_id: extensionId,
        resource_id: extensionId,
        outcome: 'success',
      })
    )
    expect(rows).toContainEqual(
      expect.objectContaining({
        action: 'extension.credential.create',
        actor_kind: 'admin',
        actor_id: 'master',
        resource_id: credential.id,
        outcome: 'success',
      })
    )
    expect(rows).toContainEqual(
      expect.objectContaining({
        action: 'extension.credential.revoke',
        actor_kind: 'admin',
        actor_id: 'master',
        resource_id: second.id,
        outcome: 'success',
      })
    )
    expect(rows).toContainEqual(
      expect.objectContaining({
        action: 'extension.deregister',
        actor_kind: 'admin',
        actor_id: 'master',
        resource_id: extensionId,
        outcome: 'success',
      })
    )
    expect(
      rows.some((entry) => entry.action === 'extension.create' || entry.action === 'extension.set')
    ).toBe(false)
  })

  it('requires a fresh healthy heartbeat before the updater accepts an upgraded registration', async () => {
    const inventory = async () => {
      const listed = await call('GET', '/api/v1/system/extensions')
      expect(listed.status, listed.body?.error?.message).toBe(200)
      return listed.body.data.extensions as any[]
    }
    const planeAdmin = {
      async listExtensions() {
        return inventory()
      },
      async getExtension({ id }: { id: string }) {
        return (await inventory()).find((entry) => entry.id === id) ?? null
      },
    }
    for (const version of ['1.0.0', '2.0.0']) {
      const extensionId = `ext-${randomBytes(4).toString('hex')}`
      const credential = await createCredential(extensionId, ['workers:read'])
      const auth = extensionAuth(credential.token)
      expect(
        (await call('POST', '/api/internal/extensions/register', registration(extensionId), auth))
          .status
      ).toBe(200)
      const oldHealthy = await call(
        'POST',
        '/api/internal/extensions/heartbeat',
        { status: 'healthy', statusReason: null },
        auth
      )
      expect(oldHealthy.status).toBe(200)
      // The old container stops without a final offline report.
      const since = await planeLastSeen(planeAdmin, extensionId)
      expect(since).toEqual(expect.any(String))
      expect(Date.parse(since!)).toBe(Date.parse(oldHealthy.body.data.extension.lastSeenAt))
      const waitOptions = () => ({
        planeAdmin,
        id: extensionId,
        since,
        timeoutMs: 0,
        pollIntervalMs: 1,
        sleepImpl: async () => {},
        now: () => Date.now(),
      })
      await expect(waitForExtensionRegistration(waitOptions())).rejects.toThrow(
        /did not register healthy/
      )

      // Re-registration alone keeps the old healthy status while refreshing
      // lastSeenAt, even when the replacement advertises the same version.
      await new Promise((resolve) => setTimeout(resolve, 25))
      const reregistered = await call(
        'POST',
        '/api/internal/extensions/register',
        registration(extensionId, { version }),
        auth
      )
      expect(reregistered.status).toBe(200)
      expect(reregistered.body.data.extension).toMatchObject({ status: 'healthy', version })
      expect(Date.parse(reregistered.body.data.extension.lastHeartbeatAt)).toBe(Date.parse(since!))
      expect(Date.parse(reregistered.body.data.extension.lastSeenAt)).toBeGreaterThan(
        Date.parse(since!)
      )
      await expect(waitForExtensionRegistration(waitOptions())).rejects.toThrow(
        /did not register healthy/
      )

      const degraded = await call(
        'POST',
        '/api/internal/extensions/heartbeat',
        { status: 'degraded', statusReason: 'warming up' },
        auth
      )
      expect(degraded.status).toBe(200)
      await expect(waitForExtensionRegistration(waitOptions())).rejects.toThrow(
        /did not register healthy/
      )

      const healthy = await call(
        'POST',
        '/api/internal/extensions/heartbeat',
        { status: 'healthy', statusReason: null },
        auth
      )
      expect(healthy.status).toBe(200)
      const accepted = await waitForExtensionRegistration(waitOptions())
      expect(accepted).toMatchObject({ id: extensionId, status: 'healthy', version })
      await call('DELETE', `/api/v1/system/extensions/${extensionId}`)
    }
  })

  it('revokes the credentials of an extension that never registered', async () => {
    const extensionId = `ext-${randomBytes(4).toString('hex')}`
    // Credentials are provisioned before the first registration; one that
    // leaks in that window must not survive deregistration.
    const credential = await createCredential(extensionId, ['workers:read'], 'pre-registration')
    const auth = extensionAuth(credential.token)
    expect((await call('GET', '/api/v1/identity', undefined, auth)).status).toBe(200)

    const deregistered = await call('DELETE', `/api/v1/system/extensions/${extensionId}`)
    expect(deregistered.status).toBe(200)
    expect(deregistered.body.data).toEqual({ deregistered: false, credentialsRevoked: 1 })

    expect((await call('GET', '/api/v1/identity', undefined, auth)).status).toBe(401)
    expect(
      (await call('POST', '/api/internal/extensions/register', registration(extensionId), auth))
        .status
    ).toBe(401)
    const stored = await pool.query('select revoked_at from plane_api_keys where id=$1', [
      credential.id,
    ])
    expect(stored.rows[0].revoked_at).not.toBeNull()

    const audit = await pool.query(
      `select outcome, details from plane_audit_events
        where action='extension.deregister' and resource_id=$1 and outcome='success'`,
      [extensionId]
    )
    expect(audit.rows).toHaveLength(1)
    expect(audit.rows[0].details).toMatchObject({ registered: false, revokedCredentialCount: 1 })

    // Nothing registered and nothing left to revoke.
    const again = await call('DELETE', `/api/v1/system/extensions/${extensionId}`)
    expect(again.status).toBe(404)
    expect(again.body.error.code).toBe('OF_EXTENSION_NOT_FOUND')
    const unknown = await call(
      'DELETE',
      `/api/v1/system/extensions/ext-never-${randomBytes(4).toString('hex')}`
    )
    expect(unknown.status).toBe(404)
    expect(unknown.body.error.code).toBe('OF_EXTENSION_NOT_FOUND')
  })

  it('lists extension credential metadata to the master principal only', async () => {
    const extensionId = `ext-${randomBytes(4).toString('hex')}`
    const otherId = `ext-${randomBytes(4).toString('hex')}`
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString()
    const created = await call('POST', `/api/v1/system/extensions/${extensionId}/credentials`, {
      label: 'first',
      scopes: ['workers:read'],
      expiresAt,
    })
    expect(created.status).toBe(201)
    const first = created.body.data.credential
    const second = await createCredential(extensionId, ['*'], 'second')
    const other = await createCredential(otherId, ['workers:read'], 'other extension')
    expect(
      (await call('DELETE', `/api/v1/system/extensions/${extensionId}/credentials/${first.id}`))
        .status
    ).toBe(200)

    // An id that never registered still lists its credentials.
    const listed = await call('GET', `/api/v1/system/extensions/${extensionId}/credentials`)
    expect(listed.status).toBe(200)
    expect(listed.body.data.truncated).toBe(false)
    const credentials = listed.body.data.credentials as any[]
    expect(credentials.map((entry) => entry.id).sort()).toEqual([first.id, second.id].sort())
    expect(credentials.map((entry) => entry.id)).not.toContain(other.id)
    const revokedEntry = credentials.find((entry) => entry.id === first.id)
    expect(revokedEntry).toMatchObject({
      id: first.id,
      extensionId,
      label: 'first',
      scopes: ['workers:read'],
      revoked: true,
      lastUsedAt: null,
    })
    expect(revokedEntry.revokedAt).toEqual(expect.any(String))
    expect(Date.parse(revokedEntry.expiresAt)).toBe(Date.parse(expiresAt))
    expect(revokedEntry.createdAt).toEqual(expect.any(String))
    expect(credentials.find((entry) => entry.id === second.id)).toMatchObject({
      label: 'second',
      scopes: ['*'],
      revoked: false,
      revokedAt: null,
      expiresAt: null,
    })
    for (const entry of credentials) {
      expect(Object.keys(entry).sort()).toEqual(
        [
          'createdAt',
          'expiresAt',
          'extensionId',
          'id',
          'label',
          'lastUsedAt',
          'revoked',
          'revokedAt',
          'scopes',
        ].sort()
      )
    }
    const serialized = JSON.stringify(listed.body)
    expect(serialized).not.toContain(second.token)
    expect(serialized).not.toMatch(/token|hash/i)

    // Using a credential is reflected as lastUsedAt.
    expect(
      (await call('GET', '/api/v1/identity', undefined, extensionAuth(second.token))).status
    ).toBe(200)
    // The last-used touch is asynchronous to the authenticated request.
    await vi.waitFor(async () => {
      const afterUse = await call('GET', `/api/v1/system/extensions/${extensionId}/credentials`)
      expect(
        afterUse.body.data.credentials.find((entry: any) => entry.id === second.id).lastUsedAt
      ).toEqual(expect.any(String))
    })

    const empty = await call(
      'GET',
      `/api/v1/system/extensions/ext-none-${randomBytes(4).toString('hex')}/credentials`
    )
    expect(empty.status).toBe(200)
    expect(empty.body.data).toEqual({ credentials: [], truncated: false })
    expect((await call('GET', '/api/v1/system/extensions/Not_A_Slug/credentials')).status).toBe(400)

    // Non-master callers: an operator wildcard key, the extension's own
    // wildcard credential, another extension's credential and a team owner.
    const operator = await call('POST', '/api/v1/api-keys', { label: 'operator', scopes: ['*'] })
    expect(operator.status).toBe(201)
    const team = `ext-team-${randomBytes(4).toString('hex')}`
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [team, 'extensions'])
    const member = await call('POST', '/api/v1/members', {
      login: `extowner${randomBytes(3).toString('hex')}`,
      teamId: team,
      role: 'owner',
    })
    expect(member.status).toBe(201)
    for (const [label, token] of [
      ['operator key', operator.body.data.key.token],
      ['own extension credential', second.token],
      ['other extension credential', other.token],
      ['team owner', member.body.data.credential],
    ] as const) {
      const denied = await call(
        'GET',
        `/api/v1/system/extensions/${extensionId}/credentials`,
        undefined,
        { authorization: `Bearer ${token}` }
      )
      expect(denied.status, label).toBe(403)
      expect(JSON.stringify(denied.body), label).not.toContain(first.id)
    }

    await call('DELETE', `/api/v1/system/extensions/${extensionId}`)
    await call('DELETE', `/api/v1/system/extensions/${otherId}`)
    await call('DELETE', `/api/v1/api-keys/${operator.body.data.key.id}`)
  })

  it('paginates the extension inventory by id cursor', async () => {
    const suffix = randomBytes(4).toString('hex')
    // The zz- prefix sorts after the ext-… ids every other test in the
    // shared database uses, so the keyset assertions below do not depend on
    // which extensions other tests left registered. `zz-page-<suffix>-` is a
    // strict prefix of both ids and therefore a cursor positioned
    // immediately in front of firstId without existing itself.
    const firstId = `zz-page-${suffix}-a`
    const secondId = `zz-page-${suffix}-b`
    for (const extensionId of [firstId, secondId]) {
      const credential = await createCredential(extensionId, ['workers:read'])
      expect(
        (
          await call(
            'POST',
            '/api/internal/extensions/register',
            registration(extensionId),
            extensionAuth(credential.token)
          )
        ).status
      ).toBe(200)
    }

    const first = await call(
      'GET',
      `/api/v1/system/extensions?limit=1&cursor=${encodeURIComponent(`zz-page-${suffix}-`)}`
    )
    expect(first.status).toBe(200)
    expect(first.body.data.extensions).toHaveLength(1)
    expect(first.body.data.extensions[0].id).toBe(firstId)
    expect(first.body.data.hasMore).toBe(true)
    expect(first.body.data.nextCursor).toBe(firstId)

    const second = await call(
      'GET',
      `/api/v1/system/extensions?limit=1&cursor=${encodeURIComponent(first.body.data.nextCursor)}`
    )
    expect(second.status).toBe(200)
    expect(second.body.data.extensions).toHaveLength(1)
    expect(second.body.data.extensions[0].id).toBe(secondId)
    expect(second.body.data.hasMore).toBe(false)
    expect(second.body.data.nextCursor).toBeNull()

    const invalid = await call('GET', '/api/v1/system/extensions?limit=0')
    expect(invalid.status).toBe(400)

    await call('DELETE', `/api/v1/system/extensions/${firstId}`)
    await call('DELETE', `/api/v1/system/extensions/${secondId}`)
  })

  it('keeps extension credentials inside their scopes and out of credential administration', async () => {
    const extensionId = `ext-${randomBytes(4).toString('hex')}`
    const narrow = await createCredential(extensionId, ['workers:read'])
    const narrowAuth = extensionAuth(narrow.token)

    const identity = await call('GET', '/api/v1/identity', undefined, narrowAuth)
    expect(identity.status).toBe(200)
    expect(identity.body.data).toMatchObject({
      authType: 'extension',
      login: `extension:${extensionId}`,
      extension: { id: extensionId },
    })

    expect((await call('GET', '/api/v1/backups', undefined, narrowAuth)).status).toBe(403)
    const deniedAudit = await pool.query(
      `select action,actor_kind,actor_id,outcome from plane_audit_events
        where actor_kind='extension' and actor_id=$1 and outcome='denied'
        order by id desc limit 1`,
      [extensionId]
    )
    expect(deniedAudit.rows[0]).toMatchObject({
      action: 'backup.read',
      actor_kind: 'extension',
      actor_id: extensionId,
      outcome: 'denied',
    })
    expect(
      (await call('POST', '/api/v1/api-keys', { label: 'escape', scopes: ['*'] }, narrowAuth))
        .status
    ).toBe(403)
    expect((await call('GET', '/api/v1/system/extensions', undefined, narrowAuth)).status).toBe(403)

    const wildcard = await createCredential(extensionId, ['*'], 'wildcard boundary probe')
    const wildcardAuth = extensionAuth(wildcard.token)
    for (const [method, path, body] of [
      ['GET', '/api/v1/system/extensions', undefined],
      ['POST', '/api/v1/api-keys', { label: 'escape', scopes: ['*'] }],
      ['GET', '/api/v1/members', undefined],
      ['GET', '/api/v1/audit-events', undefined],
    ] as const) {
      const denied = await call(method, path, body, wildcardAuth)
      expect(denied.status, `${method} ${path}`).toBe(403)
    }

    // Extension credentials are governed only through the extension routes:
    // the operator-key inventory and mutation routes must not expose or alter them.
    const operatorKeyList = await call('GET', '/api/v1/api-keys')
    expect(operatorKeyList.status).toBe(200)
    const listedIds = operatorKeyList.body.data.keys.map((key: any) => key.id)
    expect(listedIds).not.toContain(narrow.id)
    expect(listedIds).not.toContain(wildcard.id)
    expect(
      (await call('PATCH', `/api/v1/api-keys/${narrow.id}`, { label: 'renamed' })).status
    ).toBe(404)
    expect((await call('DELETE', `/api/v1/api-keys/${narrow.id}`)).status).toBe(404)

    // An ordinary operator key is not an extension credential on the internal channel.
    const operator = await call('POST', '/api/v1/api-keys', { label: 'operator', scopes: ['*'] })
    expect(operator.status).toBe(201)
    expect(
      (
        await call(
          'POST',
          '/api/internal/extensions/register',
          registration(extensionId),
          extensionAuth(operator.body.data.key.token)
        )
      ).status
    ).toBe(401)

    await call('DELETE', `/api/v1/system/extensions/${extensionId}/credentials/${narrow.id}`)
    await call('DELETE', `/api/v1/system/extensions/${extensionId}/credentials/${wildcard.id}`)
  })
  it('merges extension features into the registry, scopes reads and preserves overrides on removal', async () => {
    const extensionId = `ext-${randomBytes(4).toString('hex')}`
    const featureId = `ext.${extensionId}.lifecycle`
    const credential = await createCredential(extensionId, ['workers:read'])
    const auth = extensionAuth(credential.token)
    expect(
      (await call('POST', '/api/internal/extensions/register', registration(extensionId), auth))
        .status
    ).toBe(200)

    const ownerView = async () => {
      const listed = await call('GET', '/api/v1/features')
      expect(listed.status).toBe(200)
      return listed.body.data.features.find((feature: any) => feature.id === featureId)
    }
    const extensionView = async () => {
      const listed = await call('GET', '/api/internal/extensions/features', undefined, auth)
      expect(listed.status, listed.body?.error?.message).toBe(200)
      return listed.body.data.features.find((feature: any) => feature.id === featureId)
    }

    const registered = await ownerView()
    expect(registered).toMatchObject({
      id: featureId,
      status: 'off',
      overridden: false,
      default: false,
      stage: 'beta',
      extension: {
        id: extensionId,
        displayName: 'Lifecycle extension',
        status: 'offline',
      },
    })
    expect((await extensionView()).status).toBe('off')

    const rejected = await call('PUT', `/api/v1/system/features/${featureId}`, {
      enabled: true,
      revision: 0,
    })
    expect(rejected.status).toBe(409)
    expect(rejected.body.error).toMatchObject({
      code: 'OF_FEATURE_UNAVAILABLE',
      reason: { code: 'extension_missing' },
    })

    await call(
      'POST',
      '/api/internal/extensions/heartbeat',
      { status: 'healthy', statusReason: null },
      auth
    )
    expect((await ownerView()).extension).toMatchObject({ status: 'healthy' })
    const enabled = await call('PUT', `/api/v1/system/features/${featureId}`, {
      enabled: true,
      revision: 0,
    })
    expect(enabled.status, enabled.body?.error?.message).toBe(200)
    expect(enabled.body.data.feature).toMatchObject({
      id: featureId,
      status: 'on',
      overridden: true,
      extension: { status: 'healthy' },
    })
    const extensionEffective = await extensionView()
    expect(extensionEffective).toMatchObject({
      id: featureId,
      status: 'on',
      extension: { status: 'healthy' },
    })
    expect(extensionEffective.reason).toBeUndefined()

    const otherId = `ext-${randomBytes(4).toString('hex')}`
    const otherCredential = await createCredential(otherId, ['workers:read'])
    const otherAuth = extensionAuth(otherCredential.token)
    expect(
      (await call('POST', '/api/internal/extensions/register', registration(otherId), otherAuth))
        .status
    ).toBe(200)
    const ownList = await call('GET', '/api/internal/extensions/features', undefined, auth)
    expect(ownList.status).toBe(200)
    expect(ownList.body.data.features.map((entry: any) => entry.id)).toEqual([featureId])
    const otherList = await call('GET', '/api/internal/extensions/features', undefined, otherAuth)
    expect(otherList.status).toBe(200)
    expect(otherList.body.data.features.map((entry: any) => entry.id)).toEqual([
      `ext.${otherId}.lifecycle`,
    ])
    expect((await call('GET', '/api/internal/extensions/features')).status).toBe(401)
    await call('DELETE', `/api/v1/system/extensions/${otherId}`)

    await call(
      'POST',
      '/api/internal/extensions/heartbeat',
      { status: 'degraded', statusReason: 'one replica is behind' },
      auth
    )
    expect(await extensionView()).toMatchObject({
      id: featureId,
      status: 'on',
      extension: { status: 'degraded', statusReason: 'one replica is behind' },
    })

    await call(
      'POST',
      '/api/internal/extensions/heartbeat',
      { status: 'unhealthy', statusReason: 'probe failed' },
      auth
    )
    expect(await ownerView()).toMatchObject({
      status: 'unavailable',
      reason: { code: 'extension_missing' },
      extension: { status: 'unhealthy', statusReason: 'probe failed' },
    })
    expect(await extensionView()).toMatchObject({
      status: 'unavailable',
      reason: { code: 'extension_missing' },
    })

    await call(
      'POST',
      '/api/internal/extensions/heartbeat',
      { status: 'healthy', statusReason: null },
      auth
    )
    expect((await extensionView()).status).toBe('on')

    const deregistered = await call('DELETE', `/api/v1/system/extensions/${extensionId}`)
    expect(deregistered.status).toBe(200)
    expect(await ownerView()).toBeUndefined()
    const stored = await pool.query('select * from plane_feature_overrides where feature_id=$1', [
      featureId,
    ])
    expect(stored.rowCount).toBe(1)

    const replacement = await createCredential(extensionId, ['workers:read'])
    const replacementAuth = extensionAuth(replacement.token)
    expect(
      (
        await call(
          'POST',
          '/api/internal/extensions/register',
          registration(extensionId),
          replacementAuth
        )
      ).status
    ).toBe(200)
    expect(await ownerView()).toMatchObject({
      id: featureId,
      status: 'unavailable',
      overridden: true,
      reason: { code: 'extension_missing' },
    })
    await call(
      'POST',
      '/api/internal/extensions/heartbeat',
      { status: 'healthy', statusReason: null },
      replacementAuth
    )
    expect(await ownerView()).toMatchObject({
      id: featureId,
      status: 'on',
      overridden: true,
      extension: { status: 'healthy' },
    })

    await call('DELETE', `/api/v1/system/extensions/${extensionId}`)
  })
})
