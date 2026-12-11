/**
 * Bearer token issuance and scope ACL for the build-registry auth shim
 * (docs/image-build-pipeline.md §7.1, §7.5).
 *
 * OCI clients follow the Distribution token flow: the registry answers 401
 * with a Bearer challenge, the client presents its HTTP Basic credential at
 * the token endpoint, and the endpoint returns a short-lived HS256 JWT whose
 * `access` claims name exactly the repositories and actions that credential
 * may use. The signing key is ephemeral per shim process — a shim restart
 * invalidates outstanding tokens and clients simply re-authenticate. The
 * upstream Distribution registry never sees client credentials: the shim is
 * the only service that can reach it, and it forwards requests without the
 * client's Authorization header.
 *
 * The ACL is the §7.5 per-team repository rule: a credential only ever
 * receives access to repositories under `<its teamId>/`, and only the
 * actions its purpose allows (`pull` credentials cannot push; `push`
 * credentials may pull, push and delete inside their own team prefix).
 * Catalog access is never granted.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  buildRegistryPurposeAllowsAction,
  parseBuildRegistryUsername,
  type BuildRegistryPrincipal,
} from './buildRegistryCredentials.js'

export const BUILD_REGISTRY_TOKEN_ISSUER = 'openflare-build-registry'
export const BUILD_REGISTRY_DEFAULT_SERVICE = 'build-registry'

export interface BuildRegistryAccess {
  type: 'repository'
  name: string
  actions: string[]
}

export interface BuildRegistryTokenClaims {
  iss: string
  sub: string
  aud: string
  iat: number
  nbf: number
  exp: number
  jti: string
  access: BuildRegistryAccess[]
}

export interface BuildRegistryScope {
  type: string
  name: string
  actions: string[]
}

/** OCI repository component: lowercase, separated, no leading/trailing separator runs. */
const REPOSITORY_COMPONENT = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/

export function isValidBuildRegistryRepository(name: string): boolean {
  if (!name || name.length > 255) return false
  return name.split('/').every((component) => REPOSITORY_COMPONENT.test(component))
}

/** The team that owns a repository: its first path component (§7.2). */
export function buildRegistryRepositoryTeam(name: string): string | null {
  const slash = name.indexOf('/')
  if (slash <= 0 || slash === name.length - 1) return null
  const team = name.slice(0, slash)
  return isValidBuildRegistryRepository(name) ? team : null
}

/**
 * Parse one `scope` query value (`repository:<name>:<actions>`). Returns
 * null for anything that is not a well-formed repository scope; a missing
 * action list defaults to `pull`, matching the Distribution token spec.
 */
export function parseBuildRegistryScope(value: string): BuildRegistryScope | null {
  const parts = value.split(':')
  if (parts.length !== 2 && parts.length !== 3) return null
  const [type, name, actionsText] = parts as [string, string, string | undefined]
  if (type !== 'repository') return null
  if (!isValidBuildRegistryRepository(name)) return null
  const actions = (actionsText ?? 'pull')
    .split(',')
    .map((action) => action.trim())
    .filter((action) => action.length > 0)
  if (actions.length === 0) return null
  return { type, name, actions }
}

/**
 * Decide the access a principal receives for the requested scopes. Returns
 * the filtered grants, or null when any requested repository belongs to a
 * different team (or is malformed): a cross-team request is refused
 * outright instead of silently downgraded, so a confused or compromised
 * client fails loudly. Actions the principal's purpose does not allow are
 * dropped from the grant.
 */
export function grantBuildRegistryScopes(
  principal: BuildRegistryPrincipal,
  scopes: readonly BuildRegistryScope[]
): BuildRegistryAccess[] | null {
  const grants: BuildRegistryAccess[] = []
  for (const scope of scopes) {
    if (scope.type !== 'repository') return null
    if (buildRegistryRepositoryTeam(scope.name) !== principal.teamId) return null
    const actions = scope.actions.filter((action) =>
      buildRegistryPurposeAllowsAction(principal.purpose, action)
    )
    if (actions.length === 0) return null
    grants.push({ type: 'repository', name: scope.name, actions })
  }
  return grants
}

