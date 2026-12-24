export type UpdateCheckFailureKind = 'updater' | 'registry'

/** A single failed background check is retried quietly; repeated failures
 *  become visible state instead of looking like the deployment is up to date. */
export const UPDATE_CHECK_FAILURE_THRESHOLD = 2

function errorCode(error: unknown): string {
  if (!error || typeof error !== 'object' || !('code' in error)) return ''
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : ''
}

/** Tell an unreachable/unconfigured updater apart from an unreachable release
 *  registry so the console can name the cause and the remedy. */
export function updateCheckFailureKind(error: unknown): UpdateCheckFailureKind {
  const code = errorCode(error)
  if (
    code === 'UPDATE_UNAVAILABLE' ||
    code === 'UPDATER_UNAVAILABLE' ||
    code.startsWith('UPDATER_')
  )
    return 'updater'
  return 'registry'
}
