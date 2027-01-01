/**
 * Release-advisory surface. The feed is advisory only: a disabled, stale or
 * invalid feed reports a neutral unavailable status and never blocks another
 * management operation.
 */
import type { Hono, Context } from 'hono'
import { OfControlError } from 'openflare-control'
import { z } from 'zod'
import {
  ADVISORY_ID_PATTERN,
  AdvisoryInputError,
  advisoryActorKey,
  type AdvisoryService,
} from '../advisories.js'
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

/**
 * Persist a dismissal. Only rejected input is a client error: a database
 * failure (restart, pool exhaustion, statement timeout) must keep its own
 * cause so the request fails as a retryable server error instead of a
 * non-retryable 400 that also hides the outage.
 */
async function setDismissed(
  deps: AdminDeps,
  c: Context,
  id: string,
  dismissed: boolean
): Promise<void> {
  const actor = actorKey(c)
  const target = service(deps)
  try {
    await target.setDismissed(actor, id, dismissed)
  } catch (error) {
    if (error instanceof AdvisoryInputError) throw new OfControlError(400, error.message)
    console.error(
      `[openflare-plane] advisory dismissal failed for ${id} (actor ${actor}):`,
      error instanceof Error ? error.message : String(error)
    )
    throw error
  }
}

export function registerSystemAdvisories(app: Hono, deps: AdminDeps) {
  app.get('/api/v1/system/advisories', async (c) => {
    const data = await service(deps).current(actorKey(c))
    return c.json({ data })
  })

  app.post('/api/v1/system/advisories/:id/dismiss', async (c) => {
    const id = parse(advisoryId, c.req.param('id'))
    await setDismissed(deps, c, id, true)
    return c.json({ data: { advisoryId: id, dismissed: true } })
  })

  app.delete('/api/v1/system/advisories/:id/dismiss', async (c) => {
    const id = parse(advisoryId, c.req.param('id'))
    await setDismissed(deps, c, id, false)
    return c.json({ data: { advisoryId: id, dismissed: false } })
  })
}