/** Map an HTTP method on a repository route to the token action it needs. */
export function buildRegistryActionForMethod(method: string): 'pull' | 'push' | 'delete' | null {
  switch (method) {
    case 'GET':
    case 'HEAD':
      return 'pull'
    case 'POST':
    case 'PATCH':
    case 'PUT':
      return 'push'
    case 'DELETE':
      return 'delete'
    default:
      return null
  }
}

function base64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

export interface BuildRegistryTokenSigner {
  /** Issue a signed token for one principal and its granted access list. */
  issue(input: {
    principal: BuildRegistryPrincipal
    access: BuildRegistryAccess[]
    ttlSeconds: number
  }): string
  /** Verify structure, signature and time bounds; null when invalid. */
  verify(token: string): BuildRegistryTokenClaims | null
}

/**
 * Create an HS256 signer with an ephemeral key. The key never leaves the
 * shim process and is regenerated on restart; clients treat a rejected
 * token as "authenticate again", which the 401 challenge drives.
 */
export function createBuildRegistryTokenSigner(
  options: {
    service?: string
    /** Test hook: pin the signing key and the clock. */
    key?: Buffer
    now?: () => number
  } = {}
): BuildRegistryTokenSigner {
  const service = options.service ?? BUILD_REGISTRY_DEFAULT_SERVICE
  const key = options.key ?? randomBytes(32)
  const now = options.now ?? (() => Math.floor(Date.now() / 1000))
  const sign = (data: string): string =>
    createHmac('sha256', key).update(data, 'utf8').digest('base64url')

  return {
    issue({ principal, access, ttlSeconds }) {
      const issuedAt = now()
      const header = base64urlJson({ alg: 'HS256', typ: 'JWT' })
      const payload = base64urlJson({
        iss: BUILD_REGISTRY_TOKEN_ISSUER,
        sub: principal.username,
        aud: service,
        iat: issuedAt,
        nbf: issuedAt,
        exp: issuedAt + ttlSeconds,
        jti: randomBytes(16).toString('hex'),
        access,
      })
      const data = `${header}.${payload}`
      return `${data}.${sign(data)}`
    },
    verify(token) {
      const parts = token.split('.')
      if (parts.length !== 3) return null
      const [header, payload, signature] = parts as [string, string, string]
      const expected = Buffer.from(sign(`${header}.${payload}`), 'utf8')
      const presented = Buffer.from(signature, 'utf8')
      if (expected.length !== presented.length || !timingSafeEqual(expected, presented)) {
        return null
      }
      let claims: BuildRegistryTokenClaims
      try {
        const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
        claims = parsed as BuildRegistryTokenClaims
      } catch {
        // ignore: an undecodable token payload fails verification
        return null
      }
      const at = now()
      if (claims.iss !== BUILD_REGISTRY_TOKEN_ISSUER) return null
      if (claims.aud !== service) return null
      if (typeof claims.sub !== 'string' || !parseBuildRegistryUsername(claims.sub)) return null
      if (!Number.isInteger(claims.exp) || !Number.isInteger(claims.nbf)) return null
      if (claims.exp <= at || claims.nbf > at) return null
      if (!Array.isArray(claims.access)) return null
      for (const entry of claims.access) {
        if (!entry || typeof entry !== 'object') return null
        const access = entry as BuildRegistryAccess
        if (access.type !== 'repository' || typeof access.name !== 'string') return null
        if (!Array.isArray(access.actions) || access.actions.some((a) => typeof a !== 'string')) {
          return null
        }
      }
      return claims
    },
  }
}

/** Whether verified claims grant `action` on `repository`. */
export function buildRegistryTokenGrants(
  claims: BuildRegistryTokenClaims,
  repository: string,
  action: string
): boolean {
  return claims.access.some(
    (access) => access.name === repository && access.actions.includes(action)
  )
}
