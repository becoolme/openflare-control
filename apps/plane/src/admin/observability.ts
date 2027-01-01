import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { type AdminDeps, parse, rows, type Row } from './context.js'
import {
  ADMIN_USER_COLUMNS,
  ADMIN_USER_JOIN,
  adminSessionLive,
  legacyBasicPermitted,
} from './authSessions.js'
import { memberCredentialUsable } from '../mfa/store.js'
import {
  observabilityLogRecord,
  LogWhereError,
  LOG_CURSOR_PATTERN,
  MAX_AGGREGATION_WINDOW_MS,
  MAX_STATS_BUCKETS,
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
/** Boolean query flag spelled as a string on the wire. */
const boolQueryParam = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1')
  .optional()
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
  // Internal runtime poll rows are excluded by default; `kind=internal`
  // returns only those rows, `includeInternal=true` returns them mixed
  // with application rows.
  includeInternal: boolQueryParam,
  status: z.string().min(1).max(8).optional(),
  trigger: z.string().min(1).max(32).optional(),
  version: z.string().min(1).max(128).optional(),
  country: z.string().min(1).max(32).optional(),
  clientIp: z.string().min(1).max(128).optional(),
  path: z.string().min(1).max(512).optional(),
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
  kind: z.string().min(1).max(32).optional(),
  includeInternal: boolQueryParam,
  status: z
    .string()
    .regex(/^([1-5]xx|\d{3})$/, 'status must be a three-digit status or class such as 5xx')
    .optional(),
  q: z.string().max(256).optional(),
})

const OPERATIONS_CURSOR = /^\d{1,20}:[0-9a-fA-F-]{36}$/

const KV_OP_KINDS = [
  'KV_GET',
  'KV_PUT',
  'KV_DELETE',
  'KV_LIST',
  'KV_BULK_PUT',
  'KV_BULK_DELETE',
] as const
const R2_OP_KINDS = ['R2_LIST', 'R2_HEAD', 'R2_GET', 'R2_PUT', 'R2_DELETE', 'R2_STATS'] as const
const QUEUE_OP_KINDS = [
  'QUEUE_SEND',
  'QUEUE_PULL',
  'QUEUE_ACK',
  'QUEUE_HTTP_CONFIG',
  'QUEUE_CONFIG',
] as const
const GENERIC_D1_OP_KINDS = ['EXPORT', 'IMPORT', 'DROP'] as const
const D1_OP_KINDS = ['EXECUTE', 'MIGRATIONS_APPLY', 'PROMOTE', 'TIME_TRAVEL', 'TAKEOVER'] as const
const CELL_CHANNEL_OP_KINDS = [
  ...KV_OP_KINDS,
  ...R2_OP_KINDS,
  ...QUEUE_OP_KINDS,
  'EXPORT',
  'IMPORT',
] as const

const sqlList = (values: readonly string[]) => values.map((value) => `'${value}'`).join(',')
const KV_KIND_SQL = sqlList(KV_OP_KINDS)
const R2_KIND_SQL = sqlList(R2_OP_KINDS)
const QUEUE_KIND_SQL = sqlList(QUEUE_OP_KINDS)
const D1_KIND_SQL = sqlList(D1_OP_KINDS)
const CELL_CHANNEL_KIND_SQL = sqlList(CELL_CHANNEL_OP_KINDS)
const MANAGEMENT_OP_KINDS = [
  ...KV_OP_KINDS,
  ...R2_OP_KINDS,
  ...D1_OP_KINDS,
  ...GENERIC_D1_OP_KINDS,
  ...QUEUE_OP_KINDS,
] as const

const REDACTED_CELL_PAYLOAD_SQL = `
  case
    when o.kind in (${KV_KIND_SQL}) or o.kind in (${R2_KIND_SQL}) then
      jsonb_strip_nulls(jsonb_build_object(
        'key', o.payload->'key',
        'prefix', o.payload->'prefix',
        'keys', o.payload->'keys',
        'entries', case
          when o.kind = 'KV_BULK_PUT' and jsonb_typeof(o.payload->'entries') = 'array' then
            (select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('key', entry.value->'key')))
               from jsonb_array_elements(o.payload->'entries') as entry)
        end
      ))
    when o.kind = 'QUEUE_SEND' then
      jsonb_strip_nulls(jsonb_build_object(
        'messageCount', case
          when jsonb_typeof(o.payload->'messages') = 'array'
            then jsonb_array_length(o.payload->'messages')
        end
      ))
    when o.kind in ('EXPORT','IMPORT') then
      jsonb_strip_nulls(jsonb_build_object(
        'tableCount', case
          when jsonb_typeof(o.payload->'tables') = 'array'
            then jsonb_array_length(o.payload->'tables')
        end
      ))
    else null
  end`
