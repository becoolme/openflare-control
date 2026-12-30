import type { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { type AdminDeps, parse, readJson, requireTeam } from '../admin/context.js'
import { analyticsQuery, analyticsSettingsInput } from './schema.js'
import { listTrafficSettings, queryTraffic, setTrafficSetting, type Granularity } from './store.js'

const DAY_MS = 86_400_000

/** HTTP query values arrive as strings; convert the numeric members before
 * the shared zod schema so bounds (and `null` rejection) stay authoritative. */
function numericQuery(raw: Record<string, string | undefined>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw }
  for (const key of ['from', 'to', 'top'] as const) {
    if (raw[key] !== undefined) out[key] = Number(raw[key])
  }
  return out
}

function rangeFromQuery(q: { from?: number; to?: number; granularity?: Granularity }): {
  from: number
  to: number
  granularity: Granularity
} {
  const to = q.to ?? Date.now()
  const from = q.from ?? to - DAY_MS
  if (from >= to) {
    throw new OfControlError(400, 'Invalid request: from must be before to')
  }
  const granularity = q.granularity ?? (to - from > 48 * 3_600_000 ? 'day' : 'hour')
  return { from, to, granularity }
}

export function registerTrafficRoutes(app: Hono, deps: AdminDeps): void {
  // Read side for the console and operator API. Visibility follows the same
  // team grants as the rest of the team surface (see authorizeMember); an API
  // key needs `teams:read`.
  app.get('/api/v1/teams/:teamId/analytics', async (c) => {
    const teamId = c.req.param('teamId')
    await requireTeam(deps, teamId)
    const query = parse(analyticsQuery, numericQuery(c.req.query()))
    const range = rangeFromQuery(query)
    const result = await queryTraffic(deps.pool, {
      teamId,
      ...(query.hostname ? { hostname: query.hostname } : {}),
      ...range,
      top: query.top,
    })
    return c.json({ data: result })
  })

  // Top Paths is on by default and set per project. `false` deletes stored path rows in the
  // same transaction instead of merely hiding them.
  app.get('/api/v1/teams/:teamId/analytics/settings', async (c) => {
    const teamId = c.req.param('teamId')
    await requireTeam(deps, teamId)
    const settings = await listTrafficSettings(deps.pool, teamId)
    return c.json({ data: { teamId, projects: settings } })
  })

  app.put('/api/v1/teams/:teamId/analytics/settings', async (c) => {
    const teamId = c.req.param('teamId')
    await requireTeam(deps, teamId)
    const body = parse(analyticsSettingsInput, await readJson(c))
    const result = await setTrafficSetting(deps.pool, teamId, body.projectId, body.topPathsEnabled)
    return c.json({ data: result })
  })
}
