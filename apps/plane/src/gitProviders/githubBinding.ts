/**
 * Bind-time GitHub repository access checks.
 *
 * A binding stores the repository coordinates, but the installation token is
 * only minted later when a deployment runs. Asking GitHub now turns a typo, a
 * repository outside the installation's selected repositories, or a missing
 * branch into a clear bind-time error instead of a failed build.
 */
import { OfControlError } from 'openflare-control'
import {
  fetchGitHubInstallationToken,
  requestJsonWithStatus,
  type CompareHttpOptions,
  type GitHubAppInstallationInput,
} from './compare.js'

const GITHUB_API_VERSION = '2022-11-28'

export interface GitHubBindingDeps extends CompareHttpOptions {
  /** Test hook for `file:` and `env-file:` secret references. */
  readSecretReference?: (reference: string) => string
  /** GitHub.com API origin override for tests. */
  githubApiBaseUrl?: string
  /** Clock override for the GitHub App JWT. */
  now?: () => number
}

export interface GitHubBindingInput extends GitHubAppInstallationInput {
  owner: string
  name: string
  branch: string
}

function apiBaseUrl(input: Pick<GitHubBindingInput, 'apiBaseUrl'>): string {
  return (input.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '')
}

function responseError(status: number, kind: 'repository' | 'branch'): OfControlError {
  if (status === 404) {
    return kind === 'repository'
      ? new OfControlError(
          404,
          'GitHub repository was not found or is not accessible to the installation',
          'OF_GIT_REPOSITORY_NOT_FOUND'
        )
      : new OfControlError(404, 'GitHub branch was not found', 'OF_GIT_BRANCH_NOT_FOUND')
  }
  if (status === 401 || status === 403) {
    return new OfControlError(
      403,
      'The GitHub App cannot read this repository',
      'OF_GITHUB_REPOSITORY_FORBIDDEN'
    )
  }
  if (status === 429) {
    return new OfControlError(429, 'GitHub API rate limit exceeded', 'OF_GITHUB_RATE_LIMITED')
  }
  return new OfControlError(502, 'GitHub API returned an error', 'OF_GITHUB_API_UNAVAILABLE')
}

async function requestBindingPath(
  url: string,
  token: string,
  kind: 'repository' | 'branch',
  options: CompareHttpOptions
): Promise<void> {
  const result = await requestJsonWithStatus(
    url,
    {
      headers: {
        authorization: `Bearer ${token}`,
        'x-github-api-version': GITHUB_API_VERSION,
      },
    },
    options
  )
  if (!result) {
    throw new OfControlError(502, 'GitHub API is unavailable', 'OF_GITHUB_API_UNAVAILABLE')
  }
  if (result.status < 200 || result.status >= 300) {
    throw responseError(result.status, kind)
  }
}

/**
 * Confirm the installation can reach the repository and that the branch exists.
 * The repository and branch are queried separately so a missing branch is not
 * reported as a missing repository.
 */
export async function assertGitHubRepositoryBinding(
  input: GitHubBindingInput,
  options: CompareHttpOptions = {}
): Promise<void> {
  const token = await fetchGitHubInstallationToken(input, options)
  if (!token) {
    throw new OfControlError(
      502,
      'GitHub App installation token could not be minted',
      'OF_GITHUB_INSTALLATION_TOKEN_FAILED'
    )
  }
  const base = apiBaseUrl(input)
  const owner = encodeURIComponent(input.owner)
  const name = encodeURIComponent(input.name)
  const repository = `${base}/repos/${owner}/${name}`
  await requestBindingPath(repository, token, 'repository', options)
  await requestBindingPath(
    `${repository}/branches/${encodeURIComponent(input.branch)}`,
    token,
    'branch',
    options
  )
}
