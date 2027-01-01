import { randomBytes } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import {
  OF_EXTENSION_OFFLINE_AFTER_MS,
  OF_FEATURE_DEFINITIONS,
  OfControlError,
  ofExtensionHeartbeatInput,
  ofExtensionIdSchema,
  ofExtensionManifestInput,
  ofExtensionRegisterInput,
} from 'openflare-control'
import { auditHint, recordAudit } from '../audit.js'
import {
  type AdminDeps,
  parse,
  readJson,
  requireMasterToken,
  rows,
  sha256,
  withAdvisoryLocks,
} from './context.js'
import {
  extensionFeatureRegistryId,
  extensionNavPathAllowed,
  featuresCoveringConsolePath,
  normalizeExtensionUiManifest,
  storedExtensionUiBaseUrl,
  withoutExtensionUiBaseUrl,
} from '../extensionUi.js'
import {
  createApiKeyInput,
  shouldTouchApiKeyLastUsed,
  API_KEY_TOUCH_INTERVAL_MS,
} from './apiKeys.js'

/** The only extension protocol major this plane serves. The response detail
 * is a range so future minors do not force extensions to guess versions. */
export const EXTENSION_API_MIN_MAJOR = 1
export const EXTENSION_API_MAX_MAJOR = 1

// The v1 wire schemas (manifest, register, heartbeat) live in
// openflare-control so extensions validate and type their requests against
// exactly what this plane enforces.
export const EXTENSION_OFFLINE_AFTER_MS = OF_EXTENSION_OFFLINE_AFTER_MS

function extensionFeatureLocalId(extensionId: string, id: string): string {
  const prefix = `ext.${extensionId}.`
  return id.startsWith(prefix) ? id.slice(prefix.length) : id
}

export const extensionListQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(500).default(100),
    cursor: ofExtensionIdSchema.optional(),
  })
  .strict()

export class ExtensionApiUnsupportedError extends OfControlError {
  readonly responseFields = {
    details: {
      supportedRange: {
        minMajor: EXTENSION_API_MIN_MAJOR,
        maxMajor: EXTENSION_API_MAX_MAJOR,
      },
    },
  }

  constructor(extensionApi: number) {
    super(
      409,
      `Extension API major ${extensionApi} is not supported by this plane`,
      'OF_EXTENSION_API_UNSUPPORTED'
    )
  }
}

function coreFeatureSlugs(): Set<string> {
  const slugs = new Set<string>()
  for (const feature of OF_FEATURE_DEFINITIONS) {
    slugs.add(feature.id.toLowerCase())
    slugs.add(feature.id.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase())
  }
  return slugs
}

const CORE_FEATURE_SLUGS = coreFeatureSlugs()

export function validateExtensionManifestIds(
  extensionId: string,
  manifest: z.infer<typeof ofExtensionManifestInput>
) {
  const prefix = `ext.${extensionId}.`
  for (const feature of manifest.features) {
    if (feature.id.includes('.') && !feature.id.startsWith(prefix)) {
      throw new OfControlError(
        400,
        `Extension feature id '${feature.id}' must be namespaced under ${prefix}`,
        'OF_EXTENSION_MANIFEST_INVALID'
      )
    }
  }
  const featureLocalIds = manifest.features.map((feature) =>
    extensionFeatureLocalId(extensionId, feature.id)
  )
  const ids = [
    { kind: 'extension', id: extensionId },
    ...featureLocalIds.map((id) => ({ kind: 'feature', id })),
    ...manifest.navItems.map((item) => ({ kind: 'nav item', id: item.id })),
  ]
  const collisions = ids.filter(({ id }) => CORE_FEATURE_SLUGS.has(id)).map(({ id }) => id)
  if (collisions.length > 0) {
    throw new OfControlError(
      400,
      `Extension manifest ids collide with core feature ids: ${[...new Set(collisions)].join(', ')}`,
      'OF_EXTENSION_MANIFEST_INVALID'
    )
  }
  // Feature and navigation ids are different namespaces: a feature commonly
  // has a nav item of the same id. Duplicates matter only within one namespace.
  for (const [kind, values] of [
    ['feature', featureLocalIds],
    ['nav item', manifest.navItems.map((item) => item.id)],
  ] as const) {
    const seen = new Set<string>()
    for (const id of values) {
      if (seen.has(id)) {
        throw new OfControlError(
          400,
          `Extension manifest ${kind} id '${id}' is duplicated`,
          'OF_EXTENSION_MANIFEST_INVALID'
        )
      }
      seen.add(id)
    }
  }

  const navItemIds = new Set(manifest.navItems.map((item) => item.id))
  const routePrefix = `/ext/${extensionId}/`
  for (const feature of manifest.features) {
    for (const navItem of feature.navItems) {
      if (!navItemIds.has(navItem)) {
        throw new OfControlError(
          400,
          `Extension feature '${feature.id}' references unknown nav item '${navItem}'`,
          'OF_EXTENSION_MANIFEST_INVALID'
        )
      }
    }
    for (const route of feature.consoleRoutes) {
      if (!route.startsWith(routePrefix)) {
        throw new OfControlError(
          400,
          `Extension feature '${feature.id}' console route '${route}' must live under ${routePrefix}`,
          'OF_EXTENSION_MANIFEST_INVALID'
        )
      }
    }
  }
}

