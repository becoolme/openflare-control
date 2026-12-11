import type {
  GitDeploymentBuildLogTail,
  GitDeploymentJobInfo,
  GitDeploymentStatus,
  GitHubAppInfo,
  GitInstallationAccountType,
  GitInstallationInfo,
  GitInstallationInput,
  GitInstallationStatus,
} from '~/composables/useConsoleApi'

export interface GitInstallationDraft {
  installationId: string
  appId: string
  accountLogin: string
  accountType: GitInstallationAccountType
  status: GitInstallationStatus
  privateKeySecretRef: string
  webhookSecretRef: string
}

export const isValidGitInstallationId = (value: string): boolean => /^[0-9]{1,39}$/.test(value)

/** Exact plane shape: `file:/...` or `env-file:UPPER_SNAKE`; never secret material. */
export function isValidGitSecretReference(value: string): boolean {
  if (value.length > 520 || value.length === 0 || /\s/.test(value)) return false
  if (value.startsWith('file:/')) {
    return value.length > 'file:/'.length && value.length <= 'file:/'.length + 512
  }
  if (value.startsWith('env-file:')) {
    return /^[A-Z][A-Z0-9_]{0,127}$/.test(value.slice('env-file:'.length))
  }
  return false
}

/**
 * When the deployment configures a complete GitHub App tuple, an ACTIVE
 * draft must use exactly that tuple. Mirrors the plane's
 * `OF_GITHUB_APP_DEPLOYMENT_MISMATCH` rejection so the form explains itself
 * before the request; a disabled/absent advertisement changes nothing.
 */
export function gitHubAppMismatch(
  draft: GitInstallationDraft,
  deploymentApp: GitHubAppInfo | null | undefined
): string | null {
  if (!deploymentApp?.enabled || draft.status !== 'ACTIVE') return null
  const input = normalizeGitInstallationDraft(draft).input
  if (input.appId !== deploymentApp.appId)
    return 'GitHub App id does not match the deployment configuration.'
  if (input.privateKeySecretRef !== deploymentApp.privateKeySecretRef)
    return 'Private key secret reference does not match the deployment configuration.'
  if (input.webhookSecretRef !== deploymentApp.webhookSecretRef)
    return 'Webhook secret reference does not match the deployment configuration.'
  return null
}

/** Pre-fill the credential tuple of a fresh draft from the deployment
 *  advertisement; a disabled advertisement leaves the draft untouched. */
export function gitInstallationDraftWithGitHubApp(
  draft: GitInstallationDraft,
  deploymentApp: GitHubAppInfo | null | undefined
): GitInstallationDraft {
  if (!deploymentApp?.enabled) return draft
  return {
    ...draft,
    appId: deploymentApp.appId ?? draft.appId,
    privateKeySecretRef: deploymentApp.privateKeySecretRef ?? draft.privateKeySecretRef,
    webhookSecretRef: deploymentApp.webhookSecretRef ?? draft.webhookSecretRef,
  }
}

export function validateGitInstallationDraft(
  draft: GitInstallationDraft,
  deploymentApp?: GitHubAppInfo | null
): string | null {
  const normalized = normalizeGitInstallationDraft(draft)
  const input = normalized.input
  if (!isValidGitInstallationId(normalized.installationId)) return 'Invalid installation ID.'
  if (!isValidGitInstallationId(input.appId)) return 'Invalid app ID.'
  if (input.accountLogin.length < 1 || input.accountLogin.length > 100) {
    return 'Invalid account login.'
  }
  if (input.accountType !== 'User' && input.accountType !== 'Organization') {
    return 'Invalid account type.'
  }
  if (!['ACTIVE', 'SUSPENDED', 'REMOVED'].includes(input.status ?? '')) return 'Invalid status.'
  if (!isValidGitSecretReference(input.privateKeySecretRef)) {
    return 'Invalid private key secret reference.'
  }
  if (!isValidGitSecretReference(input.webhookSecretRef)) {
    return 'Invalid webhook secret reference.'
  }
  return gitHubAppMismatch(draft, deploymentApp)
}

export function normalizeGitInstallationDraft(draft: GitInstallationDraft): {
  installationId: string
  input: GitInstallationInput
} {
  return {
    installationId: draft.installationId.trim(),
    input: {
      appId: draft.appId.trim(),
      accountLogin: draft.accountLogin.trim(),
      accountType: draft.accountType,
      status: draft.status,
      privateKeySecretRef: draft.privateKeySecretRef.trim(),
      webhookSecretRef: draft.webhookSecretRef.trim(),
    },
  }
}

