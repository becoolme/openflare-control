/**
 * Deploy-hook request shape shared by the Worker and container cards.
 * The plane endpoint is `POST .../deploy-hook?env=…&build=…&cache=…`; this
 * module is the single place that builds that query so the trigger button,
 * the copyable URL, and the copyable curl example can never drift apart.
 */

export type DeployHookKind = 'worker' | 'container'
export type DeployHookBuild = 'latest' | 'current'

export interface DeployHookParams {
  env?: string | null
  build: DeployHookBuild
  /** True keeps the default per-project image-build cache; false sends 0. */
  cache: boolean
}

const ENV_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/

/** Empty is allowed (the parameter is then omitted); anything else must be
 * a slug the plane accepts, so the card can flag it before a request. */
export function isValidDeployHookEnv(value: string): boolean {
  const trimmed = value.trim()
  return trimmed === '' || ENV_SLUG.test(trimmed)
}

export function deployHookPath(
  kind: DeployHookKind,
  cell: string,
  teamId: string,
  name: string,
  params: DeployHookParams
): string {
  const segment = kind === 'worker' ? 'workers' : 'containers'
  const base =
    `/api/v1/cells/${encodeURIComponent(cell)}` +
    `/teams/${encodeURIComponent(teamId)}/${segment}/${encodeURIComponent(name)}/deploy-hook`
  const query = new URLSearchParams()
  const env = params.env?.trim()
  if (env) query.set('env', env)
  query.set('build', params.build)
  query.set('cache', params.cache ? '1' : '0')
  return `${base}?${query.toString()}`
}

/**
 * A copyable curl invocation for external callers. The authenticated form
 * deliberately carries a placeholder credential: the caller substitutes a
 * scoped API key (or Worker token) of their own — the console never embeds
 * a real one. The secret-URL form needs no header at all: the URL itself
 * is the credential, so `authorization: false` renders a bare POST.
 */
export function deployHookCurl(
  path: string,
  origin?: string | null,
  opts: { authorization?: boolean } = {}
): string {
  const url = origin ? `${origin.replace(/\/$/, '')}${path}` : path
  // i18n-ignore: copyable curl syntax, not prose
  const auth = opts.authorization === false ? '' : ' -H "Authorization: Bearer YOUR_API_KEY"'
  return `curl -X POST${auth} "${url}"`
}

/** Public secret-URL trigger path for one minted hook token. */
export function deployHookSecretPath(kind: DeployHookKind, hookId: string, secret: string): string {
  const segment = kind === 'worker' ? 'workers' : 'containers'
  return `/api/v1/deploy-hooks/${segment}/${encodeURIComponent(hookId)}/${encodeURIComponent(secret)}/trigger`
}

/** Token metadata as returned by the management list endpoint. The secret
 * itself is never returned after creation. */
export interface DeployHookTokenInfo {
  id: string
  label: string
  targetKind: 'worker' | 'app'
  targetId: string
  teamId: string
  cellId: string
  createdAt: string | null
  lastUsedAt: string | null
  revokedAt: string | null
}

export interface CreatedDeployHookToken {
  hook: DeployHookTokenInfo
  secret: string
  path: string
}

/** Actions the plane returns for a triggered hook, for display mapping. */
export type DeployHookAction =
  'git-redeploy' | 'rebuild' | 'image-redeploy' | 'redeploy-current' | 'reactivate'

export interface DeployHookEcho {
  env: string | null
  build: DeployHookBuild
  cache: boolean
}

export interface DeployHookResult {
  action: DeployHookAction
  built: boolean
  hook: DeployHookEcho
  env?: string | null
  [key: string]: unknown
}