const REDACTED_D1_PAYLOAD_SQL = `
  case
    when o.kind = 'MIGRATIONS_APPLY' then
      jsonb_strip_nulls(jsonb_build_object(
        'migrationCount', case
          when jsonb_typeof(o.payload->'migrations') = 'array'
            then jsonb_array_length(o.payload->'migrations')
        end
      ))
    else null
  end`

export const operationsQuery = z.object({
  team: listValue.optional(),
  cell: listValue.optional(),
  resource: z.enum(['kv', 'r2', 'd1', 'queue']).optional(),
  kind: z.enum(MANAGEMENT_OP_KINDS).optional(),
  status: z.enum(['PENDING', 'DONE', 'FAILED', 'EXPIRED']).optional(),
  apiKey: z.string().min(1).max(128).optional(),
  since: time.optional(),
  until: time.optional(),
  before: z.string().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
})

function validateOperationsQuery(q: z.infer<typeof operationsQuery>): void {
  if (q.since !== undefined && q.until !== undefined && q.since > q.until)
    throw new OfControlError(400, 'since must be <= until')
  if (q.before !== undefined && !OPERATIONS_CURSOR.test(q.before))
    throw new OfControlError(400, 'Invalid operation cursor')
  if (q.before !== undefined) {
    // The micros prefix is compared against a Postgres bigint. A 20-digit
    // value above the i64 maximum loses precision through `Number()` and
    // overflows the cast — reject it as BigInt so it is a 400, not a 500.
    const micros = q.before.slice(0, q.before.indexOf(':'))
    if (BigInt(micros) > 9223372036854775807n)
      throw new OfControlError(400, 'Invalid operation cursor')
  }
}

function timestampMs(value: unknown): number | null {
  if (value == null) return null
  const ms = value instanceof Date ? value.getTime() : new Date(String(value)).getTime()
  return Number.isFinite(ms) ? ms : null
}

function timestampIso(value: unknown): string | null {
  const ms = timestampMs(value)
  return ms == null ? null : new Date(ms).toISOString()
}

/** Does the presenting credential hold this resource scope? Console sessions
 * and the master principal carry no scope list and therefore retain their
 * existing full management access; scoped operator/member keys must grant the
 * exact scope (or `*`) before object names are disclosed. */
function credentialHasScope(c: Context, scope: string | null): boolean {
  if (scope == null) return false
  const scopes = c.get('memberApiKey')?.scopes ?? c.get('apiKey')?.scopes
  if (!scopes) return true
  return scopes.includes('*') || scopes.includes(scope)
}

/** Extract only non-secret addressing metadata. Payloads contain values,
 * message bodies and SQL text; none of those fields may be copied into the
 * observability response, including for fully privileged callers. */
function operationTarget(
  kind: string,
  payload: unknown,
  namesVisible: boolean
): Record<string, unknown> | null {
  if (payload == null || typeof payload !== 'object' || Array.isArray(payload)) {
    return null
  }
  const p = payload as Record<string, unknown>
  const stringValue = (key: string) => (typeof p[key] === 'string' ? (p[key] as string) : undefined)
  if (kind.startsWith('KV_') || kind.startsWith('R2_')) {
    if (!namesVisible) return null
    const key = stringValue('key')
    const prefix = stringValue('prefix')
    const allKeys = Array.isArray(p.keys)
      ? p.keys.filter((value): value is string => typeof value === 'string')
      : undefined
    const out: Record<string, unknown> = {}
    if (key !== undefined) out.key = key
    if (prefix !== undefined) out.prefix = prefix
    if (allKeys?.length) {
      out.keys = allKeys.slice(0, 100)
      out.keyCount = allKeys.length
    }
    if (kind === 'KV_BULK_PUT' && Array.isArray(p.entries)) {
      const entryKeys = p.entries.flatMap((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return []
        const entryKey = (entry as Record<string, unknown>).key
        return typeof entryKey === 'string' ? [entryKey] : []
      })
      if (entryKeys.length) {
        out.keys = entryKeys.slice(0, 100)
        out.keyCount = entryKeys.length
      }
    }
    return Object.keys(out).length ? out : null
  }
  if (kind === 'QUEUE_SEND') {
    const messages = typeof p.messageCount === 'number' ? p.messageCount : undefined
    return messages === undefined ? null : { messageCount: messages }
  }
  if (kind === 'MIGRATIONS_APPLY') {
    const migrations = typeof p.migrationCount === 'number' ? p.migrationCount : undefined
    return migrations === undefined ? null : { migrationCount: migrations }
  }
  if (kind === 'EXPORT' || kind === 'IMPORT') {
    const tables = typeof p.tableCount === 'number' ? p.tableCount : undefined
    return tables === undefined ? null : { tableCount: tables }
  }
  return null
}

