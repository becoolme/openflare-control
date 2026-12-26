/** Audit log (plane `GET /api/v1/audit-events`, docs/security/audit-log.md). */

export const AUDIT_ACTOR_KINDS = [
  'admin',
  'api_key',
  'mcp',
  'member',
  'worker_token',
  'cell',
  'git_runner',
  'system',
  'deploy_hook',
] as const
export const AUDIT_OUTCOMES = ['success', 'denied', 'failed'] as const

export interface AuditEvent {
  id: string
  occurredAt: string
  actor: { kind: string; id: string }
  teamId: string | null
  action: string
  resource: { kind: string; id: string }
  outcome: (typeof AUDIT_OUTCOMES)[number]
  requestId: string | null
  sourceIp: string | null
  details: Record<string, unknown>
}

export interface AuditPage {
  events: AuditEvent[]
  nextCursor: string | null
}

export interface AuditFilters {
  /** `datetime-local` values (browser local time) or ISO strings. */
  since?: string
  until?: string
  team?: string
  /** Exact action or a `prefix.*` pattern. */
  action?: string
  /** `kind:id`, a kind, or a bare id. */
  actor?: string
  /** `kind` or `kind:id`. */
  resource?: string
  outcome?: string
}

function iso(value: string): string | null {
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}

/** Filters → query string for the list or export endpoint. Blank fields are
 * dropped; dates are normalized to ISO-8601 UTC; a bare action prefix ending
 * in `.` becomes `prefix.*`. */
export function auditQuery(
  filters: AuditFilters,
  extra: { cursor?: string | null; limit?: number; format?: 'csv' | 'json' } = {}
): string {
  const params = new URLSearchParams()
  const since = filters.since?.trim() ? iso(filters.since.trim()) : null
  const until = filters.until?.trim() ? iso(filters.until.trim()) : null
  if (since) params.set('since', since)
  if (until) params.set('until', until)
  const team = filters.team?.trim()
  if (team) params.set('team', team)
  let action = filters.action?.trim()
  if (action?.endsWith('.')) action += '*'
  if (action) params.set('action', action)
  const actor = filters.actor?.trim()
  if (actor) params.set('actor', actor)
  const resource = filters.resource?.trim()
  if (resource) params.set('resource', resource)
  if (filters.outcome && (AUDIT_OUTCOMES as readonly string[]).includes(filters.outcome))
    params.set('outcome', filters.outcome)
  if (extra.cursor) params.set('cursor', extra.cursor)
  if (extra.limit) params.set('limit', String(extra.limit))
  if (extra.format) params.set('format', extra.format)
  const text = params.toString()
  return text ? `?${text}` : ''
}

export function auditActorLabel(actor: AuditEvent['actor']): string {
  return actor.id ? `${actor.kind}:${actor.id}` : actor.kind
}

export function auditResourceLabel(event: AuditEvent): string {
  const { kind, id } = event.resource
  if (!kind && !id) return '—'
  return id ? `${kind || 'resource'} ${id}` : kind
}

export function auditOutcomeTone(outcome: string): 'ok' | 'warn' | 'err' {
  return outcome === 'success' ? 'ok' : outcome === 'denied' ? 'warn' : 'err'
}

export const AUDIT_FILTER_KEYS = [
  'since',
  'until',
  'team',
  'action',
  'actor',
  'resource',
  'outcome',
] as const satisfies readonly (keyof AuditFilters)[]

/** Filters as the page's own query string: the values as typed, blanks
 *  dropped, so a link or a reload opens the same view. */
export function auditRouteQuery(filters: AuditFilters): Record<string, string> {
  const query: Record<string, string> = {}
  for (const key of AUDIT_FILTER_KEYS) {
    const value = filters[key]?.trim()
    if (value) query[key] = value
  }
  return query
}

/** The page's query string back into filters; anything but a string is blank. */
export function auditFiltersFromQuery(query: Record<string, unknown>): Required<AuditFilters> {
  const filters = {} as Required<AuditFilters>
  for (const key of AUDIT_FILTER_KEYS) {
    const value = query[key]
    filters[key] = typeof value === 'string' ? value : ''
  }
  return filters
}

export const sameAuditQuery = (a: Record<string, string>, b: Record<string, string>) =>
  AUDIT_FILTER_KEYS.every((key) => (a[key] ?? '') === (b[key] ?? ''))

/** Action patterns every installation has, offered before any event loads. */
const AUDIT_ACTION_PATTERNS = [
  'security.*',
  'cloudflare.*',
  'cloudflare.token.*',
  'cloudflare.zone.*',
  'cloudflare.dns.*',
]

export interface AuditSuggestions {
  team: string[]
  action: string[]
  actor: string[]
  resource: string[]
}

/** Values to offer in the filter fields: the known patterns and actor kinds,
 *  plus what the loaded events contain (each action's `prefix.*` patterns,
 *  `kind:id` actors and resources, team ids). Each list is sorted, without
 *  duplicates, and capped at `limit`. */
export function auditSuggestions(events: readonly AuditEvent[], limit = 50): AuditSuggestions {
  const team = new Set<string>()
  const action = new Set<string>(AUDIT_ACTION_PATTERNS)
  const actor = new Set<string>(AUDIT_ACTOR_KINDS)
  const resource = new Set<string>()
  for (const event of events) {
    if (event.teamId) team.add(event.teamId)
    if (event.action) {
      action.add(event.action)
      const parts = event.action.split('.')
      for (let end = 1; end < parts.length; end++) action.add(`${parts.slice(0, end).join('.')}.*`)
    }
    if (event.actor.kind) actor.add(auditActorLabel(event.actor))
    if (event.resource.kind) {
      resource.add(event.resource.kind)
      if (event.resource.id) resource.add(`${event.resource.kind}:${event.resource.id}`)
    }
  }
  const list = (values: Set<string>) => [...values].sort().slice(0, limit)
  return { team: list(team), action: list(action), actor: list(actor), resource: list(resource) }
}
