/**
 * Deploy hooks: per-request redeploy triggers for Workers and standalone
 * container apps, addressed like Cloudflare deploy hooks but carrying their
 * parameters in the query string of the triggering request instead of stored
 * hook configuration. Two entry points share one execution core:
 *
 * - Secret URL (Cloudflare-style): a per-target hook token minted by an
 *   operator; the URL itself is the credential and needs no other header.
 *   `POST /api/v1/deploy-hooks/workers/{id}/{secret}/trigger?env=…&build=…&cache=…`
 *   `POST /api/v1/deploy-hooks/containers/{id}/{secret}/trigger?…`
 *   Only the secret's SHA-256 hash is stored; revocation is immediate.
 * - Authenticated alias: the ordinary management API authentication
 *   (master token, session, scoped API key, or a Worker token with the
 *   `code:deploy` scope for Workers) on
 *   `POST /api/v1/cells/{cell}/teams/{team}/workers/{name}/deploy-hook?…`
 *   and the containers equivalent. The console's in-page trigger uses this.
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
 *   Worker without a git binding — a fresh publication of its active version
 *   that preserves the Worker's live text vars.
 * - `build=current` redeploys exactly what is active now (the active Worker
 *   version or the active container spec) without fetching or building
 *   anything new.
 * - `cache=0` (or `cache=false`) records an image-build cache policy of
 *   `off` for any build the hook enqueues, instead of the default
 *   per-project policy. It has no effect when no build runs; the response
 *   echoes the normalized parameters so callers can see what was applied.
 *
 * Token management (list/create/revoke) is master-token-only, like Worker
 * API tokens: minting a hook URL must never be reachable by a scoped key.
 * The public trigger is rate-limited per hook and audited under the
 * `deploy_hook` actor kind with the hook id.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Context, Hono } from 'hono'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { type ImageBuildCachePolicy, DEFAULT_IMAGE_BUILD_CACHE_POLICY } from '../imageBuilds.js'
import { redeployGitDeployment } from '../gitDeployments.js'
import {
  type AdminDeps,
  type Row,
  cellId,
  parse,
  readJson,
  requireMasterToken,
  rows,
  teamId,
  withTransaction,
  workerName,
} from './context.js'
import { activateVersionPreservingLiveVarsInTransaction } from './workerVersions.js'
import { lockWorkerEnvAndKeysBeforeCell, versionActivationLockKeys } from './workerVersionLocks.js'
import { mutateCellAndPublish } from '../publish.js'
import { assertNotSystemWorker } from './workerGuards.js'
import { auditHint } from '../audit.js'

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
  name: string
  environment: string | null
}

/** Public secret-URL trigger routes carry their credential in the path, so
 * the management auth middleware must let exactly these templates through
 * (the handler still verifies the secret hash before doing anything). */
const DEPLOY_HOOK_TRIGGER_ROUTE =
  /^\/api\/v1\/deploy-hooks\/(workers|containers)\/[^/]+\/[^/]+\/trigger$/

export function isDeployHookTriggerRoute(method: string, path: string): boolean {
  return method === 'POST' && DEPLOY_HOOK_TRIGGER_ROUTE.test(path)
}

const deployHookTokenHash = (secret: string) => createHash('sha256').update(secret).digest('hex')

export type DeployHookTargetKind = 'worker' | 'app'

export function deployHookTriggerPath(
  targetKind: DeployHookTargetKind,
  hookId: string,
  secret: string
): string {
  const segment = targetKind === 'worker' ? 'workers' : 'containers'
  return `/api/v1/deploy-hooks/${segment}/${hookId}/${secret}/trigger`
}

export interface MintedDeployHook {
  id: string
  secret: string
  path: string
}

/** Mint one hook token. The plaintext secret leaves the plane exactly once,
 * in this return value; only its hash is stored. */
