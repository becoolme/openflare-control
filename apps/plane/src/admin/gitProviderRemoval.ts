/**
 * Remove a forge connection or a GitHub App installation from the console.
 *
 * Removal is a soft delete: the row keeps its id and moves to `REMOVED`, the
 * state the status field already models. Historical deployment jobs and
 * commit statuses reference these rows without a cascade, so a hard delete
 * would either fail or erase deploy history. A removed connection drops out of
 * the connection list and stops verifying webhooks; a removed installation can
 * be registered again with the same id through the upsert.
 *
 * A row that still backs a repository binding (active or disabled — a disabled
 * binding keeps its claim) is refused with 409 so removing a provider never
 * strands a deploying worker or container. The row is locked before the
 * bindings are counted, so a binding created concurrently cannot slip past.
 *
 * Connection removal is master-only, like creating or patching one (see
 * `gitConnections.ts`). Installation removal follows the installation upsert's
 * access rule.
 */
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { type AdminDeps, parse, requireMasterToken, withTransaction } from './context.js'
import { lockForProviderRemoval } from '../gitProviderGuard.js'
import { sqlFragment } from '../sqlFragment.js'

const connectionId = z.string().regex(/^gc[a-z0-9]{24}$/)
const installationId = z.string().regex(/^[0-9]{1,39}$/)

async function removeIfUnbound(
  deps: AdminDeps,
  table: 'plane_git_connections' | 'plane_github_installations',
  column: 'connection_id' | 'installation_id',
  id: string
): Promise<boolean> {
  return withTransaction(deps, async (db) => {
    if (
      !(await lockForProviderRemoval(
        db,
        column === 'connection_id' ? 'connection' : 'installation',
        id
      ))
    )
      return false
    await db.query(
      `update ${sqlFragment(table)} set status='REMOVED', updated_at=now() where ${sqlFragment(column)}=$1`,
      [id]
    )
    return true
  })
}

function requireMaster(c: Context, deps: AdminDeps): void {
  requireMasterToken(
    c,
    deps,
    'OF_GIT_CONNECTION_MASTER_ONLY',
    'Creating and managing forge connections requires the master admin token'
  )
}

export function registerGitProviderRemoval(app: Hono, deps: AdminDeps): void {
  app.delete('/api/v1/git-deploy/connections/:connectionId', async (c) => {
    requireMaster(c, deps)
    const id = parse(connectionId, c.req.param('connectionId'))
    const outcome = await removeIfUnbound(deps, 'plane_git_connections', 'connection_id', id)
    if (!outcome)
      throw new OfControlError(404, 'Git connection not found', 'OF_GIT_CONNECTION_NOT_FOUND')
    return c.json({ data: { connectionId: id, deleted: true } })
  })

  app.delete('/api/v1/git-deploy/installations/:installationId', async (c) => {
    const id = parse(installationId, c.req.param('installationId'))
    const outcome = await removeIfUnbound(deps, 'plane_github_installations', 'installation_id', id)
    if (!outcome)
      throw new OfControlError(
        404,
        'GitHub installation not found',
        'OF_GITHUB_INSTALLATION_NOT_FOUND'
      )
    return c.json({ data: { installationId: id, deleted: true } })
  })
}