function operationsSql(
  q: z.infer<typeof operationsQuery>,
  scope: { teamIds?: string[] }
): { sql: string; values: unknown[] } {
  const values: unknown[] = []
  const param = (value: unknown) => `$${values.push(value)}`
  const where: string[] = []
  let teamPrefilter = ''
  if (scope.teamIds) {
    const teamParam = param(scope.teamIds)
    where.push(`team_id = any(${teamParam}::text[])`)
    teamPrefilter = `(o.team_id is null or o.team_id = any(${teamParam}::text[]))`
  }
  const cells = names(q.cell)
  if (cells.length) where.push(`cell_id = any(${param(cells)}::text[])`)
  if (q.resource) where.push(`resource_type = ${param(q.resource)}`)
  if (q.kind) where.push(`kind = ${param(q.kind)}`)
  if (q.status) where.push(`status = ${param(q.status)}`)
  if (q.apiKey) {
    const needle = param(q.apiKey)
    where.push(
      `submitter_kind in ('api_key','extension','member_api_key') and (submitter_id = ${needle} or position(lower(${needle}) in lower(coalesce(submitter_label,''))) > 0)`
    )
  }
  if (q.since !== undefined) {
    where.push(`created_at >= to_timestamp((${param(q.since)}::double precision) / 1000.0)`)
  }
  if (q.until !== undefined) {
    where.push(`created_at <= to_timestamp((${param(q.until)}::double precision) / 1000.0)`)
  }
  if (q.before) {
    const [createdMicros, id] = q.before.split(':') as [string, string]
    // Pass the micros as the digit string it arrived as: routing it through
    // `Number()` drops precision above 2^53 before the bigint cast ever runs.
    where.push(`(created_micros, id) < (${param(createdMicros)}::bigint, ${param(id)})`)
  }
  const limit = param(q.limit + 1)
  const filterSql = where.length ? `where ${where.join(' and ')}` : ''
  const cellKinds = CELL_CHANNEL_KIND_SQL
  const cellBranchUseful =
    !q.kind || q.kind === 'DROP' || (CELL_CHANNEL_OP_KINDS as readonly string[]).includes(q.kind)
  const d1BranchUseful =
    (!q.resource || q.resource === 'd1') &&
    (!q.kind || (D1_OP_KINDS as readonly string[]).includes(q.kind))
  const sql = `
    with cell_page as (
      select *
        from (
          select
        o.id,
        o.cell_id,
        o.created_at,
        floor(extract(epoch from o.created_at) * 1000000)::bigint as created_micros,
        o.finished_at,
        o.expires_at,
        o.kind,
        case
          when o.status = 'PENDING' and o.expires_at is not null and o.expires_at <= now()
            then 'EXPIRED'
          else o.status
        end as status,
        case
          when o.status = 'PENDING' and o.expires_at is not null and o.expires_at <= now()
            then coalesce(o.error, 'operation expired before completion')
          else o.error
        end as error,
        case
          when o.kind in (${KV_KIND_SQL}) then 'kv'
          when o.kind in (${R2_KIND_SQL}) then 'r2'
          when o.kind in (${QUEUE_KIND_SQL}) then 'queue'
          when o.kind in ('EXPORT','IMPORT') then 'd1'
          when o.kind = 'DROP' then
            case o.payload->>'kind' when 'queue' then 'queue' when 'd1' then 'd1' end
        end as resource_type,
        coalesce(o.team_id, kv.team_id, r2.team_id, queue.team_id, d1.team_id, nullif(o.payload->>'tenantId', '')) as team_id,
        case
          when o.kind in (${KV_KIND_SQL}) then coalesce(kv.namespace_id, o.resource_key)
          when o.kind in (${R2_KIND_SQL}) then coalesce(r2.bucket_name, o.resource_key)
          when o.kind in (${QUEUE_KIND_SQL}) or (o.kind = 'DROP' and o.payload->>'kind' = 'queue')
            then coalesce(queue.queue_id, o.resource_key)
          else o.resource_key
        end as resource_id,
        case
          when o.kind in (${KV_KIND_SQL}) then kv.title
          when o.kind in (${R2_KIND_SQL}) then r2.bucket_name
          when o.kind in (${QUEUE_KIND_SQL}) or (o.kind = 'DROP' and o.payload->>'kind' = 'queue')
            then queue.name
          else d1.name
        end as resource_name,
        (${REDACTED_CELL_PAYLOAD_SQL}) as payload,
        o.submitter_kind,
        o.submitter_id,
        o.submitter_label
      from plane_cell_ops o
      left join plane_kv_namespaces kv
        on kv.cluster_id = o.cell_id and kv.physical_id = o.resource_key
       and o.kind in (${KV_KIND_SQL})
      left join plane_r2_buckets r2
        on r2.cluster_id = o.cell_id and r2.bucket_id = o.resource_key
       and o.kind in (${R2_KIND_SQL})
      left join plane_queues queue
        on queue.cluster_id = o.cell_id and queue.queue_id = o.resource_key
       and (o.kind in (${QUEUE_KIND_SQL}) or (o.kind = 'DROP' and o.payload->>'kind' = 'queue'))
      left join plane_d1_databases d1
        on d1.cluster_id = o.cell_id and d1.database_id = o.resource_key
       and (o.kind in ('EXPORT','IMPORT') or (o.kind = 'DROP' and o.payload->>'kind' = 'd1'))
      where (o.kind in (${cellKinds})
         or (o.kind = 'DROP' and o.payload->>'kind' in ('d1','queue')))
        ${cellBranchUseful ? '' : 'and false'}
        ${teamPrefilter ? `and ${teamPrefilter}` : ''}
        ) cell_operations
     ${filterSql}
     order by created_at desc, id desc
     limit ${limit}
    ),
    d1_page as (
      select *
        from (
          select
        o.id,
        o.cell_id,
        o.created_at,
        floor(extract(epoch from o.created_at) * 1000000)::bigint as created_micros,
        o.finished_at,
        o.expires_at,
        o.kind,
        case
          when o.status = 'PENDING' and o.expires_at is not null and o.expires_at <= now()
            then 'EXPIRED'
          else o.status
        end as status,
        case
          when o.status = 'PENDING' and o.expires_at is not null and o.expires_at <= now()
            then coalesce(o.error, 'operation expired before completion')
          else o.error
        end as error,
        'd1' as resource_type,
        coalesce(o.team_id, d1.team_id) as team_id,
        o.database_id as resource_id,
        d1.name as resource_name,
        (${REDACTED_D1_PAYLOAD_SQL}) as payload,
        o.submitter_kind,
        o.submitter_id,
        o.submitter_label
      from plane_d1_ops o
      left join plane_d1_databases d1
        on d1.cluster_id = o.cell_id and d1.database_id = o.database_id
      where o.kind in (${D1_KIND_SQL})
        ${d1BranchUseful ? '' : 'and false'}
        ${teamPrefilter ? `and ${teamPrefilter}` : ''}
        ) d1_operations
     ${filterSql}
     order by created_at desc, id desc
     limit ${limit}
    ),
    operations as (
      select * from cell_page
      union all
      select * from d1_page
    )
    select *
      from operations
     order by created_at desc, id desc
     limit ${limit}`
  return { sql, values }
}

