import { randomBytes } from 'node:crypto'
import type { Hono } from 'hono'
import { z } from 'zod'
import { VrtControlError, workerDoClassNameSchema } from 'openflare-control'
import {
  type AdminDeps,
  doClassLockKey,
  doWorkerLockKey,
  parse,
  readJson,
  rows,
  withAdvisoryLocks,
  workerId,
  workerName,
} from './context.js'
import { autoPublishCell, mutateCellAndPublish } from '../publish.js'

const workerRef = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}:[a-z0-9][a-z0-9-]{0,62}$/)

const mapClass = (row: Record<string, unknown>) => ({
  className: String(row.class_name),
  uniqueKey: String(row.unique_key),
  enableSql: row.enable_sql === true,
  transferFromWorkerId: (row.transfer_from_worker_id as string | null) ?? null,
})

type QueryRunner = {
  query: (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>
}

const assertTransferNotActivelyReferenced = async (
  runner: QueryRunner,
  cell: string,
  sourceWorkerId: string,
  sourceClassName: string
): Promise<void> => {
  const result = await runner.query(
    `select 1
       from plane_workers w
       join plane_versions v
         on v.worker_id=w.id and v.version_id=w.active_version_id,
            jsonb_array_elements(
              case when jsonb_typeof(v.row->'bindings')='array'
                then v.row->'bindings' else '[]'::jsonb end
            ) binding
      where w.cluster_id=$1 and binding->>'type'='DO'
        and binding->>'resourceId' = $2 || ':' || $3
      limit 1`,
    [cell, sourceWorkerId, sourceClassName]
  )
  if (result.rows.length > 0) {
    throw new VrtControlError(
      409,
      'Durable Object class is referenced by an active version; deploy referrers without the binding before transfer'
    )
  }
}

export function registerDoClasses(app: Hono, deps: AdminDeps): void {
  const base = '/api/v1/cells/:cellId/teams/:teamId/workers/:name/durable-object-classes'

  const workerFor = async (c: {
    req: { param: (key: string) => string }
  }): Promise<{ id: string; cell: string; team: string }> => {
    const cell = c.req.param('cellId')
    const team = c.req.param('teamId')
    const id = workerId(team, c.req.param('name'))
    const [worker] = await rows(
      deps,
      'select id from plane_workers where id=$1 and team_id=$2 and cluster_id=$3',
      [id, team, cell]
    )
    if (!worker) throw new VrtControlError(404, 'Worker not found')
    return { id, cell, team }
  }

  app.get(base, async (c) => {
    const { id } = await workerFor(c)
    const list = await rows(
      deps,
      `select class_name, unique_key, enable_sql, transfer_from_worker_id
         from plane_do_classes where worker_id=$1 order by class_name`,
      [id]
    )
    return c.json({ data: { classes: list.map(mapClass) } })
  })

  app.post(base, async (c) => {
    const { id, cell, team } = await workerFor(c)
    const body = parse(
      z
        .object({
          className: workerDoClassNameSchema,
          enableSql: z.boolean().optional(),
          transferFromWorkerId: workerRef.nullable().optional(),
        })
        .strict(),
      await readJson(c)
    )
    const transferSource = body.transferFromWorkerId ?? null
    const lockKeys = [doClassLockKey(`${id}:${body.className}`), doWorkerLockKey(id)]
    if (transferSource) {
      lockKeys.push(
        doClassLockKey(`${transferSource}:${body.className}`),
        doWorkerLockKey(transferSource)
      )
    }
    const stored = await withAdvisoryLocks(deps, lockKeys, async (lockClient) => {
      if (transferSource) {
        if (transferSource === id) {
          throw new VrtControlError(400, 'A class cannot transfer from its own worker')
        }
        const [source] = await rows(
          lockClient,
          'select id from plane_workers where id=$1 and cluster_id=$2 and team_id=$3',
          [transferSource, cell, team]
        )
        if (!source) {
          throw new VrtControlError(400, 'Transfer source worker not found in this team/cell')
        }
        const [existingTarget] = await rows(
          lockClient,
          `select class_name, unique_key, enable_sql, transfer_from_worker_id
           from plane_do_classes where worker_id=$1 and class_name=$2`,
          [id, body.className]
        )
        if (existingTarget) {
          if (existingTarget.transfer_from_worker_id !== transferSource) {
            throw new VrtControlError(409, `Durable Object class already exists: ${body.className}`)
          }
          if (
            body.enableSql !== undefined &&
            (existingTarget.enable_sql === true) !== body.enableSql
          ) {
            throw new VrtControlError(
              409,
              `Durable Object class storage mode is immutable: ${body.className}`
            )
          }
          return existingTarget
        }
        const [sourceClass] = await rows(
          lockClient,
          `select class_name, unique_key, enable_sql, transfer_from_worker_id
             from plane_do_classes where worker_id=$1 and class_name=$2`,
          [transferSource, body.className]
        )
        if (!sourceClass) {
          throw new VrtControlError(400, 'Transfer source does not declare this class')
        }
        if (sourceClass.transfer_from_worker_id) {
          throw new VrtControlError(409, 'Durable Object class already has transfer lineage')
        }
        if (body.enableSql !== undefined && (sourceClass.enable_sql === true) !== body.enableSql) {
          throw new VrtControlError(
            409,
            `Durable Object class storage mode is immutable: ${body.className}`
          )
        }
        await assertTransferNotActivelyReferenced(lockClient, cell, transferSource, body.className)
        const moved = await lockClient.query(
          `update plane_do_classes
              set worker_id=$3, transfer_from_worker_id=$1
            where worker_id=$1 and class_name=$2`,
          [transferSource, body.className, id]
        )
        if (moved.rowCount === 0) {
          throw new VrtControlError(404, 'Durable Object class not found')
        }
        const [row] = await rows(
          lockClient,
          `select class_name, unique_key, enable_sql, transfer_from_worker_id
           from plane_do_classes where worker_id=$1 and class_name=$2`,
          [id, body.className]
        )
        return row
      }

      const [existing] = await rows(
        lockClient,
        `select enable_sql, transfer_from_worker_id
         from plane_do_classes where worker_id=$1 and class_name=$2`,
        [id, body.className]
      )
      if (existing && (existing.enable_sql === true) !== (body.enableSql ?? true)) {
        throw new VrtControlError(
          409,
          `Durable Object class storage mode is immutable: ${body.className}`
        )
      }
      if (!existing) {
        await lockClient.query(
          `insert into plane_do_classes
           (worker_id, class_name, unique_key, enable_sql, transfer_from_worker_id)
         values ($1,$2,$3,$4,$5)
         on conflict (worker_id, class_name) do nothing`,
          [id, body.className, randomBytes(32).toString('hex'), body.enableSql ?? true, null]
        )
      }
      const [row] = await rows(
        lockClient,
        `select class_name, unique_key, enable_sql, transfer_from_worker_id
         from plane_do_classes where worker_id=$1 and class_name=$2`,
        [id, body.className]
      )
      return row
    })
    const createRevision = await autoPublishCell(deps, cell, 'CONFIG', id, team)
    return c.json({ data: { ...mapClass(stored!), revision: createRevision } }, 201)
  })

  app.delete(`${base}/:className`, async (c) => {
    const { id, cell, team } = await workerFor(c)
    const className = parse(workerDoClassNameSchema, c.req.param('className'))
    const revision = await withAdvisoryLocks(
      deps,
      [doClassLockKey(`${id}:${className}`)],
      async (lockClient) => {
        const mutation = await mutateCellAndPublish(
          deps,
          {
            cellId: cell,
            cause: 'CONFIG',
            target: { workerId: id, requestTeamId: team },
            allocateRevisionFirst: true,
            client: lockClient,
          },
          async (client, tx, publicationRevision) => {
            if (publicationRevision === null) {
              throw new Error('publication revision was not allocated')
            }
            const existing = await client.query(
              'select 1 from plane_do_classes where worker_id=$1 and class_name=$2',
              [id, className]
            )
            if (existing.rows.length === 0) {
              throw new VrtControlError(404, 'Durable Object class not found')
            }
            await tx.applyDoClasses(
              id,
              [{ deletedClasses: [className] }],
              'plane-admin',
              publicationRevision
            )
          }
        )
        return mutation.revision
      }
    )
    return c.json({ data: { deleted: true, revision } })
  })

  app.post(`${base}/migrations`, async (c) => {
    const { id, cell, team } = await workerFor(c)
    const body = parse(
      z
        .object({
          newClasses: z.array(workerDoClassNameSchema).max(64).optional(),
          newSqliteClasses: z.array(workerDoClassNameSchema).max(64).optional(),
          renamedClasses: z
            .array(
              z.object({ from: workerDoClassNameSchema, to: workerDoClassNameSchema }).strict()
            )
            .max(64)
            .optional(),
          deletedClasses: z.array(workerDoClassNameSchema).max(64).optional(),
          transferredClasses: z
            .array(
              z
                .object({
                  from: workerDoClassNameSchema,
                  fromScript: workerName,
                  to: workerDoClassNameSchema,
                })
                .strict()
            )
            .max(64)
            .optional(),
        })
        .strict(),
      await readJson(c)
    )
    const transfers = body.transferredClasses ?? []
    const nonTransferCount =
      (body.newClasses?.length ?? 0) +
      (body.newSqliteClasses?.length ?? 0) +
      (body.renamedClasses?.length ?? 0) +
      (body.deletedClasses?.length ?? 0)
    if (transfers.length > 0 && nonTransferCount > 0) {
      throw new VrtControlError(
        400,
        'transferredClasses must be applied in a dedicated durable-object migration'
      )
    }
    const sourceKeys = new Set<string>()
    const targetKeys = new Set<string>()
    for (const transfer of transfers) {
      const sourceId = workerId(team, transfer.fromScript)
      if (sourceId === id) {
        throw new VrtControlError(400, 'A class cannot transfer from its own worker')
      }
      const sourceKey = `${sourceId}:${transfer.from}`
      const targetKey = `${id}:${transfer.to}`
      if (sourceKeys.has(sourceKey) || targetKeys.has(targetKey)) {
        throw new VrtControlError(400, 'transferredClasses entries must be unique')
      }
      sourceKeys.add(sourceKey)
      targetKeys.add(targetKey)
    }
    const lockKeys = [
      ...(body.deletedClasses ?? []).map((className) => doClassLockKey(`${id}:${className}`)),
      ...(body.renamedClasses ?? []).flatMap((rename) => [
        doClassLockKey(`${id}:${rename.from}`),
        doClassLockKey(`${id}:${rename.to}`),
      ]),
      ...(body.newClasses ?? []).map((className) => doClassLockKey(`${id}:${className}`)),
      ...(body.newSqliteClasses ?? []).map((className) => doClassLockKey(`${id}:${className}`)),
      ...transfers.flatMap((transfer) => {
        const sourceId = workerId(team, transfer.fromScript)
        return [
          doClassLockKey(`${sourceId}:${transfer.from}`),
          doClassLockKey(`${id}:${transfer.to}`),
          doWorkerLockKey(sourceId),
          doWorkerLockKey(id),
        ]
      }),
    ]
    const migrationRevision = await withAdvisoryLocks(deps, lockKeys, async (lockClient) => {
      const mutation = await mutateCellAndPublish(
        deps,
        {
          cellId: cell,
          cause: 'CONFIG',
          target: { workerId: id, requestTeamId: team },
          allocateRevisionFirst: true,
          client: lockClient,
        },
        async (_client, tx, publicationRevision) => {
          if (publicationRevision === null) {
            throw new Error('publication revision was not allocated')
          }
          await tx.applyDoClasses(id, [body], 'plane-admin', publicationRevision)
        }
      )
      return mutation.revision
    })
    return c.json({ data: { applied: true, revision: migrationRevision } })
  })
}
