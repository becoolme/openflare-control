import type { Hono } from 'hono'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import {
  type AdminDeps,
  databaseId,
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
  teamId,
  withAdvisoryLocks,
} from '../context.js'
import { filterOpsForApiKey } from '../apiKeys.js'
import { d1NameConflictError, d1NameLockKey } from '../../d1Names.js'
import { enqueueOfSqlDrop } from './ofSqlDrop.js'
import { cellCapabilityMissingError } from '../../capabilityMissing.js'
import {
  D1_TRANSFER_ARTIFACT_ID_SHAPE,
  D1_TRANSFER_SHA256_HEADER,
  D1_TRANSFER_BYTES_HEADER,
  DEFAULT_D1_TRANSFER_MAX_BYTES,
  D1TransferQuota,
  mintD1TransferArtifactId,
} from '../../d1TransferArtifacts.js'
import {
  D1_CSV_MAX_IDENTIFIER_CHARS,
  D1_CSV_MAX_NULL_MARKER_CHARS,
  D1CsvImportError,
  createD1CsvSqlStream,
  validD1CsvIdentifier,
} from '../../d1CsvImport.js'
import { orderD1MigrationRows } from './d1MigrationOrder.js'
import { assertNoPendingD1Work, d1QueryOpId, withD1OpTransaction } from './d1Ops.js'
import { d1SessionConstraint } from '../../d1Session.js'
import { mutateCellAndPublish } from '../../publish.js'
import { DO_EXPORT_OP_KIND, DO_EXPORT_TTL_MS } from '../../doExport.js'

// Submission order is significant: reordering the same migrations is a different op.
function migrationSetDigest(
  databaseId: string,
  migrations: readonly { name: string; sql: string }[]
): string {
  const hash = createHash('sha256').update(databaseId)
  for (const migration of migrations) {
    hash
      .update('\0')
      .update(migration.name)
      .update('\0')
      .update(createHash('sha256').update(migration.sql).digest('hex'))
  }
  return hash.digest('hex')
}

function migrationsPayload(value: unknown): { name: string; sql: string }[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return []
  const migrations = (value as { migrations?: unknown }).migrations
  if (!Array.isArray(migrations)) return []
  return migrations.flatMap((migration) => {
    if (!migration || typeof migration !== 'object' || Array.isArray(migration)) return []
    const name = (migration as { name?: unknown }).name
    const sql = (migration as { sql?: unknown }).sql
    return typeof name === 'string' && typeof sql === 'string' ? [{ name, sql }] : []
  })
}

const isoString = (value: unknown): string | null => {
  if (value == null) return null
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString()
}

// Client clock drift allowance for the time-travel target: the target is a
// past commit timestamp, so anything meaningfully ahead of now is nonsense.
const TIME_TRAVEL_FUTURE_SKEW_MS = 5 * 60 * 1000

const d1DatabaseName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/)

export const createD1DatabaseInput = z.object({ teamId, name: d1DatabaseName }).strict()

export const updateD1DatabaseInput = z.object({ name: d1DatabaseName }).strict()

export const d1QueryInput = z
  .object({
    sql: z
      .string()
      .min(1)
      .max(100 * 1024),
    params: z.array(z.unknown()).max(100).optional(),
    /** D1 session constraint or bookmark: `first-primary`,
     *  `first-unconstrained`, or a bookmark returned by an earlier query op.
     *  Reads pinned to a bookmark are served at or after that commit
     *  (read-your-writes); `first-primary` routes to the writer. */
    session: d1SessionConstraint.optional(),
    expiresAt: opExpiresAt,
    /** Client idempotency key: a retried POST with the same key (lost
     *  response, console wait timed out while the op is still PENDING)
     *  replays the original op instead of executing the statement twice.
     *  The same key with a different payload is refused. */
    idempotencyKey: z.string().min(1).max(256).optional(),
  })
  .strict()

export const d1CsvImportQuery = z
  .object({
    table: z.string().min(1).max(D1_CSV_MAX_IDENTIFIER_CHARS),
    nullValue: z.string().max(D1_CSV_MAX_NULL_MARKER_CHARS).optional(),
  })
  .strict()

/** Body of `POST .../d1/databases/{databaseId}/migrations`. */
export const d1MigrationsInput = z
  .object({
    migrations: z
      .array(
        z.object({ name: z.string().min(1).max(200), sql: z.string().min(1).max(262_144) }).strict()
      )
      .min(1)
      .max(512),
    expiresAt: opExpiresAt,
  })
  .strict()

/** Body of `POST .../d1/databases/{databaseId}/promote`. */
export const d1PromoteInput = z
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
    expiresAt: opExpiresAt,
  })
  .strict()

/** Body of `POST .../d1/databases/{databaseId}/time-travel`. */
export const d1TimeTravelInput = z
  .object({
    // Time travel targets a commit in the past: a timestamp outside the
    // ECMAScript Date range would crash every console rendering the op
    // history (`new Date(ms).toISOString()` throws), and one far in the
    // future is meaningless. The static cap keeps the payload renderable
    // even if the skew rule is ever loosened; the skew rule tolerates
    // client clock drift while rejecting poisoned far-future targets
    // before they are stored verbatim in the op payload.
    atMs: z
      .number()
      .int()
      .min(1)
      .max(8640000000000000)
      .refine((ms) => ms <= Date.now() + TIME_TRAVEL_FUTURE_SKEW_MS, {
        message: 'atMs must not be in the future',
      })
      .optional(),
    bookmark: z.string().min(1).max(512).optional(),
    dryRun: z.boolean().optional(),
    expiresAt: opExpiresAt,
  })
  .strict()

/** Body of `POST .../d1/databases/{databaseId}/export`. */
export const d1ExportInput = z
  .object({
    mode: z.enum(['full', 'schema', 'data']).optional(),
    tables: z.array(z.string().min(1).max(256)).min(1).max(256).optional(),
    expiresAt: opExpiresAt,
  })
  .strict()

/** Body of `POST .../d1/databases/{databaseId}/import`. */
export const d1ImportInput = z
  .object({
    assetId: z.string().regex(D1_TRANSFER_ARTIFACT_ID_SHAPE),
    expiresAt: opExpiresAt,
  })
  .strict()

export const d1InsightsSettingsInput = z.object({ enabled: z.boolean() }).strict()

