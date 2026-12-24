import type { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { z } from 'zod'
import { insertAuditEvent, requestIdOf, requestIp } from '../audit.js'
import { isAdminToken, parse, readJson, rows, type AdminDeps } from '../admin/context.js'
import {
  enrollmentRequired,
  readLiveConsoleSession,
  type SessionPrincipalKind,
} from '../admin/authSessions.js'
import { extensionIdentityKeys, signExtensionIdentity } from '../extensionIdentity.js'
import {
  extensionIdSchema,
  parseExtensionManifest,
  type ExtensionManifest,
} from '../extensionManifest.js'
import { FeatureDisabledError } from '../featureGates.js'
import { effectivePolicy } from '../stepUp/policy.js'

const identityRequestSchema = z.strictObject({
  session: z.string().min(1).max(256),
  requestId: z.string().regex(/^[0-9a-f]{24}$/),
})

function manifestFromRow(row: Record<string, unknown>): ExtensionManifest {
  const raw = row.manifest
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw
  // Writes are validated before storage. Revalidating here keeps a hand-edited
  // or downgraded database from widening the routing contract silently.
  return parseExtensionManifest(value)
}

async function readExtension(deps: AdminDeps, id: string): Promise<ExtensionManifest | null> {
  const [row] = await rows(deps, 'select manifest from plane_extensions where extension_id=$1', [
    id,
  ])
  return row ? manifestFromRow(row) : null
}

function adminBearerOrThrow(header: string | undefined, deps: AdminDeps): void {
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (!isAdminToken(token, deps.adminToken)) {
    throw new OfControlError(
      401,
      'Invalid extension administration token',
      'OF_EXTENSION_UNAUTHORIZED'
    )
  }
}

function assertExtensionFeatureOn(deps: AdminDeps, feature: string): void {
  if (!deps.featureFlags)
    throw new OfControlError(503, 'Features unavailable', 'OF_FEATURES_UNAVAILABLE')
  if (!deps.featureFlags.isOn('extensions')) throw new FeatureDisabledError('extensions')
  if (feature !== 'extensions' && !deps.featureFlags.isOn(feature)) {
    throw new FeatureDisabledError(feature)
  }
}

/** Console extension control channel. The plane never exposes these routes
 *  through the console's ordinary API proxy: registration mutates internal
 *  routing state, and identity minting turns the console-held session into a
 *  credential for a different service. Both therefore sit behind the master
 *  bearer the trusted console server already holds; only the public key
 *  document is unauthenticated because extensions must be able to verify
 *  tokens without holding plane credentials. */
export function registerInternalExtensionRoutes(app: Hono, deps: AdminDeps): void {
  app.use('/api/internal/extensions/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    if (c.req.method !== 'GET' || c.req.path !== '/api/internal/extensions/identity-keys') {
      adminBearerOrThrow(c.req.header('authorization'), deps)
    }
    await next()
  })

  app.get('/api/internal/extensions/identity-keys', (c) => {
    if (!deps.signing) {
      throw new OfControlError(
        503,
        'Extension identity signing is unavailable',
        'OF_EXTENSION_IDENTITY_UNAVAILABLE'
      )
    }
    return c.json({ data: extensionIdentityKeys(deps.signing) })
  })

  app.put('/api/internal/extensions/:id', async (c) => {
    const id = parse(extensionIdSchema, c.req.param('id'))
    const manifest = parseExtensionManifest(await readJson(c, 32 * 1024))
    if (manifest.id !== id) {
      throw new OfControlError(400, 'Invalid extension manifest: id must match the route id')
    }
    const client = await deps.pool.connect()
    let inTransaction = false
    try {
      await client.query('begin')
      inTransaction = true
      // Registrations are rare, but serialize them so the bounded navigation
      // document cannot be overrun by concurrent upserts.
      await client.query("select pg_advisory_xact_lock(hashtext('plane-extensions'))")
      const existing = await client.query('select 1 from plane_extensions where extension_id=$1', [
        manifest.id,
      ])
      if ((existing.rowCount ?? 0) === 0) {
        const count = await client.query('select count(*)::int as count from plane_extensions')
        if (Number((count.rows[0] as { count?: unknown } | undefined)?.count ?? 0) >= 100) {
          throw new OfControlError(
            409,
            'Extension registration limit reached (100)',
            'OF_EXTENSION_LIMIT'
          )
        }
      }
      await client.query(
        `insert into plane_extensions (extension_id, feature_id, ui_base_url, manifest)
         values ($1,$2,$3,$4)
         on conflict (extension_id) do update set
           feature_id=excluded.feature_id,
           ui_base_url=excluded.ui_base_url,
           manifest=excluded.manifest,
           updated_at=now()`,
        [manifest.id, manifest.feature, manifest.ui.baseUrl, JSON.stringify(manifest)]
      )
      await insertAuditEvent(client, {
        actorKind: 'admin',
        actorId: 'master',
        action: 'extension.upsert',
        resourceKind: 'extension',
        resourceId: manifest.id,
        requestId: requestIdOf(c),
        sourceIp: requestIp(c),
        details: { feature: manifest.feature, navItems: manifest.navItems.length },
      })
      await client.query('commit')
      inTransaction = false
    } catch (error) {
      if (inTransaction) await client.query('rollback').catch(() => {})
      throw error
    } finally {
      client.release()
    }
    return c.json({ data: { extension: manifest } })
  })

  app.delete('/api/internal/extensions/:id', async (c) => {
    const id = parse(extensionIdSchema, c.req.param('id'))
    const client = await deps.pool.connect()
    let inTransaction = false
    try {
      await client.query('begin')
      inTransaction = true
      const deleted = await client.query(
        'delete from plane_extensions where extension_id=$1 returning extension_id',
        [id]
      )
      if ((deleted.rowCount ?? 0) === 0) {
        throw new OfControlError(404, 'Extension not found', 'OF_NOT_FOUND')
      }
      await insertAuditEvent(client, {
        actorKind: 'admin',
        actorId: 'master',
        action: 'extension.delete',
        resourceKind: 'extension',
        resourceId: id,
        requestId: requestIdOf(c),
        sourceIp: requestIp(c),
      })
      await client.query('commit')
      inTransaction = false
    } catch (error) {
      if (inTransaction) await client.query('rollback').catch(() => {})
      throw error
    } finally {
      client.release()
    }
    return c.json({ data: { deleted: true } })
  })

  app.post('/api/internal/extensions/:id/identity', async (c) => {
    if (!deps.signing) {
      throw new OfControlError(
        503,
        'Extension identity signing is unavailable',
        'OF_EXTENSION_IDENTITY_UNAVAILABLE'
      )
    }
    const id = parse(extensionIdSchema, c.req.param('id'))
    const body = parse(identityRequestSchema, await readJson(c, 4 * 1024))
    const manifest = await readExtension(deps, id)
    if (!manifest) throw new OfControlError(404, 'Extension not found', 'OF_NOT_FOUND')
    assertExtensionFeatureOn(deps, manifest.feature)

    const session = await readLiveConsoleSession(deps, body.session)
    if (!session) {
      throw new OfControlError(401, 'Session expired or revoked', 'OF_SESSION_INVALID')
    }
    const kind = session.principal_kind as SessionPrincipalKind
    const aal = Number(session.aal)
    const hasFactor = session.has_factor === true
    const policy = effectivePolicy(session.require_enrollment == null ? undefined : session)
    if (aal < 2 && hasFactor && policy.signInRequired) {
      throw new OfControlError(
        403,
        'Verify the second factor to continue',
        'OF_SECOND_FACTOR_REQUIRED'
      )
    }
    if (!hasFactor && enrollmentRequired(policy, kind)) {
      throw new OfControlError(
        403,
        'Set up a second factor (Settings → Security) to continue',
        'OF_ENROLLMENT_REQUIRED'
      )
    }

    const login = String(session.login)
    const [user] = await rows(
      deps,
      'select platform_role from plane_users where login=$1 and disabled_at is null',
      [login]
    )
    const storedRole = user?.platform_role
    // Members created by an older replica can have a live legacy credential
    // session before the schema backfill creates their plane_users row; their
    // role is still member. Admin-kind sessions always need the user row
    // because it is the owner/admin distinction and the disable check.
    const platformRole = kind === 'member' && storedRole === undefined ? 'member' : storedRole
    if (platformRole !== 'owner' && platformRole !== 'admin' && platformRole !== 'member') {
      throw new OfControlError(401, 'Session expired or revoked', 'OF_SESSION_INVALID')
    }
    if ((platformRole === 'member') !== (kind === 'member')) {
      throw new OfControlError(401, 'Session expired or revoked', 'OF_SESSION_INVALID')
    }
    const memberships = await rows(
      deps,
      'select team_id, role from plane_team_members where login=$1 order by team_id',
      [login]
    )
    const teamRoles: Record<string, 'viewer' | 'deployer' | 'owner'> = {}
    for (const membership of memberships) {
      const role = membership.role
      if (role === 'viewer' || role === 'deployer' || role === 'owner') {
        teamRoles[String(membership.team_id)] = role
      }
    }
    const identity = signExtensionIdentity(deps.signing, id, {
      userId: login,
      platformRole,
      teamRoles,
      requestId: body.requestId,
    })
    return c.json({
      data: {
        identity,
        extension: {
          id: manifest.id,
          feature: manifest.feature,
          uiBaseUrl: manifest.ui.baseUrl,
        },
      },
    })
  })
}
