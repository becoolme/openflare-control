import type { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { z } from 'zod'
import { type AdminDeps, mapLog, parse, readJsonOrEmpty, rows, workerId } from './context.js'
import { pruneRetention, retentionFromEnv } from '../retention.js'
import { createBuildRegistryPushCredentialProvider } from '../buildRegistryCredentialIssuer.js'
import { createBuildRegistryTagDeleter } from '../imageResolver.js'
import {
  INTERNAL_LOG_KIND,
  INTERNAL_POLL_HOSTS,
  INTERNAL_POLL_PATHS,
  LOG_CURSOR_PATTERN,
  LogWhereError,
  type LogPage,
} from '../logstore/index.js'

/** Boolean query flag spelled as a string on the wire. */
const boolQueryParam = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1')
  .optional()

const logId = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((value) => value.length < 19 || (value.length === 19 && value <= '9223372036854775807'))
const logTime = z.coerce.number().int().nonnegative().safe()
const historyCursor = z
  .string()
  .max(38)
  .regex(/^\d{1,16}:\d{1,19}$/)
  .refine((value) => {
    const [time, id] = value.split(':')
    return logTime.safeParse(time).success && logId.safeParse(id).success
  })
/** Log-store row id behind a `before` cursor. Pages tailing the store build
 *  their own `<tsMs>:<row id>` cursor from the oldest visible row, so the
 *  millisecond prefix is accepted and dropped; the row id alone positions it. */
function storeCursor(value: string) {
  if (LOG_CURSOR_PATTERN.test(value)) return value
  const id = value.slice(value.indexOf(':') + 1)
  return /^\d{1,16}:/.test(value) && LOG_CURSOR_PATTERN.test(id) ? id : undefined
}
const legacyCompatibleCursor = z
  .string()
  .max(48)
  .refine((value) => historyCursor.safeParse(value).success || storeCursor(value) !== undefined)
const legacyCompatibleAfterId = z
  .string()
  .max(38)
  .refine((value) => logId.safeParse(value).success || LOG_CURSOR_PATTERN.test(value))
export const logQuery = z
  .object({
    workerId: z.string().min(1).max(128).optional(),
    limit: z.number().int().safe().default(100),
    since: z.number().int().nonnegative().safe().optional(),
    until: z.number().int().nonnegative().safe().optional(),
    before: legacyCompatibleCursor.optional(),
    afterId: legacyCompatibleAfterId.optional(),
    level: z.string().min(1).max(32).optional(),
    outcome: z.string().min(1).max(64).optional(),
    kind: z.string().min(1).max(32).optional(),
    // Internal runtime poll rows are excluded by default; `kind=internal`
    // returns only those rows, `includeInternal=true` returns them mixed
    // with application rows.
    includeInternal: boolQueryParam,
    q: z.string().max(256).optional(),
  })
  .refine((q) => q.since === undefined || q.until === undefined || q.since <= q.until)
  .refine((q) => q.before === undefined || q.afterId === undefined)

export type LogQuery = z.infer<typeof logQuery>

/** HTTP query values arrive as strings; convert the numeric members before
 * the zod schema so bounds (and `null` rejection) stay authoritative. The
 * conversion is wire-equivalent to coercion for every string input. */
export function numericLogQuery(raw: Record<string, string | undefined>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw }
  for (const key of ['limit', 'since', 'until'] as const) {
    if (raw[key] !== undefined) out[key] = Number(raw[key])
  }
  return out
}

/** One page of plane_logs rows for a cell, optionally scoped to one worker id
 * (workers use their own id; standalone containers use `ctr:<containerId>`). */
