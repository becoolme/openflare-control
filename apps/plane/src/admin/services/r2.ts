import type { Hono } from 'hono'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { VrtControlError, validVrtBucketName } from 'openflare-control'
import {
  type AdminDeps,
  generatedId,
  mapOp,
  opExpiresAt,
  parse,
  readJson,
  requireTeam,
  rows,
  serviceName,
  teamId,
} from '../context.js'

const R2_KINDS = ['R2_LIST', 'R2_HEAD', 'R2_GET', 'R2_PUT', 'R2_DELETE'] as const

/**
 * Same boundary rule as the KV ops: the cell deserializes payloads with
 * `deny_unknown_fields` and expects camelCase keys, base64 bodies and
 * plural `keys` for deletes. The plane API speaks friendly shapes — text
 * `body`, singular `key` — and owns the wire encoding here so browser
 * clients never hand-assemble cell contracts.
 */
function r2CellPayload(
  kind: (typeof R2_KINDS)[number],
  payload: Record<string, unknown>
): Record<string, unknown> {
  const key = typeof payload.key === 'string' && payload.key ? payload.key : null
  switch (kind) {
    case 'R2_GET':
    case 'R2_HEAD':
      if (!key) throw new VrtControlError(400, 'key is required')
      return { key }
    case 'R2_PUT': {
      if (!key) throw new VrtControlError(400, 'key is required')
      const maxObjectBytes = 4 * 1024 * 1024
      let bodyBase64: string
      if (typeof payload.body === 'string') {
        if (Buffer.byteLength(payload.body) > maxObjectBytes)
          throw new VrtControlError(413, 'Maximum object size is 4 MiB')
        bodyBase64 = Buffer.from(payload.body, 'utf8').toString('base64')
      } else if (typeof payload.bodyBase64 === 'string') {
        const bytes = Buffer.from(payload.bodyBase64, 'base64')
        if (bytes.length > maxObjectBytes)
          throw new VrtControlError(413, 'Maximum object size is 4 MiB')
        if (bytes.toString('base64') !== payload.bodyBase64)
          throw new VrtControlError(400, 'Invalid bodyBase64')
        bodyBase64 = payload.bodyBase64
      } else {
        throw new VrtControlError(400, 'body (text) or bodyBase64 is required')
      }
      const out: Record<string, unknown> = { key, bodyBase64 }
      if (typeof payload.contentType === 'string') out.contentType = payload.contentType
      if (payload.customMetadata !== undefined)
        out.customMetadata = parse(z.record(z.string()), payload.customMetadata)
      return out
    }
    case 'R2_DELETE': {
      if (Array.isArray(payload.keys) && payload.keys.every((k) => typeof k === 'string')) {
        return { keys: payload.keys }
      }
      if (key) return { keys: [key] }
      throw new VrtControlError(400, 'key or keys is required')
    }
    case 'R2_LIST': {
      const out: Record<string, unknown> = {}
      if (typeof payload.prefix === 'string') out.prefix = payload.prefix
      if (typeof payload.cursor === 'string') out.cursor = payload.cursor
      if (typeof payload.limit === 'number') out.limit = payload.limit
      if (typeof payload.delimiter === 'string') out.delimiter = payload.delimiter
      return out
    }
  }
}

