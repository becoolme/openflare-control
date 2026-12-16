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
