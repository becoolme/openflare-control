import type { Hono } from 'hono'
import { VrtControlError } from 'openflare-control'
import { type AdminDeps, rows } from './context.js'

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
      if (!known) throw new VrtControlError(404, 'Cell not found', 'VRT_CELL_NOT_FOUND')
      return c.json({
        data: {
          updatedAt: null,
          snapshot: { entries: [], unknown: [], truncated: [], observed: [] },
        },
      })
    }
    return c.json({
      data: {
        updatedAt: row.updated_at,
        snapshot: row.payload,
      },
    })
  })
}
