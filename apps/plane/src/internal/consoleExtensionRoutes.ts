import type { Context, Hono } from 'hono'
import { OfControlError, ofExtensionIdSchema, ofExtensionManifestInput } from 'openflare-control'
import { z } from 'zod'
import { isAdminToken, parse, readJson, rows, type AdminDeps } from '../admin/context.js'
import {
  enrollmentRequired,
  readLiveConsoleSession,
  type SessionPrincipalKind,
} from '../admin/authSessions.js'
import { EXTENSION_OFFLINE_AFTER_MS } from '../admin/extensions.js'
import {
  EXTENSION_IDENTITY_TTL_SECONDS,
  extensionIdentityKeys,
  signExtensionIdentity,
} from '../extensionIdentity.js'
import { featuresCoveringConsolePath, storedExtensionUiBaseUrl } from '../extensionUi.js'
import { FeatureDisabledError } from '../featureGates.js'
import { effectivePolicy } from '../stepUp/policy.js'

/** Console-server channel that turns a browser's console session into a
 * short-lived identity for one extension. Path is deliberately outside
 * `/api/internal/extensions/*`, which only extension-bound credentials may use. */
export const CONSOLE_EXTENSION_IDENTITY_PATH = '/api/internal/console/extension-identity'
/** Public verification keys for `X-OpenFlare-Identity`. */
export const EXTENSION_IDENTITY_KEYS_PATH = '/api/internal/extension-identity/keys'

const identityRequestSchema = z.strictObject({
  extensionId: ofExtensionIdSchema,
  session: z.string().min(1).max(256),
  /** The console path being proxied, `/ext/<extensionId>` or below, without
   * the query. Used only to apply the features that gate that path. */
  path: z.string().min(1).max(2048),
  requestId: z.string().regex(/^[0-9a-f]{24}$/),
})

function serviceBearerOrThrow(c: Context, deps: AdminDeps): void {
  const header = c.req.header('authorization') ?? ''
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (!isAdminToken(token, deps.adminToken)) {
    throw new OfControlError(
      401,
      'Extension identity minting requires the console service token',
      'OF_EXTENSION_IDENTITY_UNAUTHORIZED'
    )
  }
}

function signingOrThrow(deps: AdminDeps): NonNullable<AdminDeps['signing']> {
  if (!deps.signing) {
    throw new OfControlError(
      503,
      'Extension identity signing is unavailable',
      'OF_EXTENSION_IDENTITY_UNAVAILABLE'
    )
  }
  return deps.signing
}

const invalidSession = () =>
  new OfControlError(401, 'Session expired or revoked', 'OF_SESSION_INVALID')

const extensionUnavailable = (message: string) =>
  new OfControlError(503, message, 'OF_EXTENSION_UNAVAILABLE')

interface ConsoleExtensionTarget {
  baseUrl: string
  manifest: z.output<typeof ofExtensionManifestInput>
}

/** The registered, online extension with a console UI, or a typed refusal. */
async function consoleExtensionTarget(
  deps: AdminDeps,
  extensionId: string
): Promise<ConsoleExtensionTarget> {
  const [row] = await rows(
    deps,
    `select manifest, status,
            (last_seen_at is null or last_seen_at < now() - make_interval(secs => $2::double precision)) as offline
       from plane_extensions where id=$1`,
    [extensionId, EXTENSION_OFFLINE_AFTER_MS / 1000]
  )
  if (!row) throw new OfControlError(404, 'Extension is not registered', 'OF_EXTENSION_NOT_FOUND')
  const parsed = ofExtensionManifestInput.safeParse(row.manifest)
  const baseUrl = parsed.success ? storedExtensionUiBaseUrl(parsed.data) : null
  if (!parsed.success || !baseUrl) {
    throw new OfControlError(404, 'Extension has no console UI', 'OF_EXTENSION_NOT_FOUND')
  }
  if (row.offline === true || row.status === 'offline') {
    throw extensionUnavailable('Extension is offline')
  }
  return { baseUrl, manifest: parsed.data }
}

