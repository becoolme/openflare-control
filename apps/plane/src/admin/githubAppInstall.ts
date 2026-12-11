/**
 * GitHub App install flow (issue #746).
 *
 * The console starts an installation with a one-time `state` nonce bound to
 * the signed-in console session, then GitHub redirects the browser to the
 * App's Setup URL. The callback consumes the nonce exactly once, asks the
 * trusted runner for the installation's real account and App id, and registers
 * the installation with the deployment's configured credential references.
 * Query parameters from the redirect are never trusted as account data.
 */
import { randomBytes } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { upsertGitInstallation } from '../gitDeployments.js'
import {
  GITHUB_APP_INSTALL_STATE_TTL_MS,
  type GitHubAppInstallConfig,
} from '../githubAppInstall.js'
import { fetchGitHubAppInfo, fetchGitHubInstallationInfo } from './gitCatalog.js'
import { type AdminDeps, parse, readJsonOrEmpty, sha256 } from './context.js'

const emptyBody = z.object({}).strict()
const setupState = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const installationId = z.string().regex(/^[0-9]{1,39}$/)

const setupQuery = z.object({
  state: setupState,
  installation_id: installationId.optional(),
  setup_action: z.enum(['install', 'update', 'request']).default('install'),
})

function requireConfig(deps: AdminDeps): GitHubAppInstallConfig {
  if (!deps.gitHubApp) {
    throw new OfControlError(
      503,
      'GitHub App install flow is not configured',
      'OF_GITHUB_APP_NOT_CONFIGURED'
    )
  }
  return deps.gitHubApp
}

function consoleSession(c: Context): { idHash: string } {
  const session = c.get('consoleSession') as { idHash: string } | undefined
  if (!session) {
    throw new OfControlError(
      403,
      'The GitHub App install flow needs a console session',
      'OF_GITHUB_APP_INSTALL_SESSION_REQUIRED'
    )
  }
  return session
}

function setupRedirect(
  c: Context,
  outcome: 'installed' | 'updated' | 'requested',
  id?: string
): Response {
  const target = new URL('/settings', 'http://console.local')
  target.searchParams.set('github', outcome)
  if (id) target.searchParams.set('installation_id', id)
  c.header('Cache-Control', 'no-store')
  return c.redirect(target.pathname + target.search, 303)
}

export function registerGitHubAppInstall(app: Hono, deps: AdminDeps): void {
  /**
   * Start an installation. The returned URL carries only the public App slug
   * and a new nonce; the App private key stays in the trusted runner.
   */
  app.post('/api/v1/git-deploy/github-app/install', async (c) => {
    const session = consoleSession(c)
    parse(emptyBody, await readJsonOrEmpty(c, 1024))
    const config = requireConfig(deps)
    const info = await fetchGitHubAppInfo(deps)
    if (info.id !== config.appId) {
      throw new OfControlError(
        502,
        'The trusted runner reported an unexpected GitHub App',
        'OF_GITHUB_APP_MISMATCH'
      )
    }
    const state = randomBytes(32).toString('base64url')
    const expiresAt = new Date(Date.now() + GITHUB_APP_INSTALL_STATE_TTL_MS)
    // Opportunistic cleanup: used and expired setup states have no audit value.
    await deps.pool.query(
      "delete from plane_github_install_states where expires_at < now() - interval '1 day'"
    )
    await deps.pool.query(
      `insert into plane_github_install_states (state_hash, session_id_hash, expires_at)
       values ($1,$2,$3)`,
      [sha256(state), session.idHash, expiresAt]
    )
    const installUrl = new URL(`https://github.com/apps/${info.slug}/installations/new`)
    installUrl.searchParams.set('state', state)
    c.header('Cache-Control', 'no-store')
    return c.json(
      { data: { installUrl: installUrl.toString(), expiresAt: expiresAt.toISOString() } },
      201
    )
  })

  /**
   * The App Setup URL callback. `state` must match a live nonce created for
   * this console session; consuming it is atomic, so a replay finds no row.
   */
  app.get('/api/v1/git-deploy/github-app/callback', async (c) => {
    const session = consoleSession(c)
    const query = parse(setupQuery, c.req.query())
    const config = query.setup_action === 'request' ? deps.gitHubApp : requireConfig(deps)
    const consumed = await deps.pool.query(
      `update plane_github_install_states
          set used_at=now()
        where state_hash=$1 and session_id_hash=$2
          and used_at is null and expires_at > now()
        returning state_hash`,
      [sha256(query.state), session.idHash]
    )
    if ((consumed.rowCount ?? 0) !== 1) {
      throw new OfControlError(
        400,
        'GitHub App setup link is invalid, expired or already used',
        'OF_GITHUB_APP_SETUP_STATE_INVALID'
      )
    }
    if (query.setup_action === 'request') return setupRedirect(c, 'requested')
    if (!query.installation_id) {
      throw new OfControlError(
        400,
        'GitHub App setup callback is missing the installation id',
        'OF_GITHUB_APP_SETUP_INSTALLATION_REQUIRED'
      )
    }
    const info = await fetchGitHubInstallationInfo(deps, query.installation_id)
    if (info.appId !== config!.appId) {
      throw new OfControlError(
        409,
        'GitHub installation belongs to a different App',
        'OF_GITHUB_APP_MISMATCH'
      )
    }
    await upsertGitInstallation(deps.pool, {
      installationId: info.installationId,
      appId: info.appId,
      accountLogin: info.accountLogin,
      accountType: info.accountType,
      status: info.status,
      privateKeySecretRef: config!.privateKeySecretRef,
      webhookSecretRef: config!.webhookSecretRef,
    })
    return setupRedirect(
      c,
      query.setup_action === 'update' ? 'updated' : 'installed',
      info.installationId
    )
  })
}
