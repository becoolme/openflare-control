import { randomUUID } from 'node:crypto'
import type { Hono } from 'hono'
import type { PoolClient } from 'pg'
import { OfControlError, workerDoClassNameSchema } from 'openflare-control'
import {
  type AdminDeps,
  doClassLockKey,
  doWorkerLockKey,
  opStatusUrl,
  opSubmitter,
  opSubmitterValues,
  parse,
  readJson,
  rows,
  withTransaction,
  workerId,
} from './context.js'
import { recordAudit } from '../audit.js'
import { acquireAdvisoryXactLocks } from './workerVersionLocks.js'
import { requireApiKeyOp } from './apiKeys.js'
import { cellCapabilityMissingError } from '../capabilityMissing.js'
import {
  DO_EXPORT_CAPABILITY,
  DO_EXPORT_CONCURRENCY,
  DO_EXPORT_OP_KIND,
  DO_EXPORT_TTL_MS,
  DO_EXPORT_WINDOW_LIMIT,
  DO_EXPORT_WINDOW_MS,
  doExportInput,
  durableObjectIdFromName,
  isValidDurableObjectId,
} from '../doExport.js'

const BASE = '/api/v1/cells/:cellId/teams/:teamId/workers/:name/durable-objects/:className/exports'
const OP_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const STORAGE_KEY_SHAPE = /^[0-9a-f]{64}$/

async function requireCapability(deps: AdminDeps, cell: string): Promise<void> {
  const capabilities = await deps.store.cellCapabilities(cell)
  if (capabilities?.[DO_EXPORT_CAPABILITY] !== true) {
    throw cellCapabilityMissingError(cell, [DO_EXPORT_CAPABILITY], capabilities)
  }
}

interface ExportClass {
  workerId: string
  uniqueKey: string
  enableSql: boolean
}

async function requireClass(
  client: PoolClient,
  cell: string,
  team: string,
  name: string,
  className: string
): Promise<ExportClass> {
  const id = workerId(team, name)
  const [doClass] = await rows(
    client,
    `select k.unique_key, k.enable_sql from plane_do_classes k
       join plane_workers w on w.id = k.worker_id
      where k.worker_id=$1 and k.class_name=$2 and w.cluster_id=$3 and w.team_id=$4
      for update of k`,
    [id, className, cell, team]
  )
  if (!doClass) throw new OfControlError(404, 'Durable Object class not found')
  if (typeof doClass.unique_key !== 'string' || !STORAGE_KEY_SHAPE.test(doClass.unique_key)) {
    throw new OfControlError(409, 'Durable Object class has an invalid storage key')
  }
  return { workerId: id, uniqueKey: doClass.unique_key, enableSql: doClass.enable_sql === true }
}

/** Per-team admission, evaluated under the team lock so concurrent submits
 * cannot both slip under a limit. Returns the seconds to wait, or 0. */
async function admissionRetryAfter(client: PoolClient, team: string): Promise<number> {
  const [usage] = await rows(
    client,
    `select
       count(*) filter (
         where status='PENDING' and (expires_at is null or expires_at > now())
       )::int as in_flight,
       count(*) filter (
         where created_at > now() - ($3::bigint * interval '1 millisecond')
       )::int as recent,
       extract(epoch from (
         min(created_at) filter (
           where created_at > now() - ($3::bigint * interval '1 millisecond')
         ) + ($3::bigint * interval '1 millisecond') - now()
       ))::float8 as window_reset_s
     from plane_cell_ops
     where team_id=$1 and kind=$2
       and (status='PENDING'
         or created_at > now() - ($3::bigint * interval '1 millisecond'))`,
    [team, DO_EXPORT_OP_KIND, DO_EXPORT_WINDOW_MS]
  )
  if (Number(usage?.recent ?? 0) >= DO_EXPORT_WINDOW_LIMIT) {
    return Math.max(1, Math.ceil(Number(usage?.window_reset_s ?? 1)))
  }
  if (Number(usage?.in_flight ?? 0) >= DO_EXPORT_CONCURRENCY) {
    // Running exports finish (or expire) on their own clock; a short,
    // fixed hint keeps clients from hammering without promising a slot.
    return 30
  }
  return 0
}

