import type { Hono } from 'hono'
import { randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { VrtControlError } from 'openflare-control'
import {
  type AdminDeps,
  databaseId,
  generatedId,
  mapOp,
  opExpiresAt,
  parse,
  readJson,
  requireTeam,
  rows,
  teamId,
  withAdvisoryLocks,
} from '../context.js'
import { enqueueVrtSqlDrop } from './vrtSqlDrop.js'

export function registerD1Service(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/cells/:cellId/d1/databases', async (c) => {
    const team = c.req.query('teamId')
    const list = await rows(
      deps,
      `select * from plane_d1_databases
        where cluster_id=$1 and ($2::text is null or team_id=$2)
        order by team_id, name`,
      [c.req.param('cellId'), team ?? null]
    )
    return c.json({ data: { databases: list } })
  })

  app.post('/api/v1/cells/:cellId/d1/databases', async (c) => {
    const cell = c.req.param('cellId')
    const body = parse(
      z.object({ teamId, name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/) }).strict(),
      await readJson(c)
    )
    await requireTeam(deps, body.teamId)
    const [existing] = await rows(
      deps,
      `select * from plane_d1_databases
        where team_id=$1 and cluster_id=$2 and name=$3`,
      [body.teamId, cell, body.name]
    )
    if (existing) return c.json({ data: { database: existing } }, 200)
    // Random per-incarnation ids: delete + re-create must not reopen a
    // dropped physical database while its purge is still converging.
    const id = generatedId(
      `${cell}:${body.teamId}:d1:${body.name}:${randomBytes(8).toString('hex')}`
    )
    const inserted = await deps.pool.query(
      `insert into plane_d1_databases (database_id, team_id, cluster_id, name)
       values ($1,$2,$3,$4)
       on conflict (team_id, cluster_id, name) do nothing
       returning *`,
      [id, body.teamId, cell, body.name]
    )
    if (inserted.rows.length > 0) return c.json({ data: { database: inserted.rows[0] } }, 201)
    const [raced] = await rows(
      deps,
      `select * from plane_d1_databases
        where team_id=$1 and cluster_id=$2 and name=$3`,
      [body.teamId, cell, body.name]
    )
    if (!raced) throw new VrtControlError(409, 'D1 database id collision; retry create')
    return c.json({ data: { database: raced } }, 200)
  })

  app.get('/api/v1/cells/:cellId/d1/databases/:databaseId', async (c) => {
    const [database] = await rows(
      deps,
      'select * from plane_d1_databases where database_id=$1 and cluster_id=$2',
      [parse(databaseId, c.req.param('databaseId')), c.req.param('cellId')]
    )
    if (!database) throw new VrtControlError(404, 'D1 database not found')
    return c.json({ data: { database } })
  })

  app.delete('/api/v1/cells/:cellId/d1/databases/:databaseId', async (c) => {
    const cell = c.req.param('cellId')
    const id = parse(databaseId, c.req.param('databaseId'))
    return withAdvisoryLocks(deps, [`d1:${id}`], async () => {
      const [database] = await rows(
        deps,
        'select team_id from plane_d1_databases where database_id=$1 and cluster_id=$2',
        [id, cell]
      )
      if (!database) throw new VrtControlError(404, 'D1 database not found')
      const [referenced] = await rows(
        deps,
        `select 1
         from plane_workers w
         join plane_versions v on v.worker_id=w.id,
              jsonb_array_elements(
                case when jsonb_typeof(v.row->'bindings')='array'
                  then v.row->'bindings' else '[]'::jsonb end
              ) binding
        where w.cluster_id=$1 and binding->>'type'='D1'
          and binding->>'resourceId'=$2
        limit 1`,
        [cell, id]
      )
      if (referenced) throw new VrtControlError(409, 'D1 database is referenced by a version')
      const op = await enqueueVrtSqlDrop(deps, cell, {
        kind: 'd1',
        id,
        tenantId: String(database.team_id),
      })
      return c.json(
        { data: { opId: op.opId, seq: op.seq, channel: 'cell', status: 'PURGE_PENDING' } },
        202
      )
    })
  })

  app.post('/api/v1/cells/:cellId/d1/databases/:databaseId/query', async (c) => {
    const id = c.req.param('databaseId')
    parse(databaseId, id)
    await requireDatabase(deps, c.req.param('cellId'), id)
    const body = parse(
      z
        .object({
          sql: z
            .string()
            .min(1)
            .max(100 * 1024),
          params: z.array(z.unknown()).max(100).optional(),
          expiresAt: opExpiresAt,
        })
        .strict(),
      await readJson(c)
    )
    const opId = randomUUID()
    await deps.pool.query(
      `insert into plane_d1_ops (id, cell_id, database_id, kind, payload, expires_at)
       values ($1,$2,$3,'EXECUTE',$4,to_timestamp($5::double precision))`,
      [
        opId,
        c.req.param('cellId'),
        id,
        { sql: body.sql, ...(body.params ? { params: body.params } : {}) },
        body.expiresAt ?? null,
      ]
    )
    return c.json({ data: { opId, channel: 'd1' } }, 202)
  })

  app.post('/api/v1/cells/:cellId/d1/databases/:databaseId/migrations', async (c) => {
    const id = c.req.param('databaseId')
    parse(databaseId, id)
    await requireDatabase(deps, c.req.param('cellId'), id)
    const body = parse(
      z
        .object({
          migrations: z
            .array(
              z.object({ name: z.string().min(1).max(200), sql: z.string().min(1).max(262_144) })
            )
            .min(1)
            .max(512),
          expiresAt: opExpiresAt,
        })
        .strict(),
      await readJson(c)
    )
    const opId = randomUUID()
    await deps.pool.query(
      `insert into plane_d1_ops (id, cell_id, database_id, kind, payload, expires_at)
       values ($1,$2,$3,'MIGRATIONS_APPLY',$4,to_timestamp($5::double precision))`,
      [opId, c.req.param('cellId'), id, { migrations: body.migrations }, body.expiresAt ?? null]
    )
    return c.json({ data: { opId, channel: 'd1' } }, 202)
  })

  app.get('/api/v1/cells/:cellId/d1/databases/:databaseId/promotions', async (c) => {
    const cell = c.req.param('cellId')
    const id = c.req.param('databaseId')
    parse(databaseId, id)
    await requireDatabase(deps, cell, id)
    const [database] = await rows(
      deps,
      `select database_id, writer_epoch, writer_addr, writer_lsn, writer_updated_at
         from plane_d1_databases where database_id=$1 and cluster_id=$2`,
      [id, cell]
    )
    if (!database) throw new VrtControlError(404, 'D1 database not found')
    const promotions = await rows(
      deps,
      `select id, seq, database_id, kind, status, result, error, created_at
         from plane_d1_ops
        where cell_id=$1 and database_id=$2 and kind='PROMOTE'
        order by seq desc limit 50`,
      [cell, id]
    )
    return c.json({
      data: {
        writer: {
          epoch: Number(database.writer_epoch ?? 1),
          addr: database.writer_addr ?? null,
          lsn: database.writer_lsn == null ? null : Number(database.writer_lsn),
          updatedAt: database.writer_updated_at ?? null,
        },
        promotions: promotions.map(mapOp),
      },
    })
  })

  app.post('/api/v1/cells/:cellId/d1/databases/:databaseId/promote', async (c) => {
    const id = c.req.param('databaseId')
    parse(databaseId, id)
    await requireDatabase(deps, c.req.param('cellId'), id)
    const body = parse(
      z
        .object({
          expectedEpoch: z.number().int().min(1).optional(),
          expectedLsn: z.number().int().min(1).optional(),
          generation: z
            .string()
            .regex(/^gen-[0-9a-f]{16}-[0-9a-f]{16}\.sqlite$/)
            .optional(),
          writerAddr: z
            .string()
            .min(1)
            .max(256)
            .refine((v) => /^https?:\/\//.test(v) && !v.endsWith('/') && !/\s/.test(v), {
              message: 'writerAddr must be an http(s) URL without a trailing slash',
            })
            .optional(),
          reason: z.string().min(1).max(200).optional(),
          expiresAt: z.number().int().optional(),
        })
        .strict(),
      await readJson(c)
    )
    if ((body.expectedEpoch === undefined) !== (body.expectedLsn === undefined)) {
      throw new VrtControlError(400, 'expectedEpoch and expectedLsn must be supplied together')
    }
    const [pending] = await rows(
      deps,
      `select id from plane_d1_ops
        where cell_id=$1 and database_id=$2 and status='PENDING' limit 1`,
      [c.req.param('cellId'), id]
    )
    if (pending) throw new VrtControlError(409, 'VRT_D1_OPS_PENDING')
    const opId = randomUUID()
    const payload: Record<string, unknown> = {}
    if (body.expectedEpoch !== undefined) payload.expectedEpoch = body.expectedEpoch
    if (body.expectedLsn !== undefined) payload.expectedLsn = body.expectedLsn
    if (body.generation !== undefined) payload.generation = body.generation
    if (body.writerAddr !== undefined) payload.writerAddr = body.writerAddr
    if (body.reason !== undefined) payload.reason = body.reason
    await deps.pool.query(
      `insert into plane_d1_ops (id, cell_id, database_id, kind, payload, expires_at)
       values ($1,$2,$3,'PROMOTE',$4,to_timestamp($5::double precision))`,
      [opId, c.req.param('cellId'), id, payload, body.expiresAt ?? null]
    )
    return c.json({ data: { opId, channel: 'd1' } }, 202)
  })

  app.get('/api/v1/cells/:cellId/d1/databases/:databaseId/ops', async (c) => {
    const list = await rows(
      deps,
      `select id, seq, database_id, kind, status, result, error, expires_at, created_at
         from plane_d1_ops where cell_id=$1 and database_id=$2 order by seq desc limit 100`,
      [c.req.param('cellId'), parse(databaseId, c.req.param('databaseId'))]
    )
    return c.json({ data: { ops: list.map(mapOp) } })
  })
}

async function requireDatabase(deps: AdminDeps, cell: string, id: string): Promise<void> {
  const [row] = await rows(
    deps,
    'select 1 from plane_d1_databases where database_id=$1 and cluster_id=$2',
    [id, cell]
  )
  if (!row) throw new VrtControlError(404, 'D1 database not found')
}
