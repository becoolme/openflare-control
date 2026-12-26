import type { Hono } from 'hono'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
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
  resourceId,
  rows,
  teamId,
  validationIssueDetail,
} from '../context.js'
import { filterOpsForApiKey, requireApiKeyOp } from '../apiKeys.js'
import { enqueueStoragePurge } from './storagePurge.js'
import { sqlFragment } from '../../sqlFragment.js'

/** Column list for namespace responses, aliased to the camelCase wire keys
 * the management API uses everywhere else. Shared by the list and create
 * reads so the two shapes cannot drift. */
const KV_NAMESPACE_COLUMNS = `namespace_id as "namespaceId", physical_id as "physicalId",
  team_id as "teamId", cluster_id as "clusterId", title,
  shared_storage as "sharedStorage", created_at as "createdAt"`

const KV_KINDS = [
  'KV_GET',
  'KV_PUT',
  'KV_DELETE',
  'KV_LIST',
  'KV_BULK_PUT',
  'KV_BULK_DELETE',
] as const

export const kvOpsInput = z
  .object({
    kind: z.enum(KV_KINDS),
    payload: z.record(z.string(), z.unknown()).default({}),
    expiresAt: opExpiresAt,
  })
  .strict()

const kvKey = z
  .string()
  .min(1)
  .refine((key) => key !== '.' && key !== '..' && Buffer.byteLength(key, 'utf8') <= 512)

const KV_PUT_OPTIONS = new Set([
  'key',
  'value',
  'expiration',
  'expirationTtl',
  'expiration_ttl',
  'metadata',
])

const kvPutEntryInput = z
  .object({
    key: kvKey,
    value: z.string(),
    expiration: z.number().optional(),
    expirationTtl: z.number().optional(),
    metadata: z.unknown().optional(),
  })
  .strict()

function kvPutEntry(input: unknown, label = 'entry'): Record<string, unknown> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new OfControlError(400, `${label}: must be an object`)
  }
  const raw = input as Record<string, unknown>
  for (const option of Object.keys(raw)) {
    // `base64: false` (the default in Cloudflare bulk files and accepted by
    // the CLI) is a no-op and is dropped; any other value asks for an
    // encoding the op channel does not support.
    if (option === 'base64') {
      if (raw.base64 === false) continue
      throw new OfControlError(
        400,
        `${label}: base64 encoding is not supported; use a UTF-8 text value`
      )
    }
    if (!KV_PUT_OPTIONS.has(option)) {
      throw new OfControlError(400, `${label}: unknown option ${JSON.stringify(option)}`)
    }
  }
  const normalized: Record<string, unknown> = { ...raw }
  delete normalized.base64
  if (Object.hasOwn(normalized, 'expiration_ttl')) {
    if (Object.hasOwn(normalized, 'expirationTtl')) {
      throw new OfControlError(400, `${label}: choose expirationTtl or expiration_ttl, not both`)
    }
    normalized.expirationTtl = normalized.expiration_ttl
    delete normalized.expiration_ttl
  }
  const rawExpiration = normalized.expiration
  const rawExpirationTtl = normalized.expirationTtl
  if (rawExpiration !== undefined && rawExpirationTtl !== undefined) {
    throw new OfControlError(400, `${label}: choose expiration or expirationTtl, not both`)
  }
  if (rawExpirationTtl !== undefined) {
    if (
      typeof rawExpirationTtl !== 'number' ||
      !Number.isSafeInteger(rawExpirationTtl) ||
      rawExpirationTtl < 60
    ) {
      throw new OfControlError(
        400,
        `${label}: expirationTtl must be a whole number of seconds, at least 60`
      )
    }
  }
  // The cell also enforces this floor when the op executes; rejecting here
  // gives the caller a synchronous 400 instead of a dead queued op.
  if (rawExpiration !== undefined) {
    if (
      typeof rawExpiration !== 'number' ||
      !Number.isSafeInteger(rawExpiration) ||
      rawExpiration <= 0 ||
      rawExpiration < Math.ceil((Date.now() + 60_000) / 1000)
    ) {
      throw new OfControlError(
        400,
        `${label}: expiration must be a whole Unix timestamp at least 60 seconds in the future`
      )
    }
  }
  const parsed = kvPutEntryInput.safeParse(normalized)
  if (!parsed.success) {
    throw new OfControlError(400, `${label}: ${validationIssueDetail(parsed.error.issues[0])}`)
  }
  const { value, ...options } = parsed.data
  return { ...options, valueBase64: Buffer.from(value, 'utf8').toString('base64') }
}

