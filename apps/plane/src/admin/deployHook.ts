/**
 * Deploy hooks: per-request redeploy triggers for Workers and standalone
 * container apps, addressed like Cloudflare deploy hooks but carrying their
 * parameters in the query string of the triggering request instead of stored
 * hook configuration:
 *
 *   POST /api/v1/cells/{cell}/teams/{team}/workers/{name}/deploy-hook?env=prod&build=latest&cache=0
 *   POST /api/v1/cells/{cell}/teams/{team}/containers/{name}/deploy-hook?env=prod&build=latest&cache=0
 *
 * Parameters (all optional, validated strictly — an unknown or repeated key
 * is a 400 naming the key):
 * - `env` selects the project environment when the same name exists in more
 *   than one environment, and guards against deploying the wrong
 *   environment when it matches the only candidate. A name that exists in
 *   several environments without `env` is a 409, never a guess.
 * - `build=latest` (default) redeploys the newest available source: the
 *   newest commit already known for a git binding (the branch head is not
 *   fetched again), a rebuild of the active build-backed container's last
 *   build context, a re-resolution of a direct image reference, or — for a
 *   Worker without a git binding — a re-activation of its active version.
 * - `build=current` redeploys exactly what is active now (the active Worker
 *   version or the active container spec) without fetching or building
 *   anything new.
 * - `cache=0` (or `cache=false`) records an image-build cache policy of
 *   `off` for any build the hook enqueues, instead of the default
 *   per-project policy. It has no effect when no build runs; the response
 *   echoes the normalized parameters so callers can see what was applied.
 *
 * Authentication is the ordinary management API authentication (master
 * token, session, scoped API key, or a Worker token with the `code:deploy`
 * scope for Workers). A deploy hook is a named alias for redeploy
 * operations, not a second unauthenticated credential surface.
 */
