import type { Hono } from 'hono'
import { z } from 'zod'
import { AUDIT_ACTOR_KINDS, AUDIT_OUTCOMES, recordAudit } from '../audit.js'
import {
  type AdminDeps,
  parse,
  readJson,
  requireBearerMasterToken,
  requireMasterToken,
} from './context.js'
import { sqlFragment } from '../sqlFragment.js'

/**
 * Audit log read API (docs/security/audit-log.md). Master token only — like
 * key management, no API key, member or worker token may read who did what.
 *
 *   GET  /api/v1/audit-events            filters + cursor pagination
 *   GET  /api/v1/audit-events?format=csv streaming export (also format=json)
 *   POST /api/v1/audit-events            console-side events (login failures,
 *                                        in-panel upgrade triggers); the master
 *                                        bearer token only, never a session
 */

const PAGE_DEFAULT = 100
const PAGE_MAX = 1000
const EXPORT_BATCH = 1000
const EXPORT_MAX_ROWS = 1_000_000

const ident = z.string().min(1).max(300)
export const auditEventsQuery = z
  .object({
    since: z.string().datetime({ offset: true }).optional(),
    until: z.string().datetime({ offset: true }).optional(),
    team: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
      .optional(),
    /** Exact action, or a prefix ending in `.*` (`api_key.*`). */
    action: z
      .string()
      .regex(/^[a-z0-9_.]{1,120}(\.\*)?$/)
      .optional(),
    /** `kind:id`, `kind`, or a bare id. */
    actor: ident.optional(),
    actorKind: z.enum(AUDIT_ACTOR_KINDS).optional(),
    /** `kind` or `kind:id`. */
    resource: ident.optional(),
    outcome: z.enum(AUDIT_OUTCOMES).optional(),
    // A 19-digit cursor above the i64 maximum would overflow the
    // `< $n::bigint` comparison in Postgres and surface as a 500; compare as
    // BigInt at validation time so it is a 400 instead.
    cursor: z
      .string()
      .regex(/^[1-9][0-9]{0,18}$/)
      .refine(
        (value) => /^[1-9][0-9]*$/.test(value) && BigInt(value) <= 9223372036854775807n,
        'cursor exceeds the maximum event id'
      )
      .optional(),
    limit: z.coerce.number().int().min(1).max(PAGE_MAX).optional(),
    format: z.enum(['csv', 'json']).optional(),
  })
  .strict()
type ListQuery = z.infer<typeof auditEventsQuery>

export const reportAuditEventInput = z
  .object({
    action: z.string().regex(/^(console|update)\.[a-z0-9_.]{1,100}$/),
    outcome: z.enum(AUDIT_OUTCOMES).default('success'),
    actorId: z
      .string()
      .regex(/^[A-Za-z0-9_.:@-]{1,100}$/)
      .default('console'),
    sourceIp: z.string().max(64).optional(),
    details: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()

const isKind = (value: string): boolean => (AUDIT_ACTOR_KINDS as readonly string[]).includes(value)

function whereOf(q: ListQuery): { sql: string; values: unknown[] } {
  const clauses: string[] = []
  const values: unknown[] = []
  const add = (clause: string, ...v: unknown[]) => {
    let text = clause
    for (const value of v) {
      values.push(value)
      text = text.replace('?', `$${values.length}`)
    }
    clauses.push(text)
  }
  if (q.since) add('occurred_at >= ?', q.since)
  if (q.until) add('occurred_at < ?', q.until)
  if (q.team) add('team_id = ?', q.team)
  if (q.action?.endsWith('.*'))
    add("action like ? escape '\\'", q.action.slice(0, -1).replaceAll('_', '\\_') + '%')
  else if (q.action) add('action = ?', q.action)
  if (q.actorKind) add('actor_kind = ?', q.actorKind)
  if (q.actor) {
    const split = q.actor.indexOf(':')
    const kind = split > 0 ? q.actor.slice(0, split) : ''
    if (kind && isKind(kind)) add('actor_kind = ? and actor_id = ?', kind, q.actor.slice(split + 1))
    else if (isKind(q.actor)) add('actor_kind = ?', q.actor)
    else add('actor_id = ?', q.actor)
  }
  if (q.resource) {
    const split = q.resource.indexOf(':')
    if (split > 0)
      add(
        'resource_kind = ? and resource_id = ?',
        q.resource.slice(0, split),
        q.resource.slice(split + 1)
      )
    else add('resource_kind = ?', q.resource)
  }
  if (q.outcome) add('outcome = ?', q.outcome)
  return { sql: clauses.length ? clauses.join(' and ') : 'true', values }
}

const COLUMNS = `id::text as id, occurred_at, actor_kind, actor_id, team_id, action, resource_kind,
  resource_id, outcome, request_id, source_ip, details`

interface EventRow {
  id: string
  occurred_at: Date
  actor_kind: string
  actor_id: string
  team_id: string | null
  action: string
  resource_kind: string
  resource_id: string
  outcome: string
  request_id: string | null
  source_ip: string | null
  details: Record<string, unknown>
}

const mapEvent = (r: EventRow) => ({
  id: r.id,
  occurredAt: new Date(r.occurred_at).toISOString(),
  actor: { kind: r.actor_kind, id: r.actor_id },
  teamId: r.team_id,
  action: r.action,
  resource: { kind: r.resource_kind, id: r.resource_id },
  outcome: r.outcome,
  requestId: r.request_id,
  sourceIp: r.source_ip,
  details: r.details ?? {},
})

async function page(
  deps: AdminDeps,
  q: ListQuery,
  cursor: string | undefined,
  limit: number
): Promise<EventRow[]> {
  const where = whereOf(q)
  const values = [...where.values]
  let sql = where.sql
  if (cursor) {
    values.push(cursor)
    sql += ` and id < $${values.length}::bigint`
  }
  values.push(limit)
  const { rows } = await deps.pool.query<EventRow>(
    `select ${sqlFragment(COLUMNS)} from plane_audit_events where ${sqlFragment(sql)} order by id desc limit $${sqlFragment(values.length)}`,
    values
  )
  return rows
}

export const CSV_HEADER = [
  'id',
  'occurred_at',
  'actor_kind',
  'actor_id',
  'team_id',
  'action',
  'resource_kind',
  'resource_id',
  'outcome',
  'request_id',
  'source_ip',
  'details',
]

/** RFC 4180 quoting plus a spreadsheet formula-injection guard: a cell that
 * starts with `= + - @` (or a control character) is prefixed with `'`. */
export function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+\-@\t\r]/.test(text)) text = "'" + text
  return /[",\r\n']/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

export function csvRow(r: EventRow): string {
  return (
    [
      r.id,
      new Date(r.occurred_at).toISOString(),
      r.actor_kind,
      r.actor_id,
      r.team_id,
      r.action,
      r.resource_kind,
      r.resource_id,
      r.outcome,
      r.request_id,
      r.source_ip,
      JSON.stringify(r.details ?? {}),
    ]
      .map(csvCell)
      .join(',') + '\r\n'
  )
}

function exportStream(deps: AdminDeps, q: ListQuery, format: 'csv' | 'json'): ReadableStream {
  const encoder = new TextEncoder()
  let cursor = q.cursor
  let sent = 0
  let started = false
  let done = false
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!started) {
          started = true
          controller.enqueue(encoder.encode(format === 'csv' ? CSV_HEADER.join(',') + '\r\n' : '['))
        }
        if (done) return
        const batch = Math.min(EXPORT_BATCH, EXPORT_MAX_ROWS - sent)
        const list = batch > 0 ? await page(deps, q, cursor, batch) : []
        let chunk = ''
        for (const r of list) {
          chunk +=
            format === 'csv' ? csvRow(r) : (sent === 0 ? '\n' : ',\n') + JSON.stringify(mapEvent(r))
          sent += 1
        }
        if (chunk) controller.enqueue(encoder.encode(chunk))
        cursor = list.at(-1)?.id ?? cursor
        if (list.length < batch || sent >= EXPORT_MAX_ROWS) {
          done = true
          if (format === 'json') controller.enqueue(encoder.encode('\n]\n'))
          controller.close()
        }
      } catch (error) {
        controller.error(error)
      }
    },
  })
}