export const d1InsightsQuery = z
  .object({
    window: z.enum(['1h', '24h', '7d']).default('24h'),
    sort: z.enum(['duration', 'rows_read', 'count', 'rows_written']).default('duration'),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    source: z.enum(['worker', 'console', 'migration', 'internal', 'unknown']).optional(),
  })
  .strict()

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
    const body = parse(createD1DatabaseInput, await readJson(c))
    await requireTeam(deps, body.teamId)
    return withAdvisoryLocks(
      deps,
      [d1NameLockKey(body.teamId, cell, body.name)],
      async (lockClient) => {
        await lockClient.query('begin')
        try {
          const [existing] = await rows(
            lockClient,
            `select * from plane_d1_databases
              where team_id=$1 and cluster_id=$2 and name=$3`,
            [body.teamId, cell, body.name]
          )
          if (existing) {
            await lockClient.query('commit')
            return c.json({ data: { database: existing } }, 200)
          }
          const [reserved] = await rows(
            lockClient,
            `select takeover_id from plane_d1_takeovers
              where team_id=$1 and target_cell_id=$2 and database_name=$3
                and state in ('PENDING','RUNNING')
              limit 1`,
            [body.teamId, cell, body.name]
          )
          if (reserved) {
            throw d1NameConflictError(
              `D1 database name ${body.name} is reserved by active takeover ${String(
                reserved.takeover_id
              )} on this cell`
            )
          }
          // Random per-incarnation ids: delete + re-create must not reopen a
          // dropped physical database while its purge is still converging.
          const id = generatedId(
            `${cell}:${body.teamId}:d1:${body.name}:${randomBytes(8).toString('hex')}`
          )
          const inserted = await lockClient.query(
            `insert into plane_d1_databases (database_id, team_id, cluster_id, name)
             values ($1,$2,$3,$4)
             on conflict (team_id, cluster_id, name) do nothing
             returning *`,
            [id, body.teamId, cell, body.name]
          )
          if (inserted.rows.length > 0) {
            await lockClient.query('commit')
            return c.json({ data: { database: inserted.rows[0] } }, 201)
          }
          const [raced] = await rows(
            lockClient,
            `select * from plane_d1_databases
              where team_id=$1 and cluster_id=$2 and name=$3`,
            [body.teamId, cell, body.name]
          )
          if (!raced) throw new OfControlError(409, 'D1 database id collision; retry create')
          await lockClient.query('commit')
          return c.json({ data: { database: raced } }, 200)
        } catch (error) {
          await lockClient.query('rollback').catch(() => undefined)
          throw error
        }
      }
    )
  })

  app.get('/api/v1/cells/:cellId/d1/databases/:databaseId', async (c) => {
    const [database] = await rows(
      deps,
      'select * from plane_d1_databases where database_id=$1 and cluster_id=$2',
      [parse(databaseId, c.req.param('databaseId')), c.req.param('cellId')]
    )
    if (!database) throw new OfControlError(404, 'D1 database not found')
    return c.json({ data: { database } })
  })

  // Rename is a catalog-only update: Workers bind by database_id and the
  // cell addresses storage by id, so no cell op or republication is needed.
  // The advisory lock is the same one delete and version creation take, so
  // a rename cannot slip between a purge enqueue and its catalog retire.
  app.patch('/api/v1/cells/:cellId/d1/databases/:databaseId', async (c) => {
    const cell = c.req.param('cellId')
    const id = parse(databaseId, c.req.param('databaseId'))
    const body = parse(updateD1DatabaseInput, await readJson(c))
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const [pre] = await rows(
        deps,
        `select team_id, name from plane_d1_databases
          where database_id=$1 and cluster_id=$2`,
        [id, cell]
      )
      if (!pre) throw new OfControlError(404, 'D1 database not found')
      const oldKey = d1NameLockKey(String(pre.team_id), cell, String(pre.name))
      const newKey = d1NameLockKey(String(pre.team_id), cell, body.name)
      const outcome = await withAdvisoryLocks(
        deps,
        [`d1:${id}`, oldKey, newKey],
        async (lockClient) => {
          await lockClient.query('begin')
          try {
            const [database] = await rows(
              lockClient,
              'select * from plane_d1_databases where database_id=$1 and cluster_id=$2 for update',
              [id, cell]
            )
            if (!database) throw new OfControlError(404, 'D1 database not found')
            if (
              String(database.team_id) !== String(pre.team_id) ||
              String(database.name) !== String(pre.name)
            ) {
              await lockClient.query('rollback')
              return { retry: true as const }
            }
            const [deleting] = await rows(
              lockClient,
              `select 1 from plane_cell_ops
                where cell_id=$1 and kind='DROP' and status='PENDING' and resource_key=$2
                  and payload->>'kind'='d1'
                limit 1`,
              [cell, id]
            )
            if (deleting) throw new OfControlError(409, 'D1 database deletion is pending')
            if (database.name === body.name) {
              await lockClient.query('commit')
              return { retry: false as const, database }
            }
            const [takeover] = await rows(
              lockClient,
              `select takeover_id from plane_d1_takeovers
                where database_id=$1 and state in ('PENDING','RUNNING') limit 1`,
              [id]
            )
            if (takeover) {
              throw new OfControlError(
                409,
                `D1 database has an active takeover: ${String(takeover.takeover_id)}`,
                'OF_D1_TAKEOVER_ACTIVE'
              )
            }
            const [collision] = await rows(
              lockClient,
              `select 1 from plane_d1_databases
                where team_id=$1 and cluster_id=$2 and name=$3 and database_id<>$4 limit 1`,
              [database.team_id, cell, body.name, id]
            )
            if (collision)
              throw new OfControlError(409, 'D1 database name already exists in this team')
            const [reserved] = await rows(
              lockClient,
              `select takeover_id from plane_d1_takeovers
                where team_id=$1 and target_cell_id=$2 and database_name=$3
                  and state in ('PENDING','RUNNING') and database_id<>$4
                limit 1`,
              [database.team_id, cell, body.name, id]
            )
            if (reserved) {
              throw d1NameConflictError(
                `D1 database name ${body.name} is reserved by active takeover ${String(
                  reserved.takeover_id
                )} on this cell`
              )
            }
            try {
              const [updated] = await rows(
                lockClient,
                `update plane_d1_databases set name=$3
                  where database_id=$1 and cluster_id=$2 returning *`,
                [id, cell, body.name]
              )
              await lockClient.query('commit')
              return { retry: false as const, database: updated }
            } catch (error) {
              // A concurrent create/rename can win the (team, cell, name)
              // unique index between the check above and the update.
              if ((error as { code?: string }).code === '23505')
                throw new OfControlError(409, 'D1 database name already exists in this team')
              throw error
            }
          } catch (error) {
            await lockClient.query('rollback').catch(() => undefined)
            throw error
          }
        }
      )
      if (outcome.retry) continue
      return c.json({ data: { database: outcome.database } })
    }
    throw new OfControlError(
      503,
      'D1 database changed repeatedly while renaming; retry shortly',
      'OF_RESOURCE_BUSY'
    )
  })

  app.delete('/api/v1/cells/:cellId/d1/databases/:databaseId', async (c) => {
    const cell = c.req.param('cellId')
    const id = parse(databaseId, c.req.param('databaseId'))
    return withAdvisoryLocks(deps, [`d1:${id}`], async (lockClient) => {
      const op = await withD1OpTransaction(
        deps,
        cell,
        id,
        async (tx, database) => {
          const [referenced] = await rows(
            tx,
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
          if (referenced) throw new OfControlError(409, 'D1 database is referenced by a version')
          const [takeover] = await rows(
            tx,
            `select takeover_id from plane_d1_takeovers
              where database_id=$1 and state in ('PENDING','RUNNING') limit 1`,
            [id]
          )
          if (takeover) {
            throw new OfControlError(
              409,
              `D1 database has an active takeover: ${String(takeover.takeover_id)}`,
              'OF_D1_TAKEOVER_ACTIVE'
            )
          }
          return enqueueOfSqlDrop(
            deps,
            cell,
            {
              kind: 'd1',
              id,
              tenantId: String(database.team_id),
            },
            tx,
            () => assertNoPendingD1Work(tx, cell, id),
            opSubmitter(c)
          )
        },
        lockClient
      )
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
    })
  })

  app.put('/api/v1/cells/:cellId/d1/databases/:databaseId/insights/settings', async (c) => {
    const cell = c.req.param('cellId')
    const id = parse(databaseId, c.req.param('databaseId'))
    const body = parse(d1InsightsSettingsInput, await readJson(c))
    const { revision } = await mutateCellAndPublish(
      deps,
      { cellId: cell, cause: 'CONFIG' },
      async (client) => {
        const updated = await client.query(
          `update plane_d1_databases set query_insights=$3
            where database_id=$1 and cluster_id=$2 returning database_id`,
          [id, cell, body.enabled]
        )
        if (updated.rowCount === 0) throw new OfControlError(404, 'D1 database not found')
        return true
      }
    )
    return c.json({
      data: {
        enabled: body.enabled,
        revision,
        propagation: revision === null ? 'unpublished-signing-unavailable' : 'signed-desired',
        note: body.enabled
          ? 'shape capture starts after the cell applies the new desired revision; existing past traffic is never retroactively captured'
          : 'renewal stops after the cell applies the new desired revision; runtime capture expires within minutes',
      },
    })
  })

  app.get('/api/v1/cells/:cellId/d1/databases/:databaseId/insights', async (c) => {
    const cell = c.req.param('cellId')
    const id = parse(databaseId, c.req.param('databaseId'))
    const query = parse(d1InsightsQuery, c.req.query())
    const [database] = await rows(
      deps,
      'select query_insights from plane_d1_databases where database_id=$1 and cluster_id=$2',
      [id, cell]
    )
    if (!database) throw new OfControlError(404, 'D1 database not found')
    const windowMs = { '1h': 3_600_000, '24h': 86_400_000, '7d': 604_800_000 }[query.window]
    const since = Date.now() - windowMs
    const sortSql = {
      duration: 'total_seconds',
      rows_read: 'rows_read',
      count: 'count',
      rows_written: 'rows_written',
    }[query.sort]
    const list = await rows(
      deps,
      `select b.query_hash, b.source, s.shape,
              sum(b.count)::bigint as count, sum(b.errors)::bigint as errors,
              sum(b.rows_read)::bigint as rows_read, sum(b.rows_written)::bigint as rows_written,
              sum(b.total_seconds)::double precision as total_seconds,
              max(b.max_seconds)::double precision as max_seconds,
              max(b.last_seen_ms)::bigint as last_seen_ms,
              bool_or(not b.complete) as partial,
              jsonb_agg(b.latency_buckets) as latency_bucket_sets
         from plane_d1_query_shape_buckets b
         join plane_d1_query_shapes s on s.database_id=b.database_id and s.query_hash=b.query_hash
        where b.cell_id=$1 and b.database_id=$2 and b.bucket_start_ms >= $3
          and ($4::text is null or b.source=$4)
        group by b.query_hash,b.source,s.shape
        order by ${sortSql} desc, b.query_hash asc
        limit $5`,
      [cell, id, since, query.source ?? null, query.limit]
    )
    const [freshness] = await rows(
      deps,
      `select max(updated_at) as last_ingested_at
         from plane_d1_query_shape_buckets
        where cell_id=$1 and database_id=$2 and bucket_start_ms >= $3`,
      [cell, id, since]
    )
    // dropped_shapes is a bucket-level value replicated onto every shape row
    // of its bucket at ingestion, so it must be aggregated once per distinct
    // bucket — never summed across shape rows, which would multiply it by the
    // bucket's shape count. Dropped statements carry no source attribution
    // (they were dropped before shaping), so this is intentionally not
    // source-filtered.
    const [dropped] = await rows(
      deps,
      `select coalesce(sum(dropped),0)::bigint as dropped_statements
         from (
           select max(dropped_shapes) as dropped
             from plane_d1_query_shape_buckets
            where cell_id=$1 and database_id=$2 and bucket_start_ms >= $3
            group by bucket_start_ms
         ) per_bucket`,
      [cell, id, since]
    )
    const droppedStatements = Number(dropped?.dropped_statements ?? 0)
    const insights = list.map((row) => {
      const totals = new Map<number, number>()
      for (const setValue of row.latency_bucket_sets as unknown[]) {
        if (!Array.isArray(setValue)) continue
        for (const entry of setValue) {
          if (!entry || typeof entry !== 'object') continue
          const le = Number((entry as { le?: unknown }).le)
          const count = Number((entry as { count?: unknown }).count)
          if (Number.isFinite(le) && Number.isFinite(count)) {
            totals.set(le, (totals.get(le) ?? 0) + count)
          }
        }
      }
      const count = Number(row.count)
      const errors = Number(row.errors)
      const successCount = Math.max(0, count - errors)
      const target = Math.ceil(successCount * 0.99)
      let p99Ms: number | null = null
      if (target > 0) {
        for (const le of [...totals.keys()].sort((a, b) => a - b)) {
          if ((totals.get(le) ?? 0) >= target) {
            // Histogram bucket edges are upper bounds. Never display the
            // approximation as later than the exact observed maximum.
            p99Ms = Math.min(le * 1000, Number(row.max_seconds) * 1000)
            break
          }
        }
      }
      const totalSeconds = Number(row.total_seconds)
      return {
        queryHash: String(row.query_hash),
        source: String(row.source),
        shape: String(row.shape),
        count,
        errors,
        rowsRead: Number(row.rows_read),
        rowsWritten: Number(row.rows_written),
        avgRowsRead: count > 0 ? Number(row.rows_read) / count : 0,
        avgRowsWritten: count > 0 ? Number(row.rows_written) / count : 0,
        totalDurationMs: totalSeconds * 1000,
        // Error observations carry no latency sample (the statement did not
        // complete), so the mean is over completed statements only. Null is
        // the honest "no successful samples" value, never a fabricated zero.
        avgDurationMs: successCount > 0 ? (totalSeconds * 1000) / successCount : null,
        p99Ms,
        p99Approximate: true,
        maxDurationMs: Number(row.max_seconds) * 1000,
        lastSeenMs: Number(row.last_seen_ms),
      }
    })
    return c.json({
      data: {
        enabled: database.query_insights === true,
        window: query.window,
        sort: query.sort,
        approximate: droppedStatements > 0,
        partial: list.some((row) => row.partial === true),
        droppedStatements,
        lastIngestedAt: freshness?.last_ingested_at ?? null,
        queries: insights,
      },
    })
  })

  app.post('/api/v1/cells/:cellId/d1/databases/:databaseId/query', async (c) => {
    const id = c.req.param('databaseId')
    parse(databaseId, id)
    await requireDatabase(deps, c.req.param('cellId'), id)
    const body = parse(d1QueryInput, await readJson(c))
    const cellId = c.req.param('cellId')
    const payload = {
      sql: body.sql,
      ...(body.params ? { params: body.params } : {}),
      ...(body.session ? { session: body.session } : {}),
    }
    // Idempotency: sibling EXECUTEs are exempt from the pending-work fence,
    // so a console retry after a PENDING timeout would enqueue a second
    // copy of a non-idempotent write. A client key derives the op id
    // deterministically (the transaction's database row lock serializes
    // racing retries); the replay returns the existing op and enqueues
    // nothing. The original expiry stands on replay.
    const opId = body.idempotencyKey ? d1QueryOpId(cellId, id, body.idempotencyKey) : randomUUID()
    await withD1OpTransaction(deps, cellId, id, async (client, database) => {
      // Canonical payload for replay comparison: a retry that omits
      // `params` and one that sends an empty array are the same statement.
      const canonical = (value: unknown): unknown => {
        const p = (value ?? {}) as { sql?: unknown; params?: unknown; session?: unknown }
        return { sql: p.sql, params: p.params ?? [], session: p.session ?? null }
      }
      const replayMatches = async (): Promise<boolean> => {
        const existing = (
          await client.query(
            `select cell_id, database_id, kind, payload from plane_d1_ops where id=$1`,
            [opId]
          )
        ).rows[0] as
          { cell_id: string; database_id: string; kind: string; payload: unknown } | undefined
        if (!existing) return false
        if (
          existing.cell_id !== cellId ||
          existing.database_id !== id ||
          existing.kind !== 'EXECUTE' ||
          !isDeepStrictEqual(canonical(existing.payload), canonical(payload))
        ) {
          throw new OfControlError(409, 'Idempotency-Key reused with a different payload')
        }
        return true
      }
      if (body.idempotencyKey && (await replayMatches())) return
      // A query must not run against a database whose restore, promote,
      // import or time-travel is still pending — the result would describe a
      // database the structural op is about to replace. Sibling EXECUTE ops
      // are exempt: concurrent queries are the normal case on this path.
      await assertNoPendingD1Work(client, cellId, id, {
        exceptKinds: ['EXECUTE'],
      })
      const inserted = await client.query(
        `insert into plane_d1_ops (id, cell_id, database_id, kind, payload, expires_at, team_id, submitter_kind, submitter_id, submitter_label)
         values ($1,$2,$3,'EXECUTE',$4,coalesce(to_timestamp($5::double precision), now() + interval '1 hour'),$6,$7,$8,$9)
         on conflict (id) do nothing
         returning id`,
        [
          opId,
          cellId,
          id,
          payload,
          body.expiresAt ?? null,
          database.team_id,
          ...opSubmitterValues(opSubmitter(c)),
        ]
      )
      // The database row lock makes the replay lookup above authoritative;
      // this only fires if a row with the deterministic id appeared anyway.
      if (body.idempotencyKey && inserted.rows.length === 0) await replayMatches()
    })
    return c.json({ data: { opId, channel: 'd1', statusUrl: opStatusUrl(cellId, opId) } }, 202)
  })

  app.post('/api/v1/cells/:cellId/d1/databases/:databaseId/migrations', async (c) => {
    const id = c.req.param('databaseId')
    parse(databaseId, id)
    const cellId = c.req.param('cellId')
    const body = parse(d1MigrationsInput, await readJson(c))
    const names = new Set<string>()
    for (const migration of body.migrations) {
      if (names.has(migration.name)) {
        throw new OfControlError(400, `duplicate migration name '${migration.name}'`)
      }
      names.add(migration.name)
    }

    let outcome:
      | { type: 'noop'; alreadyApplied: string[] }
      | {
          type: 'op'
          opId: string
          seq: number
          reused: boolean
          alreadyApplied: string[]
        }
      | undefined
    await withD1OpTransaction(deps, cellId, id, async (client, database) => {
      const requestedNames = body.migrations.map((migration) => migration.name)
      const appliedRows = await client.query(
        `select name from plane_d1_migrations
          where database_id=$1 and name = any($2::text[])`,
        [id, requestedNames]
      )
      const applied = new Set(appliedRows.rows.map((row) => String(row.name)))
      const alreadyApplied = body.migrations
        .filter((migration) => applied.has(migration.name))
        .map((migration) => migration.name)
      const pending = body.migrations.filter((migration) => !applied.has(migration.name))
      if (pending.length === 0) {
        // Nothing is enqueued, so other pending work on the database is not a conflict.
        outcome = { type: 'noop', alreadyApplied }
        return
      }
      const digest = migrationSetDigest(id, pending)
      const inflight = await client.query(
        `select id, seq, payload from plane_d1_ops
          where cell_id=$1 and database_id=$2 and kind='MIGRATIONS_APPLY'
            and status='PENDING'
            and (expires_at is null or expires_at > now())
          order by seq limit 1`,
        [cellId, id]
      )
      const existing = inflight.rows[0]
      if (existing) {
        const same = migrationSetDigest(id, migrationsPayload(existing.payload)) === digest
        if (!same) {
          throw new OfControlError(
            409,
            'another migration set is already being applied to this database'
          )
        }
        await assertNoPendingD1Work(client, cellId, id, {
          exceptLegacyOpId: String(existing.id),
        })
        outcome = {
          type: 'op',
          opId: String(existing.id),
          seq: Number(existing.seq),
          reused: true,
          alreadyApplied,
        }
        return
      }
      await assertNoPendingD1Work(client, cellId, id)
      const opId = randomUUID()
      const inserted = await client.query(
        `insert into plane_d1_ops (id, cell_id, database_id, kind, payload, expires_at, team_id, submitter_kind, submitter_id, submitter_label)
         values ($1,$2,$3,'MIGRATIONS_APPLY',$4,coalesce(to_timestamp($5::double precision), now() + interval '1 hour'),$6,$7,$8,$9)
         returning seq`,
        [
          opId,
          cellId,
          id,
          { migrations: pending },
          body.expiresAt ?? null,
          database.team_id,
          ...opSubmitterValues(opSubmitter(c)),
        ]
      )
      outcome = {
        type: 'op',
        opId,
        seq: Number(inserted.rows[0]!.seq),
        reused: false,
        alreadyApplied,
      }
    })

    if (outcome?.type === 'noop') {
      return c.json(
        { data: { status: 'NOOP', applied: [], alreadyApplied: outcome.alreadyApplied } },
        200
      )
    }
    if (!outcome) throw new OfControlError(500, 'D1 migration dispatch missing')
    return c.json(
      {
        data: {
          opId: outcome.opId,
          seq: outcome.seq,
          channel: 'd1',
          statusUrl: opStatusUrl(cellId, outcome.opId),
          status: 'PENDING',
          reused: outcome.reused,
          alreadyApplied: outcome.alreadyApplied,
        },
      },
      202
    )
  })

  app.get('/api/v1/cells/:cellId/d1/databases/:databaseId/migrations', async (c) => {
    const cell = c.req.param('cellId')
    const id = parse(databaseId, c.req.param('databaseId'))
    await requireDatabase(deps, cell, id)
    const migrations = orderD1MigrationRows(
      await rows(
        deps,
        `select name, op_id, applied_at from plane_d1_migrations
          where database_id=$1 and cell_id=$2
          order by applied_at asc, name asc limit 10000`,
        [id, cell]
      )
    )
    return c.json({
      data: {
        migrations: migrations.map((migration) => ({
          name: String(migration.name),
          opId: migration.op_id == null ? null : String(migration.op_id),
          appliedAt: isoString(migration.applied_at),
        })),
      },
    })
  })

  app.get('/api/v1/cells/:cellId/d1/databases/:databaseId/migrations/status', async (c) => {
    const cell = c.req.param('cellId')
    const id = parse(databaseId, c.req.param('databaseId'))
    await requireDatabase(deps, cell, id)
    const appliedRows = orderD1MigrationRows(
      await rows(
        deps,
        `select name, op_id, applied_at from plane_d1_migrations
          where database_id=$1 and cell_id=$2
          order by applied_at asc, name asc limit 10000`,
        [id, cell]
      )
    )
    const pendingRows = await rows(
      deps,
      `select id, seq, database_id, kind, status, result, error, bookmark, expires_at, created_at
         from plane_d1_ops
        where cell_id=$1 and database_id=$2 and kind='MIGRATIONS_APPLY'
          and status='PENDING'
          and (expires_at is null or expires_at > now())
        order by seq limit 50`,
      [cell, id]
    )
    const failedRows = await rows(
      deps,
      `select id,seq,database_id,kind,status,result,error,bookmark,created_at
      from plane_d1_ops where cell_id=$1 and database_id=$2 and kind='MIGRATIONS_APPLY'
      and status in ('FAILED','EXPIRED') order by seq desc limit 50`,
      [cell, id]
    )
    return c.json({
      data: {
        applied: appliedRows.map((migration) => ({
          name: String(migration.name),
          opId: migration.op_id == null ? null : String(migration.op_id),
          appliedAt: isoString(migration.applied_at),
        })),
        pending: pendingRows.map(mapOp),
        failed: failedRows.map(mapOp),
      },
    })
  })

  // Workers whose versions bind this database — the same reference set that
  // blocks deletion, with whether the active version is among them. The last
  // resource segment is `workers`, so API keys need `workers:read` here: the
  // response describes Workers, not the database's contents.
  app.get('/api/v1/cells/:cellId/d1/databases/:databaseId/workers', async (c) => {
    const cell = c.req.param('cellId')
    const id = c.req.param('databaseId')
    parse(databaseId, id)
    await requireDatabase(deps, cell, id)
    const list = await rows(
      deps,
      `select w.id as worker_id, w.name, w.team_id,
              bool_or(v.version_id = w.active_version_id) as active,
              coalesce(array_agg(distinct binding->>'name')
                filter (where binding->>'name' is not null), '{}') as binding_names
         from plane_workers w
         join plane_versions v on v.worker_id=w.id,
              jsonb_array_elements(
                case when jsonb_typeof(v.row->'bindings')='array'
                  then v.row->'bindings' else '[]'::jsonb end
              ) binding
        where w.cluster_id=$1 and binding->>'type'='D1'
          and binding->>'resourceId'=$2
        group by w.id, w.name, w.team_id
        order by w.team_id, w.name`,
      [cell, id]
    )
    return c.json({
      data: {
        workers: list.map((r) => ({
          workerId: String(r.worker_id),
          name: String(r.name),
          teamId: String(r.team_id),
          active: r.active === true,
          bindingNames: (r.binding_names as string[] | null) ?? [],
        })),
      },
    })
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
    if (!database) throw new OfControlError(404, 'D1 database not found')
    const promotions = await rows(
      deps,
      `select id, seq, database_id, kind, status, result, error, created_at
         from plane_d1_ops
        where cell_id=$1 and database_id=$2 and kind='PROMOTE'
        order by seq desc limit 51`,
      [cell, id]
    )
    const truncated = promotions.length > 50
    const page = truncated ? promotions.slice(0, 50) : promotions
    return c.json({
      data: {
        truncated,
        writer: {
          epoch: Number(database.writer_epoch ?? 1),
          addr: database.writer_addr ?? null,
          lsn: database.writer_lsn == null ? null : Number(database.writer_lsn),
          updatedAt: database.writer_updated_at ?? null,
        },
        promotions: page.map(mapOp),
      },
    })
  })

  app.post('/api/v1/cells/:cellId/d1/databases/:databaseId/promote', async (c) => {
    const id = c.req.param('databaseId')
    parse(databaseId, id)
    await requireDatabase(deps, c.req.param('cellId'), id)
    const body = parse(d1PromoteInput, await readJson(c))
    if ((body.expectedEpoch === undefined) !== (body.expectedLsn === undefined)) {
      throw new OfControlError(400, 'expectedEpoch and expectedLsn must be supplied together')
    }
    const opId = randomUUID()
    const payload: Record<string, unknown> = {}
    if (body.expectedEpoch !== undefined) payload.expectedEpoch = body.expectedEpoch
    if (body.expectedLsn !== undefined) payload.expectedLsn = body.expectedLsn
    if (body.generation !== undefined) payload.generation = body.generation
    if (body.writerAddr !== undefined) payload.writerAddr = body.writerAddr
    if (body.reason !== undefined) payload.reason = body.reason
    await withD1OpTransaction(deps, c.req.param('cellId'), id, async (client, database) => {
      await assertNoPendingD1Work(client, c.req.param('cellId'), id)
      await client.query(
        `insert into plane_d1_ops (id, cell_id, database_id, kind, payload, expires_at, team_id, submitter_kind, submitter_id, submitter_label)
         values ($1,$2,$3,'PROMOTE',$4,coalesce(to_timestamp($5::double precision), now() + interval '1 hour'),$6,$7,$8,$9)`,
        [
          opId,
          c.req.param('cellId'),
          id,
          payload,
          body.expiresAt ?? null,
          database.team_id,
          ...opSubmitterValues(opSubmitter(c)),
        ]
      )
    })
    return c.json(
      { data: { opId, channel: 'd1', statusUrl: opStatusUrl(c.req.param('cellId'), opId) } },
      202
    )
  })

  app.post('/api/v1/cells/:cellId/d1/databases/:databaseId/time-travel', async (c) => {
    const id = c.req.param('databaseId')
    parse(databaseId, id)
    await requireDatabase(deps, c.req.param('cellId'), id)
    const body = parse(d1TimeTravelInput, await readJson(c))
    if ((body.atMs === undefined) === (body.bookmark === undefined)) {
      throw new OfControlError(400, 'provide exactly one of atMs or bookmark')
    }
    // A restore discards every commit after the target: never let it race other pending
    // work on the database (migrations in flight would be silently undone or half-applied).
    const opId = randomUUID()
    const payload: Record<string, unknown> = {}
    if (body.atMs !== undefined) payload.atMs = body.atMs
    if (body.bookmark !== undefined) payload.bookmark = body.bookmark
    if (body.dryRun !== undefined) payload.dryRun = body.dryRun
    await withD1OpTransaction(deps, c.req.param('cellId'), id, async (client, database) => {
      await assertNoPendingD1Work(client, c.req.param('cellId'), id)
      await client.query(
        `insert into plane_d1_ops (id, cell_id, database_id, kind, payload, expires_at, team_id, submitter_kind, submitter_id, submitter_label)
         values ($1,$2,$3,'TIME_TRAVEL',$4,coalesce(to_timestamp($5::double precision), now() + interval '1 hour'),$6,$7,$8,$9)`,
        [
          opId,
          c.req.param('cellId'),
          id,
          payload,
          body.expiresAt ?? null,
          database.team_id,
          ...opSubmitterValues(opSubmitter(c)),
        ]
      )
    })
    return c.json(
      { data: { opId, channel: 'd1', statusUrl: opStatusUrl(c.req.param('cellId'), opId) } },
      202
    )
  })

  // ---------- D1 transfer (EXPORT/IMPORT). Both directions ride the
  // generic cell-ops channel (resource_key = databaseId): the kinds are
  // new, so there is no legacy plane_d1_ops fallback to honor, and the
  // capability gate fails closed onto cells that cannot stream artifacts.

  const transferCaps = async (cell: string): Promise<void> => {
    const [capabilityRow] = await rows(
      deps,
      'select capabilities from plane_cells where cluster_id=$1',
      [cell]
    )
    const caps = capabilityRow?.capabilities as {
      d1?: boolean
      d1CellOps?: boolean
      d1Transfer?: boolean
    } | null
    if (!caps?.d1 || !caps.d1CellOps || !caps.d1Transfer) {
      const missing = [
        caps?.d1 === true ? null : 'd1',
        caps?.d1CellOps === true ? null : 'd1CellOps',
        caps?.d1Transfer === true ? null : 'd1Transfer',
      ].filter(Boolean) as string[]
      throw cellCapabilityMissingError(cell, missing, caps, 'Cell does not support D1 transfer')
    }
  }

  // Serialization mirrors the TIME_TRAVEL gate but honestly covers both
  // op channels: a transfer must never race migrations/execute on the
  // legacy channel nor drop/transfer ops on the generic one.

  app.post('/api/v1/cells/:cellId/d1/databases/:databaseId/export', async (c) => {
    const cell = c.req.param('cellId')
    const id = c.req.param('databaseId')
    parse(databaseId, id)
    await requireDatabase(deps, cell, id)
    await transferCaps(cell)
    const body = parse(d1ExportInput, await readJson(c))
    if (body.tables && new Set(body.tables).size !== body.tables.length) {
      throw new OfControlError(400, 'duplicate table names')
    }
    const opId = randomUUID()
    const payload: Record<string, unknown> = {}
    if (body.mode !== undefined) payload.mode = body.mode
    if (body.tables !== undefined) payload.tables = body.tables
    await withD1OpTransaction(deps, cell, id, async (client, database) => {
      await assertNoPendingD1Work(client, cell, id)
      await client.query(
        `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at, team_id, submitter_kind, submitter_id, submitter_label)
         values ($1,$2,'',$3,'EXPORT',$4,coalesce($5, now() + interval '1 hour'),$6,$7,$8,$9)`,
        [
          opId,
          cell,
          id,
          payload,
          body.expiresAt ? new Date(body.expiresAt * 1000) : null,
          database.team_id,
          ...opSubmitterValues(opSubmitter(c)),
        ]
      )
    })
    return c.json({ data: { opId, channel: 'cell', statusUrl: opStatusUrl(cell, opId) } }, 202)
  })

  // Aggregate quota on the shared transfer store. Per-request caps alone
  // cannot bound disk usage — nothing limited how many capped uploads a
  // team could pile up, and unbound assets sat in the store for a week.
  // The quota counts every live artifact byte the team owns (both import
  // and export rows share the same disk) plus a reservation for each
  // in-flight upload. createApp normally injects one ledger shared with the
  // internal export-ingest router; the fallback keeps direct admin-router
  // construction usable in surface-discovery and unit fixtures.
  const transferQuota =
    deps.d1TransferQuota ??
    new D1TransferQuota(deps.d1TransferTeamQuotaBytes, deps.d1TransferTeamMaxArtifacts)

  // Import asset upload: the script bytes stream into the artifact store
  // (never buffered wholesale — the cap is 256 MiB), the row attests the
  // digest the op payload will carry. team/database binding is fixed at
  // upload so an asset can never be replayed into another database.
  app.post('/api/v1/cells/:cellId/d1/databases/:databaseId/import-assets', async (c) => {
    const cell = c.req.param('cellId')
    const id = c.req.param('databaseId')
    parse(databaseId, id)
    const store = deps.d1TransferArtifactStore
    if (!store) {
      throw new OfControlError(501, 'D1 transfer artifact store is not configured')
    }
    const [dbRow] = await rows(
      deps,
      'select team_id from plane_d1_databases where database_id=$1 and cluster_id=$2',
      [id, cell]
    )
    if (!dbRow) throw new OfControlError(404, 'D1 database not found')
    await transferCaps(cell)
    const maxBytes = deps.d1TransferArtifactMaxBytes ?? DEFAULT_D1_TRANSFER_MAX_BYTES
    const declaredLength = Number(c.req.header('content-length') ?? '0')
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new OfControlError(413, 'Payload too large')
    }
    if (!c.req.raw.body) {
      throw new OfControlError(400, 'import script body is empty')
    }
    // Reserve against the team quota before a single byte hits the disk:
    // undeclared lengths reserve the full per-artifact cap, since that is
    // what the stream may cost.
    const reservation =
      Number.isFinite(declaredLength) && declaredLength > 0
        ? Math.min(declaredLength, maxBytes)
        : maxBytes
    const releaseQuota = await transferQuota.reserve(deps.pool, String(dbRow.team_id), reservation)
    if (!releaseQuota) {
      throw new OfControlError(
        429,
        'D1 transfer artifact team quota exceeded',
        'OF_D1_TRANSFER_QUOTA'
      )
    }
    const { Readable } = await import('node:stream')
    const source = Readable.fromWeb(c.req.raw.body as never)
    const artifactId = mintD1TransferArtifactId()
    let stored: { sha256: string; bytes: number }
    try {
      try {
        stored = await store.putStream(cell, artifactId, source, maxBytes)
      } catch {
        await store.delete(cell, artifactId).catch(() => undefined)
        throw new OfControlError(413, 'import script stream failed or exceeds the byte cap')
      }
      if (stored.bytes === 0) {
        await store.delete(cell, artifactId)
        throw new OfControlError(400, 'import script is empty')
      }
      // The reservation is released only after the row exists: at no point
      // may the bytes sit on disk covered by neither ledger. If the row
      // insert fails, the stored bytes are orphaned outside the quota
      // ledger (which counts rows plus reservations) — delete them before
      // rethrowing so a DB outage cannot fill the shared transfer store.
      try {
        await deps.pool.query(
          `insert into plane_d1_transfer_artifacts
               (artifact_id, cell_id, team_id, database_id, direction, op_id, sha256, bytes)
             values ($1,$2,$3,$4,'import',null,$5,$6)`,
          [artifactId, cell, String(dbRow.team_id), id, stored.sha256, stored.bytes]
        )
      } catch (error) {
        await store.delete(cell, artifactId).catch(() => undefined)
        throw error
      }
    } finally {
      releaseQuota()
    }
    return c.json(
      { data: { assetId: artifactId, sha256: stored.sha256, bytes: stored.bytes } },
      201
    )
  })

  // CSV import asset conversion. This is deliberately a conversion step into
  // the SAME import-artifact channel, not a parallel execution path: the
  // response asset is an ordinary SQL import asset and only the existing
  // `/import` endpoint can bind it to an IMPORT op. The generated SQL is what
  // the cell downloads and digest-verifies; `inputSha256`/`inputBytes` attest
  // the raw CSV bytes the plane observed so console/CLI callers can verify
  // their upload fail-closed before dispatch.
  app.post('/api/v1/cells/:cellId/d1/databases/:databaseId/import-assets/csv', async (c) => {
    const cell = c.req.param('cellId')
    const id = c.req.param('databaseId')
    parse(databaseId, id)
    const query = parse(d1CsvImportQuery, c.req.query())
    if (!validD1CsvIdentifier(query.table)) {
      throw new OfControlError(
        400,
        'target table names must be non-empty, at most 256 characters, and contain no NUL',
        'OF_D1_CSV_TABLE'
      )
    }
    const store = deps.d1TransferArtifactStore
    if (!store) {
      throw new OfControlError(501, 'D1 transfer artifact store is not configured')
    }
    const [dbRow] = await rows(
      deps,
      'select team_id from plane_d1_databases where database_id=$1 and cluster_id=$2',
      [id, cell]
    )
    if (!dbRow) throw new OfControlError(404, 'D1 database not found')
    await transferCaps(cell)
    const maxBytes = deps.d1TransferArtifactMaxBytes ?? DEFAULT_D1_TRANSFER_MAX_BYTES
    const declaredLength = Number(c.req.header('content-length') ?? '0')
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new OfControlError(413, 'Payload too large', 'OF_D1_CSV_TOO_LARGE')
    }
    const contentType = c.req.header('content-type') ?? ''
    const charset = /(?:^|;)\s*charset\s*=\s*"?([^";]+)"?/i.exec(contentType)?.[1]
    if (charset && !['utf-8', 'utf8', 'us-ascii', 'ascii'].includes(charset.toLowerCase())) {
      throw new OfControlError(
        400,
        `CSV input must be UTF-8; declared charset '${charset}' is not supported`,
        'OF_D1_CSV_INVALID_UTF8'
      )
    }
    if (!c.req.raw.body) {
      throw new OfControlError(400, 'CSV body is empty', 'OF_D1_CSV_NO_ROWS')
    }

    const { Readable } = await import('node:stream')
    const source = Readable.fromWeb(c.req.raw.body as never)
    let conversion: ReturnType<typeof createD1CsvSqlStream>
    try {
      conversion = createD1CsvSqlStream(source, {
        table: query.table,
        nullValue: query.nullValue,
        inputMaxBytes: maxBytes,
      })
    } catch (error) {
      if (error instanceof D1CsvImportError) {
        throw new OfControlError(error.status, error.message, error.errorCode)
      }
      throw error
    }

    // CSV-generated SQL can amplify the input, so reserve the full cap:
    // the conversion stream may cost that much disk before it ends.
    const releaseQuota = await transferQuota.reserve(deps.pool, String(dbRow.team_id), maxBytes)
    if (!releaseQuota) {
      throw new OfControlError(
        429,
        'D1 transfer artifact team quota exceeded',
        'OF_D1_TRANSFER_QUOTA'
      )
    }
    const artifactId = mintD1TransferArtifactId()
    let stored: { sha256: string; bytes: number }
    try {
      try {
        stored = await store.putStream(cell, artifactId, conversion.stream, maxBytes)
      } catch (error) {
        const csvError = (value: unknown): D1CsvImportError | null => {
          if (value instanceof D1CsvImportError) return value
          if (!value || typeof value !== 'object' || !('cause' in value)) return null
          return csvError((value as { cause?: unknown }).cause)
        }
        const conversionError = csvError(error)
        if (conversionError) {
          throw new OfControlError(
            conversionError.status,
            conversionError.message,
            conversionError.errorCode
          )
        }
        if (error instanceof Error && error.message.includes('byte cap')) {
          throw new OfControlError(
            413,
            'generated SQL exceeds the transfer byte cap; import in smaller CSV chunks',
            'OF_D1_CSV_SQL_TOO_LARGE'
          )
        }
        throw error
      }
      if (stored.bytes === 0) {
        await store.delete(cell, artifactId)
        throw new OfControlError(400, 'CSV input produced no SQL rows', 'OF_D1_CSV_NO_ROWS')
      }
      // Same orphan guard as the plain import-assets path: bytes whose
      // metadata row failed to land must not sit outside the quota ledger.
      try {
        await deps.pool.query(
          `insert into plane_d1_transfer_artifacts
               (artifact_id, cell_id, team_id, database_id, direction, op_id, sha256, bytes)
             values ($1,$2,$3,$4,'import',null,$5,$6)`,
          [artifactId, cell, String(dbRow.team_id), id, stored.sha256, stored.bytes]
        )
      } catch (error) {
        await store.delete(cell, artifactId).catch(() => undefined)
        throw error
      }
    } finally {
      releaseQuota()
    }
    const stats = conversion.stats()
    return c.json(
      {
        data: {
          assetId: artifactId,
          sha256: stored.sha256,
          bytes: stored.bytes,
          inputSha256: stats.inputSha256,
          inputBytes: stats.inputBytes,
          rows: stats.rows,
          table: query.table,
          columns: stats.columns,
        },
      },
      201
    )
  })

  app.post('/api/v1/cells/:cellId/d1/databases/:databaseId/import', async (c) => {
    const cell = c.req.param('cellId')
    const id = c.req.param('databaseId')
    parse(databaseId, id)
    await requireDatabase(deps, cell, id)
    await transferCaps(cell)
    const body = parse(d1ImportInput, await readJson(c))
    const opId = randomUUID()
    await withD1OpTransaction(deps, cell, id, async (client, database) => {
      // The op payload carries the digest attestation from the artifact row
      // minted at upload — never client-supplied metadata.
      const [asset] = await rows(
        client,
        `select artifact_id, sha256, bytes, op_id from plane_d1_transfer_artifacts
          where cell_id=$1 and artifact_id=$2 and database_id=$3 and direction='import'`,
        [cell, body.assetId, id]
      )
      if (!asset) throw new OfControlError(404, 'import asset not found', 'OF_ARTIFACT_NOT_FOUND')
      if (asset.op_id) {
        throw new OfControlError(409, 'import asset is already bound to an op')
      }
      await assertNoPendingD1Work(client, cell, id)
      const payload = {
        assetId: body.assetId,
        sha256: asset.sha256,
        bytes: Number(asset.bytes),
      }
      // Bind the asset to its op atomically with the op insert: a crash
      // between the two leaves the asset unbound (retryable) rather than
      // double-bound.
      await client.query(
        `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at, team_id, submitter_kind, submitter_id, submitter_label)
         values ($1,$2,'',$3,'IMPORT',$4,coalesce($5, now() + interval '1 hour'),$6,$7,$8,$9)`,
        [
          opId,
          cell,
          id,
          payload,
          body.expiresAt ? new Date(body.expiresAt * 1000) : null,
          database.team_id,
          ...opSubmitterValues(opSubmitter(c)),
        ]
      )
      const bound = await client.query(
        `update plane_d1_transfer_artifacts set op_id=$1
           where artifact_id=$2 and op_id is null`,
        [opId, body.assetId]
      )
      if (bound.rowCount !== 1) {
        throw new OfControlError(409, 'import asset is already bound to an op')
      }
    })
    return c.json({ data: { opId, channel: 'cell', statusUrl: opStatusUrl(cell, opId) } }, 202)
  })

  // Mint a short-lived signed download URL for a DONE export. The URL
  // carries no bearer credential — the expiring HMAC signature is the
  // credential — so it can be handed to a browser or curl directly. The
  // op must belong to this database and its artifact row must still exist.
  app.post(
    '/api/v1/cells/:cellId/d1/databases/:databaseId/exports/:opId/download-url',
    async (c) => {
      const cell = c.req.param('cellId')
      const id = c.req.param('databaseId')
      parse(databaseId, id)
      const opIdParam = c.req.param('opId')
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(opIdParam)) {
        throw new OfControlError(400, 'invalid op id')
      }
      // A dropped database must not mint new URLs for its surviving export
      // artifacts: require the live catalog row first, exactly like the
      // export/import endpoints do.
      await requireDatabase(deps, cell, id)
      const [artifact] = await rows(
        deps,
        `select a.artifact_id from plane_d1_transfer_artifacts a
         join plane_cell_ops o on o.id = a.op_id
          and o.cell_id = a.cell_id and o.resource_key = a.database_id
        where a.cell_id=$1 and a.database_id=$2 and a.op_id=$3
          and a.direction='export'
          and o.kind='EXPORT' and o.status='DONE'`,
        [cell, id, opIdParam]
      )
      if (!artifact) {
        throw new OfControlError(404, 'export artifact not found', 'OF_ARTIFACT_NOT_FOUND')
      }
      const exp = Math.floor(Date.now() / 1000) + 3600
      const sig = deps.secrets.hmacSha256Hex(
        'd1-transfer-download',
        `${artifact.artifact_id}|${exp}`
      )
      return c.json({
        data: {
          path: `/api/d1-transfer-download/${artifact.artifact_id}?exp=${exp}&sig=${sig}`,
          expiresAt: exp,
        },
      })
    }
  )

  // Signed download — deliberately OUTSIDE /api/v1: the expiring signature
  // is the whole credential, no bearer token is consulted or accepted.
  // Bytes stream; the digest headers echo the attestation so clients verify
  // what they receive against what the cell generated.
  app.get('/api/d1-transfer-download/:artifactId', async (c) => {
    {
      // Every failure in this chain is an AUTHENTICATION failure — the
      // signature is the only credential this endpoint consults, so a
      // missing, malformed, expired or wrong signature is uniformly 401
      // (the release security inventory requires non-public routes to
      // reject anonymous callers with 401, and a uniform answer leaks
      // nothing about which check failed).
      const artifactId = c.req.param('artifactId')
      if (!D1_TRANSFER_ARTIFACT_ID_SHAPE.test(artifactId)) {
        throw new OfControlError(401, 'download URL is invalid or expired')
      }
      const exp = Number(c.req.query('exp') ?? '0')
      const sig = c.req.query('sig') ?? ''
      if (
        !Number.isSafeInteger(exp) ||
        exp <= Math.floor(Date.now() / 1000) ||
        !/^[0-9a-f]{64}$/.test(sig)
      ) {
        throw new OfControlError(401, 'download URL is invalid or expired')
      }
      const expected = deps.secrets.hmacSha256Hex('d1-transfer-download', `${artifactId}|${exp}`)
      const aBuf = Buffer.from(sig)
      const bBuf = Buffer.from(expected)
      if (aBuf.length !== bBuf.length || !timingSafeEqual(aBuf, bBuf)) {
        throw new OfControlError(401, 'download URL is invalid or expired')
      }
      const store = deps.d1TransferArtifactStore
      if (!store) {
        throw new OfControlError(501, 'D1 transfer artifact store is not configured')
      }
      // Re-join the live catalog row and the DONE export op: a URL minted
      // before a DROP or team deletion must stop working the moment the
      // database is gone, even while the artifact row and bytes still
      // survive (ops retention otherwise keeps them for days). Durable
      // Object exports re-join the declaring worker's live class row (same
      // storage key, same team) and stop serving once the short artifact
      // TTL elapses.
      const [artifact] = await rows(
        deps,
        `select a.cell_id, a.sha256, a.bytes, o.kind from plane_d1_transfer_artifacts a
         join plane_cell_ops o
           on o.id = a.op_id
          and o.cell_id = a.cell_id
          and o.resource_key = a.database_id
         where a.artifact_id=$1 and a.direction='export' and o.status='DONE'
           and (
             (o.kind='EXPORT' and exists (
               select 1 from plane_d1_databases d
                where d.database_id = a.database_id
                  and d.cluster_id = a.cell_id
                  and d.team_id = a.team_id))
             or (o.kind=$2
               and a.created_at > now() - ($3::bigint * interval '1 millisecond')
               and exists (
                 select 1 from plane_do_classes k
                   join plane_workers w on w.id = k.worker_id
                  where k.worker_id = o.worker_id
                    and k.unique_key = a.database_id
                    and w.cluster_id = a.cell_id
                    and w.team_id = a.team_id))
           )`,
        [artifactId, DO_EXPORT_OP_KIND, DO_EXPORT_TTL_MS]
      )
      if (!artifact) {
        throw new OfControlError(404, 'artifact not found', 'OF_ARTIFACT_NOT_FOUND')
      }
      // Validate before opening the stream: an fd opened for a request
      // that is about to fail 410 would leak per request until EMFILE.
      const stat = await store.stat(String(artifact.cell_id), artifactId)
      if (!stat || stat.bytes !== Number(artifact.bytes)) {
        throw new OfControlError(410, 'artifact bytes are no longer available')
      }
      const stream = store.createReadStream(String(artifact.cell_id), artifactId)
      if (!stream) {
        throw new OfControlError(410, 'artifact bytes are no longer available')
      }
      const { Readable } = await import('node:stream')
      const nodeStream = stream as InstanceType<typeof Readable>
      return new Response(Readable.toWeb(nodeStream) as never, {
        status: 200,
        headers: {
          'content-type':
            artifact.kind === DO_EXPORT_OP_KIND ? 'application/zip' : 'application/sql',
          'cache-control': 'no-store',
          [D1_TRANSFER_SHA256_HEADER]: String(artifact.sha256),
          [D1_TRANSFER_BYTES_HEADER]: String(artifact.bytes),
        },
      })
    }
  })

  app.get('/api/v1/cells/:cellId/d1/databases/:databaseId/ops', async (c) => {
    const list = await rows(
      deps,
      `select id, seq, database_id, kind, status, result, error, bookmark, payload, expires_at, created_at, delivered_at
         from plane_d1_ops where cell_id=$1 and database_id=$2 order by seq desc limit 101`,
      [c.req.param('cellId'), parse(databaseId, c.req.param('databaseId'))]
    )
    const truncated = list.length > 100
    const page = truncated ? list.slice(0, 100) : list
    return c.json({
      data: {
        truncated,
        ops: filterOpsForApiKey(c, 'd1', page).map((op) => {
          const mapped = mapOp(op)
          // TIME_TRAVEL payloads are server-validated target metadata (zod-strict
          // `atMs`/`bookmark`/`dryRun` at enqueue — never user data), and the target
          // is what makes the restore history legible for pending/failed ops that
          // have no outcome yet. Other kinds stay server-side: EXECUTE and
          // MIGRATIONS_APPLY payloads carry user SQL.
          if (op.kind === 'TIME_TRAVEL') return { ...mapped, payload: op.payload ?? null }
          return mapped
        }),
      },
    })
  })
}

async function requireDatabase(deps: AdminDeps, cell: string, id: string): Promise<void> {
  const [row] = await rows(
    deps,
    'select 1 from plane_d1_databases where database_id=$1 and cluster_id=$2',
    [id, cell]
  )
  if (!row) throw new OfControlError(404, 'D1 database not found')
}
