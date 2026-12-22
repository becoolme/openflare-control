import type { Hono } from 'hono'
import { z } from 'zod'
import { FlagshipConfigError, OfControlError, validateFlagshipConfig } from 'openflare-control'
import {
  type AdminDeps,
  flagshipLockKey,
  parse,
  readJson,
  rows,
  withAdvisoryLocks,
} from './context.js'
import { cellCapabilityMissingError } from '../capabilityMissing.js'

const appId = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/)

export const putFlagshipAppInput = z.object({ config: z.unknown() }).strict()

export function registerFlagship(app: Hono, deps: AdminDeps): void {
  const base = '/api/v1/cells/:cellId/teams/:teamId/flagship/apps'

  app.get(base, async (c) => {
    const list = await rows(
      deps,
      `select app_id, config, updated_at from plane_flagship_apps
        where team_id=$1 order by app_id`,
      [c.req.param('teamId')]
    )
    return c.json({
      data: {
        apps: list.map((row) => ({
          appId: String(row.app_id),
          config: JSON.parse(String(row.config)),
          updatedAt: row.updated_at,
        })),
      },
    })
  })

  app.put(`${base}/:appId`, async (c) => {
    const team = c.req.param('teamId')
    const id = parse(appId, c.req.param('appId'))
    const body = parse(putFlagshipAppInput, await readJson(c))
    const [worker] = await rows(
      deps,
      'select 1 from plane_workers where cluster_id=$1 and team_id=$2 limit 1',
      [c.req.param('cellId'), team]
    )
    if (!worker) throw new OfControlError(404, 'Team has no worker on this cell')
    const capabilities = await deps.store.cellCapabilities(c.req.param('cellId'))
    if (capabilities?.flagship !== true) {
      throw cellCapabilityMissingError(
        c.req.param('cellId'),
        ['flagship'],
        capabilities,
        'Cell does not support flagship bindings'
      )
    }
    let config: string
    try {
      config = validateFlagshipConfig(id, body.config)
    } catch (error) {
      if (error instanceof FlagshipConfigError) {
        throw new OfControlError(400, `Invalid Flagship config: ${error.message}`)
      }
      throw error
    }
    // The cap check and the upsert are one critical section per team: without
    // the lock, concurrent PUTs of distinct appIds each read the same
    // under-cap snapshot and every one inserts, leaving the team over the
    // app/byte cap and blocking every later publication on this cell.
    await withAdvisoryLocks(deps, [flagshipLockKey(team)], async (client) => {
      const existing = await rows(
        client,
        'select app_id, config from plane_flagship_apps where team_id=$1 and app_id<>$2',
        [team, id]
      )
      if (existing.length >= 64) {
        throw new OfControlError(409, 'Too many Flagship apps for this team')
      }
      const totalBytes =
        existing.reduce((sum, row) => sum + Buffer.byteLength(String(row.config), 'utf8'), 0) +
        Buffer.byteLength(config, 'utf8')
      if (totalBytes > 32 * 1024) {
        throw new OfControlError(409, 'Flagship apps exceed the team byte budget')
      }
      await client.query(
        `insert into plane_flagship_apps (team_id, app_id, config, updated_at)
         values ($1,$2,$3,now())
         on conflict (team_id, app_id) do update set config=excluded.config, updated_at=now()`,
        [team, id, config]
      )
    })
    return c.json({ data: { appId: id } }, 201)
  })

  app.delete(`${base}/:appId`, async (c) => {
    const team = c.req.param('teamId')
    const id = parse(appId, c.req.param('appId'))
    // Deletes take the same team lock as version admission/activation, so a
    // version cannot pass its Flagship existence recheck and publish after
    // this delete saw no reference (and a delete cannot remove an app that a
    // concurrent activation is about to publish).
    await withAdvisoryLocks(deps, [flagshipLockKey(team)], async (client) => {
      const [referenced] = await rows(
        client,
        `select 1
           from plane_workers w
           join plane_versions v on v.worker_id=w.id,
                jsonb_array_elements(
                  case when jsonb_typeof(v.row->'bindings')='array'
                    then v.row->'bindings' else '[]'::jsonb end
                ) binding
          where w.team_id=$1 and binding->>'type'='FLAGSHIP'
            and binding->>'resourceId'=$2
          limit 1`,
        [team, id]
      )
      if (referenced) throw new OfControlError(409, 'Flagship app is referenced by a version')
      const deleted = await client.query(
        'delete from plane_flagship_apps where team_id=$1 and app_id=$2',
        [team, id]
      )
      if (deleted.rowCount === 0) throw new OfControlError(404, 'Flagship app not found')
    })
    return c.json({ data: { deleted: true } })
  })
}
