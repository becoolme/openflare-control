import { createHash, randomBytes } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { OfControlError, workerDoClassNameSchema } from 'openflare-control'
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
import { filterRowsForTeamFeature } from '../featureGates.js'
import { createPlaneCellTx } from '../store.js'
import { autoPublishCell, mutateCellAndPublish } from '../publish.js'

// `<team>:<worker>` — the worker segment follows the canonical worker-name
// rule (no `--`, no leading/trailing hyphen, at most 63 chars; see context.ts).
const workerRef = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}:(?=.{1,63}$)[a-z0-9]+(?:-[a-z0-9]+)*$/)

export const createDoClassInput = z
  .object({
    className: workerDoClassNameSchema,
    enableSql: z.boolean().optional(),
    transferFromWorkerId: workerRef.nullable().optional(),
  })
  .strict()

export const doMigrationInput = z
  .object({
    newClasses: z.array(workerDoClassNameSchema).max(64).optional(),
    newSqliteClasses: z.array(workerDoClassNameSchema).max(64).optional(),
    renamedClasses: z
      .array(z.object({ from: workerDoClassNameSchema, to: workerDoClassNameSchema }).strict())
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
  .strict()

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
    throw new OfControlError(
      409,
      'Durable Object class is referenced by an active version; deploy referrers without the binding before transfer'
    )
  }
}

