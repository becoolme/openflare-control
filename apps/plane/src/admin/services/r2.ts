import type { Hono } from 'hono'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { OfControlError, validOfBucketName } from 'openflare-control'
import {
  type AdminDeps,
  generatedId,
  mapOp,
  opExpiresAt,
  opStatusUrl,
  opSubmitter,
  opSubmitterValues,
  parse,
  readJson,
  requireTeam,
  rows,
  serviceName,
  teamId,
} from '../context.js'
import { secretContexts } from '../../secretContexts.js'
import { filterOpsForApiKey, requireApiKeyOp } from '../apiKeys.js'

import {
  mountTarget,
  mountNamespace,
  queueMountProbe,
  r2Backend,
  mountCredentials,
} from '../../r2Mounts.js'
import { deleteR2PublicWorkerInTransaction } from '../r2Public.js'
import { enqueueStoragePurge } from './storagePurge.js'

const R2_KINDS = ['R2_LIST', 'R2_HEAD', 'R2_GET', 'R2_PUT', 'R2_DELETE'] as const

export const r2OpsInput = z
  .object({
    kind: z.enum(R2_KINDS),
    payload: z.record(z.string(), z.unknown()).default({}),
    expiresAt: opExpiresAt,
  })
  .strict()

/**
 * Canonicalize a client-supplied `bodyBase64` to the standard padded form
 * the cell protocol expects. Clients hand-write these strings from many
 * tools, so the common variants are accepted — unpadded standard base64 and
 * base64url (`-`/`_`, with or without padding) — and normalized before the
 * round-trip re-encoding check, which still rejects garbage and
 * non-canonical trailing bits. The rejection names the expected form so a
 * caller can fix the encoding without reading this source.
 */
export function normalizeBodyBase64(value: string): string {
  const invalid = () =>
    new OfControlError(
      400,
      'Invalid bodyBase64: expected standard padded base64 (unpadded standard base64 and base64url input are also accepted)'
    )
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(value)) throw invalid()
  const unpadded = value.replace(/=+$/, '')
  // Padding alone (or a lone trailing character) encodes nothing.
  if (unpadded.length === 0 ? value.length > 0 : unpadded.length % 4 === 1) throw invalid()
  const standard = unpadded.replaceAll('-', '+').replaceAll('_', '/')
  const padded = standard + '='.repeat((4 - (standard.length % 4)) % 4)
  if (Buffer.from(padded, 'base64').toString('base64') !== padded) throw invalid()
  return padded
}

/**
 * Same boundary rule as the KV ops: the cell deserializes payloads with
 * `deny_unknown_fields` and expects camelCase keys, base64 bodies and
 * plural `keys` for deletes. The plane API speaks friendly shapes — text
 * `body`, singular `key` — and owns the wire encoding here so browser
 * clients never hand-assemble cell contracts.
 */
