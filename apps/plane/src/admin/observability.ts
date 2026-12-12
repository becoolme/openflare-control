import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { type AdminDeps, parse, rows } from './context.js'
import {
  LogWhereError,
  LOG_CURSOR_PATTERN,
  type LogWhereClause,
  type WrittenLogRecord,
} from '../logstore/index.js'

const time = z
  .any()
  .transform((value) =>
    typeof value === 'string' || typeof value === 'number' ? Number(value) : Number.NaN
  )
  .refine((value) => Number.isSafeInteger(value) && value >= 0)
const cursor = z.string().min(1).max(32)
const listValue = z.union([z.string(), z.array(z.string())])
const names = (value: unknown): string[] =>
  (Array.isArray(value) ? value : typeof value === 'string' ? [value] : [])
    .flatMap((part) => part.split(','))
    .map((part) => part.trim())
    .filter(Boolean)
    .slice(0, 100)

export const baseQuery = z.object({
  team: listValue.optional(),
  workers: listValue.optional(),
  apps: listValue.optional(),
  level: z.string().min(1).max(32).optional(),
  kind: z.string().min(1).max(32).optional(),
  status: z.string().min(1).max(8).optional(),
  trigger: z.string().min(1).max(32).optional(),
  version: z.string().min(1).max(128).optional(),
  country: z.string().min(1).max(32).optional(),
  clientIp: z.string().min(1).max(128).optional(),
  q: z.string().max(256).optional(),
  since: time.optional(),
  until: time.optional(),
  before: cursor.optional(),
  after: cursor.optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
  where: listValue.optional(),
})

export const statsQuery = baseQuery.extend({
  groupBy: z.string().min(1).max(128).default('level'),
  interval: z.coerce.number().int().min(1000).max(86_400_000).default(60_000),
})
export const fieldsQuery = z.object({
  team: listValue.optional(),
  workers: listValue.optional(),
  hours: z.coerce
    .number()
    .int()
    .min(1)
    .max(24 * 7)
    .default(24),
})
export const invocationsQuery = baseQuery.extend({
  cursor: z.string().min(1).max(160).optional(),
})
export const invocationDetailQuery = z.object({
  team: listValue.optional(),
  workers: listValue.optional(),
})
export const tailQuery = z.object({
  team: listValue.optional(),
  workers: listValue.optional(),
  level: z.string().min(1).max(32).optional(),
  status: z
    .string()
    .regex(/^([1-5]xx|\d{3})$/, 'status must be a three-digit status or class such as 5xx')
    .optional(),
  q: z.string().max(256).optional(),
})

function validateBaseQuery(q: z.infer<typeof baseQuery>): void {
  if (q.since !== undefined && q.until !== undefined && q.since > q.until)
    throw new OfControlError(400, 'since must be <= until')
  if (q.before !== undefined && q.after !== undefined)
    throw new OfControlError(400, 'before and after are mutually exclusive')
  for (const value of [q.before, q.after])
    if (value !== undefined && !LOG_CURSOR_PATTERN.test(value))
      throw new OfControlError(400, 'Invalid log cursor')
  if (q.status !== undefined && !/^([1-5]xx|\d{3})$/.test(q.status))
    throw new OfControlError(400, 'status must be a three-digit status or class such as 5xx')
}

/**
 * Invocations and stats aggregate every matching row in memory, so an open
 * ended request would scan the whole retention window. Default to the last
 * 24 hours when the caller gives no lower bound.
 */
const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000
const MAX_STATS_BUCKETS = 10_000
function boundWindow(q: { since?: number; until?: number }): void {
  q.until ??= Date.now()
  q.since ??= q.until - DEFAULT_WINDOW_MS
}

