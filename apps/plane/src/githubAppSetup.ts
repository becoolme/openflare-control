/**
 * State, callback URLs and the App Manifest document for the console GitHub
 * App setup flow. The state nonce is single-use, expires after ten minutes and
 * is bound to the admin session that started the flow; only its SHA-256 is
 * stored so a database dump cannot replay a pending callback.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Context } from 'hono'
import type { Pool } from 'pg'
import type { GitHubAppApiDeps } from './gitProviders/githubAppApi.js'
import { sqlFragment } from './sqlFragment.js'

export const GITHUB_APP_STATE_TTL_MS = 10 * 60_000
const STATE_TTL = '10 minutes'
const STATE_BYTES = 32

export type GitHubAppStatePurpose = 'manifest' | 'install'

export function newGitHubAppState(): string {
  return randomBytes(STATE_BYTES).toString('base64url')
}

export function hashGitHubAppState(state: string): string {
  return createHash('sha256').update(state, 'utf8').digest('hex')
}

/**
 * The principal a pending state is bound to: the admin console session, or
 * the master credential when the flow runs directly against the API.
 */
export function githubAppStateBinding(c: Context): string {
  const session = c.get('consoleSession')
  return session ? `session:${session.idHash}` : 'master'
}

export async function issueGitHubAppState(
  pool: Pick<Pool, 'query'>,
  input: { purpose: GitHubAppStatePurpose; boundTo: string; appId?: string }
): Promise<string> {
  const state = newGitHubAppState()
  const hash = hashGitHubAppState(state)
  await pool.query(
    `insert into plane_github_app_states (state_hash, purpose, bound_to, app_id, expires_at)
     values ($1,$2,$3,$4, now() + interval '${sqlFragment(STATE_TTL)}')`,
    [hash, input.purpose, input.boundTo, input.appId ?? null]
  )
  // Opportunistic cleanup keeps the table bounded without a background job.
  await pool
    .query(`delete from plane_github_app_states where expires_at < now() - interval '1 day'`)
    .catch(() => undefined)
  return state
}

export interface ConsumedGitHubAppState {
  appId: string | null
}

/**
 * Redeem a state exactly once. A malformed value, a wrong purpose, a state
 * bound to another principal, an expired state and a replayed state all
 * return null. The stored hash is compared in constant time before the
 * conditional consume, which is what makes concurrent callbacks race-safe.
 */
export async function consumeGitHubAppState(
  pool: Pick<Pool, 'query'>,
  input: { state: string; purpose: GitHubAppStatePurpose; boundTo: string }
): Promise<ConsumedGitHubAppState | null> {
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(input.state)) return null
  const hash = hashGitHubAppState(input.state)
  const result = await pool.query(
    `select state_hash, app_id, expires_at, consumed_at
       from plane_github_app_states
      where state_hash=$1 and purpose=$2 and bound_to=$3`,
    [hash, input.purpose, input.boundTo]
  )
  const row = result.rows[0] as
    | { state_hash: string; app_id: string | null; expires_at: Date; consumed_at: Date | null }
    | undefined
  if (!row || row.consumed_at) return null
  const stored = Buffer.from(row.state_hash, 'utf8')
  const supplied = Buffer.from(hash, 'utf8')
  if (stored.length !== supplied.length || !timingSafeEqual(stored, supplied)) return null
  if (new Date(row.expires_at).getTime() <= Date.now()) return null
  const consumed = await pool.query(
    `update plane_github_app_states
        set consumed_at=now()
      where state_hash=$1 and consumed_at is null and expires_at > now()
      returning app_id`,
    [hash]
  )
  if ((consumed.rowCount ?? 0) !== 1) return null
  return { appId: (consumed.rows[0]?.app_id as string | null | undefined) ?? null }
}

export interface GitHubAppFormTarget {
  actionUrl: string
  fields: { manifest: string; state: string }
}

export interface GitHubAppManifestConfig {
  consoleOrigin: string
  webhookUrl: string
  ownerType: 'User' | 'Organization'
  organization?: string | null
}

/** GitHub app names are at most 34 characters and must be globally unique. */
export function defaultGitHubAppName(consoleOrigin: string): string {
  let label: string
  try {
    label = new URL(consoleOrigin).hostname.split('.')[0] ?? 'app'
  } catch {
    // ignore: bootstrap validates CONSOLE_PUBLIC_ORIGIN; an invalid value only yields the safe default name
    label = 'app'
  }
  const clean = label
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return `openflare-${clean || 'app'}`.slice(0, 34)
}

export function githubAppManifestTarget(config: GitHubAppManifestConfig): GitHubAppFormTarget {
  if (config.ownerType === 'Organization' && !config.organization) {
    throw new Error('organization is required for an organization-owned App')
  }
  const actionUrl =
    config.ownerType === 'Organization'
      ? `https://github.com/organizations/${encodeURIComponent(config.organization!)}/settings/apps/new`
      : 'https://github.com/settings/apps/new'
  const manifest = {
    name: defaultGitHubAppName(config.consoleOrigin),
    url: config.consoleOrigin,
    hook_attributes: { url: config.webhookUrl, active: true },
    redirect_url: `${config.consoleOrigin}/api/v1/git-deploy/github-app/manifest/callback`,
    setup_url: `${config.consoleOrigin}/api/v1/git-deploy/github-app/install/callback`,
    setup_on_update: true,
    public: false,
    default_permissions: {
      metadata: 'read',
      contents: 'read',
      statuses: 'write',
      pull_requests: 'read',
    },
    default_events: ['push', 'pull_request'],
  }
  return {
    actionUrl,
    fields: { manifest: JSON.stringify(manifest), state: '' },
  }
}

export function githubAppApiDeps(
  input: GitHubAppApiDeps | undefined,
  fallback: GitHubAppApiDeps = {}
): GitHubAppApiDeps {
  return { ...fallback, ...input }
}
