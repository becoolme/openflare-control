import { ConsoleApiError } from '~/composables/useConsoleApi'

/** Typed, JSON-serializable description of a failed console request. */
export interface NormalizedConsoleError {
  status?: number
  code?: string
  errorId?: string
  /** The server's own message, without the `(errorId: …)` suffix. */
  rawMessage: string
}

/** Map stable plane error codes to localized, actionable copy. */
export const CONSOLE_ERROR_CODE_KEYS: Readonly<Record<string, string>> = {
  OF_CONFLICT: 'errorState.conflict',
  OF_FEATURE_UNAVAILABLE: 'errorState.code.featureUnavailable',
  OF_FEATURE_DISABLED: 'errorState.code.featureDisabled',
  OF_FEATURE_CONFLICT: 'errorState.code.featureConflict',
  OF_CELL_CAPABILITY_MISSING: 'errorState.code.cellCapabilityMissing',
  OF_CELL_DRAINING: 'errorState.code.cellDraining',
  OF_WORKER_CONFLICT: 'errorState.code.workerConflict',
  OF_HOSTNAME_TAKEN: 'errorState.code.hostnameTaken',
  OF_CONTAINER_EXISTS: 'errorState.code.containerExists',
  OF_BUILD_CONTEXT_TOO_LARGE: 'errorState.code.buildContextTooLarge',
  OF_BUILD_ARG_SECRET_COLLISION: 'errorState.code.buildArgSecretCollision',
  OF_IMAGE_BUILDS_DISABLED: 'errorState.code.imageBuildsDisabled',
  OF_COMPOSE_REVISION_MISMATCH: 'errorState.code.composeRevisionMismatch',
  OF_GIT_BINDING_NOT_FOUND: 'errorState.code.gitBindingNotFound',
  OF_GIT_BINDING_DISABLED: 'errorState.code.gitBindingDisabled',
  OF_GIT_REPOSITORY_BOUND: 'errorState.code.gitRepositoryBound',
  OF_GIT_INSTALLATION_NOT_OWNED: 'errorState.code.gitInstallationNotOwned',
  OF_GITHUB_INSTALLATION_CREDENTIAL_CONFLICT:
    'errorState.code.githubInstallationCredentialConflict',
  OF_CONSOLE_INSECURE_ORIGIN: 'errorState.code.consoleInsecureOrigin',
  OF_PASSKEYS_UNAVAILABLE: 'errorState.code.passkeysUnavailable',
  OF_PASSWORD_WEAK: 'errorState.code.passwordWeak',
  OF_PASSWORD_RESET_INVALID: 'errorState.code.passwordResetInvalid',
  OF_SIGN_IN_FAILED: 'errorState.code.signInFailed',
  OF_SECOND_FACTOR_REQUIRED: 'errorState.code.secondFactorRequired',
  OF_SECOND_FACTOR_INVALID: 'errorState.code.secondFactorInvalid',
  OF_STEP_UP_REQUIRED: 'errorState.code.stepUpRequired',
  OF_STEP_UP_CANCELLED: 'errorState.code.stepUpCancelled',
  OF_USER_EXISTS: 'errorState.code.userExists',
  OF_USER_EMAIL_TAKEN: 'errorState.code.userEmailTaken',
  OF_TEAM_EXISTS: 'errorState.code.teamExists',
  OF_TEAM_NOT_EMPTY: 'errorState.code.teamNotEmpty',
  OF_STACK_VALUE_NOT_ROTATABLE: 'errorState.code.stackValueNotRotatable',
  OF_STACK_VALUE_REFERENCE_CHANGED: 'errorState.code.stackValueReferenceChanged',
  OF_STACK_VALUE_ROTATION_PARTIAL: 'errorState.code.stackValueRotationPartial',
  OF_LAST_OWNER: 'errorState.code.lastOwner',
  OF_TEAM_LAST_OWNER: 'errorState.code.teamLastOwner',
  OF_RATE_LIMITED: 'errorState.code.rateLimited',
  OF_SIGN_IN_RATE_LIMITED: 'errorState.code.rateLimited',
  OF_SECOND_FACTOR_RATE_LIMITED: 'errorState.code.rateLimited',
  OF_CLI_AUTH_RATE_LIMITED: 'errorState.code.rateLimited',
  OF_D1_OPS_PENDING: 'errorState.code.d1OpsPending',
  OF_D1_WRITER_FENCED: 'errorState.code.d1WriterFenced',
  OF_VOLUME_BACKUP_BUSY: 'errorState.code.volumeBackupBusy',
  OF_BACKUP_BUSY: 'errorState.code.backupBusy',
  OF_CONTAINER_MIGRATION_UNAVAILABLE: 'errorState.code.containerMigrationUnavailable',
  OF_SETUP_CLOSED: 'errorState.code.setupClosed',
  OF_SETUP_TOKEN_INVALID: 'errorState.code.setupTokenInvalid',
  OF_INVITE_INVALID: 'errorState.code.inviteInvalid',
  OF_INVITE_EMAIL_MISMATCH: 'errorState.code.inviteEmailMismatch',
  OF_WORKER_ENV_NAME_CONFLICT: 'errorState.code.workerEnvNameConflict',
  OF_WORKER_VARS_REVISION_CONFLICT: 'errorState.code.workerVarsRevisionConflict',
  OF_REAUTH_REQUIRED: 'errorState.code.reauthRequired',
  OF_REAUTH_FAILED: 'errorState.code.reauthFailed',
  OF_CLI_AUTH_UNKNOWN: 'errorState.code.cliAuthUnknown',
  OF_CLI_AUTH_EXPIRED: 'errorState.code.cliAuthExpired',
  OF_CLI_AUTH_USED: 'errorState.code.cliAuthUsed',
  OF_BACKUP_DIR_UNAVAILABLE: 'errorState.code.backupDirUnavailable',
}