function assertConsolePath(extensionId: string, path: string): void {
  const slot = `/ext/${extensionId}`
  if (path !== slot && !path.startsWith(`${slot}/`)) {
    throw new OfControlError(400, 'path must be inside the extension slot')
  }
  // The console already refuses these; the plane does not rely on it.
  const normalized = path.split('/').every((segment) => {
    let decoded: string
    try {
      decoded = decodeURIComponent(segment)
    } catch {
      // ignore: an undecodable segment makes the path invalid (400 below)
      return false
    }
    return decoded !== '.' && decoded !== '..' && !/[/\\?#]/.test(decoded)
  })
  if (!normalized || /[\\?#]/.test(path)) {
    throw new OfControlError(400, 'path must be a normalized console path')
  }
}

function featureFlagsOrThrow(deps: AdminDeps): NonNullable<AdminDeps['featureFlags']> {
  if (!deps.featureFlags) {
    throw new OfControlError(503, 'Features unavailable', 'OF_FEATURES_UNAVAILABLE')
  }
  return deps.featureFlags
}

/** Every extension feature whose `consoleRoutes` cover the path must be on,
 * so a page the manifest gates is unreachable even by a typed URL. */
function assertConsolePathFeatures(
  flags: NonNullable<AdminDeps['featureFlags']>,
  extensionId: string,
  manifest: ConsoleExtensionTarget['manifest'],
  path: string
): void {
  for (const feature of featuresCoveringConsolePath(extensionId, manifest, path)) {
    if (!flags.isOn(feature)) throw new FeatureDisabledError(feature)
  }
}

type PlatformRole = 'owner' | 'admin' | 'member'
type TeamRole = 'viewer' | 'deployer' | 'owner'

/** Validate the browser's console session exactly like the management
 * middleware (liveness, second factor, enrollment) and resolve the roles the
 * identity carries. */
async function sessionIdentity(deps: AdminDeps, token: string) {
  const session = await readLiveConsoleSession(deps, token)
  if (!session) throw invalidSession()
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
  // Members created by an older replica can hold a live credential session
  // before the schema backfill creates their plane_users row; their role is
  // still member. Admin-kind sessions always need the user row because it is
  // the owner/admin distinction and the disable check.
  const platformRole = kind === 'member' && storedRole === undefined ? 'member' : storedRole
  if (platformRole !== 'owner' && platformRole !== 'admin' && platformRole !== 'member') {
    throw invalidSession()
  }
  if ((platformRole === 'member') !== (kind === 'member')) throw invalidSession()
  const memberships = await rows(
    deps,
    'select team_id, role from plane_team_members where login=$1 order by team_id',
    [login]
  )
  const teamRoles: Record<string, TeamRole> = {}
  for (const membership of memberships) {
    const role = membership.role
    if (role === 'viewer' || role === 'deployer' || role === 'owner') {
      teamRoles[String(membership.team_id)] = role
    }
  }
  return { login, platformRole: platformRole as PlatformRole, teamRoles }
}

/**
 * Console extension identity channel.
 *
 * The console server calls the mint endpoint with the same master bearer it
 * already uses for its own plane calls (audit reports, the legacy session
 * check). Browsers never reach it: the console proxies only `/api/v1/*` and
 * the D1 transfer download, so `/api/internal/*` stays server-to-server. The
 * key document is public because extensions verify tokens without holding
 * any plane credential; it contains public keys only.
 */
export function registerConsoleExtensionRoutes(app: Hono, deps: AdminDeps): void {
  app.get(EXTENSION_IDENTITY_KEYS_PATH, (c) => {
    const signing = signingOrThrow(deps)
    c.header('Cache-Control', 'public, max-age=300')
    return c.json({ data: extensionIdentityKeys(signing) })
  })

  app.post(CONSOLE_EXTENSION_IDENTITY_PATH, async (c) => {
    c.header('Cache-Control', 'no-store')
    serviceBearerOrThrow(c, deps)
    const signing = signingOrThrow(deps)
    const body = parse(identityRequestSchema, await readJson(c, 8 * 1024))
    assertConsolePath(body.extensionId, body.path)
    // Session first: a signed-out browser is sent to sign-in before it can
    // learn whether an extension exists or which features gate it.
    const subject = await sessionIdentity(deps, body.session)
    const flags = featureFlagsOrThrow(deps)
    if (!flags.isOn('extensions')) throw new FeatureDisabledError('extensions')
    const target = await consoleExtensionTarget(deps, body.extensionId)
    assertConsolePathFeatures(flags, body.extensionId, target.manifest, body.path)
    const now = Date.now()
    const identity = signExtensionIdentity(
      signing,
      body.extensionId,
      {
        userId: subject.login,
        platformRole: subject.platformRole,
        teamRoles: subject.teamRoles,
        requestId: body.requestId,
      },
      now
    )
    return c.json({
      data: {
        identity,
        expiresAt: new Date(
          (Math.floor(now / 1000) + EXTENSION_IDENTITY_TTL_SECONDS) * 1000
        ).toISOString(),
        extension: { id: body.extensionId, baseUrl: target.baseUrl },
      },
    })
  })
}