export function registerDoExportRoutes(app: Hono, deps: AdminDeps): void {
  app.post(BASE, async (c) => {
    const { cellId: cell, teamId: team, name, className } = c.req.param()
    parse(workerDoClassNameSchema, className)
    const body = parse(doExportInput, await readJson(c))
    if ((body.name === undefined) === (body.id === undefined)) {
      throw new OfControlError(400, 'Exactly one of name or id is required')
    }
    requireApiKeyOp(c, { channel: 'cell', kind: DO_EXPORT_OP_KIND })
    await requireCapability(deps, cell)

    const opId = randomUUID()
    const retryAfter = await withTransaction(deps, async (client) => {
      // Serialize with class migrations, transfers and deletion and worker
      // deletion (same class/worker locks as pre-deploy ops), plus a team
      // lock so the admission counts below are race free.
      const id = workerId(team, name)
      await acquireAdvisoryXactLocks(
        client,
        [doClassLockKey(`${id}:${className}`), doWorkerLockKey(id), `doExport:team:${team}`],
        deps.advisoryLockTimeoutMs
      )
      const target = await requireClass(client, cell, team, name, className)
      if (!target.enableSql) {
        throw new OfControlError(
          403,
          'Durable Object export requires a SQLite-backed class',
          'OF_DO_EXPORT_UNSUPPORTED'
        )
      }
      let stem: string
      if (body.id !== undefined) {
        if (!isValidDurableObjectId(target.uniqueKey, body.id)) {
          throw new OfControlError(
            400,
            'id is not a valid Durable Object id for this class',
            'OF_DO_EXPORT_INVALID_ID'
          )
        }
        stem = body.id
      } else {
        stem = durableObjectIdFromName(target.uniqueKey, body.name ?? '')
      }
      const wait = await admissionRetryAfter(client, team)
      if (wait > 0) return wait
      await client.query(
        `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at, team_id, submitter_kind, submitter_id, submitter_label)
         values ($1,$2,$3,$4,$5,$6,now() + ($7::bigint * interval '1 millisecond'),$8,$9,$10,$11)`,
        [
          opId,
          cell,
          target.workerId,
          target.uniqueKey,
          DO_EXPORT_OP_KIND,
          { workerId: target.workerId, classKey: target.uniqueKey, stem },
          DO_EXPORT_TTL_MS,
          team,
          ...opSubmitterValues(opSubmitter(c)),
        ]
      )
      // The raw object name is never persisted: the stem identifies the
      // object and is what the runtime and its storage see.
      await recordAudit(
        c,
        {
          action: 'durable_object.export',
          teamId: team,
          resourceKind: 'durable_object',
          resourceId: `${target.workerId}/${className}`,
          details: {
            opId,
            className,
            target: body.id !== undefined ? 'id' : 'name',
            stem,
          },
        },
        client
      )
      return 0
    })
    if (retryAfter > 0) {
      return c.json(
        {
          data: null,
          error: {
            code: 'OF_RATE_LIMITED',
            message: `Durable Object exports are limited to ${DO_EXPORT_CONCURRENCY} in flight and ${DO_EXPORT_WINDOW_LIMIT} per minute per team`,
          },
        },
        429,
        { 'Retry-After': String(retryAfter) }
      )
    }
    return c.json({ data: { opId, channel: 'cell', statusUrl: opStatusUrl(cell, opId) } }, 202)
  })

  app.post(`${BASE}/:opId/download-url`, async (c) => {
    const { cellId: cell, teamId: team, name, className, opId } = c.req.param()
    parse(workerDoClassNameSchema, className)
    if (!OP_ID_SHAPE.test(opId)) {
      throw new OfControlError(404, 'export artifact not found', 'OF_ARTIFACT_NOT_FOUND')
    }
    const id = workerId(team, name)
    // Re-join the live class (a dropped class stops minting URLs), the DONE
    // op for this exact worker/class, and an artifact still inside its TTL.
    const [artifact] = await rows(
      deps,
      `select a.artifact_id, a.bytes,
              extract(epoch from a.created_at)::float8 as created_s,
              (o.result->>'incomplete')::boolean as incomplete
         from plane_d1_transfer_artifacts a
         join plane_cell_ops o
           on o.id = a.op_id and o.cell_id = a.cell_id and o.resource_key = a.database_id
         join plane_do_classes k
           on k.worker_id = o.worker_id and k.unique_key = a.database_id
         join plane_workers w on w.id = k.worker_id
        where a.cell_id=$1 and a.op_id=$2 and a.direction='export'
          and o.kind=$3 and o.status='DONE' and o.worker_id=$4
          and k.class_name=$5 and w.cluster_id=$1 and w.team_id=$6 and a.team_id=$6
          and a.created_at > now() - ($7::bigint * interval '1 millisecond')`,
      [cell, opId, DO_EXPORT_OP_KIND, id, className, team, DO_EXPORT_TTL_MS]
    )
    if (!artifact) {
      throw new OfControlError(404, 'export artifact not found', 'OF_ARTIFACT_NOT_FOUND')
    }
    // The signed download endpoint is shared with D1 transfer artifacts; it
    // re-checks the op kind, class and TTL on every fetch.
    const exp = Math.min(
      Math.floor(Date.now() / 1000) + 3600,
      Math.floor(Number(artifact.created_s) + DO_EXPORT_TTL_MS / 1000)
    )
    const sig = deps.secrets.hmacSha256Hex('d1-transfer-download', `${artifact.artifact_id}|${exp}`)
    await recordAudit(c, {
      action: 'durable_object.export_download',
      teamId: team,
      resourceKind: 'durable_object',
      resourceId: `${id}/${className}`,
      details: {
        opId,
        className,
        bytes: Number(artifact.bytes),
        incomplete: artifact.incomplete === true,
      },
    })
    return c.json({
      data: {
        path: `/api/d1-transfer-download/${artifact.artifact_id}?exp=${exp}&sig=${sig}`,
        expiresAt: exp,
      },
    })
  })
}
