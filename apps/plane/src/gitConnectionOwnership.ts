/**
 * Team ownership of a self-hosted forge connection.
 *
 * A connection is a credential for every repository its token can reach, so
 * its id is not by itself team authorization. The first team to bind a
 * connection claims it; a team that already binds it keeps access, and another
 * team is refused. The caller must hold the `plane-git-connection:<id>`
 * advisory lock when the decision is followed by a write so the first claim is
 * atomic.
 */
import type { Pool, PoolClient } from 'pg'
import { OfControlError } from 'openflare-control'

export type GitConnectionQueryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>

/**
 * Refuse a team that did not bind the connection while another team did.
 * Disabled rows still count: disconnecting must not release the credential
 * claim or the source-root reservation.
 */
export async function assertGitConnectionOwnedByTeam(
  db: GitConnectionQueryable,
  team: string,
  connectionId: string
): Promise<void> {
  const other = await db.query(
    `select team_id from plane_git_repositories
      where connection_id=$1 and team_id<>$2 limit 1`,
    [connectionId, team]
  )
  if (!other.rows.length) return
  const own = await db.query(
    `select 1 from plane_git_repositories
      where connection_id=$1 and team_id=$2 limit 1`,
    [connectionId, team]
  )
  if (own.rows.length) return
  throw new OfControlError(
    403,
    'Git connection is not owned by this team',
    'OF_GIT_CONNECTION_NOT_OWNED'
  )
}
