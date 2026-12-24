import { formatDate } from './format'
import type {
  GitConnectionCreateInput,
  GitConnectionPatchInput,
  GitDeploymentBuildLogTail,
  GitDeploymentJobInfo,
  GitDeploymentStatus,
  GitInstallationAccountType,
  GitInstallationInfo,
  GitInstallationInput,
  GitInstallationStatus,
  GitProviderId,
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

export type GitInstallationValidationError =
  | 'invalidInstallationId'
  | 'invalidAppId'
  | 'invalidAccountLogin'
  | 'invalidAccountType'
  | 'invalidStatus'
  | 'invalidPrivateKeySecretRef'
  | 'invalidWebhookSecretRef'

export function gitInstallationValidationKey(error: GitInstallationValidationError): string {
  return `gitValidation.${error}`
}

export type GitInstallationValidationField =
  | 'installationId'
  | 'appId'
  | 'accountLogin'
  | 'accountType'
  | 'status'
  | 'privateKeySecretRef'
  | 'webhookSecretRef'

export function validateGitInstallationDraftFields(
  draft: GitInstallationDraft
): Partial<Record<GitInstallationValidationField, GitInstallationValidationError>> {
  const errors: Partial<Record<GitInstallationValidationField, GitInstallationValidationError>> = {}
  const normalized = normalizeGitInstallationDraft(draft)
  const input = normalized.input
  if (!isValidGitInstallationId(normalized.installationId))
    errors.installationId = 'invalidInstallationId'
  if (!isValidGitInstallationId(input.appId)) errors.appId = 'invalidAppId'
  if (input.accountLogin.length < 1 || input.accountLogin.length > 100)
    errors.accountLogin = 'invalidAccountLogin'
  if (input.accountType !== 'User' && input.accountType !== 'Organization')
    errors.accountType = 'invalidAccountType'
  if (!['ACTIVE', 'SUSPENDED', 'REMOVED'].includes(input.status ?? ''))
    errors.status = 'invalidStatus'
  // A console-managed App keeps its credentials in the plane. An empty pair is
  // therefore valid for editing that installation; legacy registrations must
  // name both external references.
  if (input.privateKeySecretRef !== undefined || input.webhookSecretRef !== undefined) {
    if (!isValidGitSecretReference(input.privateKeySecretRef ?? ''))
      errors.privateKeySecretRef = 'invalidPrivateKeySecretRef'
    if (!isValidGitSecretReference(input.webhookSecretRef ?? ''))
      errors.webhookSecretRef = 'invalidWebhookSecretRef'
  }
  return errors
}

export function validateGitInstallationDraft(
  draft: GitInstallationDraft
): GitInstallationValidationError | null {
  return Object.values(validateGitInstallationDraftFields(draft))[0] ?? null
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
      ...(draft.privateKeySecretRef.trim()
        ? { privateKeySecretRef: draft.privateKeySecretRef.trim() }
        : {}),
      ...(draft.webhookSecretRef.trim() ? { webhookSecretRef: draft.webhookSecretRef.trim() } : {}),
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
    ...(installation.privateKeySecretRef
      ? { privateKeySecretRef: installation.privateKeySecretRef }
      : {}),
    ...(installation.webhookSecretRef ? { webhookSecretRef: installation.webhookSecretRef } : {}),
  }
}

export interface GitConnectionDraft {
  provider: Exclude<GitProviderId, 'github'>
  displayName: string
  baseUrl: string
  tokenUsername: string
  /** Create requires a token. On edit an empty field keeps the stored token. */
  accessToken: string
  status: GitInstallationStatus
  rotateWebhookSecret: boolean
}

/** Browser-side shape check only; the plane remains the SSRF and normalization authority. */
export function isValidGitForgeBaseUrl(value: string): boolean {
  if (value.length === 0 || value.length > 2048) return false
  if (!/^[!-~]+$/.test(value) || /[\\%]/.test(value)) return false
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || !/^https:\/\//i.test(value)) return false
  if (url.username || url.password || value.slice(8).split('/')[0]?.includes('@')) return false
  if (url.search || url.hash || value.includes('?') || value.includes('#')) return false
  const rawPath = value.slice(8).replace(/^[^/]*/, '')
  return !rawPath.split('/').some((segment) => segment === '.' || segment === '..')
}

const validGitTokenUsername = (value: string): boolean =>
  /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(value)
const validGitAccessToken = (value: string): boolean => /^[!-~]{10,512}$/.test(value)

export type GitConnectionValidationField =
  'provider' | 'displayName' | 'baseUrl' | 'accessToken' | 'tokenUsername' | 'status'

/** Optional console translator; without one the English messages are kept. */
export type GitMessageTranslator = (key: string, params?: Record<string, string | number>) => string

