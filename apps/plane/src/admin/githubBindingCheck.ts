/**
 * Shared bind-time GitHub repository check for the Worker and app binding
 * routes. Both routes resolve the installation credentials themselves and call
 * this before opening any database transaction, so the GitHub round trip never
 * holds a pooled client or an advisory lock.
 */
import { OfControlError } from 'openflare-control'
import { assertGitHubRepositoryBinding } from '../gitProviders/githubBinding.js'
import { readSecretReference } from '../gitPushChangedFiles.js'
import type { AdminDeps } from './context.js'

export interface GitHubBindingCheckInput {
  installationId: string
  appId: string
  privateKeySecretRef: string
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
 * branch exists.
 */
export async function verifyGitHubBindingRepository(
  deps: AdminDeps,
  input: GitHubBindingCheckInput
): Promise<void> {
  let privateKey: string
  try {
    privateKey = (deps.gitBinding?.readSecretReference ?? readSecretReference)(
      input.privateKeySecretRef
    )
  } catch {
    throw githubCredentialsUnavailable()
  }
  await assertGitHubRepositoryBinding(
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
