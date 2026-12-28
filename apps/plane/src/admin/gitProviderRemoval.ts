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
import { type AdminDeps, parse, requireMasterToken, rows, withTransaction } from './context.js'
import { sqlFragment } from '../sqlFragment.js'

const connectionId = z.string().regex(/^gc[a-z0-9]{24}$/)
const installationId = z.string().regex(/^[0-9]{1,39}$/)

type Outcome = { found: boolean; bindings: number; removed: boolean }

async function removeIfUnbound(
  deps: AdminDeps,
  table: 'plane_git_connections' | 'plane_github_installations',
  column: 'connection_id' | 'installation_id',
  id: string
): Promise<Outcome> {
  return withTransaction(deps, async (db) => {
    // Lock first: binding creation holds this row FOR SHARE / FOR UPDATE while
    // it checks the provider and inserts, so after the lock the count below
    // (a fresh READ COMMITTED snapshot) sees every committed binding.
    const [target] = await rows(
      db,
      `select status from ${sqlFragment(table)} where ${sqlFragment(column)}=$1 for update`,
      [id]
    )
    if (!target || target.status === 'REMOVED') return { found: false, bindings: 0, removed: false }
    const [usage] = await rows(
      db,
      `select count(*)::int as bindings from plane_git_repositories where ${sqlFragment(column)}=$1`,
      [id]
    )
    const bindings = Number(usage?.bindings ?? 0)
    if (bindings > 0) return { found: true, bindings, removed: false }
    await db.query(
      `update ${sqlFragment(table)} set status='REMOVED', updated_at=now() where ${sqlFragment(column)}=$1`,
      [id]
    )
    return { found: true, bindings: 0, removed: true }
  })
}

function inUse(
  kind: 'git connection' | 'GitHub installation',
  bindings: number,
  code: string
): never {
  throw new OfControlError(
    409,
    `This ${kind} still backs ${bindings} repository binding${bindings === 1 ? '' : 's'}; ` +
      'pause and unbind each Worker or remove its app binding first',
    code
  )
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
    if (!outcome.found)
      throw new OfControlError(404, 'Git connection not found', 'OF_GIT_CONNECTION_NOT_FOUND')
    if (!outcome.removed) inUse('git connection', outcome.bindings, 'OF_GIT_CONNECTION_IN_USE')
    return c.json({ data: { connectionId: id, deleted: true } })
  })

  app.delete('/api/v1/git-deploy/installations/:installationId', async (c) => {
    const id = parse(installationId, c.req.param('installationId'))
    const outcome = await removeIfUnbound(deps, 'plane_github_installations', 'installation_id', id)
    if (!outcome.found)
      throw new OfControlError(
        404,
        'GitHub installation not found',
        'OF_GITHUB_INSTALLATION_NOT_FOUND'
      )
    if (!outcome.removed)
      inUse('GitHub installation', outcome.bindings, 'OF_GITHUB_INSTALLATION_IN_USE')
    return c.json({ data: { installationId: id, deleted: true } })
  })
}
