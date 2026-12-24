/**
 * Extension registry, credentials, lifecycle and internal controller API.
 *
 * The plane stores extension state and enforces authorization; extension code
 * runs out of process and reaches the plane only through these endpoints with
 * a scoped API key bound to one extension id. See docs/extensions.md.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import {
  EXTENSION_HEARTBEAT_INTERVAL_MS,
  EXTENSION_OFFLINE_AFTER_MS,
  ExtensionApiUnsupportedError,
  OF_FEATURE_DEFINITIONS,
  OfControlError,
  extensionApiSupported,
  extensionConfigInput,
  extensionConfigResultSchema,
  extensionConfigUpdateResultSchema,
  extensionEventPageSchema,
  extensionEventsQuery,
  extensionHeartbeatBody,
  extensionIdSchema,
  extensionListSchema,
  extensionManifestV1,
  extensionRegisterBody,
  extensionRegistrationResultSchema,
  extensionViewSchema,
  type ExtensionEvent,
  type ExtensionManifestV1,
  type ExtensionStatus,
  type ExtensionView,
} from 'openflare-control'
import { auditHint, recordAudit, resolveAuditActor } from './audit.js'
import {
  parse,
  readJson,
  readJsonOrEmpty,
  requireMasterToken,
  rows,
  type AdminDeps,
  type Row,
} from './admin/context.js'
import { apiKeyScopeShape } from './admin/apiKeys.js'
import type { FeatureFlags } from './featureFlags.js'

declare module 'hono' {
  interface ContextVariableMap {
    extensionPrincipal?: {
      keyId: string
      extensionId: string
      scopes: string[]
    }
  }
}

export const extensionCredentialInput = z
  .object({
    label: z.string().min(1).max(80).optional(),
    scopes: apiKeyScopeShape,
    expiresAt: z.string().datetime({ offset: true }).optional(),
  })
  .strict()
export type ExtensionCredentialInput = z.output<typeof extensionCredentialInput>

export const extensionCredentialResultSchema = z.strictObject({
  key: z.strictObject({
    id: z.string(),
    label: z.string(),
    scopes: z.array(z.string()),
    extensionId: z.string(),
    createdAt: z.string(),
    expiresAt: z.string().nullable(),
    revokedAt: z.string().nullable(),
    lastUsedAt: z.string().nullable(),
    token: z.string(),
  }),
})

interface ExtensionRow extends Row {
  id: string
  display_name: string
  version: string
  extension_api_version: string
  manifest: unknown
  status: string
  status_reason: string
  registered_at: unknown
  last_seen_at: unknown
  offline?: boolean
}

interface ExtensionPrincipal {
  keyId: string
  extensionId: string
  scopes: string[]
}

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex')

const iso = (value: unknown): string =>
  value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString()

function manifestView(row: ExtensionRow): ExtensionManifestV1 {
  const parsed = extensionManifestV1.safeParse(row.manifest)
  return parsed.success ? parsed.data : extensionManifestV1.parse({})
}

function extensionView(row: ExtensionRow): ExtensionView {
  const offline = row.offline === true
  const status = (offline ? 'offline' : row.status) as ExtensionStatus
  const reason = typeof row.status_reason === 'string' ? row.status_reason.trim() : ''
  return extensionViewSchema.parse({
    id: row.id,
    displayName: row.display_name,
    version: row.version,
    extensionApi: row.extension_api_version,
    manifest: manifestView(row),
    status,
    statusReason: reason.length > 0 ? reason : null,
    registeredAt: iso(row.registered_at),
    lastSeenAt: iso(row.last_seen_at),
  })
}

function registrationResult(row: ExtensionRow) {
  return extensionRegistrationResultSchema.parse({
    extension: extensionView(row),
    heartbeatIntervalMs: EXTENSION_HEARTBEAT_INTERVAL_MS,
    offlineAfterMs: EXTENSION_OFFLINE_AFTER_MS,
  })
}

function assertExtensionFeatureConflictFree(
  manifest: ExtensionManifestV1,
  extensionId: string,
  otherManifests: readonly { id: string; manifest: unknown }[]
): void {
  const ownedByOthers = new Map<string, string>()
  for (const other of otherManifests) {
    if (other.id === extensionId) continue
    const parsed = extensionManifestV1.safeParse(other.manifest)
    if (!parsed.success) continue
    for (const feature of parsed.data.features) ownedByOthers.set(feature.id, other.id)
  }
  const core = new Set<string>(OF_FEATURE_DEFINITIONS.map((feature) => feature.id))
  for (const feature of manifest.features) {
    if (core.has(feature.id)) {
      throw new OfControlError(
        409,
        `Extension feature id ${feature.id} collides with a core feature`,
        'OF_EXTENSION_FEATURE_CONFLICT'
      )
    }
    const owner = ownedByOthers.get(feature.id)
    if (owner) {
      throw new OfControlError(
        409,
        `Extension feature id ${feature.id} is already declared by extension ${owner}`,
        'OF_EXTENSION_FEATURE_CONFLICT'
      )
    }
  }
}

function hasScope(scopes: readonly string[], scope: string): boolean {
  return scopes.includes('*') || scopes.includes(scope)
}

function requireExtensionScope(c: Context, scope: string): ExtensionPrincipal {
  const principal = c.get('extensionPrincipal')
  if (!principal)
    throw new OfControlError(401, 'Invalid extension credential', 'OF_EXTENSION_UNAUTHORIZED')
  if (!hasScope(principal.scopes, scope)) {
    throw new OfControlError(
      403,
      `Extension credential lacks the required scope '${scope}'`,
      'OF_API_KEY_SCOPE'
    )
  }
  return principal
}

async function refreshFeatures(deps: { featureFlags?: FeatureFlags }): Promise<void> {
  if (!deps.featureFlags) return
  try {
    await deps.featureFlags.refresh()
  } catch {
    // ignore: the periodic refresh retries; the write already succeeded.
  }
}

/** Owner/admin management surface under `/api/v1/system/extensions`. */
export function registerExtensionAdminRoutes(app: Hono, deps: AdminDeps): void {
  function master(c: Context, message: string): void {
    requireMasterToken(c, deps, 'OF_CREDENTIAL_MASTER_ONLY', message)
  }

  app.get('/api/v1/system/extensions', async (c) => {
    master(c, 'Reading the extension registry requires the master admin token')
    const list = await rows(
      deps,
      `select *,
              (last_seen_at < now() - make_interval(secs => $1::double precision)) as offline
         from plane_extensions
        order by id`,
      [EXTENSION_OFFLINE_AFTER_MS / 1000]
    )
    return c.json({
      data: extensionListSchema.parse({
        extensions: (list as ExtensionRow[]).map(extensionView),
      }),
    })
  })

  app.delete('/api/v1/system/extensions/:id', async (c) => {
    master(c, 'Deregistering an extension requires the master admin token')
    const id = parse(extensionIdSchema, c.req.param('id'))
    const client = await deps.pool.connect()
    let inTransaction = false
    try {
      await client.query('begin')
      inTransaction = true
      const removed = await client.query('delete from plane_extensions where id=$1 returning id', [
        id,
      ])
      if ((removed.rowCount ?? 0) === 0) {
        throw new OfControlError(404, 'Extension not found', 'OF_EXTENSION_NOT_FOUND')
      }
      const revoked = await client.query(
        `update plane_api_keys set revoked_at=now()
          where extension_id=$1 and revoked_at is null
          returning id`,
        [id]
      )
      await recordAudit(
        c,
        {
          action: 'extension.deregister',
          resourceKind: 'extension',
          resourceId: id,
          details: { revokedCredentials: revoked.rowCount ?? 0 },
        },
        client
      )
      await client.query('commit')
      inTransaction = false
      await refreshFeatures(deps)
      return c.json({ data: { deleted: true } })
    } catch (error) {
      if (inTransaction) await client.query('rollback').catch(() => {})
      throw error
    } finally {
      client.release()
    }
  })

  app.post('/api/v1/system/extensions/:id/credentials', async (c) => {
    master(c, 'Creating extension credentials requires the master admin token')
    const extensionId = parse(extensionIdSchema, c.req.param('id'))
    const body = parse(extensionCredentialInput, await readJson(c))
    if (body.expiresAt !== undefined && Date.parse(body.expiresAt) <= Date.now()) {
      throw new OfControlError(400, 'Credential expiry must be in the future')
    }
    const id = randomBytes(8).toString('hex')
    const token = `ofk_${randomBytes(24).toString('hex')}`
    const label = body.label ?? `${extensionId} extension credential`
    const session = c.get('consoleSession')
    await deps.pool.query(
      `insert into plane_api_keys
         (id, label, token_hash, scopes, expires_at, extension_id, created_by)
       values ($1,$2,$3,$4,$5,$6,$7)`,
      [
        id,
        label,
        tokenHash(token),
        JSON.stringify(body.scopes),
        body.expiresAt ?? null,
        extensionId,
        session?.kind === 'admin' ? session.login : null,
      ]
    )
    const [row] = await rows(deps, 'select * from plane_api_keys where id=$1', [id])
    auditHint(c, {
      action: 'extension.credential.create',
      resourceKind: 'extension',
      resourceId: extensionId,
      details: {
        credentialId: id,
        label,
        scopes: body.scopes,
        expiresAt: body.expiresAt ?? null,
      },
    })
    return c.json(
      {
        data: extensionCredentialResultSchema.parse({
          key: {
            id: row!.id,
            label,
            scopes: body.scopes,
            extensionId,
            createdAt: iso(row!.created_at),
            expiresAt: row!.expires_at == null ? null : iso(row!.expires_at),
            revokedAt: row!.revoked_at == null ? null : iso(row!.revoked_at),
            lastUsedAt: row!.last_used_at == null ? null : iso(row!.last_used_at),
            token,
          },
        }),
      },
      201
    )
  })

  app.delete('/api/v1/system/extensions/:id/credentials/:credentialId', async (c) => {
    master(c, 'Revoking extension credentials requires the master admin token')
    const extensionId = parse(extensionIdSchema, c.req.param('id'))
    const credentialId = c.req.param('credentialId')
    const result = await deps.pool.query(
      `update plane_api_keys set revoked_at=now()
        where id=$1 and extension_id=$2 and revoked_at is null
        returning id`,
      [credentialId, extensionId]
    )
    if ((result.rowCount ?? 0) === 0) {
      throw new OfControlError(404, 'Extension credential not found', 'OF_API_KEY_NOT_FOUND')
    }
    auditHint(c, {
      action: 'extension.credential.revoke',
      resourceKind: 'extension',
      resourceId: extensionId,
      details: { credentialId },
    })
    return c.json({ data: { deleted: true } })
  })

  app.put('/api/v1/system/extensions/:id/config', async (c) => {
    master(c, 'Changing extension configuration requires the master admin token')
    const extensionId = parse(extensionIdSchema, c.req.param('id'))
    const body = parse(extensionConfigInput, await readJson(c, 256 * 1024))
    const actor = resolveAuditActor(c)
    const client = await deps.pool.connect()
    let inTransaction = false
    try {
      await client.query('begin')
      inTransaction = true
      // Lock the registration row so a concurrent deregister cannot delete
      // the extension between the existence check and the upsert.
      const [exists] = await rows(client, 'select id from plane_extensions where id=$1 for share', [
        extensionId,
      ])
      if (!exists) throw new OfControlError(404, 'Extension not found', 'OF_EXTENSION_NOT_FOUND')
      const [saved] = await rows(
        client,
        `insert into plane_extension_configs (extension_id, config, updated_at, updated_by)
         values ($1, $2::jsonb, now(), $3)
         on conflict (extension_id) do update
           set config=excluded.config, updated_at=now(), updated_by=excluded.updated_by
         returning updated_at`,
        [extensionId, JSON.stringify(body.config), `${actor.kind}:${actor.id}`]
      )
      await client.query('commit')
      inTransaction = false
      auditHint(c, {
        action: 'extension.config.update',
        resourceKind: 'extension',
        resourceId: extensionId,
        // Configuration is opaque and may contain sensitive values; only key
        // names are recorded in the audit trail.
        details: { keys: Object.keys(body.config).sort() },
      })
      return c.json({
        data: extensionConfigUpdateResultSchema.parse({ updatedAt: iso(saved!.updated_at) }),
      })
    } catch (error) {
      if (inTransaction) await client.query('rollback').catch(() => {})
      throw error
    } finally {
      client.release()
    }
  })
}

