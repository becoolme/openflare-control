/**
 * Shared bind-time GitHub repository check for the Worker and app binding
 * routes. Both routes resolve the installation credentials themselves and call
 * this before opening any database transaction, so the GitHub round trip never
 * holds a pooled client or an advisory lock.
 */
import { OfControlError } from 'openflare-control'
import { assertGitHubRepositoryBinding } from '../gitProviders/githubBinding.js'
import { resolveInstallationPrivateKey } from '../githubAppCredentials.js'
import type { AdminDeps } from './context.js'

export interface GitHubBindingCheckInput {
  installationId: string
  appId: string
  /** Kept for callers that already resolved a legacy reference. */
  privateKeySecretRef?: string | null
  owner: string
  name: string
  branch: string
}

export function githubCredentialsUnavailable(): OfControlError {
  return new OfControlError(
    503,
    'GitHub App credentials are unavailable',
    'OF_GITHUB_APP_CREDENTIALS_UNAVAILABLE'
  )
}

/**
 * Ask GitHub whether the installation can reach the repository and whether the
 * branch exists. Returns the branch head commit SHA when GitHub reports one,
 * or null otherwise; create-from-GitHub uses it as the exact first commit.
 */
export async function verifyGitHubBindingRepository(
  deps: AdminDeps,
  input: GitHubBindingCheckInput
): Promise<string | null> {
  let privateKey: string
  try {
    privateKey = await resolveInstallationPrivateKey(
      deps.pool,
      {
        installationId: input.installationId,
        appId: input.appId,
        privateKeySecretRef: input.privateKeySecretRef,
      },
      {
        secrets: deps.secrets,
        ...(deps.gitBinding?.readSecretReference
          ? { readSecretReference: deps.gitBinding.readSecretReference }
          : {}),
      }
    )
  } catch {
    throw githubCredentialsUnavailable()
  }
  return assertGitHubRepositoryBinding(
    {
      appId: input.appId,
      privateKey,
      installationId: input.installationId,
      owner: input.owner,
      name: input.name,
      branch: input.branch,
      ...(deps.gitBinding?.githubApiBaseUrl
        ? { apiBaseUrl: deps.gitBinding.githubApiBaseUrl }
        : {}),
      ...(deps.gitBinding?.now ? { now: deps.gitBinding.now } : {}),
    },
    deps.gitBinding
  )
}