/** Full upsert body for a row action. Secret fields remain references; no
 *  installation secret value is ever present in console state. */
export function gitInstallationInputFrom(
  installation: GitInstallationInfo,
  status: GitInstallationStatus = installation.status
): GitInstallationInput {
  return {
    appId: installation.appId,
    accountLogin: installation.accountLogin,
    accountType: installation.accountType,
    status,
    privateKeySecretRef: installation.privateKeySecretRef,
    webhookSecretRef: installation.webhookSecretRef,
  }
}

export interface GitBindingDraft {
  /** Omitted or 'github' keeps the original GitHub App shape. */
  provider?: 'github' | 'gitlab' | 'gitea'
  installationId: string
  /** GitLab/Gitea connection; required when provider is a forge. */
  connectionId?: string
  repository: string
  branch: string
  rootDirectory: string
  /** Space- or comma-separated repository-relative globs; empty means none. */
  watchPaths: string
  installCommand: string
  buildCommand: string
}

const hasControlCharacters = (value: string): boolean => {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 32 || code === 127) return true
  }
  return false
}

export function isValidGitRepository(value: string): boolean {
  const parts = value.trim().split('/')
  const [owner, name] = parts
  return (
    parts.length === 2 &&
    owner !== undefined &&
    name !== undefined &&
    owner.length <= 39 &&
    /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(owner) &&
    !owner.endsWith('-') &&
    name.length <= 100 &&
    /^[A-Za-z0-9._-]+$/.test(name) &&
    name !== '.' &&
    name !== '..'
  )
}

/** One forge namespace/project path segment (mirrors the plane rule). */
function isValidForgeSegment(segment: string, max: number): boolean {
  return (
    segment.length > 0 &&
    segment.length <= max &&
    /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(segment) &&
    !segment.endsWith('.') &&
    !segment.endsWith('.git') &&
    !segment.endsWith('.atom')
  )
}

/**
 * Repository path for a provider: GitHub and Gitea are `owner/name`; GitLab
 * allows nested groups (`group/subgroup/project`).
 */
export function isValidProviderRepository(
  provider: GitBindingDraft['provider'],
  value: string
): boolean {
  if (!provider || provider === 'github') return isValidGitRepository(value)
  const parts = value.trim().split('/')
  if (provider === 'gitea') {
    return (
      parts.length === 2 &&
      isValidForgeSegment(parts[0] ?? '', 40) &&
      isValidForgeSegment(parts[1] ?? '', 100)
    )
  }
  return (
    parts.length >= 2 &&
    parts.length <= 21 &&
    value.trim().length <= 511 &&
    parts.every((part) => isValidForgeSegment(part, 255))
  )
}

export function isValidGitBranchName(branch: string): boolean {
  if (
    branch.length === 0 ||
    branch.length > 255 ||
    /\s/.test(branch) ||
    hasControlCharacters(branch) ||
    /[~^:?*[\]\\]/.test(branch) ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.includes('//') ||
    branch.includes('..') ||
    branch.includes('@{') ||
    branch === '@'
  ) {
    return false
  }
  return branch
    .split('/')
    .every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'))
}

export function isValidGitRootDirectory(value: string): boolean {
  if (value === '.') return true
  if (
    value.length === 0 ||
    value.length > 1024 ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.includes('\\') ||
    hasControlCharacters(value)
  ) {
    return false
  }
  return value.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..')
}

/** Split the watch-path input on commas or whitespace and drop duplicates. */
export function parseGitWatchPaths(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/[\s,]+/)
        .map((part) => part.trim())
        .filter((part) => part.length > 0)
    ),
  ]
}

/** Repository-relative glob accepted by the plane's changed-file router. */
export function isValidGitWatchPath(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 256 &&
    !value.startsWith('/') &&
    !value.endsWith('/') &&
    !value.includes('\\') &&
    !hasControlCharacters(value) &&
    value.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..')
  )
}

