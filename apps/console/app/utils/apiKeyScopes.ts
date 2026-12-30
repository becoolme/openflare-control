/** Scope resources the plane accepts for API keys and extension credentials
 *  (`API_KEY_RESOURCES` in the plane's admin/apiKeys.ts). */
export const API_KEY_RESOURCES = [
  'workers',
  'kv',
  'd1',
  'r2',
  'queues',
  'k2',
  'hyperdrive',
  'pg',
  'workflows',
  'durable-objects',
  'domains',
  'cells',
  'teams',
  'backups',
  'edge',
  'git-deploy',
  'assets',
  'projects',
  'containers',
  'browser-run',
  'notifications',
  'log-exports',
  'observability',
  'vectorize',
  'flagship',
  'system',
  'features',
  'events',
] as const

/** resource → 'read' | 'write' | 'both' | undefined */
export type ApiKeyScopePicks = Record<string, string | undefined>

export function scopesFromPicks(picks: ApiKeyScopePicks, fullAccess: boolean): string[] {
  if (fullAccess) return ['*']
  const scopes: string[] = []
  for (const resource of API_KEY_RESOURCES) {
    const pick = picks[resource]
    if (pick === 'read' || pick === 'both') scopes.push(`${resource}:read`)
    if (pick === 'write' || pick === 'both') scopes.push(`${resource}:write`)
  }
  return scopes
}

/** Local `datetime-local` value → ISO for the plane. Empty: no expiry. */
export function parseFutureExpiry(
  value: string,
  now = Date.now()
): { ok: true; iso?: string } | { ok: false } {
  if (!value) return { ok: true }
  const at = new Date(value)
  if (Number.isNaN(at.getTime()) || at.getTime() <= now) return { ok: false }
  return { ok: true, iso: at.toISOString() }
}