import type { Context, Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { type ImageBuildCachePolicy, DEFAULT_IMAGE_BUILD_CACHE_POLICY } from '../imageBuilds.js'
import { redeployGitDeployment } from '../gitDeployments.js'
import { type AdminDeps, cellId, parse, rows, teamId, workerName } from './context.js'
import { activateVersionWithVarsAndPublish } from './workerVersions.js'
import { assertNotSystemWorker } from './workerGuards.js'

export interface DeployHookParams {
  env?: string
  build: 'latest' | 'current'
  /** Image-build cache use for builds this request enqueues. */
  cache: boolean
}

const DEPLOY_HOOK_KEYS = new Set(['env', 'build', 'cache'])
const DEPLOY_HOOK_ENV = /^[a-z0-9][a-z0-9-]{0,62}$/

function invalid(message: string): OfControlError {
  return new OfControlError(400, message, 'OF_DEPLOY_HOOK_PARAM_INVALID')
}

/** Parse and validate deploy-hook query parameters. Pure and total: every
 * rejection names the offending key and, where useful, the rejected value. */
export function parseDeployHookParams(search: URLSearchParams): DeployHookParams {
  const seen = new Map<string, string>()
  for (const [key, value] of search) {
    if (!DEPLOY_HOOK_KEYS.has(key)) {
      throw invalid(`Invalid deploy hook parameter "${key}": expected only env, build, and cache`)
    }
    if (seen.has(key)) {
      throw invalid(`Invalid deploy hook parameter "${key}": pass it once`)
    }
    seen.set(key, value)
  }
  const params: DeployHookParams = { build: 'latest', cache: true }
  const env = seen.get('env')
  if (env !== undefined) {
    if (!DEPLOY_HOOK_ENV.test(env)) {
      throw invalid(
        `Invalid deploy hook parameter "env" value "${env}": expected a lowercase environment slug`
      )
    }
    params.env = env
  }
  const build = seen.get('build')
  if (build !== undefined) {
    if (build !== 'latest' && build !== 'current') {
      throw invalid(
        `Invalid deploy hook parameter "build" value "${build}": expected "latest" or "current"`
      )
    }
    params.build = build
  }
  const cache = seen.get('cache')
  if (cache !== undefined) {
    const normalized = cache.toLowerCase()
    if (normalized === '1' || normalized === 'true') params.cache = true
    else if (normalized === '0' || normalized === 'false') params.cache = false
    else {
      throw invalid(
        `Invalid deploy hook parameter "cache" value "${cache}": expected "1"/"0" or "true"/"false"`
      )
    }
  }
  return params
}

/** The cache policy a deploy hook records on image builds it enqueues. */
export function deployHookCachePolicy(params: DeployHookParams): ImageBuildCachePolicy {
  return params.cache ? DEFAULT_IMAGE_BUILD_CACHE_POLICY : { mode: 'off' }
}

function envList(candidates: readonly (string | null)[]): string {
  const unique = [...new Set(candidates.map((e) => e ?? '<none>'))].sort()
  return unique.length > 0 ? unique.join(', ') : '<none>'
}

/**
 * Pick the one target a deploy hook may act on.
 *
 * - With `env`: the candidate in that environment (409 when none matches,
 *   naming the environments that do exist).
 * - Without `env`: the only candidate; several candidates is a 409 asking
 *   for `?env=` instead of silently picking whichever row sorts first.
 */
export function pickDeployHookTarget<T extends { id: string; environment: string | null }>(
  candidates: readonly T[],
  params: DeployHookParams,
  label: string
): T {
  if (params.env !== undefined) {
    const matches = candidates.filter((c) => c.environment === params.env)
    if (matches.length === 0) {
      throw new OfControlError(
        409,
        `${label} is not in environment "${params.env}" (available: ${envList(candidates.map((c) => c.environment))})`,
        'OF_DEPLOY_HOOK_ENV_MISMATCH'
      )
    }
    if (matches.length > 1) {
      throw new OfControlError(
        409,
        `${label} matches ${matches.length} resources in environment "${params.env}"; the name is ambiguous`,
        'OF_DEPLOY_HOOK_ENV_AMBIGUOUS'
      )
    }
    return matches[0]!
  }
  if (candidates.length > 1) {
    throw new OfControlError(
      409,
      `${label} exists in several environments (${envList(candidates.map((c) => c.environment))}); pass ?env=<environment> to choose one`,
      'OF_DEPLOY_HOOK_ENV_REQUIRED'
    )
  }
  return candidates[0]!
}

/** Guard form for targets whose name is already unique (standalone
 * containers): `env` must match the target's own environment. */
export function assertDeployHookEnv(
  environment: string | null,
  params: DeployHookParams,
  label: string
): void {
  if (params.env === undefined || params.env === environment) return
  throw new OfControlError(
    409,
    `${label} is in environment "${environment ?? '<none>'}", not "${params.env}"`,
    'OF_DEPLOY_HOOK_ENV_MISMATCH'
  )
}

/** Normalized hook echo carried by responses and git job metadata. */
export function deployHookEcho(
  params: DeployHookParams,
  resolvedEnv: string | null
): { env: string | null; build: 'latest' | 'current'; cache: boolean } {
  return { env: params.env ?? resolvedEnv, build: params.build, cache: params.cache }
}

interface WorkerCandidate {
  id: string
  environment: string | null
  activeVersionId: string | null
}

export function registerWorkerDeployHook(app: Hono, deps: AdminDeps): void {
  app.post('/api/v1/cells/:cellId/teams/:teamId/workers/:name/deploy-hook', async (c: Context) => {
    const params = parseDeployHookParams(new URL(c.req.url).searchParams)
    const cell = parse(cellId, c.req.param('cellId'))
    const team = parse(teamId, c.req.param('teamId'))
    const name = parse(workerName, c.req.param('name'))
    assertNotSystemWorker(name)
    // Worker names are unique per environment, not per team: resolve every
    // candidate first so `?env=` can pick, and a missing `env` with several
    // candidates is an explicit 409 rather than an arbitrary row.
    const found = await rows(
      deps,
      `select w.id, w.active_version_id,
              coalesce(e.name, w.environment_name) as environment_name
         from plane_workers w
         left join plane_project_environments e using (environment_id)
        where w.cluster_id=$1 and w.team_id=$2 and w.name=$3
        order by environment_name nulls last, w.id`,
      [cell, team, name]
    )
    if (found.length === 0) {
      throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
    }
    const candidates: WorkerCandidate[] = found.map((r) => ({
      id: String(r.id),
      environment: r.environment_name == null ? null : String(r.environment_name),
      activeVersionId: r.active_version_id == null ? null : String(r.active_version_id),
    }))
    const picked = pickDeployHookTarget(candidates, params, `Worker "${name}"`)
    // A credential bound to one Worker (worker token, or a member session
    // resolved against the named Worker) must not be redirected onto a
    // same-named Worker in another environment by `?env=`.
    const workerToken = c.get('workerToken') as { workerId?: string } | undefined
    if (workerToken?.workerId && workerToken.workerId !== picked.id) {
      throw new OfControlError(403, 'Worker token does not grant this operation')
    }
    const member = c.get('member') as { workerId?: string } | undefined
    if (member?.workerId && member.workerId !== picked.id) {
      throw new OfControlError(403, 'Membership does not grant this operation')
    }
    const hook = deployHookEcho(params, picked.environment)

    if (params.build === 'latest') {
      const [binding] = await rows(
        deps,
        `select binding_id from plane_git_repositories
          where target_type='worker' and worker_id=$1 limit 1`,
        [picked.id]
      )
      if (binding) {
        const result = await redeployGitDeployment(deps.pool, picked.id, { deployHook: hook }, deps.secrets)
        return c.json(
          {
            data: {
              workerId: picked.id,
              env: picked.environment,
              hook,
              action: 'git-redeploy',
              built: true,
              job: result.job,
              supersededDeploymentIds: result.supersededDeploymentIds,
            },
          },
          201
        )
      }
    }

    // `build=current`, and the no-git-binding `build=latest`: no new source
    // is available to a hook (it carries no code), so redeploy means
    // re-activating the active version, which publishes a fresh revision.
    if (!picked.activeVersionId) {
      throw new OfControlError(
        409,
        'Worker has no active version to redeploy; deploy a version first',
        'OF_DEPLOY_HOOK_NO_ACTIVE_VERSION'
      )
    }
    const version = await deps.store.getVersionByVersionId(picked.id, picked.activeVersionId)
    if (!version) {
      throw new OfControlError(
        409,
        'Worker active version is not readable; deploy a version first',
        'OF_DEPLOY_HOOK_NO_ACTIVE_VERSION'
      )
    }
    const revision = await activateVersionWithVarsAndPublish(deps, cell, team, picked.id, version)
    return c.json({
      data: {
        workerId: picked.id,
        env: picked.environment,
        hook,
        action: 'reactivate',
        built: false,
        versionId: picked.activeVersionId,
        activated: true,
        revision,
      },
    })
  })
}