export const validateExtensionManifest = validateExtensionManifestIds

function assertSupportedExtensionApi(extensionApi: number): void {
  if (extensionApi < EXTENSION_API_MIN_MAJOR || extensionApi > EXTENSION_API_MAX_MAJOR) {
    throw new ExtensionApiUnsupportedError(extensionApi)
  }
}

async function installationId(deps: AdminDeps): Promise<string> {
  const [row] = await rows(deps, 'select id from plane_installation limit 1')
  if (!row) throw new Error('plane installation row is missing')
  return String(row.id)
}

/** Extension feature state is resolved through the shared feature registry.
 * Refresh immediately after a registry/health change so callers observe it
 * without waiting for the periodic refresh; the write itself already committed. */
async function refreshFeatureState(deps: AdminDeps): Promise<void> {
  if (!deps.featureFlags) return
  try {
    await deps.featureFlags.refresh()
  } catch (error) {
    console.error('Failed to refresh feature overrides after extension change', error)
  }
}

/** One registry row. `ui.baseUrl` is an internal routing detail: only the
 * master-gated inventory returns it; responses to the extension's own
 * credential (register, heartbeat) omit it like every API-key read. */
const mapExtension = (
  row: Record<string, unknown>,
  options: { includeUiBaseUrl?: boolean } = {}
) => ({
  id: row.id,
  displayName: row.display_name,
  version: row.version,
  extensionApi: Number(row.extension_api_version),
  identityKeyId: typeof row.identity_key_id === 'string' ? row.identity_key_id : null,
  manifest: options.includeUiBaseUrl ? row.manifest : withoutExtensionUiBaseUrl(row.manifest),
  status: row.offline === true ? 'offline' : row.status,
  statusReason: row.status_reason,
  registeredAt: row.registered_at,
  lastSeenAt: row.last_seen_at,
  lastHeartbeatAt: row.last_heartbeat_at,
})

/** Revoked credentials are kept for audit, so one extension's history grows;
 * the inventory read is capped and signals truncation. */
export const EXTENSION_CREDENTIAL_LIST_CAP = 200

/** Console navigation derives entries from at most this many live registered extensions. */
export const EXTENSION_NAV_LIST_CAP = 200

const extensionLockKey = (extensionId: string) => `plane-extension:${extensionId}`

const mapCredential = (row: Record<string, unknown>, token?: string) => ({
  id: row.id,
  extensionId: row.extension_id,
  label: row.label,
  scopes: row.scopes,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  revoked: row.revoked_at != null,
  revokedAt: row.revoked_at,
  lastUsedAt: row.last_used_at,
  ...(token ? { token } : {}),
})

async function authenticateExtension(c: Context, deps: AdminDeps): Promise<string> {
  const header = c.req.header('authorization') ?? ''
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (!/^ofk_[0-9a-f]{48}$/.test(token))
    throw new OfControlError(401, 'Invalid extension credential')
  const {
    rows: [key],
  } = await deps.pool.query(
    `select id,label,scopes,created_at,expires_at,last_used_at,extension_id from plane_api_keys
      where token_hash=$1 and revoked_at is null and (expires_at is null or expires_at>now())`,
    [sha256(token)]
  )
  if (!key || key.extension_id == null) {
    throw new OfControlError(401, 'Invalid extension credential')
  }
  const extensionId = String(key.extension_id)
  c.set('auditActor', { kind: 'extension', id: extensionId })
  if (shouldTouchApiKeyLastUsed(key.last_used_at)) {
    deps.pool
      .query(
        `update plane_api_keys set last_used_at=now()
          where id=$1 and (last_used_at is null or last_used_at < now() - make_interval(secs => $2::double precision))`,
        [key.id, API_KEY_TOUCH_INTERVAL_MS / 1000]
      )
      .catch(() => {})
  }
  c.set('apiKey', {
    id: String(key.id),
    scopes: Array.isArray(key.scopes) ? (key.scopes as string[]) : [],
    label: String(key.label),
    createdAt: key.created_at,
    expiresAt: key.expires_at,
    lastUsedAt: key.last_used_at,
    extensionId,
  })
  return extensionId
}

