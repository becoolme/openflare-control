/**
 * Narrow plane endpoint consumed only by the first-party build-registry shim.
 * It exposes the current hidden-credential revision for one team — revocation
 * metadata, never passwords or ciphertext — behind the HMAC-derived token both
 * sides derive from the registry credential secret.
 */
import type { Hono } from 'hono'
import type { Pool } from 'pg'
import { OfControlError } from 'openflare-control'
import { isBuildRegistryTeamId } from '../buildRegistryCredentials.js'
import {
  readBuildRegistryCurrentRevision,
  verifyBuildRegistryRevisionAccessToken,
} from '../buildRegistryRevisionLookup.js'

export function registerInternalBuildRegistryRevisionRoutes(
  app: Hono,
  deps: { pool: Pick<Pool, 'query'>; credentialSecret: string }
): void {
  app.use('/api/internal/build-registry/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    const header = c.req.header('authorization') ?? ''
    const presented = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : ''
    if (!verifyBuildRegistryRevisionAccessToken(deps.credentialSecret, presented)) {
      throw new OfControlError(
        401,
        'Invalid build registry revision token',
        'OF_BUILD_REGISTRY_REVISION_UNAUTHORIZED'
      )
    }
    await next()
  })

  app.get('/api/internal/build-registry/credential-revisions/:teamId', async (c) => {
    const teamId = c.req.param('teamId')
    if (!isBuildRegistryTeamId(teamId)) {
      throw new OfControlError(
        404,
        'Build registry credential revision not found',
        'OF_BUILD_REGISTRY_REVISION_NOT_FOUND'
      )
    }
    const revision = await readBuildRegistryCurrentRevision(deps.pool, teamId)
    return c.json({ data: { teamId, revision } })
  })
}
