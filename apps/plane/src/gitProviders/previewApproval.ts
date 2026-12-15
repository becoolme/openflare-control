/**
 * Authorization for label-based fork preview approval.
 *
 * A pull/merge request label event proves only that an actor applied a label.
 * The label payload does not carry the actor's repository permission, so the
 * webhook ingress asks the forge before the preview handler may treat the
 * label as an approval. The console approval path is already reached through
 * the team-scoped admin route; this sibling path must check the same
 * write/maintainer/owner authority.
 *
 * Every lookup failure, missing credential or malformed response fails closed:
 * the label is ignored and the preview stays awaiting approval.
 */
import type { Pool } from 'pg'
import { loadActiveGitHubInstallation } from '../gitInstallationOwnership.js'
import { resolveInstallationPrivateKey } from '../githubAppCredentials.js'
import type { SecretsCipher } from '../secretsCipher.js'
import { secretContexts } from '../secretContexts.js'
import {
  createPinnedForgeFetch,
  fetchGitHubInstallationToken,
  requestJsonWithStatus,
  type CompareHttpOptions,
} from './compare.js'
import type { OutboundDnsLookup } from '../outboundUrl.js'
import { objectOrNull } from './shared.js'
import type { GitProviderId, GitWebhookEvent } from './types.js'

const GITHUB_API_VERSION = '2022-11-28'
/** GitHub maps the maintainer role to `write` and triage to `read`. */
const GITHUB_WRITE_PERMISSIONS = new Set(['admin', 'maintain', 'write'])
/** Gitea reports owner/admin/write for write access. */
const GITEA_WRITE_PERMISSIONS = new Set(['admin', 'owner', 'write'])
/** GitLab Developer (30) is the lowest role with push access. */
const GITLAB_WRITE_ACCESS_LEVEL = 30
const GITLAB_MEMBERS_PAGE_SIZE = 100

export interface PreviewLabelApprovalDeps extends CompareHttpOptions {
  pool: Pick<Pool, 'query'>
  secrets: SecretsCipher
  /** GitHub.com API origin override for tests. */
  githubApiBaseUrl?: string
  /** Test hook for legacy GitHub App key references. */
  readSecretReference?: (reference: string) => string
  /** Clock override for the GitHub App JWT. */
  now?: () => number
  /** Test-only DNS resolver for self-hosted forge API requests. */
  forgeDnsLookup?: OutboundDnsLookup
}

/** True when the event is a fork label that could approve a preview. */
export function needsLabelActorAuthorization(event: GitWebhookEvent): boolean {
  const pr = event.pullRequest
  return pr?.kind === 'label' && pr.isFork && pr.addedLabels.length > 0
}

/**
 * True only when the event sender has write, maintainer or owner authority on
 * the repository. A missing actor, missing event scope or unknown provider is
 * never authorized.
 */
export async function authorizePreviewLabelActor(
  event: GitWebhookEvent,
  deps: PreviewLabelApprovalDeps
): Promise<boolean> {
  if (!needsLabelActorAuthorization(event)) return false
  const actor = event.actorLogin
  const owner = event.repositoryOwner
  const name = event.repositoryName
  if (!actor || !owner || !name) return false
  const provider = event.provider ?? 'github'
  try {
    return provider === 'github'
      ? await authorizeGitHubLabelActor(event, actor, owner, name, deps)
      : await authorizeForgeLabelActor(provider, event, actor, owner, name, deps)
  } catch {
    // ignore: any unexpected failure denies the label; the preview waits for a console approval
    return false
  }
}