export async function listLogs(
  deps: AdminDeps,
  cell: string,
  owner: string | undefined,
  q: LogQuery
) {
  // The clamp lived in the query schema transform while numeric members were
  // coerced there; with plain-number validation it applies at the use site.
  const limit = Math.max(1, Math.min(q.limit, 1000))
  if (deps.logstore) {
    let page: LogPage
    try {
      page = await deps.logstore.query({
        cellId: cell,
        workerIds: owner ? [owner] : undefined,
        level: q.level,
        outcome: q.outcome,
        kind: q.kind,
        includeInternal: q.includeInternal,
        q: q.q,
        since: q.since,
        until: q.until,
        before: q.before ? storeCursor(q.before) : undefined,
        after: q.afterId && LOG_CURSOR_PATTERN.test(q.afterId) ? q.afterId : undefined,
        limit,
      })
    } catch (error) {
      // A caller-supplied window wider than the store allows is a bad
      // request, not an internal failure.
      if (error instanceof LogWhereError) throw new OfControlError(400, error.message)
      throw error
    }
    return {
      logs: page.logs.map((row) => ({
        id: row.id,
        workerId: row.workerId,
        bootId: row.bootId,
        seq: row.seq,
        tsMs: row.tsMs,
        level: row.level,
        kind: row.kind,
        message: row.message,
        outcome: row.outcome,
        status: row.status,
        code: row.code,
        truncated: row.truncated,
      })),
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    }
  }
  const values: (string | number)[] = [cell]
  const param = (value: string | number) => '$' + values.push(value)
  const where = ['cell_id=$1']
  if (owner) where.push(`worker_id=${param(owner)}`)
  if (q.level) where.push(`level=${param(q.level)}`)
  if (q.outcome) where.push(`outcome=${param(q.outcome)}`)
  // Mirror the log-store default on this legacy path: internal runtime
  // polls (relabelled `internal` at ingest, or still `outcome` with the
  // probe URL in the rendered message) are excluded unless explicitly
  // requested. This table has no URL column, so the message is the only
  // legacy signal available here.
  // Built lazily: the arms bind parameters, and the placeholder
  // numbering must stay in step with the values array.
  const internalSql = (): string => {
    const arms = (['http', 'https'] as const).flatMap((scheme) =>
      INTERNAL_POLL_HOSTS.flatMap((host) =>
        INTERNAL_POLL_PATHS.map(
          (path) => `lower(message) like ${param(`%${scheme}://${host}${path}%`)}`
        )
      )
    )
    return `(kind='${INTERNAL_LOG_KIND}' or (kind in ('outcome','') and (${arms.join(' or ')})))`
  }
  if (q.kind === INTERNAL_LOG_KIND) where.push(internalSql())
  else {
    if (q.kind) where.push(`kind=${param(q.kind)}`)
    if (!q.includeInternal) where.push(`not ${internalSql()}`)
  }
  if (q.q) where.push(`strpos(lower(message),lower(${param(q.q)}))>0`)
  if (q.since !== undefined) where.push(`ts_ms>=${param(q.since)}`)
  if (q.until !== undefined) where.push(`ts_ms<=${param(q.until)}`)
  // Log-store cursors only position log-store pages; the SQL path ignores them.
  const before = q.before && historyCursor.safeParse(q.before).success ? q.before : undefined
  const afterId = q.afterId && logId.safeParse(q.afterId).success ? q.afterId : undefined
  if (before) {
    const [time, id] = before.split(':')
    where.push(`(ts_ms,id)<(${param(time!)},${param(id!)})`)
  }
  if (afterId !== undefined) where.push(`id>${param(afterId)}`)
  const sort = afterId !== undefined ? 'id asc' : 'ts_ms desc, id desc'
  const list = await rows(
    deps,
    `select id, worker_id, boot_id, seq, ts_ms, level, kind, message, outcome, status, code, truncated
       from plane_logs where ${where.join(' and ')} order by ${sort} limit ${param(limit + 1)}`,
    values
  )
  const page = list.slice(0, limit)
  const last = page.at(-1)
  return {
    logs: page.map((r) => ({ ...mapLog(r), id: String(r.id) })),
    hasMore: list.length > page.length,
    nextCursor:
      afterId === undefined && list.length > page.length && last
        ? `${last.ts_ms}:${last.id}`
        : null,
  }
}

export const maintenancePruneInput = z
  .object({
    keepPerCell: z.number().int().min(0).max(10_000).optional(),
    logRetentionDays: z.number().int().min(0).max(365).optional(),
    opsRetentionDays: z.number().int().min(0).max(3650).optional(),
    metricsRetentionDays: z.number().int().min(0).max(365).optional(),
  })
  .strict()

export function registerLogs(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/cells/:cellId/logs', async (c) => {
    const q = parse(logQuery, numericLogQuery(c.req.query()))
    const owner = c.get('workerToken')?.workerId ?? c.get('member')?.workerId ?? q.workerId
    return c.json({ data: await listLogs(deps, c.req.param('cellId'), owner, q) })
  })

  // The per-worker shape of the cell log route above: the owner is pinned to
  // the named worker (a `workerId` query param is ignored), so this is the
  // route a `logs:read` worker token reads its own logs from without having
  // to restate its scoped worker id. It serves the same store and response
  // shape as the cell route narrowed to one worker.
  app.get('/api/v1/cells/:cellId/teams/:teamId/workers/:name/logs', async (c) => {
    const { cellId, teamId, name } = c.req.param()
    const id = workerId(teamId!, name!)
    const q = parse(logQuery, numericLogQuery(c.req.query()))
    const [worker] = await rows(deps, 'select 1 from plane_workers where id=$1 and cluster_id=$2', [
      id,
      cellId,
    ])
    if (!worker) throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
    return c.json({ data: await listLogs(deps, cellId!, id, q) })
  })

  app.post('/api/v1/maintenance/prune', async (c) => {
    const body = parse(maintenancePruneInput, await readJsonOrEmpty(c))
    const base = deps.retention ?? retentionFromEnv()
    const result = await pruneRetention(
      deps.pool,
      deps.store,
      {
        ...base,
        keepPerCell: body.keepPerCell ?? base.keepPerCell,
        logRetentionDays: body.logRetentionDays ?? base.logRetentionDays,
        opsRetentionDays: body.opsRetentionDays ?? base.opsRetentionDays,
        metricsRetentionDays: body.metricsRetentionDays ?? base.metricsRetentionDays,
      },
      deps.assetStore,
      deps.browserRunArtifactStore,
      deps.d1TransferArtifactStore,
      deps.containerUploadStore,
      {
        metrics: deps.metrics,
        bundleStore: deps.bundleStore,
        logstore: deps.logstore,
        ...(deps.imageBuilds?.buildRegistry
          ? {
              buildImages: {
                registry: deps.imageBuilds.buildRegistry.registry,
                pushCredentialProvider:
                  deps.imageBuilds.pushCredentialProvider ??
                  createBuildRegistryPushCredentialProvider(
                    deps.pool,
                    deps.imageBuilds.buildRegistry
                  ),
                deleteTag: createBuildRegistryTagDeleter({
                  allowedPrivateRegistryHosts: [deps.imageBuilds.buildRegistry.registry],
                }),
              },
            }
          : {}),
      }
    )
    return c.json({ data: result })
  })
}