export function registerAudit(app: Hono, deps: AdminDeps): void {
  // Hard master-token gate, independent of the scope matrix (where
  // `audit-events` is also a master-only segment).
  app.use('/api/v1/audit-events', async (c, next) => {
    if (c.req.method === 'POST') {
      // Reporting trusts caller-supplied actor identity, so only the bearer
      // master token qualifies: an admin console session (the master
      // principal) is refused here even though it may read the log below.
      // The console server is the only legitimate reporter.
      requireBearerMasterToken(
        c,
        deps,
        'OF_AUDIT_MASTER_ONLY',
        'The audit log requires the master admin token'
      )
    } else {
      // An MCP session delegating the master credential still reads only
      // through its own identity check above; the master-principal flag is the
      // gate.
      requireMasterToken(
        c,
        deps,
        'OF_AUDIT_MASTER_ONLY',
        'The audit log requires the master admin token'
      )
    }
    await next()
  })

  app.get('/api/v1/audit-events', async (c) => {
    const q = parse(auditEventsQuery, c.req.query())
    if (q.format) {
      const { format, cursor, limit, ...filters } = q
      await recordAudit(c, {
        action: 'audit.export',
        resourceKind: 'audit_event',
        details: { format, filters, ...(cursor ? { cursor } : {}), ...(limit ? { limit } : {}) },
      })
      const stamp = new Date().toISOString().replaceAll(':', '').replace(/\..*$/, '')
      return new Response(exportStream(deps, q, q.format), {
        headers: {
          'content-type':
            q.format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8',
          'content-disposition': `attachment; filename="audit-events-${stamp}.${q.format}"`,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      })
    }
    const limit = q.limit ?? PAGE_DEFAULT
    const list = await page(deps, q, q.cursor, limit + 1)
    const more = list.length > limit
    const events = (more ? list.slice(0, limit) : list).map(mapEvent)
    return c.json({
      data: { events, nextCursor: more ? (events.at(-1)?.id ?? null) : null },
    })
  })

  // Events that happen outside the plane process (console Basic-auth
  // failures, in-panel upgrade triggers). Restricted to `console.*` and
  // `update.*` so this cannot be used to forge plane-side history.
  app.post('/api/v1/audit-events', async (c) => {
    // Re-checked here as well as in the middleware above, so the handler
    // stays bearer-only even if the middleware registration changes.
    requireBearerMasterToken(
      c,
      deps,
      'OF_AUDIT_MASTER_ONLY',
      'The audit log requires the master admin token'
    )
    const body = parse(reportAuditEventInput, await readJson(c))
    await recordAudit(c, {
      action: body.action,
      outcome: body.outcome,
      resourceKind: body.action.split('.')[0]!,
      actor: { kind: 'admin', id: body.actorId },
      details: {
        ...body.details,
        reportedBy: 'console',
        ...(body.sourceIp ? { clientIp: body.sourceIp } : {}),
      },
    })
    return c.json({ data: { recorded: true } }, 201)
  })
}
