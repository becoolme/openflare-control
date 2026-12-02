import type { Hono } from 'hono'
import { z } from 'zod'
import { type AdminDeps, mapLog, parse, readJsonOrEmpty, rows } from './context.js'
import { pruneRetention, retentionFromEnv } from '../retention.js'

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
const logQuery = z
  .object({
    workerId: z.string().min(1).max(128).optional(),
    limit: z.coerce
      .number()
      .int()
      .safe()
      .default(100)
      .transform((n) => Math.max(1, Math.min(n, 1000))),
    since: logTime.optional(),
    until: logTime.optional(),
    before: historyCursor.optional(),
    afterId: logId.optional(),
    level: z.string().min(1).max(32).optional(),
    outcome: z.string().min(1).max(64).optional(),
    kind: z.string().min(1).max(32).optional(),
    q: z.string().max(256).optional(),
  })
  .refine((q) => q.since === undefined || q.until === undefined || q.since <= q.until)
  .refine((q) => q.before === undefined || q.afterId === undefined)

export function registerLogs(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/cells/:cellId/logs', async (c) => {
    const q = parse(logQuery, c.req.query())
    const values: (string | number)[] = [c.req.param('cellId')]
    const param = (value: string | number) => '$' + values.push(value)
    const where = ['cell_id=$1']
    const owner = c.get('workerToken')?.workerId ?? c.get('member')?.workerId ?? q.workerId
    if (owner) where.push(`worker_id=${param(owner)}`)
    if (q.level) where.push(`level=${param(q.level)}`)
    if (q.outcome) where.push(`outcome=${param(q.outcome)}`)
    if (q.kind) where.push(`kind=${param(q.kind)}`)
    if (q.q) where.push(`strpos(lower(message),lower(${param(q.q)}))>0`)
    if (q.since !== undefined) where.push(`ts_ms>=${param(q.since)}`)
    if (q.until !== undefined) where.push(`ts_ms<=${param(q.until)}`)
    if (q.before) {
      const [time, id] = q.before.split(':')
      where.push(`(ts_ms,id)<(${param(time!)},${param(id!)})`)
    }
    if (q.afterId !== undefined) where.push(`id>${param(q.afterId)}`)
    const sort = q.afterId !== undefined ? 'id asc' : 'ts_ms desc, id desc'
    const list = await rows(
      deps,
      `select id, worker_id, boot_id, seq, ts_ms, level, kind, message, outcome, status, code, truncated
         from plane_logs where ${where.join(' and ')} order by ${sort} limit ${param(q.limit + 1)}`,
      values
    )
    const page = list.slice(0, q.limit)
    const last = page.at(-1)
    return c.json({
      data: {
        logs: page.map((r) => ({ ...mapLog(r), id: String(r.id) })),
        hasMore: list.length > page.length,
        nextCursor:
          q.afterId === undefined && list.length > page.length && last
            ? `${last.ts_ms}:${last.id}`
            : null,
      },
    })
  })

  app.post('/api/v1/maintenance/prune', async (c) => {
    const body = parse(
      z
        .object({
          keepPerCell: z.number().int().min(0).max(10_000).optional(),
          logRetentionDays: z.number().int().min(0).max(365).optional(),
          opsRetentionDays: z.number().int().min(0).max(3650).optional(),
          metricsRetentionDays: z.number().int().min(0).max(365).optional(),
        })
        .strict(),
      await readJsonOrEmpty(c)
    )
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
      deps.assetStore
    )
    return c.json({ data: result })
  })
}