/**
 * Build the exact payload the cell's KV executor accepts. The cell
 * deserializes with `deny_unknown_fields`, so spreading the client payload
 * verbatim means any stray key fails the op with "malformed payload" — and
 * values cross the JSON op channel base64-encoded, which is a wire concern
 * that belongs at this boundary, not in the browser. The plane API speaks
 * plain text (`value`); the cell speaks `valueBase64`.
 */
function kvCellPayload(
  kind: (typeof KV_KINDS)[number],
  payload: Record<string, unknown>
): Record<string, unknown> {
  switch (kind) {
    case 'KV_GET':
    case 'KV_DELETE':
      return parse(z.object({ key: kvKey }), payload)
    case 'KV_PUT': {
      return kvPutEntry(payload)
    }
    case 'KV_LIST': {
      // The cell accepts `limit` only in 1..=1000 and prefixes of at most
      // 512 bytes (the key bound); forwarding anything else enqueues a dead
      // async op instead of answering the caller. Validate at this boundary
      // so the caller gets a field-level 400 synchronously. The cursor is a
      // cell-issued opaque token, so it gets a generous bound instead of the
      // key bound — a token the cell itself issued must always round-trip.
      const list = parse(
        z.object({
          prefix: z
            .string()
            .refine((v) => Buffer.byteLength(v, 'utf8') <= 512, 'prefix exceeds 512 bytes')
            .optional(),
          cursor: z
            .string()
            .refine((v) => Buffer.byteLength(v, 'utf8') <= 4096, 'cursor exceeds 4096 bytes')
            .optional(),
          limit: z.number().int().min(1).max(1000).optional(),
        }),
        payload
      )
      const out: Record<string, unknown> = {}
      if (list.prefix !== undefined) out.prefix = list.prefix
      if (list.cursor !== undefined) out.cursor = list.cursor
      if (list.limit !== undefined) out.limit = list.limit
      return out
    }
    case 'KV_BULK_DELETE': {
      return parse(z.object({ keys: z.array(kvKey).min(1).max(1000) }), payload)
    }
    case 'KV_BULK_PUT': {
      if (
        !Array.isArray(payload.entries) ||
        !payload.entries.length ||
        payload.entries.length > 1000
      ) {
        throw new OfControlError(400, 'entries must contain 1–1000 entries')
      }
      return {
        entries: payload.entries.map((entry, index) => kvPutEntry(entry, `entries[${index}]`)),
      }
    }
  }
}

export const createKvNamespaceInput = z
  .object({
    teamId,
    title: z.string().min(1).max(63),
  })
  .strict()