export function r2CellPayload(
  kind: (typeof R2_KINDS)[number],
  payload: Record<string, unknown>
): Record<string, unknown> {
  const key = typeof payload.key === 'string' && payload.key ? payload.key : null
  switch (kind) {
    case 'R2_GET':
    case 'R2_HEAD':
      if (!key) throw new OfControlError(400, 'key is required')
      return { key }
    case 'R2_PUT': {
      if (!key) throw new OfControlError(400, 'key is required')
      const maxObjectBytes = 4 * 1024 * 1024
      let bodyBase64: string
      if (typeof payload.body === 'string') {
        if (Buffer.byteLength(payload.body) > maxObjectBytes)
          throw new OfControlError(413, 'Maximum object size is 4 MiB')
        bodyBase64 = Buffer.from(payload.body, 'utf8').toString('base64')
      } else if (typeof payload.bodyBase64 === 'string') {
        bodyBase64 = normalizeBodyBase64(payload.bodyBase64)
        if (Buffer.from(bodyBase64, 'base64').length > maxObjectBytes)
          throw new OfControlError(413, 'Maximum object size is 4 MiB')
      } else {
        throw new OfControlError(400, 'body (text) or bodyBase64 is required')
      }
      const out: Record<string, unknown> = { key, bodyBase64 }
      if (typeof payload.contentType === 'string') out.contentType = payload.contentType
      if (payload.customMetadata !== undefined)
        out.customMetadata = parse(z.record(z.string(), z.string()), payload.customMetadata)
      return out
    }
    case 'R2_DELETE': {
      if (Array.isArray(payload.keys) && payload.keys.every((k) => typeof k === 'string')) {
        return { keys: payload.keys }
      }
      if (key) return { keys: [key] }
      throw new OfControlError(400, 'key or keys is required')
    }
    case 'R2_LIST': {
      // Same boundary as KV_LIST but with the R2 object-key bounds: the cell
      // accepts `limit` only in 1..=1000, prefixes and cursors of at most
      // 1024 bytes with no NUL, and a non-empty delimiter of 1..=16 bytes with
      // no NUL. Anything else must fail here with a field-level 400, not as a
      // dead async op.
      const list = parse(
        z.object({
          prefix: z
            .string()
            .refine(
              (v) => Buffer.byteLength(v, 'utf8') <= 1024 && !v.includes('\0'),
              'prefix must be at most 1024 bytes and contain no NUL'
            )
            .optional(),
          cursor: z
            .string()
            .refine(
              (v) => Buffer.byteLength(v, 'utf8') <= 1024 && !v.includes('\0'),
              'cursor must be at most 1024 bytes and contain no NUL'
            )
            .optional(),
          limit: z.number().int().min(1).max(1000).optional(),
          delimiter: z
            .string()
            .refine((v) => {
              const bytes = Buffer.byteLength(v, 'utf8')
              return bytes >= 1 && bytes <= 16 && !v.includes('\0')
            }, 'delimiter must be 1-16 bytes and contain no NUL')
            .optional(),
        }),
        payload
      )
      const out: Record<string, unknown> = {}
      if (list.prefix !== undefined) out.prefix = list.prefix
      if (list.cursor !== undefined) out.cursor = list.cursor
      if (list.limit !== undefined) out.limit = list.limit
      if (list.delimiter !== undefined) out.delimiter = list.delimiter
      return out
    }
  }
}

export const createR2BucketInput = z
  .object({
    teamId,
    bucketName: z.string().min(3).max(63),
    backend: r2Backend.optional(),
  })
  .strict()

export const testR2BackendInput = z
  .object({ teamId, backend: r2Backend, writeTest: z.boolean().default(false) })
  .strict()

export const probeR2BucketInput = z
  .object({ credentials: mountCredentials.optional(), writeTest: z.boolean().optional() })
  .strict()

