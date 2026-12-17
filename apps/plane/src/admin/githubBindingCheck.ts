/**
 * Shared bind-time GitHub repository check for the Worker and app binding
 * routes. Both routes resolve the installation credentials themselves and call
 * this before opening any database transaction, so the GitHub round trip never
 * holds a pooled client or an advisory lock.
 */
import { OfControlError } from 'openflare-control'
import { assertGitHubRepositoryBinding } from '../gitProviders/githubBinding.js'
import { resolveInstallationPrivateKey } from '../githubAppCredentials.js'
import { logPlaneEvent } from '../observability.js'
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

export function githubCredentialsUnavailable(cause?: unknown): OfControlError {
  const error = new OfControlError(
    503,
    'GitHub App credentials are unavailable',
    'OF_GITHUB_APP_CREDENTIALS_UNAVAILABLE'
  )
  // Kept off the response body; the stable 503 is all a caller needs.
  if (cause !== undefined) error.cause = cause
  return error
}

/** Stable failure class for the credential-resolution log: an error name and,
 * when present, a bounded machine code (for example a Postgres `code`). */
function credentialFailureClass(error: unknown): { errorName: string; errorCode?: string } {
  if (!(error instanceof Error)) return { errorName: 'unknown' }
  const code = (error as { code?: unknown }).code
  return { errorName: error.name, ...(typeof code === 'string' ? { errorCode: code } : {}) }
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
  } catch (error) {
    // The 503 stays stable for callers, but a transient database outage, a
    // missing secret reference and corrupt key material must be distinguishable
    // for triage. Log the failure class only: never key or secret material.
    logPlaneEvent('error', 'GitHub App credential resolution failed', {
      details: {
        ...credentialFailureClass(error),
        installationId: input.installationId,
        appId: input.appId,
      },
    })
    throw githubCredentialsUnavailable(error)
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