const OPS = new Set(['=', '!=', '>', '<', 'contains', 'exists'])
export function parseWhere(input: unknown): LogWhereClause[] {
  return names(input).map((raw) => {
    const match = raw.match(
      /^([A-Za-z0-9_.]{1,128})\s+(=|!=|>|<|contains|exists)(?:\s+([\s\S]*))?$/
    )
    if (!match || !OPS.has(match[2]!)) throw new OfControlError(400, 'Invalid where clause')
    const value = (match[3] ?? '').trim()
    if (match[2] !== 'exists' && !value) throw new OfControlError(400, 'Invalid where clause')
    if (match[2] === 'exists' && value) throw new OfControlError(400, 'Invalid where clause')
    if (value.length > 512) throw new OfControlError(400, 'Invalid where clause')
    return { key: match[1]!, op: match[2] as LogWhereClause['op'], value }
  })
}

function mapRecord(row: WrittenLogRecord) {
  return {
    id: row.id,
    cursor: row.id,
    cellId: row.cellId,
    workerId: row.workerId,
    teamId: row.teamId,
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
    invocationId: row.invocationId,
    meta: row.meta,
    fields: row.fields,
    trigger: row.trigger,
    method: row.method,
    url: row.url,
    cpuMs: row.cpuMs,
    wallMs: row.wallMs,
    scriptVersion: row.scriptVersion,
    clientIp: row.clientIp,
    country: row.country,
    asn: row.asn,
  }
}

async function memberTeams(deps: AdminDeps, login: string): Promise<string[]> {
  const grants = await rows(deps, 'select team_id from plane_team_members where login=$1', [login])
  return grants.map((row) => String(row.team_id)).sort()
}

async function scopeFor(c: Context, deps: AdminDeps, input: { team?: unknown; workers?: unknown }) {
  const requestedTeams = names(input.team)
  const requestedWorkers = names(input.workers)
  const workerToken = c.get('workerToken')
  if (workerToken) return { teamIds: undefined, workerIds: [workerToken.workerId] }
  const keyTeams = c.get('memberApiKey')?.teams
  const member = c.get('member')
  if (member) {
    const teams = await memberTeams(deps, member.login)
    if (!teams.length) throw new OfControlError(403, 'Membership does not grant this operation')
    if (requestedTeams.some((team) => !teams.includes(team))) {
      throw new OfControlError(403, 'Membership does not grant this team')
    }
    // A member API key may narrow the member's teams to a subset. Intersect
    // it here (as the metrics handlers do): the authorizer's path-based team
    // check cannot see the `team`/`workers` query filters on these routes,
    // and an empty intersection must deny rather than fall through to an
    // unbounded logstore filter.
    if (keyTeams) {
      if (requestedTeams.some((team) => !keyTeams.includes(team))) {
        throw new OfControlError(
          403,
          'Member API key does not include this team',
          'OF_MEMBER_API_KEY_SCOPE'
        )
      }
      const allowedTeams = teams.filter((team) => keyTeams.includes(team))
      if (!allowedTeams.length) {
        throw new OfControlError(
          403,
          'Member API key does not include this team',
          'OF_MEMBER_API_KEY_SCOPE'
        )
      }
      return {
        teamIds: requestedTeams.length ? requestedTeams : allowedTeams,
        workerIds: requestedWorkers,
      }
    }
    return { teamIds: requestedTeams.length ? requestedTeams : teams, workerIds: requestedWorkers }
  }
  if (keyTeams) {
    if (requestedTeams.some((team) => !keyTeams.includes(team)) || !keyTeams.length) {
      throw new OfControlError(
        403,
        'Member API key does not include this team',
        'OF_MEMBER_API_KEY_SCOPE'
      )
    }
    return {
      teamIds: requestedTeams.length ? requestedTeams : keyTeams,
      workerIds: requestedWorkers,
    }
  }
  return {
    teamIds: requestedTeams.length ? requestedTeams : undefined,
    workerIds: requestedWorkers,
  }
}

function queryInput(
  _c: Context,
  scope: { teamIds?: string[]; workerIds?: string[] },
  q: z.infer<typeof baseQuery>
) {
  return {
    teamIds: scope.teamIds,
    workerIds: scope.workerIds,
    level: q.level,
    kind: q.kind,
    outcome: undefined,
    q: q.q,
    status: q.status,
    trigger: q.trigger,
    version: q.version,
    country: q.country,
    clientIp: q.clientIp,
    since: q.since,
    until: q.until,
    before: q.before,
    after: q.after,
    limit: q.limit,
    where: parseWhere(q.where),
  }
}