export function registerR2Service(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/cells/:cellId/r2/buckets', async (c) => {
    const team = c.req.query('teamId')
    const list = await rows(
      deps,
      `select b.*, m.target as backend,case when m.detach_op is not null then 'detaching' else m.state end as backend_state,m.checked_at,m.last_probe,m.probe_id as probe_id,
          coalesce((select jsonb_agg(d.hostname order by d.hostname) from plane_r2_bucket_domains d where d.bucket_name=b.bucket_name),'[]'::jsonb) as domains
        from plane_r2_buckets b left join plane_r2_mounts m using(bucket_id)
        where b.cluster_id=$1 and ($2::text is null or b.team_id=$2)
        order by b.team_id, bucket_name`,
      [c.req.param('cellId'), team ?? null]
    )
    return c.json({ data: { buckets: list } })
  })

  app.post('/api/v1/cells/:cellId/r2/buckets', async (c) => {
    const cell = c.req.param('cellId')
    const body = parse(createR2BucketInput, await readJson(c))
    if (!validOfBucketName(body.bucketName)) {
      throw new OfControlError(400, 'Invalid bucket name')
    }
    await requireTeam(deps, body.teamId)
    const db = await deps.pool.connect()
    try {
      await db.query('begin')
      await db.query('select pg_advisory_xact_lock(hashtextextended($1,0))', [
        'r2:' + body.bucketName,
      ])
      const physical = (body.backend ? 'ofp-' : 'of-') + generatedId(randomUUID())
      const inserted = await db.query(
        `insert into plane_r2_buckets (bucket_name,bucket_id,team_id,cluster_id,shared_storage)
           values ($1,$2,$3,$4,true) on conflict(bucket_name) do nothing`,
        [body.bucketName, physical, body.teamId, cell]
      )
      const {
        rows: [bucket],
      } = await db.query('select * from plane_r2_buckets where bucket_name=$1', [body.bucketName])
      if (bucket.team_id !== body.teamId || bucket.cluster_id !== cell)
        throw new OfControlError(409, 'Bucket name already in use')
      const {
        rows: [purging],
      } = await db.query(
        `select 1 from plane_cell_ops
          where cell_id=$1 and kind='STORAGE_PURGE' and status='PENDING'
            and resource_key=$2 and payload->>'storage'='r2' limit 1`,
        [cell, bucket.bucket_id]
      )
      if (purging) throw new OfControlError(409, 'R2 bucket deletion is pending')
      const target = body.backend ? mountTarget(body.backend, bucket.bucket_id) : null
      if (body.backend && inserted.rowCount) {
        const ns = mountNamespace(body.backend)
        await db.query('select pg_advisory_xact_lock(hashtextextended($1,0))', ['r2-remote:' + ns])
        const overlap = await db.query(
          `select 1 from plane_r2_mounts where (temporary_until is null or temporary_until>now()) and namespace=$1 and
          (starts_with(target->>'prefix',$2) or starts_with($2,target->>'prefix')) limit 1`,
          [ns, target!.prefix]
        )
        if (overlap.rowCount) throw new OfControlError(409, 'Remote prefix already in use')
        await db.query(
          `insert into plane_r2_mounts(bucket_id,cell_id,team_id,namespace,target,credentials,version,state)
          values($1,$2,$3,$4,$5,$6,$7,'pending')`,
          [
            physical,
            cell,
            body.teamId,
            ns,
            target,
            deps.secrets.encrypt(
              JSON.stringify(body.backend.credentials),
              secretContexts.r2MountCredentials(physical)
            ),
            randomUUID(),
          ]
        )
        await queueMountProbe(db, cell, body.teamId, physical)
      }
      const {
        rows: [mount],
      } = await db.query(
        `select target,case when detach_op is null then state else 'detaching' end as state,
                target=$2::jsonb as same from plane_r2_mounts where bucket_id=$1`,
        [bucket.bucket_id, target]
      )
      if ((mount && !mount.same) || (!mount && target))
        throw new OfControlError(409, 'Existing bucket has a different backend')
      await db.query('commit')
      return c.json(
        {
          data: {
            bucket: {
              ...bucket,
              backend: mount?.target ?? null,
              backend_state: mount?.state ?? null,
            },
          },
        },
        201
      )
    } catch (e) {
      await db.query('rollback')
      throw e
    } finally {
      db.release()
    }
  })

  app.post('/api/v1/cells/:cellId/r2/backend-tests', async (c) => {
    const cell = c.req.param('cellId')
    const body = parse(testR2BackendInput, await readJson(c))
    await requireTeam(deps, body.teamId)
    const db = await deps.pool.connect()
    try {
      await db.query('begin')
      const id = 'ofp-' + generatedId(randomUUID())
      const target = mountTarget(body.backend, id)
      const ns = mountNamespace(body.backend)
      await db.query('select pg_advisory_xact_lock(hashtextextended($1,0))', ['r2-remote:' + ns])
      const overlap = await db.query(
        `select 1 from plane_r2_mounts where (temporary_until is null or temporary_until>now()) and namespace=$1 and
        (starts_with(target->>'prefix',$2) or starts_with($2,target->>'prefix')) limit 1`,
        [ns, target.prefix]
      )
      if (overlap.rowCount) throw new OfControlError(409, 'Remote prefix already in use')
      await db.query(
        `insert into plane_r2_mounts(bucket_id,cell_id,team_id,namespace,target,credentials,version,state,temporary_until)
          values($1,$2,$3,$4,$5,$6,$7,'pending',now()+interval '10 minutes')`,
        [
          id,
          cell,
          body.teamId,
          ns,
          target,
          deps.secrets.encrypt(
            JSON.stringify(body.backend.credentials),
            secretContexts.r2MountCredentials(id)
          ),
          randomUUID(),
        ]
      )
      const opId = await queueMountProbe(db, cell, body.teamId, id, body.writeTest)
      await db.query('commit')
      return c.json(
        { data: { opId, prefix: target.prefix, statusUrl: opStatusUrl(cell, opId) } },
        202
      )
    } catch (e) {
      await db.query('rollback')
      throw e
    } finally {
      db.release()
    }
  })

  app.post('/api/v1/cells/:cellId/r2/buckets/:bucketName/probe', async (c) => {
    const cell = c.req.param('cellId')
    const body = parse(probeR2BucketInput, await readJson(c))
    const db = await deps.pool.connect()
    try {
      await db.query('begin')
      const {
        rows: [m],
      } = await db.query(
        `select m.bucket_id,m.team_id from plane_r2_mounts m join plane_r2_buckets b using(bucket_id)
        where b.bucket_name=$1 and m.cell_id=$2 and m.detach_op is null for update of m`,
        [c.req.param('bucketName'), cell]
      )
      if (!m) throw new OfControlError(404, 'Proxy bucket not found')
      await db.query('update plane_r2_mounts set next_credentials=$2 where bucket_id=$1', [
        m.bucket_id,
        body.credentials
          ? deps.secrets.encrypt(
              JSON.stringify(body.credentials),
              secretContexts.r2MountNextCredentials(m.bucket_id)
            )
          : null,
      ])
      const opId = await queueMountProbe(
        db,
        cell,
        m.team_id,
        m.bucket_id,
        Boolean(body.credentials) || body.writeTest === true
      )
      await db.query('commit')
      return c.json({ data: { queued: true, opId, statusUrl: opStatusUrl(cell, opId) } }, 202)
    } catch (e) {
      await db.query('rollback')
      throw e
    } finally {
      db.release()
    }
  })

  app.delete('/api/v1/cells/:cellId/r2/buckets/:bucketName', async (c) => {
    const cell = c.req.param('cellId')
    const name = parse(serviceName, c.req.param('bucketName'))
    const client = await deps.pool.connect()
    try {
      // Version admission locks `r2:<resourceId>` in whichever spelling the
      // deployer used, so deletion must hold both the bucket-name and the
      // physical-id key before its check-then-act. The id is knowable only
      // from the catalog row, and a concurrent create can commit between a
      // lockless pre-read and the lock acquisition (creation holds the same
      // `r2:<name>` key through commit, so the name lock alone cannot prove
      // the id). Re-verify inside the critical section and retry once with
      // the complete key set: the second pre-read necessarily observes the
      // committed row, so a repeated mismatch means the row is being churned
      // by something outside this lifecycle and failing closed is correct.
      for (let attempt = 0; ; attempt++) {
        await client.query('begin')
        const preliminary = await client.query(
          'select bucket_id from plane_r2_buckets where bucket_name=$1 and cluster_id=$2',
          [name, cell]
        )
        const lockKeys = new Set(['r2:' + name])
        if (preliminary.rows[0]?.bucket_id)
          lockKeys.add('r2:' + String(preliminary.rows[0].bucket_id))
        for (const key of [...lockKeys].sort()) {
          await client.query('select pg_advisory_xact_lock(hashtextextended($1,0))', [key])
        }
        await client.query('select 1 from plane_cells where cluster_id=$1 for update', [cell])
        const {
          rows: [bucket],
        } = await client.query(
          'select * from plane_r2_buckets where bucket_name=$1 and cluster_id=$2 for update',
          [name, cell]
        )
        if (bucket && !lockKeys.has('r2:' + String(bucket.bucket_id))) {
          await client.query('rollback')
          if (attempt === 0) continue
          throw new OfControlError(409, 'R2 bucket is being recreated; retry the delete')
        }
        if (!bucket) throw new OfControlError(404, 'R2 bucket not found')
        await deleteR2PublicWorkerInTransaction(client, bucket)
        if (bucket.shared_storage) {
          const serving = await client.query(
            `select 1 from plane_workers w join plane_versions v
           on v.worker_id=w.id and v.version_id=w.active_version_id
           where w.cluster_id=$1 and w.team_id=$2 and exists (
             select 1 from jsonb_each_text(v.r2_binding_routes) r where r.value=$3) limit 1`,
            [cell, bucket.team_id, bucket.bucket_id]
          )
          if (serving.rowCount)
            throw new OfControlError(409, 'A selected Worker version references this R2 bucket')
        }
        const {
          rows: [mount],
        } = await client.query(
          'select initialized,detach_op from plane_r2_mounts where bucket_id=$1 for update',
          [bucket.bucket_id]
        )
        if (mount?.initialized) {
          const opId = mount.detach_op ?? randomUUID()
          if (!mount.detach_op) {
            const probeKey = 'ofp_probe_' + generatedId(opId)
            await client.query(
              `update plane_r2_mounts set detach_op=$2,probe_key=$3,probe_id=null,next_credentials=null where bucket_id=$1`,
              [bucket.bucket_id, opId, probeKey]
            )
            await client.query(
              `insert into plane_cell_ops(id,cell_id,resource_key,kind,payload) values($1,$2,$3,'R2_PROXY_DETACH',$4)`,
              [opId, cell, bucket.bucket_id, { tenantId: bucket.team_id, bucketId: probeKey }]
            )
          }
          await client.query('commit')
          return c.json(
            { data: { opId, channel: 'cell', statusUrl: opStatusUrl(cell, opId) } },
            202
          )
        }
        if (mount) {
          if (bucket.shared_storage) {
            await client.query(
              `insert into plane_retired_r2_buckets(bucket_id,bucket_name,cluster_id,team_id)
             values($1,$2,$3,$4) on conflict (bucket_id) do nothing`,
              [bucket.bucket_id, name, cell, bucket.team_id]
            )
          }
          await client.query('delete from plane_cell_ops where cell_id=$1 and resource_key=$2', [
            cell,
            bucket.bucket_id,
          ])
          await client.query(
            "update plane_r2_mounts set state='detached',credentials=null,next_credentials=null,probe_key=null,probe_id=null where bucket_id=$1",
            [bucket.bucket_id]
          )
          await client.query('delete from plane_r2_buckets where bucket_id=$1', [bucket.bucket_id])
          await client.query('commit')
          return c.json({ data: { deleted: true } })
        }
        if (!bucket.shared_storage) {
          throw new OfControlError(
            409,
            'R2 bucket uses legacy split storage and cannot be purged safely'
          )
        }
        const op = await enqueueStoragePurge(
          cell,
          {
            kind: 'r2',
            id: String(bucket.bucket_id),
            tenantId: String(bucket.team_id),
          },
          client,
          async () => {
            await client.query(
              `insert into plane_retired_r2_buckets(bucket_id,bucket_name,cluster_id,team_id)
             values($1,$2,$3,$4) on conflict (bucket_id) do nothing`,
              [bucket.bucket_id, name, cell, bucket.team_id]
            )
            await client.query(
              "delete from plane_cell_ops where cell_id=$1 and resource_key=$2 and kind<>'STORAGE_PURGE'",
              [cell, bucket.bucket_id]
            )
          },
          opSubmitter(c)
        )
        await client.query('commit')
        return c.json(
          {
            data: {
              opId: op.opId,
              seq: op.seq,
              channel: 'cell',
              status: 'PURGE_PENDING',
              statusUrl: opStatusUrl(cell, op.opId),
            },
          },
          202
        )
      }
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
    const body = parse(r2OpsInput, await readJson(c, 6 * 1024 * 1024))
    requireApiKeyOp(c, { channel: 'cell', kind: body.kind })
    if ('tenantId' in body.payload || 'bucketId' in body.payload) {
      throw new OfControlError(400, 'Scope fields are server-injected')
    }
    // Validate the cell payload before taking a connection so malformed
    // input fails with a 400 without touching the database.
    const cellPayload = r2CellPayload(body.kind, body.payload)
    const opId = randomUUID()
    const submitter = opSubmitter(c)
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      // Serialize with bucket deletion before evaluating the purge/mount
      // predicates; the lifecycle route holds the same bucket-name lock while
      // it clears pending work and enqueues STORAGE_PURGE.
      await client.query('select pg_advisory_xact_lock(hashtextextended($1,0))', ['r2:' + name])
      const inserted = await client.query(
        `with bucket as (select b.team_id,b.bucket_id from plane_r2_buckets b where bucket_name=$1 and cluster_id=$2 and not exists(select 1 from plane_r2_mounts m where m.bucket_id=b.bucket_id and (not initialized or detach_op is not null)) and not exists(select 1 from plane_cell_ops purge where purge.cell_id=$2 and purge.kind='STORAGE_PURGE' and purge.status='PENDING' and purge.resource_key=b.bucket_id and purge.payload->>'storage'='r2') for share)
         insert into plane_cell_ops (id,cell_id,worker_id,resource_key,kind,payload,expires_at,team_id,submitter_kind,submitter_id,submitter_label)
         select $3,$2,null,bucket.bucket_id,$4,$5::jsonb||jsonb_build_object('tenantId',bucket.team_id,'bucketId',bucket.bucket_id),coalesce(to_timestamp($6::double precision), now() + interval '1 hour'),bucket.team_id,$7,$8,$9 from bucket`,
        [
          name,
          cell,
          opId,
          body.kind,
          cellPayload,
          body.expiresAt ?? null,
          ...opSubmitterValues(submitter),
        ]
      )
      if (!inserted.rowCount) {
        const found = await client.query(
          `select exists (
             select 1 from plane_cell_ops purge where purge.cell_id=$2 and purge.kind='STORAGE_PURGE'
               and purge.status='PENDING' and purge.resource_key=b.bucket_id and purge.payload->>'storage'='r2'
           ) as purging
           from plane_r2_buckets b where b.bucket_name=$1 and b.cluster_id=$2`,
          [name, cell]
        )
        if (found.rows[0]?.purging) throw new OfControlError(409, 'R2 bucket deletion is pending')
        if (found.rowCount) throw new OfControlError(409, 'R2 proxy backend is not ready')
        throw new OfControlError(404, 'R2 bucket not found')
      }
      await client.query('commit')
    } catch (error) {
      await client.query('rollback')
      throw error
    } finally {
      client.release()
    }
    return c.json({ data: { opId, channel: 'cell', statusUrl: opStatusUrl(cell, opId) } }, 202)
  })

  app.get('/api/v1/cells/:cellId/r2/buckets/:bucketName/ops', async (c) => {
    const [bucket] = await rows(
      deps,
      'select bucket_id from plane_r2_buckets where bucket_name=$1 and cluster_id=$2',
      [parse(serviceName, c.req.param('bucketName')), c.req.param('cellId')]
    )
    if (!bucket) throw new OfControlError(404, 'R2 bucket not found')
    const list = await rows(
      deps,
      `select id, seq, worker_id, resource_key, kind, status, result, error, expires_at, created_at
         from plane_cell_ops
        where cell_id=$1 and resource_key=$2 and kind like 'R2\\_%'
        order by seq desc limit 101`,
      [c.req.param('cellId'), bucket.bucket_id]
    )
    const truncated = list.length > 100
    const page = truncated ? list.slice(0, 100) : list
    return c.json({ data: { ops: filterOpsForApiKey(c, 'cell', page).map(mapOp), truncated } })
  })
}