/**
 * Plane extension registry and credentials.
 *
 * The public owner surface mints/revokes scoped `ofk_` credentials bound to
 * one extension id. Only those bound credentials may use the internal
 * registration channel. The same rows still pass through the ordinary API-key
 * scope matrix on `/api/v1`, so an extension cannot escape the scopes chosen
 * when its credential was minted; credential administration itself remains
 * master-only through both the route gate and the scope matrix.
 */
export function registerExtensions(app: Hono, deps: AdminDeps): void {
  app.use('/api/internal/extensions/*', async (c, next) => {
    await authenticateExtension(c, deps)
    await next()
  })

  app.post('/api/internal/extensions/register', async (c) => {
    // 256 KiB fits a worst-case schema-valid manifest (100 features plus
    // 100 nav items at their length caps, roughly 120 KiB) with headroom.
    const body = parse(ofExtensionRegisterInput, await readJson(c, 256 * 1024))
    const credentialExtensionId = c.get('apiKey')?.extensionId
    if (body.id !== credentialExtensionId) {
      auditHint(c, { resourceId: body.id })
      throw new OfControlError(403, 'Extension credential is bound to a different extension id')
    }
    assertSupportedExtensionApi(body.extensionApi)
    validateExtensionManifestIds(body.id, body.manifest)
    const manifest = normalizeExtensionUiManifest(body.manifest)
    // Serialize the upsert with deregistration. Authentication can happen
    // just before the owner revokes this credential, so re-check the same key
    // while the extension lock is held: without that check a registration
    // waiting behind deregistration could recreate the row after its key was
    // revoked.
    const row = await withAdvisoryLocks(deps, [extensionLockKey(body.id)], async (db) => {
      const credentialId = c.get('apiKey')?.id
      const valid = await db.query(
        `select 1 from plane_api_keys
          where id=$1 and extension_id=$2 and revoked_at is null
            and (expires_at is null or expires_at>now())`,
        [credentialId, body.id]
      )
      if ((valid.rowCount ?? 0) === 0) {
        throw new OfControlError(401, 'Invalid extension credential')
      }
      // Registration refreshes liveness but deliberately leaves last_heartbeat_at
      // untouched: a re-registration with a preserved healthy status is not new
      // health evidence for the updater's post-stop wait.
      const result = await db.query(
        `insert into plane_extensions
           (id, display_name, version, extension_api_version, identity_key_id, manifest, status, status_reason, last_seen_at)
         values ($1,$2,$3,$4,$5,$6,'offline',null,now())
         on conflict (id) do update set
           display_name=excluded.display_name,
           version=excluded.version,
           extension_api_version=excluded.extension_api_version,
           identity_key_id=excluded.identity_key_id,
           manifest=excluded.manifest,
           last_seen_at=now()
         returning *, false as offline`,
        [
          body.id,
          body.displayName,
          body.version,
          body.extensionApi,
          credentialId,
          JSON.stringify(manifest),
        ]
      )
      return result.rows[0] as Record<string, unknown>
    })
    await refreshFeatureState(deps)
    auditHint(c, {
      resourceKind: 'extension',
      resourceId: body.id,
      details: {
        displayName: body.displayName,
        version: body.version,
        extensionApi: body.extensionApi,
      },
    })
    return c.json({
      data: {
        installationId: await installationId(deps),
        extensionApi: body.extensionApi,
        extension: mapExtension(row),
      },
    })
  })

  app.post('/api/internal/extensions/heartbeat', async (c) => {
    const body = parse(ofExtensionHeartbeatInput, await readJson(c, 8 * 1024))
    const extensionId = c.get('apiKey')?.extensionId
    if (!extensionId) throw new OfControlError(401, 'Invalid extension credential')
    const result = await deps.pool.query(
      `update plane_extensions
          set status=$2, status_reason=$3, identity_key_id=$4, last_seen_at=now(), last_heartbeat_at=now()
        where id=$1
        returning *, false as offline`,
      [extensionId, body.status, body.statusReason ?? null, c.get('apiKey')?.id ?? null]
    )
    if ((result.rowCount ?? 0) === 0) {
      auditHint(c, { resourceId: extensionId })
      throw new OfControlError(404, 'Extension is not registered', 'OF_EXTENSION_NOT_FOUND')
    }
    auditHint(c, { resourceKind: 'extension', resourceId: extensionId })
    await refreshFeatureState(deps)
    return c.json({ data: { extension: mapExtension(result.rows[0] as Record<string, unknown>) } })
  })

  // An extension reads only the effective state of the features it declared;
  // the id is taken from the bound credential, never from the query.
  app.get('/api/internal/extensions/features', async (c) => {
    const extensionId = c.get('apiKey')?.extensionId
    if (!extensionId) throw new OfControlError(401, 'Invalid extension credential')
    if (!deps.featureFlags) {
      throw new OfControlError(503, 'Features unavailable', 'OF_FEATURES_UNAVAILABLE')
    }
    return c.json({ data: deps.featureFlags.extensionView(extensionId) })
  })

  // Console navigation for extension pages. Any signed-in console principal
  // may read it (the member allowlist names it), so it carries only what the
  // side navigation renders: never `ui.baseUrl`, health detail or features.
  // Offline extensions, extensions without a console UI and entries whose
  // owning or route-gating feature is not on are left out; the route itself
  // is owned by the core `extensions` feature and 404s while that is off.
  app.get('/api/v1/extensions/nav', async (c) => {
    const list = await rows(
      deps,
      `select id, display_name, manifest
         from plane_extensions
        where status <> 'offline'
          and last_seen_at is not null
          and last_seen_at >= now() - make_interval(secs => $1::double precision)
        order by id asc
        limit $2`,
      [EXTENSION_OFFLINE_AFTER_MS / 1000, EXTENSION_NAV_LIST_CAP + 1]
    )
    const featureOn = (id: string) => deps.featureFlags?.isOn(id) === true
    const extensions = list.slice(0, EXTENSION_NAV_LIST_CAP).flatMap((row) => {
      const parsed = ofExtensionManifestInput.safeParse(row.manifest)
      if (!parsed.success || !storedExtensionUiBaseUrl(parsed.data)) return []
      const id = String(row.id)
      const manifest = parsed.data
      const navItems = manifest.navItems.flatMap((item) => {
        if (!extensionNavPathAllowed(id, item.path)) return []
        const owners = manifest.features
          .filter((feature) => feature.navItems.includes(item.id))
          .map((feature) => extensionFeatureRegistryId(id, feature.id))
        const gates = featuresCoveringConsolePath(id, manifest, item.path)
        if (![...owners, ...gates].every(featureOn)) return []
        return [
          {
            id: item.id,
            label: item.label,
            path: item.path,
            ...(item.icon === undefined ? {} : { icon: item.icon }),
          },
        ]
      })
      if (navItems.length === 0) return []
      return [{ id, displayName: String(row.display_name), navItems }]
    })
    return c.json({ data: { extensions, truncated: list.length > EXTENSION_NAV_LIST_CAP } })
  })

  // The inventory and credential lifecycle are installation governance. The
  // master gate is independent of the API-key scope matrix, which also marks
  // the literal `extensions` segment master-only.
  app.use('/api/v1/system/extensions*', async (c, next) => {
    requireMasterToken(
      c,
      deps,
      'OF_EXTENSION_MASTER_ONLY',
      'Extension management requires the master admin token'
    )
    await next()
  })

  app.get('/api/v1/system/extensions', async (c) => {
    const query = parse(extensionListQuery, c.req.query())
    const values: unknown[] = [EXTENSION_OFFLINE_AFTER_MS / 1000]
    let where = ''
    if (query.cursor) {
      values.push(query.cursor)
      where = `where id > $${values.length}`
    }
    values.push(query.limit + 1)
    const list = await rows(
      deps,
      `select *,
              (last_seen_at is null or last_seen_at < now() - make_interval(secs => $1::double precision)) as offline
         from plane_extensions
         ${where}
        order by id asc
        limit $${values.length}`,
      values
    )
    const page = list.slice(0, query.limit)
    const hasMore = list.length > query.limit
    return c.json({
      data: {
        extensions: page.map((row) => mapExtension(row, { includeUiBaseUrl: true })),
        hasMore,
        nextCursor: hasMore ? page[page.length - 1]?.id : null,
      },
    })
  })

  // Extension credentials are excluded from `/api/v1/api-keys`, so this is
  // their only inventory. Metadata only: the token hash never leaves the
  // database. An id that never registered still lists its credentials,
  // because credentials are provisioned before the first registration.
  app.get('/api/v1/system/extensions/:id/credentials', async (c) => {
    const extensionId = parse(ofExtensionIdSchema, c.req.param('id'))
    const list = await rows(
      deps,
      `select id,extension_id,label,scopes,created_at,expires_at,revoked_at,last_used_at
         from plane_api_keys
        where extension_id=$1
        order by created_at desc, id desc
        limit $2`,
      [extensionId, EXTENSION_CREDENTIAL_LIST_CAP + 1]
    )
    return c.json({
      data: {
        credentials: list.slice(0, EXTENSION_CREDENTIAL_LIST_CAP).map((row) => mapCredential(row)),
        truncated: list.length > EXTENSION_CREDENTIAL_LIST_CAP,
      },
    })
  })

  app.post('/api/v1/system/extensions/:id/credentials', async (c) => {
    const extensionId = parse(ofExtensionIdSchema, c.req.param('id'))
    const body = parse(createApiKeyInput, await readJson(c))
    if (body.expiresAt !== undefined && Date.parse(body.expiresAt) <= Date.now()) {
      throw new OfControlError(400, 'API key expiry must be in the future')
    }
    const credentialId = randomBytes(8).toString('hex')
    const token = `ofk_${randomBytes(24).toString('hex')}`
    const session = c.get('consoleSession')
    // Credentials are provisioned before the extension's first registration,
    // so no extension row can be required here. The advisory lock serializes
    // minting with deregistration's revoke-every-credential transaction even
    // while no row exists to lock.
    const row = await withAdvisoryLocks(deps, [extensionLockKey(extensionId)], async (db) => {
      const created = await db.query(
        `insert into plane_api_keys
           (id,label,token_hash,scopes,expires_at,created_by,extension_id)
         values ($1,$2,$3,$4,$5,$6,$7)
         returning *`,
        [
          credentialId,
          body.label,
          sha256(token),
          JSON.stringify(body.scopes),
          body.expiresAt ?? null,
          session?.kind === 'admin' ? session.login : null,
          extensionId,
        ]
      )
      return created.rows[0] as Record<string, unknown>
    })
    auditHint(c, {
      resourceKind: 'extension_credential',
      resourceId: credentialId,
      details: {
        extensionId,
        label: body.label,
        scopes: body.scopes,
        expiresAt: body.expiresAt ?? null,
      },
    })
    return c.json({ data: { credential: mapCredential(row, token) } }, 201)
  })

  app.delete('/api/v1/system/extensions/:id/credentials/:credentialId', async (c) => {
    const extensionId = parse(ofExtensionIdSchema, c.req.param('id'))
    const credentialId = c.req.param('credentialId')
    const result = await deps.pool.query(
      `update plane_api_keys set revoked_at=now()
        where id=$1 and extension_id=$2 and revoked_at is null
        returning id`,
      [credentialId, extensionId]
    )
    if ((result.rowCount ?? 0) === 0) {
      throw new OfControlError(
        404,
        'Extension credential not found or already revoked',
        'OF_EXTENSION_CREDENTIAL_NOT_FOUND'
      )
    }
    auditHint(c, {
      resourceKind: 'extension_credential',
      resourceId: credentialId,
      details: { extensionId },
    })
    return c.json({ data: { revoked: true } })
  })

  app.delete('/api/v1/system/extensions/:id', async (c) => {
    const extensionId = parse(ofExtensionIdSchema, c.req.param('id'))
    // Credentials are minted before the first registration, so an id with no
    // registry row may still own live credentials. Revoke them regardless of
    // whether a row existed: answering 404 first would leave a leaked
    // pre-registration credential valid with its full scopes.
    const outcome = await withAdvisoryLocks(deps, [extensionLockKey(extensionId)], async (db) => {
      await db.query('begin')
      try {
        const deleted = await db.query('delete from plane_extensions where id=$1 returning id', [
          extensionId,
        ])
        const revoked = await db.query(
          'update plane_api_keys set revoked_at=now() where extension_id=$1 and revoked_at is null',
          [extensionId]
        )
        const deregistered = (deleted.rowCount ?? 0) > 0
        const credentialsRevoked = revoked.rowCount ?? 0
        if (!deregistered && credentialsRevoked === 0) {
          throw new OfControlError(404, 'Extension not found', 'OF_EXTENSION_NOT_FOUND')
        }
        await recordAudit(
          c,
          {
            action: 'extension.deregister',
            resourceKind: 'extension',
            resourceId: extensionId,
            // `credentialsRevoked` would be redacted as a credential-named
            // key; a `...Count` name keeps the number in the audit row.
            details: { registered: deregistered, revokedCredentialCount: credentialsRevoked },
          },
          db
        )
        await db.query('commit')
        return { deregistered, credentialsRevoked }
      } catch (error) {
        await db.query('rollback').catch(() => {})
        throw error
      }
    })
    await refreshFeatureState(deps)
    return c.json({ data: outcome })
  })
}