export function registerDoClasses(app: Hono, deps: AdminDeps): void {
  const base = '/api/v1/cells/:cellId/teams/:teamId/workers/:name/durable-object-classes'

  const workerFor = async (c: Context): Promise<{ id: string; cell: string; team: string }> => {
    const cell = c.req.param('cellId')
    const team = c.req.param('teamId')
    const name = c.req.param('name')
    if (!cell || !team || !name) throw new OfControlError(400, 'Missing worker scope')
    const id = workerId(team, name)
    const [worker] = await rows(
      deps,
      'select id from plane_workers where id=$1 and team_id=$2 and cluster_id=$3',
      [id, team, cell]
    )
    if (!worker) throw new OfControlError(404, 'Worker not found')
    return { id, cell, team }
  }

  app.get('/api/v1/cells/:cellId/durable-object-classes', async (c) => {
    const classes = await rows(
      deps,
      `select d.class_name as "className", d.enable_sql as "enableSql", w.id as "workerId", w.team_id as "teamId", w.name as "workerName",
              (w.status='ACTIVE' and w.active_version_id is not null) as "workerActive"
       from plane_do_classes d join plane_workers w on w.id=d.worker_id
       where w.cluster_id=$1 and ($2::text is null or w.team_id=$2)
       order by d.class_name,w.id`,
      [c.req.param('cellId'), c.req.query('teamId') ?? null]
    )
    return c.json({
      data: {
        classes: filterRowsForTeamFeature(deps.featureFlags, 'durableObjects', classes, (row) =>
          typeof row.teamId === 'string' ? row.teamId : null
        ),
      },
    })
  })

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
    const body = parse(createDoClassInput, await readJson(c))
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
          throw new OfControlError(400, 'A class cannot transfer from its own worker')
        }
        const [source] = await rows(
          lockClient,
          'select id from plane_workers where id=$1 and cluster_id=$2 and team_id=$3',
          [transferSource, cell, team]
        )
        if (!source) {
          throw new OfControlError(400, 'Transfer source worker not found in this team/cell')
        }
        const [existingTarget] = await rows(
          lockClient,
          `select class_name, unique_key, enable_sql, transfer_from_worker_id
           from plane_do_classes where worker_id=$1 and class_name=$2`,
          [id, body.className]
        )
        if (existingTarget) {
          if (existingTarget.transfer_from_worker_id !== transferSource) {
            throw new OfControlError(409, `Durable Object class already exists: ${body.className}`)
          }
          if (
            body.enableSql !== undefined &&
            (existingTarget.enable_sql === true) !== body.enableSql
          ) {
            throw new OfControlError(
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
          throw new OfControlError(400, 'Transfer source does not declare this class')
        }
        if (sourceClass.transfer_from_worker_id) {
          throw new OfControlError(409, 'Durable Object class already has transfer lineage')
        }
        if (body.enableSql !== undefined && (sourceClass.enable_sql === true) !== body.enableSql) {
          throw new OfControlError(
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
          throw new OfControlError(404, 'Durable Object class not found')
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
        throw new OfControlError(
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
              throw new OfControlError(404, 'Durable Object class not found')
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

  app.get(`${base}/migrations`, async (c) => {
    const { id, cell } = await workerFor(c)
    const before = parse(
      z
        .string()
        .regex(/^[1-9][0-9]{0,17}$/)
        .optional(),
      c.req.query('before')
    )
    const list = await rows(
      deps,
      `select m.id::text as id, m.worker_id as "workerId", m.changes, m.revision::text as revision,
        m.created_at as "createdAt", p.ack_status as "ackStatus", p.ack_reason as "ackReason"
       from plane_do_migrations m left join plane_publications p on p.cell_id=m.cell_id and p.revision=m.revision
       where m.cell_id=$1 and (m.worker_id=$2 or m.source_worker_ids @> array[$2]::text[]) and ($3::bigint is null or m.id<$3)
       order by m.id desc limit 51`,
      [cell, id, before ?? null]
    )
    return c.json({
      data: { migrations: list.slice(0, 50), nextCursor: list.length > 50 ? list[49]!.id : null },
    })
  })

  async function migrate(c: Context, preview: boolean) {
    const { id, cell, team } = await workerFor(c)
    const body = parse(doMigrationInput, await readJson(c))
    const transfers = body.transferredClasses ?? []
    const nonTransferCount =
      (body.newClasses?.length ?? 0) +
      (body.newSqliteClasses?.length ?? 0) +
      (body.renamedClasses?.length ?? 0) +
      (body.deletedClasses?.length ?? 0)
    if (transfers.length > 0 && nonTransferCount > 0) {
      throw new OfControlError(
        400,
        'transferredClasses must be applied in a dedicated durable-object migration'
      )
    }
    const sourceKeys = new Set<string>()
    const targetKeys = new Set<string>()
    for (const transfer of transfers) {
      const sourceId = workerId(team, transfer.fromScript)
      if (sourceId === id) {
        throw new OfControlError(400, 'A class cannot transfer from its own worker')
      }
      const sourceKey = `${sourceId}:${transfer.from}`
      const targetKey = `${id}:${transfer.to}`
      if (sourceKeys.has(sourceKey) || targetKeys.has(targetKey)) {
        throw new OfControlError(400, 'transferredClasses entries must be unique')
      }
      sourceKeys.add(sourceKey)
      targetKeys.add(targetKey)
    }
    const targetClasses = [
      ...(body.newClasses ?? []),
      ...(body.newSqliteClasses ?? []),
      ...(body.deletedClasses ?? []),
      ...(body.renamedClasses ?? []).flatMap(({ from, to }) => [from, to]),
      ...transfers.map((transfer) => transfer.to),
    ]
    const touched = [...new Set([...targetClasses.map((name) => id + ':' + name), ...sourceKeys])]
    const workers = [...new Set([id, ...transfers.map((t) => workerId(team, t.fromScript))])]
    const lockKeys = [
      ...touched.map(doClassLockKey),
      ...(transfers.length ? workers.map(doWorkerLockKey) : []),
    ]
    const catalog = async (client: QueryRunner) =>
      (
        await client.query(
          `select worker_id as "workerId", class_name as "className", unique_key as "uniqueKey", enable_sql as "enableSql",
              transfer_from_worker_id as "transferFromWorkerId"
       from plane_do_classes where worker_id=any($1::text[]) and (worker_id || ':' || class_name)=any($2::text[])
       order by worker_id,class_name`,
          [workers, touched]
        )
      ).rows
    const fingerprint = (list: Record<string, unknown>[]) =>
      createHash('sha256')
        .update(JSON.stringify([cell, id, body, list]))
        .digest('hex')
    if (preview) {
      const result = await withAdvisoryLocks(deps, lockKeys, async (client) => {
        await client.query('begin')
        try {
          const tx = createPlaneCellTx(client, cell)
          await tx.lockCell()
          const before = await catalog(client)
          await tx.applyDoClasses(id, [body], 'plane-admin')
          const after = await catalog(client)
          // Storage keys for newly declared classes are minted on apply. Only
          // show a key from the simulation when it already exists in storage.
          const existing = new Set(before.map((row) => row.uniqueKey))
          return {
            digest: fingerprint(before),
            before,
            after: after.map((row) => ({
              ...row,
              uniqueKey: existing.has(row.uniqueKey) ? row.uniqueKey : null,
            })),
          }
        } finally {
          await client.query('rollback')
        }
      })
      return c.json({ data: result })
    }
    const expected = c.req.header('x-preview-digest')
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
        async (client, tx, publicationRevision) => {
          if (publicationRevision === null) {
            throw new Error('publication revision was not allocated')
          }
          if (expected !== undefined && expected !== fingerprint(await catalog(client))) {
            throw new OfControlError(
              409,
              'Class declarations changed. Preview the migration again.'
            )
          }
          await tx.applyDoClasses(id, [body], 'plane-admin', publicationRevision)
        }
      )
      return mutation.revision
    })
    return c.json({ data: { applied: true, revision: migrationRevision } })
  }
  app.post(`${base}/migrations/preview`, (c) => migrate(c, true))
  app.post(`${base}/migrations`, (c) => migrate(c, false))
}
