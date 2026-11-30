import type { GitDeploymentJobInfo, GitDeploymentStatus } from '~/composables/useConsoleApi'

export interface GitBindingDraft {
  installationId: string
  repository: string
  branch: string
  rootDirectory: string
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

export function validateGitBindingDraft(draft: GitBindingDraft): string | null {
  if (!draft.installationId) return 'Installation required.'
  if (!isValidGitRepository(draft.repository)) return 'Invalid repository.'
  if (!isValidGitBranchName(draft.branch.trim())) return 'Invalid branch.'
  if (!isValidGitRootDirectory(draft.rootDirectory.trim() || '.')) return 'Invalid root directory.'
  if (draft.installCommand.trim().length > 1024) return 'Install command too long.'
  if (draft.buildCommand.trim().length > 1024) return 'Build command too long.'
  return null
}

export function normalizeGitBindingDraft(draft: GitBindingDraft) {
  return {
    installationId: draft.installationId,
    repository: draft.repository.trim(),
    branch: draft.branch.trim(),
    rootDirectory: draft.rootDirectory.trim() || '.',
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
  if (status === 'CANCELED' || status === 'SUPERSEDED') return 'neu'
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

export function gitDeploymentStatusTime(job: GitDeploymentJobInfo): string | null {
  return job.finishedAt ?? job.updatedAt ?? job.createdAt
}

/** Mirrors the plane's terminal set: SUCCEEDED/FAILED/SUPERSEDED/CANCELED. */
export function isTerminalGitDeploymentStatus(status: GitDeploymentStatus | string): boolean {
  return (
    status === 'SUCCEEDED' ||
    status === 'FAILED' ||
    status === 'SUPERSEDED' ||
    status === 'CANCELED'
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