export function registerR2Service(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/cells/:cellId/r2/buckets', async (c) => {
    const team = c.req.query('teamId')
    const list = await rows(
      deps,
      `select bucket_name, bucket_id, team_id, cluster_id, shared_storage, created_at from plane_r2_buckets
        where cluster_id=$1 and ($2::text is null or team_id=$2)
        order by team_id, bucket_name`,
      [c.req.param('cellId'), team ?? null]
    )
    return c.json({ data: { buckets: list } })
  })

  app.post('/api/v1/cells/:cellId/r2/buckets', async (c) => {
    const cell = c.req.param('cellId')
    const body = parse(
      z
        .object({
          teamId,
          bucketName: z.string().min(3).max(63),
        })
        .strict(),
      await readJson(c)
    )
    if (!validVrtBucketName(body.bucketName)) {
      throw new VrtControlError(400, 'Invalid bucket name')
    }
    await requireTeam(deps, body.teamId)
    const physical = `vrt-${generatedId(randomUUID())}`
    await deps.pool.query(
      `insert into plane_r2_buckets (bucket_name, bucket_id, team_id, cluster_id, shared_storage)
       values ($1,$2,$3,$4,true) on conflict (bucket_name) do nothing`,
      [body.bucketName, physical, body.teamId, cell]
    )
    const [bucket] = await rows(deps, 'select * from plane_r2_buckets where bucket_name=$1', [
      body.bucketName,
    ])
    if (!bucket || bucket.team_id !== body.teamId || bucket.cluster_id !== cell) {
      throw new VrtControlError(409, 'Bucket name is already owned by another team or cell')
    }
    return c.json({ data: { bucket } }, 201)
  })

  app.delete('/api/v1/cells/:cellId/r2/buckets/:bucketName', async (c) => {
    const cell = c.req.param('cellId')
    const name = parse(serviceName, c.req.param('bucketName'))
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      await client.query('select pg_advisory_xact_lock(hashtextextended($1,0))', ['r2:' + name])
      await client.query('select 1 from plane_cells where cluster_id=$1 for update', [cell])
      const {
        rows: [bucket],
      } = await client.query(
        'select * from plane_r2_buckets where bucket_name=$1 and cluster_id=$2 for update',
        [name, cell]
      )
      if (!bucket) throw new VrtControlError(404, 'R2 bucket not found')
      if (bucket.shared_storage) {
        const serving = await client.query(
          `select 1 from plane_workers w join plane_versions v
           on v.worker_id=w.id and v.version_id=w.active_version_id
           where w.cluster_id=$1 and w.team_id=$2 and exists (
             select 1 from jsonb_each_text(v.r2_binding_routes) r where r.value=$3) limit 1`,
          [cell, bucket.team_id, bucket.bucket_id]
        )
        if (serving.rowCount)
          throw new VrtControlError(409, 'A selected Worker version references this R2 bucket')
        await client.query(
          'insert into plane_retired_r2_buckets(bucket_id,bucket_name,cluster_id,team_id) values($1,$2,$3,$4)',
          [bucket.bucket_id, name, cell, bucket.team_id]
        )
      }
      await client.query('delete from plane_cell_ops where cell_id=$1 and resource_key=$2', [
        cell,
        bucket.bucket_id,
      ])
      await client.query('delete from plane_r2_buckets where bucket_id=$1', [bucket.bucket_id])
      await client.query('commit')
      return c.json({ data: { deleted: true } })
    } catch (error) {
      await client.query('rollback')
      throw error
    } finally {
      client.release()
    }
  })

  // R2 data operations ride the generic cell-op channel (the cell derives the
  // physical prefix from the control-plane-attested scope, never the payload).
  app.post('/api/v1/cells/:cellId/r2/buckets/:bucketName/ops', async (c) => {
    const cell = c.req.param('cellId')
    const name = parse(serviceName, c.req.param('bucketName'))
    const body = parse(
      z
        .object({
          kind: z.enum(R2_KINDS),
          payload: z.record(z.unknown()).default({}),
          expiresAt: opExpiresAt,
        })
        .strict(),
      await readJson(c, 6 * 1024 * 1024)
    )
    if ('tenantId' in body.payload || 'bucketId' in body.payload) {
      throw new VrtControlError(400, 'Scope fields are server-injected')
    }
    const opId = randomUUID()
    const inserted = await deps.pool.query(
      `with bucket as (select team_id,bucket_id from plane_r2_buckets where bucket_name=$1 and cluster_id=$2 for share)
       insert into plane_cell_ops (id,cell_id,worker_id,resource_key,kind,payload,expires_at)
       select $3,$2,null,bucket.bucket_id,$4,$5::jsonb||jsonb_build_object('tenantId',bucket.team_id,'bucketId',bucket.bucket_id),to_timestamp($6::double precision) from bucket`,
      [name, cell, opId, body.kind, r2CellPayload(body.kind, body.payload), body.expiresAt ?? null]
    )
    if (!inserted.rowCount) throw new VrtControlError(404, 'R2 bucket not found')
    return c.json({ data: { opId, channel: 'cell' } }, 202)
  })

  app.get('/api/v1/cells/:cellId/r2/buckets/:bucketName/ops', async (c) => {
    const [bucket] = await rows(
      deps,
      'select bucket_id from plane_r2_buckets where bucket_name=$1 and cluster_id=$2',
      [parse(serviceName, c.req.param('bucketName')), c.req.param('cellId')]
    )
    if (!bucket) throw new VrtControlError(404, 'R2 bucket not found')
    const list = await rows(
      deps,
      `select id, seq, worker_id, resource_key, kind, status, result, error, expires_at, created_at
         from plane_cell_ops
        where cell_id=$1 and resource_key=$2 and kind like 'R2\\_%'
        order by seq desc limit 100`,
      [c.req.param('cellId'), bucket.bucket_id]
    )
    return c.json({ data: { ops: list.map(mapOp) } })
  })
}
