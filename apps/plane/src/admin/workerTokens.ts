import { createHash, randomBytes } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { auditHint } from '../audit.js'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import type { OfAckTenantFailure, OfStorePublicationDetail } from 'openflare-control'
import { type AdminDeps, parse, readJson, requireMasterToken, rows, workerId } from './context.js'
import { ackFailureTargetsWorker, workerDeploymentInEnvelope } from '../deploymentState.js'
import { activationPublicationView } from '../workerActivationAck.js'

declare module 'hono' {
  interface ContextVariableMap {
    workerToken?: { id: string; workerId: string }
  }
}

const scopes = z.enum(['logs:read', 'metrics:read', 'code:deploy'])
type Scope = z.infer<typeof scopes>
interface Grant {
  id: string
  worker_id: string
  cell_id: string
  team_id: string
  name: string
  scopes: Scope[]
}
/** Longest lifetime a worker token may be issued with: 90 days, the same
 * TTL as `of login` CLI keys and the longest option the console offers.
 * Rotation (mint a successor, revoke the predecessor) replaces long-lived
 * tokens. A small allowance absorbs clock skew between the caller computing
 * `now + 90d` and the plane receiving it. */
export const WORKER_TOKEN_MAX_TTL_DAYS = 90
const WORKER_TOKEN_MAX_TTL_MS = WORKER_TOKEN_MAX_TTL_DAYS * 86_400_000
const WORKER_TOKEN_TTL_SKEW_MS = 5 * 60_000
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex')
const publicColumns =
  'id,label,scopes,created_at as "createdAt",expires_at as "expiresAt",revoked_at as "revokedAt"'

export const createWorkerApiTokenInput = z
  .object({
    label: z.string().trim().min(1).max(80),
    scopes: z.array(scopes).min(1).max(3),
    expiresAt: z.string().datetime({ offset: true }),
  })
  .strict()

export async function authorizeWorkerToken(
  c: Context,
  deps: AdminDeps,
  token: string
): Promise<void> {
  const {
    rows: [grant],
  } = await deps.pool.query<Grant>(
    `select t.id,t.worker_id,t.scopes,w.team_id,w.name,t.cell_id
      from plane_worker_tokens t join plane_workers w on w.id=t.worker_id and w.cluster_id=t.cell_id
      where t.token_hash=$1 and t.revoked_at is null and t.expires_at>now()`,
    [tokenHash(token)]
  )
  if (!grant) throw new OfControlError(401, 'Invalid management token')
  c.set('auditActor', { kind: 'worker_token', id: String(grant.id) })
  const url = new URL(c.req.url)
  const cell = '/api/v1/cells/' + grant.cell_id
  const worker = cell + '/teams/' + grant.team_id + '/workers/' + grant.name
  const path = url.pathname
  let scope: Scope | undefined
  let cellLogsWorkerMismatch = false
  if (c.req.method === 'GET') {
    if (path === cell + '/logs') {
      scope = 'logs:read'
      // The cell-wide log route is only granted narrowed to this token's own
      // worker; the per-worker route below is pinned by its path instead.
      if (!(
        url.searchParams.getAll('workerId').length === 1 &&
        url.searchParams.get('workerId') === grant.worker_id
      ))
        cellLogsWorkerMismatch = true
    }
    if (path === worker + '/logs') scope = 'logs:read'
    if (path === worker + '/metrics' || path === worker + '/usage/series') scope = 'metrics:read'
    if (path === worker + '/deployment-state') scope = 'code:deploy'
    if (path.startsWith('/api/v1/observability/')) scope = 'logs:read'
  } else if (
    c.req.method === 'POST' &&
    (path === worker + '/deploy-source' || path === worker + '/deploy-hook')
  )
    scope = 'code:deploy'
  if (cellLogsWorkerMismatch)
    throw new OfControlError(
      403,
      `Worker token does not grant this operation (logs:read on the cell logs route requires exactly workerId=${grant.worker_id}; use the worker logs route instead)`
    )
  if (!scope)
    throw new OfControlError(
      403,
      'Worker token does not grant this operation (no worker-token scope grants this route)'
    )
  if (!grant.scopes.includes(scope))
    throw new OfControlError(403, `Worker token does not grant this operation (requires ${scope})`)
  c.set('workerToken', { id: grant.id, workerId: grant.worker_id })
}