const SAFE_FIXED_OPERATION_ERRORS = new Set([
  'operation expired before completion',
  'dispatch deadline passed',
])

function operationError(kind: string, resourceType: string, error: unknown): string | null {
  if (error == null) return null
  const text = String(error)
  if (SAFE_FIXED_OPERATION_ERRORS.has(text)) return text
  const code = /^[A-Z][A-Z0-9_]{0,80}(?=:|$)/.exec(text)?.[0]
  if (kind.startsWith('KV_')) return code?.startsWith('KV_') ? code : 'KV operation failed'
  if (kind.startsWith('R2_')) return code?.startsWith('R2_') ? code : 'R2 operation failed'
  if (kind.startsWith('QUEUE_')) {
    return code?.startsWith('QUEUE_') ? code : 'Queue operation failed'
  }
  if (resourceType === 'd1') {
    return code?.startsWith('OF_') ? code : 'D1 operation failed; error details redacted'
  }
  return 'Operation failed'
}

function mapOperation(c: Context, row: Row): Record<string, unknown> {
  const kind = String(row.kind)
  const resourceType = String(row.resource_type)
  const nameScope = kind.startsWith('KV_') ? 'kv:read' : kind.startsWith('R2_') ? 'r2:read' : null
  const namesVisible = nameScope !== null && credentialHasScope(c, nameScope)
  const createdMs = timestampMs(row.created_at)
  const finishedMs = timestampMs(row.finished_at)
  return {
    id: String(row.id),
    cellId: String(row.cell_id),
    teamId: row.team_id == null ? null : String(row.team_id),
    resource: {
      type: resourceType,
      id: row.resource_id == null ? null : String(row.resource_id),
      name: row.resource_name == null ? null : String(row.resource_name),
    },
    kind,
    status: String(row.status),
    error: operationError(kind, resourceType, row.error),
    createdAt: timestampIso(row.created_at),
    finishedAt: timestampIso(row.finished_at),
    expiresAt: timestampIso(row.expires_at),
    latencyMs: createdMs != null && finishedMs != null ? Math.max(0, finishedMs - createdMs) : null,
    submitter: {
      kind: row.submitter_kind == null ? null : String(row.submitter_kind),
      id: row.submitter_id == null ? null : String(row.submitter_id),
      label: row.submitter_label == null ? null : String(row.submitter_label),
    },
    target: operationTarget(kind, row.payload, namesVisible),
  }
}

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
 * Invocations and stats aggregate matching rows, so an open ended request
 * would scan the whole retention window. Default to the last 24 hours when
 * the caller gives no lower bound, and reject windows older or wider than
 * the fixed aggregation maximum before any store lookup happens. The store
 * enforces the same caps (plus grouped-row and distinct-group limits for
 * stats) for non-HTTP callers.
 */
