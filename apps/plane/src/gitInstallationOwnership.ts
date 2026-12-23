/**
 * Team ownership of an installation-wide GitHub App installation.
 *
 * An installation is a credential for every repository the App installation
 * can reach, so its numeric id is not by itself team authorization. A team may
 * keep using an installation it already binds; the first team to bind an
 * installation claims it, and another team is then refused. Every binding
 * path (app source, worker binding, worker import) must apply the same rule,
 * and the caller must hold the `plane-git-installation:<id>` advisory lock
 * when the decision is followed by a write so the first claim is atomic.
 *
 * The helpers take a pool or a transaction client; the caller decides whether
 * the read runs inside a transaction.
 */
import type { Pool, PoolClient } from 'pg'
import { OfControlError } from 'openflare-control'
import { sqlFragment } from './sqlFragment.js'

export type InstallationQueryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>

export interface GitHubInstallationRow {
  installation_id: string
  app_id: string
  account_login: string
  status: string
  private_key_secret_ref: string
}

/**
 * Refuse a team that did not bind the installation while another team did.
 * A team with any binding for the installation keeps access.
 */
export async function assertGitHubInstallationOwnedByTeam(
  db: InstallationQueryable,
  team: string,
  installationId: string
): Promise<void> {
  const other = await db.query(
    `select team_id from plane_git_repositories
      where installation_id=$1 and team_id<>$2 limit 1`,
    [installationId, team]
  )
  if (!other.rows.length) return
  const own = await db.query(
    `select 1 from plane_git_repositories
      where installation_id=$1 and team_id=$2 limit 1`,
    [installationId, team]
  )
  if (own.rows.length) return
  throw new OfControlError(
    403,
    'GitHub installation is not owned by this team',
    'OF_GIT_INSTALLATION_NOT_OWNED'
  )
}

/** Load an installation regardless of status; `lock` takes a row lock. */
export async function loadGitHubInstallation(
  db: InstallationQueryable,
  id: string,
  lock = false
): Promise<GitHubInstallationRow> {
  const result = await db.query(
    `select installation_id, account_login, status, app_id, private_key_secret_ref
       from plane_github_installations
      where installation_id=$1${sqlFragment(lock ? '\n      for update' : '')}`,
    [id]
  )
  const installation = result.rows[0] as GitHubInstallationRow | undefined
  if (!installation) {
    throw new OfControlError(
      404,
      'GitHub installation not found',
      'OF_GITHUB_INSTALLATION_NOT_FOUND'
    )
  }
  return installation
}

/** Load an installation and refuse one that is not ACTIVE. */
export async function loadActiveGitHubInstallation(
  db: InstallationQueryable,
  id: string,
  lock = false
): Promise<GitHubInstallationRow> {
  const installation = await loadGitHubInstallation(db, id, lock)
  if (installation.status !== 'ACTIVE') {
    throw new OfControlError(
      409,
      'GitHub installation is not active',
      'OF_GITHUB_INSTALLATION_INACTIVE'
    )
  }
  return installation
}
