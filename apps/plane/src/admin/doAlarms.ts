import type { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { type AdminDeps, rows } from './context.js'
import { filterRowsForTeamFeature, teamIdFromWorkerId } from '../featureGates.js'

export function registerDoAlarmService(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/cells/:cellId/do-alarms', async (c) => {
    const cell = c.req.param('cellId')
    const [row] = await rows(
      deps,
      `select updated_at, payload from plane_cell_alarm_snapshots where cell_id=$1`,
      [cell]
    )
    if (!row) {
      // A known cell that has not pushed a snapshot yet answers an empty one
      // (`updatedAt: null`); only an unknown cell is a 404.
      const [known] = await rows(deps, 'select 1 from plane_cells where cell_id=$1', [cell])
      if (!known) throw new OfControlError(404, 'Cell not found', 'OF_CELL_NOT_FOUND')
      return c.json({
        data: {
          updatedAt: null,
          snapshot: { entries: [], unknown: [], truncated: [], observed: [] },
        },
      })
    }
    const payload =
      row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
        ? (row.payload as Record<string, unknown>)
        : {}
    const filterRefs = (value: unknown) =>
      Array.isArray(value)
        ? filterRowsForTeamFeature(deps.featureFlags, 'durableObjects', value, (entry) => {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
            const tenantId = (entry as { tenantId?: unknown }).tenantId
            if (typeof tenantId === 'string') return tenantId
            const workerId = (entry as { workerId?: unknown }).workerId
            return typeof workerId === 'string' ? teamIdFromWorkerId(workerId) : null
          })
        : []
    return c.json({
      data: {
        updatedAt: row.updated_at,
        snapshot: {
          ...payload,
          entries: filterRefs(payload.entries),
          unknown: filterRefs(payload.unknown),
          truncated: filterRefs(payload.truncated),
          observed: filterRefs(payload.observed),
        },
      },
    })
  })
}