export function registerKvService(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/cells/:cellId/kv/namespaces', async (c) => {
    const team = c.req.query('teamId')
    const list = await rows(
      deps,
      `select ${KV_NAMESPACE_COLUMNS}
         from plane_kv_namespaces
        where cluster_id=$1 and ($2::text is null or team_id=$2)
        order by team_id, title`,
      [c.req.param('cellId'), team ?? null]
    )
    return c.json({ data: { namespaces: list } })
  })

  app.post('/api/v1/cells/:cellId/kv/namespaces', async (c) => {
    const cell = c.req.param('cellId')
    const body = parse(createKvNamespaceInput, await readJson(c))
    const namespaceId = generatedId(randomUUID())
    const physicalId = `ofkv_${namespaceId}`
    await requireTeam(deps, body.teamId)
    const client = await deps.pool.connect()
    let namespace: Record<string, unknown> | undefined
    try {
      await client.query('begin')
      await client.query(
        `insert into plane_kv_namespaces (namespace_id, physical_id, team_id, cluster_id, title, shared_storage)
         values ($1,$2,$3,$4,$5,true) on conflict do nothing`,
        [namespaceId, physicalId, body.teamId, cell, body.title]
      )
      const found = await client.query(
        `select ${sqlFragment(KV_NAMESPACE_COLUMNS)}
           from plane_kv_namespaces where team_id=$1 and cluster_id=$2 and title=$3`,
        [body.teamId, cell, body.title]
      )
      namespace = found.rows[0] as Record<string, unknown> | undefined
      if (!namespace) throw new OfControlError(409, 'KV namespace id collision; retry create')
      // An idempotent create for a title already being deleted must wait for
      // the lifecycle critical section, then refuse to re-present that retiring
      // row as a usable new namespace.
      await client.query('select pg_advisory_xact_lock(hashtextextended($1,0))', [
        'kv:' + String(namespace.namespaceId),
      ])
      const purging = await client.query(
        `select 1 from plane_cell_ops
          where cell_id=$1 and kind='STORAGE_PURGE' and status='PENDING'
            and resource_key=$2 and payload->>'storage'='kv' limit 1`,
        [cell, namespace.physicalId]
      )
      if (purging.rowCount) throw new OfControlError(409, 'KV namespace deletion is pending')
      await client.query('commit')
    } catch (error) {
      await client.query('rollback')
      throw error
    } finally {
      client.release()
    }
    return c.json({ data: { namespace } }, 201)
  })

  app.delete('/api/v1/cells/:cellId/kv/namespaces/:namespaceId', async (c) => {
    const cell = c.req.param('cellId')
    const id = parse(resourceId, c.req.param('namespaceId'))
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      await client.query('select pg_advisory_xact_lock(hashtextextended($1,0))', ['kv:' + id])
      // Activation and deletion serialize on the cell before locking catalog rows.
      await client.query('select 1 from plane_cells where cluster_id=$1 for update', [cell])
      const namespace = (
        await client.query(
          'select physical_id,team_id,shared_storage from plane_kv_namespaces where namespace_id=$1 and cluster_id=$2 for update',
          [id, cell]
        )
      ).rows[0]
      if (!namespace) throw new OfControlError(404, 'KV namespace not found')
      const serving = await client.query(
        `select 1 from plane_workers w join plane_versions v
        on v.worker_id=w.id and v.version_id=w.active_version_id
        where w.cluster_id=$1 and v.kv_binding_routes ? $2 limit 1`,
        [cell, id]
      )
      if (serving.rowCount)
        throw new OfControlError(409, 'A selected Worker version references this KV namespace')
      if (!namespace.shared_storage) {
        // Legacy rows can represent two distinct pre-unification keyspaces
        // (the logical worker id and the physical browser id). STORAGE_PURGE
        // can attest only the physical identity, so deleting the catalog row
        // would still orphan the other keyspace. Fail closed rather than
        // pretending this is a complete deletion.
        throw new OfControlError(
          409,
          'KV namespace uses legacy split storage and cannot be purged safely'
        )
      }
      const op = await enqueueStoragePurge(
        cell,
        {
          kind: 'kv',
          id: String(namespace.physical_id),
          tenantId: String(namespace.team_id),
        },
        client,
        async () => {
          await client.query(
            `insert into plane_retired_kv_namespaces(namespace_id,cluster_id,team_id)
             values($1,$2,$3) on conflict (namespace_id) do nothing`,
            [id, cell, namespace.team_id]
          )
          // Cancel data operations not yet executed before enqueueing the
          // purge. The purge kind is exempt so a repeated delete can never
          // cancel the lifecycle op it is meant to reuse.
          await client.query(
            "delete from plane_cell_ops where cell_id=$1 and resource_key=$2 and kind<>'STORAGE_PURGE'",
            [cell, namespace.physical_id]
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
    } catch (error) {
      await client.query('rollback')
      throw error
    } finally {
      client.release()
    }
  })

  app.post('/api/v1/cells/:cellId/kv/namespaces/:namespaceId/ops', async (c) => {
    const cell = c.req.param('cellId')
    const id = parse(resourceId, c.req.param('namespaceId'))
    const body = parse(kvOpsInput, await readJson(c))
    requireApiKeyOp(c, { channel: 'cell', kind: body.kind })
    if ('tenantId' in body.payload || 'namespaceId' in body.payload) {
      throw new OfControlError(400, 'Scope fields are server-injected')
    }
    // Validate the cell payload before taking a connection so malformed
    // input fails with a 400 without touching the database.
    const cellPayload = kvCellPayload(body.kind, body.payload)
    const opId = randomUUID()
    const submitter = opSubmitter(c)
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      // Deletion holds this namespace lock while it retires pending work and
      // inserts STORAGE_PURGE. Taking it before the admission read makes the
      // pending-purge predicate observe that committed lifecycle operation;
      // a bare FOR SHARE snapshot can otherwise predate the delete commit.
      await client.query('select pg_advisory_xact_lock(hashtextextended($1,0))', ['kv:' + id])
      const inserted = await client.query(
        `with ns as (select team_id,physical_id from plane_kv_namespaces where namespace_id=$1 and cluster_id=$2
           and not exists (select 1 from plane_cell_ops purge where purge.cell_id=$2 and purge.kind='STORAGE_PURGE'
             and purge.status='PENDING' and purge.resource_key=plane_kv_namespaces.physical_id and purge.payload->>'storage'='kv')
           for share)
         insert into plane_cell_ops (id,cell_id,worker_id,resource_key,kind,payload,expires_at,team_id,submitter_kind,submitter_id,submitter_label)
         select $3,$2,null,ns.physical_id,$4,$5::jsonb||jsonb_build_object('tenantId',ns.team_id,'namespaceId',ns.physical_id),coalesce(to_timestamp($6::double precision), now() + interval '1 hour'),ns.team_id,$7,$8,$9 from ns`,
        [
          id,
          cell,
          opId,
          body.kind,
          cellPayload,
          body.expiresAt ?? null,
          ...opSubmitterValues(submitter),
        ]
      )
      if (!inserted.rowCount) {
        const existing = await client.query(
          `select 1 from plane_kv_namespaces ns
            where ns.namespace_id=$1 and ns.cluster_id=$2 and exists (
              select 1 from plane_cell_ops purge where purge.cell_id=$2 and purge.kind='STORAGE_PURGE'
                and purge.status='PENDING' and purge.resource_key=ns.physical_id
                and purge.payload->>'storage'='kv')`,
          [id, cell]
        )
        if (existing.rowCount) throw new OfControlError(409, 'KV namespace deletion is pending')
        throw new OfControlError(404, 'KV namespace not found')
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

  app.get('/api/v1/cells/:cellId/kv/namespaces/:namespaceId/ops', async (c) => {
    const [ns] = await rows(
      deps,
      'select physical_id from plane_kv_namespaces where namespace_id=$1 and cluster_id=$2',
      [parse(resourceId, c.req.param('namespaceId')), c.req.param('cellId')]
    )
    if (!ns) throw new OfControlError(404, 'KV namespace not found')
    const list = await rows(
      deps,
      `select id, seq, worker_id, resource_key, kind, status, result, error, expires_at, created_at
         from plane_cell_ops
        where cell_id=$1 and resource_key=$2 and kind like 'KV\\_%'
        order by seq desc limit 101`,
      [c.req.param('cellId'), ns.physical_id]
    )
    const truncated = list.length > 100
    const page = truncated ? list.slice(0, 100) : list
    return c.json({ data: { ops: filterOpsForApiKey(c, 'cell', page).map(mapOp), truncated } })
  })
}