export interface InternalExtensionDeps {
  pool: AdminDeps['pool']
  featureFlags?: FeatureFlags
}

/** Extension-facing internal API under `/api/internal/extensions`. */
export function registerInternalExtensionRoutes(app: Hono, deps: InternalExtensionDeps): void {
  app.use('/api/internal/extensions/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    const header = c.req.header('authorization') ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (!/^ofk_[0-9a-f]{48}$/.test(token)) {
      throw new OfControlError(401, 'Invalid extension credential', 'OF_EXTENSION_UNAUTHORIZED')
    }
    const [row] = await rows(
      deps,
      `select id, extension_id, scopes
         from plane_api_keys
        where token_hash=$1
          and extension_id is not null
          and revoked_at is null
          and (expires_at is null or expires_at>now())`,
      [tokenHash(token)]
    )
    if (!row) {
      throw new OfControlError(401, 'Invalid extension credential', 'OF_EXTENSION_UNAUTHORIZED')
    }
    const scopes = Array.isArray(row.scopes) ? (row.scopes as string[]) : []
    const principal: ExtensionPrincipal = {
      keyId: String(row.id),
      extensionId: String(row.extension_id),
      scopes,
    }
    c.set('extensionPrincipal', principal)
    c.set('auditActor', { kind: 'extension', id: principal.extensionId })
    await next()
  })

  app.post('/api/internal/extensions/register', async (c) => {
    const principal = requireExtensionScope(c, 'extensions:write')
    const body = parse(extensionRegisterBody, await readJson(c))
    if (body.id !== principal.extensionId) {
      throw new OfControlError(
        403,
        'Extension credential is bound to a different extension id',
        'OF_EXTENSION_IDENTITY_MISMATCH'
      )
    }
    if (!extensionApiSupported(body.extensionApi)) {
      throw new ExtensionApiUnsupportedError(body.extensionApi)
    }
    const manifest = parse(extensionManifestV1, body.manifest)
    const client = await deps.pool.connect()
    let inTransaction = false
    let row: Row
    try {
      await client.query('begin')
      inTransaction = true
      // Serialize manifest feature-id ownership checks with concurrent
      // registrations so two extensions cannot claim the same feature id.
      await client.query("select pg_advisory_xact_lock(hashtext('plane-extensions-register'))")
      const existing = await rows(
        client,
        'select id, manifest from plane_extensions where id<>$1',
        [body.id]
      )
      assertExtensionFeatureConflictFree(
        manifest,
        body.id,
        existing as { id: string; manifest: unknown }[]
      )
      const [inserted] = await rows(
        client,
        `insert into plane_extensions
           (id, display_name, version, extension_api_version, manifest, status, status_reason,
            registered_at, last_seen_at)
         values ($1,$2,$3,$4,$5::jsonb,'healthy','',now(),now())
         on conflict (id) do update
           set display_name=excluded.display_name,
               version=excluded.version,
               extension_api_version=excluded.extension_api_version,
               manifest=excluded.manifest,
               status='healthy',
               status_reason='',
               last_seen_at=now()
         returning *, false as offline`,
        [body.id, body.displayName, body.version, body.extensionApi, JSON.stringify(manifest)]
      )
      row = inserted!
      await recordAudit(
        c,
        {
          action: 'extension.register',
          resourceKind: 'extension',
          resourceId: body.id,
          details: {
            version: body.version,
            extensionApi: body.extensionApi,
            features: manifest.features.map((feature) => feature.id),
          },
        },
        client
      )
      await client.query('commit')
      inTransaction = false
    } catch (error) {
      if (inTransaction) await client.query('rollback').catch(() => {})
      throw error
    } finally {
      client.release()
    }
    await refreshFeatures(deps)
    return c.json({ data: registrationResult(row as ExtensionRow) })
  })

  app.post('/api/internal/extensions/heartbeat', async (c) => {
    const principal = requireExtensionScope(c, 'extensions:write')
    const body = parse(extensionHeartbeatBody, await readJsonOrEmpty(c))
    const status = body.status
    const reason = status === 'healthy' ? '' : (body.statusReason ?? '')
    const [row] = await rows(
      deps,
      `update plane_extensions
          set status=$1, status_reason=$2, last_seen_at=now()
        where id=$3
        returning *, false as offline`,
      [status, reason, principal.extensionId]
    )
    if (!row) {
      throw new OfControlError(404, 'Extension is not registered', 'OF_EXTENSION_NOT_REGISTERED')
    }
    return c.json({ data: registrationResult(row as ExtensionRow) })
  })

  app.get('/api/internal/extensions/:id/config', async (c) => {
    const principal = requireExtensionScope(c, 'extensions:read')
    const extensionId = parse(extensionIdSchema, c.req.param('id'))
    if (extensionId !== principal.extensionId) {
      throw new OfControlError(
        403,
        'An extension credential may only read its own configuration',
        'OF_EXTENSION_SCOPE'
      )
    }
    const [row] = await rows(
      deps,
      `select e.id, coalesce(c.config, '{}'::jsonb) as config
         from plane_extensions e
         left join plane_extension_configs c on c.extension_id=e.id
        where e.id=$1`,
      [extensionId]
    )
    if (!row) {
      throw new OfControlError(404, 'Extension is not registered', 'OF_EXTENSION_NOT_REGISTERED')
    }
    return c.json({
      data: extensionConfigResultSchema.parse({
        config: row.config && typeof row.config === 'object' ? row.config : {},
      }),
    })
  })

  app.get('/api/internal/extensions/events', async (c) => {
    requireExtensionScope(c, 'extensions:read')
    const query = parse(extensionEventsQuery, c.req.query())
    const cursor = query.cursor ?? '0'
    if (BigInt(cursor) > 9223372036854775807n) {
      throw new OfControlError(400, 'cursor is out of range')
    }
    const limit = query.limit === undefined ? 50 : Number(query.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new OfControlError(400, 'limit must be between 1 and 100')
    }
    const found = await rows(
      deps,
      `select id, occurred_at, actor_kind, actor_id, team_id, action, resource_kind,
              resource_id, outcome, details
         from plane_audit_events
        where id > $1::bigint
        order by id asc
        limit $2`,
      [cursor, limit]
    )
    const events: ExtensionEvent[] = found.map((row) => ({
      cursor: String(row.id),
      type: String(row.action),
      occurredAt: iso(row.occurred_at),
      teamId: typeof row.team_id === 'string' ? row.team_id : null,
      actor: {
        kind: String(row.actor_kind),
        id: String(row.actor_id),
      },
      resource: {
        kind: String(row.resource_kind ?? ''),
        id: String(row.resource_id ?? ''),
      },
      outcome: String(row.outcome),
      details:
        row.details && typeof row.details === 'object' && !Array.isArray(row.details)
          ? (row.details as Record<string, unknown>)
          : {},
    }))
    const nextCursor = events.length > 0 ? events[events.length - 1]!.cursor : cursor
    return c.json({
      data: extensionEventPageSchema.parse({ events, cursor: nextCursor }),
    })
  })
}
