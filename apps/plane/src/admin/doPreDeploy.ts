import { randomUUID } from 'node:crypto'
import type { Hono } from 'hono'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { OfControlError, workerDoClassNameSchema } from 'openflare-control'
import {
  type AdminDeps,
  doClassLockKey,
  opStatusUrl,
  opSubmitter,
  opSubmitterValues,
  parse,
  readJson,
  readJsonOrEmpty,
  rows,
  withTransaction,
  workerId,
} from './context.js'
import { recordAudit } from '../audit.js'
import { acquireAdvisoryXactLocks } from './workerVersionLocks.js'
import { requireApiKeyOp } from './apiKeys.js'
import { cellCapabilityMissingError } from './workerVersionCreation.js'
import {
  DO_PRE_DEPLOY_CAPABILITY,
  DO_PRE_DEPLOY_LIST_OP_KIND,
  DO_PRE_DEPLOY_RESTORE_OP_KIND,
  doPreDeployListInput,
  doPreDeployRestoreInput,
} from '../doPreDeploy.js'

const uniqueKey = z.string().regex(/^[0-9a-f]{64}$/)

const BASE = '/api/v1/cells/:cellId/teams/:teamId/workers/:name/durable-object-classes/:className'

async function requireCapability(deps: AdminDeps, cell: string): Promise<void> {
  const capabilities = await deps.store.cellCapabilities(cell)
  if (capabilities?.[DO_PRE_DEPLOY_CAPABILITY] !== true) {
    throw cellCapabilityMissingError([DO_PRE_DEPLOY_CAPABILITY], capabilities)
  }
}

/** Resolve the worker-scoped class and lock its catalog row for the op/audit
 * transaction. The unique key is server-minted and immutable; callers never
 * supply tenant, worker or key scope. */
async function requireClassForUpdate(
  client: PoolClient,
  cell: string,
  team: string,
  name: string,
  className: string
): Promise<{ workerId: string; uniqueKey: string }> {
  const id = workerId(team, name)
  const [worker] = await rows(
    client,
    'select id from plane_workers where id=$1 and cluster_id=$2',
    [id, cell]
  )
  if (!worker) throw new OfControlError(404, 'Worker not found')
  const [doClass] = await rows(
    client,
    `select unique_key from plane_do_classes
      where worker_id=$1 and class_name=$2 for update`,
    [id, className]
  )
  if (!doClass) throw new OfControlError(404, 'Durable Object class not found')
  const key = uniqueKey.safeParse(doClass.unique_key)
  if (!key.success) {
    throw new OfControlError(409, 'Durable Object class has an invalid storage key')
  }
  return { workerId: id, uniqueKey: key.data }
}

export function registerDoPreDeployRoutes(app: Hono, deps: AdminDeps): void {
  app.post(`${BASE}/pre-deploy-snapshots`, async (c) => {
    const { cellId: cell, teamId: team, name, className } = c.req.param()
    parse(workerDoClassNameSchema, className)
    const body = parse(doPreDeployListInput, await readJsonOrEmpty(c))
    requireApiKeyOp(c, { channel: 'cell', kind: DO_PRE_DEPLOY_LIST_OP_KIND })
    await requireCapability(deps, cell)

    const opId = randomUUID()
    await withTransaction(deps, async (client) => {
      // Serialize with class migrations, transfers and deletion before the
      // op is accepted. Those paths hold the same hashtextextended lock
      // through withAdvisoryLocks; without it a restore could be minted for a
      // class whose storage ownership is being changed underneath it.
      const lockKey = doClassLockKey(`${workerId(team, name)}:${className}`)
      await acquireAdvisoryXactLocks(client, [lockKey], deps.advisoryLockTimeoutMs)
      const target = await requireClassForUpdate(client, cell, team, name, className)
      await client.query(
        `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at, team_id, submitter_kind, submitter_id, submitter_label)
         values ($1,$2,$3,$4,$5,$6,coalesce($7, now() + interval '1 hour'),$8,$9,$10,$11)`,
        [
          opId,
          cell,
          target.workerId,
          target.uniqueKey,
          DO_PRE_DEPLOY_LIST_OP_KIND,
          {
            tenantId: team,
            workerId: target.workerId,
            uniqueKey: target.uniqueKey,
          },
          body.expiresAt ? new Date(body.expiresAt * 1000) : null,
          team,
          ...opSubmitterValues(opSubmitter(c)),
        ]
      )
    })
    return c.json({ data: { opId, channel: 'cell', statusUrl: opStatusUrl(cell, opId) } }, 202)
  })

  app.post(`${BASE}/pre-deploy-restore`, async (c) => {
    const { cellId: cell, teamId: team, name, className } = c.req.param()
    parse(workerDoClassNameSchema, className)
    const body = parse(doPreDeployRestoreInput, await readJson(c))
    requireApiKeyOp(c, { channel: 'cell', kind: DO_PRE_DEPLOY_RESTORE_OP_KIND })
    await requireCapability(deps, cell)

    const opId = randomUUID()
    const confirm = body.confirm === true
    await withTransaction(deps, async (client) => {
      // Serialize with class migrations, transfers and deletion before the
      // op is accepted. Those paths hold the same hashtextextended lock
      // through withAdvisoryLocks; without it a restore could be minted for a
      // class whose storage ownership is being changed underneath it.
      const lockKey = doClassLockKey(`${workerId(team, name)}:${className}`)
      await acquireAdvisoryXactLocks(client, [lockKey], deps.advisoryLockTimeoutMs)
      const target = await requireClassForUpdate(client, cell, team, name, className)
      await client.query(
        `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at, team_id, submitter_kind, submitter_id, submitter_label)
         values ($1,$2,$3,$4,$5,$6,coalesce($7, now() + interval '1 hour'),$8,$9,$10,$11)`,
        [
          opId,
          cell,
          target.workerId,
          target.uniqueKey,
          DO_PRE_DEPLOY_RESTORE_OP_KIND,
          {
            tenantId: team,
            workerId: target.workerId,
            uniqueKey: target.uniqueKey,
            epoch: body.epoch,
            seq: body.seq,
            confirm,
          },
          body.expiresAt ? new Date(body.expiresAt * 1000) : null,
          team,
          ...opSubmitterValues(opSubmitter(c)),
        ]
      )
      await recordAudit(
        c,
        {
          action: 'durable_object.pre_deploy_restore',
          teamId: team,
          resourceKind: 'durable_object',
          resourceId: `${target.workerId}/${className}`,
          details: {
            opId,
            className,
            epoch: body.epoch,
            seq: body.seq,
            confirm,
          },
        },
        client
      )
    })
    return c.json({ data: { opId, channel: 'cell', statusUrl: opStatusUrl(cell, opId) } }, 202)
  })
}