const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000
function boundWindow(q: { since?: number; until?: number }): void {
  q.until ??= Date.now()
  q.since ??= q.until - DEFAULT_WINDOW_MS
  if (
    q.since < Date.now() - MAX_AGGREGATION_WINDOW_MS ||
    q.until - q.since > MAX_AGGREGATION_WINDOW_MS
  ) {
    throw new OfControlError(
      400,
      `aggregation window exceeds the maximum of ${MAX_AGGREGATION_WINDOW_MS / DEFAULT_WINDOW_MS} days`
    )
  }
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
  return observabilityLogRecord(row)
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
    // A member API key narrows the member's teams to its recorded subset; the
    // intersection is the same one per-request authorization applies. The
    // authorizer's path-based team check cannot see the `team`/`workers`
    // query filters on these routes, so a team outside the key, or an empty
    // intersection, must deny here rather than fall through to an unbounded
    // logstore filter.
    if (keyTeams && requestedTeams.some((team) => !keyTeams.includes(team))) {
      throw new OfControlError(
        403,
        'Member API key does not include this team',
        'OF_MEMBER_API_KEY_SCOPE'
      )
    }
    if (requestedTeams.some((team) => !teams.includes(team))) {
      throw new OfControlError(403, 'Membership does not grant this team')
    }
    const allowedTeams = keyTeams ? teams.filter((team) => keyTeams.includes(team)) : teams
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
    includeInternal: q.includeInternal,
    outcome: undefined,
    q: q.q,
    status: q.status,
    trigger: q.trigger,
    version: q.version,
    country: q.country,
    clientIp: q.clientIp,
    path: q.path,
    since: q.since,
    until: q.until,
    before: q.before,
    after: q.after,
    limit: q.limit,
    where: parseWhere(q.where),
  }
}

async function resolveApps(
  deps: AdminDeps,
  values: unknown,
  teamIds?: readonly string[]
): Promise<string[]> {
  const requested = names(values)
  if (!requested.length) return []
  const found = await rows(
    deps,
    `select container_id from plane_containers
      where deleted_at is null
        and (container_id=any($1::text[]) or name=any($1::text[]))
        and ($2::text[] is null or team_id = any($2::text[]))`,
    [requested, teamIds ?? null]
  )
  return found.map((row) => `ctr:${String(row.container_id)}`)
}

