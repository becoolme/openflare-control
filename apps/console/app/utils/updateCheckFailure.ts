export type UpdateCheckFailureKind = 'updater' | 'registry' | 'unknown'

/** A single failed background check is retried quietly; repeated failures
 *  become visible state instead of looking like the deployment is up to date. */
export const UPDATE_CHECK_FAILURE_THRESHOLD = 2

function errorCode(error: unknown): string {
  if (!error || typeof error !== 'object' || !('code' in error)) return ''
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : ''
}

function isUpdaterCode(code: string): boolean {
  return code === 'UPDATE_UNAVAILABLE' || code.startsWith('UPDATER_')
}

/** Tell an unreachable/unconfigured updater apart from an unreachable release
 *  registry so the console can name the cause and the remedy. Anything else
 *  (auth, step-up, a plane or network error) is `unknown`: naming the wrong
 *  component sends the operator to fix something that is not broken. */
export function updateCheckFailureKind(error: unknown): UpdateCheckFailureKind {
  const code = errorCode(error)
  if (isUpdaterCode(code)) return 'updater'
  if (code.startsWith('REGISTRY_')) return 'registry'
  return 'unknown'
}

/** A failed status request never reaches the registry, so it is either an
 *  updater failure or an unclassified one. */
export function updateStatusFailureKind(error: unknown): UpdateCheckFailureKind {
  return isUpdaterCode(errorCode(error)) ? 'updater' : 'unknown'
}

export function updateCheckFailureMessageKey(kind: UpdateCheckFailureKind): string {
  if (kind === 'updater') return 'settings.updaterUnreachable'
  if (kind === 'registry') return 'settings.registryUnreachable'
  return 'settings.updateCheckFailed'
}

/** Message for a failed status load: the not-configured 503 keeps its own
 *  remedy, an unreachable updater gets the reachability hint, and any other
 *  error keeps its original message instead of being relabelled. */
export function updateStatusErrorMessage(error: unknown, t: (key: string) => string): string {
  const code = errorCode(error)
  if (code === 'UPDATE_UNAVAILABLE') return t('settings.updaterUnavailable')
  if (isUpdaterCode(code)) return t('settings.updaterUnreachable')
  return error instanceof Error ? error.message : String(error)
}