const NETWORK_MESSAGE_RE =
  /failed to fetch|networkerror|load failed|network request failed|fetch failed/i

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** D1 and some helper errors surface a string such as `prefix: OF_CODE: text`.
 *  Recover the stable code so the same localized mapping still applies. */
function extractErrorCode(text: string): string | undefined {
  return /\bOF_[A-Z0-9_]+\b/.exec(text)?.[0]
}

/** Accept ConsoleApiError, ActionErrorInfo-shaped objects, plain Errors and
 *  strings, and keep the status/code/errorId needed for localized mapping. */
export function normalizeConsoleError(error: unknown): NormalizedConsoleError | null {
  if (error === null || error === undefined) return null
  if (error instanceof ConsoleApiError) {
    return {
      status: error.status,
      code: error.code,
      errorId: error.errorId,
      rawMessage: error.serverMessage || error.message,
    }
  }
  if (typeof error === 'string') return { rawMessage: error, code: extractErrorCode(error) }
  if (typeof error !== 'object') {
    const rawMessage = String(error)
    return { rawMessage, code: extractErrorCode(rawMessage) }
  }
  const record = error as Record<string, unknown>
  const rawMessage =
    stringField(record.serverMessage) ??
    stringField(record.message) ??
    (error instanceof Error ? error.message : '')
  const normalized: NormalizedConsoleError = {
    status: numberField(record.status),
    code: stringField(record.code) ?? extractErrorCode(rawMessage),
    errorId: stringField(record.errorId),
    rawMessage,
  }
  if (
    !normalized.rawMessage &&
    normalized.status === undefined &&
    normalized.code === undefined &&
    normalized.errorId === undefined
  )
    return null
  return normalized
}

function isNetworkError(info: NormalizedConsoleError): boolean {
  if (info.status === 0) return true
  return info.status === undefined && NETWORK_MESSAGE_RE.test(info.rawMessage)
}

/** A plain string or local Error carries no API metadata: it is usually
 *  already-localized validation copy or a message worth showing directly. */
export function isPlainConsoleError(info: NormalizedConsoleError): boolean {
  const hasMetadata = info.status !== undefined || Boolean(info.code) || Boolean(info.errorId)
  return !hasMetadata && !isNetworkError(info)
}

/** Validation and state errors (400/409/422) without a mapped code carry the
 *  server's own actionable text, e.g. "name already exists" or "project is not
 *  empty". Show that text as the summary instead of a generic localized line;
 *  412 stays a concurrency conflict and 5xx/401/403/network stay localized. */
export function consoleErrorUsesServerMessage(info: NormalizedConsoleError): boolean {
  if (!info.rawMessage) return false
  if (info.code && CONSOLE_ERROR_CODE_KEYS[info.code]) return false
  return info.status === 400 || info.status === 409 || info.status === 422
}

/** Catalog key for the localized, actionable summary shown above Details. */
export function consoleErrorSummaryKey(info: NormalizedConsoleError): string {
  const codeKey = info.code ? CONSOLE_ERROR_CODE_KEYS[info.code] : undefined
  if (codeKey) return codeKey
  if (isNetworkError(info)) return 'errorState.network'
  const status = info.status
  if (status === 401) return 'errorState.signInAgain'
  if (status === 403) return 'errorState.forbidden'
  if (status === 404) return 'errorState.notFound'
  if (status === 409 || status === 412) return 'errorState.conflict'
  if (status === 408) return 'errorState.timeout'
  if (status === 429) return 'errorState.rateLimited'
  if (status !== undefined && status >= 500) return 'errorState.server'
  if (status !== undefined && status >= 400) return 'errorState.requestFailed'
  return info.rawMessage ? 'errorState.requestFailed' : 'errorState.generic'
}

/** Copyable raw error text including the machine identifiers. `omitMessage`
 *  drops the server message when the visible summary already shows it. */
export function consoleErrorDetailText(
  info: NormalizedConsoleError,
  options: { omitMessage?: boolean } = {}
): string {
  const lines: string[] = []
  if (info.rawMessage && !options.omitMessage) lines.push(info.rawMessage)
  if (info.code) lines.push(`code: ${info.code}`)
  if (info.status) lines.push(`status: ${info.status}`)
  if (info.errorId) lines.push(`errorId: ${info.errorId}`)
  return lines.join('\n')
}