export function registerWorkerTokens(app: Hono, deps: AdminDeps): void {
  const base = '/api/v1/cells/:cellId/teams/:teamId/workers/:name'
  const target = async (c: Context) => {
    const cell = c.req.param('cellId')!
    const id = workerId(c.req.param('teamId')!, c.req.param('name')!)
    const [worker] = await rows(
      deps,
      'select active_version_id from plane_workers where id=$1 and cluster_id=$2',
      [id, cell]
    )
    if (!worker) throw new OfControlError(404, 'Worker not found')
    return { cell, id, activeVersionId: worker.active_version_id }
  }
  app.get(base + '/deployment-state', async (c) => {
    const { id, cell, activeVersionId } = await target(c)
    const team = c.req.param('teamId')!
    const rev = parse(z.coerce.number().int().positive().safe().optional(), c.req.query('revision'))
    const publicationColumns =
      'revision, ack_status as "ackStatus", published_by_id as "publishedById", ' +
      'ack_reason as "ackReason", ack_tenant_failures as "ackTenantFailures"'
    let publication = null
    if (rev !== undefined) {
      const [row] = await rows(
        deps,
        `select ${publicationColumns} from plane_publications where cell_id=$1 and worker_id=$2 and revision=$3`,
        [cell, id, rev]
      )
      if (!row) throw new OfControlError(404, 'Worker publication not found')
      const view = activationPublicationView(
        {
          revision: Number(row.revision),
          ackStatus: row.ackStatus as OfStorePublicationDetail['ackStatus'],
          ackReason: (row.ackReason as string | null) ?? null,
          ackTenantFailures: (row.ackTenantFailures as OfAckTenantFailure[] | null) ?? null,
        },
        team,
        id
      )
      publication = {
        ...row,
        ...view,
      }
    }
    const [applied] = await rows(
      deps,
      `select revision, envelope, ack_tenant_failures as failures
         from plane_publications
        where cell_id=$1 and ack_status='APPLIED'
        order by revision desc limit 1`,
      [cell]
    )
    const appliedWorker = applied ? workerDeploymentInEnvelope(applied.envelope, id) : null
    const applyFailed = applied ? ackFailureTargetsWorker(applied.failures, team, id) : false
    return c.json({
      data: {
        workerId: id,
        activeVersionId,
        publication,
        readiness: {
          publicationRevision: applied ? Number(applied.revision) : null,
          versionId: appliedWorker?.versionId ?? null,
          routeCount: appliedWorker?.routeCount ?? 0,
          hostnameReady: appliedWorker !== null && appliedWorker.routeCount > 0 && !applyFailed,
        },
      },
    })
  })
  app.get(base + '/api-tokens', async (c) => {
    requireMasterToken(c, deps)
    const { id } = await target(c)
    const tokens = await rows(
      deps,
      `select ${publicColumns} from plane_worker_tokens where worker_id=$1 order by created_at desc,id limit 2000`,
      [id]
    )
    return c.json({ data: { tokens } })
  })
  app.post(base + '/api-tokens', async (c) => {
    requireMasterToken(c, deps)
    const { id, cell } = await target(c)
    const body = parse(createWorkerApiTokenInput, await readJson(c))
    const expiresAt = Date.parse(body.expiresAt)
    if (expiresAt <= Date.now()) throw new OfControlError(400, 'Expiry must be in the future')
    if (expiresAt > Date.now() + WORKER_TOKEN_MAX_TTL_MS + WORKER_TOKEN_TTL_SKEW_MS)
      throw new OfControlError(
        400,
        `Expiry must be at most ${WORKER_TOKEN_MAX_TTL_DAYS} days in the future`,
        'OF_WORKER_TOKEN_TTL_EXCEEDED'
      )
    const token = 'ofw_' + randomBytes(32).toString('hex')
    const [record] = await rows(
      deps,
      `insert into plane_worker_tokens (worker_id,label,scopes,token_hash,expires_at,cell_id)
      select id,$2,$3,$4,$5,cluster_id from plane_workers where id=$1 and cluster_id=$6 returning ${publicColumns}`,
      [id, body.label, [...new Set(body.scopes)], tokenHash(token), body.expiresAt, cell]
    )
    if (!record) throw new OfControlError(404, 'Worker not found')
    auditHint(c, {
      resourceKind: 'worker_token',
      resourceId: String((record as { id?: unknown } | undefined)?.id ?? ''),
      details: { worker: id, scopes: [...new Set(body.scopes)] },
    })
    return c.json({ data: { token, record } }, 201)
  })
  app.delete(base + '/api-tokens/:tokenId', async (c) => {
    requireMasterToken(c, deps)
    const { id } = await target(c)
    const tokenId = parse(z.string().uuid(), c.req.param('tokenId'))
    const [record] = await rows(
      deps,
      `update plane_worker_tokens set revoked_at=coalesce(revoked_at,now()) where worker_id=$1 and id=$2 returning ${publicColumns}`,
      [id, tokenId]
    )
    if (!record) throw new OfControlError(404, 'Token not found')
    return c.json({ data: { record } })
  })
}