export function validateGitBindingDraft(draft: GitBindingDraft): string | null {
  const forge = draft.provider !== undefined && draft.provider !== 'github'
  if (forge ? !draft.connectionId : !draft.installationId) {
    return forge ? 'Connection required.' : 'Installation required.'
  }
  if (!isValidProviderRepository(draft.provider, draft.repository)) return 'Invalid repository.'
  if (!isValidGitBranchName(draft.branch.trim())) return 'Invalid branch.'
  if (!isValidGitRootDirectory(draft.rootDirectory.trim() || '.')) return 'Invalid root directory.'
  const watchPaths = parseGitWatchPaths(draft.watchPaths)
  if (watchPaths.length > 20) return 'At most 20 watch paths.'
  if (watchPaths.some((path) => !isValidGitWatchPath(path))) return 'Invalid watch path.'
  if (draft.installCommand.trim().length > 1024) return 'Install command too long.'
  if (draft.buildCommand.trim().length > 1024) return 'Build command too long.'
  return null
}

export function normalizeGitBindingDraft(draft: GitBindingDraft) {
  const scope =
    draft.provider && draft.provider !== 'github'
      ? { provider: draft.provider, connectionId: draft.connectionId ?? '' }
      : { installationId: draft.installationId }
  return {
    ...scope,
    repository: draft.repository.trim(),
    branch: draft.branch.trim(),
    rootDirectory: draft.rootDirectory.trim() || '.',
    watchPaths: parseGitWatchPaths(draft.watchPaths),
    installCommand: draft.installCommand.trim() || null,
    buildCommand: draft.buildCommand.trim() || null,
  }
}

export function shortCommitSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 7) : '—'
}

export function gitDeploymentTone(
  status: GitDeploymentStatus | string
): 'ok' | 'warn' | 'err' | 'info' | 'neu' {
  if (status === 'SUCCEEDED') return 'ok'
  if (status === 'FAILED') return 'err'
  if (status === 'CANCELED' || status === 'SUPERSEDED' || status === 'SKIPPED') return 'neu'
  if (status === 'QUEUED') return 'warn'
  return 'info'
}

export function formatGitTimestamp(value: string | null | undefined): string {
  return value ? new Date(value).toLocaleString() : '—'
}

export function gitDeploymentError(job: GitDeploymentJobInfo): string | null {
  if (job.errorCode && job.errorMessage) return `${job.errorCode}: ${job.errorMessage}`
  return job.errorMessage ?? job.errorCode
}

/** Return the runner-recorded bounded tail only when it has the documented
 * shape. Unknown metadata must not be rendered as log evidence. */
export function gitDeploymentBuildLogTail(
  job: GitDeploymentJobInfo
): GitDeploymentBuildLogTail | null {
  const tail = job.metadata?.buildLogTail
  if (!tail || typeof tail !== 'object' || Array.isArray(tail)) return null
  const record = tail as Record<string, unknown>
  const hasStdout = Object.hasOwn(record, 'stdout')
  const hasStderr = Object.hasOwn(record, 'stderr')
  const omitted = record.omitted === 'too-large'
  // Empty strings are real captured output; a bare object is not. Only the
  // omission marker may stand in for missing stdout/stderr fields.
  if (!omitted && !hasStdout && !hasStderr) return null
  if (
    (hasStdout && typeof record.stdout !== 'string') ||
    (hasStderr && typeof record.stderr !== 'string')
  ) {
    return null
  }
  return {
    stdout: hasStdout ? (record.stdout as string) : '',
    stderr: hasStderr ? (record.stderr as string) : '',
    outputTruncated: record.outputTruncated === true,
    complete: false,
    ...(omitted ? { omitted: 'too-large' as const } : {}),
  }
}

export function gitDeploymentStatusTime(job: GitDeploymentJobInfo): string | null {
  return job.finishedAt ?? job.updatedAt ?? job.createdAt
}

/** Mirrors the plane's terminal set: SUCCEEDED/FAILED/SUPERSEDED/CANCELED/SKIPPED. */
export function isTerminalGitDeploymentStatus(status: GitDeploymentStatus | string): boolean {
  return (
    status === 'SUCCEEDED' ||
    status === 'FAILED' ||
    status === 'SUPERSEDED' ||
    status === 'CANCELED' ||
    status === 'SKIPPED'
  )
}

/**
 * An executing job with cancelRequestedAt is still non-terminal — the owning
 * runner has not reported a terminal outcome yet. The UI shows the request
 * marker instead of pretending the job is already canceled.
 */
export function gitDeploymentCancelRequested(job: GitDeploymentJobInfo): boolean {
  return !isTerminalGitDeploymentStatus(job.status) && job.cancelRequestedAt != null
}