export async function mintDeployHook(
  db: AdminDeps | PoolClient,
  input: {
    targetKind: DeployHookTargetKind
    targetId: string
    teamId: string
    cellId: string
    label: string
    createdBy?: string | null
  }
): Promise<MintedDeployHook> {
  const id = 'dh_' + randomBytes(12).toString('hex')
  const secret = 'dhk_' + randomBytes(32).toString('hex')
  await rows(
    db,
    `insert into plane_deploy_hooks (id, target_kind, target_id, team_id, cell_id, label, token_hash, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      id,
      input.targetKind,
      input.targetId,
      input.teamId,
      input.cellId,
      input.label,
      deployHookTokenHash(secret),
      input.createdBy ?? null,
    ]
  )
  return { id, secret, path: deployHookTriggerPath(input.targetKind, id, secret) }
}

export interface DeployHookRecord {
  id: string
  targetKind: DeployHookTargetKind
  targetId: string
  teamId: string
  cellId: string
  label: string
  createdAt: unknown
  lastUsedAt: unknown
  revokedAt: unknown
}

export function mapDeployHookRecord(r: Row): DeployHookRecord {
  return {
    id: String(r.id),
    targetKind: String(r.target_kind) as DeployHookTargetKind,
    targetId: String(r.target_id),
    teamId: String(r.team_id),
    cellId: String(r.cell_id),
    label: String(r.label),
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    revokedAt: r.revoked_at,
  }
}

export async function listDeployHooks(
  db: AdminDeps | PoolClient,
  targetKind: DeployHookTargetKind,
  targetId: string
): Promise<DeployHookRecord[]> {
  const list = await rows(
    db,
    `select * from plane_deploy_hooks
      where target_kind=$1 and target_id=$2
      order by revoked_at nulls first, created_at desc`,
    [targetKind, targetId]
  )
  return list.map(mapDeployHookRecord)
}

export async function revokeDeployHook(
  deps: AdminDeps,
  targetKind: DeployHookTargetKind,
  targetId: string,
  hookId: string
): Promise<boolean> {
  const result = await deps.pool.query(
    `update plane_deploy_hooks set revoked_at=now()
      where id=$1 and target_kind=$2 and target_id=$3 and revoked_at is null`,
    [hookId, targetKind, targetId]
  )
  return (result.rowCount ?? 0) === 1
}

/** Resolve a presented secret to its hook row, or null. Unknown id, wrong
 * secret, and revoked hooks are deliberately indistinguishable to callers. */
export async function loadDeployHookBySecret(
  deps: AdminDeps,
  targetKind: DeployHookTargetKind,
  hookId: string,
  secret: string
): Promise<DeployHookRecord | null> {
  const [row] = await rows(
    deps,
    `select * from plane_deploy_hooks
      where id=$1 and target_kind=$2 and revoked_at is null`,
    [hookId, targetKind]
  )
  if (!row) return null
  const presented = Buffer.from(deployHookTokenHash(secret), 'hex')
  const stored = Buffer.from(String(row.token_hash), 'hex')
  if (presented.length !== stored.length || !timingSafeEqual(presented, stored)) return null
  return mapDeployHookRecord(row)
}

/** Per-hook trigger budget for the public endpoint: bounds a leaked URL's
 * blast radius without blocking ordinary CI bursts. In-memory per plane
 * process; the durable backstop is that every trigger is one redeploy of
 * the hook's own target. */
export class DeployHookRateLimiter {
  private hits = new Map<string, number[]>()

  constructor(
    private readonly limit = 30,
    private readonly windowMs = 60_000
  ) {}

  allow(key: string, nowMs = Date.now()): boolean {
    const fresh = (this.hits.get(key) ?? []).filter((t) => nowMs - t < this.windowMs)
    if (fresh.length >= this.limit) {
      this.hits.set(key, fresh)
      return false
    }
    fresh.push(nowMs)
    this.hits.set(key, fresh)
    return true
  }
}

export const deployHookTriggerLimiter = new DeployHookRateLimiter()

export const createDeployHookInput = z.object({ label: z.string().trim().min(1).max(80) }).strict()

class ActiveVersionChangedDuringDeployHook extends Error {}

function deployHookNoActiveVersion(unreadable = false): OfControlError {
  return new OfControlError(
    409,
    unreadable
      ? 'Worker active version is not readable; deploy a version first'
      : 'Worker has no active version to redeploy; deploy a version first',
    'OF_DEPLOY_HOOK_NO_ACTIVE_VERSION'
  )
}

async function readDeployHookActiveVersion(deps: AdminDeps, cell: string, workerIdValue: string) {
  const worker = await deps.pool.query(
    'select active_version_id from plane_workers where id=$1 and cluster_id=$2',
    [workerIdValue, cell]
  )
  if ((worker.rowCount ?? 0) === 0) {
    throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
  }
  const activeVersionId = worker.rows[0]?.active_version_id
  if (activeVersionId == null) throw deployHookNoActiveVersion()
  const version = await deps.store.getVersionByVersionId(workerIdValue, String(activeVersionId))
  if (!version) throw deployHookNoActiveVersion(true)
  return version
}

/** Recheck a secret hook while holding its exact worker row lock. The first
 * secret/target lookup happens before deployment work; without this fence a
 * delete plus same-name recreate could fit in between and let the revoked URL
 * publish the new incarnation. Once this row lock is held, deletion cannot
 * replace the incarnation until the deployment transaction finishes. */
async function assertSecretWorkerDeployHookLiveAfterTargetLock(
  client: PoolClient,
  cell: string,
  workerIdValue: string,
  hookId: string
): Promise<void> {
  const target = await client.query(
    'select 1 from plane_workers where id=$1 and cluster_id=$2 for update',
    [workerIdValue, cell]
  )
  if ((target.rowCount ?? 0) === 0) {
    throw new OfControlError(401, 'Invalid deploy hook', 'OF_DEPLOY_HOOK_INVALID')
  }
  // Take the hook row lock as well as the target lock. A manual revocation
  // updates the same row, so it either commits before this check (and is
  // visible) or waits until the authorized deployment transaction finishes.
  const live = await client.query(
    'select 1 from plane_deploy_hooks where id=$1 and revoked_at is null for update',
    [hookId]
  )
  if ((live.rowCount ?? 0) === 0) {
    throw new OfControlError(401, 'Invalid deploy hook', 'OF_DEPLOY_HOOK_INVALID')
  }
}

async function republishDeployHookActiveVersion(
  deps: AdminDeps,
  cell: string,
  team: string,
  workerIdValue: string,
  secretHookId?: string
): Promise<{ versionId: string; revision: number | null }> {
  let staleSelections = 0
  while (true) {
    const version = await readDeployHookActiveVersion(deps, cell, workerIdValue)
    try {
      const mutation = await mutateCellAndPublish(
        deps,
        {
          cellId: cell,
          cause: 'ACTIVATE',
          target: {
            workerId: workerIdValue,
            versionId: version.versionId,
            requestTeamId: team,
          },
          beforeCellLock: lockWorkerEnvAndKeysBeforeCell(
            workerIdValue,
            versionActivationLockKeys(team, version),
            deps.advisoryLockTimeoutMs
          ),
        },
        async (client, tx) => {
          if (secretHookId) {
            await assertSecretWorkerDeployHookLiveAfterTargetLock(
              client,
              cell,
              workerIdValue,
              secretHookId
            )
          }
          const current = await client.query(
            'select active_version_id from plane_workers where id=$1 and cluster_id=$2 for update',
            [workerIdValue, cell]
          )
          if ((current.rowCount ?? 0) === 0) {
            throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
          }
          const activeVersionId = current.rows[0]?.active_version_id
          if (activeVersionId == null) throw deployHookNoActiveVersion()
          if (String(activeVersionId) !== version.versionId) {
            throw new ActiveVersionChangedDuringDeployHook()
          }
          await activateVersionPreservingLiveVarsInTransaction(
            deps,
            client,
            tx,
            team,
            workerIdValue,
            version
          )
        }
      )
      return { versionId: version.versionId, revision: mutation.revision }
    } catch (error) {
      if (!(error instanceof ActiveVersionChangedDuringDeployHook)) throw error
      staleSelections += 1
      if (staleSelections >= 3) {
        throw new OfControlError(
          409,
          'Worker active version changed while redeploying; retry the deploy hook',
          'OF_DEPLOY_HOOK_ACTIVE_VERSION_CHANGED'
        )
      }
    }
  }
}

/** Shared management handlers for one target's hook tokens. Registration
 * sites resolve the target first (Worker id or container id), then call
 * these so list/mint/revoke/audit semantics exist exactly once. */
export async function listDeployHookTokens(
  deps: AdminDeps,
  c: Context,
  targetKind: DeployHookTargetKind,
  targetId: string
) {
  requireMasterToken(c, deps)
  const hooks = await listDeployHooks(deps, targetKind, targetId)
  return c.json({ data: { hooks } })
}

/** Lock the exact live target row before inserting its bearer credential.
 * Target deletion also takes that row lock before revoking hooks, so a mint
 * either commits before the delete (and is revoked with it) or observes no
 * live row. Without this ordering a hook resolved just before deletion could
 * be inserted after the revocation pass and revive against a namesake. */
async function lockLiveDeployHookTarget(
  client: PoolClient,
  targetKind: DeployHookTargetKind,
  target: { targetId: string; teamId: string; cellId: string }
): Promise<void> {
  const locked =
    targetKind === 'worker'
      ? await client.query(
          `select 1 from plane_workers
            where id=$1 and team_id=$2 and cluster_id=$3
            for update`,
          [target.targetId, target.teamId, target.cellId]
        )
      : await client.query(
          `select 1 from plane_containers
            where container_id=$1 and team_id=$2 and cluster_id=$3 and deleted_at is null
            for update`,
          [target.targetId, target.teamId, target.cellId]
        )
  if ((locked.rowCount ?? 0) !== 0) return
  if (targetKind === 'worker') {
    throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
  }
  throw new OfControlError(404, 'Container not found', 'OF_CONTAINER_NOT_FOUND')
}

export async function createDeployHookToken(
  deps: AdminDeps,
  c: Context,
  targetKind: DeployHookTargetKind,
  target: { targetId: string; teamId: string; cellId: string }
) {
  requireMasterToken(c, deps)
  const body = parse(createDeployHookInput, await readJson(c, 1024))
  const { minted, hooks } = await withTransaction(deps, async (client) => {
    await lockLiveDeployHookTarget(client, targetKind, target)
    const minted = await mintDeployHook(client, {
      targetKind,
      targetId: target.targetId,
      teamId: target.teamId,
      cellId: target.cellId,
      label: body.label,
      createdBy: 'admin',
    })
    const hooks = await listDeployHooks(client, targetKind, target.targetId)
    return { minted, hooks }
  })
  auditHint(c, {
    resourceKind: 'deploy_hook',
    resourceId: minted.id,
    details: { targetKind, targetId: target.targetId, label: body.label },
  })
  return c.json(
    {
      data: {
        hook: hooks.find((h) => h.id === minted.id) ?? null,
        secret: minted.secret,
        path: minted.path,
      },
    },
    201
  )
}

export async function revokeDeployHookToken(
  deps: AdminDeps,
  c: Context,
  targetKind: DeployHookTargetKind,
  targetId: string,
  hookId: string
) {
  requireMasterToken(c, deps)
  const revoked = await revokeDeployHook(deps, targetKind, targetId, hookId)
  if (!revoked) {
    throw new OfControlError(404, 'Deploy hook not found', 'OF_DEPLOY_HOOK_NOT_FOUND')
  }
  auditHint(c, {
    resourceKind: 'deploy_hook',
    resourceId: hookId,
    details: { targetKind, targetId, revoked: true },
  })
  return c.json({ data: { revoked: true } })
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
      `select w.id, coalesce(e.name, w.environment_name) as environment_name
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
      name,
      environment: r.environment_name == null ? null : String(r.environment_name),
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
    return executeWorkerDeployHook(c, cell, team, picked, params)
  })

  async function executeWorkerDeployHook(
    c: Context,
    cell: string,
    team: string,
    picked: WorkerCandidate,
    params: DeployHookParams,
    secretHookId?: string
  ) {
    const hook = deployHookEcho(params, picked.environment)

    if (params.build === 'latest') {
      const [binding] = await rows(
        deps,
        `select binding_id from plane_git_repositories
          where target_type='worker' and worker_id=$1 limit 1`,
        [picked.id]
      )
      if (binding) {
        const result = await redeployGitDeployment(
          deps.pool,
          picked.id,
          {
            deployHook: hook,
            ...(secretHookId
              ? {
                  beforeEnqueue: async (client: PoolClient) => {
                    await assertSecretWorkerDeployHookLiveAfterTargetLock(
                      client,
                      cell,
                      picked.id,
                      secretHookId
                    )
                  },
                }
              : {}),
          },
          deps.secrets
        )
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
    // is available to a hook (it carries no code), so redeploy publishes a
    // fresh revision of the still-active version without restoring its vars.
    const republished = await republishDeployHookActiveVersion(
      deps,
      cell,
      team,
      picked.id,
      secretHookId
    )
    return c.json({
      data: {
        workerId: picked.id,
        env: picked.environment,
        hook,
        action: 'reactivate',
        built: false,
        versionId: republished.versionId,
        activated: true,
        revision: republished.revision,
      },
    })
  }

  // ---------------------------------------------------------- token management
  // Master-token-only (enforced in the shared helpers and again by the
  // API-key scope matrix): minting a hook URL mints a durable credential.
  const tokenBase = '/api/v1/cells/:cellId/teams/:teamId/workers/:name/deploy-hooks'
  async function resolveManagedWorker(c: Context): Promise<WorkerCandidate> {
    const cell = parse(cellId, c.req.param('cellId'))
    const team = parse(teamId, c.req.param('teamId'))
    const name = parse(workerName, c.req.param('name'))
    assertNotSystemWorker(name)
    const [row] = await rows(
      deps,
      `select w.id, coalesce(e.name, w.environment_name) as environment_name
         from plane_workers w
         left join plane_project_environments e using (environment_id)
        where w.cluster_id=$1 and w.team_id=$2 and w.name=$3
        order by environment_name nulls last, w.id
        limit 1`,
      [cell, team, name]
    )
    if (!row) throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
    return {
      id: String(row.id),
      name,
      environment: row.environment_name == null ? null : String(row.environment_name),
    }
  }
  app.get(tokenBase, async (c) => {
    const picked = await resolveManagedWorker(c)
    return listDeployHookTokens(deps, c, 'worker', picked.id)
  })
  app.post(tokenBase, async (c) => {
    const picked = await resolveManagedWorker(c)
    return createDeployHookToken(deps, c, 'worker', {
      targetId: picked.id,
      teamId: parse(teamId, c.req.param('teamId')),
      cellId: parse(cellId, c.req.param('cellId')),
    })
  })
  app.delete(`${tokenBase}/:hookId`, async (c) => {
    const picked = await resolveManagedWorker(c)
    return revokeDeployHookToken(deps, c, 'worker', picked.id, c.req.param('hookId')!)
  })

  // ---------------------------------------------------------- public trigger
  // Secret-URL entry point: no management credential is consulted; the hook
  // token in the path is the authorization, scoped to exactly this Worker.
  app.post('/api/v1/deploy-hooks/workers/:hookId/:secret/trigger', async (c: Context) => {
    const params = parseDeployHookParams(new URL(c.req.url).searchParams)
    const hook = await loadDeployHookBySecret(
      deps,
      'worker',
      c.req.param('hookId')!,
      c.req.param('secret')!
    )
    if (!hook) {
      throw new OfControlError(401, 'Invalid deploy hook', 'OF_DEPLOY_HOOK_INVALID')
    }
    if (!deployHookTriggerLimiter.allow(hook.id)) {
      throw new OfControlError(
        429,
        'Deploy hook trigger rate limit exceeded; retry shortly',
        'OF_DEPLOY_HOOK_RATE_LIMITED'
      )
    }
    const [row] = await rows(
      deps,
      `select w.id, w.name, coalesce(e.name, w.environment_name) as environment_name
         from plane_workers w
         left join plane_project_environments e using (environment_id)
        where w.id=$1 and w.cluster_id=$2 and w.team_id=$3`,
      [hook.targetId, hook.cellId, hook.teamId]
    )
    if (!row) throw new OfControlError(401, 'Invalid deploy hook', 'OF_DEPLOY_HOOK_INVALID')
    await deps.pool.query('update plane_deploy_hooks set last_used_at=now() where id=$1', [hook.id])
    c.set('auditActor', { kind: 'deploy_hook', id: hook.id })
    const picked: WorkerCandidate = {
      id: String(row.id),
      name: String(row.name),
      environment: row.environment_name == null ? null : String(row.environment_name),
    }
    // One candidate only: `?env=` can guard but never redirect the hook
    // onto a same-named Worker elsewhere.
    const chosen = pickDeployHookTarget([picked], params, `Worker "${picked.name}"`)
    return executeWorkerDeployHook(c, hook.cellId, hook.teamId, chosen, params, hook.id)
  })
}
