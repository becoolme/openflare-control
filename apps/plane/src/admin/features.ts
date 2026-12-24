import type { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { resolveAuditActor, requestIdOf, requestIp } from '../audit.js'
import { featureUpdateInput } from '../featureFlags.js'
import { type AdminDeps, isMaster, parse, readJson, requireMasterToken } from './context.js'
import { teamRole } from './members.js'

export function registerFeatures(app: Hono, deps: AdminDeps) {
  function service() {
    if (!deps.featureFlags)
      throw new OfControlError(503, 'Features unavailable', 'OF_FEATURES_UNAVAILABLE')
    return deps.featureFlags
  }

  // Every authenticated principal can resolve whether a feature is on. The
  // operator detail (reason, stage, default, override and revision) stays
  // admin-shaped; member principals receive the deliberately narrower view.
  app.get('/api/v1/features', async (c) => {
    if (c.get('member')) return c.json({ data: service().memberView() })
    return c.json({ data: service().view() })
  })

  app.get('/api/v1/system/features/:id/impact', async (c) => {
    requireMasterToken(
      c,
      deps,
      'OF_CREDENTIAL_MASTER_ONLY',
      'Reading installation feature impact requires the master admin token'
    )
    return c.json({ data: await service().impactPreview(c.req.param('id')) })
  })

  app.put('/api/v1/system/features/:id', async (c) => {
    requireMasterToken(
      c,
      deps,
      'OF_CREDENTIAL_MASTER_ONLY',
      'Managing installation features requires the master admin token'
    )
    const body = parse(featureUpdateInput, await readJson(c, 16384))
    const actor = resolveAuditActor(c)
    const data = await service().update(c.req.param('id'), body, {
      actorKind: actor.kind,
      actorId: actor.id,
      requestId: requestIdOf(c),
      sourceIp: requestIp(c),
    })
    // The service wrote feature.update in the same transaction as the state
    // change; the generic mutation middleware must not add a second row.
    c.set('auditRecorded', true)
    return c.json({ data })
  })
  /** Team feature governance accepts the master/admin principal or a team
   * owner using the member credential or an interactive member session. A
   * personal member API key is deliberately not a governance credential. */
  function ownerLoginFor(c: Parameters<typeof requireMasterToken>[0]): string | undefined {
    if (isMaster(c)) return undefined
    const member = c.get('member')
    if (!member || c.get('memberApiKey')) {
      throw new OfControlError(
        403,
        'Team feature governance requires the team owner role with the member credential or a console session',
        'OF_TEAM_OWNER_REQUIRED'
      )
    }
    return member.login
  }

  app.get('/api/v1/teams/:teamId/features', async (c) => {
    const teamId = c.req.param('teamId')
    await service().assertTeamExists(teamId)
    const member = c.get('member')
    if (member) {
      const role = await teamRole(deps, member.login, teamId)
      if (role !== 'owner') return c.json({ data: service().memberTeamView(teamId) })
    }
    return c.json({ data: service().teamView(teamId) })
  })

  app.get('/api/v1/teams/:teamId/features/:id/impact', async (c) => {
    ownerLoginFor(c)
    return c.json({
      data: await service().teamImpactPreview(c.req.param('teamId'), c.req.param('id')),
    })
  })

  app.put('/api/v1/teams/:teamId/features/:id', async (c) => {
    const ownerLogin = ownerLoginFor(c)
    const body = parse(featureUpdateInput, await readJson(c, 16384))
    const teamId = c.req.param('teamId')
    const actor = resolveAuditActor(c)
    const data = await service().updateTeam(
      teamId,
      c.req.param('id'),
      body,
      {
        actorKind: actor.kind,
        actorId: actor.id,
        requestId: requestIdOf(c),
        sourceIp: requestIp(c),
      },
      { ownerLogin }
    )
    // The service wrote feature.update in the same transaction as the state
    // change; the generic mutation middleware must not add a second row.
    c.set('auditRecorded', true)
    return c.json({ data })
  })
}