async function resolveApps(deps: AdminDeps, values: unknown): Promise<string[]> {
  const requested = names(values)
  if (!requested.length) return []
  const found = await rows(
    deps,
    `select container_id from plane_containers where container_id=any($1::text[]) or name=any($1::text[])`,
    [requested]
  )
  return found.map((row) => `ctr:${String(row.container_id)}`)
}

function sseFrame(event: string, data: unknown, id?: string): Uint8Array {
  const head = `${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  return new TextEncoder().encode(head)
}

export function registerObservability(app: Hono, deps: AdminDeps): void {
  const tailConnectionCounts = new Map<string, number>()
  const base = '/api/v1/observability'

  app.get(`${base}/settings`, async (c) => {
    if (!deps.logstore) throw new OfControlError(503, 'Log store unavailable')
    // Instance-wide read-only settings (the `PLANE_LOGS_REQUEST_BODY` kill
    // switch and log retention); the caller scope only gates access, the
    // values themselves are not tenant data.
    await scopeFor(c, deps, {})
    return c.json({ data: deps.logstore.observabilitySettings() })
  })

  app.get(`${base}/logs`, async (c) => {
    if (!deps.logstore) throw new OfControlError(503, 'Log store unavailable')
    const q = parse(baseQuery, c.req.query())
    validateBaseQuery(q)
    const scope = await scopeFor(c, deps, q)
    const appWorkers = c.get('workerToken') ? [] : await resolveApps(deps, q.apps)
    const workers = [...(scope.workerIds ?? []), ...appWorkers]
    try {
      const page = deps.logstore.query({
        ...queryInput(c, scope, q),
        workerIds: workers.length ? workers : scope.workerIds,
      })
      return c.json({
        data: {
          logs: page.logs.map(mapRecord),
          hasMore: page.hasMore,
          nextCursor: page.nextCursor,
        },
      })
    } catch (error) {
      if (error instanceof LogWhereError) throw new OfControlError(400, error.message)
      throw error
    }
  })

  app.get(`${base}/invocations`, async (c) => {
    if (!deps.logstore) throw new OfControlError(503, 'Log store unavailable')
    const q = parse(invocationsQuery, c.req.query())
    validateBaseQuery(q)
    if (q.cursor && !/^\d+:[^:]{1,128}$/.test(q.cursor))
      throw new OfControlError(400, 'Invalid invocation cursor')
    boundWindow(q)
    const scope = await scopeFor(c, deps, q)
    try {
      const page = deps.logstore.invocationPage({ ...queryInput(c, scope, q), cursor: q.cursor })
      return c.json({ data: page })
    } catch (error) {
      if (error instanceof LogWhereError) throw new OfControlError(400, error.message)
      throw error
    }
  })

  app.get(`${base}/invocations/:id`, async (c) => {
    if (!deps.logstore) throw new OfControlError(503, 'Log store unavailable')
    const id = parse(z.string().min(1).max(128), c.req.param('id'))
    const q = parse(invocationDetailQuery, c.req.query())
    const scope = await scopeFor(c, deps, q)
    const logs = deps.logstore.invocationRecords(id, {
      ...queryInput(c, scope, { ...q, limit: 1000 }),
      limit: 1000,
    })
    if (!logs.length) throw new OfControlError(404, 'Invocation not found')
    return c.json({ data: { invocationId: id, logs: logs.map(mapRecord) } })
  })

  app.get(`${base}/logs/stats`, async (c) => {
    if (!deps.logstore) throw new OfControlError(503, 'Log store unavailable')
    const q = parse(statsQuery, c.req.query())
    validateBaseQuery(q)
    if (!/^[A-Za-z0-9_.]{1,128}$/.test(q.groupBy)) throw new OfControlError(400, 'Invalid groupBy')
    boundWindow(q)
    if ((q.until! - q.since!) / q.interval > MAX_STATS_BUCKETS)
      throw new OfControlError(
        400,
        `interval too small for the time range (max ${MAX_STATS_BUCKETS} buckets)`
      )
    const scope = await scopeFor(c, deps, q)
    try {
      const buckets = deps.logstore.stats(queryInput(c, scope, q), {
        intervalMs: q.interval,
        groupBy: q.groupBy,
      })
      return c.json({ data: { intervalMs: q.interval, groupBy: q.groupBy, buckets } })
    } catch (error) {
      if (error instanceof LogWhereError) throw new OfControlError(400, error.message)
      throw error
    }
  })

  app.get(`${base}/fields`, async (c) => {
    if (!deps.logstore) throw new OfControlError(503, 'Log store unavailable')
    const q = parse(fieldsQuery, c.req.query())
    const scope = await scopeFor(c, deps, q)
    const keys = deps.logstore.fieldKeys({
      teamIds: scope.teamIds,
      workerIds: scope.workerIds ?? (names(q.workers).length ? names(q.workers) : undefined),
      since: undefined,
      until: undefined,
      hours: q.hours,
    })
    return c.json({ data: { fields: keys, hours: q.hours } })
  })

  app.get(`${base}/tail`, async (c) => {
    if (!deps.logstore || !deps.tailHub) throw new OfControlError(503, 'Log tail unavailable')
    const q = parse(tailQuery, c.req.query())
    const scope = await scopeFor(c, deps, q)
    const teamKey = scope.teamIds?.join(',') || (c.get('workerToken')?.workerId ?? '*')
    const counts = tailConnectionCounts
    if ((counts.get(teamKey) ?? 0) >= 5)
      throw new OfControlError(429, 'Too many concurrent tails for this team')
    counts.set(teamKey, (counts.get(teamKey) ?? 0) + 1)
    const filter = {
      teamIds: scope.teamIds,
      workerIds: scope.workerIds,
      level: q.level,
      status: q.status,
      q: q.q,
    }
    const encoder = new TextEncoder()
    let closed = false
    let heartbeat: ReturnType<typeof setInterval> | undefined
    let unsubscribe = () => {}
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (chunk: Uint8Array) => {
          if (closed) return
          try {
            controller.enqueue(chunk)
          } catch {
            // ignore: the client disconnected; the abort handler closes the stream
            closed = true
          }
        }
        send(encoder.encode(': connected\n\n'))
        let sent = 0
        let dropped = 0
        let windowStart = Date.now()
        const rateLimited = (record: WrittenLogRecord) => {
          const now = Date.now()
          if (now - windowStart >= 1000) {
            windowStart = now
            sent = 0
            if (dropped) {
              send(sseFrame('dropped', { count: dropped }))
              dropped = 0
            }
          }
          if (sent >= 200) {
            dropped++
            return
          }
          sent++
          send(sseFrame('log', mapRecord(record), record.id))
        }
        unsubscribe = deps.tailHub!.subscribe(filter, rateLimited)
        const lastEventId = c.req.header('last-event-id')
        if (lastEventId && LOG_CURSOR_PATTERN.test(lastEventId)) {
          const backlog = deps.logstore!.query({
            teamIds: filter.teamIds,
            workerIds: filter.workerIds,
            level: filter.level,
            status: filter.status,
            q: filter.q,
            after: lastEventId,
            limit: 1000,
          }).logs
          for (const row of backlog) rateLimited(row)
        }
        heartbeat = setInterval(() => send(encoder.encode(': heartbeat\n\n')), 15_000)
        heartbeat.unref?.()
        c.req.raw.signal.addEventListener(
          'abort',
          () => {
            if (heartbeat) clearInterval(heartbeat)
            unsubscribe()
            closed = true
            counts.set(teamKey, Math.max(0, (counts.get(teamKey) ?? 1) - 1))
            try {
              controller.close()
            } catch {
              // ignore: the stream was already closed or cancelled
              closed = true
            }
          },
          { once: true }
        )
      },
      cancel() {
        if (!closed) {
          closed = true
          if (heartbeat) clearInterval(heartbeat)
          unsubscribe()
          counts.set(teamKey, Math.max(0, (counts.get(teamKey) ?? 1) - 1))
        }
      },
    })
    return new Response(stream, {
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      },
    })
  })
}