export function validateGitConnectionDraftFields(
  draft: GitConnectionDraft,
  mode: 'create' | 'edit',
  t?: GitMessageTranslator
): Partial<Record<GitConnectionValidationField, string>> {
  const msg = (key: string, fallback: string) => (t ? t(key) : fallback)
  const errors: Partial<Record<GitConnectionValidationField, string>> = {}
  if (!['gitlab', 'gitea'].includes(draft.provider))
    errors.provider = msg('gitConnectionValidation.invalidProvider', 'Invalid provider.')
  const displayName = draft.displayName.trim()
  if (displayName.length === 0 || displayName.length > 100 || hasControlCharacters(displayName))
    errors.displayName = msg('gitConnectionValidation.invalidDisplayName', 'Invalid display name.')
  if (!isValidGitForgeBaseUrl(draft.baseUrl.trim()))
    errors.baseUrl = msg('gitConnectionValidation.invalidBaseUrl', 'Invalid base URL.')
  const accessToken = draft.accessToken.trim()
  const invalidToken = msg('gitConnectionValidation.invalidAccessToken', 'Invalid access token.')
  if (mode === 'create' && !validGitAccessToken(accessToken)) errors.accessToken = invalidToken
  if (mode === 'edit' && accessToken && !validGitAccessToken(accessToken))
    errors.accessToken = invalidToken
  const tokenUsername = draft.tokenUsername.trim()
  if (tokenUsername && !validGitTokenUsername(tokenUsername))
    errors.tokenUsername = msg(
      'gitConnectionValidation.invalidTokenUsername',
      'Invalid token username.'
    )
  if (!['ACTIVE', 'SUSPENDED', 'REMOVED'].includes(draft.status))
    errors.status = msg('gitValidation.invalidStatus', 'Invalid status.')
  return errors
}

export function validateGitConnectionDraft(
  draft: GitConnectionDraft,
  mode: 'create' | 'edit',
  t?: GitMessageTranslator
): string | null {
  return Object.values(validateGitConnectionDraftFields(draft, mode, t))[0] ?? null
}

/** Create input. A blank username uses the provider default; the webhook
 *  secret is always plane-generated so the console shows it exactly once. */
export function normalizeGitConnectionCreateDraft(
  draft: GitConnectionDraft
): GitConnectionCreateInput {
  const tokenUsername = draft.tokenUsername.trim()
  return {
    provider: draft.provider,
    displayName: draft.displayName.trim(),
    baseUrl: draft.baseUrl.trim(),
    accessToken: draft.accessToken.trim(),
    ...(tokenUsername ? { tokenUsername } : {}),
  }
}

/** Patch input. Username is prefilled, so blank means the operator cleared it;
 *  access token is different because the write-only value cannot be prefilled. */
export function normalizeGitConnectionPatchDraft(
  draft: GitConnectionDraft
): GitConnectionPatchInput {
  const tokenUsername = draft.tokenUsername.trim()
  const accessToken = draft.accessToken.trim()
  return {
    displayName: draft.displayName.trim(),
    status: draft.status,
    tokenUsername: tokenUsername || null,
    ...(accessToken ? { accessToken } : {}),
    ...(draft.rotateWebhookSecret ? { rotateWebhookSecret: true as const } : {}),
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

export type GitBindingValidationError =
  | 'installationRequired'
  | 'connectionRequired'
  | 'invalidRepository'
  | 'invalidBranch'
  | 'invalidRootDirectory'
  | 'tooManyWatchPaths'
  | 'invalidWatchPath'
  | 'installCommandTooLong'
  | 'buildCommandTooLong'

export function gitBindingValidationKey(error: GitBindingValidationError): string {
  return `gitBindingValidation.${error}`
}

export type GitBindingValidationField =
  | 'installationId'
  | 'connectionId'
  | 'repository'
  | 'branch'
  | 'rootDirectory'
  | 'watchPaths'
  | 'installCommand'
  | 'buildCommand'

/** Field-addressed form of the binding draft validation. The first error
 *  for a field wins, matching the order operators see in the form. */
export function validateGitBindingDraftFields(
  draft: GitBindingDraft
): Partial<Record<GitBindingValidationField, GitBindingValidationError>> {
  const errors: Partial<Record<GitBindingValidationField, GitBindingValidationError>> = {}
  const forge = draft.provider !== undefined && draft.provider !== 'github'
  if (forge ? !draft.connectionId : !draft.installationId) {
    errors[forge ? 'connectionId' : 'installationId'] = forge
      ? 'connectionRequired'
      : 'installationRequired'
  }
  if (!isValidProviderRepository(draft.provider, draft.repository))
    errors.repository = 'invalidRepository'
  if (!isValidGitBranchName(draft.branch.trim())) errors.branch = 'invalidBranch'
  if (!isValidGitRootDirectory(draft.rootDirectory.trim() || '.'))
    errors.rootDirectory = 'invalidRootDirectory'
  const watchPaths = parseGitWatchPaths(draft.watchPaths)
  if (watchPaths.length > 20) errors.watchPaths = 'tooManyWatchPaths'
  else if (watchPaths.some((path) => !isValidGitWatchPath(path)))
    errors.watchPaths = 'invalidWatchPath'
  if (draft.installCommand.trim().length > 1024) errors.installCommand = 'installCommandTooLong'
  if (draft.buildCommand.trim().length > 1024) errors.buildCommand = 'buildCommandTooLong'
  return errors
}

export function validateGitBindingDraft(draft: GitBindingDraft): GitBindingValidationError | null {
  return Object.values(validateGitBindingDraftFields(draft))[0] ?? null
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
  return value ? formatDate(value) : '—'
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