function sseFrame(event: string, data: unknown, id?: string): Uint8Array {
  const head = `${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  return new TextEncoder().encode(head)
}

/** Heartbeat cadence of the live tail; also its re-authorization cadence. */
export const TAIL_HEARTBEAT_MS = 15_000
/** Live tail records held while a Last-Event-ID backlog is read through the
 * reader worker, bounded so a slow backlog cannot grow memory without limit. */
const MAX_PENDING_TAIL_REPLAY = 1_000

/** Bytes one tail may buffer for a consumer that stops reading. Frames past
 * it are dropped and counted instead of queued in plane-process memory. */
export const TAIL_QUEUE_BYTES = 256 * 1024

const stringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []

const epochMs = (value: unknown): number | null => {
  if (value == null) return null
  const ms = value instanceof Date ? value.getTime() : new Date(value as string).getTime()
  return Number.isFinite(ms) ? ms : null
}

const hasObservabilityRead = (scopes: readonly string[]): boolean =>
  scopes.includes('*') || scopes.includes('observability:read')

/**
 * The presenting credential of one tail connection, captured when the stream
 * opens. A tail is long-lived, so the handler re-proves this snapshot against
 * current database state on every heartbeat and ends the stream when the
 * proof fails (revoked/expired credential, disabled key policy, revoked
 * member, rotated credential, or a team grant the snapshot relies on).
 */
export interface TailPrincipalSnapshot {
  /** Effective teams the stream was opened for (member principals only). */
  scopeTeamIds?: string[]
  memberLogin?: string
  memberCredentialHash?: string
  /** Direct `ofm_` credential presented as HTTP Basic (never a session/key). */
  directMemberBasic?: boolean
  memberKeyId?: string
  memberKeyExpiresAtMs?: number | null
  consoleSession?: { idHash: string; kind: 'admin' | 'member'; login: string }
  apiKeyId?: string
  apiKeyExpiresAtMs?: number | null
  workerToken?: { id: string; workerId: string }
}

export function captureTailPrincipal(c: Context, scopeTeamIds?: string[]): TailPrincipalSnapshot {
  const session = c.get('consoleSession')
  const member = c.get('member')
  const memberKey = c.get('memberApiKey')
  const apiKey = c.get('apiKey')
  const workerToken = c.get('workerToken')
  return {
    scopeTeamIds: scopeTeamIds ? [...scopeTeamIds] : undefined,
    memberLogin: session?.login ?? member?.login ?? memberKey?.login,
    memberCredentialHash: member?.credentialHash,
    directMemberBasic:
      !session && !memberKey && !!member
        ? (c.req.header('authorization')?.startsWith('Basic ') ?? false)
        : undefined,
    memberKeyId: memberKey?.id,
    memberKeyExpiresAtMs: memberKey ? epochMs(memberKey.expiresAt) : null,
    consoleSession: session
      ? { idHash: session.idHash, kind: session.kind, login: session.login }
      : undefined,
    apiKeyId: apiKey?.id,
    apiKeyExpiresAtMs: apiKey ? epochMs(apiKey.expiresAt) : null,
    workerToken: workerToken ? { id: workerToken.id, workerId: workerToken.workerId } : undefined,
  }
}

/**
 * Whether the credential that opened a tail still authorizes the team scope
 * it captured. Mirrors the per-request authorizers: a console session must be
 * unrevoked, unexpired (absolute and idle) and still match the credential
 * fingerprint it was opened under; a member key must be unrevoked, unexpired,
 * policy-enabled, scope-admitted and owned by an unrevoked member; a direct
 * member credential must be the member's current credential and still usable
 * in the form it was presented. The master token carries no database state
 * to re-prove. Team grants are then re-read and intersected with a member
 * key's team subset, exactly as {@link scopeFor} computes them.
 */
export async function tailAuthorizationStillValid(
  deps: AdminDeps,
  snapshot: TailPrincipalSnapshot
): Promise<boolean> {
  let keyTeams: string[] | null = null
  let memberLogin = snapshot.memberLogin
  const session = snapshot.consoleSession
  if (session) {
    if (session.kind === 'member') {
      const [row] = await rows(
        deps,
        `select s.credential_fingerprint
           from plane_console_sessions s
           join plane_members m
             on m.login = s.login and m.revoked_at is null
            and m.credential_hash = s.credential_fingerprint
          where s.id_hash=$1 and s.principal_kind='member' and s.login=$2
            and s.revoked_at is null and s.expires_at > now() and s.idle_expires_at > now()`,
        [session.idHash, session.login]
      )
      if (!row) return false
      if (
        snapshot.memberCredentialHash &&
        String(row.credential_fingerprint) !== snapshot.memberCredentialHash
      )
        return false
      memberLogin = session.login
    } else {
      const [row] = await rows(
        deps,
        `select s.credential_fingerprint, ${ADMIN_USER_COLUMNS}
           from plane_console_sessions s
           ${ADMIN_USER_JOIN}
          where s.id_hash=$1 and s.principal_kind='admin' and s.login=$2
            and s.revoked_at is null and s.expires_at > now() and s.idle_expires_at > now()`,
        [session.idHash, session.login]
      )
      if (!row || !adminSessionLive(deps, row)) return false
      memberLogin = undefined
    }
  } else if (snapshot.memberKeyId) {
    if (!snapshot.memberLogin) return false
    const [row] = await rows(
      deps,
      `select k.scopes, k.team_ids
         from plane_member_api_keys k
         join plane_members m on m.login = k.login and m.revoked_at is null
        where k.id=$1 and k.login=$2 and k.revoked_at is null and k.expires_at > now()`,
      [snapshot.memberKeyId, snapshot.memberLogin]
    )
    if (!row) return false
    if (!hasObservabilityRead(stringArray(row.scopes))) return false
    const [policy] = await rows(deps, 'select enabled from plane_member_api_key_policy where id=1')
    if (policy && policy.enabled === false) return false
    keyTeams = row.team_ids == null ? null : stringArray(row.team_ids)
  } else if (snapshot.apiKeyId) {
    const [row] = await rows(
      deps,
      `select scopes from plane_api_keys
        where id=$1 and revoked_at is null and (expires_at is null or expires_at > now())`,
      [snapshot.apiKeyId]
    )
    if (!row || !hasObservabilityRead(stringArray(row.scopes))) return false
  } else if (snapshot.workerToken) {
    const [row] = await rows(
      deps,
      `select t.scopes from plane_worker_tokens t
         join plane_workers w on w.id = t.worker_id and w.cluster_id = t.cell_id
        where t.id=$1 and t.worker_id=$2 and t.revoked_at is null and t.expires_at > now()`,
      [snapshot.workerToken.id, snapshot.workerToken.workerId]
    )
    if (!row || !stringArray(row.scopes).includes('logs:read')) return false
  } else if (snapshot.memberLogin) {
    const [row] = await rows(
      deps,
      'select credential_hash from plane_members where login=$1 and revoked_at is null',
      [snapshot.memberLogin]
    )
    if (
      !row ||
      !snapshot.memberCredentialHash ||
      String(row.credential_hash) !== snapshot.memberCredentialHash
    )
      return false
    if (snapshot.directMemberBasic) {
      if (!(await legacyBasicPermitted(deps, { kind: 'member', login: snapshot.memberLogin })))
        return false
    } else if (!(await memberCredentialUsable(deps.pool, snapshot.memberLogin))) return false
  }
  if (memberLogin && snapshot.scopeTeamIds?.length) {
    const current = await memberTeams(deps, memberLogin)
    const allowed = keyTeams ? current.filter((team) => keyTeams!.includes(team)) : current
    if (snapshot.scopeTeamIds.some((team) => !allowed.includes(team))) return false
  }
  return true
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

  app.get(`${base}/operations`, async (c) => {
    // Worker tokens are admitted to the observability prefix for worker logs,
    // but management operations have no worker row to narrow them to. They are
    // operator/member audit data, not a worker credential surface.
    if (c.get('workerToken')) {
      throw new OfControlError(
        403,
        'Worker token does not grant this operation (management operations are not available to worker tokens under any scope)'
      )
    }
    const q = parse(operationsQuery, c.req.query())
    validateOperationsQuery(q)
    const scope = await scopeFor(c, deps, q)
    const query = operationsSql(q, scope)
    const list = await rows(deps, query.sql, query.values)
    const page = list.slice(0, q.limit)
    const last = page[page.length - 1]
    return c.json({
      data: {
        operations: page.map((row) => mapOperation(c, row)),
        hasMore: list.length > q.limit,
        nextCursor:
          list.length > q.limit && last
            ? `${String(last.created_micros)}:${String(last.id)}`
            : null,
      },
    })
  })

  app.get(`${base}/logs`, async (c) => {
    if (!deps.logstore) throw new OfControlError(503, 'Log store unavailable')
    const q = parse(baseQuery, c.req.query())
    validateBaseQuery(q)
    const scope = await scopeFor(c, deps, q)
    const appFilterRequested = names(q.apps).length > 0
    const appWorkers = c.get('workerToken') ? [] : await resolveApps(deps, q.apps, scope.teamIds)
    const workers = [...(scope.workerIds ?? []), ...appWorkers]
    try {
      const page = await deps.logstore.query({
        ...queryInput(c, scope, q),
        workerIds: workers.length ? workers : scope.workerIds,
        matchNone: appFilterRequested && workers.length === 0,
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
      const page = await deps.logstore.invocationPage({
        ...queryInput(c, scope, q),
        cursor: q.cursor,
      })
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
    const logs = await deps.logstore.invocationRecords(id, {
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
      const buckets = await deps.logstore.stats(queryInput(c, scope, q), {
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
    const keys = await deps.logstore.fieldKeys({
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
    // The stream outlives this request's authorization checks, so capture the
    // presenting credential now and re-prove it on every heartbeat below.
    const snapshot = captureTailPrincipal(c, scope.teamIds)
    const deadlineMs = snapshot.memberKeyExpiresAtMs ?? snapshot.apiKeyExpiresAtMs ?? null
    // The quota key must be canonical: the raw list keeps duplicates and
    // caller order, so spellings like team=a vs team=a,a vs team=b,a would
    // each mint an independent five-stream budget for what is semantically
    // the same team set.
    const teamKey = scope.teamIds
      ? [...new Set(scope.teamIds)].sort().join(',')
      : (c.get('workerToken')?.workerId ?? '*')
    const counts = tailConnectionCounts
    if ((counts.get(teamKey) ?? 0) >= 5)
      throw new OfControlError(429, 'Too many concurrent tails for this team')
    counts.set(teamKey, (counts.get(teamKey) ?? 0) + 1)
    const filter = {
      teamIds: scope.teamIds,
      workerIds: scope.workerIds,
      level: q.level,
      kind: q.kind,
      includeInternal: q.includeInternal,
      status: q.status,
      q: q.q,
    }
    const encoder = new TextEncoder()
    let closed = false
    let cleanedUp = false
    let heartbeat: ReturnType<typeof setInterval> | undefined
    let expiryTimer: ReturnType<typeof setTimeout> | undefined
    let revalidating = false
    let unsubscribe = () => {}
    let cleanupStream = () => {}
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          // Enqueue only while the consumer keeps up. A stalled tail (paused
          // tab, wedged proxy) holds the TCP connection open without reading;
          // enqueueing regardless would buffer frames in this process for the
          // life of the connection, one unbounded queue per stalled tail. When
          // the queue is at its high-water mark the frame is dropped instead,
          // and the existing `dropped` event accounts for it.
          const send = (chunk: Uint8Array): boolean => {
            if (closed) return false
            if ((controller.desiredSize ?? 0) <= 0) return false
            try {
              controller.enqueue(chunk)
              return true
            } catch {
              // ignore: the client disconnected; the abort handler closes the stream
              closed = true
              return false
            }
          }
          const cleanup = () => {
            if (cleanedUp) return
            cleanedUp = true
            closed = true
            if (heartbeat) clearInterval(heartbeat)
            if (expiryTimer) clearTimeout(expiryTimer)
            unsubscribe()
            counts.set(teamKey, Math.max(0, (counts.get(teamKey) ?? 1) - 1))
          }
          cleanupStream = cleanup
          const closeStream = () => {
            cleanup()
            try {
              controller.close()
            } catch {
              // ignore: the stream was already closed or cancelled
              closed = true
            }
          }
          // Cap the stream at the presenting key's expiry: arm a timer once the
          // deadline falls inside the next heartbeat window (the heartbeat
          // re-check covers every later expiry, and far deadlines never need a
          // timer longer than the heartbeat interval).
          const armExpiryTimer = () => {
            if (expiryTimer) clearTimeout(expiryTimer)
            expiryTimer = undefined
            if (deadlineMs == null || closed) return
            const remaining = deadlineMs - Date.now()
            if (remaining <= 0) {
              closeStream()
              return
            }
            if (remaining <= TAIL_HEARTBEAT_MS) {
              expiryTimer = setTimeout(() => closeStream(), remaining)
              expiryTimer.unref?.()
            }
          }
          send(encoder.encode(': connected\n\n'))
          let sent = 0
          let dropped = 0
          let windowStart = Date.now()
          const rateLimited = (record: WrittenLogRecord) => {
            if (closed) return
            const now = Date.now()
            if (now - windowStart >= 1000) {
              windowStart = now
              sent = 0
              // Only forget the count once the notice itself reached the
              // consumer; while the queue is full the notice is dropped too.
              if (dropped && send(sseFrame('dropped', { count: dropped }))) dropped = 0
            }
            if (sent >= 200) {
              dropped++
              return
            }
            sent++
            if (!send(sseFrame('log', mapRecord(record), record.id))) dropped++
          }
          const lastEventId = c.req.header('last-event-id')
          const hasReplay = Boolean(lastEventId && LOG_CURSOR_PATTERN.test(lastEventId))
          let replaying = hasReplay
          const pendingLive: WrittenLogRecord[] = []
          const deliverLive = (record: WrittenLogRecord) => {
            if (!replaying) {
              rateLimited(record)
              return
            }
            if (pendingLive.length >= MAX_PENDING_TAIL_REPLAY) {
              dropped++
              return
            }
            pendingLive.push(record)
          }
          unsubscribe = deps.tailHub!.subscribe(filter, deliverLive)
          if (hasReplay && lastEventId) {
            // Replay through the same backpressure gate, yielding while the
            // queue is full: a reconnect with a large backlog fills the bounded
            // queue instead of overflowing it in one synchronous burst. Live
            // records published while the worker reads the backlog are held
            // until replay finishes so they stay ordered after the history and
            // are not duplicated by a row already included in the backlog.
            void (async () => {
              let backlog: WrittenLogRecord[] = []
              try {
                backlog = (
                  await deps.logstore!.query({
                    teamIds: filter.teamIds,
                    workerIds: filter.workerIds,
                    level: filter.level,
                    kind: filter.kind,
                    includeInternal: filter.includeInternal,
                    status: filter.status,
                    q: filter.q,
                    after: lastEventId,
                    limit: 1000,
                  })
                ).logs
              } catch (error) {
                // ignore: the live stream continues without replay when the backlog read fails
                console.warn('[openflare-plane] log tail backlog read failed:', error)
              }
              const replayed = new Set<string>()
              for (const row of backlog) {
                if (closed) return
                replayed.add(row.id)
                rateLimited(row)
                if ((controller.desiredSize ?? 0) <= 0) {
                  await new Promise<void>((resolve) => setImmediate(resolve))
                }
              }
              while (pendingLive.length) {
                if (closed) return
                const row = pendingLive.shift()!
                if (!replayed.has(row.id)) rateLimited(row)
                if ((controller.desiredSize ?? 0) <= 0) {
                  await new Promise<void>((resolve) => setImmediate(resolve))
                }
              }
              if (!closed) replaying = false
            })()
          }
          heartbeat = setInterval(() => {
            if (closed || revalidating) return
            revalidating = true
            void (async () => {
              let stillValid: boolean
              try {
                stillValid = await tailAuthorizationStillValid(deps, snapshot)
              } catch {
                // ignore: fail closed when authorization cannot be re-proven
                stillValid = false
              } finally {
                revalidating = false
              }
              if (closed) return
              if (!stillValid) {
                closeStream()
                return
              }
              armExpiryTimer()
              if (closed) return
              send(encoder.encode(': heartbeat\n\n'))
            })()
          }, TAIL_HEARTBEAT_MS)
          heartbeat.unref?.()
          armExpiryTimer()
          c.req.raw.signal.addEventListener('abort', () => closeStream(), { once: true })
          if (c.req.raw.signal.aborted) closeStream()
        },
        cancel() {
          cleanupStream()
        },
      },
      {
        highWaterMark: TAIL_QUEUE_BYTES,
        size: (chunk) => chunk.byteLength,
      }
    )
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
