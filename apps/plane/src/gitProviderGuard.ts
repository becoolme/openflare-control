import type { PoolClient } from 'pg'
import { OfControlError } from 'openflare-control'
import { sqlFragment } from './sqlFragment.js'

/** Hold the same row as binding creation. Count in a separate statement so
 * READ COMMITTED observes bindings that committed while the lock waited. */
export async function lockForProviderRemoval(
  client: PoolClient,
  provider: 'connection' | 'installation',
  id: string
): Promise<boolean> {
  const connection = provider === 'connection'
  const table = connection ? 'plane_git_connections' : 'plane_github_installations'
  const column = connection ? 'connection_id' : 'installation_id'
  const target = await client.query(
    `select status from ${sqlFragment(table)} where ${sqlFragment(column)}=$1 for update`,
    [id]
  )
  if (!target.rows.length || target.rows[0].status === 'REMOVED') return false
  const usage = await client.query(
    `select count(*)::int as bindings from plane_git_repositories where ${sqlFragment(column)}=$1`,
    [id]
  )
  const bindings = Number(usage.rows[0].bindings)
  if (bindings > 0) {
    if (connection) inUse('git connection', bindings, 'OF_GIT_CONNECTION_IN_USE')
    inUse('GitHub installation', bindings, 'OF_GITHUB_INSTALLATION_IN_USE')
  }
  return true
}

function inUse(
  kind: 'git connection' | 'GitHub installation',
  bindings: number,
  code: string
): never {
  throw new OfControlError(
    409,
    `This ${kind} still backs ${bindings} repository binding${bindings === 1 ? '' : 's'}; ` +
      'disconnect them before removing it',
    code
  )
}
