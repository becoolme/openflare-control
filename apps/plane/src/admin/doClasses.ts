import { randomBytes } from 'node:crypto'
import type { Hono } from 'hono'
import { z } from 'zod'
import { VrtControlError, workerDoClassNameSchema } from 'openflare-control'
import {
  type AdminDeps,
  doClassLockKey,
  parse,
  readJson,
  rows,
  withAdvisoryLocks,
  workerId,
} from './context.js'
import { autoPublishCell } from '../publish.js'

const workerRef = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}:[a-z0-9][a-z0-9-]{0,62}$/)

const mapClass = (row: Record<string, unknown>) => ({
  className: String(row.class_name),
  uniqueKey: String(row.unique_key),
  enableSql: row.enable_sql === true,
  transferFromWorkerId: (row.transfer_from_worker_id as string | null) ?? null,
})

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
    const stored = await withAdvisoryLocks(
      deps,
      [doClassLockKey(`${id}:${body.className}`)],
      async () => {
        if (body.transferFromWorkerId) {
          if (body.transferFromWorkerId === id) {
            throw new VrtControlError(400, 'A class cannot transfer from its own worker')
          }
          const [source] = await rows(
            deps,
            'select id from plane_workers where id=$1 and cluster_id=$2 and team_id=$3',
            [body.transferFromWorkerId, cell, team]
          )
          if (!source) {
            throw new VrtControlError(400, 'Transfer source worker not found in this team/cell')
          }
          const [declared] = await rows(
            deps,
            'select 1 from plane_do_classes where worker_id=$1 and class_name=$2',
            [body.transferFromWorkerId, body.className]
          )
          if (!declared) {
            throw new VrtControlError(400, 'Transfer source does not declare this class')
          }
        }
        const [existing] = await rows(
          deps,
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
          await deps.pool.query(
            `insert into plane_do_classes
             (worker_id, class_name, unique_key, enable_sql, transfer_from_worker_id)
           values ($1,$2,$3,$4,$5)
           on conflict (worker_id, class_name) do nothing`,
            [
              id,
              body.className,
              randomBytes(32).toString('hex'),
              body.enableSql ?? true,
              body.transferFromWorkerId ?? null,
            ]
          )
        } else if (!existing.transfer_from_worker_id && body.transferFromWorkerId) {
          await deps.pool.query(
            `update plane_do_classes set transfer_from_worker_id=$3
             where worker_id=$1 and class_name=$2`,
            [id, body.className, body.transferFromWorkerId]
          )
        }
        const [row] = await rows(
          deps,
          `select class_name, unique_key, enable_sql, transfer_from_worker_id
           from plane_do_classes where worker_id=$1 and class_name=$2`,
          [id, body.className]
        )
        return row
      }
    )
    const createRevision = await autoPublishCell(deps, cell, 'CONFIG', id)
    return c.json({ data: { ...mapClass(stored!), revision: createRevision } }, 201)
  })

  type QueryRunner = {
    query: (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>
  }

  const assertNotReferenced = async (
    runner: QueryRunner,
    id: string,
    cell: string,
    className: string
  ): Promise<void> => {
    const result = await runner.query(
      `select 1
         from plane_workers w
         join plane_versions v on v.worker_id=w.id,
              jsonb_array_elements(
                case when jsonb_typeof(v.row->'bindings')='array'
                  then v.row->'bindings' else '[]'::jsonb end
              ) binding
        where w.cluster_id=$1 and binding->>'type'='DO'
          and binding->>'resourceId' = $2 || ':' || $3
        limit 1`,
      [cell, id, className]
    )
    if (result.rows.length > 0) {
      throw new VrtControlError(409, 'Durable Object class is referenced by a version')
    }
  }

  app.delete(`${base}/:className`, async (c) => {
    const { id, cell } = await workerFor(c)
    const className = parse(workerDoClassNameSchema, c.req.param('className'))
    await withAdvisoryLocks(deps, [doClassLockKey(`${id}:${className}`)], async () => {
      const client = await deps.pool.connect()
      try {
        await client.query('begin')
        await assertNotReferenced(client, id, cell, className)
        const deleted = await client.query(
          'delete from plane_do_classes where worker_id=$1 and class_name=$2',
          [id, className]
        )
        if (deleted.rowCount === 0) {
          throw new VrtControlError(404, 'Durable Object class not found')
        }
        await client.query('commit')
      } catch (error) {
        await client.query('rollback')
        throw error
      } finally {
        client.release()
      }
    })
    const revision = await autoPublishCell(deps, cell, 'CONFIG', id)
    return c.json({ data: { deleted: true, revision } })
  })

  app.post(`${base}/migrations`, async (c) => {
    const { id, cell } = await workerFor(c)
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
          transferredClasses: z.array(z.unknown()).optional(),
        })
        .strict(),
      await readJson(c)
    )
    if (body.transferredClasses !== undefined && body.transferredClasses.length > 0) {
      throw new VrtControlError(400, 'transferredClasses is not supported by the reference plane')
    }
    const lockKeys = [
      ...(body.deletedClasses ?? []).map((className) => doClassLockKey(`${id}:${className}`)),
      ...(body.renamedClasses ?? []).flatMap((rename) => [
        doClassLockKey(`${id}:${rename.from}`),
        doClassLockKey(`${id}:${rename.to}`),
      ]),
      ...(body.newClasses ?? []).map((className) => doClassLockKey(`${id}:${className}`)),
      ...(body.newSqliteClasses ?? []).map((className) => doClassLockKey(`${id}:${className}`)),
    ]
    await withAdvisoryLocks(deps, lockKeys, async () => {
      const client = await deps.pool.connect()
      try {
        await client.query('begin')
        for (const className of body.deletedClasses ?? []) {
          await assertNotReferenced(client, id, cell, className)
          await client.query('delete from plane_do_classes where worker_id=$1 and class_name=$2', [
            id,
            className,
          ])
        }
        for (const rename of body.renamedClasses ?? []) {
          await assertNotReferenced(client, id, cell, rename.from)
          const targetExists = await client.query(
            'select 1 from plane_do_classes where worker_id=$1 and class_name=$2',
            [id, rename.to]
          )
          if (targetExists.rows.length > 0) {
            throw new VrtControlError(409, `Durable Object class already exists: ${rename.to}`)
          }
          const updated = await client.query(
            `update plane_do_classes set class_name=$3
              where worker_id=$1 and class_name=$2`,
            [id, rename.from, rename.to]
          )
          if (updated.rowCount === 0) {
            throw new VrtControlError(404, `Durable Object class not found: ${rename.from}`)
          }
        }
        for (const [flag, list] of [
          [false, body.newClasses ?? []],
          [true, body.newSqliteClasses ?? []],
        ] as const) {
          for (const className of list) {
            await client.query(
              `insert into plane_do_classes
                 (worker_id, class_name, unique_key, enable_sql)
               values ($1,$2,$3,$4)
               on conflict (worker_id, class_name) do nothing`,
              [id, className, randomBytes(32).toString('hex'), flag]
            )
            const stored = await client.query(
              'select enable_sql from plane_do_classes where worker_id=$1 and class_name=$2',
              [id, className]
            )
            if ((stored.rows[0]?.enable_sql === true) !== flag) {
              throw new VrtControlError(
                409,
                `Durable Object class storage mode is immutable: ${className}`
              )
            }
          }
        }
        await client.query('commit')
      } catch (error) {
        await client.query('rollback')
        throw error
      } finally {
        client.release()
      }
    })
    const migrationRevision = await autoPublishCell(deps, cell, 'CONFIG', id)
    return c.json({ data: { applied: true, revision: migrationRevision } })
  })
}
