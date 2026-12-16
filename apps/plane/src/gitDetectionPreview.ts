/**
 * Detection preview for a GitHub App repository.
 *
 * The plane resolves the selected branch and root directory through the
 * GitHub REST API, then runs the same pure detector used by the builder. No
 * repository clone, checkout or runner job is involved. The result is
 * advisory: the build-time detection on the checked-out source remains
 * authoritative.
 */
import type { Pool } from 'pg'
import { OfControlError } from 'openflare-control'
import {
  dockerfileExposePort,
  isAppBuildReadableFile,
  planAppBuild,
  type AppBuildPlanResult,
} from 'openflare-app-build'
import { readSecretReference } from './secretReference.js'
import { openGitHubSource, type GitHubSourceInput } from './gitProviders/githubContents.js'
import type { CompareHttpOptions } from './gitProviders/compare.js'
import type { SecretsCipher } from './secretsCipher.js'
import { secretContexts } from './secretContexts.js'

export interface GitDetectionPreviewInput {
  installationId: string
  repositoryOwner: string
  repositoryName: string
  branch: string
  rootDirectory: string
}

export interface GitDetectionPreviewDeps extends CompareHttpOptions {
  /** Decrypts console-managed App credentials. */
  secrets?: SecretsCipher
  /** Test hook for `file:` and `env-file:` secret references. */
  readSecretReference?: (reference: string) => string
  /** GitHub.com API origin override for tests. */
  githubApiBaseUrl?: string
  /** Clock override for the GitHub App JWT. */
  now?: () => number
}

export interface GitDetectionPreviewResult {
  plan: AppBuildPlanResult
  dockerfilePresent: boolean
  portHint: number | null
  portHintSource: 'detection' | 'dockerfile' | null
  commitSha: string
}

interface SqlRow {
  [key: string]: unknown
}

const text = (value: unknown): string => (value == null ? '' : String(value))

/**
 * Preview one repository path for a team. Installations are
 * installation-wide credentials, so the team scope cannot be inferred from
 * the id alone: the team must already bind the installation. In particular,
 * an unclaimed installation is not readable merely because the first-team
 * claim rule would let the team bind it later.
 */
export async function previewGitAppBuild(
  pool: Pick<Pool, 'query'>,
  teamId: string,
  input: GitDetectionPreviewInput,
  deps: GitDetectionPreviewDeps = {}
): Promise<GitDetectionPreviewResult> {
  const installation = await pool.query(
    `select i.app_id, i.status, i.private_key_secret_ref, a.private_key_enc
       from plane_github_installations i
       left join plane_github_apps a on a.app_id=i.app_id
      where i.installation_id=$1`,
    [input.installationId]
  )
  const row = installation.rows[0] as SqlRow | undefined
  if (!row) {
    throw new OfControlError(
      404,
      'GitHub installation not found',
      'OF_GITHUB_INSTALLATION_NOT_FOUND'
    )
  }
  if (row.status !== 'ACTIVE') {
    throw new OfControlError(
      409,
      'GitHub installation is not active',
      'OF_GITHUB_INSTALLATION_INACTIVE'
    )
  }
  const owned = await pool.query(
    `select exists(
       select 1 from plane_git_repositories
        where installation_id=$1 and team_id=$2
     ) as own_team`,
    [input.installationId, teamId]
  )
  const ownership = owned.rows[0] as SqlRow | undefined
  if (ownership?.own_team !== true) {
    throw new OfControlError(
      403,
      'GitHub installation is not owned by this team',
      'OF_GIT_INSTALLATION_NOT_OWNED'
    )
  }

  let privateKey: string
  try {
    const sealed =
      row.private_key_enc != null && deps.secrets
        ? deps.secrets.decrypt(
            String(row.private_key_enc),
            secretContexts.githubAppPrivateKey(text(row.app_id))
          )
        : null
    privateKey =
      sealed ?? (deps.readSecretReference ?? readSecretReference)(text(row.private_key_secret_ref))
  } catch {
    throw new OfControlError(
      503,
      'GitHub App credentials are unavailable',
      'OF_GITHUB_APP_CREDENTIALS_UNAVAILABLE'
    )
  }

  const sourceInput: GitHubSourceInput = {
    owner: input.repositoryOwner,
    name: input.repositoryName,
    branch: input.branch,
    rootDirectory: input.rootDirectory,
    appId: text(row.app_id),
    privateKey,
    installationId: input.installationId,
    ...(deps.githubApiBaseUrl ? { apiBaseUrl: deps.githubApiBaseUrl } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  }
  const source = await openGitHubSource(sourceInput, deps)
  const files = new Set(source.files)
  const plan = await planAppBuild({
    files: source.files,
    read: async (path) => (isAppBuildReadableFile(path) ? source.read(path) : null),
  })

  const dockerfilePresent = files.has('Dockerfile')
  const dockerfile = dockerfilePresent ? await source.read('Dockerfile') : null
  const detectionPort = plan.ok ? plan.plan.port : null
  const exposedPort = dockerfile ? dockerfileExposePort(dockerfile) : null

  return {
    plan,
    dockerfilePresent,
    portHint: detectionPort ?? exposedPort,
    portHintSource:
      detectionPort !== null ? 'detection' : exposedPort !== null ? 'dockerfile' : null,
    commitSha: source.commitSha,
  }
}