async function authorizeGitHubLabelActor(
  event: GitWebhookEvent,
  actor: string,
  owner: string,
  name: string,
  deps: PreviewLabelApprovalDeps
): Promise<boolean> {
  const installationId = event.installationId
  if (!installationId) return false
  let installation
  try {
    installation = await loadActiveGitHubInstallation(deps.pool, installationId)
  } catch {
    // ignore: a missing or suspended installation cannot approve a preview
    return false
  }
  let privateKey: string
  try {
    privateKey = await resolveInstallationPrivateKey(
      deps.pool,
      {
        installationId,
        appId: installation.app_id,
        privateKeySecretRef: installation.private_key_secret_ref,
      },
      {
        secrets: deps.secrets,
        ...(deps.readSecretReference ? { readSecretReference: deps.readSecretReference } : {}),
      }
    )
  } catch {
    // ignore: missing App credentials deny the label without exposing the key reference
    return false
  }
  const token = await fetchGitHubInstallationToken(
    {
      appId: installation.app_id,
      privateKey,
      installationId,
      ...(deps.githubApiBaseUrl ? { apiBaseUrl: deps.githubApiBaseUrl } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    },
    deps
  )
  if (!token) return false
  const base = (deps.githubApiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  const result = await requestJsonWithStatus(
    `${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/collaborators/${encodeURIComponent(actor)}/permission`,
    {
      headers: {
        authorization: `Bearer ${token}`,
        'x-github-api-version': GITHUB_API_VERSION,
      },
    },
    deps
  )
  if (!result || result.status !== 200) return false
  const body = objectOrNull(result.body)
  if (!body) return false
  if (typeof body.permission === 'string' && GITHUB_WRITE_PERMISSIONS.has(body.permission)) {
    return true
  }
  const permissions = objectOrNull(objectOrNull(body.user)?.permissions)
  return permissions?.push === true || permissions?.maintain === true || permissions?.admin === true
}

async function authorizeForgeLabelActor(
  provider: GitProviderId,
  event: GitWebhookEvent,
  actor: string,
  owner: string,
  name: string,
  deps: PreviewLabelApprovalDeps
): Promise<boolean> {
  const connectionId = event.connectionId
  if (!connectionId || (provider !== 'gitlab' && provider !== 'gitea')) return false
  const connection = await deps.pool.query(
    `select base_url, access_token, status from plane_git_connections
      where connection_id=$1 and provider=$2`,
    [connectionId, provider]
  )
  const row = connection.rows[0] as Record<string, unknown> | undefined
  if (
    !row ||
    String(row.status) !== 'ACTIVE' ||
    typeof row.base_url !== 'string' ||
    typeof row.access_token !== 'string'
  ) {
    return false
  }
  let token: string
  try {
    token = deps.secrets.decrypt(
      row.access_token,
      secretContexts.gitConnectionAccessToken(connectionId)
    )
  } catch {
    // ignore: an unreadable connection token denies the label
    return false
  }
  if (!token) return false
  const base = row.base_url.replace(/\/+$/, '')
  // Self-hosted forge hosts are tenant-supplied: pin their DNS answer at
  // connect time unless a test injects its own fetch.
  const forgeDeps = {
    ...deps,
    fetchImpl: deps.fetchImpl ?? createPinnedForgeFetch(deps.forgeDnsLookup, deps.maxBytes),
  }
  if (provider === 'gitlab') {
    return authorizeGitLabLabelActor(base, token, actor, owner, name, forgeDeps)
  }
  return authorizeGiteaLabelActor(base, token, actor, owner, name, forgeDeps)
}

async function authorizeGitLabLabelActor(
  base: string,
  token: string,
  actor: string,
  owner: string,
  name: string,
  deps: PreviewLabelApprovalDeps
): Promise<boolean> {
  const project = encodeURIComponent(`${owner}/${name}`)
  const query = new URLSearchParams({
    query: actor,
    per_page: String(GITLAB_MEMBERS_PAGE_SIZE),
  })
  const result = await requestJsonWithStatus(
    `${base}/api/v4/projects/${project}/members/all?${query}`,
    { headers: { 'private-token': token } },
    deps
  )
  if (!result || result.status !== 200 || !Array.isArray(result.body)) return false
  const expected = actor.toLowerCase()
  return result.body.some((entry) => {
    const member = objectOrNull(entry)
    if (!member) return false
    const username = typeof member.username === 'string' ? member.username.toLowerCase() : ''
    const level = typeof member.access_level === 'number' ? member.access_level : 0
    return username === expected && level >= GITLAB_WRITE_ACCESS_LEVEL
  })
}

async function authorizeGiteaLabelActor(
  base: string,
  token: string,
  actor: string,
  owner: string,
  name: string,
  deps: PreviewLabelApprovalDeps
): Promise<boolean> {
  const result = await requestJsonWithStatus(
    `${base}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/collaborators/${encodeURIComponent(actor)}/permission`,
    { headers: { authorization: `token ${token}` } },
    deps
  )
  if (!result || result.status !== 200) return false
  const body = objectOrNull(result.body)
  return typeof body?.permission === 'string' && GITEA_WRITE_PERMISSIONS.has(body.permission)
}
