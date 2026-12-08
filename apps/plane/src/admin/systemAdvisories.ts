/**
 * Release-advisory surface. The feed is advisory only: a disabled, stale or
 * invalid feed reports a neutral unavailable status and never blocks another
 * management operation.
 */
import type { Hono, Context } from 'hono'
import { OfControlError } from 'openflare-control'
import { z } from 'zod'
import { ADVISORY_ID_PATTERN, advisoryActorKey, type AdvisoryService } from '../advisories.js'
import { parse, type AdminDeps } from './context.js'

const advisoryId = z.string().regex(ADVISORY_ID_PATTERN)

function actorKey(c: Context): string {
  const actor = c.get('auditActor')
  if (actor) return advisoryActorKey(actor)
  const member = c.get('member')
  if (member) return advisoryActorKey({ kind: 'member', id: member.login })
  return 'admin:master'
}

function service(deps: AdminDeps): AdvisoryService {
  if (!deps.advisories) throw new OfControlError(503, 'Advisory feed is not configured')
  return deps.advisories
}

export function registerSystemAdvisories(app: Hono, deps: AdminDeps) {
  app.get('/api/v1/system/advisories', async (c) => {
    const data = await service(deps).current(actorKey(c))
    return c.json({ data })
  })

  app.post('/api/v1/system/advisories/:id/dismiss', async (c) => {
    const id = parse(advisoryId, c.req.param('id'))
    const target = service(deps)
    try {
      await target.setDismissed(actorKey(c), id, true)
    } catch (error) {
      throw new OfControlError(
        400,
        error instanceof Error ? error.message : 'Invalid advisory dismissal'
      )
    }
    return c.json({ data: { advisoryId: id, dismissed: true } })
  })

  app.delete('/api/v1/system/advisories/:id/dismiss', async (c) => {
    const id = parse(advisoryId, c.req.param('id'))
    const target = service(deps)
    try {
      await target.setDismissed(actorKey(c), id, false)
    } catch (error) {
      throw new OfControlError(
        400,
        error instanceof Error ? error.message : 'Invalid advisory dismissal'
      )
    }
    return c.json({ data: { advisoryId: id, dismissed: false } })
  })
}
