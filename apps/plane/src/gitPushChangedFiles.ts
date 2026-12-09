/**
 * Resolve a push's changed-file set for routing.
 *
 * The webhook payload is enough for a normal push. A truncated commit list or
 * a forced ref is not, so this module asks the owning provider's compare API
 * between the previous commit and the new head. Any failure clears the set:
 * the caller then deploys every service instead of risking a skip.
 */
import { readFileSync } from 'node:fs'
import type { Pool } from 'pg'
import {
  createPinnedForgeFetch,
  fetchGiteaCompare,
  fetchGitHubCompare,
  fetchGitLabCompare,
  type CompareHttpOptions,
  type GitCompareResult,
} from './gitProviders/compare.js'
import type { GitWebhookEvent } from './gitProviders/types.js'
import type { SecretsCipher } from './secretsCipher.js'

const shaHex = /^[0-9a-f]{40}$/
const zeroSha = /^0{40}$/

export interface PushCompareDeps extends CompareHttpOptions {
  /** Decrypts GitLab/Gitea connection tokens. GitHub needs no plane cipher. */
  secrets?: SecretsCipher
  /** Test hook for `file:` and `env-file:` secret references. */
  readSecretReference?: (reference: string) => string
  /** GitHub.com API origin override for tests. */
  githubApiBaseUrl?: string
  /** Clock override for the GitHub App JWT. */
  now?: () => number
}

interface SqlRow {
  [key: string]: unknown
}

const text = (value: unknown): string => (value == null ? '' : String(value))

/** Resolve the plane's two secret-reference shapes, never returning a log value. */
export function readSecretReference(reference: string): string {
  if (reference.startsWith('file:/')) {
    return readFileSync(reference.slice('file:'.length), 'utf8').trim()
  }
  if (reference.startsWith('env-file:')) {
    const path = process.env[reference.slice('env-file:'.length)]
    if (!path) throw new Error('secret reference names an unset environment variable')
    return readFileSync(path, 'utf8').trim()
  }
  throw new Error('unsupported secret reference')
}

async function comparePushFiles(
  pool: Pick<Pool, 'query'>,
  event: GitWebhookEvent,
  deps: PushCompareDeps
): Promise<GitCompareResult | null> {
  const base = event.beforeCommitSha
  const head = event.commitSha
  if (!base || !head || !shaHex.test(base) || !shaHex.test(head) || zeroSha.test(base)) {
    return null
  }
  if (base === head) return { files: [], incomplete: false }
  const provider = event.provider ?? 'github'
  const owner = event.repositoryOwner
  const name = event.repositoryName
  if (!owner || !name) return null

  if (provider === 'github') {
    if (!event.installationId) return null
    const result = await pool.query(
      `select app_id, private_key_secret_ref
         from plane_github_installations
        where installation_id=$1 and status='ACTIVE'`,
      [event.installationId]
    )
    const row = result.rows[0] as SqlRow | undefined
    if (!row) return null
    let privateKey: string
    try {
      privateKey = (deps.readSecretReference ?? readSecretReference)(
        text(row.private_key_secret_ref)
      )
    } catch {
      return null
    }
    return fetchGitHubCompare(
      {
        owner,
        name,
        base,
        head,
        appId: text(row.app_id),
        privateKey,
        installationId: event.installationId,
        ...(deps.githubApiBaseUrl ? { apiBaseUrl: deps.githubApiBaseUrl } : {}),
        ...(deps.now ? { now: deps.now } : {}),
      },
      deps
    )
  }

  if ((provider !== 'gitlab' && provider !== 'gitea') || !event.connectionId) return null
  if (!deps.secrets) return null
  const result = await pool.query(
    `select base_url, access_token
       from plane_git_connections
      where connection_id=$1 and provider=$2 and status='ACTIVE'`,
    [event.connectionId, provider]
  )
  const row = result.rows[0] as SqlRow | undefined
  if (!row) return null
  let token: string
  try {
    token = deps.secrets.decrypt(text(row.access_token))
  } catch {
    return null
  }
  const input = { baseUrl: text(row.base_url), token, owner, name, base, head }
  // Self-hosted forge hosts are tenant-supplied: pin their DNS answer at
  // connect time unless a test injects its own fetch.
  const forgeDeps = { ...deps, fetchImpl: deps.fetchImpl ?? createPinnedForgeFetch() }
  return provider === 'gitlab'
    ? fetchGitLabCompare(input, forgeDeps)
    : fetchGiteaCompare(input, forgeDeps)
}

/**
 * Replace an incomplete push file set with the provider's compare result.
 * Returns the event unchanged when the payload already carries a complete set.
 * A failed or empty compare clears the set so routing deploys everything.
 */
export async function resolvePushChangedFiles(
  pool: Pick<Pool, 'query'>,
  event: GitWebhookEvent,
  deps: PushCompareDeps = {}
): Promise<GitWebhookEvent> {
  if (event.eventType !== 'push' || !event.changedFiles?.incomplete) return event
  const compared = await comparePushFiles(pool, event, deps)
  if (compared && compared.files.length > 0) {
    return { ...event, changedFiles: compared }
  }
  return { ...event, changedFiles: undefined }
}
